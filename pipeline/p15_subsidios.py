"""
Paso 15. Una fila por programa de subsidio o apoyo: hasta dónde se puede seguir la plata.

Para cada programa público recorre la cadena completa y dice en qué eslabón hay evidencia pública:

  anuncio → norma → presupuesto (BPIN) → giro de la Nación → contrato → ejecución documentada →
  pagos → entrega reportada → confirmación de beneficiarios

Cada eslabón queda en «sí», «no», «parcial», «no aplica» o «pendiente», y la columna `falta` explica cada vacío
(no existe el dato, no se publica, no aplica a ese tipo de apoyo, o depende del canal con beneficiarios).

Programas: el catálogo anunciado (p11) más las líneas de apoyo que sólo aparecen por un contrato o un BPIN (p11b).
Los programas financiados con plata privada (donaciones) quedan fuera: el piloto sigue recursos públicos (se ven
aparte, como sector privado). Cada programa queda con su foco: reactivación de negocios (el núcleo del reto) u otro
apoyo a damnificados (vivienda, arriendo, alimentos, alojamiento).

Salidas: tabla `subsidio_resumen` y datos/salidas/subsidios.csv, subsidios_contratos.csv

    python piloto_cali/p15_subsidios.py
"""

from __future__ import annotations

import csv
import json
import re
from collections import defaultdict

from comun import RAIZ, SALIDAS, conectar, consola_utf8, norm

PASOS = ["anuncio", "norma", "asignación", "presupuesto", "compromiso", "giro", "contrato", "ejecución", "pagos", "entrega", "confirmación"]
EJECUTAN = ("ejecuta", "constituye")

# El Fondo Milagro es un patrimonio autónomo de derecho privado: lo que contrata y paga no pasa por SECOP.
# Evidencia: contrato de fiducia 6.001-2026 (SECOP II CO1.PCCNTR.10037221) y Decreto Legislativo 1379 de 2026.
FIDUCIA_MILAGRO = "CO1.PCCNTR.10037221"
POR_QUE_MILAGRO = ("el Fondo Milagro es un patrimonio autónomo de derecho privado (Decreto Legislativo 1379 de 2026; fiducia "
                   "6.001-2026 con Fiducoldex, SECOP II CO1.PCCNTR.10037221): sus contratos derivados siguen un manual de "
                   "contratación propio que no está publicado y no van a SECOP, y sus pagos los hace el Tesoro (DGCPTN) directo "
                   "al beneficiario por SIIF Nación. Su sitio (fondomilagro.co) no publica información todavía (revisado el "
                   "12 de diciembre de 2026)")

# Foco del reto: apoyos para reactivar la economía (negocios, comerciantes) frente a otros apoyos a damnificados
RX_NEGOCIO = re.compile(r"negocio|comerci|emprend|empresa|mipyme|unidades? productiva|capital semilla|cr[eé]dito|reactivaci|"
                        r"productiv|n[oó]mina|turismo", re.I)
RX_HOGAR = re.compile(r"vivienda|arriendo|arrendamiento|aliment|comedor|\bkits?\b|alojamiento|hogar|personas mayores|cesantes", re.I)


def foco_de(p: dict, tipo: str) -> tuple[str, str]:
    unidad = p.get("unidad_beneficiaria") or ""
    texto = " ".join(str(p.get(k) or "") for k in ("nombre", "tipo_apoyo")) + " " + (tipo or "")
    if unidad == "negocio":
        return "reactivacion_negocios", "la unidad beneficiaria es el negocio"
    if unidad in ("hogar", "persona"):
        return "apoyo_hogares", f"la unidad beneficiaria es {'el hogar' if unidad == 'hogar' else 'la persona'}"
    if RX_NEGOCIO.search(texto) and not RX_HOGAR.search(texto):
        return "reactivacion_negocios", "el nombre o el tipo de apoyo habla de negocios, crédito o reactivación"
    if RX_HOGAR.search(texto):
        return "apoyo_hogares", "el nombre o el tipo de apoyo habla de vivienda, arriendo, alimentos o alojamiento"
    return "otro", "no se puede saber por el nombre ni por la unidad beneficiaria"


