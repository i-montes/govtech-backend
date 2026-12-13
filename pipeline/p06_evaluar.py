"""
Paso 6. Calcula las medidas M1..M18 y genera alertas.

Cumplimiento de contratos
  M1  informes cargados frente a meses transcurridos
  M2  cada factura de SECOP con un soporte de ejecución cargado alrededor del día en que se radicó (±5 días);
      sin fecha de radicación se compara el número de pagos con el de informes de supervisión
  M3  cuadre de lo pagado: SECOP valor_pagado vs facturas vs documentos
  M4  pagado por encima del valor del contrato
  M5  IBC de la planilla >= 40% de la cuota mensual
  M6  informes clonados (mismo texto entre meses o entre contratistas)
  M7  soportes reciclados (mismo archivo en contratos distintos)
  M8  contrato vencido sin pagos o sin informes
  M9  contratos simultáneos: el mismo contratista con contratos de PS que se cruzan en el tiempo
      (no es ilegal por sí mismo: es una señal para revisar dedicación)
  M14 cumplimiento por actividad (p09): obligaciones del contrato que ningún informe reporta en concreto
Cadena de la plata (el operador de pago suele ser subcontratista del intermediario)
  M10 qué contratos nombran a un operador de pago; qué operador del tablero no aparece en ningún contrato
  M11 cuadre intermediario: lo girado según sus documentos vs lo pagado y el valor del contrato
  M12 cuadre operador vs tablero: monto y beneficiarios reportados en documentos vs lo publicado
  M13 apoyos que el tablero da por pagados/confirmados sin soporte contractual ni confirmación
  M15 giro de la Nación (semillas/giros_nacion.csv): lo girado vs lo esperado según el RUD y la resolución,
      y lo girado vs lo que el tablero reporta dispersado
Lado de los beneficiarios — SIMULACIÓN con los datos sintéticos de p12/p13 (no generan alertas)
  M16 monto de cada ayuda frente al monto anunciado del programa
  M17 beneficiarios que superan el tope de mensualidades sumando todos los operadores
  M18 confirmaciones por WhatsApp: cuántas dicen «todo» y cuántas «menos» o «nada»

    python piloto_cali/p06_evaluar.py
"""

from __future__ import annotations

import csv
import re
from collections import defaultdict
from datetime import date, timedelta
from itertools import combinations
from pathlib import Path

from comun import RAIZ, SALIDAS, TEXTOS, conectar, consola_utf8, norm

HOY = date.today()
SEVERIDAD = {"M1": "media", "M2": "alta", "M3": "media", "M4": "alta", "M5": "baja", "M6": "media",
             "M7": "alta", "M8": "media", "M9": "media", "M10": "media", "M11": "alta", "M12": "alta", "M13": "alta",
             "M14": "media", "M15": "alta"}
TOPE_MESES = 3               # Res. UNGRD 0765 de 2026: apoyo de arriendo hasta por 3 meses
MAX_DISPUTA = 0.05           # M18: proporción de respuestas «menos» o «nada» que se tolera
SIM = "[simulación con datos sintéticos] "
VENTANA_SOPORTE = 5          # días alrededor de la radicación de la factura para buscar su soporte
CONCRETA = ("realizada_con_evidencia", "realizada_sin_evidencia")
INFORMES = ("informe_supervision", "informe_contratista")


def d(s):
    try:
        return date.fromisoformat(s[:10]) if s else None
    except ValueError:
        return None


def pesos(v):
    return f"${v:,.0f}".replace(",", ".") if v is not None else "—"


class Registro:
    def __init__(self, con):
        self.con = con
        self.n = defaultdict(lambda: defaultdict(int))
        self.programa_de = {}

    def __call__(self, objeto_tipo, objeto_id, regla, resultado, esperado=None, observado=None, detalle=None,
                 alerta=True):
        self.con.execute("INSERT OR REPLACE INTO verificaciones (objeto_tipo, objeto_id, regla, resultado, esperado, "
                         "observado, detalle) VALUES (?,?,?,?,?,?,?)",
                         (objeto_tipo, objeto_id, regla, resultado, str(esperado) if esperado is not None else None,
                          str(observado) if observado is not None else None, detalle))
        self.n[regla][resultado] += 1
        if resultado == "no_cumple" and alerta:
            col = {"contrato": "contrato_id", "ayuda": "ayuda_id", "programa": "programa_id"}.get(objeto_tipo)
            if col:
                self.con.execute(f"INSERT INTO alertas ({col}, tipo, severidad, estado, detalle) VALUES (?,?,?,?,?)",
                                 (objeto_id, regla, SEVERIDAD[regla], "abierta", detalle))
            else:               # p. ej. un giro: la alerta se cuelga del programa al que alimenta
                self.con.execute("INSERT INTO alertas (programa_id, tipo, severidad, estado, detalle) VALUES (?,?,?,?,?)",
                                 (self.programa_de.get(objeto_id), regla, SEVERIDAD[regla], "abierta",
                                  f"[{objeto_tipo} {objeto_id}] {detalle}"))


