"""
Visor local del piloto de Cali: una herramienta de trabajo para revisar los datos, el estado del pipeline,
las medidas y los flujos de plata. No es el front definitivo.

    python piloto_cali/visor.py                 # http://127.0.0.1:8765
    python piloto_cali/visor.py --puerto 9000

- Sólo librería estándar. Sin CDNs ni peticiones externas: todo el HTML/CSS/JS va en línea.
- La base se abre en SOLO LECTURA (file:...?mode=ro), una conexión por petición. Nunca se escribe.
- El esquema se descubre en cada petición (sqlite_master / PRAGMA table_info): si falta una tabla o una
  columna, la sección dice "aún no hay datos" en vez de fallar.
- Beneficiarios: los individuales son sintéticos; sólo se muestran agregados con n >= 5.

Páginas: /  /medidas  /verificaciones  /alertas  /contratos  /contrato?id=  /documento?id=  /flujos
         /territorio  /beneficiarios  /tablas  /tabla?t=  /consulta  /salida?f=  /archivo?id=
"""

from __future__ import annotations

import argparse
import ast
import csv
import html
import io
import json
import mimetypes
import re
import sqlite3
import sys
import time
import traceback
import unicodedata
from collections import defaultdict
from datetime import date, datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, quote, urlencode, urlsplit

RAIZ = Path(__file__).resolve().parent
DATOS = RAIZ / "datos"
DB_PATH = DATOS / "piloto.db"
CACHE_PATH = DATOS / "cache_modelo.db"
SALIDAS = DATOS / "salidas"
TEXTOS = DATOS / "texto"

VACIO = "aún no hay datos"
N_MIN = 5                      # tamaño mínimo de un agregado de beneficiarios
SEG_PAGINA = 12.0              # tiempo máximo de SQL por página
SEG_CONSULTA = 5.0             # tiempo máximo de la caja de SQL
AVISO_SINTETICO = ("Datos sintéticos: en la base no hay datos personales reales de beneficiarios; los "
                   "beneficiarios individuales (filas de ayudas con es_agregada = 0, beneficiarios, unidades, sint_*) "
                   f"son sintéticos. Aquí sólo se muestran agregados con n ≥ {N_MIN}.")


# ───────────────────────────────────────────────────────────── utilidades

def e(v) -> str:
    """Escapa para HTML (texto y atributos)."""
    return html.escape("" if v is None else str(v), quote=True)


def sinac(s):
    """minúsculas sin tildes, para buscar."""
    if s is None:
        return None
    s = str(s)
    if s.isascii():
        return s.lower()
    return unicodedata.normalize("NFD", s).encode("ascii", "ignore").decode("ascii").lower()


def nat(s):
    """Orden natural: M2 antes que M10."""
    return [int(x) if x.isdigit() else x for x in re.split(r"(\d+)", str(s if s is not None else ""))]


def miles(v, dec: int = 0) -> str:
    return f"{v:,.{dec}f}".replace(",", "\0").replace(".", ",").replace("\0", ".")


def pesos(v) -> str:
    if v is None or v == "":
        return "—"
    try:
        v = float(v)
    except (TypeError, ValueError):
        return e(v)
    return ("-$" if v < 0 else "$") + miles(abs(v))


def pesos_m(v) -> str:
    """En millones de pesos."""
    if v is None:
        return "—"
    m = float(v) / 1e6
    return "$" + miles(m, 1 if abs(m) < 100 else 0) + " M"


def pct(a, b) -> str:
    return f"{100 * a / b:.0f}%" if b else "—"


def u(ruta: str, **kw) -> str:
    kw = {k: v for k, v in kw.items() if v not in (None, "")}
    return ruta + ("?" + urlencode(kw) if kw else "")


RX_URL = re.compile(r"https?://[^\s\"<>]+")


def a(href: str, txt, ext: bool = False, cls: str = "") -> str:
    if ext or not str(href).startswith(("/", "#", "?")):
        # Fuentes externas: algunas traen la descripción pegada a la URL («https://… (tablero …)») o sólo texto.
        m = RX_URL.search(str(href or ""))
        if not m:
            return f'<span title="{e(href)}">{e(txt)}</span>'
        href = m.group(0).rstrip(").,;")
    extra = ' target="_blank" rel="noopener noreferrer"' if ext else ""
    if cls:
        extra += f' class="{e(cls)}"'
    return f'<a href="{e(href)}"{extra}>{e(txt)}</a>'


def qi(nombre: str) -> str:
    """Identificador SQL entre comillas."""
    return '"' + str(nombre).replace('"', '""') + '"'


def uri_ro(ruta: Path) -> str:
    p = ruta.resolve().as_posix()
    if not p.startswith("/"):
        p = "/" + p
    return "file://" + quote(p, safe="/:") + "?mode=ro"


def leer_json(ruta: Path):
    try:
        return json.loads(ruta.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError):
        return None


def tam(n) -> str:
    if n is None:
        return "—"
    n = float(n)
    for un in ("B", "KB", "MB", "GB"):
        if n < 1024 or un == "GB":
            return f"{n:.0f} {un}" if un == "B" else f"{n:.1f} {un}"
        n /= 1024
    return ""


def fecha_archivo(ruta: Path) -> str:
    try:
        return datetime.fromtimestamp(ruta.stat().st_mtime).strftime("%Y-%m-%d %H:%M:%S")
    except OSError:
        return "—"


class Base:
    """Conexión de sólo lectura con tiempo máximo y esquema descubierto."""

    def __init__(self, ruta: Path = None, segundos: float = SEG_PAGINA):
        self.ruta = ruta or DB_PATH
        self.con = sqlite3.connect(uri_ro(self.ruta), uri=True, timeout=3)
        self.con.row_factory = sqlite3.Row
        self.con.create_function("sinac", 1, sinac, deterministic=True)
        try:
            self.con.execute("PRAGMA query_only = ON")
        except sqlite3.Error:
            pass
        self.limite(segundos)
        self._esq = None

    def limite(self, segundos: float) -> None:
        fin = time.monotonic() + segundos
        self.con.set_progress_handler(lambda: 1 if time.monotonic() > fin else 0, 20000)

    @property
    def esq(self) -> dict:
        """{tabla: {"tipo": table|view, "cols": [..], "pk": [..], "tipos": {col: tipo}}}"""
        if self._esq is None:
            esq = {}
            for r in self.con.execute("SELECT name, type FROM sqlite_master WHERE type IN ('table','view') "
                                      "AND name NOT LIKE 'sqlite_%' ORDER BY name"):
                try:
                    info = self.con.execute(f"PRAGMA table_info({qi(r['name'])})").fetchall()
                except sqlite3.Error:
                    continue
                esq[r["name"]] = {"tipo": r["type"], "cols": [c["name"] for c in info],
                                  "pk": [c["name"] for c in sorted(info, key=lambda c: c["pk"]) if c["pk"]],
                                  "tipos": {c["name"]: (c["type"] or "") for c in info}}
            self._esq = esq
        return self._esq

    def hay(self, tabla: str, *cols: str) -> bool:
        t = self.esq.get(tabla)
        return bool(t) and all(c in t["cols"] for c in cols)

    def cols(self, tabla: str) -> list:
        return self.esq.get(tabla, {}).get("cols", [])

    def q(self, sql: str, args=()) -> list:
        return [dict(r) for r in self.con.execute(sql, args)]

    def uno(self, sql: str, args=()):
        r = self.con.execute(sql, args).fetchone()
        return dict(r) if r else None

    def val(self, sql: str, args=()):
        r = self.con.execute(sql, args).fetchone()
        return r[0] if r else None

    def cerrar(self) -> None:
        try:
            self.con.close()
        except sqlite3.Error:
            pass


class P:
    """Parámetros de la URL."""

    def __init__(self, qs: str):
        self.d = {k: v[-1] for k, v in parse_qs(qs, keep_blank_values=False).items()}

    def get(self, k: str, d: str = "") -> str:
        return self.d.get(k, d).strip()

    def int(self, k: str, d: int, lo: int = None, hi: int = None) -> int:
        try:
            v = int(self.d.get(k, d))
        except (TypeError, ValueError):
            v = d
        if lo is not None:
            v = max(lo, v)
        if hi is not None:
            v = min(hi, v)
        return v

    def flt(self, k: str, d: float) -> float:
        try:
            return float(str(self.d.get(k, d)).replace(",", "."))
        except (TypeError, ValueError):
            return d

    def url(self, ruta: str, **kw) -> str:
        d = dict(self.d)
        for k, v in kw.items():
            if v in (None, ""):
                d.pop(k, None)
            else:
                d[k] = v
        return u(ruta, **d)


class Resp:
    """Respuesta que no es una página HTML (CSV, archivo...)."""

    def __init__(self, cuerpo, tipo: str, estado: int = 200, cabeceras: dict = None):
        self.cuerpo, self.tipo, self.estado, self.cabeceras = cuerpo, tipo, estado, cabeceras or {}


# ───────────────────────────────────────────────────────────── piezas de HTML

SEMAFORO = {"cumple": "v", "ok": "v", "realizada_con_evidencia": "v", "pagado": "v", "confirmada": "v",
            "pasa": "v", "no_cumple": "r", "alta": "r", "no_reporta": "r", "error": "r", "falla": "r", "pendiente": "a",
            "sin_info": "a", "media": "a", "dudoso": "a", "generica": "a", "realizada_sin_evidencia": "a",
            "abierta": "a"}
COLS_INSIGNIA = {"resultado", "severidad"}
RE_DINERO = re.compile(r"^(valor|monto|mi_valor|facturado|pagado)(?!_(num|txt)$)|(_pagar|_pagado|_facturado|_anunciado|"
                       r"_reportado|_ejecutado)$")
RE_ID = re.compile(r"(^|_)(id|nit|numero|bpin|cuota|anio|ano|codigo|rowid|seq|divipola|documento|factura)($|_)")


def insignia(v) -> str:
    if v is None:
        return '<span class="nul">·</span>'
    return f'<span class="ins {SEMAFORO.get(str(v).lower(), "g")}">{e(v)}</span>'


def corto(s: str, n: int = 160) -> str:
    s = str(s)
    if len(s) <= n:
        return e(s)
    return f'<span title="{e(s[:3000])}">{e(s[:n])}…</span>'


def celda(k: str, v, n: int = 160) -> str:
    """Valor → HTML, con enlaces según el nombre de la columna."""
    if v is None:
        return '<span class="nul">·</span>'
    kl = str(k).lower()
    if isinstance(v, bytes):
        return f'<span class="nul">[{len(v)} bytes]</span>'
    if isinstance(v, (int, float)) and not isinstance(v, bool):
        if RE_DINERO.search(kl):
            return pesos(v)
        if isinstance(v, float):
            if v == int(v) and abs(v) < 1e15:
                return miles(v) if abs(v) >= 1000 else str(int(v))
            return f"{v:.4g}" if abs(v) < 1000 else miles(v, 2)
        return miles(v) if abs(v) >= 1000 and not RE_ID.search(kl) else str(v)
    s = str(v)
    if kl in ("contrato_id", "id_contrato") and s:
        return a(u("/contrato", id=s), s)
    if kl == "id_documento" and s:
        return a(u("/documento", id=s), s)
    if re.match(r"https?://", s):
        return a(s, "enlace ↗" if len(s) > 40 else s, ext=True)
    if kl in COLS_INSIGNIA:
        return insignia(s)
    return corto(s, n)


def es_num(v) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def tabla(filas, cols=None, fmt=None, etq=None, vacio=VACIO, cls="ord", fila_cls=None, n_txt=160) -> str:
    """Tabla HTML. fmt: {col: f(valor, fila) -> html ya escapado}; etq: {col: etiqueta}."""
    if not filas:
        return f'<p class="vac">{e(vacio)}</p>'
    cols = cols or list(filas[0].keys())
    fmt, etq = fmt or {}, etq or {}
    o = [f'<div class="sc"><table class="{e(cls)}"><thead><tr>']
    o += [f"<th>{e(etq.get(c, c))}</th>" for c in cols]
    o.append("</tr></thead><tbody>")
    for f in filas:
        fc = fila_cls(f) if fila_cls else ""
        o.append(f'<tr class="{e(fc)}">' if fc else "<tr>")
        for c in cols:
            v = f.get(c)
            h = fmt[c](v, f) if c in fmt else celda(c, v, n_txt)
            if es_num(v):
                o.append(f'<td class="num" data-v="{e(v)}">{h}</td>')
            else:
                o.append(f"<td>{h}</td>")
        o.append("</tr>")
    o.append("</tbody></table></div>")
    return "".join(o)


def kv(d: dict, omitir_nulos: bool = True, n_txt: int = 4000) -> str:
    o = ['<table class="kv">']
    for k, v in d.items():
        if omitir_nulos and (v is None or v == ""):
            continue
        o.append(f"<tr><th>{e(k)}</th><td>{celda(k, v, n_txt)}</td></tr>")
    o.append("</table>")
    return "".join(o)


def pivote(filas, kf: str, kc: str, kv_: str = "n", url=None, orden_cols=None, total: bool = True) -> str:
    """Tabla cruzada kf × kc con sumas de kv_. url(f, c) → enlace de la celda."""
    if not filas:
        return f'<p class="vac">{VACIO}</p>'
    m = defaultdict(lambda: defaultdict(float))
    for f in filas:
        m[f.get(kf)][f.get(kc)] += f.get(kv_) or 0
    cs = sorted({c for d in m.values() for c in d}, key=lambda x: nat(x))
    if orden_cols:
        cs = [c for c in orden_cols if c in cs] + [c for c in cs if c not in orden_cols]
    tot_c = {c: sum(d.get(c, 0) for d in m.values()) for c in cs}
    fs = sorted(m, key=lambda f: -sum(m[f].values()))
    o = [f'<div class="sc"><table class="ord"><thead><tr><th>{e(kf)} \\ {e(kc)}</th>']
    o += [f"<th>{e('(vacío)' if c is None else c)}</th>" for c in cs]
    if total:
        o.append("<th>total</th>")
    o.append("</tr></thead><tbody>")
    for f in fs:
        o.append(f"<tr><th>{e('(vacío)' if f is None else f)}</th>")
        for c in cs:
            v = m[f].get(c)
            if not v:
                o.append('<td class="num nul" data-v="0">·</td>')
                continue
            t = miles(v)
            if url:
                t = f'<a href="{e(url(f, c))}">{t}</a>'
            o.append(f'<td class="num" data-v="{v}">{t}</td>')
        if total:
            s = sum(m[f].values())
            t = miles(s)
            if url:
                t = f'<a href="{e(url(f, None))}">{t}</a>'
            o.append(f'<td class="num" data-v="{s}"><b>{t}</b></td>')
        o.append("</tr>")
    o.append("</tbody><tfoot><tr><th>total</th>")
    for c in cs:
        t = miles(tot_c[c])
        if url:
            t = f'<a href="{e(url(None, c))}">{t}</a>'
        o.append(f'<td class="num"><b>{t}</b></td>')
    if total:
        o.append(f'<td class="num"><b>{miles(sum(tot_c.values()))}</b></td>')
    o.append("</tr></tfoot></table></div>")
    return "".join(o)


def select(nombre: str, opciones, actual: str, vacio: str = "(todos)") -> str:
    """opciones: [(valor, etiqueta)] o [valor]."""
    o = [f'<select name="{e(nombre)}">']
    if vacio is not None:
        o.append(f'<option value="">{e(vacio)}</option>')
    for op in opciones:
        v, t = op if isinstance(op, tuple) else (op, op)
        if v is None:
            continue
        s = " selected" if str(v) == str(actual) else ""
        o.append(f'<option value="{e(v)}"{s}>{e(t)}</option>')
    o.append("</select>")
    return "".join(o)


def casilla(nombre: str, etiqueta: str, marcado: bool) -> str:
    return (f'<label><input type="checkbox" name="{e(nombre)}" value="1"{" checked" if marcado else ""}> '
            f"{e(etiqueta)}</label>")


def texto_in(nombre: str, valor, ancho: int = 22, ayuda: str = "") -> str:
    return (f'<input type="text" name="{e(nombre)}" value="{e(valor)}" size="{ancho}" '
            f'placeholder="{e(ayuda)}">')