def hoteles_tablero() -> dict | None:
    """Hoja HOTELES del tablero de Cali: personas alojadas por hotel (acumulado)."""
    ruta = RAIZ / "datos" / "crudos" / "cali" / "hoteles.json"
    if not ruta.exists():
        return None
    d = json.loads(ruta.read_text(encoding="utf-8"))["data"]
    return {"corte": d.get("corteTexto") or d.get("corte"), "historico": d.get("historico") or []}


def sin_hotel(nombre: str) -> str:
    return re.sub(r"^hotel\s+", "", norm(nombre).lower()).strip()


NACIONAL = re.compile(r"nacional|todo el pa[ií]s|zonas? afectadas?|regiones afectadas|municipios con afectaci|"
                      r"\b1[56] departamentos|departamentos afectados", re.I)


AMBIGUOS = {"COLOMBIA", "BOLIVAR", "SUCRE", "CALDAS", "CORDOBA", "TOLIMA", "CAQUETA", "HUILA", "SANTANDER", "CHOCO",
            "NARINO", "CAUCA", "ANTIOQUIA", "RISARALDA", "QUINDIO", "CUNDINAMARCA", "LA UNION", "LA CUMBRE", "ARGELIA"}


def territorio_de(con, p: dict, munis: dict, deptos: dict) -> tuple[str | None, str | None]:
    """(municipios, departamentos) donde aplica un programa. Del catálogo: lo que nombra su territorio, cruzado con los
    municipios del RUD (`munis`: municipio → [(departamento, familias)], el más afectado primero); de una línea hallada
    por contrato: el municipio de sus contratos."""
    if p.get("origen") == "catalogo":
        texto = " ".join(str(p.get(k) or "") for k in ("municipio", "territorios", "nombre"))
        t = norm(texto)
        ds = set()
        for k in sorted(deptos, key=len, reverse=True):          # «VALLE DEL CAUCA» antes que «CAUCA»
            if re.search(rf"\b{re.escape(k)}\b", t):
                ds.add(deptos[k])
                t = re.sub(rf"\b{re.escape(k)}\b", " ", t)
        ms = {}
        for k, opciones in munis.items():
            if len(k) < 4 or k in AMBIGUOS or not re.search(rf"\b{re.escape(k)}\b", t):
                continue
            nombrado = [d for d, _ in opciones if d in ds]
            ms[k] = nombrado[0] if nombrado else opciones[0][0]
        ds |= set(ms.values())
        if not ms and NACIONAL.search(texto) and len(ds) != 1:
            return None, "nacional"
        return ("; ".join(sorted(m.title() for m in ms)) or None), ("; ".join(sorted(ds)) or None)
    q = con.execute("""SELECT DISTINCT c.municipio, c.departamento FROM contrato_programa cp JOIN contratos c ON c.id_contrato = cp.contrato_id
                       WHERE cp.programa_id = ? AND cp.relacion IN ('ejecuta','constituye')""", (p["programa_id"],)).fetchall()
    ms = sorted({r[0] for r in q if r[0] and r[0] != "No Definido"})
    ds = sorted({r[1] for r in q if r[1] and r[1] != "No Definido"})
    return ("; ".join(ms) or p.get("municipio")), ("; ".join(ds) or None)


