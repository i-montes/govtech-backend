"""
Verificación: calcula los 10 benchmarks de aceptación del piloto contra la base y las hojas de oro.

   1  Corrida reproducible desde cero            corrida.json: desde_cero, pasos con código 0, tablas clave > 0
   2  Exactitud de categoría               >= 92 %   sobre datos/oro/oro_categorias.csv
   3  Docs. sin categoría/etapa confiable  <=  3 %   del total de documentos
   4  Valor a pagar correcto               >= 95 %   sobre datos/oro/oro_valores.csv (tolerancia $1)
   5  Contratos con ejecución medidos      >= 80 %   cumple/no_cumple en alguna de M3, M5, M6, M7
   6  Alertas reales                       >= 80 %   sobre datos/oro/oro_alertas.csv (sin contar no_se)
   7  Juicio por actividad correcto        >= 85 %   sobre datos/oro/oro_actividades.csv
   8  Informes sin obligaciones legibles   <= 10 %   de los informes procesados
   9  Flujos con evidencia o brecha         = 100 %  y ningún costo de plan en etapas de plata real
  10  Cero datos personales reales y k >= 5

Estados: PASA, FALLA o PENDIENTE (falta el dato para medir: tabla, archivo o etiquetas a mano).
Las hojas de oro las llena una persona; mientras estén vacías su benchmark queda PENDIENTE.
No llama a ningún modelo ni servicio. Nunca imprime llaves ni la sal: sólo el archivo donde aparecen.

    python piloto_cali/verificar.py                # código 1 si hay algún FALLA
    python piloto_cali/verificar.py --estricto     # código 1 también si queda algún PENDIENTE

Salidas: datos/salidas/verificacion.json, verificacion.csv y verificacion_confusion_categorias.csv
"""

from __future__ import annotations

import argparse
import csv
import json
import os
import re
import sqlite3
import sys
import textwrap
import traceback
from collections import Counter, defaultdict
from pathlib import Path

from comun import DB_PATH, RAIZ, SALIDAS, ahora, conectar, consola_utf8, guardar_json
from muestras_oro import (HOJAS, NO_ES_OBLIGACION, ORO, categorias_validas, constante, criterios_actividad,
                          leer_csv, norm_etiqueta, objeto_alerta)

PASA, FALLA, PENDIENTE = "PASA", "FALLA", "PENDIENTE"
TABLAS_CLAVE = ("contratos", "documentos", "verificaciones", "flujos", "actividades_informe")
MIN_ETIQUETAS = {"categorias": 30, "valores": 30, "actividades": 25, "alertas": 20}
MEDIDAS_EJECUCION = ("M3", "M5", "M6", "M7")
CATS_EJECUCION_RESPALDO = ("informe_supervision", "informe_contratista", "cuenta_cobro", "seguridad_social",
                           "orden_pago", "modificacion", "acta_cierre", "paquete_contractual")
ETAPAS_PLATA_REAL = ("asignado", "contratado", "girado", "pagado", "recibido")      # 'planeado' no es plata
HEX64 = re.compile(r"[0-9a-f]{64}", re.I)
RX_DOC_TEL = re.compile(r"(?<!\d)\d{6,13}(?!\d)")                                   # cédula, NIT o celular en claro
RX_ID_SINT = re.compile(r"\bSINT[-_A-Z]*\d+\b", re.I)                               # SINT-P-000001: no es un documento
COLS_INDIVIDUALES = {"id_protegido", "id_sintetico", "telefono", "telefono_hash", "nombre_normalizado", "nombre_completo",
                     "documento", "cedula"}
EXT_TEXTO = {".py", ".sql", ".md", ".csv", ".json", ".txt", ".log", ".html", ".htm", ".js", ".ts", ".svg", ".yml",
             ".yaml", ".toml", ".ini", ".cfg", ".ipynb", ".tsv", ".xml", ".bat", ".ps1", ".sh"}
EXT_BASE = {".db", ".sqlite", ".sqlite3"}
CARPETAS_PESADAS = {"datos/crudos", "datos/docs", "datos/descargas", "datos/texto"}  # no se leen por dentro
CARPETAS_IGNORADAS = {"__pycache__", ".git", "node_modules", ".venv", "venv"}


class Pendiente(Exception):
    """Falta algo para medir. El mensaje es el motivo."""


def pct(k: float, n: float) -> float | None:
    return 100.0 * k / n if n else None


def fmt_pct(v: float | None) -> str:
    return "—" if v is None else f"{v:.1f} %"


def wilson(k: int, n: int, z: float = 1.96) -> tuple[float, float] | None:
    """Intervalo de Wilson del 95 % para una proporción, en porcentaje."""
    if not n:
        return None
    p = k / n
    centro = (p + z * z / (2 * n)) / (1 + z * z / n)
    radio = z * ((p * (1 - p) / n + z * z / (4 * n * n)) ** 0.5) / (1 + z * z / n)
    return 100 * max(0.0, centro - radio), 100 * min(1.0, centro + radio)


def res(valor: str, umbral: str, estado: str, detalle: str, **datos) -> dict:
    return {"valor": valor, "umbral": umbral, "estado": estado, "detalle": detalle, "datos": datos}


def exigir_tabla(con, tabla: str, no_vacia: bool = True) -> int:
    if con is None:
        raise Pendiente("no se pudo abrir datos/piloto.db")
    if not con.execute("SELECT 1 FROM sqlite_master WHERE name = ?", (tabla,)).fetchone():
        raise Pendiente(f"no existe la tabla `{tabla}`")
    n = con.execute(f"SELECT count(*) FROM {tabla}").fetchone()[0]
    if no_vacia and not n:
        raise Pendiente(f"la tabla `{tabla}` está vacía")
    return n


def hay_tabla(con, tabla: str) -> bool:
    return bool(con.execute("SELECT 1 FROM sqlite_master WHERE name = ?", (tabla,)).fetchone())


def columnas(con, tabla: str) -> list[str]:
    return [r[1] for r in con.execute(f"PRAGMA table_info({tabla})")]


# ------------------------------------------------------------------ hojas de oro (benchmarks 2, 4, 6, 7)

