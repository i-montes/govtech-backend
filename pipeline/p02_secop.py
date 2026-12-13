"""
Paso 2. Contratos del sismo relacionados con Cali en SECOP II, con sus pagos y documentos.

Tres vías para encontrar contratos (columna `origen`):
  tablero_cali   referencias publicadas por la Alcaldía en su tablero (hoja Contratos_Urg)
  entidad_cali   firmados desde el 10-ago-2026 por entidades de Cali y que mencionan el sismo
  menciona_cali  cualquier entidad (nacional, departamental, privada con recursos públicos)
                 cuyo objeto menciona el sismo y a Cali
  nacional_valle entidades nacionales cuyo objeto menciona el sismo y el Valle del Cauca
  territorio_afectado entidades de los 16 departamentos con damnificados en el RUD cuyo objeto menciona el sismo
  nacional_apoyos entidades nacionales (en cualquier territorio) cuyo objeto menciona el sismo y un apoyo a
                 personas, más lo que firman UNGRD/FNGRD, Prosperidad Social y Fonvivienda sobre el sismo o apoyos

Además: `fondo_milagro` (el patrimonio autónomo nacional y lo que contrata) y `dispersion_apoyo`
(contratos de dispersión del apoyo de arriendo de la UNGRD en cualquier territorio).

Luego trae facturas (ibyt-yi2f) y la lista de documentos (Archivos Descarga 2026) de cada
contrato y de su proceso. No descarga archivos: eso lo hace p04 según la clasificación.

    python piloto_cali/p02_secop.py
"""

from __future__ import annotations

import asyncio
import json
from collections import defaultdict

import httpx

from comun import (CRUDOS, FECHA_SISMO, ahora, conectar, consola_utf8, es_persona_natural, fecha, guardar_json, norm,
                   normalizar_documento, num,
                   tipo_entidad, upsert)
from descargar_contratos import buscar_por_ids, en_lotes, soda, soql_str

DS_CONTRATOS = "jbjy-vk9h"
DS_FACTURAS = "ibyt-yi2f"
DS_ARCHIVOS = ["dmgg-8hin"]  # 2026; agregar "h4m3-b4e2" (2025) si hiciera falta

TEXTO = ("upper(objeto_del_contrato)", "upper(descripcion_del_proceso)")
PALABRAS_SISMO = ["%SISMO%", "%TERREMOTO%", "%10 DE AGOSTO%", "%URGENCIA MANIFIESTA%", "%CALAMIDAD P_BLICA%"]
MENCIONA_CALI = ["%SANTIAGO DE CALI%", "%DE CALI%", "% CALI %", "% CALI,%", "% CALI.%", "% CALI;%"]
MENCIONA_VALLE = ["%VALLE DEL CAUCA%"]
# contratos que canalizan apoyos a personas: el operador de pago suele ser subcontratista
PALABRAS_APOYOS = ["%APOYO ECON%", "%APOYOS ECON%", "%AYUDA HUMANITARIA%", "%ASISTENCIA HUMANITARIA%",
                   "%TRANSFERENCIA%MONETARIA%", "%DISPERSI%", "%SUBSIDIO%", "%ARRIENDO%", "%ARRENDAMIENTO TEMPORAL%",
                   "%SEGURIDAD ALIMENTARIA%", "%BONO%", "%AUXILIO%", "%GIROS%", "%FAMILIAS AFECTADAS%",
                   "%FAMILIAS DAMNIFICADAS%", "%REACTIVACI_N ECON%", "%COMERCIANTES%", "%UNIDADES PRODUCTIVAS%"]


def cualquiera(patrones: list[str]) -> str:
    return "(" + " OR ".join(f"{c} like {soql_str(p)}" for c in TEXTO for p in patrones) + ")"


