"""
Paso 3. Clasifica los documentos de SECOP por etapa y categoría.

Primero por el nombre del archivo (reglas en orden; gana la primera que aplica). Si el
archivo ya está descargado (paso 4) y es PDF, lee las dos primeras páginas con PyMuPDF
para (a) clasificar los que el nombre no resolvió, (b) sacar el periodo del informe y
(c) marcar los escaneados (sin texto) que necesitarían OCR.

    python piloto_cali/p03_clasificar.py            # todos los pendientes
    python piloto_cali/p03_clasificar.py --todo     # reclasifica todo
"""

from __future__ import annotations

import argparse
import collections
import re
from pathlib import Path

from comun import conectar, consola_utf8, extraer_texto, norm, precalentar_textos

# (etapa, categoria, confianza, regex sobre el nombre normalizado). El orden importa.
REGLAS: list[tuple[str, str, float, str]] = [
    ("precontractual", "verificacion_requisitos", 0.95, r"VERIFICACION.*REQUISITOS"),
    ("cierre", "acta_cierre", 0.95, r"ACTA (DE )?(TERMINACION|LIQUIDACION|CIERRE)|LIQUIDACION|TERMINACION|PAZ Y SALVO"),
    ("modificacion", "modificacion", 0.9, r"OTRO ?SI|ADICION|PRORROGA|MODIFICACION|SUSPENSION|CESION"),
    ("ejecucion", "informe_supervision", 0.95, r"I?NFORME (DE )?SUPERVISI|INFORME (DEL )?SUPERVISOR|CERTIFICA(DO|CION) DE CUMPLIMIENTO|RECIBIDO A SATISFACCION|RECIBO A SATISFACCION"),
    ("ejecucion", "informe_contratista", 0.9, r"INFORME (DE )?(ACTIVIDADES|EJECUCION|MENSUAL|GESTION|DEL CONTRATISTA|CONTRATISTA|FINAL|PARCIAL)"),
    ("ejecucion", "cuenta_cobro", 0.9, r"CUENTA (DE )?COBRO|FACTURA|\bCOBRO\b"),
    ("ejecucion", "seguridad_social", 0.9, r"PLANILLA|\bPILA\b|SEGURIDAD SOCIAL|APORTES|PARAFISCAL"),
    ("ejecucion", "orden_pago", 0.85, r"ORDEN DE PAGO|\bOP\b|COMPROBANTE DE EGRESO|REL(ACION)? (DE )?PAGO"),
    ("ejecucion", "informe_contratista", 0.6, r"\bINFORME\b"),
    ("contractual", "designacion_supervisor", 0.6, r"^SUPERVISION\b"),
    ("contractual", "designacion_supervisor", 0.95, r"DESIGNACION.*SUPERVIS|SUPERVISOR DESIGNADO"),
    ("contractual", "acta_inicio", 0.95, r"ACTA (DE )?INICIO"),
    ("contractual", "poliza", 0.9, r"POLIZA|GARANTIA"),
    ("contractual", "registro_presupuestal", 0.9, r"\bRPC?\b|REGISTRO PRESUPUESTAL"),
    ("contractual", "arl", 0.85, r"\bARL\b|AFILIACION"),
    ("contractual", "contrato", 0.95, r"PCCNTR.*(FIRMADO|EJECUCION|CERRADO|TERMINADO)|CONTRATO ELECTRONICO|^COMPLEMENTO|COMPLEMENTO ?(AL |DEL )?CONTRATO|\bCONTRATO\b|MINUTA"),
    ("precontractual", "estudios_previos", 0.9, r"ESTUDIOS? PREVIOS?|^EP[- ]|\bEP\b"),
    ("precontractual", "analisis_sector", 0.9, r"ANALISIS (DEL )?SECTOR"),
    ("precontractual", "cdp", 0.9, r"\bCDP\b|DISPONIBILIDAD PRESUPUESTAL"),
    ("precontractual", "matriz_riesgo", 0.9, r"MATRIZ"),
    ("precontractual", "idoneidad", 0.9, r"IDONEIDAD|EXPERIENCIA"),
    ("precontractual", "insuficiencia_personal", 0.9, r"INSUFICIENCIA|INEXISTENCIA"),
    ("precontractual", "ficha_proyecto", 0.85, r"FICHA|\bEBI\b|\bBP-?\d"),
    ("precontractual", "designacion_estructurador", 0.9, r"ESTRUCTURADOR"),
    ("precontractual", "invitacion", 0.9, r"INVITACION"),
    ("contractual", "paquete_contractual", 0.6, r"^CONTRACTUAL|EXPEDIENTE"),
    ("precontractual", "documentos_contratista", 0.8, r"PROPUESTA|DOCUMENTOS|HOJA DE VIDA|\bRUT\b|CEDULA|ANTECEDENTES|CERTIFICADO|DECLARACION (DE )?RENTA|LIBRETA MILITAR|DIPLOMA|ACTA DE GRADO|TARJETA PROFESIONAL"),
    ("precontractual", "acto_administrativo", 0.85, r"DECRETO|RESOLUCION|\bRES\b|CIRCULAR|LINEAMIENTOS|DELEGACION|JUSTIFICACION|ACTO ADMINISTRATIVO|AJUSTADO A DERECHO"),
]
REGLAS_C = [(e, c, conf, re.compile(rx)) for e, c, conf, rx in REGLAS]

MESES = {"ENERO": 1, "FEBRERO": 2, "MARZO": 3, "ABRIL": 4, "MAYO": 5, "JUNIO": 6, "JULIO": 7,
         "AGOSTO": 8, "SEPTIEMBRE": 9, "SETIEMBRE": 9, "OCTUBRE": 10, "NOVIEMBRE": 11, "DICIEMBRE": 12,
         "ENE": 1, "FEB": 2, "MAR": 3, "ABR": 4, "MAY": 5, "JUN": 6, "JUL": 7, "AGO": 8, "SEP": 9,
         "OCT": 10, "NOV": 11, "DIC": 12}