def medir_hoja(nombre: str, juzgar) -> dict:
    """Recorre una hoja de oro. `juzgar(fila)` devuelve ('vacia' | 'acierto' | 'error' | 'invalida' | 'excluida', motivo).
    Cuenta, calcula Wilson y la exactitud ponderada por estrato (con los tamaños guardados en clave_*.csv)."""
    cfg = HOJAS[nombre]
    ruta = ORO / cfg["archivo"]
    if not ruta.exists():
        raise Pendiente(f"no existe datos/oro/{cfg['archivo']}: corre muestras_oro.py y llena la hoja a mano")
    campos, filas = leer_csv(ruta)
    faltan = [c for c in (*cfg["ids"], cfg["respuesta"]) if c not in campos]
    if faltan:
        raise Pendiente(f"a datos/oro/{cfg['archivo']} le faltan las columnas {faltan}: vuelve a generarla")
    ident = lambda f: tuple(str(f.get(k, "")).strip() for k in cfg["ids"])
    estrato = {}
    if (ORO / cfg["clave"]).exists():
        estrato = {ident(f): (f.get("estrato") or "?", int(float(f.get("n_estrato") or 0)))
                   for f in leer_csv(ORO / cfg["clave"])[1]}

    cuenta, motivos = Counter(), Counter()
    por_estrato = defaultdict(lambda: [0, 0, 0])          # estrato -> [aciertos, juzgadas, tamaño del estrato]
    for f in filas:
        como, motivo = juzgar(f)
        cuenta[como] += 1
        if como in ("invalida", "excluida"):
            motivos[f"{como}: {motivo}"] += 1
        if como in ("acierto", "error") and ident(f) in estrato:
            h, tam = estrato[ident(f)]
            por_estrato[h][0] += como == "acierto"
            por_estrato[h][1] += 1
            por_estrato[h][2] = tam
    k, n = cuenta["acierto"], cuenta["acierto"] + cuenta["error"]
    peso = sum(t for _, _, t in por_estrato.values())
    ponderada = 100 * sum(t * a / j for a, j, t in por_estrato.values()) / peso if peso else None
    return {"filas": len(filas), "etiquetadas": len(filas) - cuenta["vacia"], "n": n, "aciertos": k,
            "exactitud": pct(k, n), "wilson": wilson(k, n), "ponderada": ponderada, "motivos": dict(motivos),
            "por_estrato": {h: {"aciertos": a, "n": j, "n_estrato": t} for h, (a, j, t) in sorted(por_estrato.items())}}


def cerrar_hoja(nombre: str, m: dict, umbral: float, que: str, extra: str = "", **datos) -> dict:
    """Estado y texto comunes de los benchmarks que dependen de una hoja de oro."""
    minimo = MIN_ETIQUETAS[nombre]
    umbral_txt = f">= {umbral:g} %"
    partes = [f"{m['n']} filas etiquetadas y comparables de {m['filas']} en la hoja"]
    if m["motivos"]:
        partes.append("fuera de la cuenta: " + "; ".join(f"{v} {k}" for k, v in m["motivos"].items()))
    if not m["n"]:
        estado, valor = PENDIENTE, f"sin etiquetas (0/{m['filas']})"
        partes.append(f"la columna `{HOJAS[nombre]['respuesta']}` está vacía: falta el etiquetado a mano "
                      f"(mínimo {minimo} para medir)")
    else:
        lo, hi = m["wilson"]
        valor = f"{m['exactitud']:.1f} % ({m['aciertos']}/{m['n']})"
        partes.append(f"{que}: {m['aciertos']} de {m['n']} = {m['exactitud']:.1f} %, intervalo de Wilson 95 % "
                      f"[{lo:.1f}, {hi:.1f}]")
        if m["ponderada"] is not None:
            partes.append(f"ponderada por el tamaño de cada estrato: {m['ponderada']:.1f} %")
        if m["n"] < minimo:
            estado, valor = PENDIENTE, f"provisional {valor}"
            partes.append(f"faltan etiquetas: hay {m['n']} y el mínimo para decidir es {minimo}")
        else:
            estado = PASA if m["exactitud"] >= umbral else FALLA
            if estado == PASA and lo < umbral:
                partes.append(f"ojo: el límite inferior del intervalo ({lo:.1f} %) queda por debajo del umbral")
    if extra:
        partes.append(extra)
    return res(valor, umbral_txt, estado, ". ".join(p[:1].upper() + p[1:] for p in partes) + ".", **m, **datos)


def a_numero(s: str) -> float | None:
    """'$ 6.327.000', '6,327,000.00', '6327000' -> 6327000.0. None si no es un número legible."""
    t = re.sub(r"[\s$ ]", "", s or "").upper().replace("COP", "")
    if not re.fullmatch(r"\d[\d.,]*", t):
        return None
    if "." in t and "," in t:                       # el último separador es el decimal
        i = max(t.rfind("."), t.rfind(","))
        return float(re.sub(r"\D", "", t[:i]) + "." + (re.sub(r"\D", "", t[i + 1:]) or "0"))
    for sep in ".,":
        if sep in t:
            p = t.split(sep)
            if len(p) > 2 or len(p[1]) == 3:        # separador de miles
                return float("".join(p))
            return float(p[0] + "." + (p[1] or "0"))
    return float(t)


# ------------------------------------------------------------------ 1. corrida desde cero

def b01_corrida(con) -> dict:
    """Corrida reproducible desde cero, según datos/salidas/corrida.json que escribe el pipeline."""
    umbral = "desde cero, pasos en 0, tablas > 0"
    ruta = SALIDAS / "corrida.json"
    if not ruta.exists():
        raise Pendiente("no existe datos/salidas/corrida.json (lo escribe el pipeline al terminar una corrida)")
    try:
        c = json.loads(ruta.read_text(encoding="utf-8-sig"))
        pasos = [p for p in c.get("pasos") or [] if p.get("script") != Path(__file__).name]   # sin este mismo script
        conteos = c.get("conteos") or {}
        malos = [f"{p.get('paso')} (código {p.get('codigo')})" for p in pasos if p.get("codigo") != 0]
    except (ValueError, AttributeError, TypeError) as e:
        return res("ilegible", umbral, FALLA, f"corrida.json no se puede leer como se esperaba: {e}.")
    vacias = [t for t in TABLAS_CLAVE if not (isinstance(conteos.get(t), (int, float)) and conteos[t] > 0)]
    segundos = sum(p.get("segundos") or 0 for p in pasos)
    partes = [f"corrida del {c.get('inicio')} al {c.get('fin')}: {len(pasos)} pasos en {segundos:,.0f} s "
              f"(último: {pasos[-1].get('paso') if pasos else 'ninguno'}; no se cuenta el paso que corre verificar.py)",
              "conteos: " + ", ".join(f"{t} {conteos.get(t, 'falta')}" for t in TABLAS_CLAVE)]
    if con is not None:                             # sólo informa: la base pudo cambiar después de la corrida
        hoy = {}
        for t in TABLAS_CLAVE:
            try:
                hoy[t] = con.execute(f"SELECT count(*) FROM {t}").fetchone()[0]
            except sqlite3.Error:
                hoy[t] = None
        distintas = [f"{t} {conteos.get(t)}→{hoy[t]}" for t in TABLAS_CLAVE if hoy[t] != conteos.get(t)]
        if distintas:
            partes.append("la base cambió desde esa corrida: " + ", ".join(distintas))
    if malos or not pasos:
        estado = FALLA
        partes.append("pasos que no terminaron en 0: " + ", ".join(malos) if malos else "la corrida no registra pasos")
    elif vacias:
        estado = FALLA
        partes.append("tablas clave sin filas en los conteos: " + ", ".join(vacias))
    elif c.get("desde_cero") is not True:
        estado = PENDIENTE
        partes.append("`desde_cero` no es true: la última corrida retomó sobre una base ya hecha y no prueba que "
                      "el pipeline se reproduzca desde cero")
    else:
        estado = PASA
    return res(f"{len(pasos) - len(malos)}/{len(pasos)} pasos en 0; desde_cero={c.get('desde_cero')}", umbral, estado,
               ". ".join(partes) + ".", corrida=c)