def claves_informe(docs):
    """Informes distintos: por cuota, o por periodo, o por documento."""
    por_cat = defaultdict(set)
    for x in docs:
        if x["categoria"] in INFORMES:
            por_cat[x["categoria"]].add(x["cuota"] or x["periodo"] or x["id_documento"])
    return por_cat


def texto_comparable(id_doc):
    p = TEXTOS / f"{id_doc}.txt"
    if not p.exists():
        return None
    t = norm(p.read_text(encoding="utf-8").partition("\n")[2])[:8000]
    t = re.sub(r"\d+", " ", t)
    t = re.sub(r"\b(ENERO|FEBRERO|MARZO|ABRIL|MAYO|JUNIO|JULIO|AGOSTO|SEPTIEMBRE|OCTUBRE|NOVIEMBRE|DICIEMBRE)\b", " ", t)
    pal = t.split()
    if len(pal) < 60:
        return None
    return {" ".join(pal[i:i + 5]) for i in range(len(pal) - 4)}


def jaccard(a, b):
    return len(a & b) / len(a | b) if a and b else 0.0


ETAPAS_GIRO = ("ejecucion", "cierre")


def girado_en_ejecucion(ds: list, ext: dict) -> float:
    """Suma de «monto dispersado» que reportan los documentos de ejecución o cierre de un contrato.

    Los documentos previos (propuesta, estudios, análisis) traen lo que se planea entregar, no lo girado.
    El mismo archivo cargado dos veces cuenta una vez."""
    vistos, total = set(), 0.0
    for x in ds:
        v = ext.get(x["id_documento"], {}).get("monto_dispersado", {}).get("valor_num")
        if not v or x.get("etapa") not in ETAPAS_GIRO:
            continue
        llave = (x.get("sha256") or x.get("nombre_archivo"), v)
        if llave not in vistos:
            vistos.add(llave)
            total += v
    return total