def main() -> None:
    consola_utf8()
    con = conectar()
    hay = {r[0] for r in con.execute("SELECT name FROM sqlite_master")}
    if "programa_atributos" not in hay or "contrato_programa" not in hay:
        raise SystemExit("Faltan el catálogo de programas (p11_programas.py) o el alcance (p11b_alcance.py)")

    # ---------------- programas: catálogo + líneas derivadas, sin plata privada
    programas = []
    privados = 0
    for r in con.execute("SELECT * FROM programa_atributos"):
        p = dict(r)
        if p["programa_id"].startswith("privado_"):
            privados += 1
            continue
        programas.append({"programa_id": p["programa_id"], "nombre": p["nombre"], "origen": "catalogo", "entidad": p["entidad"],
                          "en_cali": p["nombra_cali"], "tipo_apoyo": p.get("tipo_apoyo_cat") or p.get("tipo_apoyo"),
                          "unidad_beneficiaria": p.get("unidad_beneficiaria"), "operador": p.get("operador"),
                          "monto_anunciado": p.get("monto_programa"), "norma": p.get("norma"), "bpin": p.get("bpin"),
                          "fuente_url": p.get("url_fuente"), "municipio": p.get("municipio"),
                          "territorios": p.get("territorios_norm")})
    for r in con.execute("SELECT * FROM programa_derivado"):
        d = dict(r)
        programas.append({"programa_id": d["programa_id"], "nombre": d["nombre"], "origen": "derivado_" + d["origen"],
                          "entidad": d["entidad"], "en_cali": d["en_cali"], "tipo_apoyo": d["tipo_apoyo"],
                          "unidad_beneficiaria": None, "operador": None, "monto_anunciado": d["monto_anunciado"],
                          "norma": d["norma"], "bpin": d["bpin"], "fuente_url": d["fuente_url"], "motivo": d["motivo"],
                          "municipio": d.get("municipio")})

    # ---------------- evidencia por contrato
    contratos = defaultdict(list)
    for r in con.execute("""
            SELECT cp.programa_id, cp.relacion, cp.fuente AS enlace_fuente, cp.evidencia, c.id_contrato, c.contratista,
                   e.nombre AS entidad, c.valor, c.valor_pagado, c.estado, c.fecha_firma, c.origen, c.objeto, c.url_proceso,
                   a.alcance, a.probabilidad,
                   (SELECT count(*) FROM pagos p WHERE p.contrato_id = c.id_contrato) AS n_facturas,
                   (SELECT count(*) FROM documentos d WHERE d.contrato_id = c.id_contrato) AS n_docs,
                   (SELECT count(*) FROM documentos d WHERE d.contrato_id = c.id_contrato AND d.etapa IN ('ejecucion', 'cierre')) AS n_docs_ejecucion,
                   (SELECT max(x.valor_num) FROM extracciones x JOIN documentos d ON d.id_documento = x.id_documento
                     WHERE d.contrato_id = c.id_contrato AND x.campo = 'n_beneficiarios' AND d.etapa IN ('ejecucion', 'cierre')) AS beneficiarios_en_docs
            FROM contrato_programa cp JOIN contratos c ON c.id_contrato = cp.contrato_id
            LEFT JOIN entidades e ON e.id = c.entidad_id LEFT JOIN contrato_alcance a ON a.contrato_id = c.id_contrato
            ORDER BY c.valor DESC"""):
        contratos[r["programa_id"]].append(dict(r))

    giros = defaultdict(float)
    ruta = RAIZ / "semillas" / "giros_nacion.csv"
    for g in (csv.DictReader(ruta.open(encoding="utf-8-sig")) if ruta.exists() else []):
        for prog in filter(None, g["programas_destino"].split("|")):
            giros[prog] += float(g["monto"])
    dispersado = {r[0]: (r[1], r[2]) for r in con.execute(
        "SELECT programa_id, sum(monto), sum(n_beneficiarios) FROM ayudas WHERE es_agregada = 1 GROUP BY 1")}
    brecha = {r[0]: r[1] for r in con.execute(
        """SELECT a.programa_id, sum(f.monto) FROM flujos f JOIN ayudas a ON f.evidencia_tipo = 'ayuda' AND a.id = f.evidencia_id
           WHERE f.tipo = 'brecha_sin_contrato' GROUP BY 1""")}
    confirmaciones = {r[0]: r[1] for r in con.execute(
        """SELECT a.programa_id, count(*) FROM confirmaciones c JOIN ayudas a ON a.id = c.ayuda_id
           WHERE a.fuente <> 'sintetico' GROUP BY 1""")}
    proyecto = {r["bpin"]: dict(r) for r in con.execute("SELECT * FROM proyectos WHERE bpin IS NOT NULL GROUP BY bpin")}
    otros_territorios = [c for cs in contratos.values() for c in cs if c["relacion"] == "otro_territorio"]
    hacienda = defaultdict(list)
    if "presupuesto_hacienda" in hay:
        for r in con.execute("SELECT * FROM presupuesto_hacienda WHERE bpin IS NOT NULL"):
            hacienda[r["bpin"]].append(dict(r))
    canales = defaultdict(set)
    for r in con.execute("SELECT programa_id, canal FROM ayudas WHERE es_agregada = 1 AND canal IS NOT NULL"):
        canales[r["programa_id"]].add(r["canal"])

    def medidas(prog, cids):
        reglas = {r[0] for r in con.execute(
            "SELECT regla FROM verificaciones WHERE objeto_tipo = 'programa' AND objeto_id = ? AND resultado = 'no_cumple' "
            "AND COALESCE(detalle, '') NOT LIKE '[simulación%'", (prog,))}      # M16-M18 son simulación, no hallazgos
        reglas |= {r[0] for r in con.execute(
            "SELECT v.regla FROM verificaciones v JOIN ayudas a ON a.id = v.objeto_id "
            "WHERE v.objeto_tipo = 'ayuda' AND v.resultado = 'no_cumple' AND a.programa_id = ?", (prog,))}
        reglas |= {r[0] for r in con.execute(
            "SELECT regla FROM verificaciones WHERE objeto_tipo = 'giro' AND resultado = 'no_cumple' AND detalle IS NOT NULL "
            "AND EXISTS (SELECT 1 FROM alertas al WHERE al.programa_id = ? AND al.tipo = verificaciones.regla)", (prog,))}
        n_al = con.execute("SELECT count(*) FROM alertas WHERE estado = 'abierta' AND programa_id = ?", (prog,)).fetchone()[0]
        for cid in cids:
            reglas |= {r[0] for r in con.execute(
                "SELECT regla FROM verificaciones WHERE objeto_tipo = 'contrato' AND objeto_id = ? AND resultado = 'no_cumple'", (cid,))}
            n_al += con.execute("SELECT count(*) FROM alertas WHERE estado = 'abierta' AND contrato_id = ?", (cid,)).fetchone()[0]
        return n_al, ", ".join(sorted(reglas, key=lambda x: int(x[1:])))

    hoteles = hoteles_tablero()
    # municipios y departamentos del territorio afectado (RUD), para ubicar cada programa
    munis, deptos = defaultdict(list), {}
    bonito = lambda de: de.title().replace(" Del ", " del ").replace(" De ", " de ").replace("D.C.", "D.C.")  # noqa: E731
    if "rud_municipio" in hay:
        for mu, de, fam in con.execute("""SELECT municipio, departamento, max(familias) FROM rud_municipio GROUP BY 1, 2
                                          ORDER BY 3 DESC"""):
            munis[norm(mu)].append((bonito(de), fam or 0))
            deptos[norm(de).replace(", D.C.", "").replace(" D.C.", "")] = bonito(de)
    # actos de asignación por programa (p11c): {programa: {tipo: [acto, …]}}
    actos_de: dict = defaultdict(lambda: defaultdict(list))
    if "actos_asignacion" in hay:
        for pid_, tipo_, acto_ in con.execute(
                "SELECT programa_id, tipo, acto FROM actos_asignacion WHERE tipo IN ('asigna_a_beneficiarios', 'aprueba_linea') "
                "ORDER BY probabilidad DESC"):
            if acto_ not in actos_de[pid_][tipo_]:
                actos_de[pid_][tipo_].append(acto_)
    con.execute("DELETE FROM subsidio_resumen")
    filas = []
    for p in programas:
        pid = p["programa_id"]
        todos = contratos.get(pid, [])
        cs = [c for c in todos if c["relacion"] in EJECUTAN]
        marco = [c for c in todos if c["relacion"] not in EJECUTAN]
        disp, n_pagos = dispersado.get(pid, (None, None))
        bpins = [b.strip() for b in (p.get("bpin") or "").split(";") if b.strip()]
        proys = [proyecto[b] for b in bpins if b in proyecto]
        tipo = p.get("tipo_apoyo") or ""
        solo_alivio = bool(tipo) and set(tipo.split(";")) <= {"alivio", "tributario"}
        de_camara = "CAMARA DE COMERCIO" in norm(p.get("entidad") or "") and not any(
            k in norm(p.get("entidad") or "") for k in ("ALCALDIA", "GOBERNACION", "MINISTERIO"))
        propios = bool(proys) and all(norm(x.get("mi_fuente_recursos") or "").startswith("PROPIOS") for x in proys)
        solo_secop1 = bool(cs) and all(c["id_contrato"].startswith("S1.") for c in cs)
        n_fact = sum(c["n_facturas"] or 0 for c in cs)
        pagado = sum(c["valor_pagado"] or 0 for c in cs)
        n_ejec = sum(c["n_docs_ejecucion"] or 0 for c in cs)
        # cumplimiento leído obligación por obligación (p09 / p09b) en esos documentos
        juzg = conc = n_obl = 0
        if cs and "actividades_informe" in hay:
            r = con.execute(f"""SELECT sum(resultado IN ('realizada_con_evidencia', 'realizada_sin_evidencia', 'generica', 'no_reporta')),
                                       sum(resultado IN ('realizada_con_evidencia', 'realizada_sin_evidencia')), count(DISTINCT contrato_id || '#' || n)
                                FROM actividades_informe WHERE n > 0 AND contrato_id IN ({','.join('?' * len(cs))})""",
                            [c["id_contrato"] for c in cs]).fetchone()
            juzg, conc, n_obl = (r[0] or 0), (r[1] or 0), (r[2] or 0)
        benef = max((c["beneficiarios_en_docs"] or 0 for c in cs), default=0)
        # hoteles del tablero que nombran los documentos de sus contratos (alojamiento)
        hot, entrega_det = [], None
        if cs and hoteles and hoteles["historico"]:
            textos = []
            for (ruta_txt,) in con.execute(
                    f"SELECT id_documento FROM documentos WHERE contrato_id IN ({','.join('?' * len(cs))})",
                    [c["id_contrato"] for c in cs]):
                f = RAIZ / "datos" / "texto" / f"{ruta_txt}.txt"
                if f.exists():
                    textos.append(norm(f.read_text(encoding="utf-8", errors="ignore")).lower())
            todo = " ".join(textos)
            hot = [h for h in hoteles["historico"] if len(sin_hotel(h["nombre"])) >= 5 and sin_hotel(h["nombre"]) in todo]
            if len(hot) < 3:            # una o dos coincidencias pueden ser casualidad
                hot = []
            if hot:
                entrega_det = (f"{sum(h.get('personas') or 0 for h in hot)} personas alojadas (acumulado, corte {hoteles['corte']}) "
                               f"en {len(hot)} de los {len(hoteles['historico'])} hoteles del tablero que nombran los documentos "
                               "del contrato: " + ", ".join(f"{h['nombre']} ({h.get('personas')})" for h in hot)
                               + " · fuente: tablero de la Alcaldía, hoja HOTELES").replace(",", ".", 1) if False else (
                    f"{sum(h.get('personas') or 0 for h in hot)} personas alojadas (acumulado, corte {hoteles['corte']}) en "
                    f"{len(hot)} de los {len(hoteles['historico'])} hoteles del tablero que nombran los documentos del contrato: "
                    + ", ".join(f"{h['nombre']} ({h.get('personas')})" for h in hot) + " · fuente: tablero de la Alcaldía, hoja HOTELES")

        estado, falta = {}, []

        def paso(nombre, valor, porque=None):
            estado[nombre] = valor
            if valor != "sí" and porque:
                falta.append(f"{nombre}: {porque}")

        paso("anuncio", "sí" if p["origen"] == "catalogo" and (p.get("fuente_url") or p.get("monto_anunciado")) else "no",
             "no se encontró un anuncio público del programa; se identificó por "
             + {"derivado_bpin": "el proyecto de inversión que paga el contrato",
                "derivado_semilla_proyectos": "el plan de acción o el proyecto que lo financia (semilla de proyectos)"
                }.get(p["origen"], "el contrato"))
        paso("norma", "sí" if p.get("norma") else "no", "no se identificó la norma o el acto que lo crea")
        # acto de asignación (p11c): el que asigna la plata a beneficiarios o a un corte, no el que crea el programa
        actos = actos_de.get(pid, {})
        if solo_alivio:
            paso("asignación", "no aplica")
        elif actos.get("asigna_a_beneficiarios"):
            paso("asignación", "sí")
        elif actos.get("aprueba_linea"):
            paso("asignación", "parcial",
                 "se encontró el acto que aprueba la línea o el programa (" + "; ".join(actos["aprueba_linea"][:3]) + "), pero "
                 "no un acto publicado que asigne el apoyo a beneficiarios o a un corte (resolución de reconocimiento, listado "
                 "aprobado u orden de pago)")
        else:
            paso("asignación", "no",
                 "no se encontró publicado el acto (resolución, circular o acta) que asigna el apoyo a beneficiarios o a un "
                 "corte; no va a SECOP: debería estar en la gaceta o el boletín oficial de la entidad"
                 + (" o del Fondo Milagro (que no publica nada todavía)" if any(c["id_contrato"] == FIDUCIA_MILAGRO for c in marco) else ""))
        if solo_alivio:
            paso("presupuesto", "no aplica")
        elif proys:
            paso("presupuesto", "sí")
        else:
            paso("presupuesto", "no aplica" if de_camara else "no",
                 "no se identificó el proyecto de inversión (BPIN) que lo financia"
                 + ("; el contrato no trae BPIN en SECOP" if cs else ""))
        filas_h = [h for b in bpins for h in hacienda.get(b, [])]
        individuales = [h for h in filas_h if not h["agrupado"]]
        h_asig = sum(h["asignado"] or 0 for h in filas_h) or None
        h_rp = sum(h["rp"] or 0 for h in individuales) if individuales else None       # 0 es dato: Hacienda reporta cero
        h_pag = sum(h["pagos"] or 0 for h in individuales) if individuales else None
        h_det = "; ".join(f"{h['bp']} fila {h['fila_hacienda']} ({h['id_pae'] or 's/PAE'}): {(h['concepto'] or '')[:70]}"
                          + (" [RP y pagos agrupados con otras actividades]" if h["agrupado"] else "") for h in filas_h) or None
        if solo_alivio:
            paso("compromiso", "no aplica")
        elif h_rp:
            paso("compromiso", "sí")
        elif filas_h:
            paso("compromiso", "parcial" if any(h["agrupado"] and (h["asignado"] or 0) > 0 for h in filas_h) else "no",
                 "Hacienda reporta lo asignado al proyecto, pero el compromiso (RP) y los pagos vienen agrupados con otras "
                 "actividades" if any(h["agrupado"] for h in filas_h)
                 else "Hacienda reporta lo asignado al proyecto, pero sin registro presupuestal (RP): la plata no está comprometida")
        elif de_camara or (not proys and not cs):
            paso("compromiso", "no aplica" if de_camara else "no",
                 None if de_camara else "sin proyecto de inversión identificado no hay dónde ver el compromiso")
        else:
            paso("compromiso", "no", "Hacienda sólo publica la ejecución de las rentas reorientadas; este proyecto no aparece "
                                     "ahí, y la ejecución del resto del presupuesto no se publica por proyecto")
        if pid in giros:
            paso("giro", "sí")
        elif solo_alivio or propios or de_camara:
            paso("giro", "no aplica")
        else:
            paso("giro", "no", "no hay un giro de la Nación documentado para este programa")
        es_milagro = any(c["id_contrato"] == FIDUCIA_MILAGRO for c in marco)
        if solo_alivio:
            paso("contrato", "no aplica")
        elif cs:
            paso("contrato", "sí")
        elif es_milagro:
            paso("contrato", "parcial", "sólo aparecen los convenios marco del Fondo Milagro ("
                                         + "; ".join(f"{c['entidad']} con {c['contratista']} ({c['id_contrato']})" for c in marco)
                                         + "). No hay contrato que lo ejecute en Cali porque " + POR_QUE_MILAGRO)
        elif marco:
            paso("contrato", "parcial", "no hay contrato propio en Cali; sólo aparecen contratos del marco nacional o del "
                                         "mismo programa en otro territorio: "
                                         + "; ".join(f"{c['entidad']} con {c['contratista']} ({c['id_contrato']})" for c in marco)
                                         + (f". En Cali paga por {' y '.join(sorted(canales[pid]))} sin contrato publicado con "
                                            "ellos en SECOP II ni SECOP I" if canales.get(pid) else ""))
        else:
            ops = canales.get(pid) or {norm((p.get("operador") or "").split("(")[0].split("/")[0]).replace(" ", "")} - {""}
            pares = [c for c in otros_territorios if any(o in norm(c["contratista"] or "").replace(" ", "") for o in ops)]
            extra = (f". Otros territorios sí publicaron el contrato con ese operador: "
                     + "; ".join(f"{c['entidad']} ({c['id_contrato']})" for c in pares)) if pares else ""
            paso("contrato", "no", "no aparece en SECOP II ni en SECOP I un contrato que lo ejecute" + extra)
        if not cs:
            paso("ejecución", "no aplica" if solo_alivio else "no",
                 "sin contrato no hay informes ni soportes de ejecución publicados")
        else:
            if not n_ejec:
                nd = sum(c['n_docs'] or 0 for c in cs)
                paso("ejecución", "no",
                     f"los {nd} documentos publicados son previos a la ejecución: no hay informes ni soportes" if nd
                     else "el contrato no tiene ningún documento publicado en SECOP")
            elif juzg and conc:
                paso("ejecución", "sí" if conc / juzg >= 0.5 else "parcial",
                     f"leídos obligación por obligación, sus documentos de ejecución reportan actividad concreta en el "
                     f"{conc / juzg:.0%} de los casos ({n_obl} obligaciones)")
            elif juzg:
                paso("ejecución", "parcial",
                     f"hay {n_ejec} documento(s) de ejecución, pero leídos obligación por obligación no reportan en concreto "
                     f"lo hecho para ninguna de sus {n_obl} obligaciones")
            else:
                paso("ejecución", "parcial",
                     f"hay {n_ejec} documento(s) de ejecución, pero ninguno permite leer qué se hizo (planillas, escaneados "
                     "sin texto o sin obligaciones legibles)")
        if not solo_alivio and not cs and es_milagro:
            paso("pagos", "no", "los pagos del Fondo Milagro no pasan por SECOP: los hace el Tesoro (DGCPTN) por SIIF Nación, "
                                "que no publica los giros por programa ni por beneficiario")
        elif solo_alivio or (not cs and not disp):
            paso("pagos", "no aplica" if solo_alivio else "no", "sin contrato no hay facturas ni pagos publicados")
        elif not cs:
            paso("pagos", "no", "no hay contrato público donde ver facturas o pagos")
        elif n_fact or pagado:
            paso("pagos", "sí")
        elif solo_secop1:
            paso("pagos", "no aplica")
        else:
            paso("pagos", "no", "SECOP no registra facturas ni pagos en sus contratos")
        if solo_alivio:
            paso("entrega", "no", "no hay reporte público de cuántos contribuyentes recibieron el alivio")
        elif disp:
            paso("entrega", "sí")
        elif benef:
            paso("entrega", "parcial", f"un documento de ejecución reporta {benef:,.0f} beneficiarios, pero la entidad no publica el total entregado")
        elif hot:
            paso("entrega", "parcial", "el tablero reporta personas alojadas, no montos, y no dice qué contrato paga cada hotel; "
                                       "se cuentan sólo los hoteles que nombra la propuesta del contratista")
        else:
            paso("entrega", "no", "la entidad no publica cuánto ha entregado ni a cuántos beneficiarios")
        paso("confirmación", "sí" if confirmaciones.get(pid) else "pendiente",
             "depende del canal con beneficiarios (WhatsApp) del producto, que aún no opera con personas reales")

        foco = foco_de(p, tipo)
        muni_t, depto_t = territorio_de(con, p, munis, deptos)
        aplican = [n for n in PASOS if estado[n] != "no aplica"]
        n_al, reglas = medidas(pid, [c["id_contrato"] for c in cs])
        if p.get("motivo"):
            falta.insert(0, p["motivo"])
        fila = {
            "programa_id": pid, "nombre": p["nombre"], "origen": p["origen"], "entidad": p.get("entidad"),
            "en_cali": p.get("en_cali"), "tipo_apoyo": tipo or None, "unidad_beneficiaria": p.get("unidad_beneficiaria"),
            "operador": p.get("operador"), "monto_anunciado": p.get("monto_anunciado"), "girado_nacion": giros.get(pid),
            "n_contratos": len(cs), "n_contratos_marco": len(marco), "valor_contratos": sum(c["valor"] or 0 for c in cs) or None,
            "pagado_secop": pagado if cs and not solo_secop1 else None, "n_facturas": n_fact if cs else None,
            "n_docs": sum(c["n_docs"] or 0 for c in cs) if cs else None, "n_docs_ejecucion": n_ejec if cs else None,
            "beneficiarios_en_docs": benef or None, "dispersado_reportado": disp, "pagos_reportados": n_pagos,
            "brecha_sin_soporte": brecha.get(pid), "bpin": ";".join(bpins) or None,
            "mi_valor_ejecutado": sum(x.get("mi_valor_ejecutado") or 0 for x in proys) or None,
            "hacienda_asignado": h_asig, "hacienda_comprometido": h_rp, "hacienda_pagado": h_pag, "hacienda_detalle": h_det,
            "alertas_abiertas": n_al, "medidas_no_cumple": reglas or None,
            "que_se_puede_seguir": " · ".join(f"{n}: {estado[n]}" for n in PASOS),
            "pasos_si": sum(estado[n] == "sí" for n in aplican), "pasos_aplican": len(aplican),
            "falta": " | ".join(falta) or None, "norma": p.get("norma"), "fuente_url": p.get("fuente_url"),
            "foco": foco[0], "foco_regla": foco[1], "entrega_detalle": entrega_det,
            "departamento": depto_t, "municipio": muni_t}
        filas.append(fila)
        con.execute(f"INSERT INTO subsidio_resumen ({', '.join(fila)}) VALUES ({', '.join('?' * len(fila))})", list(fila.values()))
    con.commit()

    SALIDAS.mkdir(parents=True, exist_ok=True)
    with (SALIDAS / "subsidios.csv").open("w", encoding="utf-8-sig", newline="") as f:
        w = csv.DictWriter(f, fieldnames=list(filas[0]))
        w.writeheader()
        w.writerows(filas)
    vivos = {f["programa_id"] for f in filas}
    planos = [{k: (re.sub(r"\s+", " ", v)[:300] if k == "objeto" and v else v) for k, v in c.items()}
              for pid, cs in contratos.items() if pid in vivos for c in cs]
    for r in con.execute("""SELECT c.id_contrato, c.contratista, e.nombre AS entidad, c.valor, c.valor_pagado, c.estado, c.fecha_firma,
                                   c.origen, c.objeto, c.url_proceso, a.alcance, a.probabilidad
                            FROM contrato_alcance a JOIN contratos c ON c.id_contrato = a.contrato_id
                            LEFT JOIN entidades e ON e.id = c.entidad_id
                            WHERE a.alcance = 'dudoso' AND c.id_contrato NOT IN (SELECT contrato_id FROM contrato_programa)"""):
        planos.append({"programa_id": None, "relacion": "por_revisar", **{k: (re.sub(r"\s+", " ", v)[:300] if k == "objeto" and v else v)
                                                                             for k, v in dict(r).items()}})
    campos = list(dict.fromkeys(k for f in planos for k in f))
    with (SALIDAS / "subsidios_contratos.csv").open("w", encoding="utf-8-sig", newline="") as f:
        w = csv.DictWriter(f, fieldnames=campos)
        w.writeheader()
        w.writerows(planos)

    def m(v):
        return f"${v / 1e6:>8,.0f} M" if v else f"{'—':>11s}"
    cali = [f for f in filas if f["en_cali"]]
    print(f"Programas públicos: {len(filas)} ({len(cali)} en Cali; {sum(f['origen'] != 'catalogo' for f in filas)} identificados "
          f"sólo por contrato o BPIN) · fuera por ser plata privada: {privados}")
    print(f"{'programa':32s} {'pasos':>5s} {'anunciado':>11s} {'girado':>11s} {'ctr':>3s} {'valor':>11s} {'fact':>4s} {'ejec':>4s} {'dispersado':>11s}  estados")
    for f in sorted(cali, key=lambda f: (-f["pasos_si"] / max(f["pasos_aplican"], 1), -(f["monto_anunciado"] or f["valor_contratos"] or 0))):
        abre = " ".join(f"{n[:4]}={e_[:2]}" for n, e_ in (x.split(": ") for x in f["que_se_puede_seguir"].split(" · ")))
        print(f"{f['programa_id'][:32]:32s} {f['pasos_si']}/{f['pasos_aplican']:<3d} {m(f['monto_anunciado'])} {m(f['girado_nacion'])} "
              f"{f['n_contratos']:3d} {m(f['valor_contratos'])} {f['n_facturas'] or 0:4d} {f['n_docs_ejecucion'] or 0:4d} "
              f"{m(f['dispersado_reportado'])}  {abre}")


if __name__ == "__main__":
    main()