# ------------------------------------------------------------------ 2. exactitud de categoría

def b02_categorias(con) -> dict:
    """Exactitud de la categoría del sistema (documentos.categoria de hoy) contra oro_categorias.csv."""
    exigir_tabla(con, "documentos")
    validas = {c for c, _, _ in categorias_validas()}
    opciones = ORO / "oro_categorias_opciones.csv"
    if opciones.exists():
        validas |= {norm_etiqueta(f.get("categoria")) for f in leer_csv(opciones)[1]} - {""}
    sistema = {str(r[0]): r[1] for r in con.execute("SELECT id_documento, categoria FROM documentos")}
    confusion = Counter()

    def juzgar(f):
        humano = norm_etiqueta(f.get("categoria_correcta"))
        if not humano:
            return "vacia", ""
        if humano not in validas:
            return "invalida", f"«{humano}» no está en oro_categorias_opciones.csv"
        did = f["id_documento"].strip()
        if did not in sistema:
            return "excluida", "el documento ya no está en la base"
        confusion[(humano, sistema[did] or "sin_categoria")] += 1
        return ("acierto" if sistema[did] == humano else "error"), ""

    m = medir_hoja("categorias", juzgar)
    extra = ""
    if confusion:
        filas_m = sorted({h for h, _ in confusion})
        cols_m = sorted({s for _, s in confusion})
        ruta = SALIDAS / "verificacion_confusion_categorias.csv"
        with open(ruta, "w", newline="", encoding="utf-8-sig") as fh:
            w = csv.writer(fh)
            w.writerow(["correcta (filas) / sistema (columnas)", *cols_m, "total"])
            for h in filas_m:
                w.writerow([h, *[confusion[(h, s)] or "" for s in cols_m], sum(confusion[(h, s)] for s in cols_m)])
            w.writerow(["total", *[sum(confusion[(h, s)] for h in filas_m) for s in cols_m], sum(confusion.values())])
        grupos = defaultdict(lambda: [0, 0])
        for h, d in m["por_estrato"].items():
            grupos[h.split("|")[0]][0] += d["aciertos"]
            grupos[h.split("|")[0]][1] += d["n"]
        errores = [f"{h}→{s} ({n})" for (h, s), n in confusion.most_common() if h != s][:5]
        extra = ("por método: " + ", ".join(f"{g} {a}/{n}" for g, (a, n) in sorted(grupos.items())) +
                 (". Confusiones más frecuentes (correcta→sistema): " + ", ".join(errores) if errores else "") +
                 f". Matriz de confusión en datos/salidas/{ruta.name}")
    return cerrar_hoja("categorias", m, 92, "categoría del sistema igual a la de la persona", extra,
                       confusion=[{"correcta": h, "sistema": s, "n": n} for (h, s), n in sorted(confusion.items())])


# ------------------------------------------------------------------ 3. documentos sin categoría confiable

def b03_sin_categoria(con) -> dict:
    """% de documentos sin categoría ni etapa confiable.
    Confiable = confianza >= 0.85 (regla fuerte de p03 o modelo), o método `jev` (p05b sólo escribe la categoría
    de Jev si su probabilidad es >= 0.7), o confianza_etapa >= 0.7 (Jev seguro de la etapa aunque no de la categoría)."""
    total = exigir_tabla(con, "documentos")
    etapa = "COALESCE(confianza_etapa, 0)" if "confianza_etapa" in columnas(con, "documentos") else "0"
    f = con.execute(f"""
        WITH d AS (SELECT ruta_local IS NOT NULL AS con_archivo, categoria, confianza, metodo_clasificacion AS metodo,
                          (COALESCE(confianza, 0) >= 0.85 OR COALESCE(metodo_clasificacion, '') = 'jev') AS cat_ok,
                          {etapa} >= 0.7 AS etapa_ok
                   FROM documentos)
        SELECT count(*) AS total,
               sum(NOT cat_ok AND NOT etapa_ok) AS malos,
               sum(NOT cat_ok AND NOT etapa_ok AND con_archivo) AS malos_con_archivo,
               sum(NOT cat_ok) AS estricto,
               sum(NOT cat_ok AND NOT etapa_ok AND COALESCE(categoria, 'otro') = 'otro') AS malos_otro,
               sum(NOT cat_ok AND NOT etapa_ok AND COALESCE(categoria, 'otro') != 'otro'
                   AND COALESCE(confianza, 0) < 0.7) AS malos_bajos,
               sum(NOT cat_ok AND NOT etapa_ok AND COALESCE(categoria, 'otro') != 'otro'
                   AND COALESCE(confianza, 0) >= 0.7) AS malos_medios,
               sum(cat_ok AND metodo = 'jev' AND categoria = 'otro') AS jev_otro,
               sum(cat_ok AND metodo = 'jev' AND COALESCE(confianza, 0) < 0.7) AS jev_bajo,
               sum(NOT cat_ok AND etapa_ok) AS solo_etapa
        FROM d""").fetchone()
    f = {k: f[k] or 0 for k in f.keys()}
    v = pct(f["malos"], total)
    detalle = (
        f"{f['malos']:,} de {total:,} documentos ({f['malos_con_archivo']:,} con archivo descargado, "
        f"{f['malos'] - f['malos_con_archivo']:,} sin archivo). Definición: un documento es confiable si confianza >= 0.85 "
        "(regla fuerte de p03), o metodo_clasificacion = 'jev' (p05b sólo escribe la categoría de Jev con probabilidad "
        ">= 0.7), o confianza_etapa >= 0.7 (Jev seguro de la etapa aunque no de la categoría exacta); el indicador "
        "cuenta los que no cumplen ninguna de las tres. "
        f"De esos: {f['malos_otro']:,} están en `otro` o sin categoría, {f['malos_bajos']:,} tienen categoría con "
        f"confianza < 0.7 y {f['malos_medios']:,} con confianza entre 0.7 y 0.85 (reglas de 0.8 que Jev no confirmó). "
        f"Conteo estricto de categoría, sin la cláusula de etapa: {f['estricto']:,} = {fmt_pct(pct(f['estricto'], total))} "
        f"({f['solo_etapa']:,} documentos entran sólo por la etapa). "
        f"Dentro de los confiables hay {f['jev_otro']:,} que Jev dejó en `otro` y {f['jev_bajo']:,} con método `jev` y "
        "confianza < 0.7")
    return res(f"{v:.2f} % ({f['malos']:,}/{total:,})", "<= 3 %", PASA if v <= 3 else FALLA, detalle + ".",
               no_confiables=f["malos"], total=total, con_archivo=f["malos_con_archivo"],
               sin_archivo=f["malos"] - f["malos_con_archivo"], en_otro_o_sin_categoria=f["malos_otro"],
               confianza_menor_07=f["malos_bajos"], confianza_07_085=f["malos_medios"],
               estricto_sin_etapa=f["estricto"], pct_estricto_sin_etapa=pct(f["estricto"], total),
               confiables_solo_por_etapa=f["solo_etapa"], jev_en_otro=f["jev_otro"], jev_confianza_menor_07=f["jev_bajo"])