def main() -> None:
    consola_utf8()
    con = conectar()
    con.execute("DELETE FROM verificaciones")
    con.execute("DELETE FROM alertas WHERE estado = 'abierta' AND tipo LIKE 'M%'")
    reg = Registro(con)

    contratos = {r["id_contrato"]: dict(r) for r in con.execute("SELECT * FROM contratos")}
    docs = defaultdict(list)
    for r in con.execute("SELECT * FROM documentos WHERE contrato_id IS NOT NULL"):
        docs[r["contrato_id"]].append(dict(r))
    ext = defaultdict(dict)
    for r in con.execute("SELECT * FROM extracciones"):
        ext[r["id_documento"]][r["campo"]] = dict(r)
    pagos = defaultdict(list)
    for r in con.execute("SELECT * FROM pagos"):
        pagos[r["contrato_id"]].append(dict(r))
    otros = defaultdict(list)
    for r in con.execute("SELECT * FROM otros_contratos"):
        otros[r["documento_contratista"]].append(dict(r))
    actividades = defaultdict(lambda: defaultdict(list))     # contrato → n de obligación → resultados en cada informe
    informes_act = defaultdict(set)
    for r in con.execute("SELECT contrato_id, id_documento, n, resultado FROM actividades_informe"):
        informes_act[r["contrato_id"]].add(r["id_documento"])
        if r["n"] > 0:
            actividades[r["contrato_id"]][r["n"]].append(r["resultado"])

    # ---------------- M7 (necesita mirar todos los contratos a la vez)
    ejec = ("informe_supervision", "informe_contratista", "cuenta_cobro", "seguridad_social", "orden_pago")
    por_huella = defaultdict(set)
    for cid, ds in docs.items():
        for x in ds:
            if x["categoria"] in ejec:
                if x["sha256"]:
                    por_huella[("sha", x["sha256"])].add(cid)
                if x["tamano"] and x["tamano"] > 20_000:
                    por_huella[("meta", norm(x["nombre_archivo"]), x["tamano"])].add(cid)
    reciclados = defaultdict(set)
    for k, cids in por_huella.items():
        if len(cids) > 1:
            for c in cids:
                reciclados[c] |= cids - {c}

    # ---------------- M6 (textos de informes)
    shingles = {}
    for cid, ds in docs.items():
        for x in ds:
            if x["categoria"] in INFORMES and x["ruta_local"]:
                s = texto_comparable(x["id_documento"])
                if s:
                    shingles[x["id_documento"]] = (cid, x["categoria"], x["cuota"] or x["periodo"], s)
    clon_interno, clon_externo = defaultdict(list), defaultdict(list)
    ids = list(shingles)
    for a, b in combinations(ids, 2):
        ca, cata, ka, sa = shingles[a]
        cb, catb, kb, sb = shingles[b]
        if ca == cb:
            if ka != kb and jaccard(sa, sb) >= 0.95:
                clon_interno[ca].append((a, b))
        elif cata == catb == "informe_contratista" and \
                contratos[ca]["documento_contratista"] != contratos[cb]["documento_contratista"]:
            j = jaccard(sa, sb)
            if j >= 0.90:
                clon_externo[ca].append((b, cb, round(j, 2)))
                clon_externo[cb].append((a, ca, round(j, 2)))

    # ---------------- por contrato
    for cid, c in contratos.items():
        ds = docs.get(cid, [])
        ini, fin = d(c["fecha_inicio"]), d(c["fecha_fin"])
        es_ps = (c["tipo_contrato"] or "").startswith("Prestaci")
        claves = claves_informe(ds)
        n_inf = max((len(v) for v in claves.values()), default=0)
        n_sup = len(claves.get("informe_supervision", ())) or len(claves.get("informe_contratista", ()))
        pg_validos = [p for p in pagos.get(cid, []) if not (p["estado"] or "").lower().startswith("rechaz")
                      and p["numero_factura"] not in (None, "No definido") and p["fecha_factura"]]
        pagado_secop = c["valor_pagado"] or 0
        pagado_facturas = sum(p["valor_total"] or 0 for p in pg_validos if p["pago_confirmado"] or p["estado"] == "Pagado")

        # M1
        if not ini or ini > HOY:
            reg("contrato", cid, "M1", "sin_info" if not ini else "no_aplica")
        else:
            meses = ((min(HOY, fin) if fin else HOY) - ini).days // 30
            esperado = max(0, meses - 1)
            if esperado == 0:
                reg("contrato", cid, "M1", "no_aplica", 0, n_inf)
            else:
                reg("contrato", cid, "M1", "cumple" if n_inf >= esperado else "no_cumple", esperado, n_inf,
                    None if n_inf >= esperado else f"{meses} meses de ejecución y {n_inf} informes cargados (se esperan al menos {esperado})")

        # M2
        tiene_ejec = any(x["categoria"] in ejec for x in ds)
        n_pagos = len(pg_validos) or (1 if pagado_secop > 0 else 0)
        if n_pagos == 0:
            reg("contrato", cid, "M2", "no_aplica")
        elif not tiene_ejec:
            reg("contrato", cid, "M2", "sin_info", n_pagos, None,
                f"{n_pagos} pagos registrados y SECOP no publica ningún documento de ejecución del contrato")
        elif pg_validos and all(p.get("fecha_entrega") for p in pg_validos):
            cargas = [d(x["fecha_carga"]) for x in ds if x["categoria"] in ejec and x["fecha_carga"]]
            sin = [p for p in pg_validos
                   if not any(f and abs((f - d(p["fecha_entrega"])).days) <= VENTANA_SOPORTE for f in cargas)]
            reg("contrato", cid, "M2", "no_cumple" if sin else "cumple", len(pg_validos), len(pg_validos) - len(sin),
                None if not sin else f"{len(sin)} de {len(pg_validos)} facturas sin soporte de ejecución cargado a "
                f"±{VENTANA_SOPORTE} días de su radicación: " + ", ".join(
                    f"{p['numero_factura']} ({p['fecha_entrega']}, {pesos(p['valor_total'])})" for p in sin[:5]))
        else:
            ok = n_sup >= n_pagos
            reg("contrato", cid, "M2", "cumple" if ok else "no_cumple", n_pagos, n_sup,
                None if ok else f"{n_pagos} pagos registrados y {n_sup} informes de supervisión")

        # M3
        vals_doc = {}
        for x in ds:
            e = ext.get(x["id_documento"], {}).get("valor_pago")
            # un "valor a pagar" mayor que todo el contrato es el valor del contrato mal leído: no se usa
            if e and x["categoria"] in ("cuenta_cobro", "orden_pago", "informe_supervision") \
                    and not (c["valor"] and e["valor_num"] and e["valor_num"] > c["valor"] * 1.01):
                k = x["cuota"] or x["periodo"] or x["id_documento"]
                vals_doc[k] = max(vals_doc.get(k, 0), e["valor_num"])
        pagado_docs = sum(vals_doc.values())
        cifras = {"SECOP valor_pagado": pagado_secop, "facturas pagadas": pagado_facturas, "documentos": pagado_docs}
        positivas = {k: v for k, v in cifras.items() if v and v > 0}
        if len(positivas) < 2:
            reg("contrato", cid, "M3", "sin_info", None, "; ".join(f"{k} {pesos(v)}" for k, v in cifras.items()))
        else:
            mx, mn = max(positivas.values()), min(positivas.values())
            ok = mx / mn - 1 <= 0.05
            reg("contrato", cid, "M3", "cumple" if ok else "no_cumple", "diferencia <= 5%",
                "; ".join(f"{k} {pesos(v)}" for k, v in cifras.items()),
                None if ok else "Las cifras de lo pagado no cuadran: " + "; ".join(f"{k} {pesos(v)}" for k, v in positivas.items()))

        # M4
        adiciones = sum(ext.get(x["id_documento"], {}).get("valor_adicion", {}).get("valor_num") or 0 for x in ds)
        pagado_max = max(pagado_secop, pagado_facturas, c["valor_facturado"] or 0)
        if pagado_max == 0 or not c["valor"]:
            reg("contrato", cid, "M4", "no_aplica")
        else:
            ok = pagado_max <= c["valor"] * 1.01
            reg("contrato", cid, "M4", "cumple" if ok else "no_cumple", pesos(c["valor"]), pesos(pagado_max),
                None if ok else f"Pagado/facturado {pesos(pagado_max)} supera el valor {pesos(c['valor'])}"
                                f" (adiciones encontradas en documentos: {pesos(adiciones)})")

        # M5
        ibcs = [ext[x["id_documento"]]["ibc"]["valor_num"] for x in ds
                if "ibc" in ext.get(x["id_documento"], {}) and ext[x["id_documento"]]["ibc"]["valor_num"]]
        if not es_ps:
            reg("contrato", cid, "M5", "no_aplica")
        elif not ibcs or not ini or not fin or not c["valor"]:
            reg("contrato", cid, "M5", "sin_info")
        else:
            cuota = c["valor"] / max(1, round((fin - ini).days / 30))
            ok = min(ibcs) >= 0.4 * cuota * 0.95
            reg("contrato", cid, "M5", "cumple" if ok else "no_cumple", pesos(0.4 * cuota), pesos(min(ibcs)),
                None if ok else f"IBC {pesos(min(ibcs))} por debajo del 40% de la cuota mensual ({pesos(cuota)})")

        # M6
        n_txt = sum(1 for x in ds if x["id_documento"] in shingles)
        if clon_interno.get(cid) or clon_externo.get(cid):
            det = []
            if clon_interno.get(cid):
                det.append(f"{len(clon_interno[cid])} pares de informes casi idénticos entre periodos")
            if clon_externo.get(cid):
                otros_c = sorted({x[1] for x in clon_externo[cid]})
                det.append(f"informe casi idéntico al de otros contratistas: {', '.join(otros_c[:5])}")
            reg("contrato", cid, "M6", "no_cumple", "informes propios por periodo", n_txt, "; ".join(det))
        else:
            reg("contrato", cid, "M6", "cumple" if n_txt >= 1 else "sin_info", None, n_txt)

        # M7
        if reciclados.get(cid):
            reg("contrato", cid, "M7", "no_cumple", None, len(reciclados[cid]),
                "Soportes de ejecución idénticos a los de: " + ", ".join(sorted(reciclados[cid])[:6]))
        else:
            reg("contrato", cid, "M7", "cumple" if tiene_ejec else "sin_info")

        # M8
        if fin and fin < HOY - timedelta(days=15):
            if pagado_secop == 0 and not pg_validos and not cid.startswith("S1."):     # SECOP I no publica pagos
                reg("contrato", cid, "M8", "no_cumple", "pagos registrados", 0,
                    f"Terminó el {fin} y SECOP no registra pagos")
            elif n_inf == 0:
                reg("contrato", cid, "M8", "no_cumple", "informes", 0, f"Terminó el {fin} sin informes cargados")
            else:
                reg("contrato", cid, "M8", "cumple")
        else:
            reg("contrato", cid, "M8", "no_aplica")

        # M9
        if not es_ps or not (c["documento_contratista"] or "").isdigit() or not ini or not fin:
            reg("contrato", cid, "M9", "no_aplica")          # sin documento ("No Definido") no hay con quién cruzar
        else:
            cruces = []
            for o in otros.get(c["documento_contratista"], []):
                if o["id_contrato"] == cid or not (o["tipo_contrato"] or "").startswith("Prestaci"):
                    continue
                oi, of = d(o["fecha_inicio"]), d(o["fecha_fin"])
                if oi and of and (min(fin, of) - max(ini, oi)).days > 15:
                    cruces.append(f"{o['id_contrato']} ({o['entidad']}, {oi}→{of})")
            reg("contrato", cid, "M9", "no_cumple" if cruces else "cumple", 0, len(cruces),
                ("Contratos de prestación de servicios simultáneos: " + "; ".join(cruces[:5])) if cruces else None)

        # M14: cumplimiento por actividad según los informes
        obl = actividades.get(cid, {})
        juzg = {n: [r for r in rs if r in CONCRETA or r in ("generica", "no_reporta")] for n, rs in obl.items()}
        juzg = {n: rs for n, rs in juzg.items() if rs}
        n_informes = len(informes_act.get(cid, ()))
        if not n_informes:
            reg("contrato", cid, "M14", "no_aplica")
        elif not juzg:
            reg("contrato", cid, "M14", "sin_info", None, None,
                f"{n_informes} informes leídos sin obligaciones que se puedan juzgar")
        else:
            nunca = sorted(n for n, rs in juzg.items() if not any(r in CONCRETA for r in rs))
            total = sum(len(rs) for rs in juzg.values())
            concretas = sum(1 for rs in juzg.values() for r in rs if r in CONCRETA)
            pct = concretas / total
            mal = bool(nunca) and (n_informes >= 2 or pct < 0.5)
            reg("contrato", cid, "M14", "no_cumple" if mal else "cumple", f"{len(juzg)} obligaciones",
                f"{len(juzg) - len(nunca)} reportadas en concreto ({pct:.0%} de los reportes)",
                None if not mal else f"Obligaciones {', '.join(map(str, nunca[:8]))} nunca reportadas en concreto "
                f"en {n_informes} informes (sólo texto genérico o sin reporte)")

        # M10 / M11 (sólo contratos que canalizan apoyos o interadministrativos)
        canal = c["canaliza_apoyos"] or "nteradministrativ" in (c["justificacion_modalidad"] or "")
        if canal:
            descargados = sum(1 for x in ds if x["ruta_local"])
            if c["operador_mencionado"]:
                reg("contrato", cid, "M10", "cumple", None, c["operador_mencionado"])
            else:
                reg("contrato", cid, "M10", "sin_info", "operador nombrado", None,
                    f"Ningún operador de pago nombrado en {descargados} documentos descargados")
            disp = girado_en_ejecucion(ds, ext)
            if disp == 0:
                reg("contrato", cid, "M11", "sin_info", pesos(c["valor"]), None,
                    "Los documentos no reportan montos girados")
            else:
                problemas = []
                if c["valor"] and disp > c["valor"] * 1.01:
                    problemas.append(f"girado {pesos(disp)} supera el valor del contrato {pesos(c['valor'])}")
                if pagado_secop > 0 and abs(disp - pagado_secop) / pagado_secop > 0.10:
                    problemas.append(f"girado {pesos(disp)} vs pagado SECOP {pesos(pagado_secop)}")
                reg("contrato", cid, "M11", "no_cumple" if problemas else "cumple", pesos(c["valor"]), pesos(disp),
                    "; ".join(problemas) or None)

    # ---------------- M10 / M12 / M13 por operador del tablero
    # Una ayuda agregada por programa y canal de pago (el tablero de Cali publica el arriendo por operador).
    por_canal = [dict(r) for r in con.execute("SELECT * FROM ayudas WHERE es_agregada = 1 AND canal IS NOT NULL")]
    alcance, enlaces = {}, defaultdict(dict)                    # enlaces[contrato][programa] = relación
    if con.execute("SELECT 1 FROM sqlite_master WHERE name = 'contrato_alcance'").fetchone():
        alcance = {r["contrato_id"]: r["alcance"] for r in con.execute("SELECT * FROM contrato_alcance")}
    if con.execute("SELECT 1 FROM sqlite_master WHERE name = 'contrato_programa'").fetchone():
        for r in con.execute("SELECT * FROM contrato_programa"):
            enlaces[r["contrato_id"]][r["programa_id"]] = r["relacion"]
    for a in por_canal:
        prog, op = a["programa_id"], a["canal"]
        # Un contrato soporta al programa si lo ejecuta (p11b) y nombra al operador, o si el operador es el contratista.
        def es_operador(c):
            return norm(op).replace(" ", "") in norm(c["contratista"] or "").replace(" ", "")
        nombran = [cid for cid, c in contratos.items() if op in (c["operador_mencionado"] or "").split(",") or es_operador(c)]
        cids = [cid for cid in nombran if enlaces[cid].get(prog) in ("ejecuta", "constituye")]
        fuera = [cid for cid in nombran if "otro_territorio" in enlaces[cid].values()]
        otros = [cid for cid in nombran if enlaces[cid] and prog not in enlaces[cid] and cid not in fuera]
        quiza = [cid for cid in nombran if not enlaces[cid] and alcance.get(cid, "dudoso") in ("apoyo_afectados_sismo", "dudoso")]
        if not alcance:                       # sin el paso de alcance: la regla vieja (cualquier contrato que lo nombre)
            cids, otros, quiza, fuera = nombran, [], [], []
        base = (f"El tablero reporta {a['n_beneficiarios']:,} registros por {pesos(a['monto'])} vía {op}")
        if cids:
            reg("ayuda", a["id"], "M10", "cumple", None, ", ".join(cids))
        elif quiza:
            reg("ayuda", a["id"], "M10", "sin_info", "contrato que canalice al operador", ", ".join(quiza),
                f"{base}; {len(quiza)} contrato(s) nombran a {op} pero no se sabe si son de este programa")
        else:
            reg("ayuda", a["id"], "M10", "no_cumple", "contrato que canalice al operador", 0,
                f"{base}, pero ningún contrato público revisado de este programa nombra a {op}"
                + (f" (lo nombran contratos de otros programas: {', '.join(otros)})" if otros else "")
                + (f". Otros territorios sí publicaron su contrato con {op}: {', '.join(fuera)}" if fuera else ""))
        # M12: lo que dicen los documentos que nombran al operador
        disp = n_b = 0
        for cid in cids:
            disp += girado_en_ejecucion([x for x in docs.get(cid, []) if op in (
                ext.get(x["id_documento"], {}).get("operador", {}).get("valor_txt") or "")], ext)
            for x in docs.get(cid, []):
                e = ext.get(x["id_documento"], {})
                if op in (e.get("operador", {}).get("valor_txt") or ""):
                    n_b = max(n_b, e.get("n_beneficiarios", {}).get("valor_num") or 0)
        if not disp and not n_b:
            reg("ayuda", a["id"], "M12", "sin_info", f"{pesos(a['monto'])} / {a['n_beneficiarios']:,}", None,
                "No hay documentos con montos o beneficiarios del operador para cuadrar")
        else:
            dif_m = abs(disp - a["monto"]) / a["monto"] if disp else None
            dif_n = abs(n_b - a["n_beneficiarios"]) / a["n_beneficiarios"] if n_b else None
            ok = all(x is None or x <= 0.05 for x in (dif_m, dif_n))
            reg("ayuda", a["id"], "M12", "cumple" if ok else "no_cumple",
                f"{pesos(a['monto'])} / {a['n_beneficiarios']:,}", f"{pesos(disp)} / {int(n_b):,}",
                None if ok else "Documentos y tablero no cuadran en monto o beneficiarios")
        # M13
        n_conf = con.execute("SELECT count(*) FROM confirmaciones c JOIN ayudas a ON a.id = c.ayuda_id "
                             "WHERE a.programa_id = ? AND a.fuente <> 'sintetico'", (prog,)).fetchone()[0]
        if a["estado_fuente"] in ("PAGADO", "CONFIRMADA"):
            if not cids and not n_conf:
                reg("ayuda", a["id"], "M13", "no_cumple", "soporte contractual o confirmaciones", 0,
                    f"Reportado como {a['estado_fuente']} ({pesos(a['monto'])}) sin contrato público que lo soporte "
                    f"ni confirmaciones de beneficiarios")
            elif not n_conf:
                reg("ayuda", a["id"], "M13", "sin_info", "confirmaciones", 0, "Hay soporte contractual, faltan confirmaciones")
            else:
                reg("ayuda", a["id"], "M13", "cumple", None, n_conf)

    # ---------------- M16-M18: lado de los beneficiarios, sobre los datos sintéticos (sin alertas)
    if con.execute("SELECT 1 FROM sqlite_master WHERE name = 'sint_ayudas'").fetchone():
        for r in con.execute("""SELECT a.programa_id, count(*) n, sum(abs(a.monto - s.monto_anunciado) > 1) distintos,
                                       sum(a.monto) entregado, sum(s.monto_anunciado) anunciado
                                FROM ayudas a JOIN sint_ayudas s ON s.ayuda_id = a.id
                                WHERE a.fuente = 'sintetico' AND s.monto_anunciado IS NOT NULL GROUP BY 1"""):
            reg("programa", r["programa_id"], "M16", "no_cumple" if r["distintos"] else "cumple", pesos(r["anunciado"]),
                pesos(r["entregado"]), SIM + f"{r['distintos']:,} de {r['n']:,} ayudas con monto distinto al anunciado",
                alerta=False)
        for r in con.execute("""WITH t AS (SELECT a.id_protegido, sum(s.meses) meses FROM ayudas a
                                           JOIN sint_ayudas s ON s.ayuda_id = a.id
                                           WHERE a.fuente = 'sintetico' AND s.meses IS NOT NULL GROUP BY 1)
                                SELECT a.programa_id, count(DISTINCT a.id_protegido) n,
                                       count(DISTINCT CASE WHEN t.meses > ? THEN a.id_protegido END) pasan
                                FROM ayudas a JOIN sint_ayudas s ON s.ayuda_id = a.id AND s.meses IS NOT NULL
                                JOIN t ON t.id_protegido = a.id_protegido WHERE a.fuente = 'sintetico' GROUP BY 1""",
                             (TOPE_MESES,)):
            reg("programa", r["programa_id"], "M17", "no_cumple" if r["pasan"] else "cumple", f"hasta {TOPE_MESES} mensualidades",
                r["pasan"], SIM + f"{r['pasan']:,} de {r['n']:,} beneficiarios superan {TOPE_MESES} mensualidades "
                "sumando todos los operadores", alerta=False)
        for r in con.execute("""SELECT a.programa_id, count(*) n, sum(c.respuesta = 'todo') todo,
                                       sum(c.respuesta = 'menos') menos, sum(c.respuesta = 'nada') nada
                                FROM confirmaciones c JOIN ayudas a ON a.id = c.ayuda_id
                                WHERE a.fuente = 'sintetico' GROUP BY 1"""):
            disputa = (r["menos"] + r["nada"]) / r["n"]
            reg("programa", r["programa_id"], "M18", "no_cumple" if disputa > MAX_DISPUTA else "cumple",
                f"«menos» o «nada» <= {MAX_DISPUTA:.0%}", f"{disputa:.0%} de {r['n']:,}",
                SIM + f"{r['todo']:,} dicen que recibieron todo, {r['menos']:,} menos y {r['nada']:,} nada", alerta=False)

    # ---------------- M15: giros de la Nación
    ruta_giros = RAIZ / "semillas" / "giros_nacion.csv"
    for g in (csv.DictReader(ruta_giros.open(encoding="utf-8-sig")) if ruta_giros.exists() else []):
        if not g.get("apoyo_mensual"):
            continue
        girado = float(g["monto"])
        rud = con.execute("""SELECT fecha_corte, viv_destruidas, viv_nohabitables FROM rud_municipio
                             WHERE divipola = ? ORDER BY fecha_corte DESC LIMIT 1""", (g["divipola"],)).fetchone()
        progs = [x for x in g["programas_destino"].split("|") if x]
        disp = con.execute(f"""SELECT sum(monto), sum(n_beneficiarios), max(fecha) FROM ayudas WHERE es_agregada = 1
                               AND programa_id IN ({','.join('?' * len(progs))})""", progs).fetchone() if progs else None
        gid = f"{g['origen_id']}>{g['destino_id']}"
        reg.programa_de[gid + ":esperado"] = reg.programa_de[gid + ":dispersado"] = progs[0] if progs else None
        if rud:
            hogares = (rud["viv_destruidas"] or 0) + (rud["viv_nohabitables"] or 0)
            esperado = hogares * float(g["apoyo_mensual"]) * int(g["meses"])
            dif = girado / esperado - 1 if esperado else None
            ok = dif is not None and abs(dif) <= 0.10
            reg("giro", gid + ":esperado", "M15", "cumple" if ok else "no_cumple", pesos(esperado), pesos(girado),
                f"Esperado (estimación) = {hogares:,} viviendas destruidas o no habitables en el RUD ({rud['fecha_corte']}) "
                f"× {pesos(float(g['apoyo_mensual']))} × {g['meses']} meses; girado según {g['norma']} / prensa "
                f"({g['fecha_corte']}): diferencia {dif:+.0%}. El RUD cuenta viviendas, no jefes de hogar.")
        else:
            reg("giro", gid + ":esperado", "M15", "sin_info", None, pesos(girado), "Sin RUD del municipio para estimar lo esperado")
        if disp and disp[0]:
            falta = girado - disp[0]
            ok = falta <= girado * 0.05
            reg("giro", gid + ":dispersado", "M15", "cumple" if ok else "no_cumple", pesos(girado), pesos(disp[0]),
                f"Girado por la Nación {pesos(girado)} (corte {g['fecha_corte']}); el tablero reporta dispersado "
                f"{pesos(disp[0])} en {int(disp[1] or 0):,} pagos (corte {disp[2]}): {pesos(falta)} sin dispersión reportada "
                f"({falta / girado:.0%}). Las fechas de corte son distintas.")
        else:
            reg("giro", gid + ":dispersado", "M15", "sin_info", pesos(girado), None, "Sin dato de dispersión en el tablero")
    con.commit()

    # ---------------- salidas
    resumen = []
    print(f"{'medida':6s} {'cumple':>8s} {'no_cumple':>10s} {'sin_info':>9s} {'no_aplica':>10s}")
    for regla in sorted(reg.n, key=lambda r: int(r[1:])):
        c = reg.n[regla]
        print(f"{regla:6s} {c['cumple']:8d} {c['no_cumple']:10d} {c['sin_info']:9d} {c['no_aplica']:10d}")
        resumen.append({"regla": regla, **{k: c[k] for k in ("cumple", "no_cumple", "sin_info", "no_aplica")}})
    escribir_csv(SALIDAS / "resumen_medidas.csv", resumen)
    escribir_csv(SALIDAS / "verificaciones.csv", [dict(r) for r in con.execute("""
        SELECT v.*, c.referencia, c.contratista, c.valor, c.valor_pagado, e.nombre AS entidad
        FROM verificaciones v
        LEFT JOIN contratos c ON v.objeto_tipo = 'contrato' AND c.id_contrato = v.objeto_id
        LEFT JOIN entidades e ON e.id = c.entidad_id ORDER BY v.regla, v.resultado""")])
    escribir_csv(SALIDAS / "alertas.csv", [dict(r) for r in con.execute("SELECT * FROM alertas ORDER BY severidad, tipo")])
    print(f"Salidas en {SALIDAS}")


def escribir_csv(ruta: Path, filas: list[dict]) -> None:
    if not filas:
        return
    with open(ruta, "w", newline="", encoding="utf-8-sig") as f:
        w = csv.DictWriter(f, fieldnames=list(filas[0]))
        w.writeheader()
        w.writerows(filas)


if __name__ == "__main__":
    main()