def paginador(p: P, ruta: str, total: int, por: int, pag: int) -> str:
    n_pag = max(1, (total + por - 1) // por)
    o = [f'<p class="pag">{miles(total)} filas · página {pag} de {n_pag} ']
    if pag > 1:
        o.append(a(p.url(ruta, p=1), "« primera") + " " + a(p.url(ruta, p=pag - 1), "‹ anterior") + " ")
    if pag < n_pag:
        o.append(a(p.url(ruta, p=pag + 1), "siguiente ›") + " " + a(p.url(ruta, p=n_pag), "última »"))
    o.append("</p>")
    return "".join(o)


def seccion(titulo: str, fn, ancla: str = "") -> str:
    """Una sección que nunca tumba la página: si falta la tabla o la columna dice 'aún no hay datos'."""
    try:
        cuerpo = fn()
    except sqlite3.OperationalError as ex:
        m = str(ex)
        if "no such table" in m or "no such column" in m:
            cuerpo = f'<p class="vac">{VACIO} <small>({e(m)})</small></p>'
        else:
            cuerpo = f'<p class="err">Error de SQL: {e(m)}</p>'
    except Exception as ex:  # una sección rota no debe tumbar el resto
        cuerpo = f'<p class="err">Error en esta sección: {e(type(ex).__name__)}: {e(ex)}</p>'
    idh = f' id="{e(ancla)}"' if ancla else ""
    return f"<section{idh}><h2>{e(titulo)}</h2>{cuerpo}</section>"


def json_html(o, nivel: int = 0) -> str:
    """JSON de estructura desconocida → tablas anidadas."""
    if isinstance(o, bool):
        return '<span class="ins v">sí</span>' if o else '<span class="ins r">no</span>'
    if o is None:
        return '<span class="nul">·</span>'
    if isinstance(o, (int, float)):
        return e(miles(o) if isinstance(o, int) and abs(o) >= 10000 else o)
    if isinstance(o, str):
        return insignia(o) if o.lower() in SEMAFORO else celda("", o, 600)
    if isinstance(o, dict):
        if not o:
            return "{}"
        t = ('<table class="kv">' + "".join(f"<tr><th>{e(k)}</th><td>{json_html(v, nivel + 1)}</td></tr>"
                                            for k, v in o.items()) + "</table>")
        return f"<details><summary>{len(o)} campos</summary>{t}</details>" if nivel >= 2 and len(o) > 3 else t
    if isinstance(o, list):
        if not o:
            return "[]"
        extra = f"<p class='nota'>… {len(o) - 300} elementos más</p>" if len(o) > 300 else ""
        o = o[:300]
        if all(isinstance(x, dict) for x in o):
            cols = []
            for x in o:
                cols += [k for k in x if k not in cols]
            return tabla(o, cols, fmt={c: (lambda v, f: json_html(v, nivel + 1)) for c in cols}) + extra
        if all(not isinstance(x, (dict, list)) for x in o):
            return ", ".join(json_html(x, nivel + 1) for x in o) + extra
        return "<ol>" + "".join(f"<li>{json_html(x, nivel + 1)}</li>" for x in o) + "</ol>" + extra
    return e(o)


CSS = """
*{box-sizing:border-box}
body{font:13px/1.4 system-ui,"Segoe UI",Arial,sans-serif;margin:0;color:#1a1a1a;background:#f7f7f8}
nav{background:#1f2937;padding:7px 14px;position:sticky;top:0;z-index:9;white-space:nowrap;overflow-x:auto}
nav a{color:#d1d5db;margin-right:14px;text-decoration:none}
nav a.act{color:#fff;font-weight:700;border-bottom:2px solid #fbbf24}
nav b{color:#fbbf24;margin-right:16px}
main{padding:8px 14px 50px}
h1{font-size:19px;margin:8px 0}
h2{font-size:15px;margin:24px 0 6px;border-bottom:1px solid #d5d7db;padding-bottom:3px}
h3{font-size:13px;margin:14px 0 4px}
a{color:#1d4ed8}
table{border-collapse:collapse;background:#fff;margin:6px 0}
th,td{border:1px solid #dcdfe4;padding:3px 6px;vertical-align:top;text-align:left}
thead th{background:#eceff3;cursor:default;white-space:nowrap}
table.ord thead th{cursor:pointer}
tbody th,tfoot th{background:#f4f5f7;font-weight:600}
td.num{text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}
table.kv th{width:190px;white-space:nowrap}
table.kv td{max-width:1100px;white-space:pre-wrap;word-break:break-word}
.sc{overflow-x:auto;max-width:100%}
.nul{color:#b6bac2}
.vac{color:#6b7280;font-style:italic;background:#fff;border:1px dashed #c9ccd3;padding:6px 10px;display:inline-block}
.err{color:#991b1b;background:#fee2e2;border:1px solid #fca5a5;padding:6px 10px;white-space:pre-wrap}
.nota{color:#4b5563;margin:4px 0}
.aviso{background:#fef3c7;border:1px solid #f59e0b;padding:6px 10px;margin:8px 0;display:inline-block}
.ins{display:inline-block;padding:0 6px;border-radius:9px;background:#e5e7eb;white-space:nowrap}
.ins.v{background:#bbf7d0}.ins.r{background:#fecaca}.ins.a{background:#fde68a}
tr.brecha td{background:#fee2e2}
tr.sim td{color:#6b7280}
.ins.na{opacity:.5;text-decoration:line-through}
ul.falta{margin:0;padding-left:16px}
tr.malo td{background:#fff1f2}
form.f{background:#fff;border:1px solid #dcdfe4;padding:6px 8px;margin:6px 0;display:flex;flex-wrap:wrap;gap:6px 12px;align-items:center}
form.f label{white-space:nowrap}
input,select,textarea,button{font:inherit}
textarea{width:100%;font-family:Consolas,monospace}
pre{background:#fff;border:1px solid #dcdfe4;padding:8px;overflow:auto;max-height:560px;white-space:pre-wrap}
.cifras{display:flex;flex-wrap:wrap;gap:8px;margin:6px 0}
.cifras div{background:#fff;border:1px solid #dcdfe4;padding:5px 10px}
.cifras b{display:block;font-size:16px}
.pag{margin:6px 0}
.cols{display:flex;flex-wrap:wrap;gap:6px 28px;align-items:flex-start}
svg text{font:11px system-ui,"Segoe UI",Arial,sans-serif}
svg .et{paint-order:stroke;stroke:#fff;stroke-width:3px;stroke-linejoin:round}
details{margin:4px 0}
summary{cursor:pointer;color:#1d4ed8}
td input[type=text]{width:100%;min-width:60px}
footer{color:#6b7280;margin-top:30px;font-size:12px}
"""

JS = """
document.addEventListener('click',function(ev){
  var th=ev.target.closest('table.ord thead th'); if(!th) return;
  var t=th.closest('table'), tb=t.tBodies[0]; if(!tb) return;
  var i=Array.prototype.indexOf.call(th.parentNode.children,th), d=th.dataset.d==='1'?-1:1;
  th.dataset.d=d===1?'1':'0';
  var fs=Array.prototype.slice.call(tb.rows);
  function k(r){var c=r.cells[i]; if(!c) return ''; var v=c.dataset.v; if(v!==undefined&&v!==''&&!isNaN(v)) return parseFloat(v); return c.textContent.trim().toLowerCase();}
  fs.sort(function(x,y){var p=k(x),q=k(y); if(typeof p!==typeof q){p=String(p);q=String(q);} return p<q?-d:p>q?d:0;});
  fs.forEach(function(r){tb.appendChild(r);});
});
"""

NAV = [("/subsidios", "Subsidios"), ("/", "Inicio"), ("/medidas", "Medidas"), ("/verificaciones", "Verificaciones"), ("/alertas", "Alertas"),
       ("/contratos", "Contratos"), ("/flujos", "Flujos"), ("/territorio", "Territorio"),
       ("/beneficiarios", "Beneficiarios"), ("/modelo", "Modelo"), ("/vistas", "Vistas"), ("/tablas", "Tablas"), ("/consulta", "Consulta")]
GRUPO_NAV = {"/subsidio": "/subsidios", "/contrato": "/contratos", "/documento": "/contratos", "/tabla": "/tablas", "/salida": "/"}


def pagina(ruta: str, titulo: str, cuerpo: str, ms: float) -> str:
    act = GRUPO_NAV.get(ruta, ruta)
    nav = "".join(f'<a href="{h}"{" class=act" if h == act else ""}>{e(t)}</a>' for h, t in NAV)
    return (f'<!doctype html><html lang="es"><head><meta charset="utf-8"><title>{e(titulo)} · visor piloto Cali</title>'
            f"<style>{CSS}</style></head><body><nav><b>Visor piloto Cali</b>{nav}</nav><main><h1>{e(titulo)}</h1>"
            f"{cuerpo}<footer>visor.py · base en sólo lectura · {e(DB_PATH)} (modificada {fecha_archivo(DB_PATH)}) · "
            f"página generada en {ms:.0f} ms</footer></main><script>{JS}</script></body></html>")


# ───────────────────────────────────────────────────────────── descripciones de reglas (de los docstrings)

_DESC = {"clave": None, "valor": {}}


def descripciones_reglas() -> dict:
    """{regla: (descripción, grupo, script)} leídas de los docstrings de p*.py (p. ej. p06_evaluar.py)."""
    archivos = sorted(RAIZ.glob("p*.py"))
    clave = tuple((f.name, f.stat().st_mtime) for f in archivos)
    if _DESC["clave"] == clave:
        return _DESC["valor"]
    d = {}
    for f in archivos:
        try:
            doc = ast.get_docstring(ast.parse(f.read_text(encoding="utf-8")), clean=False) or ""
        except (OSError, SyntaxError, ValueError):
            continue
        grupo, ultima, sangria = "", None, 0
        for linea in doc.splitlines():
            m = re.match(r"(\s*)(M\d+[a-z]?)\s+(\S.*)$", linea)
            if m:
                ultima = m.group(2) if m.group(2) not in d else None
                sangria = len(m.group(1))
                if ultima:
                    d[ultima] = (m.group(3).strip(), grupo, f.name)
            elif linea.strip() and ultima and len(linea) - len(linea.lstrip()) > sangria + 1:
                d[ultima] = (d[ultima][0] + " " + linea.strip(), d[ultima][1], d[ultima][2])   # continuación
            elif linea.strip():
                grupo, ultima = linea.strip(), None
            else:
                ultima = None                                   # una línea en blanco cierra la descripción
    _DESC["clave"], _DESC["valor"] = clave, d
    return d


# ───────────────────────────────────────────────────────────── 1. inicio / pipeline

def resumen_juicios(ruta: Path, etiqueta: str) -> str:
    if not ruta.exists():
        return f'<p class="vac">{e(etiqueta)}: {VACIO}</p>'
    b = Base(ruta, 5)
    try:
        if not b.hay("juicios_modelo"):
            return f'<p class="vac">{e(etiqueta)}: {VACIO} (no existe la tabla juicios_modelo)</p>'
        c = b.cols("juicios_modelo")
        grupos = [x for x in ("backend", "modelo") if x in c]
        sel = grupos + ["count(*) AS juicios"]
        if "id_documento" in c:
            sel.append("count(DISTINCT id_documento) AS documentos")
        for t in ("tokens_in", "tokens_out"):
            if t in c:
                sel.append(f"sum({t}) AS {t}")
        if "creado" in c:
            sel += ["min(creado) AS primero", "max(creado) AS ultimo"]
        sql = f"SELECT {', '.join(sel)} FROM juicios_modelo"
        if grupos:
            sql += " GROUP BY " + ", ".join(str(i + 1) for i in range(len(grupos)))
        filas = b.q(sql)
        return f"<h3>{e(etiqueta)}</h3>" + tabla(filas)
    finally:
        b.cerrar()


def pag_inicio(db: Base, p: P):
    umbral = p.flt("umbral", 0.7)
    corrida = leer_json(SALIDAS / "corrida.json")
    S = []

    def s_tablas():
        conteos_c = corrida.get("conteos") if isinstance(corrida, dict) else None
        conteos_c = conteos_c if isinstance(conteos_c, dict) else {}
        filas = []
        for t, info in db.esq.items():
            try:
                n = db.val(f"SELECT count(*) FROM {qi(t)}")
            except sqlite3.Error as ex:
                n = None
                info = dict(info, error=str(ex))
            f = {"tabla": t, "tipo": info["tipo"], "filas": n, "columnas": len(info["cols"])}
            if conteos_c:
                f["en la última corrida"] = conteos_c.get(t)
                f["cambio"] = (n - conteos_c[t]) if n is not None and isinstance(conteos_c.get(t), (int, float)) else None
            filas.append(f)
        base = (f'<p class="nota">{e(DB_PATH)} · {tam(DB_PATH.stat().st_size)} · modificada {fecha_archivo(DB_PATH)}'
                f" · {len(filas)} tablas y vistas</p>")
        idas = [f"{t} ({n})" for t, n in conteos_c.items() if t not in db.esq]
        if idas:
            base += f'<p class="nota">En la última corrida había tablas que ya no existen: {e(", ".join(idas))}</p>'
        return base + tabla(filas, fmt={"tabla": lambda v, f: a(u("/tabla", t=v), v),
                                        "cambio": lambda v, f: "" if not v else f"{v:+,}".replace(",", ".")})
    S.append(seccion("Filas por tabla", s_tablas, "tablas"))

    def s_docs():
        if not db.hay("documentos"):
            return f'<p class="vac">{VACIO}</p>'
        c = db.cols("documentos")
        cat = "categoria" if "categoria" in c else "NULL"
        met = "metodo_clasificacion" if "metodo_clasificacion" in c else "NULL"
        arch = "sum(ruta_local IS NOT NULL AND ruta_local <> '')" if "ruta_local" in c else "NULL"
        txt = "sum(tiene_texto = 1)" if "tiene_texto" in c else "NULL"
        conf = "confianza" if "confianza" in c else "NULL"
        filas = db.q(f"""SELECT {cat} AS categoria, {met} AS metodo, count(*) AS n, {arch} AS con_archivo,
                         {txt} AS con_texto, avg({conf}) AS conf_media,
                         sum({cat} IS NULL OR {cat} = '' OR {conf} IS NULL OR {conf} < ?) AS poco_confiable
                         FROM documentos GROUP BY 1, 2""", (umbral,))
        total = sum(f["n"] for f in filas)
        if not total:
            return f'<p class="vac">{VACIO}</p>'
        poco = sum(f["poco_confiable"] or 0 for f in filas)
        sin_cat = db.val(f"SELECT count(*) FROM documentos WHERE {cat} IS NULL OR {cat} = ''")
        con_arch = sum(f["con_archivo"] or 0 for f in filas)
        con_txt = sum(f["con_texto"] or 0 for f in filas)
        o = ['<div class="cifras">',
             f"<div><b>{miles(total)}</b>documentos</div>",
             f"<div><b>{miles(con_arch)}</b>con archivo local ({pct(con_arch, total)})</div>",
             f"<div><b>{miles(con_txt)}</b>con texto ({pct(con_txt, total)})</div>",
             f'<div><b>{miles(poco)}</b>sin categoría confiable: categoría vacía o confianza &lt; {umbral:g} '
             f"({pct(poco, total)}) · {a(u('/tabla', t='documentos', f_confianza='<' + format(umbral, 'g'), orden='confianza'), 'ver')}</div>",
             f"<div><b>{miles(sin_cat)}</b>con categoría vacía</div>", "</div>",
             '<p class="nota">Definición simple del visor. El benchmark de verificar.py (más abajo, si existe '
             "verificacion.json) usa una definición más fina que también mira el método y la confianza de la etapa.</p>",
             f'<form class="f" method="get" action="/"><label>umbral de confianza {texto_in("umbral", format(umbral, "g"), 5)}</label>'
             "<button>recalcular</button></form>"]
        # categoría × método
        metodos = sorted({f["metodo"] for f in filas}, key=lambda x: nat(x))
        por_cat = defaultdict(lambda: {"n": 0, "arch": 0, "txt": 0, "poco": 0, "conf": 0.0, "m": defaultdict(int)})
        for f in filas:
            d = por_cat[f["categoria"]]
            d["n"] += f["n"]
            d["arch"] += f["con_archivo"] or 0
            d["txt"] += f["con_texto"] or 0
            d["poco"] += f["poco_confiable"] or 0
            d["conf"] += (f["conf_media"] or 0) * f["n"]
            d["m"][f["metodo"]] += f["n"]
        t = ['<div class="sc"><table class="ord"><thead><tr><th>categoría</th><th>total</th>']
        t += [f"<th>método: {e('(vacío)' if m is None else m)}</th>" for m in metodos]
        t.append(f"<th>con archivo</th><th>con texto</th><th>confianza media</th><th>conf. &lt; {umbral:g}</th></tr></thead><tbody>")

        def fl(cv):
            return ("null" if cv is None else "=" + str(cv))
        for cv, d in sorted(por_cat.items(), key=lambda kv_: -kv_[1]["n"]):
            t.append(f"<tr><th>{a(u('/tabla', t='documentos', f_categoria=fl(cv)), '(vacío)' if cv is None else cv)}</th>"
                     f'<td class="num" data-v="{d["n"]}">{miles(d["n"])}</td>')
            for m in metodos:
                n = d["m"].get(m, 0)
                if n:
                    h = a(u("/tabla", t="documentos", f_categoria=fl(cv), f_metodo_clasificacion=fl(m)), miles(n))
                    t.append(f'<td class="num" data-v="{n}">{h}</td>')
                else:
                    t.append('<td class="num nul" data-v="0">·</td>')
            t.append(f'<td class="num" data-v="{d["arch"]}">{miles(d["arch"])}</td>'
                     f'<td class="num" data-v="{d["txt"]}">{miles(d["txt"])}</td>'
                     f'<td class="num" data-v="{d["conf"] / d["n"]:.4f}">{d["conf"] / d["n"]:.2f}</td>'
                     f'<td class="num" data-v="{d["poco"]}">{miles(d["poco"]) if d["poco"] else "·"}</td></tr>')
        t.append("</tbody></table></div>")
        o.append("<h3>Categoría × método de clasificación</h3>" + "".join(t))
        if "etapa" in c:
            et = db.q(f"""SELECT etapa, count(*) AS documentos, {arch} AS con_archivo, {txt} AS con_texto,
                          count(DISTINCT contrato_id) AS contratos FROM documentos GROUP BY 1 ORDER BY 2 DESC""")
            o.append("<h3>Por etapa</h3>" + tabla(et, fmt={"etapa": lambda v, f: a(
                u("/tabla", t="documentos", f_etapa=fl(v)), "(vacío)" if v is None else v)}))
        return "".join(o)
    S.append(seccion("Documentos: clasificación y archivos", s_docs, "documentos"))

    def s_extr():
        o = []
        if db.hay("extracciones", "campo"):
            met = "metodo" if "metodo" in db.cols("extracciones") else "NULL"
            filas = db.q(f"SELECT campo, {met} AS metodo, count(*) AS n FROM extracciones GROUP BY 1, 2")
            o.append("<div><h3>Extracciones: campo × método</h3>" + pivote(
                filas, "campo", "metodo", url=lambda f, c: u("/tabla", t="extracciones", f_campo="=" + f if f else None,
                                                               f_metodo="=" + c if c else None)) + "</div>")
        if db.hay("actividades_informe", "resultado"):
            met = "metodo" if "metodo" in db.cols("actividades_informe") else "NULL"
            filas = db.q(f"SELECT resultado, {met} AS metodo, count(*) AS n FROM actividades_informe GROUP BY 1, 2")
            o.append("<div><h3>Actividades de informes: resultado × método</h3>" + pivote(
                filas, "resultado", "metodo", url=lambda f, c: u("/tabla", t="actividades_informe",
                                                                  f_resultado="=" + f if f else None,
                                                                  f_metodo="=" + c if c else None)) + "</div>")
        if db.hay("verificaciones", "regla", "resultado"):
            n = db.val("SELECT count(*) FROM verificaciones")
            nr = db.val("SELECT count(DISTINCT regla) FROM verificaciones")
            ult = db.val("SELECT max(calculado_en) FROM verificaciones") if "calculado_en" in db.cols("verificaciones") else None
            o.append(f"<div><h3>Medidas</h3><p>{miles(n)} verificaciones de {nr} reglas"
                     f"{' · calculadas ' + e(ult) + ' (UTC)' if ult else ''} · {a('/medidas', 'ver matriz')}</p></div>")
        return '<div class="cols">' + "".join(o) + "</div>" if o else f'<p class="vac">{VACIO}</p>'
    S.append(seccion("Extracciones y juicios guardados", s_extr, "extracciones"))

    def s_modelo():
        o = [resumen_juicios(CACHE_PATH, f"Caché del modelo ({CACHE_PATH.name})")]
        if db.hay("juicios_modelo"):
            o.append(resumen_juicios(DB_PATH, f"Tabla juicios_modelo dentro de {DB_PATH.name}"))
        return "".join(o)
    S.append(seccion("Modelo: juicios y tokens", s_modelo, "modelo"))

    def s_corrida():
        ruta = SALIDAS / "corrida.json"
        if corrida is None:
            return f'<p class="vac">{VACIO} (no existe {e(ruta.name)})</p>'
        if not isinstance(corrida, dict):
            return json_html(corrida)
        cab = {k: v for k, v in corrida.items() if k not in ("pasos", "conteos")}
        o = [f'<p class="nota">{e(ruta.name)} · escrito {fecha_archivo(ruta)}</p>', json_html(cab)]
        pasos = corrida.get("pasos")
        if isinstance(pasos, list) and pasos and all(isinstance(x, dict) for x in pasos):
            seg = sum(x.get("segundos") or 0 for x in pasos if isinstance(x.get("segundos"), (int, float)))
            mal = [x for x in pasos if x.get("codigo") not in (0, None)]
            o.append(f"<p>{len(pasos)} pasos · {seg:.0f} s en total · "
                     + (f'<span class="ins r">{len(mal)} con código distinto de 0</span>' if mal
                        else '<span class="ins v">todos con código 0</span>') + "</p>")
            o.append(tabla(pasos, fila_cls=lambda f: "brecha" if f.get("codigo") not in (0, None) else ""))
        elif pasos is not None:
            o.append(json_html(pasos))
        if corrida.get("conteos"):
            o.append('<p class="nota">Los conteos de la corrida están arriba, junto a los actuales (columna «cambio»).</p>')
        return "".join(o)
    S.append(seccion("Última corrida del pipeline (corrida.json)", s_corrida, "corrida"))

    def s_bench():
        ruta = SALIDAS / "verificacion.json"
        v = leer_json(ruta)
        if v is None:
            return f'<p class="vac">{VACIO} (no existe {e(ruta.name)})</p>'
        return f'<p class="nota">{e(ruta.name)} · escrito {fecha_archivo(ruta)}</p>' + json_html(v)
    S.append(seccion("Benchmarks (verificacion.json)", s_bench, "benchmarks"))

    def s_salidas():
        o = []
        if SALIDAS.is_dir():
            fs = [{"archivo": f.name, "tamaño": f.stat().st_size, "modificado": fecha_archivo(f)}
                  for f in sorted(SALIDAS.iterdir()) if f.is_file()]
            o.append(tabla(fs, fmt={"archivo": lambda v, f: a(u("/salida", f=v), v),
                                    "tamaño": lambda v, f: tam(v)}))
        logs = sorted(DATOS.glob("*.log"))
        for lg in logs:
            try:
                cola = lg.read_text(encoding="utf-8", errors="replace").splitlines()[-15:]
            except OSError:
                continue
            o.append(f"<details><summary>{e(lg.name)} · {tam(lg.stat().st_size)} · {fecha_archivo(lg)} (últimas líneas)"
                     f"</summary><pre>{e(chr(10).join(cola))}</pre></details>")
        return "".join(o) or f'<p class="vac">{VACIO}</p>'
    S.append(seccion("Archivos de salida y bitácoras", s_salidas, "salidas"))
    return "Inicio · estado del pipeline", "".join(S)


def pag_salida(db: Base, p: P):
    nombre = p.get("f")
    permitidos = {f.name: f for f in SALIDAS.iterdir() if f.is_file()} if SALIDAS.is_dir() else {}
    ruta = permitidos.get(nombre)
    if not ruta:
        return "Archivo de salida", f'<p class="vac">No existe «{e(nombre)}» en datos/salidas.</p>'
    n = p.int("n", 300, 1, 5000)
    cab = f'<p class="nota">{e(ruta)} · {tam(ruta.stat().st_size)} · {fecha_archivo(ruta)}</p>'
    if ruta.suffix.lower() == ".csv":
        with open(ruta, encoding="utf-8-sig", newline="") as fh:
            lector = csv.DictReader(fh)
            filas = []
            for i, f in enumerate(lector):
                if i >= n:
                    break
                filas.append(f)
        return f"Salida: {nombre}", cab + f'<p class="nota">primeras {len(filas)} filas ({a(p.url("/salida", n=5000), "ver hasta 5.000")})</p>' + tabla(filas)
    if ruta.suffix.lower() == ".json":
        txt = ruta.read_text(encoding="utf-8-sig", errors="replace")
        return f"Salida: {nombre}", cab + f"<pre>{e(txt[:300000])}</pre>"
    txt = ruta.read_text(encoding="utf-8", errors="replace")
    return f"Salida: {nombre}", cab + f"<pre>{e(txt[-200000:])}</pre>"


# ───────────────────────────────────────────────────────────── 2. medidas, verificaciones, alertas

ORDEN_RESULTADOS = ["cumple", "no_cumple", "sin_info", "no_aplica"]
NO_APLICA = {"no_aplica"}
EVALUADOS = ("cumple", "no_cumple")


def pag_medidas(db: Base, p: P):
    S = []
    desc = descripciones_reglas()

    def s_matriz():
        if not db.hay("verificaciones", "regla", "resultado"):
            return f'<p class="vac">{VACIO}</p>'
        filas = db.q("SELECT regla, resultado, count(*) AS n FROM verificaciones GROUP BY 1, 2")
        if not filas:
            return f'<p class="vac">{VACIO}</p>'
        tipos = {}
        if "objeto_tipo" in db.cols("verificaciones"):
            tipos = {r["regla"]: r["t"] for r in db.q(
                "SELECT regla, group_concat(DISTINCT objeto_tipo) AS t FROM verificaciones GROUP BY 1")}
        alertas = {}
        if db.hay("alertas", "tipo"):
            sev = "group_concat(DISTINCT severidad)" if "severidad" in db.cols("alertas") else "NULL"
            alertas = {r["tipo"]: r for r in db.q(f"SELECT tipo, count(*) AS n, {sev} AS sev FROM alertas GROUP BY 1")}
        m = defaultdict(dict)
        for f in filas:
            m[f["regla"]][f["resultado"]] = f["n"]
        res = sorted({f["resultado"] for f in filas}, key=lambda x: nat(x))
        res = [r for r in ORDEN_RESULTADOS if r in res] + [r for r in res if r not in ORDEN_RESULTADOS]
        o = ['<p class="nota">Cada celda: conteo y, debajo, % sobre las verificaciones que aplican (total menos '
             "«no_aplica»). «% incumple» = no_cumple / (cumple + no_cumple). Clic en un número para ver la lista.</p>",
             '<div class="sc"><table class="ord"><thead><tr><th>regla</th><th>qué mide</th><th>objeto</th>']
        o += [f"<th>{e(r)}</th>" for r in res]
        o.append("<th>aplican</th><th>% incumple (de evaluados)</th><th>alertas</th></tr></thead><tbody>")
        for regla in sorted(m, key=nat):
            d = m[regla]
            aplican = sum(n for r, n in d.items() if r not in NO_APLICA)
            ev = sum(d.get(r, 0) for r in EVALUADOS)
            ds = desc.get(regla)
            o.append(f"<tr><th>{a(u('/verificaciones', regla=regla), regla)}</th>"
                     f"<td>{e(ds[0]) if ds else '<span class=nul>(sin descripción en los scripts)</span>'}"
                     f"{'<br><small class=nota>' + e(ds[1]) + ' · ' + e(ds[2]) + '</small>' if ds else ''}</td>"
                     f"<td>{e(tipos.get(regla, ''))}</td>")
            for r in res:
                n = d.get(r, 0)
                if not n:
                    o.append('<td class="num nul" data-v="0">·</td>')
                    continue
                por = "" if r in NO_APLICA else f"<br><small>{pct(n, aplican)}</small>"
                o.append(f'<td class="num" data-v="{n}">{a(u("/verificaciones", regla=regla, resultado=r), miles(n))}{por}</td>')
            inc = d.get("no_cumple", 0)
            al = alertas.get(regla)
            o.append(f'<td class="num" data-v="{aplican}">{miles(aplican)}</td>'
                     f'<td class="num" data-v="{(inc / ev) if ev else -1}">{pct(inc, ev)} <small>({inc}/{ev})</small></td>'
                     f'<td class="num" data-v="{al["n"] if al else 0}">'
                     + (a(u("/alertas", tipo=regla), miles(al["n"])) + f" <small>{e(al['sev'] or '')}</small>" if al else "·")
                     + "</td></tr>")
        o.append("</tbody></table></div>")
        sin_desc = [r for r in m if r not in desc]
        if sin_desc:
            o.append(f'<p class="nota">Reglas sin descripción en los docstrings de p*.py: {e(", ".join(sorted(sin_desc, key=nat)))}</p>')
        return "".join(o)
    S.append(seccion("Matriz regla × resultado", s_matriz, "matriz"))

    def s_alertas():
        if not db.hay("alertas", "tipo"):
            return f'<p class="vac">{VACIO}</p>'
        c = db.cols("alertas")
        sev = "severidad" if "severidad" in c else "NULL"
        est = "estado" if "estado" in c else "NULL"
        filas = db.q(f"SELECT tipo, {sev} AS severidad, {est} AS estado, count(*) AS n FROM alertas GROUP BY 1, 2, 3")
        if not filas:
            return f'<p class="vac">{VACIO}</p>'
        filas.sort(key=lambda f: nat(f["tipo"]))
        return (f'<p>{a("/alertas", "ver todas las alertas con filtros")}</p>'
                + tabla(filas, fmt={"n": lambda v, f: a(u("/alertas", tipo=f["tipo"], severidad=f["severidad"],
                                                         estado=f["estado"]), miles(v)),
                                    "tipo": lambda v, f: e(v) + (f" <small class=nota>{e(desc[v][0])}</small>" if v in desc else ""),
                                    "estado": lambda v, f: insignia(v)}))
    S.append(seccion("Alertas por tipo, severidad y estado", s_alertas, "alertas"))

    def s_cumpl():
        if not db.hay("actividades_informe", "resultado"):
            return f'<p class="vac">{VACIO}</p>'
        filas = db.q("SELECT resultado, count(*) AS obligaciones, count(DISTINCT contrato_id) AS contratos, "
                     "count(DISTINCT id_documento) AS informes, round(avg(probabilidad), 3) AS prob_media "
                     "FROM actividades_informe GROUP BY 1 ORDER BY 2 DESC")
        return ('<p class="nota">Juicio por obligación en cada informe (p09). Detalle en la ficha de cada contrato.</p>'
                + tabla(filas, fmt={"resultado": lambda v, f: a(u("/tabla", t="actividades_informe",
                                                                  f_resultado="=" + str(v)), v)}))
    S.append(seccion("Cumplimiento de actividades en informes", s_cumpl, "actividades"))
    return "Medidas", "".join(S)


def distintos(db: Base, tabla_: str, col: str, limite: int = 300) -> list:
    if not db.hay(tabla_, col):
        return []
    filas = db.q(f"SELECT {qi(col)} AS v, count(*) AS n FROM {qi(tabla_)} GROUP BY 1 ORDER BY 2 DESC LIMIT ?", (limite,))
    return [(f["v"], f"{f['v']} ({miles(f['n'])})") for f in filas if f["v"] not in (None, "")]


def enlace_objeto(tipo, oid) -> str:
    if oid is None:
        return '<span class="nul">·</span>'
    if tipo == "contrato":
        return a(u("/contrato", id=oid), oid)
    destino = {"programa": "programas", "ayuda": "ayudas", "documento": "documentos", "proyecto": "proyectos"}.get(tipo)
    if tipo == "documento":
        return a(u("/documento", id=oid), oid)
    if destino:
        return a(u("/tabla", t=destino, f_id="=" + str(oid)), oid)
    return e(oid)


def pag_verificaciones(db: Base, p: P):
    if not db.hay("verificaciones", "regla", "resultado"):
        return "Verificaciones", f'<p class="vac">{VACIO}</p>'
    c = db.cols("verificaciones")
    regla, resultado, otipo, q = p.get("regla"), p.get("resultado"), p.get("objeto_tipo"), p.get("q")
    por, pag = p.int("n", 200, 10, 2000), p.int("p", 1, 1)
    con_c = db.hay("contratos", "id_contrato") and "objeto_id" in c
    cc = db.cols("contratos")
    extra = [x for x in ("contratista", "valor", "referencia") if x in cc] if con_c else []
    sel = "v.*" + "".join(f", c.{x} AS {x}" for x in extra)
    join = (" LEFT JOIN contratos c ON c.id_contrato = v.objeto_id"
            + (" AND v.objeto_tipo = 'contrato'" if "objeto_tipo" in c else "")) if con_c else ""
    w, args = [], []
    if regla:
        w.append("v.regla = ?"); args.append(regla)
    if resultado:
        w.append("v.resultado = ?"); args.append(resultado)
    if otipo and "objeto_tipo" in c:
        w.append("v.objeto_tipo = ?"); args.append(otipo)
    if q:
        campos = [f"v.{x}" for x in ("objeto_id", "esperado", "observado", "detalle") if x in c]
        campos += [f"c.{x}" for x in extra if x != "valor"]
        w.append("(" + " OR ".join(f"sinac({x}) LIKE ?" for x in campos) + ")")
        args += [f"%{sinac(q)}%"] * len(campos)
    donde = " WHERE " + " AND ".join(w) if w else ""
    total = db.val(f"SELECT count(*) FROM verificaciones v{join}{donde}", args)
    filas = db.q(f"SELECT {sel} FROM verificaciones v{join}{donde} ORDER BY length(v.regla), v.regla, v.resultado, "
                 f"{'c.valor DESC,' if 'valor' in extra else ''} v.objeto_id LIMIT ? OFFSET ?", args + [por, (pag - 1) * por])
    desc = descripciones_reglas()
    reglas = sorted(distintos(db, "verificaciones", "regla"), key=lambda x: nat(x[0]))
    form = ('<form class="f" method="get" action="/verificaciones">'
            f'<label>regla {select("regla", reglas, regla)}</label>'
            f'<label>resultado {select("resultado", distintos(db, "verificaciones", "resultado"), resultado)}</label>'
            f'<label>objeto {select("objeto_tipo", distintos(db, "verificaciones", "objeto_tipo"), otipo)}</label>'
            f'<label>texto {texto_in("q", q, 30, "contratista, detalle, id…")}</label>'
            f'<button>filtrar</button> {a("/verificaciones", "limpiar")} · {a("/medidas", "matriz")}</form>')
    info = ""
    if regla:
        ds = desc.get(regla)
        info = f'<p class="nota"><b>{e(regla)}</b>: {e(ds[0]) if ds else "(sin descripción en los scripts)"}</p>'
        if con_c and db.hay("verificaciones", "objeto_tipo"):
            info += f'<p>{a(u("/contratos", regla=regla, res=resultado), "ver estos contratos en la lista de contratos")}</p>'
    cols = [x for x in ("regla", "resultado", "objeto_tipo", "objeto_id", "contratista", "valor", "esperado",
                        "observado", "detalle", "calculado_en") if x in c or x in extra]
    t = tabla(filas, cols, n_txt=600, fmt={
        "objeto_id": lambda v, f: enlace_objeto(f.get("objeto_tipo", "contrato"), v),
        "regla": lambda v, f: f'<span title="{e(desc[v][0]) if v in desc else ""}">{e(v)}</span>'})
    return "Verificaciones", form + info + paginador(p, "/verificaciones", total, por, pag) + t


def pag_alertas(db: Base, p: P):
    if not db.hay("alertas"):
        return "Alertas", f'<p class="vac">{VACIO}</p>'
    c = db.cols("alertas")
    tipo, sev, est, q = p.get("tipo"), p.get("severidad"), p.get("estado"), p.get("q")
    por, pag = p.int("n", 200, 10, 2000), p.int("p", 1, 1)
    con_c = db.hay("contratos", "id_contrato") and "contrato_id" in c
    cc = db.cols("contratos")
    extra = [x for x in ("contratista", "valor", "fecha_fin") if x in cc] if con_c else []
    sel = "a.*" + "".join(f", c.{x} AS {x}" for x in extra)
    join = " LEFT JOIN contratos c ON c.id_contrato = a.contrato_id" if con_c else ""
    w, args = [], []
    for col, v in (("tipo", tipo), ("severidad", sev), ("estado", est)):
        if v and col in c:
            w.append(f"a.{col} = ?"); args.append(v)
    if q:
        campos = [f"a.{x}" for x in ("detalle", "contrato_id", "programa_id", "ayuda_id") if x in c]
        campos += [f"c.{x}" for x in extra if x == "contratista"]
        w.append("(" + " OR ".join(f"sinac({x}) LIKE ?" for x in campos) + ")")
        args += [f"%{sinac(q)}%"] * len(campos)
    donde = " WHERE " + " AND ".join(w) if w else ""
    orden = p.get("orden", "valor" if "valor" in extra else "")
    ordenes = {"valor": "c.valor DESC", "reciente": "a.id DESC" if "id" in c else "1", "tipo": "length(a.tipo), a.tipo"}
    total = db.val(f"SELECT count(*) FROM alertas a{join}{donde}", args)
    filas = db.q(f"SELECT {sel} FROM alertas a{join}{donde} ORDER BY {ordenes.get(orden, '1')} LIMIT ? OFFSET ?",
                 args + [por, (pag - 1) * por])
    tipos = sorted(distintos(db, "alertas", "tipo"), key=lambda x: nat(x[0]))
    form = ('<form class="f" method="get" action="/alertas">'
            f'<label>tipo {select("tipo", tipos, tipo)}</label>'
            f'<label>severidad {select("severidad", distintos(db, "alertas", "severidad"), sev)}</label>'
            f'<label>estado {select("estado", distintos(db, "alertas", "estado"), est)}</label>'
            f'<label>texto {texto_in("q", q, 30, "detalle, contratista, id…")}</label>'
            f'<label>orden {select("orden", [("valor", "valor del contrato"), ("reciente", "más recientes"), ("tipo", "tipo")], orden, None)}</label>'
            f'<button>filtrar</button> {a("/alertas", "limpiar")}</form>')
    desc = descripciones_reglas()
    info = f'<p class="nota"><b>{e(tipo)}</b>: {e(desc[tipo][0])}</p>' if tipo in desc else ""
    cols = [x for x in ("id", "tipo", "severidad", "estado", "contrato_id", "contratista", "valor", "fecha_fin",
                        "programa_id", "ayuda_id", "detalle", "creada") if x in c or x in extra]
    t = tabla(filas, cols, n_txt=600, fmt={
        "estado": lambda v, f: insignia(v),
        "programa_id": lambda v, f: enlace_objeto("programa", v),
        "ayuda_id": lambda v, f: enlace_objeto("ayuda", v)})
    return "Alertas", form + info + paginador(p, "/alertas", total, por, pag) + t


# ───────────────────────────────────────────────────────────── 3. contratos

def pag_contratos(db: Base, p: P):
    if not db.hay("contratos", "id_contrato"):
        return "Contratos", f'<p class="vac">{VACIO}</p>'
    C = db.cols("contratos")
    q = p.get("q")
    por, pag = p.int("n", 100, 10, 2000), p.int("p", 1, 1)
    w, args = [], []
    if q:
        busc = [x for x in ("id_contrato", "referencia", "proceso", "contratista", "documento_contratista", "objeto",
                            "operador_mencionado") if x in C]
        w.append("(" + " OR ".join(f"sinac(c.{x}) LIKE ?" for x in busc) + ")")
        args += [f"%{sinac(q)}%"] * len(busc)
    hay_al = db.hay("alertas", "contrato_id")
    hay_doc = db.hay("documentos", "contrato_id")
    hay_pg = db.hay("pagos", "contrato_id")
    hay_ver = db.hay("verificaciones", "objeto_id", "regla", "resultado")
    if p.get("alertas") and hay_al:
        tipo_al = p.get("tipo_alerta")
        w.append("c.id_contrato IN (SELECT a.contrato_id FROM alertas a" + (" WHERE a.tipo = ?" if tipo_al else "") + ")")
        if tipo_al:
            args.append(tipo_al)
    etapa_doc = p.get("etapa_doc")
    if etapa_doc and hay_doc and "etapa" in db.cols("documentos"):
        w.append("c.id_contrato IN (SELECT d.contrato_id FROM documentos d WHERE d.etapa = ?)")
        args.append(etapa_doc)
    if p.get("canaliza") and "canaliza_apoyos" in C:
        w.append("c.canaliza_apoyos = 1")
    hay_alc = db.hay("contrato_alcance", "contrato_id", "alcance")
    # Sin ningún filtro, la lista arranca en los contratos de apoyos: el resto es contratación general.
    alc = p.get("alcance") or ("apoyos" if hay_alc and not (set(p.d) - {"n", "p", "orden"}) else "todos")
    if hay_alc and alc != "todos":
        marcas = ALCANCE_APOYOS if alc == "apoyos" else (alc,)
        w.append(f"c.id_contrato IN (SELECT x.contrato_id FROM contrato_alcance x WHERE x.alcance IN ({', '.join('?' * len(marcas))}))")
        args += list(marcas)
    if p.get("pagos") and hay_pg:
        w.append("c.id_contrato IN (SELECT g.contrato_id FROM pagos g)")
    for col in ("origen", "tipo_contrato", "entidad_id", "estado", "programa_id", "modalidad"):
        v = p.get(col)
        if v and col in C:
            w.append(f"c.{col} = ?"); args.append(v)
    regla, res = p.get("regla"), p.get("res")
    if regla and hay_ver:
        w.append("c.id_contrato IN (SELECT v.objeto_id FROM verificaciones v WHERE v.regla = ?"
                 + (" AND v.resultado = ?" if res else "") + ")")
        args.append(regla)
        if res:
            args.append(res)
    donde = " WHERE " + " AND ".join(w) if w else ""
    joins, sel = "", ["c.*"]
    if db.hay("entidades", "id", "nombre") and "entidad_id" in C:
        joins += " LEFT JOIN entidades e ON e.id = c.entidad_id"
        sel.append("e.nombre AS entidad")
    if hay_alc:
        joins += " LEFT JOIN contrato_alcance ca ON ca.contrato_id = c.id_contrato"
        sel += ["ca.alcance", "ca.programa_id AS programa_apoyo"]
    if hay_doc:
        arch = "sum(ruta_local IS NOT NULL AND ruta_local <> '')" if "ruta_local" in db.cols("documentos") else "NULL"
        joins += f" LEFT JOIN (SELECT contrato_id, count(*) AS n_docs, {arch} AS n_archivos FROM documentos GROUP BY 1) nd ON nd.contrato_id = c.id_contrato"
        sel += ["nd.n_docs", "nd.n_archivos"]
    if hay_al:
        joins += " LEFT JOIN (SELECT contrato_id, count(*) AS n_alertas, group_concat(DISTINCT tipo) AS alertas FROM alertas GROUP BY 1) na ON na.contrato_id = c.id_contrato"
        sel += ["na.n_alertas", "na.alertas"]
    if hay_pg:
        vt = "sum(valor_total)" if "valor_total" in db.cols("pagos") else "NULL"
        joins += f" LEFT JOIN (SELECT contrato_id, count(*) AS n_facturas, {vt} AS facturas_total FROM pagos GROUP BY 1) np ON np.contrato_id = c.id_contrato"
        sel += ["np.n_facturas", "np.facturas_total"]
    hay_act = db.hay("actividades_informe", "contrato_id", "resultado")
    if hay_act:
        joins += (f" LEFT JOIN (SELECT contrato_id, count(DISTINCT id_documento) AS informes_juzgados,"
                  f" 1.0 * sum(resultado IN {CONCRETA}) / nullif(sum(resultado IN {JUZGABLE}), 0) AS pct_actividad_concreta,"
                  f" 1.0 * sum(resultado = 'realizada_con_evidencia') / nullif(sum(resultado IN {JUZGABLE}), 0) AS pct_con_evidencia"
                  f" FROM actividades_informe WHERE n > 0 GROUP BY 1) ac ON ac.contrato_id = c.id_contrato")
        sel += ["ac.informes_juzgados", "ac.pct_actividad_concreta", "ac.pct_con_evidencia"]
        if hay_doc and "categoria" in db.cols("documentos"):
            joins += (" LEFT JOIN (SELECT contrato_id, count(*) AS informes_publicados FROM documentos"
                      " WHERE categoria IN ('informe_supervision', 'informe_contratista') GROUP BY 1) ip ON ip.contrato_id = c.id_contrato")
            sel.insert(len(sel) - 3, "COALESCE(ip.informes_publicados, 0) AS informes_publicados")
        if p.get("con_cumplimiento"):
            w.append("c.id_contrato IN (SELECT contrato_id FROM actividades_informe WHERE n > 0)")
            donde = " WHERE " + " AND ".join(w)
    ordenes = {"valor": "c.valor DESC", "valor_asc": "c.valor ASC", "pagado": "c.valor_pagado DESC",
               "cumplimiento": "ac.pct_actividad_concreta IS NULL, ac.pct_actividad_concreta ASC",
               "firma": "c.fecha_firma DESC", "fin": "c.fecha_fin ASC", "contratista": "c.contratista",
               "alertas": "na.n_alertas DESC", "docs": "nd.n_docs DESC", "facturas": "np.facturas_total DESC"}
    disponibles = {k: v for k, v in ordenes.items()
                   if (not v.startswith("c.") or v.split()[0][2:] in C)
                   and (not v.startswith("na.") or hay_al) and (not v.startswith("nd.") or hay_doc)
                   and (not v.startswith("np.") or hay_pg) and (not v.startswith("ac.") or hay_act)}
    orden = p.get("orden", "valor")
    ob = disponibles.get(orden) or next(iter(disponibles.values()), "1")
    sumas = ["count(*) AS n"] + [f"sum(c.{x}) AS {x}" for x in ("valor", "valor_pagado", "valor_facturado") if x in C]
    tot = db.uno(f"SELECT {', '.join(sumas)} FROM contratos c{donde}", args)
    filas = db.q(f"SELECT {', '.join(sel)} FROM contratos c{joins}{donde} ORDER BY {ob} NULLS LAST, c.id_contrato "
                 f"LIMIT ? OFFSET ?", args + [por, (pag - 1) * por])
    ents = []
    if db.hay("entidades", "id", "nombre") and "entidad_id" in C:
        ents = [(f["id"], f"{f['nombre'][:60]} ({f['n']})") for f in db.q(
            "SELECT e.id, e.nombre, count(*) AS n FROM contratos c JOIN entidades e ON e.id = c.entidad_id "
            "GROUP BY 1 ORDER BY 3 DESC")]
    etq_orden = {"valor": "valor ↓", "valor_asc": "valor ↑", "pagado": "pagado ↓", "firma": "firma (reciente)",
                 "fin": "fecha fin", "contratista": "contratista", "alertas": "nº alertas", "docs": "nº documentos",
                 "facturas": "facturas $", "cumplimiento": "% cumplimiento (peor primero)"}
    form = ['<form class="f" method="get" action="/contratos">',
            f'<label>buscar {texto_in("q", q, 34, "contratista, objeto, id, referencia, NIT")}</label>',
            f'<label>orden {select("orden", [(k, etq_orden[k]) for k in disponibles], orden, None)}</label>']
    if hay_al:
        form.append(casilla("alertas", "con alertas", bool(p.get("alertas"))))
        form.append(f'<label>tipo de alerta {select("tipo_alerta", sorted(distintos(db, "alertas", "tipo"), key=lambda x: nat(x[0])), p.get("tipo_alerta"))}</label>')
    if hay_doc:
        form.append(f'<label>con documentos de etapa {select("etapa_doc", distintos(db, "documentos", "etapa"), etapa_doc, "(cualquiera)")}</label>')
    if hay_alc:
        form.append(f'<label>alcance {select("alcance", [(k, v) for k, v in ETQ_ALCANCE.items()], alc, None)}</label>')
    if "canaliza_apoyos" in C:
        form.append(casilla("canaliza", "canaliza apoyos", bool(p.get("canaliza"))))
    if hay_pg:
        form.append(casilla("pagos", "con facturas", bool(p.get("pagos"))))
    if hay_act:
        form.append(casilla("con_cumplimiento", "con cumplimiento medido", bool(p.get("con_cumplimiento"))))
    for col, etiqueta in (("origen", "origen"), ("tipo_contrato", "tipo"), ("estado", "estado")):
        if col in C:
            form.append(f'<label>{etiqueta} {select(col, distintos(db, "contratos", col), p.get(col))}</label>')
    if ents:
        form.append(f'<label>entidad {select("entidad_id", ents, p.get("entidad_id"))}</label>')
    if hay_ver:
        form.append(f'<label>regla {select("regla", sorted(distintos(db, "verificaciones", "regla"), key=lambda x: nat(x[0])), regla)}</label>')
        form.append(f'<label>resultado {select("res", distintos(db, "verificaciones", "resultado"), res)}</label>')
    form.append(f'<button>filtrar</button> {a("/contratos", "limpiar")} · {a(u("/contratos", alcance="todos"), "ver todos los contratos")}'
                + (f' · <b>{a(u("/contratos", alcance="todos", con_cumplimiento="1", orden="cumplimiento"), "ver el cumplimiento de todos los contratos")}</b>'
                   if hay_act else "") + '</form>')
    if hay_alc and alc != "todos":
        form.append(f'<p class="nota">Mostrando sólo: <b>{e(ETQ_ALCANCE.get(alc, alc))}</b>. La contratación general de la '
                    f'emergencia está en {a(p.url("/contratos", alcance="todos"), "todos los contratos")}.'
                    + (' Ojo: los filtros se suman; «con cumplimiento medido» aquí sólo deja los contratos de apoyos que tienen '
                       'informes leídos. El cumplimiento de todos está en '
                       + a(u("/contratos", alcance="todos", con_cumplimiento="1", orden="cumplimiento"), "este enlace") + "."
                       if hay_act else "") + "</p>")
    cifras = (f'<div class="cifras"><div><b>{miles(tot["n"])}</b>contratos</div>'
              + "".join(f"<div><b>{pesos_m(tot.get(x))}</b>{etq}</div>" for x, etq in (
                  ("valor", "valor contratado"), ("valor_facturado", "facturado (SECOP)"), ("valor_pagado", "pagado (SECOP)"))
                  if x in tot) + "</div>")
    cols = [x for x in ("id_contrato", "referencia", "contratista", "documento_contratista", "entidad", "tipo_contrato",
                        "alcance", "programa_apoyo", "objeto", "valor", "valor_facturado", "valor_pagado", "fecha_firma", "fecha_inicio", "fecha_fin",
                        "estado", "origen", "canaliza_apoyos", "operador_mencionado", "n_docs", "n_archivos",
                        "informes_publicados", "informes_juzgados", "pct_actividad_concreta", "pct_con_evidencia",
                        "n_facturas", "facturas_total", "n_alertas", "alertas")
            if filas and x in filas[0]]
    t = tabla(filas, cols, n_txt=110, etq={"documento_contratista": "doc. contratista", "canaliza_apoyos": "canaliza",
                                           "operador_mencionado": "operador", "facturas_total": "facturas $",
                                           "informes_juzgados": "informes juzgados", "informes_publicados": "informes publicados",
                                           "pct_actividad_concreta": "% cumplimiento (actividad concreta)",
                                           "pct_con_evidencia": "% con evidencia"},
              fmt={"facturas_total": lambda v, f: pesos(v) if v is not None else '<span class="nul">·</span>',
                   "pct_actividad_concreta": pct_cump, "pct_con_evidencia": pct_cump,
                   "informes_publicados": lambda v, f: (e(v) if v else '<span class="ins a" title="no hay informe aparte: se '
                                                        'leyó la cuenta de cobro o el acta">0 · se leyó otro doc.</span>'
                                                        if f.get("informes_juzgados") else '<span class="ins r" title="SECOP no '
                                                        'tiene informes de ejecución de este contrato">no publica</span>'),
                   "documento_contratista": lambda v, f: a(u("/contratos", q=v), v) if v else "",
                   "canaliza_apoyos": lambda v, f: "sí" if v else '<span class="nul">·</span>',
                   "programa_apoyo": lambda v, f: a(u("/subsidio", id=v), v) if v else '<span class="nul">·</span>'})
    return "Contratos", "".join(form) + cifras + paginador(p, "/contratos", tot["n"], por, pag) + t


def enlaces_doc(f: dict) -> str:
    o = []
    if f.get("url") and re.match(r"https?://", str(f["url"])):
        o.append(a(f["url"], "SECOP ↗", ext=True))
    if f.get("ruta_local"):
        o.append(a(u("/archivo", id=f["id_documento"]), "archivo") if Path(f["ruta_local"]).exists()
                 else '<span class="nul" title="la ruta_local no existe en este equipo">sin archivo</span>')
    if f.get("id_documento") and re.fullmatch(r"[\w.\-]+", str(f["id_documento"])) and (TEXTOS / f"{f['id_documento']}.txt").exists():
        o.append(a(u("/documento", id=f["id_documento"]) + "#texto", "texto"))
    return " · ".join(o)


def pag_contrato(db: Base, p: P):
    cid = p.get("id")
    if not db.hay("contratos", "id_contrato"):
        return "Contrato", f'<p class="vac">{VACIO}</p>'
    c = db.uno("SELECT * FROM contratos WHERE id_contrato = ?", (cid,))
    if not c:
        return "Contrato", (f'<p class="vac">No hay ningún contrato con id «{e(cid)}».</p>'
                            f'<p>{a(u("/contratos", q=cid), "buscarlo en la lista")}</p>')
    S, desc = [], descripciones_reglas()
    cubiertas = {"contratos", "pagos", "documentos", "alertas", "actividades_informe", "contrato_proyecto"}

    def s_datos():
        d = dict(c)
        if c.get("entidad_id") and db.hay("entidades", "id", "nombre"):
            ent = db.uno("SELECT * FROM entidades WHERE id = ?", (c["entidad_id"],))
            if ent:
                d["entidad"] = f"{ent.get('nombre')} · {ent.get('tipo') or ''} · NIT {ent.get('nit') or '—'}"
        if c.get("programa_id") and db.hay("programas", "id", "nombre"):
            d["programa"] = db.val("SELECT nombre FROM programas WHERE id = ?", (c["programa_id"],))
        v, vp = c.get("valor") or 0, c.get("valor_pagado") or 0
        o = ['<div class="cifras">', f"<div><b>{pesos(c.get('valor'))}</b>valor</div>"]
        if "valor_facturado" in c:
            o.append(f"<div><b>{pesos(c.get('valor_facturado'))}</b>facturado (SECOP)</div>")
        if "valor_pagado" in c:
            o.append(f"<div><b>{pesos(c.get('valor_pagado'))}</b>pagado (SECOP) · {pct(vp, v)}</div>")
        if c.get("valor_tablero") is not None:
            o.append(f"<div><b>{pesos(c.get('valor_tablero'))}</b>valor en el tablero de Cali</div>")
        o.append("</div>")
        acciones = []
        if c.get("documento_contratista"):
            acciones.append(a(u("/contratos", q=c["documento_contratista"]), "otros contratos de este contratista en la base"))
        if c.get("entidad_id"):
            acciones.append(a(u("/contratos", entidad_id=c["entidad_id"]), "contratos de la misma entidad"))
        acciones.append(a(u("/tabla", t="contratos", f_id_contrato="=" + cid), "fila cruda"))
        return "".join(o) + kv(d) + "<p>" + " · ".join(acciones) + "</p>"
    S.append(seccion("Datos del contrato", s_datos, "datos"))

    def s_proy():
        if not db.hay("contrato_proyecto"):
            return f'<p class="vac">{VACIO} (no existe contrato_proyecto)</p>'
        cp = db.cols("contrato_proyecto")
        kc = next((x for x in ("contrato_id", "id_contrato") if x in cp), None)
        if not kc:
            return f'<p class="vac">{VACIO} (contrato_proyecto no tiene columna de contrato)</p>'
        rel = db.q(f"SELECT * FROM contrato_proyecto WHERE {qi(kc)} = ?", (cid,))
        if not rel:
            return '<p class="vac">Este contrato no tiene proyecto/BPIN asociado.</p>'
        o = [tabla(rel, [x for x in cp if x != kc])]
        if db.hay("proyectos"):
            pc = db.cols("proyectos")
            claves = [x for x in cp if x != kc and x in pc] or [x for x in ("bpin",) if x in pc and x in cp]
            for k in claves[:1]:
                vals = sorted({t for r in rel for t in re.split(r"[;,|\s]+", str(r.get(k) or "")) if t})
                if not vals:
                    continue
                proy = db.q(f"SELECT * FROM proyectos WHERE {qi(k)} IN ({','.join('?' * len(vals))})", vals)
                o.append(f"<h3>Proyectos con {e(k)} {e(', '.join(vals[:8]))}{'…' if len(vals) > 8 else ''}</h3>")
                if not proy:
                    o.append(f'<p class="vac">Ninguno de esos {e(k)} está en la tabla proyectos.</p>')
                for pr in proy:
                    o.append(kv(pr))
        return "".join(o)
    S.append(seccion("Proyecto / BPIN", s_proy, "proyecto"))

    def s_pagos():
        if not db.hay("pagos", "contrato_id"):
            return f'<p class="vac">{VACIO}</p>'
        filas = db.q("SELECT * FROM pagos WHERE contrato_id = ? ORDER BY 2", (cid,))
        if not filas:
            return '<p class="vac">SECOP no registra facturas para este contrato.</p>'
        tot = sum(f.get("valor_total") or 0 for f in filas)
        conf = sum(f.get("valor_total") or 0 for f in filas if f.get("pago_confirmado"))
        return (f"<p>{len(filas)} facturas · total {pesos(tot)} · con pago confirmado {pesos(conf)}</p>"
                + tabla(filas, [x for x in filas[0] if x != "contrato_id"]))
    S.append(seccion("Pagos / facturas (SECOP)", s_pagos, "pagos"))

    def s_verif():
        if not db.hay("verificaciones", "objeto_id", "regla"):
            return f'<p class="vac">{VACIO}</p>'
        tipo = " AND objeto_tipo = 'contrato'" if "objeto_tipo" in db.cols("verificaciones") else ""
        filas = db.q(f"SELECT * FROM verificaciones WHERE objeto_id = ?{tipo}", (cid,))
        filas.sort(key=lambda f: nat(f["regla"]))
        for f in filas:
            f["qué mide"] = desc.get(f["regla"], ("",))[0]
        cols = [x for x in ("regla", "qué mide", "resultado", "esperado", "observado", "detalle", "calculado_en")
                if filas and x in filas[0]]
        return tabla(filas, cols, n_txt=1500, fmt={"regla": lambda v, f: a(u("/verificaciones", regla=v), v)},
                     fila_cls=lambda f: "malo" if f.get("resultado") == "no_cumple" else "")
    S.append(seccion("Verificaciones (medidas)", s_verif, "verificaciones"))

    def s_alertas():
        if not db.hay("alertas", "contrato_id"):
            return f'<p class="vac">{VACIO}</p>'
        filas = db.q("SELECT * FROM alertas WHERE contrato_id = ?", (cid,))
        return tabla(filas, [x for x in (filas[0] if filas else {}) if x not in ("contrato_id", "ayuda_id", "programa_id")],
                     n_txt=1500, vacio="Sin alertas.", fmt={"estado": lambda v, f: insignia(v)})
    S.append(seccion("Alertas", s_alertas, "alertas"))

    docs = []

    def s_docs():
        if not db.hay("documentos", "contrato_id"):
            return f'<p class="vac">{VACIO}</p>'
        dc = db.cols("documentos")
        orden = ", ".join(x for x in ("etapa", "categoria", "cuota", "periodo", "fecha_carga", "nombre_archivo") if x in dc) or "1"
        docs.extend(db.q(f"SELECT * FROM documentos WHERE contrato_id = ? ORDER BY {orden}", (cid,)))
        if not docs:
            return '<p class="vac">Sin documentos en la base para este contrato.</p>'
        res = defaultdict(int)
        for d in docs:
            res[(d.get("etapa"), d.get("categoria"))] += 1
        resumen = " · ".join(f"{e(et)}/{e(ca)}: {n}" for (et, ca), n in sorted(res.items(), key=lambda x: (str(x[0][0]), str(x[0][1]))))
        for d in docs:
            d["enlaces"] = ""
        cols = [x for x in ("id_documento", "nombre_archivo", "etapa", "categoria", "confianza", "metodo_clasificacion",
                            "periodo", "cuota", "fecha_carga", "tamano", "paginas", "tiene_texto", "enlaces") if x in docs[0]]
        return (f'<p class="nota">{len(docs)} documentos · {resumen}</p>'
                + tabla(docs, cols, etq={"metodo_clasificacion": "método", "tamano": "tamaño"},
                        fmt={"enlaces": lambda v, f: enlaces_doc(f), "tamano": lambda v, f: tam(v) if v else "",
                             "confianza": lambda v, f: "" if v is None else (f'<b style="color:#b91c1c">{v:.2f}</b>' if v < 0.7 else f"{v:.2f}"),
                             "tiene_texto": lambda v, f: "sí" if v else '<span class="nul">·</span>'}))
    S.append(seccion("Documentos", s_docs, "documentos"))

    def s_extr():
        if not db.hay("extracciones", "id_documento") or not db.hay("documentos", "contrato_id"):
            return f'<p class="vac">{VACIO}</p>'
        dc = db.cols("documentos")
        extra = "".join(f", d.{x} AS {x}" for x in ("nombre_archivo", "categoria", "cuota", "periodo") if x in dc)
        filas = db.q(f"SELECT x.*{extra} FROM extracciones x JOIN documentos d ON d.id_documento = x.id_documento "
                     "WHERE d.contrato_id = ? ORDER BY x.campo, x.id_documento", (cid,))
        cols = [x for x in ("id_documento", "nombre_archivo", "categoria", "cuota", "periodo", "campo", "valor_num",
                            "valor_txt", "metodo", "contexto") if filas and x in filas[0]]
        return tabla(filas, cols, n_txt=500, vacio="Sin extracciones para los documentos de este contrato.")
    S.append(seccion("Extracciones (con su contexto)", s_extr, "extracciones"))

    def s_activ():
        if not db.hay("actividades_informe", "contrato_id"):
            return f'<p class="vac">{VACIO}</p>'
        filas = db.q("SELECT * FROM actividades_informe WHERE contrato_id = ? ORDER BY id_documento, n", (cid,))
        if not filas:
            return '<p class="vac">Sin actividades juzgadas para este contrato.</p>'
        info = {d["id_documento"]: d for d in docs}
        ids = sorted({f["id_documento"] for f in filas},
                     key=lambda i: (info.get(i, {}).get("cuota") or 999, str(info.get(i, {}).get("periodo") or ""), str(i)))
        m, obl = defaultdict(dict), {}
        for f in filas:
            m[f["n"]][f["id_documento"]] = f
            obl.setdefault(f["n"], f.get("obligacion"))
        o = ['<p class="nota">Filas: obligación; columnas: informes (cuota / periodo). En cada celda el juicio y su probabilidad.</p>',
             '<div class="sc"><table><thead><tr><th>n</th><th>obligación</th>']
        for i in ids:
            d = info.get(i, {})
            sub = " · ".join(str(x) for x in (f"cuota {d['cuota']}" if d.get("cuota") else None, d.get("periodo"),
                                              d.get("categoria")) if x)
            o.append(f"<th>{a(u('/documento', id=i), i)}<br><small>{e(sub)}</small></th>")
        o.append("</tr></thead><tbody>")
        for n in sorted(m, key=lambda x: (x is None, x)):
            o.append(f"<tr><th>{e(n)}</th><td>{corto(obl.get(n) or '', 220)}</td>")
            for i in ids:
                f = m[n].get(i)
                if not f:
                    o.append('<td class="nul">·</td>')
                else:
                    pr = f.get("probabilidad")
                    o.append(f"<td>{insignia(f.get('resultado'))}{'' if pr is None else f' <small>{pr:.2f}</small>'}</td>")
            o.append("</tr>")
        o.append("</tbody></table></div>")
        cuenta = defaultdict(int)
        for f in filas:
            cuenta[f.get("resultado")] += 1
        o.insert(0, "<p>" + " ".join(f"{insignia(k)} {n}" for k, n in sorted(cuenta.items(), key=lambda x: -x[1])) + "</p>")
        cols = [x for x in ("id_documento", "n", "resultado", "probabilidad", "obligacion", "gestion", "evidencia",
                            "segmentacion", "metodo") if x in filas[0]]
        o.append("<details><summary>ver el texto de gestión y evidencia de cada obligación</summary>"
                 + tabla(filas, cols, n_txt=700) + "</details>")
        return "".join(o)
    S.append(seccion("Actividades por informe (cumplimiento de obligaciones)", s_activ, "actividades"))

    def s_flujos():
        if not db.hay("flujos"):
            return f'<p class="vac">{VACIO}</p>'
        fc = db.cols("flujos")
        w, args = [], []
        if "evidencia_id" in fc:
            w.append("evidencia_id = ?"); args.append(cid)
        if not w:
            return f'<p class="vac">{VACIO}</p>'
        filas = db.q(f"SELECT * FROM flujos WHERE {' OR '.join(w)} ORDER BY etapa", args)
        if not filas:
            return '<p class="vac">Este contrato no aparece como evidencia de ningún flujo.</p>'
        cols = [x for x in ("etapa", "tipo", "origen_nombre", "destino_nombre", "monto", "fecha", "evidencia_tipo",
                            "confianza") if x in filas[0]]
        return tabla(filas, cols, fmt={
            "origen_nombre": lambda v, f: a(u("/flujos", etapa=f.get("etapa"), nodo=f.get("origen_id")), v or f.get("origen_id")),
            "destino_nombre": lambda v, f: a(u("/flujos", etapa=f.get("etapa"), nodo=f.get("destino_id")), v or f.get("destino_id"))},
            fila_cls=lambda f: "brecha" if "brecha" in str(f.get("tipo") or "").lower() else "")
    S.append(seccion("Flujos de plata donde aparece", s_flujos, "flujos"))

    def s_otros():
        doc = c.get("documento_contratista")
        o = []
        if doc and not re.search(r"\d", str(doc)):
            return (f'<p class="vac">El documento del contratista es «{e(doc)}»: no sirve para cruzar con otros contratos '
                    "(se emparejaría con todos los que tienen ese mismo texto).</p>")
        tope = 200
        if doc and "documento_contratista" in db.cols("contratos"):
            mismos = db.q("SELECT * FROM contratos WHERE documento_contratista = ? AND id_contrato <> ? ORDER BY fecha_inicio", (doc, cid))
            if mismos:
                cols = [x for x in ("id_contrato", "referencia", "tipo_contrato", "objeto", "valor", "fecha_inicio", "fecha_fin", "estado") if x in mismos[0]]
                o.append(f"<h3>En esta base ({len(mismos)})</h3>" + tabla(mismos[:tope], cols, n_txt=120))
        if doc and db.hay("otros_contratos", "documento_contratista"):
            otros = db.q("SELECT * FROM otros_contratos WHERE documento_contratista = ? AND id_contrato <> ? ORDER BY fecha_inicio", (doc, cid))
            if otros:
                tot = sum(x.get("valor") or 0 for x in otros)
                o.append(f"<h3>En otros_contratos (SECOP, cualquier entidad): {len(otros)} · {pesos(tot)}</h3>"
                         + (f'<p class="nota">se muestran {tope}</p>' if len(otros) > tope else "")
                         + tabla(otros[:tope], [x for x in otros[0] if x != "documento_contratista"], n_txt=120,
                                 fmt={"id_contrato": lambda v, f: e(v)}))
        return "".join(o) or '<p class="vac">No hay otros contratos del mismo contratista.</p>'
    S.append(seccion("Otros contratos del mismo contratista", s_otros, "otros"))

    def s_resto():
        o = []
        for t, info in db.esq.items():
            if t in cubiertas or info["tipo"] != "table":
                continue
            k = next((x for x in ("contrato_id", "id_contrato") if x in info["cols"]), None)
            if not k:
                continue
            n = db.val(f"SELECT count(*) FROM {qi(t)} WHERE {qi(k)} = ?", (cid,))
            if n:
                o.append(f"<li>{a(u('/tabla', t=t, **{'f_' + k: '=' + cid}), t)}: {n} filas</li>")
        return "<ul>" + "".join(o) + "</ul>" if o else '<p class="vac">Nada más.</p>'
    S.append(seccion("Otras tablas que mencionan este contrato", s_resto, "resto"))

    indice = " · ".join(f'<a href="#{k}">{t}</a>' for k, t in (
        ("datos", "datos"), ("proyecto", "proyecto/BPIN"), ("pagos", "pagos"), ("verificaciones", "verificaciones"),
        ("alertas", "alertas"), ("documentos", "documentos"), ("extracciones", "extracciones"),
        ("actividades", "actividades"), ("flujos", "flujos"), ("otros", "otros contratos")))
    enl = a(c["url_proceso"], "abrir el proceso en SECOP ↗", ext=True) + " · " if re.match(r"https?://", str(c.get("url_proceso") or "")) else ""
    cab = f'<p><b>{e(c.get("contratista"))}</b> · {e(c.get("referencia") or "")} · {enl}{indice}</p>'
    return f"Contrato {cid}", cab + "".join(S)


def pag_documento(db: Base, p: P):
    did = p.get("id")
    if not db.hay("documentos", "id_documento"):
        return "Documento", f'<p class="vac">{VACIO}</p>'
    d = db.uno("SELECT * FROM documentos WHERE id_documento = ?", (did,))
    if not d:
        return "Documento", f'<p class="vac">No hay ningún documento con id «{e(did)}».</p>'
    S = []
    S.append(seccion("Datos", lambda: f"<p>{enlaces_doc(d)}</p>" + kv(d), "datos"))

    def s_extr():
        if not db.hay("extracciones", "id_documento"):
            return f'<p class="vac">{VACIO}</p>'
        filas = db.q("SELECT * FROM extracciones WHERE id_documento = ?", (did,))
        return tabla(filas, [x for x in (filas[0] if filas else {}) if x != "id_documento"], n_txt=800, vacio="Sin extracciones.")
    S.append(seccion("Extracciones", s_extr, "extracciones"))

    def s_act():
        if not db.hay("actividades_informe", "id_documento"):
            return f'<p class="vac">{VACIO}</p>'
        filas = db.q("SELECT * FROM actividades_informe WHERE id_documento = ? ORDER BY n", (did,))
        return tabla(filas, [x for x in (filas[0] if filas else {}) if x not in ("id_documento", "contrato_id")],
                     n_txt=900, vacio="Sin actividades juzgadas.")
    S.append(seccion("Actividades juzgadas en este informe", s_act, "actividades"))

    def s_iguales():
        if not d.get("sha256") or "sha256" not in db.cols("documentos"):
            return '<p class="vac">Sin huella sha256 (no descargado).</p>'
        filas = db.q("SELECT id_documento, contrato_id, nombre_archivo, categoria, fecha_carga FROM documentos "
                     "WHERE sha256 = ? AND id_documento <> ?", (d["sha256"], did))
        return tabla(filas, vacio="Ningún otro documento con el mismo contenido.")
    S.append(seccion("Mismo archivo (sha256) en otros documentos", s_iguales, "iguales"))

    def s_texto():
        if not re.fullmatch(r"[\w.\-]+", did):
            return f'<p class="vac">{VACIO}</p>'
        ruta = TEXTOS / f"{did}.txt"
        if not ruta.exists():
            return '<p class="vac">No hay texto extraído en datos/texto para este documento.</p>'
        txt = ruta.read_text(encoding="utf-8", errors="replace")
        lim = p.int("car", 30000, 1000, 2000000)
        mas = f' · {a(p.url("/documento", car=2000000) + "#texto", "ver todo")}' if len(txt) > lim else ""
        return f'<p class="nota">{miles(len(txt))} caracteres{mas}</p><pre>{e(txt[:lim])}</pre>'
    S.append(seccion("Texto extraído", s_texto, "texto"))
    return f"Documento {did} · {d.get('nombre_archivo') or ''}", "".join(S)


def resp_archivo(db: Base, p: P):
    did = p.get("id")
    if not db.hay("documentos", "id_documento", "ruta_local"):
        return Resp("sin tabla documentos", "text/plain; charset=utf-8", 404)
    ruta = db.val("SELECT ruta_local FROM documentos WHERE id_documento = ?", (did,))
    if not ruta:
        return Resp("documento sin archivo local", "text/plain; charset=utf-8", 404)
    r = Path(ruta).resolve()
    if not r.is_file() or not r.is_relative_to(DATOS.resolve()):
        return Resp("el archivo no existe dentro de datos/", "text/plain; charset=utf-8", 404)
    tipo = mimetypes.guess_type(r.name)[0] or "application/octet-stream"
    return Resp(r, tipo, 200, {"Content-Disposition": "inline; filename*=UTF-8''" + quote(r.name)})


# ───────────────────────────────────────────────────────────── 4. flujos

PALETA = ["#2563eb", "#059669", "#d97706", "#7c3aed", "#0891b2", "#be185d", "#4d7c0f", "#b45309", "#475569",
          "#0d9488", "#9333ea", "#ca8a04"]
ROJO = "#dc2626"


def es_brecha(f: dict) -> bool:
    return any("brecha" in str(f.get(k) or "").lower() for k in ("tipo", "origen_tipo", "destino_tipo"))


def sankey_svg(enlaces: list, nombres: dict, sel: str, url_nodo, colores: dict) -> str:
    """Sankey a mano. enlaces: [{o, d, v, tipo, etapa, brecha}]. Devuelve el SVG."""
    enlaces = [x for x in enlaces if x["o"] != x["d"] and x["v"] and x["v"] > 0]
    if not enlaces:
        return '<p class="vac">No hay aristas que dibujar con estos filtros.</p>'
    nodos = sorted({x["o"] for x in enlaces} | {x["d"] for x in enlaces}, key=str)
    sal, ent = defaultdict(list), defaultdict(list)
    for i, x in enumerate(enlaces):
        sal[x["o"]].append(i)
        ent[x["d"]].append(i)
    # aristas hacia atrás (ciclos), para no contarlas al repartir en columnas
    estado, atras = {}, set()
    for raiz in nodos:
        if raiz in estado:
            continue
        estado[raiz] = 1
        pila = [(raiz, iter(sal[raiz]))]
        while pila:
            n, it = pila[-1]
            for i in it:
                dd = enlaces[i]["d"]
                if estado.get(dd) == 1:
                    atras.add(i)
                elif dd not in estado:
                    estado[dd] = 1
                    pila.append((dd, iter(sal[dd])))
                    break
            else:
                estado[n] = 2
                pila.pop()
    capa = {n: 0 for n in nodos}
    for _ in range(len(nodos) + 1):
        cambio = False
        for i, x in enumerate(enlaces):
            if i not in atras and capa[x["d"]] < capa[x["o"]] + 1:
                capa[x["d"]] = capa[x["o"]] + 1
                cambio = True
        if not cambio:
            break
    for n in nodos:                                    # las fuentes se pegan a su destino más cercano
        if not any(i not in atras for i in ent[n]):
            ds = [capa[enlaces[i]["d"]] for i in sal[n] if i not in atras]
            if ds:
                capa[n] = min(ds) - 1
    n_capas = max(capa.values()) + 1
    valor = {n: max(sum(enlaces[i]["v"] for i in ent[n]), sum(enlaces[i]["v"] for i in sal[n])) for n in nodos}
    cols = [[n for n in nodos if capa[n] == k] for k in range(n_capas)]
    cols = [sorted(c, key=lambda n: -valor[n]) for c in cols]
    max_n = max(len(c) for c in cols)
    W, ANCHO, SEP, ARR = 1180, 12, 9, 12
    H = min(3200, max(380, max_n * 26 + 40))
    escala = min((H - 2 * ARR - SEP * (len(c) - 1)) / sum(valor[n] for n in c) for c in cols if c)
    escala = max(escala, 1e-30)
    paso = (W - 16 - ANCHO) / max(1, n_capas - 1)
    X = {n: 8 + capa[n] * paso for n in nodos}
    alto = {n: max(2.0, valor[n] * escala) for n in nodos}
    Y = {}

    def colocar():
        for c in cols:
            y = ARR
            for n in c:
                Y[n] = y
                y += alto[n] + SEP
    colocar()
    for _ in range(4):                                  # ordenar por baricentro de vecinos
        for k in range(1, n_capas):
            def bari(n):
                ins = ent[n]
                s = sum(enlaces[i]["v"] for i in ins)
                return sum((Y[enlaces[i]["o"]] + alto[enlaces[i]["o"]] / 2) * enlaces[i]["v"] for i in ins) / s if s else Y[n]
            cols[k].sort(key=bari)
            colocar()
        for k in range(n_capas - 2, -1, -1):
            def bari2(n):
                outs = sal[n]
                s = sum(enlaces[i]["v"] for i in outs)
                return sum((Y[enlaces[i]["d"]] + alto[enlaces[i]["d"]] / 2) * enlaces[i]["v"] for i in outs) / s if s else Y[n]
            cols[k].sort(key=bari2)
            colocar()
    H_real = max(Y[n] + alto[n] for n in nodos) + ARR
    grosor = [max(1.0, x["v"] * escala) for x in enlaces]
    y_sal, y_ent = {}, {}
    for n in nodos:
        y = Y[n]
        for i in sorted(sal[n], key=lambda i: Y[enlaces[i]["d"]]):
            y_sal[i] = y + grosor[i] / 2
            y += grosor[i]
        y = Y[n]
        for i in sorted(ent[n], key=lambda i: Y[enlaces[i]["o"]]):
            y_ent[i] = y + grosor[i] / 2
            y += grosor[i]
    o = [f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {W} {H_real:.0f}" width="{W}" height="{H_real:.0f}" '
         'style="background:#fff;border:1px solid #dcdfe4;max-width:100%">']
    for i in sorted(range(len(enlaces)), key=lambda i: -grosor[i]):
        x = enlaces[i]
        x0, x1 = X[x["o"]] + ANCHO, X[x["d"]]
        xm = (x0 + x1) / 2
        color = ROJO if x.get("brecha") else colores.get(x.get("tipo"), "#64748b")
        op = 0.45
        if sel:
            op = 0.7 if sel in (x["o"], x["d"]) else 0.1
        raya = ' stroke-dasharray="6 3"' if x.get("brecha") else ""
        tit = (f"{nombres.get(x['o'], x['o'])} → {nombres.get(x['d'], x['d'])}\n{pesos(x['v'])}\n"
               f"{x.get('etapa') or ''} · {x.get('tipo') or ''}" + (f" · {x['n']} filas" if x.get("n") else ""))
        o.append(f'<path d="M{x0:.1f},{y_sal[i]:.1f} C{xm:.1f},{y_sal[i]:.1f} {xm:.1f},{y_ent[i]:.1f} {x1:.1f},{y_ent[i]:.1f}" '
                 f'fill="none" stroke="{color}" stroke-opacity="{op}" stroke-width="{grosor[i]:.1f}"{raya}>'
                 f"<title>{e(tit)}</title></path>")
    max_car = min(46, max(14, int((paso - 30) / 6.2))) if n_capas > 1 else 46
    negrita = ' font-weight="700"'
    for n in nodos:
        nom = str(nombres.get(n, n))
        relleno = "#111827" if n == sel else (ROJO if "brecha" in str(n).lower() or "sin_soporte" in str(n).lower() else "#4b5563")
        tit = f"{nom}\nentra {pesos(sum(enlaces[i]['v'] for i in ent[n]))} · sale {pesos(sum(enlaces[i]['v'] for i in sal[n]))}"
        etq = (nom if len(nom) <= max_car else nom[:max_car - 1] + "…") + " · " + pesos_m(valor[n])
        ultimo = capa[n] == n_capas - 1 and n_capas > 1
        tx, anc = (X[n] - 4, "end") if ultimo else (X[n] + ANCHO + 4, "start")
        o.append(f'<a href="{e(url_nodo(n))}"><rect x="{X[n]:.1f}" y="{Y[n]:.1f}" width="{ANCHO}" height="{alto[n]:.1f}" '
                 f'fill="{relleno}"><title>{e(tit)}</title></rect>'
                 f'<text class="et" x="{tx:.1f}" y="{Y[n] + alto[n] / 2 + 4:.1f}" text-anchor="{anc}"'
                 f'{negrita if n == sel else ""}>{e(etq)}</text></a>')
    o.append("</svg>")
    return "".join(o)


def pag_flujos(db: Base, p: P):
    if not db.hay("flujos"):
        return "Flujos de plata", f'<p class="vac">{VACIO}</p>'
    filas = db.q("SELECT * FROM flujos")
    if not filas:
        return "Flujos de plata", f'<p class="vac">{VACIO} (la tabla flujos está vacía; puede que p07 esté corriendo)</p>'
    for f in filas:
        f["_brecha"] = es_brecha(f)
        f["monto"] = f.get("monto") or 0
    nombres = {}
    tipo_nodo = {}
    for f in filas:
        nombres.setdefault(f.get("origen_id"), f.get("origen_nombre") or f.get("origen_id"))
        nombres.setdefault(f.get("destino_id"), f.get("destino_nombre") or f.get("destino_id"))
        tipo_nodo.setdefault(f.get("origen_id"), f.get("origen_tipo"))
        tipo_nodo.setdefault(f.get("destino_id"), f.get("destino_tipo"))
    por_etapa = defaultdict(lambda: [0, 0.0])
    for f in filas:
        por_etapa[f.get("etapa")][0] += 1
        por_etapa[f.get("etapa")][1] += f["monto"]
    etapas = sorted(por_etapa, key=lambda k: -por_etapa[k][0])
    etapa = p.get("etapa") or (str(etapas[0]) if etapas else "*")
    tipo = p.get("tipo")
    minimo = max(0.0, p.flt("min", 0.0))
    top = p.int("top", 50, 3, 500)
    nodo = p.get("nodo")
    tipos_todos = sorted({f.get("tipo") for f in filas}, key=lambda x: nat(x))
    colores = {t: PALETA[i % len(PALETA)] for i, t in enumerate(tipos_todos)}

    sel = [f for f in filas if (etapa == "*" or str(f.get("etapa")) == etapa) and (not tipo or str(f.get("tipo")) == tipo)]
    agr = {}
    for f in sel:
        k = (f.get("origen_id"), f.get("destino_id"), f.get("etapa"), f.get("tipo"))
        d = agr.setdefault(k, {"o": k[0], "d": k[1], "etapa": k[2], "tipo": k[3], "v": 0.0, "n": 0, "brecha": False,
                               "ev": defaultdict(int), "ev_ids": [], "conf": [], "benef": 0})
        d["v"] += f["monto"]
        d["n"] += 1
        d["brecha"] = d["brecha"] or f["_brecha"]
        d["ev"][f.get("evidencia_tipo")] += 1
        if len(d["ev_ids"]) < 3:
            d["ev_ids"].append((f.get("evidencia_tipo"), f.get("evidencia_id")))
        if f.get("confianza") is not None:
            d["conf"].append(f["confianza"])
        d["benef"] += f.get("n_beneficiarios") or 0
    aristas = sorted(agr.values(), key=lambda d: -d["v"])
    visibles = [d for d in aristas if d["v"] >= minimo * 1e6]
    del_nodo = [d for d in visibles if nodo and nodo in (d["o"], d["d"])]
    dibujo = del_nodo + [d for d in visibles if d not in del_nodo][:max(0, top - len(del_nodo))]
    fuera = len(aristas) - len(dibujo)
    monto_fuera = sum(d["v"] for d in aristas) - sum(d["v"] for d in dibujo)

    S = []
    ops_etapa = [("*", "(todas: ojo, suma etapas distintas)")] + [
        (str(k), f"{k} · {por_etapa[k][0]} filas · {pesos_m(por_etapa[k][1])}") for k in etapas]
    form = ('<form class="f" method="get" action="/flujos">'
            f'<label>etapa {select("etapa", ops_etapa, etapa, None)}</label>'
            f'<label>tipo {select("tipo", [t for t in tipos_todos if t is not None], tipo)}</label>'
            f'<label>monto mínimo (millones) {texto_in("min", format(minimo, "g"), 7)}</label>'
            f'<label>máx. aristas en el dibujo {texto_in("top", top, 4)}</label>'
            + (f'<input type="hidden" name="nodo" value="{e(nodo)}">' if nodo else "")
            + f'<button>aplicar</button> {a("/flujos", "limpiar")}</form>')

    def s_sankey():
        nota = (f'<p class="nota">{len(dibujo)} aristas dibujadas (agregadas por origen → destino → tipo). '
                + (f"No se dibujan {fuera} aristas menores por {pesos_m(monto_fuera)} (están en la tabla de abajo). " if fuera > 0 else "")
                + "Clic en un nodo para ver sus aristas. Las brechas van en rojo punteado. "
                  "El alto del nodo es el mayor entre lo que entra y lo que sale.</p>")
        ley = " ".join(f'<span class="ins" style="background:{ROJO if "brecha" in str(t).lower() else colores[t]};color:#fff">{e(t)}</span>'
                       for t in sorted({d["tipo"] for d in dibujo}, key=lambda x: nat(x)))
        svg = sankey_svg(dibujo, nombres, nodo, lambda n: p.url("/flujos", nodo=n) + "#nodo", colores)
        return nota + f"<p>{ley}</p>" + svg
    S.append(seccion("Sankey" + ("" if etapa == "*" else f" · etapa {etapa}"), s_sankey, "sankey"))

    def enlace_ev(t, i):
        if i is None:
            return ""
        if t == "contrato":
            return a(u("/contrato", id=i), i)
        tabla_ev = {"ayuda": "ayudas", "fuente": "fuentes", "programa": "programas", "proyecto": "proyectos"}.get(t)
        if t == "documento":
            return a(u("/documento", id=i), i)
        if tabla_ev and db.hay(tabla_ev, "id"):
            return a(u("/tabla", t=tabla_ev, f_id="=" + str(i)), i)
        return e(i)

    if nodo:
        def s_nodo():
            mias = [f for f in filas if nodo in (f.get("origen_id"), f.get("destino_id"))]
            if not mias:
                return f'<p class="vac">El nodo «{e(nodo)}» no tiene aristas.</p>'
            bal = defaultdict(lambda: [0.0, 0.0])
            for f in mias:
                if f.get("destino_id") == nodo:
                    bal[f.get("etapa")][0] += f["monto"]
                if f.get("origen_id") == nodo:
                    bal[f.get("etapa")][1] += f["monto"]
            tb = tabla([{"etapa": k, "entra": v[0], "sale": v[1], "entra − sale": v[0] - v[1]} for k, v in bal.items()],
                       fmt={x: (lambda v, f: pesos(v)) for x in ("entra", "sale", "entra − sale")})
            mias.sort(key=lambda f: -f["monto"])
            lim = 500
            cols = [x for x in ("etapa", "tipo", "origen_nombre", "destino_nombre", "monto", "n_beneficiarios", "fecha",
                                "evidencia_tipo", "evidencia_id", "confianza") if x in mias[0]]
            t = tabla(mias[:lim], cols, fila_cls=lambda f: "brecha" if f["_brecha"] else "", fmt={
                "origen_nombre": lambda v, f: a(p.url("/flujos", nodo=f.get("origen_id")) + "#nodo", v or f.get("origen_id")),
                "destino_nombre": lambda v, f: a(p.url("/flujos", nodo=f.get("destino_id")) + "#nodo", v or f.get("destino_id")),
                "evidencia_id": lambda v, f: enlace_ev(f.get("evidencia_tipo"), v)})
            return (f"<p><b>{e(nombres.get(nodo, nodo))}</b> · id <code>{e(nodo)}</code> · tipo {e(tipo_nodo.get(nodo))} · "
                    f"{len(mias)} filas en todas las etapas · {a(p.url('/flujos', nodo=None), 'quitar la selección')} · "
                    f"{a(u('/tabla', t='flujos', f_origen_id='=' + nodo), 'como origen (tabla)')} · "
                    f"{a(u('/tabla', t='flujos', f_destino_id='=' + nodo), 'como destino (tabla)')}</p>"
                    + tb + (f'<p class="nota">primeras {lim} filas por monto</p>' if len(mias) > lim else "") + t)
        S.append(seccion("Aristas del nodo seleccionado", s_nodo, "nodo"))

    def s_aristas():
        lim = p.int("n", 300, 10, 5000)
        fs = []
        for d in aristas[:lim]:
            una = d["ev_ids"][0] if d["n"] == 1 and d["ev_ids"] else None
            fs.append({"etapa": d["etapa"], "tipo": d["tipo"], "origen": d["o"], "destino": d["d"], "monto": d["v"],
                       "filas": d["n"], "evidencia": ", ".join(f"{k}×{n}" for k, n in d["ev"].items()),
                       "evidencia_id": una, "confianza": (min(d["conf"]) if d["conf"] else None),
                       "beneficiarios": d["benef"] or None, "_brecha": d["brecha"]})
        t = tabla(fs, ["etapa", "tipo", "origen", "destino", "monto", "filas", "evidencia", "evidencia_id", "confianza",
                       "beneficiarios"], etq={"confianza": "confianza (mín.)", "evidencia_id": "evidencia"},
                  fila_cls=lambda f: "brecha" if f["_brecha"] else "", fmt={
                      "origen": lambda v, f: a(p.url("/flujos", nodo=v) + "#nodo", nombres.get(v, v)),
                      "destino": lambda v, f: a(p.url("/flujos", nodo=v) + "#nodo", nombres.get(v, v)),
                      "evidencia_id": lambda v, f: enlace_ev(*v) if v else a(u(
                          "/tabla", t="flujos", f_origen_id="=" + str(f["origen"]), f_destino_id="=" + str(f["destino"]),
                          f_etapa="=" + str(f["etapa"]), f_tipo="=" + str(f["tipo"])), f"ver las {f['filas']} filas"),
                      "filas": lambda v, f: str(v)})
        return (f'<p class="nota">{len(aristas)} aristas agregadas con los filtros de etapa y tipo · total {pesos(sum(d["v"] for d in aristas))}'
                + (f" · se muestran las {lim} mayores ({a(p.url('/flujos', n=5000) + '#aristas', 'ver todas')})" if len(aristas) > lim else "")
                + " · confianza 0 = sin soporte</p>" + t)
    S.append(seccion("Aristas (con evidencia y confianza)", s_aristas, "aristas"))

    def s_totales():
        tt = defaultdict(lambda: {"filas": 0, "monto": 0.0, "brecha": False, "conf": []})
        for f in filas:
            d = tt[(f.get("etapa"), f.get("tipo"))]
            d["filas"] += 1
            d["monto"] += f["monto"]
            d["brecha"] = d["brecha"] or f["_brecha"]
            if f.get("confianza") is not None:
                d["conf"].append(f["confianza"])
        fs = [{"etapa": k[0], "tipo": k[1], "filas": d["filas"], "monto": d["monto"],
               "confianza media": (sum(d["conf"]) / len(d["conf"]) if d["conf"] else None), "_brecha": d["brecha"]}
              for k, d in sorted(tt.items(), key=lambda x: (str(x[0][0]), -x[1]["monto"]))]
        te = [{"etapa": k, "filas": v[0], "monto total": v[1],
               "de eso, brechas": sum(f["monto"] for f in filas if f.get("etapa") == k and f["_brecha"])}
              for k, v in sorted(por_etapa.items(), key=lambda x: -x[1][1])]
        dinero = lambda v, f: pesos(v)
        return ('<div class="cols"><div><h3>Por etapa</h3>'
                + tabla(te, fmt={"etapa": lambda v, f: a(u("/flujos", etapa=v), v), "monto total": dinero, "de eso, brechas": dinero})
                + "</div><div><h3>Por etapa y tipo</h3>"
                + tabla(fs, ["etapa", "tipo", "filas", "monto", "confianza media"], fila_cls=lambda f: "brecha" if f["_brecha"] else "",
                        fmt={"tipo": lambda v, f: a(u("/flujos", etapa=f["etapa"], tipo=v), v)})
                + '</div></div><p class="nota">No se deben sumar etapas distintas: cada etapa es una foto del mismo dinero en otro momento.</p>')
    S.append(seccion("Totales por etapa", s_totales, "totales"))

    def s_brechas():
        br = sorted([f for f in filas if f["_brecha"]], key=lambda f: -f["monto"])
        if not br:
            return '<p class="vac">No hay flujos de tipo brecha.</p>'
        cols = [x for x in ("etapa", "tipo", "origen_nombre", "destino_nombre", "monto", "evidencia_tipo", "evidencia_id",
                            "confianza") if x in br[0]]
        return (f"<p>{len(br)} brechas por {pesos(sum(f['monto'] for f in br))}</p>"
                + tabla(br, cols, fila_cls=lambda f: "brecha", fmt={
                    "destino_nombre": lambda v, f: a(u("/flujos", etapa=f.get("etapa"), nodo=f.get("destino_id")) + "#nodo", v or f.get("destino_id")),
                    "evidencia_id": lambda v, f: enlace_ev(f.get("evidencia_tipo"), v)}))
    S.append(seccion("Brechas (plata sin soporte documentado)", s_brechas, "brechas"))

    def s_balance():
        bal = defaultdict(lambda: [0.0, 0.0])
        for f in sel:
            bal[f.get("destino_id")][0] += f["monto"]
            bal[f.get("origen_id")][1] += f["monto"]
        fs = [{"nodo": k, "tipo": tipo_nodo.get(k), "entra": v[0], "sale": v[1], "entra − sale": v[0] - v[1]}
              for k, v in bal.items()]
        fs.sort(key=lambda f: -max(f["entra"], f["sale"]))
        dinero = lambda v, f: pesos(v)
        return ('<p class="nota">Con los filtros actuales. Un intermediario al que le entra mucho más de lo que le sale '
                "(o al revés) es un hueco de información.</p>"
                + tabla(fs[:60], fmt={"nodo": lambda v, f: a(p.url("/flujos", nodo=v) + "#nodo", nombres.get(v, v)),
                                      "entra": dinero, "sale": dinero, "entra − sale": dinero}))
    S.append(seccion("Balance por nodo (60 mayores)", s_balance, "balance"))
    return "Flujos de plata", form + "".join(S)


# ───────────────────────────────────────────────────────────── 5. territorio

def lineas_svg(series: dict, etiqueta_y: str) -> str:
    """series: {nombre: [(fecha_iso, valor)]}. Gráfico de líneas a mano."""
    puntos = [(n, f, v) for n, s in series.items() for f, v in s if v is not None]
    if not puntos:
        return f'<p class="vac">{VACIO}</p>'

    def dia(s):
        try:
            return date.fromisoformat(str(s)[:10]).toordinal()
        except ValueError:
            return None
    dias = [dia(f) for _, f, _ in puntos]
    if any(x is None for x in dias):
        orden = {f: i for i, f in enumerate(sorted({f for _, f, _ in puntos}))}
        dia = lambda s: orden[s]  # noqa: E731
        dias = [dia(f) for _, f, _ in puntos]
    x0, x1 = min(dias), max(dias)
    vmax = max(v for _, _, v in puntos) or 1
    W, H, ML, MB, MT, MR = 980, 300, 70, 34, 14, 150
    fx = lambda d: ML + (d - x0) / max(1, x1 - x0) * (W - ML - MR)  # noqa: E731
    fy = lambda v: MT + (1 - v / vmax) * (H - MT - MB)  # noqa: E731
    o = [f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {W} {H}" width="{W}" height="{H}" '
         'style="background:#fff;border:1px solid #dcdfe4;max-width:100%">']
    for i in range(5):
        v = vmax * i / 4
        o.append(f'<line x1="{ML}" x2="{W - MR}" y1="{fy(v):.1f}" y2="{fy(v):.1f}" stroke="#e5e7eb"/>'
                 f'<text x="{ML - 6}" y="{fy(v) + 4:.1f}" text-anchor="end">{miles(v)}</text>')
    fechas = sorted({f for _, f, _ in puntos})
    marcas = fechas if len(fechas) <= 8 else [fechas[round(i * (len(fechas) - 1) / 7)] for i in range(8)]
    ult_x = -99
    for f in marcas:
        x = fx(dia(f))
        if x - ult_x < 62:
            continue
        ult_x = x
        o.append(f'<line x1="{x:.1f}" x2="{x:.1f}" y1="{H - MB}" y2="{H - MB + 4}" stroke="#6b7280"/>'
                 f'<text x="{x:.1f}" y="{H - MB + 16}" text-anchor="middle">{e(str(f)[:10])}</text>')
    o.append(f'<text x="{ML}" y="{MT - 2}" fill="#6b7280">{e(etiqueta_y)}</text>')
    rotulos = []
    for i, (nombre, s) in enumerate(series.items()):
        color = PALETA[i % len(PALETA)]
        pts = [(fx(dia(f)), fy(v), f, v) for f, v in sorted(s) if v is not None]
        if not pts:
            continue
        o.append(f'<polyline fill="none" stroke="{color}" stroke-width="2" points="{" ".join(f"{x:.1f},{y:.1f}" for x, y, _, _ in pts)}"/>')
        for x, y, f, v in pts:
            o.append(f'<circle cx="{x:.1f}" cy="{y:.1f}" r="2.5" fill="{color}"><title>{e(nombre)} · {e(f)}: {miles(v)}</title></circle>')
        rotulos.append([pts[-1][1] + 4, color, nombre])
    rotulos.sort(key=lambda r: r[0])
    for i, r in enumerate(rotulos):                     # separa los rótulos que caen uno encima de otro
        if i and r[0] < rotulos[i - 1][0] + 13:
            r[0] = rotulos[i - 1][0] + 13
        o.append(f'<text x="{W - MR + 8}" y="{r[0]:.1f}" fill="{r[1]}">{e(r[2][:22])}</text>')
    o.append("</svg>")
    return "".join(o)


def pag_territorio(db: Base, p: P):
    if not db.hay("rud_municipio", "municipio", "fecha_corte"):
        return "Territorio", f'<p class="vac">{VACIO} (no existe rud_municipio)</p>'
    R = db.cols("rud_municipio")
    claves = ("divipola", "departamento", "municipio", "fecha_corte")
    medidas = [x for x in R if x not in claves]
    ult = db.val("SELECT max(fecha_corte) FROM rud_municipio")
    if not ult:
        return "Territorio", f'<p class="vac">{VACIO}</p>'
    corte = p.get("corte") or ult
    hay_cenu = db.hay("cenu_municipio", "divipola") and "divipola" in R
    cenu_cols = [x for x in db.cols("cenu_municipio") if x != "divipola"] if hay_cenu else []
    S = []
    depto, q = p.get("depto"), p.get("q")
    orden = p.get("orden", "familias" if "familias" in medidas else (medidas[0] if medidas else "municipio"))
    lim = p.int("n", 60, 5, 2000)
    cortes = db.q("SELECT fecha_corte, count(*) AS municipios" + "".join(f", sum({qi(x)}) AS {qi(x)}" for x in medidas)
                  + " FROM rud_municipio GROUP BY 1 ORDER BY 1 DESC")

    def s_resumen():
        tot = next((c for c in cortes if c["fecha_corte"] == corte), None)
        if not tot:
            return f'<p class="vac">No hay corte {e(corte)}.</p>'
        vacias = [x for x in medidas if tot.get(x) is None]
        o = ['<div class="cifras">', f"<div><b>{e(corte)}</b>fecha de corte{' (la última)' if corte == ult else ''}</div>",
             f"<div><b>{miles(tot['municipios'])}</b>municipios con registro</div>"]
        o += [f"<div><b>{miles(tot[x])}</b>{e(x)}</div>" for x in medidas if tot.get(x) is not None]
        o.append("</div>")
        if vacias:
            o.append(f'<p class="nota">Columnas sin ningún dato en este corte: {e(", ".join(vacias))}.</p>')
        o.append(f"<details><summary>{len(cortes)} cortes disponibles (totales nacionales por fecha)</summary>"
                 + tabla(cortes, fmt={"fecha_corte": lambda v, f: a(p.url("/territorio", corte=v), v)}) + "</details>")
        return "".join(o)
    S.append(seccion("RUD oficial (UNGRD): resumen del corte", s_resumen, "resumen"))

    def s_tabla():
        w, args = ["r.fecha_corte = ?"], [corte]
        if depto and "departamento" in R:
            w.append("r.departamento = ?"); args.append(depto)
        if q:
            w.append("(sinac(r.municipio) LIKE ?" + (" OR r.divipola LIKE ?" if "divipola" in R else "") + ")")
            args.append(f"%{sinac(q)}%")
            if "divipola" in R:
                args.append(f"%{q}%")
        sel = ["r.*"] + [f"c.{qi(x)} AS {qi('cenu_' + x)}" for x in cenu_cols]
        join = " LEFT JOIN cenu_municipio c ON c.divipola = r.divipola" if hay_cenu else ""
        if hay_cenu and "familias" in R and "unidades" in cenu_cols:
            sel.append("round(100.0 * r.familias / nullif(c.unidades, 0), 1) AS fam_x100_unidades")
        validos = {x: f"r.{qi(x)}" for x in R}
        validos.update({"cenu_" + x: f"c.{qi(x)}" for x in cenu_cols})
        if "fam_x100_unidades" in " ".join(sel):
            validos["fam_x100_unidades"] = "fam_x100_unidades"
        ob = validos.get(orden, "r.municipio")
        sentido = "ASC" if orden in ("municipio", "departamento", "divipola") else "DESC"
        total = db.val(f"SELECT count(*) FROM rud_municipio r WHERE {' AND '.join(w)}", args[:len(args)])
        filas = db.q(f"SELECT {', '.join(sel)} FROM rud_municipio r{join} WHERE {' AND '.join(w)} "
                     f"ORDER BY {ob} {sentido} NULLS LAST LIMIT ?", args + [lim])
        form = ('<form class="f" method="get" action="/territorio">'
                f'<label>departamento {select("depto", distintos(db, "rud_municipio", "departamento"), depto)}</label>'
                f'<label>municipio {texto_in("q", q, 18, "nombre o divipola")}</label>'
                f'<label>ordenar por {select("orden", list(validos), orden, None)}</label>'
                f'<label>filas {texto_in("n", lim, 4)}</label>'
                + "".join(f'<input type="hidden" name="{k}" value="{e(p.get(k))}">' for k in ("corte", "mun", "medida") if p.get(k))
                + f'<button>filtrar</button> {a("/territorio", "limpiar")}</form>')
        cols = [x for x in R if x != "fecha_corte"] + (["fam_x100_unidades"] if "fam_x100_unidades" in validos else []) \
            + ["cenu_" + x for x in cenu_cols]
        nota = (f'<p class="nota">{len(filas)} de {total} municipios del corte {e(corte)}. Columnas «cenu_…»: censo económico '
                "DANE por municipio (unidades económicas). «fam_x100_unidades» lo calcula el visor: familias RUD por cada "
                "100 unidades del CENU. Clic en el municipio para ver su serie.</p>")
        return form + nota + tabla(filas, cols, fmt={
            "municipio": lambda v, f: a(p.url("/territorio", mun=f.get("divipola") or v) + "#serie", v),
            "divipola": lambda v, f: e(v) if v else '<span class="nul">·</span>'})
    S.append(seccion("RUD por municipio" + (" + CENU" if hay_cenu else ""), s_tabla, "municipios"))

    def s_serie():
        mun = p.get("mun") or "CALI, PEREIRA, MANIZALES"
        medida = p.get("medida", "familias" if "familias" in medidas else (medidas[0] if medidas else ""))
        if medida not in medidas:
            return f'<p class="vac">{VACIO}</p>'
        pedidos = [x.strip() for x in mun.split(",") if x.strip()][:12]
        series, faltan = {}, []
        for x in pedidos:
            w = "sinac(municipio) = ?" + (" OR divipola = ?" if "divipola" in R else "")
            args = [sinac(x)] + ([x] if "divipola" in R else [])
            fs = db.q(f"SELECT departamento, municipio, fecha_corte, {qi(medida)} AS v FROM rud_municipio "
                      f"WHERE {w} ORDER BY fecha_corte", args)
            if not fs:
                faltan.append(x)
            for f in fs:
                series.setdefault(f"{f['municipio']} ({str(f.get('departamento') or '')[:12]})", []).append((f["fecha_corte"], f["v"]))
        form = ('<form class="f" method="get" action="/territorio#serie">'
                f'<label>municipios (nombres o divipola, separados por coma) {texto_in("mun", mun, 50)}</label>'
                f'<label>medida {select("medida", medidas, medida, None)}</label>'
                + "".join(f'<input type="hidden" name="{k}" value="{e(p.get(k))}">' for k in ("corte", "depto", "q", "orden", "n") if p.get(k))
                + "<button>ver serie</button></form>")
        o = [form]
        if faltan:
            o.append(f'<p class="nota">Sin registros en el RUD: {e(", ".join(faltan))}</p>')
        if not series:
            return "".join(o) + f'<p class="vac">{VACIO}</p>'
        o.append(lineas_svg(series, medida))
        fechas = sorted({f for s in series.values() for f, _ in s}, reverse=True)
        filas = []
        for f in fechas:
            fila = {"fecha_corte": f}
            for nombre, s in series.items():
                fila[nombre] = dict(s).get(f)
            filas.append(fila)
        o.append(f'<p class="nota">Ojo con los saltos entre fechas: la serie tiene los cortes que guardó el monitor más la foto de cada corrida.</p>')
        o.append(tabla(filas))
        return "".join(o)
    S.append(seccion("Serie por fecha de corte", s_serie, "serie"))
    return "Territorio · RUD y CENU", "".join(S)


# ───────────────────────────────────────────────────────────── 6. beneficiarios y programas

RE_PERSONA = re.compile(r"^(id_protegido|telefono|nombre_normalizado|cedula|documento_beneficiario)")
RE_CONTEO = re.compile(r"^(n|n_a|n_b|n_top\d+|n_beneficiarios|n_personas|n_hogares|personas|beneficiarios|hogares)$")
NO_AGRUPAR = re.compile(r"^(id|id_.*|.*_id|creado_en|actualizado_en|texto|mensaje|detalle)$")


def es_personal(nombre: str, cols: list) -> bool:
    """¿La tabla tiene filas por persona? (entonces sólo se muestran agregados con n >= N_MIN)"""
    cl = [c.lower() for c in cols]
    if any(RE_PERSONA.match(c) for c in cl):
        return True
    n = nombre.lower()
    if "ayuda_id" in cl and n != "alertas":             # una fila por ayuda o por mensaje de una persona
        return True
    return n.startswith("sint_") and any(c in ("id", "id_sintetico") for c in cl)


def agregados(db: Base, tabla_: str, *grupos_lista: list) -> str:
    """Conteos por grupo con supresión de celdas pequeñas. Varios cuadros (uno por lista de columnas) con una
    sola pasada por la tabla: se agrupa por todas las columnas pedidas y se enrolla en Python."""
    cols = db.cols(tabla_)
    listas = [[g for g in gs if g in cols] for gs in grupos_lista]
    listas = [gs for gs in listas if gs]
    dims = []
    for gs in listas:
        dims += [g for g in gs if g not in dims]
    if not dims:
        return ""
    cur = db.con.execute(f"SELECT {', '.join(qi(g) for g in dims)}, count(*) FROM {qi(tabla_)} "
                         f"GROUP BY {', '.join(str(i + 1) for i in range(len(dims)))}")
    filas = cur.fetchall()                                   # por posición: puede haber una columna llamada n
    pos = {g: i for i, g in enumerate(dims)}
    o = []
    for gs in listas:
        acc = defaultdict(int)
        for f in filas:
            acc[tuple(f[pos[g]] for g in gs)] += f[len(dims)]
        o.append(agregados_html([{**{g: v for g, v in zip(gs, k) if g != "n"}, "n": c} for k, c in acc.items()],
                                " × ".join(gs)))
    return "".join(o)


def agregados_html(filas: list, titulo: str) -> str:
    """Grupos ya contados (cada fila trae n): se muestran los de n >= N_MIN."""
    ok = sorted((f for f in filas if (f["n"] or 0) >= N_MIN), key=lambda f: -f["n"])
    sup = len(filas) - len(ok)
    return (f"<div><h3>{e(titulo)}</h3>"
            + tabla(ok[:300], vacio=f"ningún grupo llega a n ≥ {N_MIN}")
            + (f'<p class="nota">{sup} grupos con n &lt; {N_MIN} no se muestran.</p>' if sup else "") + "</div>")


def pocos_valores(db: Base, t: str, cols: list, tope: int = 60) -> list:
    """Columnas con pocos valores distintos (una sola pasada por la tabla)."""
    tipos = db.esq.get(t, {}).get("tipos", {})
    cols = [c for c in cols if not re.search(r"REAL|FLOA|DOUB|NUMERIC", tipos.get(c, "").upper()) and c.lower() != "n"]
    if not cols:
        return []
    r = db.con.execute("SELECT " + ", ".join(f"count(DISTINCT {qi(c)})" for c in cols) + f" FROM {qi(t)}").fetchone()
    return [c for c, n in zip(cols, r) if 0 < (n or 0) <= tope]


def tabla_agregada(db: Base, t: str, limite: int = 300) -> str:
    """Tabla ya agregada, de esquema desconocido: se muestra, ocultando celdas de conteo entre 1 y N_MIN-1."""
    cols = db.cols(t)
    es_vista = db.esq.get(t, {}).get("tipo") == "view"
    n = None if es_vista else db.val(f"SELECT count(*) FROM {qi(t)}")       # contar una vista puede ser lento
    if n == 0:
        return f'<p class="vac">{VACIO}</p>'
    if es_personal(t, cols):
        bajos = [c for c in cols if not RE_PERSONA.match(c.lower()) and not NO_AGRUPAR.match(c.lower())
                 and not c.lower().endswith("_hash") and c.lower() not in ("fecha", "texto", "mensaje")]
        return (f"<p>{miles(n or 0)} filas individuales: sólo se muestran conteos.</p>"
                '<div class="cols">' + agregados(db, t, *[[c] for c in pocos_valores(db, t, bajos[:14])]) + "</div>")
    conteos = [c for c in cols if RE_CONTEO.match(c.lower())]
    col_orden = conteos[0] if conteos else next((c for c in cols if c.lower().startswith("n_")), None)
    orden = f" ORDER BY {qi(col_orden)} DESC" if col_orden else ""
    filas = db.q(f"SELECT * FROM {qi(t)}{orden} LIMIT ?", (limite * 3,))
    principal = next((c for c in conteos if c.lower() == "n"), None)
    ok, sup = [], 0
    for f in filas:
        v = f.get(principal) if principal else None
        if isinstance(v, (int, float)) and 0 < v < N_MIN:        # red de seguridad: el pipeline ya suprime k < 5
            sup += 1
            continue
        ok.append(f)
    fmt = {c: (lambda v, f: f"&lt;{N_MIN}" if isinstance(v, (int, float)) and 0 < v < N_MIN else celda("n", v)) for c in conteos}
    if not filas:
        return f'<p class="vac">{VACIO}</p>'
    return (f'<p class="nota">{(miles(n) + " filas · ") if n is not None else ""}{a(u("/tabla", t=t), "abrir en el explorador")}'
            + (f" · {sup} filas con n &lt; {N_MIN} no se muestran" if sup else "")
            + (f" · se muestran {limite}" if len(ok) > limite else "") + "</p>" + tabla(ok[:limite], fmt=fmt, n_txt=200))


def matriz_confusion(db: Base, t: str) -> str:
    """Si la tabla trae una columna de verdad y otra del modelo, las cruza."""
    cols = db.cols(t)
    malas = ("prob", "conf", "id", "metodo", "token", "fecha", "creado", "texto", "mensaje", "monto")

    def busca(pistas):
        for k in pistas:
            for c in cols:
                cl = c.lower()
                if k in cl and not any(m in cl for m in malas):
                    return c
        return None
    cv = busca(("verdad", "real", "esperad", "gold"))
    cm = busca(("final", "predic", "modelo", "clasif", "jev", "inferid"))
    if not cv or not cm or cv == cm:
        return ""
    cuenta = "sum(n)" if "n" in cols and not any(c.lower() == "id" for c in cols) else "count(*)"
    filas = db.q(f"SELECT {qi(cv)} AS v, {qi(cm)} AS m, {cuenta} AS n FROM {qi(t)} GROUP BY 1, 2")
    if not filas:
        return ""
    total = sum(f["n"] for f in filas)
    acierto = sum(f["n"] for f in filas if f["v"] == f["m"])
    vs = sorted({f["v"] for f in filas}, key=lambda x: nat(x))
    ms = sorted({f["m"] for f in filas}, key=lambda x: nat(x))
    d = {(f["v"], f["m"]): f["n"] for f in filas}
    o = [f"<h3>Matriz verdad ({e(cv)}) × modelo ({e(cm)}) en {e(t)}</h3>",
         f"<p>{miles(total)} casos · coinciden {miles(acierto)} ({pct(acierto, total)}) · "
         "<span class='nota'>son mensajes sintéticos de evaluación del clasificador, no personas: se muestran todas las celdas</span></p>",
         f'<div class="sc"><table><thead><tr><th>verdad \\ modelo</th>' + "".join(f"<th>{e(m)}</th>" for m in ms) + "</tr></thead><tbody>"]
    for v in vs:
        o.append(f"<tr><th>{e(v)}</th>")
        for m in ms:
            n = d.get((v, m), 0)
            txt = "·" if not n else miles(n)
            estilo = ' style="background:#bbf7d0"' if v == m and n else (' style="background:#fee2e2"' if n else "")
            o.append(f'<td class="num"{estilo}>{txt}</td>')
        o.append("</tr>")
    o.append("</tbody></table></div>")
    return "".join(o)


def pag_beneficiarios(db: Base, p: P):
    S = [f'<p class="aviso">{e(AVISO_SINTETICO)}</p>']

    def s_por_programa():
        if "beneficiarios_por_programa" not in db.esq:
            return f'<p class="vac">{VACIO}</p>'
        filas = db.q("SELECT * FROM beneficiarios_por_programa ORDER BY monto DESC")
        fmt = {"programa_id": lambda v, f: a(u("/subsidio", id=v), v),
               "beneficiarios": lambda v, f: '<span class="nul">·</span>' if v is None else (miles(v) if v >= N_MIN else f"&lt;{N_MIN}"),
               "ids_contratos": lambda v, f: " ".join(a(u("/contrato", id=x), x) for x in str(v).split()) if v else '<span class="nul">·</span>'}
        return ('<p class="nota">Por programa: cuántos usuarios (personas o negocios) recibieron ayudas, cuántos pagos y cuánta plata, '
                'y qué contratos ejecutan el programa. Las filas «real (agregado del tablero)» vienen de la Alcaldía (sólo totales por '
                'canal, sin personas); las «sintético» son la simulación para la demo. No se suman entre sí. '
                + a(u("/tabla", t="usuarios_sinteticos"), "ver usuarios uno por uno (persona o negocio)") + " · "
                + a(u("/tabla", t="ayudas_sinteticas"), "ver ayudas una por una") + " · "
                + a("/modelo", "diagrama del modelo") + "</p>"
                + tabla(filas, fmt=fmt, n_txt=160, etq={"origen_datos": "origen de los datos", "valor_contratos": "valor de los contratos",
                                                         "ids_contratos": "contratos", "pagos": "pagos o entregas"}))
    S.append(seccion("Beneficiarios, ayudas y contratos por programa", s_por_programa, "por_programa"))
    vistas = set()
    cubo = {}

    def cubo_ayudas():
        """(dimensiones, filas) de ayudas agrupadas por todo lo que se usa en la página; n = personas."""
        if not cubo:
            ac = db.cols("ayudas")
            dims = [d for d in ("fuente", "es_agregada", "programa_id", "estado", "estado_fuente", "municipio", "comuna", "tipo") if d in ac]
            pers = ("sum(CASE WHEN es_agregada = 1 THEN coalesce(n_beneficiarios, 0) ELSE 1 END)"
                    if "es_agregada" in ac and "n_beneficiarios" in ac else "count(*)")
            mto = "sum(monto)" if "monto" in ac else "NULL"
            sel = ", ".join(qi(d) for d in dims)
            cubo["dims"] = dims
            cubo["filas"] = db.q(f"SELECT {sel + ', ' if dims else ''}{pers} AS n, {mto} AS monto FROM ayudas"
                                 + (f" GROUP BY {', '.join(str(i + 1) for i in range(len(dims)))}" if dims else ""))
        return cubo["dims"], cubo["filas"]

    def enrollar(grupos: list) -> list:
        dims, filas = cubo_ayudas()
        grupos = [g for g in grupos if g in dims]
        acc = {}
        for f in filas:
            x = acc.setdefault(tuple(f[g] for g in grupos), [0, 0.0])
            x[0] += f["n"] or 0
            x[1] += f["monto"] or 0
        return [dict(zip(grupos, k), n=v[0], monto=v[1]) for k, v in acc.items()]

    def s_programas():
        if not db.hay("programas", "id"):
            return f'<p class="vac">{VACIO}</p>'
        vistas.add("programas")
        filas = db.q("SELECT * FROM programas")
        if not filas:
            return f'<p class="vac">{VACIO}</p>'
        extra, fuentes = defaultdict(dict), []
        if db.hay("ayudas", "programa_id"):
            for r in enrollar(["programa_id", "fuente"]):
                extra[r["programa_id"]][r.get("fuente", "ayudas")] = {"n": r["n"], "m": r["monto"]}
            fuentes = sorted({k for d in extra.values() for k in d}, key=str)
        nc = {r["programa_id"]: r["n"] for r in db.q("SELECT programa_id, count(*) AS n FROM contratos GROUP BY 1")} if db.hay("contratos", "programa_id") else {}
        na = {r["programa_id"]: r["n"] for r in db.q("SELECT programa_id, count(*) AS n FROM alertas GROUP BY 1")} if db.hay("alertas", "programa_id") else {}
        dinero = lambda v, f: pesos(v) if v is not None else '<span class="nul">·</span>'  # noqa: E731
        fmt_m = {}
        for f in filas:
            for fu in fuentes:
                x = extra.get(f["id"], {}).get(fu)
                n = x["n"] if x else None
                f[f"personas · ayudas «{fu}»"] = n if n is None or n >= N_MIN else f"<{N_MIN}"
                f[f"monto · ayudas «{fu}»"] = x["m"] if x and (n or 0) >= N_MIN else None
                fmt_m[f"monto · ayudas «{fu}»"] = dinero
            f["contratos"] = nc.get(f["id"])
            f["alertas"] = na.get(f["id"])
        nota = ('<p class="nota">Las columnas «personas/monto · ayudas» van por fuente de la fila de ayudas: no se suman entre '
                "sí (la fila agregada del tablero y las filas sintéticas describen el mismo dinero).</p>") if fuentes else ""
        return nota + tabla(filas, n_txt=90, fmt={
            **fmt_m,
            "contratos": lambda v, f: a(u("/contratos", programa_id=f["id"]), v) if v else '<span class="nul">·</span>',
            "alertas": lambda v, f: a(u("/alertas", q=f["id"]), v) if v else '<span class="nul">·</span>'})
    S.append(seccion("Programas", s_programas, "programas"))

    def s_ayudas():
        if not db.hay("ayudas"):
            return f'<p class="vac">{VACIO}</p>'
        vistas.add("ayudas")
        ac = db.cols("ayudas")
        n = db.val("SELECT count(*) FROM ayudas")
        if not n:
            return f'<p class="vac">{VACIO}</p>'
        o = [f"<p>{miles(n)} filas en ayudas"]
        if "fuente" in ac:
            o.append(' <span class="nota">(la fila agregada del tablero y las filas individuales sintéticas describen el mismo dinero: no se suman)</span>')
        o.append("</p><div class='cols'>")
        o.append(agregados_html(enrollar(["fuente", "es_agregada", "programa_id", "estado", "estado_fuente"]), "Por fuente, programa y estado (n = personas)"))
        o.append(agregados_html(enrollar(["fuente", "municipio", "comuna"]), "Por fuente, municipio y comuna (n = personas)"))
        o.append(agregados_html(enrollar(["fuente", "tipo", "estado"]), "Por fuente, tipo y estado (n = personas)"))
        o.append("</div>")
        return "".join(o)
    S.append(seccion("Ayudas (agregados)", s_ayudas, "ayudas"))

    def s_personas():
        o = []
        for t, grupos in (("beneficiarios", [["municipio"], ["municipio", "comuna"]]),
                          ("unidades_productivas", [["municipio"], ["sector"], ["es_informal", "tipo_puesto"], ["nivel_afectacion"]]),
                          ("posibles_duplicados", [["metodo", "estado"]])):
            if not db.hay(t):
                continue
            vistas.add(t)
            n = db.val(f"SELECT count(*) FROM {qi(t)}")
            o.append(f"<h3>{e(t)}: {miles(n)} filas</h3>")
            if n:
                o.append('<div class="cols">' + agregados(db, t, *grupos) + "</div>")
        return "".join(o) or f'<p class="vac">{VACIO}</p>'
    S.append(seccion("Beneficiarios, unidades productivas y posibles duplicados (conteos)", s_personas, "personas"))

    def s_conf():
        ts = [t for t in db.esq if t.lower().startswith("confirmaciones")]
        if not ts:
            return f'<p class="vac">{VACIO}</p>'
        o = []
        for t in ts:
            vistas.add(t)
            n = db.val(f"SELECT count(*) FROM {qi(t)}")
            o.append(f"<h3>{e(t)}: {miles(n)} filas</h3>")
            if not n:
                o.append(f'<p class="vac">{VACIO}</p>')
                continue
            o.append(matriz_confusion(db, t))
            cols = db.cols(t)
            if not es_personal(t, cols):
                o.append(tabla_agregada(db, t))
                continue
            cand = [c for c in cols if c not in ("canal", "respuesta") and not RE_PERSONA.match(c.lower())
                    and not NO_AGRUPAR.match(c.lower())]
            o.append('<div class="cols">' + agregados(db, t, ["canal", "respuesta"],
                                                      *[[c] for c in pocos_valores(db, t, cand[:16], 20)]) + "</div>")
        return "".join(o)
    S.append(seccion("Confirmaciones", s_conf, "confirmaciones"))

    def s_geo():
        if not db.hay("agregados_geo"):
            return f'<p class="vac">{VACIO}</p>'
        vistas.add("agregados_geo")
        gc = db.cols("agregados_geo")
        grupos = [g for g in ("programa_id", "estado_fuente") if g in gc]
        if not grupos or "n" not in gc:
            return tabla_agregada(db, "agregados_geo")
        filas = db.q(f"SELECT {', '.join(grupos)}, count(*) AS celdas, sum(n) AS personas, min(n) AS n_min_celda, max(n) AS n_max_celda "
                     f"FROM agregados_geo GROUP BY {', '.join(str(i + 1) for i in range(len(grupos)))} HAVING sum(n) >= {N_MIN}")
        return '<p class="nota">Puntos de calor del tablero (celdas lat/lng con conteo).</p>' + tabla(filas)
    S.append(seccion("Agregados geográficos", s_geo, "geo"))

    patron = re.compile(r"^(programa_|pares|concentracion|combinacion|sint_)", re.I)
    for t in sorted(db.esq):
        if t in vistas or not patron.match(t):
            continue
        S.append(seccion(f"Tabla {t}", lambda t=t: tabla_agregada(db, t), t))
    esperadas = [t for t in ("programa_atributos", "programa_pares", "concentracion", "combinaciones", "confirmaciones_msg") if t not in db.esq]
    if esperadas:
        S.append(f'<p class="nota">Tablas que aún no existen en la base: {e(", ".join(esperadas))} — aparecerán aquí solas cuando el pipeline las cree.</p>')
    return "Beneficiarios y programas", "".join(S)


# ───────────────────────────────────────────────────────────── 7. explorador de tablas

def condicion(col: str, v: str):
    """Filtro de una columna → (sql, args). Admite =x, !x, >n, <n, >=n, <=n, null, !null; por defecto 'contiene'."""
    c = qi(col)
    if v.lower() == "null":
        return f"({c} IS NULL OR {c} = '')", []
    if v.lower() == "!null":
        return f"({c} IS NOT NULL AND {c} <> '')", []
    m = re.match(r"^(>=|<=|<>|!=|=|>|<)\s*(.*)$", v, re.S)
    if m:
        op, x = m.group(1), m.group(2)
        try:
            num = float(x.replace(",", "."))
        except ValueError:
            num = None
        if op in ("=", "<>", "!="):
            if num is not None:
                return (f"({c} = ? OR {c} = ?)" if op == "=" else f"({c} <> ? AND {c} <> ?)"), [x, num]
            return f"{c} {'=' if op == '=' else '<>'} ?", [x]
        return f"{c} {op} ?", [num if num is not None else x]
    if v.startswith("!"):
        return f"(sinac({c}) NOT LIKE ? OR {c} IS NULL)", [f"%{sinac(v[1:])}%"]
    return f"sinac({c}) LIKE ?", [f"%{sinac(v)}%"]


def pag_tablas(db: Base, p: P):
    filas = []
    for t, info in db.esq.items():
        try:
            n = db.val(f"SELECT count(*) FROM {qi(t)}")
        except sqlite3.Error:
            n = None
        filas.append({"tabla": t, "tipo": info["tipo"], "filas": n, "columnas": ", ".join(info["cols"]),
                      "individual": ("sí · sintética (se ve fila por fila)" if es_personal(t, info["cols"]) and todo_sintetico(db, t)
                                     else "sí (sólo agregados)" if es_personal(t, info["cols"]) else "")})
    return "Tablas", ('<p class="nota">Explorador genérico: paginado, filtro por columna, orden, agrupación y descarga CSV.</p>'
                      + tabla(filas, n_txt=400, fmt={"tabla": lambda v, f: a(u("/tabla", t=v), v)}))


# Tablas de personas que hoy sólo tienen datos sintéticos: se pueden ver fila por fila (con aviso). Cada entrada es
# la consulta que cuenta filas NO sintéticas; si da 0, la tabla es toda sintética. Con un solo dato real, vuelve a
# mostrarse sólo agregada.
NO_SINTETICAS = {
    "vista_combinaciones_programas": "SELECT count(*) FROM ayudas WHERE es_agregada = 0 AND fuente <> 'sintetico'",
    "vista_subsidios_por_comuna": "SELECT count(*) FROM ayudas WHERE es_agregada = 0 AND fuente <> 'sintetico'",
    "vista_subsidios_por_persona": "SELECT count(*) FROM ayudas WHERE es_agregada = 0 AND fuente <> 'sintetico'",
    "beneficiarios_por_programa": "SELECT count(*) FROM ayudas WHERE es_agregada = 0 AND fuente <> 'sintetico'",
    "usuarios_sinteticos": "SELECT count(*) FROM beneficiarios WHERE COALESCE(nombre_normalizado, '') NOT LIKE 'SINT %'",
    "ayudas_sinteticas": "SELECT count(*) FROM ayudas WHERE es_agregada = 0 AND fuente <> 'sintetico'",
    "beneficiarios": "SELECT count(*) FROM beneficiarios WHERE COALESCE(nombre_normalizado, '') NOT LIKE 'SINT %'",
    "unidades_productivas": "SELECT count(*) FROM unidades_productivas WHERE id NOT LIKE 'sint%'",
    "ayudas": "SELECT count(*) FROM ayudas WHERE es_agregada = 0 AND fuente <> 'sintetico'",
    "confirmaciones": "SELECT count(*) FROM confirmaciones c LEFT JOIN ayudas a ON a.id = c.ayuda_id WHERE COALESCE(a.fuente, '') <> 'sintetico'",
    "confirmaciones_msg": "SELECT count(*) FROM confirmaciones_msg c LEFT JOIN ayudas a ON a.id = c.ayuda_id WHERE COALESCE(a.fuente, '') <> 'sintetico'",
    "posibles_duplicados": "SELECT count(*) FROM posibles_duplicados d LEFT JOIN beneficiarios b ON b.id_protegido = d.id_protegido_a "
                           "WHERE COALESCE(b.nombre_normalizado, '') NOT LIKE 'SINT %'",
}
AVISO_FILAS_SINTETICAS = ("DATOS SINTÉTICOS: personas, negocios, ayudas y mensajes inventados para la demo (simulación p12/p13). "
                          "Como en esta tabla no hay ningún dato real, se puede ver fila por fila. Los contratos, documentos y "
                          "programas sí son reales.")


def todo_sintetico(db: Base, t: str) -> bool:
    if t.startswith("sint_"):
        return True
    q = NO_SINTETICAS.get(t)
    if not q:
        return False
    try:
        return db.val(q) == 0
    except sqlite3.Error:
        return False


def pag_tabla(db: Base, p: P):
    t = p.get("t")
    if t not in db.esq:
        return "Tabla", f'<p class="vac">No existe la tabla «{e(t)}». {a("/tablas", "ver tablas")}</p>'
    cols = db.esq[t]["cols"]
    personal = es_personal(t, cols)
    sintetica = (personal or t in NO_SINTETICAS) and todo_sintetico(db, t)
    if sintetica:
        personal = False
    w, args = [], []
    for c in cols:
        v = p.get("f_" + c)
        if v and not (personal and RE_PERSONA.match(c.lower())):      # no se filtra por columnas personales
            s, a_ = condicion(c, v)
            w.append(s)
            args += a_
    g = p.get("g") if p.get("g") in cols else ""
    s_col = p.get("s") if p.get("s") in cols else ""
    aviso = f'<p class="aviso">{e(AVISO_FILAS_SINTETICAS)}</p>' if sintetica else ""
    solo_agregadas = False
    if personal:
        aviso = f'<p class="aviso">{e(AVISO_SINTETICO)}</p>'
        if not g:
            if "es_agregada" in cols:
                w.append("es_agregada = 1")
                solo_agregadas = True
            else:
                g = next((c for c in cols if not RE_PERSONA.match(c.lower()) and not NO_AGRUPAR.match(c.lower())), cols[0])
        if g and RE_PERSONA.match(g.lower()):
            g = next((c for c in cols if not RE_PERSONA.match(c.lower()) and not NO_AGRUPAR.match(c.lower())), "")
            if not g:
                return f"Tabla {t}", aviso + '<p class="vac">Esta tabla sólo tiene columnas personales: no se muestra.</p>'
    donde = " WHERE " + " AND ".join(w) if w else ""
    por, pag = p.int("n", 50, 1, 1000), p.int("p", 1, 1)
    orden, sentido = p.get("orden"), ("DESC" if p.get("dir") == "desc" else "ASC")

    if g:
        sel = f"{qi(g)} AS valor, count(*) AS n" + (f", sum({qi(s_col)}) AS suma, avg({qi(s_col)}) AS media" if s_col else "")
        having = f" HAVING count(*) >= {N_MIN}" if personal else ""
        ob = {"valor": "1", "n": "2", "suma": "3", "media": "4"}.get(orden, "2")
        if not s_col and ob in ("3", "4"):
            ob = "2"
        sql = f"SELECT {sel} FROM {qi(t)}{donde} GROUP BY 1{having} ORDER BY {ob} {'ASC' if p.get('dir') == 'asc' else 'DESC'}"
        cuenta = f"SELECT count(*) FROM (SELECT 1 FROM {qi(t)}{donde} GROUP BY {qi(g)}{having})"
        cab_cols = ["valor", "n"] + (["suma", "media"] if s_col else [])
    else:
        ob = f" ORDER BY {qi(orden)} {sentido} NULLS LAST" if orden in cols else ""
        sql = f"SELECT * FROM {qi(t)}{donde}{ob}"
        cuenta = f"SELECT count(*) FROM {qi(t)}{donde}"
        cab_cols = cols

    if p.get("csv"):
        cur = db.con.execute(sql + " LIMIT 500000", args)
        buf = io.StringIO()
        wr = csv.writer(buf, lineterminator="\n")
        wr.writerow([d[0] for d in cur.description])
        for r in cur:
            wr.writerow(["" if v is None else v for v in r])
        nombre = f"{t}{'_por_' + g if g else ''}.csv"
        return Resp(("﻿" + buf.getvalue()).encode("utf-8"), "text/csv; charset=utf-8", 200,
                    {"Content-Disposition": "attachment; filename*=UTF-8''" + quote(nombre)})

    try:
        total = db.val(cuenta, args)
        filas = db.q(sql + " LIMIT ? OFFSET ?", args + [por, (pag - 1) * por])
        error = ""
    except sqlite3.Error as ex:
        total, filas, error = 0, [], f'<p class="err">Error de SQL: {e(ex)}</p>'

    ops_g = [(c, c) for c in cols if not (personal and RE_PERSONA.match(c.lower()))]
    o = [aviso, '<form method="get" action="/tabla">', f'<input type="hidden" name="t" value="{e(t)}">',
         '<div class="f" style="display:flex;flex-wrap:wrap;gap:6px 12px;background:#fff;border:1px solid #dcdfe4;padding:6px 8px;margin:6px 0">',
         f'<label>agrupar por {select("g", ops_g, g, None if personal and not solo_agregadas else "(sin agrupar: ver filas)")}</label>',
         f'<label>sumar {select("s", cols, s_col, "(nada)")}</label>',
         f'<label>filas por página {texto_in("n", por, 4)}</label>']
    for k in ("orden", "dir"):
        if p.get(k):
            o.append(f'<input type="hidden" name="{k}" value="{e(p.get(k))}">')
    o.append(f'<button>aplicar</button> {a(u("/tabla", t=t), "limpiar")} · {a(p.url("/tabla", csv=1, p=None), "descargar CSV")}'
             f' · {a(u("/consulta", sql="SELECT * FROM " + qi(t) + " LIMIT 100"), "abrir en Consulta")}</div>')
    o.append('<p class="nota">Filtros por columna (fila bajo los títulos): texto = contiene (sin tildes ni mayúsculas); '
             "<code>=x</code> exacto · <code>!x</code> no contiene · <code>&gt;n</code> <code>&lt;n</code> <code>&gt;=n</code> "
             "<code>&lt;=n</code> · <code>null</code> · <code>!null</code>. Clic en el título para ordenar; ∑ agrupa por esa columna.</p>")
    if solo_agregadas:
        o.append(f'<p class="nota">Sólo se listan las filas ya agregadas (es_agregada = 1). Las individuales se ven agrupando por una columna (n ≥ {N_MIN}).</p>')
    o.append(error)
    o.append(paginador(p, "/tabla", total or 0, por, pag))
    if g:
        o += [f'<input type="hidden" name="f_{e(c)}" value="{e(p.get("f_" + c))}">' for c in cols if p.get("f_" + c)]
    o.append('<div class="sc"><table><thead><tr>')
    for c in cab_cols:
        act = orden == c
        nuevo = "desc" if (act and p.get("dir") != "desc") else "asc"
        if g:
            nuevo = "asc" if (act and p.get("dir") != "asc") else "desc"
        flecha = (" ▼" if p.get("dir") == "desc" else " ▲") if act else ""
        suma = "" if g or (personal and RE_PERSONA.match(c.lower())) else f' <a href="{e(p.url("/tabla", g=c, p=None, orden=None, dir=None))}" title="agrupar por {e(c)}">∑</a>'
        o.append(f'<th><a href="{e(p.url("/tabla", orden=c, dir=nuevo, p=None))}">{e(c)}{flecha}</a>{suma}'
                 f'{"" if g else "<br><small class=nul>" + e(db.esq[t]["tipos"].get(c, "")) + "</small>"}</th>')
    o.append("</tr>")
    if not g:
        o.append("<tr>" + "".join(f'<td><input type="text" name="f_{e(c)}" value="{e(p.get("f_" + c))}"></td>' for c in cols) + "</tr>")
    o.append("</thead><tbody>")
    if not filas:
        o.append(f'<tr><td colspan="{len(cab_cols)}" class="nul">{VACIO if not w else "ninguna fila con estos filtros"}</td></tr>')
    for f in filas:
        o.append("<tr>")
        for c in cab_cols:
            v = f.get(c)
            if g and c == "valor":
                if personal:
                    h = celda(g, v)
                else:
                    h = a(p.url("/tabla", g=None, s=None, p=None, orden=None, dir=None, **{"f_" + g: "null" if v is None or v == "" else "=" + str(v)}),
                          "(vacío)" if v is None or v == "" else str(v)[:120])
            else:
                h = celda(s_col if g and c in ("suma", "media") else c, v, 200)
            o.append(f'<td class="num">{h}</td>' if es_num(v) else f"<td>{h}</td>")
        o.append("</tr>")
    o.append("</tbody></table></div></form>")
    return f"Tabla {t}" + (f" · agrupada por {g}" if g else ""), "".join(o)


# ───────────────────────────────────────────────────────────── 8. consulta SQL

EJEMPLOS = [
    ("Contratos con facturas y sin ningún documento de ejecución",
     """SELECT c.id_contrato, c.contratista, c.valor, count(*) AS facturas, sum(p.valor_total) AS facturado,
       group_concat(DISTINCT p.estado) AS estados
FROM contratos c JOIN pagos p ON p.contrato_id = c.id_contrato
WHERE NOT EXISTS (SELECT 1 FROM documentos d WHERE d.contrato_id = c.id_contrato AND d.etapa = 'ejecucion')
GROUP BY c.id_contrato ORDER BY facturado DESC"""),
    ("Contratistas con más plata contratada",
     """SELECT contratista, documento_contratista, count(*) AS contratos, sum(valor) AS valor,
       sum(valor_pagado) AS valor_pagado, group_concat(DISTINCT tipo_contrato) AS tipos
FROM contratos GROUP BY documento_contratista, contratista ORDER BY valor DESC LIMIT 50"""),
    ("Documentos dudosos: descargados y con categoría poco confiable",
     """SELECT id_documento, contrato_id, nombre_archivo, etapa, categoria, confianza, metodo_clasificacion, paginas
FROM documentos
WHERE ruta_local IS NOT NULL AND (categoria IS NULL OR confianza < 0.7)
ORDER BY confianza, contrato_id"""),
    ("Brechas de flujo (plata sin soporte documentado)",
     """SELECT etapa, tipo, origen_nombre, destino_nombre, monto, evidencia_tipo, evidencia_id, confianza
FROM flujos WHERE tipo LIKE '%brecha%' OR origen_tipo LIKE '%brecha%' ORDER BY monto DESC"""),
    ("Balance por nodo y etapa: lo que entra frente a lo que sale",
     """WITH mov AS (
  SELECT destino_id AS nodo, destino_nombre AS nombre, etapa, monto AS entra, 0 AS sale FROM flujos
  UNION ALL
  SELECT origen_id, origen_nombre, etapa, 0, monto FROM flujos)
SELECT nodo, nombre, etapa, sum(entra) AS entra, sum(sale) AS sale, sum(entra) - sum(sale) AS diferencia
FROM mov GROUP BY nodo, etapa HAVING sum(entra) > 0 AND sum(sale) > 0 ORDER BY abs(diferencia) DESC"""),
    ("Contratos grandes ya vencidos y sin pagos registrados en SECOP",
     """SELECT id_contrato, contratista, tipo_contrato, valor, valor_facturado, valor_pagado, fecha_fin, estado
FROM contratos
WHERE fecha_fin < date('now') AND coalesce(valor_pagado, 0) = 0
ORDER BY valor DESC LIMIT 100"""),
    ("Contratos con más medidas incumplidas",
     """SELECT v.objeto_id AS contrato_id, c.contratista, c.valor, count(*) AS reglas_incumplidas,
       group_concat(v.regla, ', ') AS reglas
FROM verificaciones v LEFT JOIN contratos c ON c.id_contrato = v.objeto_id
WHERE v.objeto_tipo = 'contrato' AND v.resultado = 'no_cumple'
GROUP BY v.objeto_id ORDER BY reglas_incumplidas DESC, c.valor DESC LIMIT 100"""),
    ("Obligaciones por contrato: cuántas con evidencia en los informes",
     """SELECT a.contrato_id, c.contratista, count(DISTINCT a.id_documento) AS informes, count(*) AS juicios,
       sum(a.resultado = 'realizada_con_evidencia') AS con_evidencia,
       sum(a.resultado IN ('generica', 'no_reporta', 'realizada_sin_evidencia')) AS flojas,
       round(1.0 * sum(a.resultado = 'realizada_con_evidencia') / count(*), 2) AS pct_con_evidencia
FROM actividades_informe a LEFT JOIN contratos c ON c.id_contrato = a.contrato_id
WHERE a.resultado NOT IN ('sin_obligaciones', 'celda_vacia', 'no_requerida')
GROUP BY a.contrato_id ORDER BY pct_con_evidencia, juicios DESC"""),
    ("Mismo archivo (sha256) cargado en contratos distintos",
     """SELECT sha256, count(DISTINCT contrato_id) AS contratos, count(*) AS documentos,
       group_concat(DISTINCT categoria) AS categorias, min(nombre_archivo) AS ejemplo,
       group_concat(DISTINCT contrato_id) AS ids
FROM documentos WHERE sha256 IS NOT NULL
GROUP BY sha256 HAVING count(DISTINCT contrato_id) > 1 ORDER BY contratos DESC LIMIT 100"""),
    ("Lo pagado según documentos frente a facturas y SECOP, por contrato",
     """SELECT c.id_contrato, c.contratista, c.valor, c.valor_pagado AS pagado_secop,
       (SELECT sum(p.valor_total) FROM pagos p WHERE p.contrato_id = c.id_contrato) AS facturas,
       sum(x.valor_num) AS valor_pago_en_documentos, count(*) AS documentos_con_valor
FROM extracciones x JOIN documentos d ON d.id_documento = x.id_documento
JOIN contratos c ON c.id_contrato = d.contrato_id
WHERE x.campo = 'valor_pago'
GROUP BY c.id_contrato ORDER BY valor_pago_en_documentos DESC"""),
    ("Contratistas de prestación de servicios con varios contratos (aquí o en otras entidades)",
     """SELECT c.documento_contratista, min(c.contratista) AS contratista, count(DISTINCT c.id_contrato) AS en_esta_base,
       (SELECT count(*) FROM otros_contratos o WHERE o.documento_contratista = c.documento_contratista) AS en_otras_entidades,
       sum(c.valor) AS valor_aqui
FROM contratos c WHERE c.tipo_contrato LIKE 'Prestaci%'
GROUP BY c.documento_contratista HAVING en_otras_entidades > 0 OR en_esta_base > 1
ORDER BY en_otras_entidades DESC LIMIT 100"""),
    ("RUD: municipios con más familias en el último corte, con unidades del CENU",
     """SELECT r.departamento, r.municipio, r.familias, r.personas, r.viv_destruidas, r.viv_averiadas, c.unidades AS unidades_cenu
FROM rud_municipio r LEFT JOIN cenu_municipio c ON c.divipola = r.divipola
WHERE r.fecha_corte = (SELECT max(fecha_corte) FROM rud_municipio)
ORDER BY r.familias DESC LIMIT 30"""),
]


def sql_permitido(sql: str):
    limpio = re.sub(r"/\*.*?\*/", " ", sql, flags=re.S)
    limpio = re.sub(r"--[^\n]*", " ", limpio).strip()
    if not re.match(r"(?i)^(select|with)\b", limpio):
        return False
    return True


def pag_consulta(db: Base, p: P):
    sql = p.get("sql").strip().rstrip(";").strip()
    lim = p.int("limite", 500, 1, 20000)
    o = ['<form method="get" action="/consulta">',
         f'<textarea name="sql" rows="9" spellcheck="false" placeholder="SELECT … (sólo lectura)">{e(sql)}</textarea>',
         f'<p><label>límite de filas {texto_in("limite", lim, 6)}</label> <button>ejecutar</button> '
         f'<button name="csv" value="1">descargar CSV</button> '
         f'<span class="nota">Sólo SELECT / WITH · base en sólo lectura · máximo {SEG_CONSULTA:g} s por consulta · '
         f"función extra: <code>sinac(texto)</code> (minúsculas sin tildes)</span></p></form>"]
    if sql:
        if not sql_permitido(sql):
            o.append('<p class="err">Sólo se permiten consultas que empiecen por SELECT o WITH (una sola sentencia).</p>')
        else:
            db.limite(SEG_CONSULTA)
            t0 = time.perf_counter()
            try:
                cur = db.con.execute(sql)
                cols = [d[0] for d in cur.description] if cur.description else []
                filas = cur.fetchmany(lim + 1)
                seg = time.perf_counter() - t0
                mas = len(filas) > lim
                filas = filas[:lim]
                if p.get("csv"):
                    buf = io.StringIO()
                    wr = csv.writer(buf, lineterminator="\n")
                    wr.writerow(cols)
                    for r in filas:
                        wr.writerow(["" if v is None else v for v in r])
                    return Resp(("﻿" + buf.getvalue()).encode("utf-8"), "text/csv; charset=utf-8", 200,
                                {"Content-Disposition": "attachment; filename=consulta.csv"})
                # nombres de columna repetidos: se numeran para no perder datos
                vistos, nombres = {}, []
                for c in cols:
                    vistos[c] = vistos.get(c, 0) + 1
                    nombres.append(c if vistos[c] == 1 else f"{c}_{vistos[c]}")
                dic = [dict(zip(nombres, r)) for r in filas]
                o.append(f'<p class="nota">{miles(len(dic))} filas{" (hay más: sube el límite)" if mas else ""} · {seg * 1000:.0f} ms</p>')
                o.append(tabla(dic, nombres, vacio="La consulta no devolvió filas.", n_txt=400))
            except sqlite3.Error as ex:
                m = str(ex)
                if "interrupted" in m:
                    m = f"La consulta pasó de {SEG_CONSULTA:g} s y se canceló."
                o.append(f'<p class="err">Error: {e(m)}</p>')
            except sqlite3.Warning as ex:
                o.append(f'<p class="err">Error: {e(ex)} (una sola sentencia por consulta)</p>')
    o.append("<h2>Consultas de ejemplo</h2><ol>")
    for titulo, s in EJEMPLOS:
        o.append(f"<li>{a(u('/consulta', sql=s), titulo)}</li>")
    o.append("</ol><h2>Esquema</h2><div class='cols'>")
    for t, info in db.esq.items():
        o.append(f"<details><summary>{e(t)} <small class=nul>({info['tipo']}, {len(info['cols'])} col.)</small></summary>"
                 + "<br>".join(f"{e(c)} <small class=nul>{e(info['tipos'].get(c, ''))}</small>" for c in info["cols"])
                 + f"<br>{a(u('/tabla', t=t), 'explorar')}</details>")
    o.append("</div>")
    return "Consulta SQL (sólo lectura)", "".join(o)


# ───────────────────────────────────────────────────────────── subsidios (la vista principal)

ALCANCE_APOYOS = ("apoyo_afectados_sismo", "dudoso")
ETQ_ALCANCE = {"apoyos": "apoyos a afectados (+ dudosos)", "apoyo_afectados_sismo": "apoyos a afectados por el sismo",
               "dudoso": "dudoso", "subsidio_otro": "subsidios que no son del sismo",
               "no_entrega_apoyos": "no entrega apoyos (compras, obras, personal)", "todos": "todos los contratos"}
TIPOS_FLUJO_SUBSIDIO = ("giro_nacion", "dispersion", "brecha_sin_contrato", "brecha_saldo", "convenio_apoyos", "subcontrato")
EJECUTAN = "('ejecuta', 'constituye')"
CLASE_PASO = {"sí": "v", "parcial": "a", "no": "r", "pendiente": "", "no aplica": "na"}
ETQ_RELACION = {"ejecuta": "lo ejecuta", "constituye": "lo constituye", "marco_nacional": "marco nacional",
                "otro_territorio": "mismo programa en otro territorio"}
SQL_CONTRATOS_CALI = (f"SELECT DISTINCT cp.contrato_id FROM contrato_programa cp JOIN subsidio_resumen s "
                      f"ON s.programa_id = cp.programa_id WHERE cp.relacion IN {EJECUTAN}")


def marcas_seguimiento(v, f=None) -> str:
    """«anuncio: sí · contrato: no · …» → insignias. Verde sí, ámbar parcial, rojo no, gris pendiente, tachado no aplica."""
    if not v:
        return '<span class="nul">·</span>'
    o = []
    for parte in str(v).split(" · "):
        nombre, _, val = parte.partition(": ")
        o.append(f'<span class="ins {CLASE_PASO.get(val, "")}" title="{e(nombre)}: {e(val)}">{e(nombre)}</span>')
    return " ".join(o)


def lista_falta(v, f=None) -> str:
    if not v:
        return '<span class="nul">·</span>'
    return "<ul class='falta'>" + "".join(f"<li>{e(x)}</li>" for x in str(v).split(" | ")) + "</ul>"


def programas_contrato(v, f=None) -> str:
    """«programa=relación; programa=relación» → enlaces."""
    if not v:
        return '<span class="nul">sin programa</span>'
    o = []
    for par in str(v).split("; "):
        pid, _, rel = par.partition("=")
        o.append(a(u("/subsidio", id=pid), pid) + (f' <small class="nul">{e(ETQ_RELACION.get(rel, rel))}</small>' if rel else ""))
    return "<br>".join(o)


# cumplimiento por actividad (p09): de las obligaciones juzgables de cada informe, cuántas reportan una actividad concreta
CONCRETA = "('realizada_con_evidencia', 'realizada_sin_evidencia')"
JUZGABLE = "('realizada_con_evidencia', 'realizada_sin_evidencia', 'generica', 'no_reporta')"


def pct_cump(v, f) -> str:
    if v is None:
        return '<span class="nul" title="sin informes con actividades juzgadas">·</span>'
    cls = "v" if v >= 0.8 else "a" if v >= 0.5 else "r"
    cid = f.get("id_contrato") or f.get("contrato_id")
    insig = f'<span class="ins {cls}">{v:.0%}</span>'
    return f'<a href="{e(u("/contrato", id=cid) + "#actividades")}">{insig}</a>' if cid else insig


def sql_contratos_alcance(db: Base, donde: str) -> str:
    C = db.cols("contratos")
    ent = "e.nombre AS entidad," if db.hay("entidades", "id", "nombre") else ""
    j_ent = "LEFT JOIN entidades e ON e.id = c.entidad_id" if ent else ""
    docs = ("(SELECT count(*) FROM documentos d WHERE d.contrato_id = c.id_contrato) AS n_docs,"
            "(SELECT count(*) FROM documentos d WHERE d.contrato_id = c.id_contrato AND d.etapa IN ('ejecucion', 'cierre')) AS docs_ejecucion,"
            if db.hay("documentos", "contrato_id", "etapa") else "")
    fact = "(SELECT count(*) FROM pagos pg WHERE pg.contrato_id = c.id_contrato) AS facturas," if db.hay("pagos", "contrato_id") else ""
    nc = ("(SELECT group_concat(DISTINCT v.regla) FROM verificaciones v WHERE v.objeto_tipo = 'contrato' "
          "AND v.objeto_id = c.id_contrato AND v.resultado = 'no_cumple') AS no_cumple,"
          if db.hay("verificaciones", "objeto_id", "regla", "resultado") else "")
    op = "c.operador_mencionado," if "operador_mencionado" in C else ""
    progs = ("(SELECT group_concat(cp.programa_id || '=' || cp.relacion, '; ') FROM contrato_programa cp "
             "WHERE cp.contrato_id = c.id_contrato) AS programas," if db.hay("contrato_programa", "contrato_id") else "")
    cump = (f"(SELECT count(DISTINCT ai.id_documento) FROM actividades_informe ai WHERE ai.contrato_id = c.id_contrato AND ai.n > 0) AS informes_juzgados,"
            f"(SELECT 1.0 * sum(ai.resultado IN {CONCRETA}) / nullif(sum(ai.resultado IN {JUZGABLE}), 0) FROM actividades_informe ai "
            f" WHERE ai.contrato_id = c.id_contrato AND ai.n > 0) AS pct_actividad_concreta,"
            f"(SELECT 1.0 * sum(ai.resultado = 'realizada_con_evidencia') / nullif(sum(ai.resultado IN {JUZGABLE}), 0) FROM actividades_informe ai "
            f" WHERE ai.contrato_id = c.id_contrato AND ai.n > 0) AS pct_con_evidencia,"
            if db.hay("actividades_informe", "contrato_id", "resultado") else "")
    return (f"SELECT c.id_contrato, {progs} c.contratista, {ent} c.objeto, c.valor, c.valor_pagado, {fact} c.fecha_firma, c.estado, "
            f"{op} {docs} {cump} {nc} CASE WHEN c.id_contrato LIKE 'S1.%' THEN 'SECOP I' ELSE 'SECOP II' END AS fuente, "
            f"al.alcance, al.probabilidad, al.metodo "
            f"FROM contratos c LEFT JOIN contrato_alcance al ON al.contrato_id = c.id_contrato {j_ent} "
            f"WHERE {donde} ORDER BY c.valor DESC")


FMT_CONTRATOS_ALC = {
    "id_contrato": lambda v, f: a(u("/contrato", id=v), v),
    "programas": programas_contrato,
    "alcance": lambda v, f: f'<span class="ins {"v" if v == "apoyo_afectados_sismo" else "a" if v == "dudoso" else ""}">{e(v)}</span>',
    "probabilidad": lambda v, f: f"{v:.2f}" if v is not None else '<span class="nul">·</span>',
    "valor_pagado": lambda v, f: ('<span class="nul" title="SECOP I no publica pagos">no se publica</span>'
                                  if str(f.get("id_contrato", "")).startswith("S1.") else pesos(v)),
    "no_cumple": lambda v, f: " ".join(f'<span class="ins r">{e(x)}</span>' for x in sorted(v.split(","), key=nat)) if v else '<span class="nul">·</span>',
    "pct_actividad_concreta": pct_cump,
    "pct_con_evidencia": pct_cump,
}
ETQ_CONTRATOS_ALC = {"valor_pagado": "pagado (SECOP)", "operador_mencionado": "operador nombrado", "n_docs": "docs",
                     "docs_ejecucion": "docs de ejecución", "no_cumple": "medidas que no cumple", "probabilidad": "prob. Jev",
                     "metodo": "marcado por", "programas": "programa(s)", "informes_juzgados": "informes juzgados",
                     "pct_actividad_concreta": "% cumplimiento (actividad concreta)", "pct_con_evidencia": "% con evidencia"}
ETQ_FOCO = {"reactivacion_negocios": "reactivación de negocios (núcleo del reto)", "apoyo_hogares": "apoyo a hogares (contexto)",
            "otro": "otro"}
LEYENDA_PASOS = ('<p class="nota">Cada eslabón: <span class="ins v">sí</span> hay evidencia pública · '
                 '<span class="ins a">parcial</span> · <span class="ins r">no</span> debería existir y no se encontró · '
                 '<span class="ins">pendiente</span> depende del canal con beneficiarios · '
                 '<span class="ins na">no aplica</span> a ese tipo de apoyo. Pase el cursor para ver el estado.</p>')


def pag_subsidios(db: Base, p: P):
    if not db.hay("subsidio_resumen", "programa_id", "pasos_si"):
        return "Subsidios", (f'<p class="vac">{VACIO} <small>(falta correr p11b_alcance.py y p15_subsidios.py)</small></p>')
    # territorio: todo lo afectado por defecto; un departamento (más los programas nacionales) o sólo Cali
    cols_s = db.cols("subsidio_resumen")
    deps = sorted({d.strip() for (v,) in db.con.execute("SELECT DISTINCT departamento FROM subsidio_resumen WHERE departamento IS NOT NULL")
                   for d in str(v).split(";") if d.strip() and d.strip() != "nacional"}) if "departamento" in cols_s else []
    dep = p.get("dep") if p.get("dep") in deps else None
    solo_cali = bool(p.get("cali"))
    todos = not (dep or solo_cali)
    w = ("WHERE en_cali = 1" if solo_cali else
         f"WHERE (departamento LIKE '%{dep}%' OR departamento = 'nacional')" if dep else "")
    S = []
    if deps:
        S.append('<p class="nota"><b>Territorio:</b> '
                 + (f'<b>todo el territorio afectado</b>' if todos else a("/subsidios", "todo el territorio afectado"))
                 + " · " + (f'<b>Cali</b>' if solo_cali else a(u("/subsidios", cali=1), "sólo Cali"))
                 + " · por departamento: "
                 + " · ".join(f"<b>{e(d)}</b>" if d == dep else a(u("/subsidios", dep=d), d) for d in deps)
                 + ". Los programas nacionales aparecen en todos los departamentos.</p>")
    intro = ('<p class="nota">Esta vista parte de los <b>programas públicos de subsidio y apoyo</b> a los afectados por el sismo y '
             'sigue cada uno por la cadena <b>anuncio → norma → asignación → presupuesto → compromiso → giro → contrato → ejecución → '
             'pagos → entrega → confirmación</b>, con los contratos de SECOP II y SECOP I que los ejecutan. Un programa es lo que recibe '
             'el beneficiario: los operadores de pago (MOVii, SuperGIROS), las bolsas (rentas reorientadas) y los vehículos '
             '(Fondo Milagro) son datos del programa, no programas. Los programas de plata privada (donaciones) van aparte, en «Sector privado»: se guardan de referencia pero no se siguen por la cadena. La contratación general de la emergencia (obras, logística, personal) '
             f'sigue en {a(u("/contratos", alcance="todos"), "Contratos → todos")}.</p>')

    def s_cifras():
        r = db.uno(f"""SELECT count(*) n, sum(origen <> 'catalogo') deriv, sum(n_contratos > 0) con_c,
                              sum(dispersado_reportado > 0) con_d, sum(dispersado_reportado) disp, sum(pagos_reportados) np,
                              sum(brecha_sin_soporte) br, sum(n_docs_ejecucion > 0) con_e, sum(n_facturas > 0) con_f,
                              sum(pasos_si) ps, sum(pasos_aplican) pa FROM subsidio_resumen {w}""")
        if not r["n"]:
            return ('<p class="nota">Todavía no hay resumen de programas: lo arma p15_subsidios.py, el último paso del '
                    'pipeline. Si el pipeline está corriendo, vuelve cuando termine.</p>')
        c = db.uno(f"""SELECT count(*) n, sum(c.valor) v, sum(c.valor_pagado) pg, sum(c.id_contrato LIKE 'S1.%') s1
                       FROM contratos c WHERE c.id_contrato IN ({SQL_CONTRATOS_CALI} {'' if todos else ('AND s.en_cali = 1' if solo_cali else "AND (s.departamento LIKE '%" + dep + "%' OR s.departamento = 'nacional')")})""")
        giro = db.val("SELECT sum(monto) FROM flujos WHERE tipo = 'giro_nacion'") if db.hay("flujos", "tipo") else None
        saldo = db.val("SELECT sum(monto) FROM flujos WHERE tipo = 'brecha_saldo'") if db.hay("flujos", "tipo") else None
        o = ['<div class="cifras">',
             f"<div><b>{miles(r['n'])}</b>programas públicos {'en todo el territorio afectado' if todos else 'que aplican en Cali' if solo_cali else 'en ' + e(dep) + ' (con los nacionales)'}"
             f"{' · ' + miles(r['deriv']) + ' hallados sólo por su contrato o BPIN' if r['deriv'] else ''}</div>",
             f"<div><b>{miles(r['ps'])} de {miles(r['pa'])}</b>eslabones con evidencia pública ({pct(r['ps'], r['pa'])})</div>",
             f"<div><b>{miles(r['con_c'])}</b>con contrato público que lo ejecuta</div>",
             f"<div><b>{miles(r['con_e'])}</b>con documentos de ejecución</div>",
             f"<div><b>{miles(r['con_f'])}</b>con facturas o pagos en SECOP</div>",
             f"<div><b>{miles(r['con_d'])}</b>con entrega reportada a beneficiarios</div>",
             f"<div><b>{miles(c['n'])} · {pesos_m(c['v'])}</b>contratos que ejecutan apoyos ({miles(c['s1'])} de SECOP I)</div>",
             f"<div><b>{pesos_m(c['pg'])}</b>pagado en SECOP II en esos contratos</div>",
             f"<div><b>{pesos_m(giro)}</b>girado por la Nación a Cali</div>",
             f"<div><b>{pesos_m(r['disp'])} · {miles(r['np'])} pagos</b>dispersado según el tablero</div>",
             f"<div><b>{pesos_m(r['br'])}</b>dispersado sin contrato público que lo soporte</div>",
             f"<div><b>{pesos_m(saldo)}</b>girado sin dispersión reportada</div>", "</div>",
             '<p class="nota">Los montos anunciados no se suman: varios programas son vehículos o se financian entre sí '
             "(p. ej. el giro de la UNGRD alimenta los pagos por MOVii y SuperGIROS). Un contrato puede servir a más de un programa; "
             "aquí se cuenta una sola vez.</p>"]
        return "".join(o)

    def s_programas():
        cfoco = "foco, " if "foco" in db.cols("subsidio_resumen") else ""
        cterr = "departamento, municipio, " if "departamento" in db.cols("subsidio_resumen") else ""
        filas = db.q(f"""SELECT {cfoco}programa_id, nombre, {cterr}pasos_si || ' de ' || pasos_aplican AS pasos, que_se_puede_seguir,
                                monto_anunciado, girado_nacion, n_contratos, valor_contratos, pagado_secop, n_facturas,
                                n_docs_ejecucion, beneficiarios_en_docs, dispersado_reportado, pagos_reportados,
                                brecha_sin_soporte, medidas_no_cumple, alertas_abiertas, bpin, hacienda_asignado,
                                hacienda_comprometido, hacienda_pagado, mi_valor_ejecutado, operador, tipo_apoyo, origen
                         FROM subsidio_resumen {w}
                         ORDER BY {"CASE foco WHEN 'reactivacion_negocios' THEN 0 WHEN 'apoyo_hogares' THEN 1 ELSE 2 END, " if cfoco else ""}
                                  1.0 * pasos_si / max(pasos_aplican, 1) DESC, COALESCE(monto_anunciado, valor_contratos) DESC NULLS LAST""")
        fmt = {"programa_id": lambda v, f: a(u("/subsidio", id=v), v),
               "foco": lambda v, f: f'<span class="ins {"v" if v == "reactivacion_negocios" else ""}">{e(ETQ_FOCO.get(v, v or "·"))}</span>',
               "que_se_puede_seguir": marcas_seguimiento,
               "medidas_no_cumple": lambda v, f: " ".join(f'<span class="ins r">{e(x)}</span>' for x in v.split(", ")) if v else '<span class="nul">·</span>',
               "bpin": lambda v, f: " ".join(a(u("/tabla", t="proyectos", f_bpin="=" + b), b) for b in str(v).split(";")) if v else '<span class="nul">·</span>',
               "beneficiarios_en_docs": lambda v, f: miles(v) if v else '<span class="nul">·</span>',
               "origen": lambda v, f: "anunciado" if v == "catalogo" else '<span class="ins a">hallado por contrato o BPIN</span>',
               "girado_nacion": lambda v, f: pesos(v) if v else '<span class="nul">·</span>'}
        etq = {"programa_id": "programa", "monto_anunciado": "anunciado", "pasos": "eslabones con evidencia",
               "girado_nacion": "girado por la Nación", "n_contratos": "contratos", "valor_contratos": "valor contratos",
               "pagado_secop": "pagado (SECOP II)", "n_facturas": "facturas", "n_docs_ejecucion": "docs de ejecución",
               "beneficiarios_en_docs": "beneficiarios según documentos", "dispersado_reportado": "dispersado (tablero)",
               "pagos_reportados": "pagos", "brecha_sin_soporte": "sin soporte público",
               "mi_valor_ejecutado": "ejecutado BPIN (MapaInversiones)", "medidas_no_cumple": "no cumple",
               "hacienda_asignado": "asignado (Hacienda)", "hacienda_comprometido": "comprometido RP (Hacienda)",
               "hacienda_pagado": "pagado (Hacienda)", "operador": "operador / canales de pago",
               "alertas_abiertas": "alertas", "que_se_puede_seguir": "cadena", "origen": "cómo se conoció"}
        enlace = (a(u("/subsidios", cali=1), "ver sólo los que aplican en Cali") if not solo_cali
                  else a("/subsidios", "ver todo el territorio afectado"))
        return (LEYENDA_PASOS + tabla(filas, fmt=fmt, etq=etq, n_txt=70)
                + f'<p class="nota">{enlace} · {a(u("/salida", f="subsidios.csv"), "subsidios.csv")} · '
                  "«Ejecutado BPIN» es de todo el proyecto de inversión, no sólo del apoyo.</p>")

    def s_falta():
        filas = db.q(f"""SELECT programa_id, nombre, pasos_si || ' de ' || pasos_aplican AS pasos, falta FROM subsidio_resumen {w}
                         ORDER BY 1.0 * pasos_si / max(pasos_aplican, 1), COALESCE(monto_anunciado, valor_contratos) DESC NULLS LAST""")
        return (tabla(filas, fmt={"programa_id": lambda v, f: a(u("/subsidio", id=v), v), "falta": lista_falta},
                      etq={"programa_id": "programa", "pasos": "eslabones con evidencia", "falta": "qué falta y por qué"}, n_txt=90)
                + '<p class="nota">Cada vacío dice si el dato no existe, no se publica, o depende de algo que aún no opera.</p>')

    def s_contratos():
        filas = db.q(sql_contratos_alcance(db, "c.id_contrato IN (SELECT contrato_id FROM contrato_programa)"))
        tot = db.q("""SELECT al.alcance, al.metodo, count(*) AS contratos, sum(c.valor) AS valor
                      FROM contrato_alcance al JOIN contratos c ON c.id_contrato = al.contrato_id GROUP BY 1, 2 ORDER BY 4 DESC""")
        n = db.val("SELECT count(*) FROM contratos")
        return (tabla(filas, fmt=FMT_CONTRATOS_ALC, etq=ETQ_CONTRATOS_ALC, n_txt=120)
                + '<p class="nota">Todo contrato que entrega apoyos queda amarrado a su programa. Si el programa no estaba en el '
                  "catálogo de anuncios, se crea la línea a partir del proyecto de inversión (BPIN) o del contrato mismo. "
                  f'{a(u("/salida", f="subsidios_contratos.csv"), "subsidios_contratos.csv")}</p>'
                + f"<details><summary>cómo quedaron marcados los {miles(n)} contratos (y cuántos quedan fuera)</summary>"
                + tabla(tot, fmt={"alcance": lambda v, f: a(u("/contratos", alcance=v), v)})
                + '<p class="nota">Regla: prestación de servicios con persona natural → no entrega apoyos. El resto: Jev lee '
                  "el objeto (umbral 0,7; por debajo queda «dudoso»). Las semillas amarran contratos a programas cuando el "
                  "objeto, el BPIN o la norma lo dicen.</p></details>")

    def s_dudosos():
        filas = db.q(sql_contratos_alcance(db, "al.alcance = 'dudoso' AND c.id_contrato NOT IN (SELECT contrato_id FROM contrato_programa)"))
        return (tabla(filas, fmt=FMT_CONTRATOS_ALC, etq=ETQ_CONTRATOS_ALC, n_txt=160, vacio="No quedó ninguno por revisar.")
                + '<p class="nota">Jev no llegó a 0,7 de probabilidad en ninguna marca. Los decide una persona; no cuentan en '
                  "ningún programa mientras tanto.</p>")

    def s_otros():
        filas = db.q(sql_contratos_alcance(db, "al.alcance = 'subsidio_otro'"))
        return ("<details><summary>" + f"{len(filas)} contratos que entregan subsidios pero no por el sismo "
                "(quedan fuera del seguimiento)</summary>"
                + tabla(filas, fmt=FMT_CONTRATOS_ALC, etq=ETQ_CONTRATOS_ALC, n_txt=120) + "</details>")

    def s_flujos():
        marcas = ",".join(f"'{x}'" for x in TIPOS_FLUJO_SUBSIDIO)
        filas = db.q(f"""SELECT origen_nombre AS de, destino_nombre AS hacia, etapa, tipo, monto, n_beneficiarios,
                                evidencia_tipo, evidencia_id, confianza FROM flujos WHERE tipo IN ({marcas})
                         ORDER BY CASE tipo WHEN 'giro_nacion' THEN 0 WHEN 'brecha_sin_contrato' THEN 1
                                  WHEN 'dispersion' THEN 2 WHEN 'brecha_saldo' THEN 3 ELSE 4 END, monto DESC""")
        fmt = {"evidencia_id": lambda v, f: enlace_objeto(f.get("evidencia_tipo"), v) if f.get("evidencia_tipo") == "contrato" else e(v),
               "confianza": lambda v, f: ('<span class="ins r">sin soporte</span>' if v == 0 else f"{v:.1f}") if v is not None else ""}
        return (tabla(filas, fmt=fmt, fila_cls=lambda f: "brecha" if str(f.get("tipo", "")).startswith("brecha") else "")
                + f'<p class="nota">Sólo los tramos de plata de subsidios y apoyos. Confianza 0 = tramo que tuvo que existir '
                  f'pero no tiene contrato ni documento público. Diagrama completo en {a("/flujos", "Flujos")}.</p>')

    def s_medidas():
        filas = db.q(f"""SELECT v.regla, v.objeto_tipo, v.objeto_id, v.resultado, v.esperado, v.observado, v.detalle
                         FROM verificaciones v
                         WHERE (v.objeto_tipo IN ('programa', 'giro', 'ayuda')
                                OR (v.objeto_tipo = 'contrato' AND v.resultado IN ('no_cumple', 'cumple') AND v.objeto_id IN
                                    (SELECT contrato_id FROM contrato_programa WHERE relacion IN {EJECUTAN})))
                         ORDER BY (COALESCE(v.detalle, '') LIKE '[simulación%'), (v.resultado = 'no_cumple') DESC,
                                  (v.objeto_tipo = 'contrato'), CAST(substr(v.regla, 2) AS INTEGER), v.objeto_id""")
        reales = [f for f in filas if not str(f.get("detalle") or "").startswith("[simulación")]
        sim = [f for f in filas if str(f.get("detalle") or "").startswith("[simulación")]
        fmt = {"objeto_id": lambda v, f: (a(u("/subsidio", id=v), v) if f["objeto_tipo"] == "programa"
                                          else enlace_objeto(f["objeto_tipo"], v)),
               "regla": lambda v, f: a(u("/verificaciones", regla=v), v)}
        return (tabla(reales, fmt=fmt, n_txt=260)
                + '<p class="nota">Medidas sobre programas, giros y dispersión, y las que cumplen o no cumplen los contratos '
                  "que ejecutan apoyos (los «sin información» de contratos no se listan aquí).</p>"
                + f"<details><summary>{len(sim)} resultados de simulación con beneficiarios sintéticos (M16–M18): "
                  "prueban que la medida funciona, no son hallazgos</summary>" + tabla(sim, fmt=fmt, n_txt=260) + "</details>")

    S.append(intro)
    S.append(seccion("En cifras", s_cifras))
    S.append(seccion("Programas: hasta dónde se puede seguir la plata", s_programas, "programas"))
    S.append(seccion("Qué falta en cada programa y por qué", s_falta, "falta"))
    S.append(seccion("Contratos de los programas (SECOP II y SECOP I)", s_contratos, "contratos"))
    S.append(seccion("Contratos por revisar a mano (dudosos)", s_dudosos, "dudosos"))
    S.append(seccion("Subsidios que no son del sismo", s_otros))
    S.append(seccion("Por dónde pasa la plata de los subsidios", s_flujos, "flujos"))
    S.append(seccion("Medidas sobre los subsidios", s_medidas, "medidas"))

    def s_privado():
        filas = db.q("""SELECT pa.programa_id, pa.nombre, pa.entidad, pa.municipio, pa.tipo_apoyo, pa.poblacion,
                               pa.monto_programa, pa.url_fuente,
                               CASE WHEN substr(pa.programa_id, -7) = '_aporte' THEN 'tablero de Cali (aliados privados)'
                                    ELSE 'prensa / sitio oficial' END AS de_donde
                        FROM programa_atributos pa WHERE substr(pa.programa_id, 1, 8) = 'privado_'
                        ORDER BY pa.monto_programa DESC""")
        return ('<p class="nota">Aportes y programas financiados con plata privada (donaciones de empresas y gremios). '
                "No entran en la cadena de seguimiento ni en las cifras de arriba porque no son recursos públicos, pero se "
                "guardan para no perderlos y para cruzar duplicidades: un comerciante puede recibir a la vez un apoyo "
                "público y uno privado.</p>"
                + tabla(filas, fmt={"monto_programa": lambda v, f: pesos(v) if v else '<span class="nul">·</span>',
                                    "url_fuente": lambda v, f: a(v, "fuente", ext=True) if v else ""},
                        etq={"monto_programa": "monto anunciado", "de_donde": "de dónde sale"},
                        vacio="No hay programas privados cargados (corre p01 y p11)."))
    S.append(seccion("Sector privado (referencia, fuera de la cadena)", s_privado, "privado"))
    return "Subsidios y apoyos a afectados", "".join(S)


TABLERO_CALI = "https://transparenciaenlaemergencia.ia.cali.gov.co/"
RX_AVANCE = re.compile(r"avance f[ií]sico ([\d.,]+)\s*%.*?financiero ([\d.,]+)\s*%", re.I)


def _lista(items: list[str], mas: int = 0) -> str:
    if not items:
        return ""
    return "<ul class=\"falta\">" + "".join(f"<li>{x}</li>" for x in items) + (f"<li><small>y {mas} más</small></li>" if mas else "") + "</ul>"


def evidencias_programa(db: Base, pid: str, r: dict, at: dict, der: dict) -> dict:
    """Evidencia de cada eslabón con enlaces al documento o a la fuente donde se comprueba."""
    ev = {}
    url = r.get("fuente_url") or at.get("url_fuente") or der.get("fuente_url")
    if url:
        ev["anuncio"] = a(url, "ver el anuncio o la fuente", ext=True)
    if r.get("norma"):
        ver = at.get("norma_verificacion")
        ev["norma"] = e(r["norma"]) + (f"<br><small>{e(ver)}</small>" if ver else "")
    # asignación: los actos que encontró p11c en los documentos de sus contratos
    if db.hay("actos_asignacion", "programa_id"):
        actos = db.q("""SELECT a.acto, a.tipo, a.probabilidad, a.documento_id, d.nombre_archivo, d.url FROM actos_asignacion a
                        LEFT JOIN documentos d ON d.id_documento = a.documento_id
                        WHERE a.programa_id = ? AND a.tipo IN ('asigna_a_beneficiarios', 'aprueba_linea')
                        ORDER BY a.tipo = 'asigna_a_beneficiarios' DESC, a.probabilidad DESC""", (pid,))
        if actos:
            ev["asignación"] = _lista([
                f"{e(x['acto'])} <small>({'asigna a beneficiarios' if x['tipo'] == 'asigna_a_beneficiarios' else 'aprueba la línea'}, "
                f"Jev {x['probabilidad']:.2f})</small> · citado en "
                + a(u("/documento", id=x["documento_id"]), (x["nombre_archivo"] or x["documento_id"] or "")[:50])
                + (" · " + a(x["url"], "SECOP", ext=True) if x.get("url") else "") for x in actos[:6]], max(0, len(actos) - 6))
    # presupuesto: cada BPIN con su ficha en MapaInversiones (DNP) y el avance que reporta
    items = []
    for b in [x.strip() for x in str(r.get("bpin") or "").split(";") if x.strip()]:
        pr = db.uno("SELECT * FROM proyectos WHERE bpin = ? LIMIT 1", (b,)) if db.hay("proyectos", "bpin") else None
        if not pr:
            items.append(f"BPIN {e(b)}")
            continue
        m = RX_AVANCE.search(pr.get("mi_estado") or "")
        av = f" · <b>avance físico {e(m.group(1))} %, financiero {e(m.group(2))} %</b>" if m else ""
        val = (f" · valor total {pesos(pr.get('mi_valor_total'))}, ejecutado {pesos(pr.get('mi_valor_ejecutado'))}"
               if pr.get("mi_valor_total") else "")
        enl = a(pr["mi_url"], "MapaInversiones (DNP)", ext=True) if pr.get("mi_url") else ""
        items.append(f"BPIN {e(b)} — {corto(pr.get('nombre') or '', 120)}{val}{av} {enl}"
                     + (f"<br><small>{corto(pr.get('mi_estado') or '', 220)}</small>" if pr.get("mi_estado") else ""))
    if items:
        ev["presupuesto"] = _lista(items)
    if r.get("hacienda_asignado") or r.get("hacienda_comprometido"):
        ev["compromiso"] = (f"Hacienda (rentas reorientadas): asignado {pesos(r.get('hacienda_asignado'))}, comprometido (RP) "
                            f"{pesos(r.get('hacienda_comprometido'))}, pagado {pesos(r.get('hacienda_pagado'))}. "
                            f"{e(r.get('hacienda_detalle') or '')} " + a(TABLERO_CALI, "tablero de la Alcaldía (hoja de Hacienda)", ext=True))
    if r.get("girado_nacion"):
        fu = db.q("""SELECT DISTINCT f.url, f.nombre FROM flujos fl JOIN fuentes f ON f.id = fl.evidencia_id
                     WHERE fl.tipo = 'giro_nacion' AND f.url IS NOT NULL""") if db.hay("flujos", "evidencia_id") else []
        ev["giro"] = f"{pesos(r['girado_nacion'])} " + " ".join(a(x["url"], "fuente del giro", ext=True) for x in fu)
    # contratos que lo ejecutan (y los de marco o de otro territorio, como referencia)
    cs = db.q(f"""SELECT c.id_contrato, c.contratista, c.valor, c.url_proceso, cp.relacion,
                         (SELECT d.url FROM documentos d WHERE d.contrato_id = c.id_contrato AND d.categoria = 'contrato'
                          AND d.url IS NOT NULL ORDER BY d.fecha_carga LIMIT 1) AS url_doc
                  FROM contrato_programa cp JOIN contratos c ON c.id_contrato = cp.contrato_id
                  WHERE cp.programa_id = ? ORDER BY (cp.relacion IN {EJECUTAN}) DESC, c.valor DESC""", (pid,))
    if cs:
        it = []
        for c in cs:
            ref = "" if c["relacion"] in ("ejecuta", "constituye") else f' <span class="ins">{e(ETQ_RELACION.get(c["relacion"], c["relacion"]))}</span>'
            it.append(f"{a(u('/contrato', id=c['id_contrato']), c['id_contrato'])} · {e((c['contratista'] or '')[:45])} · {pesos(c['valor'])}{ref} · "
                      + " · ".join(x for x in (a(c["url_proceso"], "proceso en SECOP", ext=True) if c.get("url_proceso") else "",
                                               a(c["url_doc"], "documento del contrato", ext=True) if c.get("url_doc") else "") if x))
        ev["contrato"] = _lista(it)
    # ejecución: cada documento de ejecución con su enlace, y el cumplimiento leído obligación por obligación
    if db.hay("documentos", "contrato_id", "etapa"):
        docs = db.q(f"""SELECT d.id_documento, d.contrato_id, d.nombre_archivo, d.categoria, d.url FROM documentos d
                        WHERE d.etapa IN ('ejecucion', 'cierre') AND d.contrato_id IN
                              (SELECT contrato_id FROM contrato_programa WHERE programa_id = ? AND relacion IN {EJECUTAN})
                        ORDER BY d.contrato_id, d.fecha_carga""", (pid,))
        it = []
        for d in docs[:8]:
            cump = ""
            if db.hay("actividades_informe", "id_documento", "resultado"):
                x = db.uno(f"""SELECT sum(resultado IN {CONCRETA}) AS c, sum(resultado IN {JUZGABLE}) AS j, max(resultado) AS res
                               FROM actividades_informe WHERE id_documento = ?""", (d["id_documento"],))
                if x and x.get("j"):
                    cump = f" · cumplimiento {pct_cump((x['c'] or 0) / x['j'], {'id_contrato': d['contrato_id']})}"
                elif x and x.get("res") in ("sin_obligaciones", "sin_texto"):
                    cump = f' · <span class="ins a">{e(x["res"].replace("_", " "))}</span>'
            it.append(f"{a(u('/documento', id=d['id_documento']), (d['nombre_archivo'] or d['id_documento'])[:60])} "
                      f"<small>({e(d['categoria'] or '')})</small>"
                      + (" · " + a(d["url"], "SECOP", ext=True) if d.get("url") else "") + cump)
        if it:
            ev["ejecución"] = _lista(it, max(0, len(docs) - 8))
    if r.get("n_facturas") or r.get("pagado_secop"):
        ev["pagos"] = (f"{miles(r['n_facturas'])} factura(s); pagado en SECOP {pesos(r['pagado_secop'])} · "
                       + ", ".join(a(u("/contrato", id=c["id_contrato"]), c["id_contrato"]) for c in cs if c["relacion"] in ("ejecuta", "constituye")))
    if r.get("dispersado_reportado"):
        fu = db.val("SELECT url FROM fuentes WHERE id = 'cali_api_subsidios'") if db.hay("fuentes", "id", "url") else None
        ev["entrega"] = (f"{pesos(r['dispersado_reportado'])} en {miles(r['pagos_reportados'])} pagos · "
                         + a(TABLERO_CALI, "tablero de la Alcaldía", ext=True) + (" · " + a(fu, "datos (API)", ext=True) if fu else ""))
    elif r.get("beneficiarios_en_docs"):
        ev["entrega"] = f"{miles(r['beneficiarios_en_docs'])} beneficiarios según un documento de ejecución"
    if r.get("entrega_detalle"):
        ev["entrega"] = (ev.get("entrega", "") + " " if ev.get("entrega") else "") + e(r["entrega_detalle"]) + " " + a(TABLERO_CALI, "tablero", ext=True)
    return ev



def pag_subsidio(db: Base, p: P):
    pid = p.get("id")
    r = db.uno("SELECT * FROM subsidio_resumen WHERE programa_id = ?", (pid,)) if db.hay("subsidio_resumen", "programa_id", "pasos_si") else None
    if not r:
        return "Programa", f'<p class="vac">No hay un programa público «{e(pid)}». {a("/subsidios", "volver a Subsidios")}</p>'
    at = (db.uno("SELECT * FROM programa_atributos WHERE programa_id = ?", (pid,)) or {}) if db.hay("programa_atributos", "programa_id") else {}
    der = (db.uno("SELECT * FROM programa_derivado WHERE programa_id = ?", (pid,)) or {}) if db.hay("programa_derivado", "programa_id") else {}
    propios = f"SELECT contrato_id FROM contrato_programa WHERE programa_id = ? AND relacion IN {EJECUTAN}"
    S = [f'<p class="nota">{a("/subsidios", "← Subsidios")} · <code>{e(pid)}</code>'
         + (' · <span class="ins a">línea hallada por contrato o BPIN, no por un anuncio</span>' if der else "") + "</p>"]

    def s_cadena():
        porque = {}
        for parte in str(r.get("falta") or "").split(" | "):
            paso, sep, txt = parte.partition(": ")
            if sep and paso in str(r["que_se_puede_seguir"]):
                porque[paso] = txt
        ev = evidencias_programa(db, pid, r, at, der)
        filas = []
        for parte in str(r["que_se_puede_seguir"]).split(" · "):
            paso, _, est = parte.partition(": ")
            evi = ev.get(paso)
            if paso == "anuncio" and est != "sí" and evi:
                evi = evi.replace("ver el anuncio o la fuente", "fuente con la que se identificó (no es un anuncio)")
            filas.append({"eslabón": paso, "estado": est, "evidencia y documentos": evi,
                          "por qué falta": porque.get(paso)})
        fmt = {"estado": lambda v, f: f'<span class="ins {CLASE_PASO.get(v, "")}">{e(v)}</span>',
               "evidencia y documentos": lambda v, f: v if v else '<span class="nul">·</span>'}
        nota = f'<p class="nota">{e(der.get("motivo"))}</p>' if der.get("motivo") else ""
        return (f"<p><b>{miles(r['pasos_si'])} de {miles(r['pasos_aplican'])}</b> eslabones que aplican tienen evidencia pública. "
                "En cada eslabón, el enlace lleva al documento o a la fuente donde se puede comprobar.</p>"
                + tabla(filas, fmt=fmt, cls="", n_txt=600) + nota)

    def s_ficha():
        o = ['<div class="cifras">',
             f"<div><b>{pesos_m(r['monto_anunciado'])}</b>anunciado</div>",
             f"<div><b>{pesos_m(r.get('hacienda_comprometido'))} de {pesos_m(r.get('hacienda_asignado'))}</b>comprometido de lo asignado (Hacienda)</div>",
             f"<div><b>{pesos_m(r['girado_nacion'])}</b>girado por la Nación{'' if r['girado_nacion'] else ''}</div>",
             f"<div><b>{miles(r['n_contratos'])} · {pesos_m(r['valor_contratos'])}</b>contratos que lo ejecutan</div>",
             f"<div><b>{pesos_m(r['pagado_secop'])}</b>pagado (SECOP II)</div>",
             f"<div><b>{pesos_m(r['dispersado_reportado'])}</b>dispersado (tablero){' · ' + miles(r['pagos_reportados']) + ' pagos' if r['pagos_reportados'] else ''}</div>",
             f"<div><b>{pesos_m(r['brecha_sin_soporte'])}</b>sin soporte público</div>", "</div>"]
        campos = [("nombre", "nombre"), ("foco", "foco"), ("foco_regla", "por qué ese foco"), ("entidad", "entidad"),
                  ("operador", "operador"), ("tipo_apoyo", "tipo de apoyo"),
                  ("poblacion", "población"), ("unidad_beneficiaria", "unidad beneficiaria"),
                  ("monto_por_beneficiario", "monto por beneficiario"), ("monto_por_beneficiario_nota", "nota del monto"),
                  ("norma", "norma"), ("norma_verificacion", "verificación de la norma"), ("bpin", "BPIN"),
                  ("condicion_otros_apoyos", "condición frente a otros apoyos (dato, no decisión)"),
                  ("municipio", "territorio"), ("url_fuente", "fuente"), ("fuente_url", "fuente"), ("notas", "notas")]
        filas = [{"campo": etq, "valor": next((x.get(k) for x in (at, der, r) if x.get(k) not in (None, "")), None)} for k, etq in campos]
        vistos, limpias = set(), []
        for f in filas:
            if f["valor"] not in (None, "") and (f["campo"], str(f["valor"])) not in vistos:
                vistos.add((f["campo"], str(f["valor"])))
                limpias.append(f)
        fmt = {"valor": lambda v, f: (pesos(v) if f["campo"] == "monto por beneficiario" and es_num(v) else celda("valor", v, 900))}
        return "".join(o) + tabla(limpias, fmt=fmt, cls="")

    def s_contratos():
        base = sql_contratos_alcance(db, "1 = 1").replace(" ORDER BY c.valor DESC", "")
        filas = db.q(f"""SELECT cp.relacion, cp.evidencia AS por_que_se_relaciona, x.* FROM contrato_programa cp
                         JOIN ({base}) x ON x.id_contrato = cp.contrato_id
                         WHERE cp.programa_id = ? ORDER BY (cp.relacion IN {EJECUTAN}) DESC, x.valor DESC""", (pid,))
        fmt = {**FMT_CONTRATOS_ALC, "relacion": lambda v, f: f'<span class="ins {"v" if v in ("ejecuta", "constituye") else ""}">{e(ETQ_RELACION.get(v, v))}</span>'}
        return (tabla(filas, fmt=fmt, etq={**ETQ_CONTRATOS_ALC, "relacion": "relación", "por_que_se_relaciona": "por qué se relaciona"},
                      n_txt=200, vacio="Ningún contrato de SECOP II ni de SECOP I está relacionado con este programa.")
                + '<p class="nota">«Marco nacional» y «mismo programa en otro territorio» son referencias: muestran que el contrato '
                  "existe en otro nivel o en otra ciudad, pero no ejecutan este programa en Cali y no suman en sus cifras.</p>")

    def s_docs():
        if not db.hay("documentos", "contrato_id", "etapa", "categoria"):
            return f'<p class="vac">{VACIO}</p>'
        filas = db.q(f"""SELECT d.contrato_id, COALESCE(d.etapa, 'sin clasificar') AS etapa, COALESCE(d.categoria, 'sin clasificar') AS categoria,
                                count(*) AS documentos, sum(d.ruta_local IS NOT NULL) AS descargados, min(d.fecha_carga) AS primero, max(d.fecha_carga) AS ultimo
                         FROM documentos d WHERE d.contrato_id IN ({propios}) GROUP BY 1, 2, 3
                         ORDER BY 1, CASE d.etapa WHEN 'ejecucion' THEN 0 WHEN 'cierre' THEN 1 ELSE 2 END, 4 DESC""", (pid,))
        return tabla(filas, fmt={"contrato_id": lambda v, f: a(u("/contrato", id=v), v)},
                     vacio="Sus contratos no tienen documentos publicados (o no tiene contratos).")

    def s_cump():
        if not db.hay("actividades_informe", "contrato_id", "resultado"):
            return f'<p class="vac">{VACIO}</p>'
        filas = db.q(f"""SELECT ai.contrato_id, ai.id_documento, d.cuota, d.periodo, d.categoria,
                                count(*) AS obligaciones,
                                sum(ai.resultado = 'realizada_con_evidencia') AS con_evidencia,
                                sum(ai.resultado = 'realizada_sin_evidencia') AS sin_evidencia,
                                sum(ai.resultado = 'generica') AS generica,
                                sum(ai.resultado = 'no_reporta') AS no_reporta,
                                sum(ai.resultado = 'no_requerida') AS no_requerida,
                                sum(ai.resultado NOT IN {JUZGABLE} AND ai.resultado <> 'no_requerida') AS otros,
                                1.0 * sum(ai.resultado IN {CONCRETA}) / nullif(sum(ai.resultado IN {JUZGABLE}), 0) AS pct_actividad_concreta
                         FROM actividades_informe ai LEFT JOIN documentos d ON d.id_documento = ai.id_documento
                         WHERE ai.n > 0 AND ai.contrato_id IN ({propios})
                         GROUP BY ai.contrato_id, ai.id_documento
                         ORDER BY ai.contrato_id, COALESCE(d.cuota, 999), d.periodo, ai.id_documento""", (pid,))
        fmt = {"contrato_id": lambda v, f: a(u("/contrato", id=v) + "#actividades", v),
               "id_documento": lambda v, f: a(u("/documento", id=v), v),
               "pct_actividad_concreta": pct_cump}
        return ('<p class="nota">Cada informe de ejecución de los contratos del programa, obligación por obligación (Jev, p09): '
                "si reporta una actividad concreta con evidencia, sin evidencia, sólo una frase genérica o nada. "
                "El % es actividad concreta sobre obligaciones juzgables (sin contar las «no requeridas»). "
                "El enlace del contrato abre la matriz obligación × informe.</p>"
                + tabla(filas, fmt=fmt, etq={"pct_actividad_concreta": "% cumplimiento", "otros": "dudosas / vacías"},
                        vacio="Ningún informe de sus contratos tiene actividades juzgadas (no hay informes de ejecución "
                              "descargados, o p09 no ha corrido)."))

    def s_medidas():
        filas = db.q(f"""SELECT regla, objeto_tipo, objeto_id, resultado, esperado, observado, detalle FROM verificaciones
                        WHERE (objeto_tipo = 'programa' AND objeto_id = ?)
                           OR (objeto_tipo = 'ayuda' AND objeto_id IN (SELECT id FROM ayudas WHERE programa_id = ?))
                           OR (objeto_tipo = 'giro' AND EXISTS (SELECT 1 FROM alertas al WHERE al.programa_id = ? AND al.tipo = verificaciones.regla))
                           OR (objeto_tipo = 'contrato' AND objeto_id IN ({propios}))
                        ORDER BY (COALESCE(detalle, '') LIKE '[simulación%'), (resultado = 'no_cumple') DESC,
                                 CAST(substr(regla, 2) AS INTEGER)""", (pid, pid, pid, pid))
        fmt = {"objeto_id": lambda v, f: enlace_objeto(f["objeto_tipo"], v) if f["objeto_tipo"] == "contrato" else e(v),
               "regla": lambda v, f: a(u("/verificaciones", regla=v), v)}
        return tabla(filas, fmt=fmt, n_txt=400,
                     fila_cls=lambda f: "sim" if str(f.get("detalle") or "").startswith("[simulación") else "",
                     vacio="No hay medidas calculadas para este programa (no tiene contratos, giros ni dispersión que revisar).")

    def s_alertas():
        filas = db.q(f"""SELECT tipo, severidad, estado, contrato_id, detalle, creada FROM alertas
                        WHERE programa_id = ? OR contrato_id IN ({propios})
                        ORDER BY (severidad = 'alta') DESC, tipo""", (pid, pid))
        return tabla(filas, n_txt=400, vacio="Sin alertas.")

    def s_flujos():
        filas = db.q(f"""SELECT origen_nombre AS de, destino_nombre AS hacia, etapa, tipo, monto, n_beneficiarios,
                               evidencia_tipo, evidencia_id, confianza FROM flujos
                        WHERE (evidencia_tipo = 'ayuda' AND evidencia_id IN (SELECT id FROM ayudas WHERE programa_id = ?))
                           OR (evidencia_tipo = 'contrato' AND evidencia_id IN ({propios}))
                           OR (tipo IN ('giro_nacion', 'brecha_saldo') AND ? IS NOT NULL)
                        ORDER BY monto DESC""", (pid, pid, r["girado_nacion"]))
        fmt = {"evidencia_id": lambda v, f: enlace_objeto(f.get("evidencia_tipo"), v) if f.get("evidencia_tipo") == "contrato" else e(v),
               "confianza": lambda v, f: ('<span class="ins r">sin soporte</span>' if v == 0 else f"{v:.1f}") if v is not None else ""}
        return tabla(filas, fmt=fmt, vacio="No hay tramos de plata identificados para este programa.")

    def s_bpin():
        bpins = [b.strip() for b in str(r.get("bpin") or at.get("bpin") or "").split(";") if b.strip()]
        if not bpins:
            return '<p class="vac">Sin BPIN identificado.</p>'
        cols = [c for c in ("bpin", "nombre", "entidad", "mi_valor_total", "mi_valor_ejecutado", "mi_estado",
                            "mi_fuente_recursos", "bpin_fuente", "mi_url") if c in db.cols("proyectos")]
        filas = db.q(f"SELECT {', '.join(cols)} FROM proyectos WHERE bpin IN ({', '.join('?' * len(bpins))}) GROUP BY bpin", bpins)
        return (tabla(filas, n_txt=220, etq={"mi_valor_total": "valor total (MapaInversiones)", "mi_valor_ejecutado": "ejecutado",
                                             "mi_estado": "estado", "mi_fuente_recursos": "fuente de recursos",
                                             "bpin_fuente": "cómo se supo el BPIN", "mi_url": "ficha"})
                + '<p class="nota">Las cifras son de todo el proyecto de inversión, que suele financiar más cosas que este apoyo.</p>')

    def s_sim():
        if not db.hay("ayudas", "fuente", "programa_id"):
            return f'<p class="vac">{VACIO}</p>'
        x = db.uno("SELECT count(*) n, sum(monto) m, min(monto) mn, max(monto) mx FROM ayudas WHERE programa_id = ? AND fuente = 'sintetico'", (pid,))
        if not x or not x["n"]:
            return '<p class="vac">No se generaron beneficiarios sintéticos para este programa.</p>'
        return (f'<div class="cifras"><div><b>{miles(x["n"])}</b>ayudas sintéticas</div><div><b>{pesos_m(x["m"])}</b>suman</div>'
                f'<div><b>{pesos(x["mn"])} – {pesos(x["mx"])}</b>rango por ayuda</div></div>'
                '<p class="nota">Datos <b>sintéticos</b> (no son personas reales, Ley 1581 de 2012): se generan para que el total '
                f'cuadre con la cifra pública y poder probar las medidas del lado del beneficiario. Detalle agregado en {a("/beneficiarios", "Beneficiarios")}.</p>')

    S.append(seccion("Hasta dónde se puede seguir y qué falta", s_cadena))
    S.append(seccion("Ficha del programa", s_ficha))
    S.append(seccion("Contratos relacionados (SECOP II y SECOP I)", s_contratos))
    def s_tiempo():
        if "v_linea_tiempo" not in db.esq:
            return f'<p class="vac">{VACIO}</p>'
        filas = db.q("""SELECT fecha, evento, contrato_id, documento_id, monto, detalle, fecha_dudosa FROM v_linea_tiempo
                        WHERE programa_id = ? ORDER BY fecha, evento""", (pid,))
        fmt = {"contrato_id": lambda v, f: a(u("/contrato", id=v), v) if v else "",
               "documento_id": lambda v, f: a(u("/documento", id=v), v) if v else "",
               "monto": lambda v, f: pesos(v) if v else '<span class="nul">·</span>',
               "evento": lambda v, f: f'<span class="ins">{e(str(v).replace("_", " "))}</span>',
               "fecha_dudosa": lambda v, f: '<span class="ins a" title="antes del sismo o en el futuro: dato de origen dudoso">dudosa</span>' if v else ""}
        return ('<p class="nota">Todo lo que tiene fecha en la cadena de este programa: firma, inicio y fin de sus contratos, cada '
                'informe con su % de cumplimiento, facturas, ayudas por mes y actos. «dudosa» = antes del sismo o en el futuro.</p>'
                + tabla(filas, fmt=fmt, etq={"fecha_dudosa": ""}, vacio="Este programa no tiene eventos con fecha."))

    S.append(seccion("Línea de tiempo", s_tiempo, "tiempo"))
    S.append(seccion("Cumplimiento de sus contratos, informe por informe", s_cump))
    S.append(seccion("Documentos publicados de sus contratos", s_docs))
    S.append(seccion("Tramos de plata", s_flujos))
    S.append(seccion("Medidas", s_medidas))
    S.append(seccion("Alertas", s_alertas))
    S.append(seccion("Proyecto de inversión (BPIN)", s_bpin))
    S.append(seccion("Simulación con beneficiarios sintéticos", s_sim))
    return (r.get("nombre") or pid), "".join(S)


# ───────────────────────────────────────────────────────────── servidor

DIAGRAMA_JERARQUIA = """flowchart TB
  P["<b>PROGRAMA DE APOYO</b><br/>foco: reactivación de negocios (núcleo) u hogares<br/>$ monto anunciado<br/><i>programas · programa_seguimiento · programa_atributos</i>"]
  P --> E1["<b>1. Anuncio</b><br/>dónde se anunció · $ monto anunciado<br/><i>programa_atributos.url_fuente, monto_programa</i>"]
  E1 --> E2["<b>2. Norma</b> que crea el programa<br/><i>programas.norma</i>"]
  E2 --> E2b["<b>3. Asignación</b> · acto que asigna la plata a beneficiarios o a un corte<br/>(resolución, circular, acta) · Jev<br/><i>actos_asignacion</i>"]
  E2b --> E3["<b>4. Presupuesto</b> · proyecto de inversión (BPIN)<br/>$ valor total · $ ejecutado · avance físico y financiero (DNP)<br/><i>proyectos · contrato_proyecto</i>"]
  E3 --> E4["<b>5. Compromiso</b> · Hacienda<br/>$ asignado · $ comprometido (RP) · $ pagado<br/><i>presupuesto_hacienda</i>"]
  E4 --> E5["<b>6. Giro</b> de la Nación<br/>$ girado a la entidad<br/><i>flujos (etapa girado)</i>"]
  E5 --> E6["<b>7. Contratos</b> que lo ejecutan<br/>$ valor del contrato · ¿entrega apoyos?<br/><i>contrato_programa · contratos · contrato_alcance</i>"]
  E6 --> OB["<b>7a. Obligaciones</b> / actividades del contrato<br/><i>obligaciones_contrato</i>"]
  E6 --> E7["<b>8. Ejecución</b> · informes, actas, cuentas<br/><i>documentos (SECOP)</i>"]
  OB --> CU["<b>8a. Cumplimiento por actividad</b><br/>con evidencia · sin evidencia · genérica · no reporta<br/><i>actividades_informe</i>"]
  E7 --> CU
  E6 --> E8["<b>9. Pagos</b> · facturas del contrato<br/>$ facturado · $ a pagar · $ pagado en SECOP<br/><i>pagos · contratos.valor_pagado</i>"]
  E8 --> E9["<b>10. Entrega</b> · ayudas a los usuarios<br/>$ dispersado · n.º de pagos · canal (MOVii, SuperGIROS…)<br/><i>ayudas</i>"]
  E9 --> US["<b>Usuarios</b><br/>persona / hogar · negocio (unidad productiva)<br/>municipio · comuna · $ recibido<br/><i>beneficiarios · unidades_productivas</i>"]
  US --> E10["<b>11. Confirmación</b> del usuario<br/>recibió todo · menos ($ reportado) · nada<br/><i>confirmaciones</i>"]
  FL["<b>Flujos de la plata</b> (todas las etapas)<br/>planeado → asignado → contratado → girado → pagado → recibido<br/>$ por tramo · evidencia · confianza · brechas sin soporte<br/><i>flujos</i>"]
  MD["<b>Medidas y alertas</b> (M1–M18)<br/>sobre programas, contratos, giros y ayudas<br/>cumple · no cumple · sin info → alerta abierta<br/><i>verificaciones · alertas</i>"]
  E4 -.-> FL
  E5 -.-> FL
  E8 -.-> FL
  E9 -.-> FL
  E6 -.-> MD
  E9 -.-> MD
  P -.-> MD
  P -.-> PA["<b>Pares de programas</b><br/>¿una misma persona o negocio puede estar en los dos?<br/><i>programa_pares</i>"]
  US -.-> DU["<b>Posibles duplicados</b><br/>mismo teléfono o nombre<br/><i>posibles_duplicados</i>"]
  classDef prog fill:#1f2937,color:#ffffff,stroke:#1f2937;
  classDef real fill:#e8f1fb,stroke:#1d4ed8;
  classDef cump fill:#ecfdf3,stroke:#15803d;
  classDef sint fill:#fff4e5,stroke:#b45309;
  classDef ctrl fill:#fdecec,stroke:#b91c1c;
  classDef ref fill:#f3f4f6,stroke:#6b7280,stroke-dasharray:4 3;
  class P prog;
  class E1,E2,E2b,E3,E4,E5,E6,E7,E8 real;
  class OB,CU cump;
  class E9,US,E10 sint;
  class FL,MD ctrl;
  class PA,DU ref;
"""

DIAGRAMA_CADENA = """flowchart LR
  A["Anuncio<br/>programa_atributos.url_fuente"] --> N["Norma que lo crea<br/>programas.norma"]
  N --> AS["Acto de asignación<br/>actos_asignacion"]
  AS --> P["Presupuesto<br/>proyectos (BPIN, MapaInversiones)"]
  P --> K["Compromiso<br/>presupuesto_hacienda (RP)"]
  K --> G["Giro de la Nación<br/>flujos (giro_nacion)"]
  G --> C["Contrato<br/>contratos + contrato_programa"]
  C --> E["Ejecución<br/>documentos + actividades_informe"]
  E --> F["Pagos<br/>pagos (facturas SECOP)"]
  F --> T["Entrega<br/>ayudas (tablero / sintéticas)"]
  T --> Q["Confirmación<br/>confirmaciones (WhatsApp)"]
  classDef real fill:#e8f1fb,stroke:#1d4ed8;
  classDef sint fill:#fff4e5,stroke:#b45309;
  class A,N,AS,P,K,G,C,E,F real;
  class T,Q sint;
"""

DIAGRAMA_MODELO = """erDiagram
  ENTIDADES ||--o{ PROGRAMAS : "financia u opera"
  ENTIDADES ||--o{ CONTRATOS : "contrata"
  PROGRAMAS ||--|| PROGRAMA_SEGUIMIENTO : "cadena, plata y qué falta"
  PROGRAMAS ||--|| PROGRAMA_ATRIBUTOS : "unidad y condición frente a otros apoyos"
  PROGRAMAS ||--o{ PROGRAMA_PARES : "¿pueden coincidir?"
  PROGRAMAS ||--o{ CONTRATO_PROGRAMA : "lo ejecutan"
  CONTRATOS ||--o{ CONTRATO_PROGRAMA : "ejecuta"
  CONTRATOS ||--|| CONTRATO_ALCANCE : "¿entrega apoyos?"
  CONTRATOS ||--o{ DOCUMENTOS : "publica en SECOP"
  CONTRATOS ||--o{ PAGOS : "facturas"
  CONTRATOS ||--o{ OBLIGACIONES_CONTRATO : "obligaciones"
  DOCUMENTOS ||--o{ ACTIVIDADES_INFORME : "cumplimiento por obligación"
  CONTRATOS }o--o{ PROYECTOS : "se paga con (BPIN)"
  PROYECTOS ||--o{ PRESUPUESTO_HACIENDA : "asignado, RP, pagado"
  PROGRAMAS ||--o{ AYUDAS : "entrega"
  USUARIOS ||--o{ AYUDAS : "recibe"
  AYUDAS ||--o{ CONFIRMACIONES : "confirma por WhatsApp"
  USUARIOS ||--o{ POSIBLES_DUPLICADOS : "mismo teléfono o nombre"
  CONTRATOS ||--o{ VERIFICACIONES : "medidas M1-M18"
  PROGRAMAS ||--o{ VERIFICACIONES : "medidas"
  CONTRATOS ||--o{ ALERTAS : "alertas"
  AYUDAS ||--o{ ALERTAS : "alertas"
  ENTIDADES ||--o{ FLUJOS : "origen y destino de la plata"
  PROGRAMA_SEGUIMIENTO {
    text foco "reactivación de negocios u hogares"
    real monto_anunciado
    real girado_nacion
    real hacienda_asignado
    real hacienda_comprometido "RP"
    real hacienda_pagado
    real valor_contratos
    real pagado_secop
    real dispersado_reportado "tablero"
    real brecha_sin_soporte
    text que_se_puede_seguir "11 eslabones"
    text falta "por qué no hay evidencia"
  }
  CONTRATOS {
    text id_contrato "SECOP II o S1. SECOP I"
    text contratista
    real valor
    real valor_facturado
    real valor_pagado
    text fecha_firma
  }
  PAGOS {
    text id_pago
    real valor_total
    real valor_a_pagar
    int pago_confirmado
  }
  PROYECTOS {
    text bpin
    real mi_valor_total
    real mi_valor_ejecutado
    text mi_estado "avance físico y financiero"
  }
  PRESUPUESTO_HACIENDA {
    text bp
    real asignado
    real rp
    real pagos
  }
  AYUDAS {
    text programa_id
    real monto
    text estado "reportada, confirmada, en disputa"
    text canal "MOVII, SUPERGIROS…"
    int es_agregada "1 = total del tablero (real)"
    int sintetico
  }
  USUARIOS {
    text tipo_usuario "persona | negocio"
    text municipio
    text comuna
    int sintetico "1 = simulación"
  }
  CONFIRMACIONES {
    text respuesta "todo, menos, nada"
    real monto_reportado
  }
  FLUJOS {
    text etapa "planeado, asignado, contratado, girado, pagado, recibido"
    real monto
    text evidencia_tipo
    real confianza "0 = brecha sin soporte"
  }
  VERIFICACIONES {
    text regla "M1-M18"
    text resultado "cumple, no_cumple, sin_info"
    text esperado
    text observado
  }
  ALERTAS {
    text tipo "regla que la dispara"
    text severidad
    text estado "abierta, resuelta…"
  }
"""

DIAGRAMA_ARQUITECTURA = """flowchart LR
  subgraph Fuentes["Fuentes públicas"]
    S2["SECOP II<br/>contratos, archivos, facturas"]
    S1["SECOP I<br/>contratos y archivos"]
    TC["Tablero de Cali<br/>subsidios, Hacienda, PAE"]
    DNP["DNP MapaInversiones<br/>BPIN"]
  end
  subgraph Local["Pipeline histórico (local, Python)"]
    P["p01 … p15<br/>descarga, clasifica con Jev,<br/>mide cumplimiento, arma la cadena"]
    DB[("piloto.db")]
    X["exportar_d1.py<br/>reales + sintéticos"]
  end
  subgraph Nube["Verídia (Cloudflare)"]
    D1[("D1")]
    W["Workers diarios 5:00 a. m.<br/>contratos nuevos → programa (Jev)<br/>documentos y facturas nuevos"]
    API["API /v1/seguimiento<br/>/public · /docs"]
  end
  S2 & S1 & TC & DNP --> P --> DB --> X --> D1
  S2 --> W --> D1 --> API
"""


# Dibuja los diagramas y les pone botones para bajarlos como imagen (SVG y PNG, en el navegador)
SCRIPT_MERMAID = """<style>.descargas{margin:4px 0 14px}.descargas button{margin-right:8px}</style>
<script type="module">
import mermaid from "https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs";
mermaid.initialize({startOnLoad:false, securityLevel:"strict", theme:"default"});
await mermaid.run({querySelector:"pre.mermaid"});
const titulos = [...document.querySelectorAll("main h2")].map(h => h.textContent);
document.querySelectorAll("pre.mermaid").forEach((pre, i) => {
  const svg = pre.querySelector("svg"); if (!svg) return;
  const nombre = (document.querySelectorAll("pre.mermaid").length === 1 ? ["vistas-recomendadas"] : ["jerarquia-y-orden","cadena-de-un-apoyo","modelo-de-datos","arquitectura"])[i] || ("diagrama-" + (i+1));
  const caja = document.createElement("div"); caja.className = "descargas";
  const bSvg = document.createElement("button"); bSvg.textContent = "Descargar SVG";
  const bPng = document.createElement("button"); bPng.textContent = "Descargar PNG";
  caja.append(bSvg, bPng); pre.after(caja);
  const texto = () => { const c = svg.cloneNode(true); c.setAttribute("xmlns","http://www.w3.org/2000/svg");
    c.setAttribute("style","background:#ffffff"); return new XMLSerializer().serializeToString(c); };
  const bajar = (url, ext) => { const a = document.createElement("a"); a.href = url; a.download = nombre + "." + ext; a.click(); };
  bSvg.onclick = () => bajar(URL.createObjectURL(new Blob([texto()], {type:"image/svg+xml"})), "svg");
  bPng.onclick = () => {
    const r = svg.getBoundingClientRect(), k = 2;
    const img = new Image();
    img.onload = () => { const cv = document.createElement("canvas"); cv.width = r.width*k; cv.height = r.height*k;
      const cx = cv.getContext("2d"); cx.fillStyle = "#ffffff"; cx.fillRect(0,0,cv.width,cv.height);
      cx.drawImage(img, 0, 0, cv.width, cv.height); bajar(cv.toDataURL("image/png"), "png"); };
    img.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(texto());
  };
});
</script>
<p class="nota">Los diagramas se dibujan con Mermaid (se carga de internet). Cada uno tiene botones para bajarlo como SVG
o PNG. Sin conexión se ve el texto del diagrama.</p>"""


def pag_modelo(db: Base, p: P):
    def val(sql):
        try:
            return db.val(sql)
        except sqlite3.Error:
            return None
    piezas = [
        ("programas", "programas (incluye líneas halladas por contrato y sector privado)", "SELECT sum(monto_anunciado) FROM programas", "anunciado"),
        ("presupuesto_hacienda", "ejecución de rentas reorientadas por proyecto (Hacienda)", "SELECT sum(asignado) FROM presupuesto_hacienda", "asignado"),
        ("proyectos", "proyectos de inversión (BPIN, DNP)", "SELECT sum(mi_valor_total) FROM (SELECT DISTINCT bpin, mi_valor_total FROM proyectos)", "valor total de los proyectos"),
        ("contratos", "contratos SECOP II y SECOP I (reales)", "SELECT sum(valor) FROM contratos", "contratado"),
        ("pagos", "facturas de SECOP II", "SELECT sum(valor_total) FROM pagos", "facturado"),
        ("documentos", "documentos de SECOP (reales)", None, None),
        ("actividades_informe", "juicios de cumplimiento por obligación", None, None),
        ("flujos", "tramos de la plata (todas las etapas, con evidencia)", "SELECT sum(monto) FROM flujos WHERE etapa = 'girado'", "girado (etapa girado)"),
        ("verificaciones", "medidas M1–M18 sobre programas, contratos, giros y ayudas", None, None),
        ("alertas", "alertas abiertas por las medidas", None, None),
        ("ayudas", "ayudas: 2 totales reales del tablero + individuales sintéticas", "SELECT sum(monto) FROM ayudas WHERE es_agregada = 1", "dispersado según el tablero (real)"),
        ("beneficiarios", "personas (sintéticas)", None, None),
        ("unidades_productivas", "negocios (sintéticos)", None, None),
        ("confirmaciones", "confirmaciones por WhatsApp (sintéticas)", None, None),
    ]
    conteos = []
    for t, que, sql_plata, etq in piezas:
        if t in db.esq:
            conteos.append({"tabla": t, "filas": val(f"SELECT count(*) FROM {qi(t)}"), "qué es": que,
                            "plata": val(sql_plata) if sql_plata else None, "qué plata": etq})
    etapas = db.q("SELECT etapa, count(*) AS tramos, sum(monto) AS monto, sum(confianza = 0) AS brechas FROM flujos GROUP BY 1 "
                  "ORDER BY CASE etapa WHEN 'planeado' THEN 0 WHEN 'asignado' THEN 1 WHEN 'contratado' THEN 2 WHEN 'girado' THEN 3 "
                  "WHEN 'pagado' THEN 4 WHEN 'recibido' THEN 5 ELSE 6 END") if "flujos" in db.esq else []
    alertas = db.q("SELECT tipo AS medida, severidad, estado, count(*) AS alertas FROM alertas GROUP BY 1, 2, 3 ORDER BY 4 DESC") if "alertas" in db.esq else []
    medidas = db.q("SELECT regla AS medida, objeto_tipo AS sobre, sum(resultado = 'cumple') AS cumple, sum(resultado = 'no_cumple') AS no_cumple, "
                   "sum(resultado = 'sin_info') AS sin_info FROM verificaciones GROUP BY 1, 2 ORDER BY CAST(substr(regla, 2) AS INTEGER), 2") if "verificaciones" in db.esq else []
    plata = lambda v, f: pesos(v) if v else '<span class="nul">·</span>'  # noqa: E731
    return "Modelo", (
        '<p class="nota">Cómo se conectan las tablas. Azul: datos reales (SECOP, tablero de Cali, DNP, Hacienda). '
        'Naranja: el lado del beneficiario, que en el piloto es sintético. Para contar beneficiarios con su ayuda y sus '
        f'contratos: {a("/beneficiarios#por_programa", "Beneficiarios → por programa")}.</p>'
        '<h2>Jerarquía y orden de seguimiento de un programa</h2>'
        '<p class="nota">De arriba abajo: el programa y sus 11 eslabones en orden. Gris oscuro: el programa. Azul: datos reales '
        '(anuncio, norma, BPIN, Hacienda, giros, contratos, documentos, facturas). Verde: cumplimiento por actividad (Jev). '
        'Naranja: el lado del usuario (en el piloto, sintético salvo los totales del tablero). Punteado: cruces de control.</p>'
        f'<pre class="mermaid">{e(DIAGRAMA_JERARQUIA)}</pre>'
        '<h2>La cadena de un apoyo (un eslabón = una tabla)</h2>'
        f'<pre class="mermaid">{e(DIAGRAMA_CADENA)}</pre>'
        '<h2>Modelo de datos</h2>'
        f'<pre class="mermaid">{e(DIAGRAMA_MODELO)}</pre>'
        '<h2>Arquitectura: histórico en local y workers diarios</h2>'
        f'<pre class="mermaid">{e(DIAGRAMA_ARQUITECTURA)}</pre>'
        + '<h2>Qué hay en cada tabla y cuánta plata</h2>'
        + tabla(conteos, fmt={"tabla": lambda v, f: a(u("/tabla", t=v), v), "plata": plata})
        + '<h2>La plata por etapa (flujos)</h2>'
        + '<p class="nota">Cada tramo tiene su evidencia; los de confianza 0 son brechas: la plata tuvo que pasar pero no hay '
          f'soporte público. Detalle en {a("/flujos", "Flujos")}.</p>'
        + tabla(etapas, fmt={"monto": plata})
        + '<h2>Medidas (M1–M18)</h2>'
        + tabla(medidas, fmt={"medida": lambda v, f: a(u("/verificaciones", regla=v), v)})
        + '<h2>Alertas</h2>'
        + tabla(alertas, fmt={"medida": lambda v, f: a(u("/alertas", tipo=v), v)}, vacio="No hay alertas.")
        + SCRIPT_MERMAID
        )


DIAGRAMA_VISTAS = """flowchart LR
  D["<b>Dashboard</b><br/>público, agregado, sin datos de personas"]
  D --> V1["<b>1. Hasta dónde se sigue cada programa</b><br/>semáforo de 10 eslabones · qué falta<br/><i>/v1/seguimiento/programas</i>"]
  D --> V2["<b>2. Subsidios frente a contratación</b><br/>plata que llegó a usuarios vs plata en contratos<br/><i>vista_subsidios_vs_contratacion</i>"]
  D --> V3["<b>3. Subsidios por persona (anonimizado)</b><br/>cuántos programas y cuánta plata por persona, en rangos (k ≥ 5)<br/><i>vista_subsidios_por_persona</i>"]
  D --> V4["<b>4. Subsidios por comuna o barrio</b><br/>personas, negocios, plata por persona · mapa<br/><i>vista_subsidios_por_comuna</i>"]
  D --> V5["<b>5. Combinaciones de programas</b><br/>quiénes reciben dos apoyos a la vez<br/><i>vista_combinaciones_programas · programa_pares</i>"]
  D --> V6["<b>6. Cumplimiento de los contratos</b><br/>% de actividades con evidencia, informe por informe<br/><i>/v1/seguimiento/contratos/{id}/cumplimiento</i>"]
  D --> V7["<b>7. Ruta de la plata</b><br/>planeado → asignado → contratado → girado → pagado → recibido<br/><i>flujos (sankey)</i>"]
  D --> V8["<b>8. Alertas y medidas</b><br/>M1–M18 por programa y contrato<br/><i>verificaciones · alertas</i>"]
  D --> V9["<b>9. Mi apoyo (para el usuario)</b><br/>consulta por WhatsApp: qué recibió, de qué programa, confirmar<br/><i>ayudas · confirmaciones (interno)</i>"]
  classDef d fill:#1f2937,color:#ffffff,stroke:#1f2937;
  classDef real fill:#e8f1fb,stroke:#1d4ed8;
  classDef sint fill:#fff4e5,stroke:#b45309;
  classDef ctrl fill:#fdecec,stroke:#b91c1c;
  class D d;
  class V1,V2,V6,V7 real;
  class V3,V4,V5,V9 sint;
  class V8 ctrl;
"""


def pag_vistas(db: Base, p: P):
    def vista(nombre, fmt=None, etq=None, orden=""):
        if nombre not in db.esq:
            return f'<p class="vac">{VACIO}</p>'
        return tabla(db.q(f"SELECT * FROM {qi(nombre)} {orden}"), fmt=fmt or {}, etq=etq or {}, n_txt=140)
    plata = lambda v, f: pesos(v) if v else '<span class="nul">·</span>'  # noqa: E731
    prog = lambda v, f: a(u("/subsidio", id=v), v) if v else ""  # noqa: E731
    S = [f'<p class="aviso">{e(AVISO_SINTETICO)}</p>',
         '<p class="nota">Vistas recomendadas para el dashboard: cada una ya está calculada abajo con los datos del piloto. '
         'Azul: datos reales. Naranja: el lado del usuario, sintético en el piloto (siempre agregado, con al menos 5 personas '
         'por celda). Rojo: control.</p>',
         f'<pre class="mermaid">{e(DIAGRAMA_VISTAS)}</pre>']
    S.append(seccion("2. Subsidios frente a contratación (por programa en Cali)", lambda: (
        '<p class="nota">«A usuarios» es lo que llegó a las personas o negocios: real cuando lo publica la Alcaldía, sintético en la demo. '
        '«En contratos» es lo contratado con empresas u organizaciones para ejecutar el programa.</p>'
        + vista("vista_subsidios_vs_contratacion", fmt={"programa_id": prog, "a_usuarios_real": plata, "a_usuarios_sintetico": plata,
                                                         "en_contratos": plata, "pagado_en_secop": plata},
                orden="ORDER BY coalesce(a_usuarios_real, a_usuarios_sintetico, 0) + coalesce(en_contratos, 0) DESC")), "vs"))
    S.append(seccion("3. Subsidios por persona, anonimizado", lambda: vista(
        "vista_subsidios_por_persona", fmt={"monto": plata, "promedio_por_persona": plata}), "persona"))
    S.append(seccion("4. Subsidios por comuna (barrio)", lambda: vista(
        "vista_subsidios_por_comuna", fmt={"monto": plata, "plata_por_persona": plata},
        orden="ORDER BY CAST(comuna AS INTEGER)"), "comuna"))
    S.append(seccion("5. Combinaciones de programas (personas en los dos)", lambda: vista(
        "vista_combinaciones_programas", fmt={"programa_a": prog, "programa_b": prog}, orden="ORDER BY personas_en_los_dos DESC"), "combinaciones"))
    S.append(seccion("Plata recibida por usuario, con sus programas (sintéticos, los 100 que más recibieron)", lambda: (
        f'<p class="nota">Uno por fila: persona o negocio, comuna, cuántas ayudas, cuánta plata y de qué programas. Son datos '
        f'inventados para la demo; con datos reales esto sólo se mostraría agregado. Todos: {a(u("/tabla", t="usuarios_sinteticos"), "usuarios_sinteticos")}.</p>'
        + vista("usuarios_sinteticos", fmt={"monto": plata}, orden="ORDER BY monto DESC NULLS LAST LIMIT 100")), "usuarios"))
    S.append(SCRIPT_MERMAID)
    return "Vistas", "".join(S)


RUTAS = {"/subsidios": pag_subsidios, "/subsidio": pag_subsidio, "/": pag_inicio, "/medidas": pag_medidas, "/verificaciones": pag_verificaciones, "/alertas": pag_alertas,
         "/contratos": pag_contratos, "/contrato": pag_contrato, "/documento": pag_documento, "/archivo": resp_archivo,
         "/flujos": pag_flujos, "/territorio": pag_territorio, "/beneficiarios": pag_beneficiarios,
         "/tablas": pag_tablas, "/tabla": pag_tabla, "/consulta": pag_consulta, "/salida": pag_salida,
         "/modelo": pag_modelo, "/vistas": pag_vistas}


class Manejador(BaseHTTPRequestHandler):
    server_version = "VisorPiloto/1"
    protocol_version = "HTTP/1.0"

    def log_message(self, formato, *args):
        sys.stderr.write("%s %s\n" % (self.log_date_time_string(), formato % args))

    def _enviar(self, estado: int, tipo: str, cuerpo: bytes, cabeceras: dict = None):
        self.send_response(estado)
        self.send_header("Content-Type", tipo)
        self.send_header("Content-Length", str(len(cuerpo)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        for k, v in (cabeceras or {}).items():
            self.send_header(k, v)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(cuerpo)

    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        t0 = time.perf_counter()
        partes = urlsplit(self.path)
        ruta = partes.path.rstrip("/") or "/"
        if ruta == "/favicon.ico":
            return self._enviar(204, "image/x-icon", b"")
        fn = RUTAS.get(ruta)
        if not fn:
            cuerpo = pagina(ruta, "No existe esa página", f'<p class="vac">Ruta desconocida: {e(ruta)}</p>', 0)
            return self._enviar(404, "text/html; charset=utf-8", cuerpo.encode("utf-8"))
        db = None
        try:
            if not DB_PATH.exists():
                cuerpo = pagina(ruta, "Sin base de datos", f'<p class="vac">{VACIO}: no existe {e(DB_PATH)}. '
                                "Corre el pipeline (p01, p02…) y recarga.</p>", 0)
                return self._enviar(200, "text/html; charset=utf-8", cuerpo.encode("utf-8"))
            db = Base()
            r = fn(db, P(partes.query))
            if isinstance(r, Resp):
                if isinstance(r.cuerpo, Path):
                    datos = r.cuerpo.read_bytes()
                elif isinstance(r.cuerpo, str):
                    datos = r.cuerpo.encode("utf-8")
                else:
                    datos = r.cuerpo
                return self._enviar(r.estado, r.tipo, datos, r.cabeceras)
            titulo, cuerpo = r
            doc = pagina(ruta, titulo, cuerpo, (time.perf_counter() - t0) * 1000)
            self._enviar(200, "text/html; charset=utf-8", doc.encode("utf-8"))
        except (BrokenPipeError, ConnectionError):
            pass
        except Exception as ex:
            traza = traceback.format_exc()
            sys.stderr.write(traza)
            causa = str(ex)
            if isinstance(ex, sqlite3.OperationalError) and "interrupted" in causa:
                causa = f"La página pasó de {SEG_PAGINA:g} s de SQL y se canceló."
            cuerpo = pagina(ruta, "Error", f'<p class="err">{e(type(ex).__name__)}: {e(causa)}</p>'
                            f"<details><summary>traza</summary><pre>{e(traza)}</pre></details>", 0)
            try:
                self._enviar(500, "text/html; charset=utf-8", cuerpo.encode("utf-8"))
            except OSError:
                pass
        finally:
            if db:
                db.cerrar()


def main() -> int:
    global DB_PATH
    ap = argparse.ArgumentParser(description="Visor local de piloto.db (sólo lectura)")
    ap.add_argument("--puerto", type=int, default=8765)
    ap.add_argument("--db", default=str(DB_PATH), help="Ruta de la base SQLite (por defecto datos/piloto.db)")
    args = ap.parse_args()
    DB_PATH = Path(args.db).resolve()
    for s in (sys.stdout, sys.stderr):
        try:
            s.reconfigure(encoding="utf-8")
        except (AttributeError, ValueError):
            pass
    srv = ThreadingHTTPServer(("127.0.0.1", args.puerto), Manejador)
    srv.daemon_threads = True
    print(f"Visor en http://127.0.0.1:{args.puerto}/  (base: {DB_PATH}, sólo lectura; Ctrl+C para salir)", flush=True)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\nCerrando.")
    finally:
        srv.server_close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