# ------------------------------------------------------------------ 4. valor a pagar

def b04_valores(con) -> dict:
    """valor_pago del sistema (extracciones de hoy) contra oro_valores.csv, con tolerancia de $1."""
    exigir_tabla(con, "extracciones", no_vacia=False)
    sistema = {str(r[0]): r[1] for r in con.execute(
        "SELECT id_documento, valor_num FROM extracciones WHERE campo = 'valor_pago'")}
    tipos = Counter()

    def juzgar(f):
        crudo = f.get("valor_correcto", "")
        if not crudo:
            return "vacia", ""
        did = f["id_documento"].strip()
        tiene = sistema.get(did)
        if norm_etiqueta(crudo) == "no_tiene":
            tipos["la persona dice no_tiene y el sistema extrajo un valor" if tiene is not None else
                  "no_tiene y el sistema ya no extrae nada"] += 1
            return ("error" if tiene is not None else "acierto"), ""
        if "E+" in crudo.upper():                    # 1,80065E+11: Excel recortó las cifras
            return "invalida", "Excel dejó el número en notación científica"
        humano = a_numero(crudo)
        if humano is None:
            return "invalida", "no es un número ni no_tiene"
        if tiene is None:
            tipos["el sistema ya no tiene valor_pago para el documento"] += 1
            return "error", ""
        ok = abs(tiene - humano) <= 1
        tipos["igual (±$1)" if ok else "valor distinto"] += 1
        return ("acierto" if ok else "error"), ""

    m = medir_hoja("valores", juzgar)
    extra = ("la hoja sólo trae documentos donde el sistema extrajo un valor: mide si lo extraído es correcto, "
             "no cuántos valores se le escapan")
    if tipos:
        extra += ". Casos: " + ", ".join(f"{k} {v}" for k, v in tipos.most_common())
    return cerrar_hoja("valores", m, 95, "valor del sistema igual al de la persona (±$1)", extra, casos=dict(tipos))


# ------------------------------------------------------------------ 5. contratos con ejecución medidos

def b05_cobertura(con) -> dict:
    """Contratos con documentos de ejecución descargados que tienen cumple/no_cumple en M3, M5, M6 o M7."""
    exigir_tabla(con, "documentos")
    exigir_tabla(con, "verificaciones")
    cats = constante("p04_descargar.py", "CATEGORIAS") or CATS_EJECUCION_RESPALDO
    marcas = ",".join("?" * len(cats))
    base = {r[0] for r in con.execute(f"""SELECT DISTINCT contrato_id FROM documentos
                                          WHERE contrato_id IS NOT NULL AND ruta_local IS NOT NULL
                                            AND categoria IN ({marcas})""", tuple(cats))}
    if not base:
        raise Pendiente("ningún contrato tiene documentos de ejecución descargados (falta correr p04)")
    con_resultado = defaultdict(set)
    for cid, regla in con.execute(f"""SELECT objeto_id, regla FROM verificaciones
                                      WHERE objeto_tipo = 'contrato' AND resultado IN ('cumple', 'no_cumple')
                                        AND regla IN ({','.join('?' * len(MEDIDAS_EJECUCION))})""", MEDIDAS_EJECUCION):
        if cid in base:
            con_resultado[regla].add(cid)
    alguno = set().union(*con_resultado.values()) if con_resultado else set()
    sin_m7 = set().union(*(v for k, v in con_resultado.items() if k != "M7")) if con_resultado else set()
    v = pct(len(alguno), len(base))
    por_medida = {m: len(con_resultado.get(m, ())) for m in MEDIDAS_EJECUCION}
    detalle = (
        f"{len(alguno):,} de {len(base):,} contratos. Denominador: contratos con al menos un documento descargado "
        f"(ruta_local no nula) de las categorías que baja p04 ({', '.join(cats)}). Numerador: los que tienen "
        f"`cumple` o `no_cumple` (no `sin_info` ni `no_aplica`) en al menos una de {', '.join(MEDIDAS_EJECUCION)}. "
        "Por medida: " + ", ".join(f"{m} {n:,}" for m, n in por_medida.items()) +
        f". Ojo: p06 da M7 = cumple a todo contrato con algún documento de ejecución listado, sin leerlo; sin M7 "
        f"(sólo M3, M5, M6) son {len(sin_m7):,} = {fmt_pct(pct(len(sin_m7), len(base)))}")
    return res(f"{v:.1f} % ({len(alguno):,}/{len(base):,})", ">= 80 %", PASA if v >= 80 else FALLA, detalle + ".",
               contratos=len(base), con_resultado=len(alguno), por_medida=por_medida, sin_m7=len(sin_m7),
               pct_sin_m7=pct(len(sin_m7), len(base)), categorias=list(cats))


# ------------------------------------------------------------------ 6. alertas reales