RX_MES = re.compile(r"\b(" + "|".join(sorted(MESES, key=len, reverse=True)) + r")\b(?:\s*(?:DE|DEL)?\s*(20\d\d))?")
RX_CUOTA = re.compile(r"(?:CUOTA|PAGO|PERIODO|INFORME|COBRO)\s*(?:N[OoUuMm°º.]*\s*)?(\d{1,2})\b|\bC(\d{1,2})\b")
# en el texto: "periodo comprendido entre el 18 de agosto y el 17 de septiembre de 2026"
RX_PERIODO_TXT = re.compile(r"PERIODO[^\n]{0,80}?\b(" + "|".join(k for k in MESES if len(k) > 3) + r")\b[^\n]{0,40}?(20\d\d)?")


def clasificar_texto(t: str) -> tuple[str, str, float] | None:
    for etapa, cat, conf, rx in REGLAS_C:
        if rx.search(t):
            return etapa, cat, conf
    return None


def periodo_y_cuota(nombre_n: str, anio_defecto: str) -> tuple[str | None, int | None]:
    periodo = None
    # evitar confundir el "10 AGO 2026" de los decretos con un periodo
    m = RX_MES.search(nombre_n)
    if m and "DECRETO" not in nombre_n:
        periodo = f"{m.group(2) or anio_defecto}-{MESES[m.group(1)]:02d}"
    c = RX_CUOTA.search(nombre_n)
    cuota = int(c.group(1) or c.group(2)) if c else None
    if cuota is not None and not (1 <= cuota <= 24):
        cuota = None
    return periodo, cuota


def main() -> None:
    consola_utf8()
    ap = argparse.ArgumentParser()
    ap.add_argument("--todo", action="store_true", help="Reclasificar también los ya clasificados")
    args = ap.parse_args()

    con = conectar()
    filtro = "" if args.todo else "WHERE d.categoria IS NULL OR (d.ruta_local IS NOT NULL AND d.tiene_texto IS NULL)"
    filas = con.execute(f"""
        SELECT d.id_documento, d.nombre_archivo, d.ruta_local, d.extension, d.fecha_carga,
               c.fecha_inicio
        FROM documentos d LEFT JOIN contratos c ON c.id_contrato = d.contrato_id {filtro}""").fetchall()

    stats = collections.Counter()
    # el texto de los PDF nuevos se extrae primero en paralelo; el ciclo de abajo lo lee de la caché
    precalentar_textos([(f["ruta_local"], f["id_documento"]) for f in filas if f["ruta_local"]])
    for f in filas:
        nombre_n = " ".join(re.sub(r"[_\-]+|\.(?=[A-Z])", " ", norm(f["nombre_archivo"])).split())
        anio = (f["fecha_inicio"] or f["fecha_carga"] or "2026")[:4]
        res = clasificar_texto(nombre_n)
        etapa, cat, conf, metodo = (*res, "nombre") if res else ("otro", "otro", 0.0, "nombre")
        periodo, cuota = periodo_y_cuota(nombre_n, anio)
        paginas = tiene_texto = resumen = None

        if f["ruta_local"] and Path(f["ruta_local"]).exists():
            try:
                paginas, texto = extraer_texto(Path(f["ruta_local"]), f["id_documento"])
                texto_n = norm(texto)
                tiene_texto = int(len(texto_n) > 40)
                resumen = texto_n[:400] or None
                if tiene_texto:
                    cabecera = texto_n[:1500]
                    res_t = clasificar_texto(cabecera)
                    if res_t and (conf < 0.85 or cat == "otro"):
                        etapa, cat, conf = res_t[0], res_t[1], min(res_t[2], 0.8)
                        metodo = "texto"
                    if periodo is None and cat.startswith(("informe", "cuenta", "seguridad")):
                        m = RX_PERIODO_TXT.search(texto_n[:4000]) or RX_MES.search(cabecera)
                        if m and m.group(1) in MESES:
                            periodo = f"{m.group(2) or anio}-{MESES[m.group(1)]:02d}"
                            metodo += "+periodo_texto"
                    if cuota is None:
                        c2 = RX_CUOTA.search(cabecera)
                        cuota = int(c2.group(1) or c2.group(2)) if c2 else None
                        if cuota is not None and not (1 <= cuota <= 24):
                            cuota = None
                else:
                    stats["escaneados"] += 1
            except Exception as e:  # PDF dañado o protegido
                stats["pdf_ilegible"] += 1
                resumen = f"ERROR: {e}"[:200]

        con.execute("""UPDATE documentos SET etapa=?, categoria=?, confianza=?, metodo_clasificacion=?,
                       periodo=?, cuota=?, paginas=COALESCE(?, paginas), tiene_texto=COALESCE(?, tiene_texto),
                       resumen_texto=COALESCE(?, resumen_texto) WHERE id_documento=?""",
                    (etapa, cat, conf, metodo, periodo, cuota, paginas, tiene_texto, resumen, f["id_documento"]))
        stats[cat] += 1
    con.commit()

    print(f"Clasificados {len(filas)} documentos")
    for k, v in stats.most_common():
        print(f"  {k:28s} {v:6d}")
    otros = con.execute("SELECT nombre_archivo FROM documentos WHERE categoria='otro' LIMIT 15").fetchall()
    if otros:
        print("Ejemplos sin clasificar:", [o[0] for o in otros])


if __name__ == "__main__":
    main()