DESDE = f"fecha_de_firma >= '{FECHA_SISMO}'"
# territorio afectado: los 16 departamentos con damnificados en el RUD (nombres como los escribe SECOP II)
DEPARTAMENTOS_AFECTADOS = ["Valle del Cauca", "Risaralda", "Caldas", "Antioquia", "Quindío", "Santander", "Chocó",
                           "Norte de Santander", "Cauca", "Cundinamarca", "Huila", "Tolima", "Nariño", "Sucre", "Caquetá",
                           "Distrito Capital de Bogotá"]
EN_TERRITORIO = "departamento in (" + ", ".join(soql_str(d) for d in DEPARTAMENTOS_AFECTADOS) + ")"
# entidades nacionales que pagan o financian apoyos a damnificados
ENTIDADES_APOYO_NACION = ("(upper(nombre_entidad) like '%GESTI_N DEL RIESGO DE DESASTRES%' OR "
                          "upper(nombre_entidad) like '%FONDO NACIONAL DE GESTI%' OR "
                          "upper(nombre_entidad) like '%PROSPERIDAD SOCIAL%' OR upper(nombre_entidad) like '%FONVIVIENDA%' OR "
                          "upper(nombre_entidad) like '%FONDO NACIONAL DE VIVIENDA%')")
FILTROS = {
    "entidad_cali": f"{DESDE} AND {cualquiera(PALABRAS_SISMO)} AND "
                    f"(ciudad = 'Cali' OR upper(nombre_entidad) like '%SANTIAGO DE CALI%')",
    "menciona_cali": f"{DESDE} AND {cualquiera(PALABRAS_SISMO)} AND {cualquiera(MENCIONA_CALI)}",
    "nacional_valle": f"{DESDE} AND {cualquiera(PALABRAS_SISMO)} AND orden = 'Nacional' AND "
                      f"{cualquiera(MENCIONA_VALLE)}",
    "nacional_apoyos": f"{DESDE} AND orden = 'Nacional' AND (({cualquiera(PALABRAS_SISMO)} AND "
                       f"{cualquiera(PALABRAS_APOYOS)}) OR ({ENTIDADES_APOYO_NACION} AND "
                       f"({cualquiera(PALABRAS_SISMO)} OR {cualquiera(PALABRAS_APOYOS)})))",
    # todo el territorio afectado: entidades de los 16 departamentos del RUD que contratan por el sismo
    "territorio_afectado": f"{DESDE} AND {cualquiera(PALABRAS_SISMO)} AND {EN_TERRITORIO} AND orden != 'Nacional'",
    "apoyos_cali": f"{DESDE} AND {cualquiera(PALABRAS_APOYOS)} AND "
                   f"(ciudad = 'Cali' OR upper(nombre_entidad) like '%SANTIAGO DE CALI%') AND "
                   f"tipo_de_contrato != 'Prestación de servicios'",
    # convenios y contratos interadministrativos: la plata que pasa entre Nación, Gobernación y Alcaldía
    "interadministrativo": f"{DESDE} AND (upper(justificacion_modalidad_de) like '%INTERADMINISTRATIV%' OR "
                           f"upper(tipo_de_contrato) like '%INTERADMINISTRATIV%') AND "
                           f"({cualquiera(PALABRAS_SISMO)} OR {cualquiera(PALABRAS_APOYOS)}) AND "
                           f"(ciudad = 'Cali' OR upper(nombre_entidad) like '%CALI%' OR upper(proveedor_adjudicado) like '%CALI%' "
                           f"OR {cualquiera(MENCIONA_CALI)} OR {cualquiera(MENCIONA_VALLE)})",
    # el vehículo nacional de la reconstrucción: su constitución y lo que contrata
    "fondo_milagro": f"{DESDE} AND (upper(nombre_entidad) like '%FONDO MILAGRO%' OR "
                     f"upper(proveedor_adjudicado) like '%FONDO MILAGRO%' OR {cualquiera(['%FONDO MILAGRO%'])})",
    # quién dispersa el apoyo de arriendo de la UNGRD en cualquier territorio (Cali no ha publicado el suyo:
    # sirve para comparar con los que sí)
    "dispersion_apoyo": f"{DESDE} AND {cualquiera(['%DISPERSI%'])} AND "
                        f"{cualquiera(['%APOYO ECON_MICO TEMPORAL%', '%SOLUCI_N TEMPORAL DE VIVIENDA%'])}",
}
PRIORIDAD = ["tablero_cali", "entidad_cali", "menciona_cali", "nacional_valle", "nacional_apoyos", "territorio_afectado", "apoyos_cali", "interadministrativo",
             "fondo_milagro", "dispersion_apoyo"]