def b06_alertas(con) -> dict:
    """Proporción de alertas que una persona confirma como reales (oro_alertas.csv), sin contar no_se."""
    exigir_tabla(con, "alertas", no_vacia=False)
    vivas = set()
    for r in con.execute("SELECT tipo, contrato_id, programa_id, ayuda_id, detalle FROM alertas"):
        vivas.add((r["tipo"], objeto_alerta(r["contrato_id"], r["programa_id"], r["ayuda_id"], r["detalle"])))
    lectura = {"si": "si", "s": "si", "yes": "si", "1": "si", "x": "si", "real": "si", "no": "no", "n": "no",
               "0": "no", "falsa": "no", "no_se": "no_se", "nose": "no_se", "ns": "no_se", "?": "no_se"}
    por_tipo = defaultdict(lambda: [0, 0])

    def juzgar(f):
        if not f.get("es_real"):
            return "vacia", ""
        v = lectura.get(norm_etiqueta(f["es_real"]))
        if v is None:
            return "invalida", "es_real debe ser si, no o no_se"
        if v == "no_se":
            return "excluida", "no_se"
        if (f["tipo"].strip(), f["objeto"].strip()) not in vivas:
            return "excluida", "la alerta ya no existe en la base (el sistema dejó de generarla)"
        por_tipo[f["tipo"].strip()][0] += v == "si"
        por_tipo[f["tipo"].strip()][1] += 1
        return ("acierto" if v == "si" else "error"), ""

    m = medir_hoja("alertas", juzgar)
    extra = "por tipo: " + ", ".join(f"{t} {a}/{n}" for t, (a, n) in sorted(por_tipo.items())) if por_tipo else ""
    return cerrar_hoja("alertas", m, 80, "alertas marcadas `si` entre las marcadas `si` o `no`", extra,
                       por_tipo={t: {"reales": a, "n": n} for t, (a, n) in por_tipo.items()})


# ------------------------------------------------------------------ 7. juicio por actividad

def b07_actividades(con) -> dict:
    """Juicio del sistema por obligación (actividades_informe de hoy) contra oro_actividades.csv."""
    exigir_tabla(con, "actividades_informe")
    validas = set(criterios_actividad())
    sistema = {(str(r[0]), str(r[1])): r[2] for r in con.execute(
        "SELECT id_documento, n, resultado FROM actividades_informe WHERE n > 0")}
    abstenciones = Counter()
    pares = Counter()

    def juzgar(f):
        humano = norm_etiqueta(f.get("resultado_correcto"))
        if not humano:
            return "vacia", ""
        if humano not in validas:
            return "invalida", f"«{humano}» no está en oro_actividades_opciones.csv"
        try:
            llave = (f["id_documento"].strip(), str(int(float(f["n"].replace(",", ".")))))
        except ValueError:
            return "invalida", "la columna n no es un número"
        if llave not in sistema:
            return "excluida", "la fila ya no está en actividades_informe"
        dijo = sistema[llave]
        if dijo == "dudoso":
            abstenciones[humano] += 1
            return "excluida", "el sistema se abstuvo (dudoso)"
        dijo = "no_reporta" if dijo == "celda_vacia" else dijo
        pares[(humano, dijo)] += 1
        return ("acierto" if dijo == humano else "error"), ""

    m = medir_hoja("actividades", juzgar)
    extra = (f"`celda_vacia` del sistema se compara como `no_reporta`; `{NO_ES_OBLIGACION}` de la persona siempre es "
             "error del sistema; las filas donde el sistema dijo `dudoso` no dan juicio y quedan fuera")
    errores = [f"{h}→{s} ({n})" for (h, s), n in pares.most_common() if h != s][:5]
    if errores:
        extra += ". Confusiones más frecuentes (correcta→sistema): " + ", ".join(errores)
    return cerrar_hoja("actividades", m, 85, "juicio del sistema igual al de la persona", extra,
                       abstenciones=dict(abstenciones),
                       pares=[{"correcta": h, "sistema": s, "n": n} for (h, s), n in sorted(pares.items())])


# ------------------------------------------------------------------ 8. informes sin obligaciones legibles

def b08_sin_obligaciones(con) -> dict:
    """% de informes procesados por p09 de los que no se pudo leer ninguna obligación."""
    exigir_tabla(con, "actividades_informe")
    todas = con.execute("""SELECT a.id_documento, max(a.n) AS max_n, max(a.segmentacion) AS segmentacion,
                                  d.tiene_texto, d.extension, d.categoria
                           FROM actividades_informe a LEFT JOIN documentos d ON d.id_documento = a.id_documento
                           GROUP BY a.id_documento""").fetchall()
    # sólo los informes: p09 también lee las cuentas de cobro de contratos sin informe aparte, y una cuenta de cobro
    # sin informe de actividades pegado no es un informe ilegible (se reporta aparte)
    filas = [f for f in todas if f["categoria"] != "cuenta_cobro"]
    cuentas = [f for f in todas if f["categoria"] == "cuenta_cobro"]
    sin = [f for f in filas if not f["max_n"]]
    v = pct(len(sin), len(filas))
    por_que = Counter(("escaneado, sin capa de texto" if f["tiene_texto"] == 0 else
                       f"con texto, segmentación «{f['segmentacion'] or '?'}»") for f in sin)
    falta = con.execute("""SELECT count(*) FROM documentos d
                           WHERE d.ruta_local IS NOT NULL AND d.categoria IN ('informe_supervision', 'informe_contratista')
                             AND NOT EXISTS (SELECT 1 FROM actividades_informe a WHERE a.id_documento = d.id_documento)
                        """).fetchone()[0]
    detalle = (f"{len(sin):,} de {len(filas):,} informes procesados quedaron sólo con la fila n=0 `sin_obligaciones`. "
               "Por causa: " + (", ".join(f"{k} {n:,}" for k, n in por_que.most_common()) or "ninguno") +
               f". Informes descargados que p09 aún no ha procesado (no entran en la cuenta): {falta:,}. "
               f"Aparte, cuentas de cobro leídas por no haber informe: {len(cuentas):,}, de las que "
               f"{sum(1 for f in cuentas if not f['max_n']):,} no traen el informe de actividades")
    peor = pct(len(sin) + falta, len(filas) + falta)      # si ninguno de los que faltan resultara legible
    estado = FALLA if v > 10 else PENDIENTE if peor > 10 else PASA
    if estado == PENDIENTE:
        detalle += (f". p09 no ha terminado: si los {falta:,} que faltan salieran sin obligaciones, el indicador "
                    f"sería {peor:.1f} %; hasta que se procesen no se puede dar por cumplido")
    return res(f"{v:.1f} % ({len(sin):,}/{len(filas):,})", "<= 10 %", estado, detalle + ".",
               informes=len(filas), sin_obligaciones=len(sin), por_causa=dict(por_que), sin_procesar=falta,
               pct_peor_caso=peor)


# ------------------------------------------------------------------ 9. flujos

def b09_flujos(con) -> dict:
    """Cada arista con evidencia o marcada como brecha, y ningún costo de plan en etapas de plata real."""
    total = exigir_tabla(con, "flujos")
    sin_ev = con.execute("""SELECT etapa, tipo, count(*) AS n FROM flujos
                            WHERE NOT (COALESCE(tipo, '') LIKE '%brecha%')
                              AND (COALESCE(trim(evidencia_tipo), '') = '' OR COALESCE(trim(evidencia_id), '') = '')
                            GROUP BY 1, 2 ORDER BY n DESC""").fetchall()
    brechas = con.execute("SELECT count(*) FROM flujos WHERE COALESCE(tipo, '') LIKE '%brecha%'").fetchone()[0]
    planes = con.execute(f"""SELECT etapa, tipo, count(*) AS n, sum(monto) AS monto FROM flujos
                             WHERE COALESCE(tipo, '') LIKE '%plan%'
                               AND etapa IN ({','.join('?' * len(ETAPAS_PLATA_REAL))})
                             GROUP BY 1, 2""", ETAPAS_PLATA_REAL).fetchall()
    n_plan = con.execute("SELECT count(*) FROM flujos WHERE COALESCE(tipo, '') LIKE '%plan%'").fetchone()[0]
    n_sin = sum(r["n"] for r in sin_ev)
    v = pct(total - n_sin, total)
    detalle = (f"{total - n_sin:,} de {total:,} aristas tienen evidencia_tipo y evidencia_id, o son brecha "
               f"(tipo contiene `brecha`: {brechas:,})")
    if sin_ev:
        detalle += ". Sin evidencia: " + ", ".join(f"{r['etapa']}/{r['tipo']} {r['n']:,}" for r in sin_ev[:6])
    if planes:
        detalle += (". Costos de plan (tipo contiene `plan`) contados como plata real: " +
                    ", ".join(f"{r['n']} en etapa `{r['etapa']}` ({r['tipo']}) por ${r['monto'] or 0:,.0f}" for r in planes) +
                    "; deben ir en etapa `planeado`")
    else:
        detalle += f". Costos de plan: {n_plan:,} aristas, ninguna en etapas de plata real ({', '.join(ETAPAS_PLATA_REAL)})"
    estado = PASA if not n_sin and not planes else FALLA
    return res(f"{v:.1f} % ({total - n_sin:,}/{total:,}); planes en plata real: {sum(r['n'] for r in planes)}",
               "100 % y 0 planes", estado, detalle + ".", aristas=total, sin_evidencia=n_sin, brechas=brechas,
               planes_en_plata_real=[dict(r) for r in planes], aristas_de_plan=n_plan)


# ------------------------------------------------------------------ 10. datos personales y k >= 5

def secretos() -> tuple[list[tuple[str, bytes]], list[str]]:
    """[(de dónde, valor)] de la sal y de las llaves de ../.env. Los valores no salen de aquí."""
    valores, notas = [], []
    env = RAIZ.parent / ".env"
    if env.exists():
        llaves = 0
        for linea in env.read_text(encoding="utf-8", errors="replace").splitlines():
            linea = linea.strip()
            if linea and not linea.startswith("#") and "=" in linea:
                k, v = linea.split("=", 1)
                v = v.strip().strip('"').strip("'")
                if len(v) >= 8:
                    valores.append((f"llave {k.strip()} de ../.env", v.encode()))
                    llaves += 1
        notas.append(f"{llaves} llaves leídas de ../.env")
    else:
        notas.append("no hay ../.env")
    sal = (os.environ.get("PILOTO_SAL") or "").strip()
    ruta_sal = Path.home() / ".piloto_cali" / "sal"
    if not sal and ruta_sal.exists():
        sal = ruta_sal.read_text(encoding="utf-8", errors="replace").strip()
    if len(sal) >= 8 and not any(v == sal.encode() for _, v in valores):
        valores.append(("la sal", sal.encode()))
    return valores, notas + (["sal leída"] if sal else [])


def archivos_del_proyecto():
    """(ruta, es_base) de los archivos de texto y bases del proyecto, sin entrar a las carpetas pesadas."""
    for carpeta, subcarpetas, nombres in os.walk(RAIZ):
        rel = Path(carpeta).relative_to(RAIZ).as_posix()
        subcarpetas[:] = [s for s in subcarpetas if s not in CARPETAS_IGNORADAS
                          and (f"{rel}/{s}" if rel != "." else s) not in CARPETAS_PESADAS]
        for nombre in nombres:
            ext = Path(nombre).suffix.lower()
            if ext in EXT_TEXTO or ext in EXT_BASE or nombre.lower().startswith(".env"):
                yield Path(carpeta) / nombre, ext in EXT_BASE