import re as _re
RX_APOYOS = _re.compile(r"APOYOS? ECON|AYUDA HUMANITARIA|ASISTENCIA HUMANITARIA|TRANSFERENCIAS? MONETARIA|DISPERSI|SUBSIDIO|"
                        r"ARRIENDO|ARRENDAMIENTO TEMPORAL|SEGURIDAD ALIMENTARIA|\bBONOS?\b|AUXILIO|\bGIROS\b|"
                        r"CAPITAL SEMILLA|FONDO SOLIDARIO|KITS? (ALIMENTARIO|DE ASEO|HUMANITARIO)")
# beneficios a servidores públicos (dotación, auxilios) no son apoyos a afectados
RX_NO_APOYOS = _re.compile(r"SERVIDORES PUBLICOS|TRABAJADORES OFICIALES|DOCENTES|FUNCIONARIOS|DOTACION|BIOMEDIC")


async def traer(args_conc: int = 4):
    refs = json.loads((CRUDOS / "cali" / "contratos_tablero_referencias.json").read_text(encoding="utf-8"))
    valor_tablero = {r["referencia"]: r["valor_tablero"] for r in refs}

    sem = asyncio.Semaphore(args_conc)
    async with httpx.AsyncClient(headers={"Accept": "application/json"}) as api:
        # A. tablero: por referencia, restringido a entidades de Cali
        tareas_tablero = [
            soda(api, sem, DS_CONTRATOS,
                 where=f"referencia_del_contrato in ({', '.join(soql_str(r) for r in lote)}) "
                       f"AND upper(nombre_entidad) like '%CALI%'")
            for lote in en_lotes(sorted(valor_tablero), 50)
        ]
        # B, C, D: por palabras clave
        tareas_kw = [soda(api, sem, DS_CONTRATOS, where=w) for w in FILTROS.values()]
        res = await asyncio.gather(*tareas_tablero, *tareas_kw)

        por_origen = {"tablero_cali": [f for r in res[:len(tareas_tablero)] for f in r]}
        for nombre, filas in zip(FILTROS, res[len(tareas_tablero):]):
            por_origen[nombre] = filas
        for k, v in por_origen.items():
            print(f"  {k:15s} {len(v):5d} contratos")

        contratos: dict[str, dict] = {}
        origen: dict[str, str] = {}
        for o in PRIORIDAD:  # un contrato queda con el origen más fuerte
            for c in por_origen[o]:
                contratos.setdefault(c["id_contrato"], c)
                origen.setdefault(c["id_contrato"], o)

        ids = sorted(contratos)
        procesos = sorted({c["proceso_de_compra"] for c in contratos.values() if c.get("proceso_de_compra")})
        print(f"  {len(ids)} contratos únicos, {len(procesos)} procesos. Trayendo facturas y documentos...")

        tareas = [buscar_por_ids(api, sem, DS_FACTURAS, "id_contrato", ids)]
        for ds in DS_ARCHIVOS:
            tareas.append(buscar_por_ids(api, sem, ds, "n_mero_de_contrato", ids))
            tareas.append(buscar_por_ids(api, sem, ds, "proceso", procesos))
        res = await asyncio.gather(*tareas)

        # otros contratos de los mismos contratistas, en cualquier entidad (para M9)
        docs_prov = sorted({c["documento_proveedor"] for c in contratos.values()
                            if (c.get("documento_proveedor") or "").isdigit()      # "No Definido" no identifica a nadie
                            and c.get("tipo_de_contrato") == "Prestación de servicios"})
        otros = await asyncio.gather(*[
            soda(api, sem, DS_CONTRATOS,
                 where=f"documento_proveedor in ({', '.join(soql_str(d) for d in lote)}) "
                       f"AND fecha_de_fin_del_contrato >= '2026-08-01'")
            for lote in en_lotes(docs_prov, 50)])
        otros_contratos = [f for r in otros for f in r]
        print(f"  {len(otros_contratos)} contratos vigentes desde agosto de {len(docs_prov)} contratistas (para M9)")

    facturas = res[0]
    documentos = [d for r in res[1:] for d in r]
    tablero_sin_secop = sorted(set(valor_tablero) - {c.get("referencia_del_contrato") for c in por_origen["tablero_cali"]})
    return contratos, origen, valor_tablero, facturas, documentos, tablero_sin_secop, otros_contratos