def b10_privacidad(con) -> dict:
    """Cero datos personales reales y k >= 5 en lo que se publica. Cinco comprobaciones (a–e)."""
    sub: list[tuple[str, str, str]] = []                  # (letra, estado, detalle)

    # (a) toda ayuda individual es sintética
    try:
        exigir_tabla(con, "ayudas", no_vacia=False)
        anexo = ("EXISTS (SELECT 1 FROM sint_ayudas s WHERE s.ayuda_id = a.id AND s.sintetico = 1)"
                 if hay_tabla(con, "sint_ayudas") else "0")
        filas = con.execute(f"""SELECT a.fuente, {anexo} AS en_anexo, count(*) FROM ayudas a
                                WHERE COALESCE(a.es_agregada, 0) = 0 OR a.id_protegido IS NOT NULL
                                GROUP BY 1, 2""").fetchall()
        n_ind = sum(r[2] for r in filas)
        por_fuente = sum(r[2] for r in filas if r[0] == "sintetico")
        solo_anexo = sum(r[2] for r in filas if r[0] != "sintetico" and r[1])
        reales = Counter()
        for fuente, en_anexo, n in filas:
            if fuente != "sintetico" and not en_anexo:
                reales[fuente] += n
        if reales:
            sub.append(("a", FALLA, f"{sum(reales.values()):,} de {n_ind:,} ayudas individuales sin marca de sintético "
                        "(ni fuente = 'sintetico' ni fila en sint_ayudas con sintetico = 1); por fuente: "
                        + ", ".join(f"{k} {v:,}" for k, v in reales.items())))
        elif not n_ind:
            sub.append(("a", PASA, "no hay ayudas individuales en la base (sólo agregadas)"))
        else:
            sub.append(("a", PASA, f"{n_ind:,} ayudas individuales, todas marcadas como sintéticas: {por_fuente:,} con "
                        f"fuente = 'sintetico' y {solo_anexo:,} sólo por la tabla anexa sint_ayudas (sintetico = 1)"))
    except (Pendiente, sqlite3.Error) as e:
        sub.append(("a", PENDIENTE, str(e)))

    # (b) beneficiarios sin documento, teléfono ni nombre real en claro
    try:
        n_b = exigir_tabla(con, "beneficiarios", no_vacia=False)
        cols = columnas(con, "beneficiarios")
        marca = next((c for c in cols if c in ("sintetico", "es_sintetico")), None)
        origen = next((c for c in cols if c in ("fuente", "origen")), None)
        solo_sint = {r[0] for r in con.execute(
            """SELECT id_protegido FROM ayudas WHERE id_protegido IS NOT NULL
               GROUP BY 1 HAVING sum(fuente = 'sintetico') = count(*)""")}
        if hay_tabla(con, "sint_beneficiarios"):
            solo_sint |= {r[0] for r in con.execute("SELECT id_protegido FROM sint_beneficiarios")}
        ids_malos = tel_malos = nombres_malos = 0
        en_claro = Counter()
        for r in con.execute("SELECT * FROM beneficiarios"):
            if not HEX64.fullmatch(str(r["id_protegido"] or "")):
                ids_malos += 1
            for c in cols:
                v = r[c]
                if v is None or c in ("id_protegido", "creado_en"):
                    continue
                v = str(v)
                if c == "telefono_hash":
                    tel_malos += not HEX64.fullmatch(v)
                elif not HEX64.fullmatch(v) and RX_DOC_TEL.search(RX_ID_SINT.sub("", v)):
                    en_claro[c] += 1
            nombre = str(r["nombre_normalizado"] or "").strip() if "nombre_normalizado" in cols else ""
            if nombre:
                marcado = ("SINT" in nombre.upper() or bool(marca and r[marca])
                           or bool(origen and str(r[origen] or "").lower().startswith("sint"))
                           or r["id_protegido"] in solo_sint)
                nombres_malos += not marcado
        for tabla in ("ayudas", "unidades_productivas"):
            try:
                ids_malos += sum(1 for (v,) in con.execute(
                    f"SELECT id_protegido FROM {tabla} WHERE id_protegido IS NOT NULL") if not HEX64.fullmatch(str(v)))
            except sqlite3.Error:
                pass
        problemas = []
        if ids_malos:
            problemas.append(f"{ids_malos:,} id_protegido que no son un hash hexadecimal de 64")
        if tel_malos:
            problemas.append(f"{tel_malos:,} telefono_hash que no son un hash hexadecimal de 64")
        if en_claro:
            problemas.append("valores con forma de cédula o teléfono en las columnas " +
                             ", ".join(f"{c} ({n:,})" for c, n in en_claro.items()))
        if nombres_malos:
            problemas.append(f"{nombres_malos:,} beneficiarios con nombre y sin marca de sintético (ni «SINT» en el "
                             "nombre, ni columna sintetico/fuente, ni fila en sint_beneficiarios, ni todas sus ayudas "
                             "con fuente `sintetico`)")
        sub.append(("b", FALLA if problemas else PASA, "; ".join(problemas) if problemas else
                    (f"{n_b:,} beneficiarios: ids y teléfonos son hashes de 64, sin cédulas ni teléfonos en claro, "
                     "nombres sólo sintéticos" if n_b else "la tabla beneficiarios está vacía")))
    except (Pendiente, sqlite3.Error) as e:
        sub.append(("b", PENDIENTE, str(e)))

    # (c) salidas agregadas: nunca n < 5
    salidas = sorted(SALIDAS.glob("benef_*.csv"))
    if not salidas:
        sub.append(("c", PENDIENTE, "no hay datos/salidas/benef_*.csv todavía"))
    else:
        problemas, sin_n, celdas = [], [], 0
        for ruta in salidas:
            try:
                campos, filas = leer_csv(ruta)
            except OSError as e:
                problemas.append(f"{ruta.name}: no se pudo leer ({e})")
                continue
            col_n = next((c for c in campos if c.lower() == "n"), None)
            if col_n is None:
                sin_n.append(ruta.name)
            else:
                chicas = 0
                for f in filas:
                    v = a_numero(f[col_n])
                    celdas += v is not None
                    chicas += v is not None and v < 5
                if chicas:
                    problemas.append(f"{ruta.name}: {chicas:,} filas con n < 5")
            cols_ind = sorted(c for c in campos if c.lower() in COLS_INDIVIDUALES)
            if cols_ind:
                problemas.append(f"{ruta.name}: trae columnas de personas ({', '.join(cols_ind)})")
            elif any(HEX64.fullmatch(v) or RX_ID_SINT.fullmatch(v) for f in filas for v in f.values()):
                problemas.append(f"{ruta.name}: trae identificadores individuales (hashes de 64 o ids SINT-…)")
        bien = f"{len(salidas)} archivos benef_*.csv; {celdas:,} celdas con `n`, ninguna < 5"
        if sin_n:
            bien += (f"; sin columna `n` (no cuentan personas; se revisó que no traigan identificadores "
                     f"individuales): {', '.join(sin_n)}")
        # sin ninguna celda `n` no hay todavía una salida agregada de beneficiarios que revisar
        sub.append(("c", FALLA if problemas else PASA if celdas else PENDIENTE, "; ".join(problemas) if problemas else bien))

    # (d) la sal y las llaves no están escritas en ningún archivo del proyecto
    valores, notas = secretos()
    hallazgos, revisados, env_dentro = [], 0, []
    for ruta, es_base in archivos_del_proyecto():
        if ruta.name.lower().startswith(".env"):
            env_dentro.append(ruta.relative_to(RAIZ).as_posix())
        try:
            if ruta.stat().st_size > (300 if es_base else 60) * 1024 * 1024:
                continue
            contenido = ruta.read_bytes()
        except OSError:
            continue
        revisados += 1
        for nombre, valor in valores:
            if valor in contenido:
                hallazgos.append(f"{nombre} aparece en {ruta.relative_to(RAIZ).as_posix()}")
    hay_sal = any(n == "la sal" for n, _ in valores) or "sal leída" in notas
    if hallazgos:
        sub.append(("d", FALLA, "; ".join(hallazgos)))
    elif not valores:
        sub.append(("d", PENDIENTE, "no hay sal ni llaves que buscar (" + ", ".join(notas) + ")"))
    elif not hay_sal:
        sub.append(("d", PENDIENTE, f"las llaves no aparecen en {revisados:,} archivos ({', '.join(notas)}), pero no hay "
                    "sal en PILOTO_SAL ni en ~/.piloto_cali/sal: no se puede comprobar que no esté escrita en el proyecto"))
    else:
        sub.append(("d", PASA, f"ni la sal ni las llaves aparecen en {revisados:,} archivos de texto y bases del "
                    f"proyecto ({', '.join(notas)}; no se miran {', '.join(sorted(CARPETAS_PESADAS))})"))

    # (e) no hay .env dentro del proyecto
    for carpeta, _, nombres in os.walk(RAIZ):             # también dentro de las carpetas pesadas
        for nombre in nombres:
            rel = (Path(carpeta) / nombre).relative_to(RAIZ).as_posix()
            if nombre.lower().startswith(".env") and rel not in env_dentro:
                env_dentro.append(rel)
    sub.append(("e", FALLA if env_dentro else PASA, ("hay archivos .env dentro de piloto_cali/: " + ", ".join(env_dentro))
                if env_dentro else "no hay ningún .env dentro de piloto_cali/"))

    estados = [e for _, e, _ in sub]
    estado = FALLA if FALLA in estados else PENDIENTE if PENDIENTE in estados else PASA
    return res(", ".join(f"{letra} {e}" for letra, e, _ in sub), "a–e en PASA", estado,
               " ".join(f"({letra}) {e}: {d}." for letra, e, d in sub),
               comprobaciones=[{"letra": letra, "estado": e, "detalle": d} for letra, e, d in sub])


BENCHMARKS = [
    (1, "Corrida reproducible desde cero", b01_corrida),
    (2, "Exactitud de categoría (oro)", b02_categorias),
    (3, "Documentos sin categoría/etapa confiable", b03_sin_categoria),
    (4, "Valor a pagar correcto (oro)", b04_valores),
    (5, "Contratos con ejecución medidos", b05_cobertura),
    (6, "Alertas reales (oro)", b06_alertas),
    (7, "Juicio por actividad correcto (oro)", b07_actividades),
    (8, "Informes sin obligaciones legibles", b08_sin_obligaciones),
    (9, "Flujos con evidencia; planes aparte", b09_flujos),
    (10, "Cero datos personales reales y k>=5", b10_privacidad),
]
UMBRALES = {1: "desde cero, pasos en 0, tablas > 0", 2: ">= 92 %", 3: "<= 3 %", 4: ">= 95 %", 5: ">= 80 %",
            6: ">= 80 %", 7: ">= 85 %", 8: "<= 10 %", 9: "100 % y 0 planes", 10: "a–e en PASA"}


def abrir():
    """La base con conectar(); si falla (bloqueo, esquema), en sólo lectura; si tampoco, None."""
    try:
        return conectar(), None
    except Exception as e:
        aviso = f"conectar() falló ({type(e).__name__}: {e}); se abre en sólo lectura"
    try:
        if not DB_PATH.exists():
            return None, "no existe datos/piloto.db"
        con = sqlite3.connect(f"file:{DB_PATH.as_posix()}?mode=ro", uri=True, timeout=60)
        con.row_factory = sqlite3.Row
        return con, aviso
    except sqlite3.Error as e:
        return None, f"no se pudo abrir datos/piloto.db: {e}"


def correr(con) -> list[dict]:
    out = []
    for n, nombre, fn in BENCHMARKS:
        try:
            r = fn(con)
        except Pendiente as e:
            r = res("—", UMBRALES[n], PENDIENTE, f"{e}.")
        except (sqlite3.Error, FileNotFoundError, PermissionError) as e:
            r = res("—", UMBRALES[n], PENDIENTE, f"no se pudo medir: {type(e).__name__}: {e}.")
        except Exception as e:                       # error del verificador: que se note, no que pase por alto
            r = res("—", UMBRALES[n], FALLA, f"error inesperado del verificador: {type(e).__name__}: {e}.",
                    traza=traceback.format_exc())
        out.append({"n": n, "benchmark": nombre, **r})
    return out


def imprimir(resultados: list[dict]) -> None:
    ancho = (3, 37, 34, 20, 9)
    linea = "  ".join("-" * a for a in ancho)
    print("  ".join(t.ljust(a) for t, a in zip(("#", "benchmark", "valor", "umbral", "estado"), ancho)))
    print(linea)
    for r in resultados:
        celdas = [str(r["n"]), r["benchmark"], r["valor"], r["umbral"], r["estado"]]
        partes = [textwrap.wrap(c, a) or [""] for c, a in zip(celdas, ancho)]
        for i in range(max(map(len, partes))):
            print("  ".join((p[i] if i < len(p) else "").ljust(a) for p, a in zip(partes, ancho)).rstrip())
        for trozo in textwrap.wrap(r["detalle"], 108):
            print("     " + trozo)
        print()
    print(linea)
    c = Counter(r["estado"] for r in resultados)
    print(f"{c[PASA]} PASA, {c[FALLA]} FALLA, {c[PENDIENTE]} PENDIENTE")


def main() -> int:
    consola_utf8()
    ap = argparse.ArgumentParser(description="Calcula los 10 benchmarks de aceptación del piloto")
    ap.add_argument("--estricto", action="store_true", help="PENDIENTE también hace salir con código 1")
    args = ap.parse_args()

    con, aviso = abrir()
    if aviso:
        print(f"Aviso: {aviso}")
    resultados = correr(con)
    if con is not None:
        con.close()
    imprimir(resultados)

    c = Counter(r["estado"] for r in resultados)
    try:
        guardar_json(SALIDAS / "verificacion.json",
                     {"generado": ahora(), "resumen": {e: c[e] for e in (PASA, FALLA, PENDIENTE)},
                      "benchmarks": resultados})
        with open(SALIDAS / "verificacion.csv", "w", newline="", encoding="utf-8-sig") as f:
            w = csv.DictWriter(f, fieldnames=["n", "benchmark", "valor", "umbral", "estado", "detalle"],
                               extrasaction="ignore")
            w.writeheader()
            w.writerows(resultados)
        print(f"Salidas: {SALIDAS / 'verificacion.json'} y {SALIDAS / 'verificacion.csv'}")
    except OSError as e:
        print(f"No se pudieron escribir las salidas: {e}")
    return 1 if c[FALLA] or (args.estricto and c[PENDIENTE]) else 0


if __name__ == "__main__":
    sys.exit(main())