def guardar(con, contratos, origen, valor_tablero, facturas, documentos) -> None:
    upsert(con, "fuentes", {"id": "secop_contratos", "nombre": "SECOP II - Contratos Electrónicos",
                            "tipo": "secop", "url": "https://www.datos.gov.co/d/jbjy-vk9h",
                            "fecha_corte": None, "descargada_en": ahora(), "sha256": None})

    proceso_a_contrato = defaultdict(set)
    for cid, c in contratos.items():
        ent_id = f"secop_{c.get('codigo_entidad') or c.get('nit_entidad')}"
        upsert(con, "entidades", {
            "id": ent_id, "nombre": c.get("nombre_entidad"),
            "tipo": tipo_entidad(c.get("nombre_entidad", ""), c.get("orden")),
            "nit": normalizar_documento(c.get("nit_entidad")), "municipio": c.get("ciudad"),
            "departamento": c.get("departamento"), "orden": c.get("orden"),
        })
        ref = c.get("referencia_del_contrato")
        obj_n = norm(c.get("objeto_del_contrato") or c.get("descripcion_del_proceso"))
        upsert(con, "contratos", {
            "id_contrato": cid, "referencia": ref, "proceso": c.get("proceso_de_compra"),
            "entidad_id": ent_id, "programa_id": None,
            "contratista": c.get("proveedor_adjudicado"),
            "documento_contratista": normalizar_documento(c.get("documento_proveedor")),
            "tipo_contrato": c.get("tipo_de_contrato"), "modalidad": c.get("modalidad_de_contratacion"),
            "justificacion_modalidad": c.get("justificacion_modalidad_de"),
            "objeto": c.get("objeto_del_contrato") or c.get("descripcion_del_proceso"),
            "valor": num(c.get("valor_del_contrato")), "valor_facturado": num(c.get("valor_facturado")),
            "valor_pagado": num(c.get("valor_pagado")),
            "fecha_firma": fecha(c.get("fecha_de_firma")), "fecha_inicio": fecha(c.get("fecha_de_inicio_del_contrato")),
            "fecha_fin": fecha(c.get("fecha_de_fin_del_contrato")), "estado": c.get("estado_contrato"),
            "municipio": c.get("ciudad"), "departamento": c.get("departamento"),
            "url_proceso": (c.get("urlproceso") or {}).get("url"), "origen": origen[cid],
            "valor_tablero": valor_tablero.get(ref), "fuente_id": "secop_contratos",
            "canaliza_apoyos": int(bool(RX_APOYOS.search(obj_n)) and not RX_NO_APOYOS.search(obj_n)
                                   # una persona natural por prestación de servicios no canaliza apoyos
                                   and not (c.get("tipo_de_contrato") == "Prestación de servicios"
                                            and es_persona_natural(c.get("documento_proveedor")))),
            "operador_mencionado": None,
        })
        if c.get("proceso_de_compra"):
            proceso_a_contrato[c["proceso_de_compra"]].add(cid)

    for f in facturas:
        upsert(con, "pagos", {
            "contrato_id": f["id_contrato"], "id_pago": f["id_pago"], "numero_factura": f.get("numero_de_factura"),
            "fecha_factura": fecha(f.get("fecha_factura")), "valor_total": num(f.get("valor_total")),
            "valor_a_pagar": num(f.get("valor_a_pagar")), "estado": f.get("estado"),
            "pago_confirmado": 1 if f.get("pago_confirmado") in (True, "true") else 0,
            "fecha_estimada_pago": fecha(f.get("fecha_estiamda_de_pago")),
            "fecha_entrega": fecha(f.get("fecha_de_entrega")), "radicado": f.get("radicado"),
        })

    n_docs = 0
    for d in documentos:
        cid = d.get("n_mero_de_contrato")
        if cid not in contratos:
            # documento del proceso: se asigna al contrato si el proceso tiene uno solo
            cands = proceso_a_contrato.get(d.get("proceso"), set())
            cid = next(iter(cands)) if len(cands) == 1 else None
        existente = con.execute("SELECT categoria FROM documentos WHERE id_documento = ?",
                                (d["id_documento"],)).fetchone()
        if existente:  # no pisar clasificación ni archivo local
            con.execute("UPDATE documentos SET contrato_id = COALESCE(?, contrato_id) WHERE id_documento = ?",
                        (cid, d["id_documento"]))
            continue
        upsert(con, "documentos", {
            "id_documento": d["id_documento"], "contrato_id": cid, "proceso": d.get("proceso"),
            "nombre_archivo": d.get("nombre_archivo"), "extension": (d.get("extensi_n") or "").lower(),
            "tamano": int(num(d.get("tamanno_archivo")) or 0), "fecha_carga": fecha(d.get("fecha_carga")),
            "url": (d.get("url_descarga_documento") or {}).get("url"),
            "etapa": None, "categoria": None, "periodo": None, "confianza": None,
            "metodo_clasificacion": None, "ruta_local": None, "sha256": None, "paginas": None,
            "tiene_texto": None, "resumen_texto": None,
        })
        n_docs += 1
    print(f"  {len(facturas)} facturas, {len(documentos)} documentos ({n_docs} nuevos)")


def main() -> None:
    consola_utf8()
    print("Buscando contratos del sismo en SECOP II...")
    contratos, origen, valor_tablero, facturas, documentos, sin_secop, otros = asyncio.run(traer())
    guardar_json(CRUDOS / "secop" / "contratos.json", list(contratos.values()))
    guardar_json(CRUDOS / "secop" / "facturas.json", facturas)
    guardar_json(CRUDOS / "secop" / "documentos.json", documentos)
    if sin_secop:
        guardar_json(CRUDOS / "secop" / "tablero_sin_secop.json", sin_secop)
        print(f"  ⚠ {len(sin_secop)} referencias del tablero no aparecen en SECOP (ver tablero_sin_secop.json)")
    con = conectar()
    guardar(con, contratos, origen, valor_tablero, facturas, documentos)
    for o in otros:
        upsert(con, "otros_contratos", {
            "id_contrato": o["id_contrato"], "documento_contratista": normalizar_documento(o.get("documento_proveedor")),
            "entidad": o.get("nombre_entidad"), "tipo_contrato": o.get("tipo_de_contrato"),
            "valor": num(o.get("valor_del_contrato")), "fecha_inicio": fecha(o.get("fecha_de_inicio_del_contrato")),
            "fecha_fin": fecha(o.get("fecha_de_fin_del_contrato")),
            "objeto": (o.get("objeto_del_contrato") or "")[:500]})
    con.commit()


if __name__ == "__main__":
    main()
