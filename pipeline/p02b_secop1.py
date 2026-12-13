"""
Paso 2b. Contratos de SECOP I relacionados con el sismo y con Cali, con su lista de archivos.

SECOP II no lo tiene todo: las entidades de régimen especial (cámaras de comercio, entre otras) y varios
municipios siguen publicando en SECOP I. Aquí entran, firmados desde el 10-ago-2026:

  secop1_camara         todo lo que publica la Cámara de Comercio de Cali (maneja recursos de reactivación)
  secop1_cali           entidades de Cali cuyo objeto menciona el sismo o apoyos a la población
  secop1_territorio     entidades de los departamentos con damnificados (RUD) cuyo objeto menciona el sismo
  secop1_camaras_eje    cámaras de comercio de Pereira, Manizales, Armenia y otras del territorio (sismo o apoyos)
  secop1_nacional       entidades nacionales (cualquier territorio) cuyo objeto menciona el sismo

Los contratos cuyo objeto nombra a la persona beneficiaria se descartan sin guardarlos (dato personal).

Fuentes (datos.gov.co): contratos `f789-7hwg`, archivos `ps88-5e3v` (se cruzan por número de constancia).
SECOP I no publica facturas ni pagos: esos contratos quedan sin dato de pago, no con pago en cero.
El id del contrato es `S1.<uid>` y el del documento `S1.<identificador>` para no chocar con SECOP II.

    python piloto_cali/p02b_secop1.py
"""

from __future__ import annotations

import re
import time

import httpx

from comun import (CRUDOS, FECHA_SISMO, ahora, conectar, consola_utf8, es_persona_natural, fecha, guardar_json, norm,
                   normalizar_documento, num, tipo_entidad, upsert)
from p02_secop import RX_APOYOS, RX_NO_APOYOS

DS_CONTRATOS = "f789-7hwg"
DS_ARCHIVOS = "ps88-5e3v"
BASE = "https://www.datos.gov.co/resource/{}.json"
OBJETO = ("upper(detalle_del_objeto_a_contratar)", "upper(objeto_del_contrato_a_la)")
SISMO = ["%SISMO%", "%TERREMOTO%", "%10 DE AGOSTO%", "%URGENCIA MANIFIESTA%", "%CALAMIDAD P_BLICA%", "%DAMNIFICAD%"]
APOYOS = ["%APOYO ECON%", "%APOYOS ECON%", "%AYUDA HUMANITARIA%", "%ASISTENCIA HUMANITARIA%", "%TRANSFERENCIA%MONETARIA%",
          "%DISPERSI%", "%SUBSIDIO%", "%ARRENDAMIENTO TEMPORAL%", "%SEGURIDAD ALIMENTARIA%", "%CAPITAL SEMILLA%",
          "%FAMILIAS AFECTADAS%", "%FAMILIAS DAMNIFICADAS%", "%REACTIVACI_N ECON%", "%UNIDADES PRODUCTIVAS%"]
# Sólo los campos que se usan: el conjunto trae también al representante legal, que no se guarda.
CAMPOS = ("uid, numero_de_constancia, numero_de_proceso, numero_de_contrato, nombre_entidad, nit_de_la_entidad, "
          "c_digo_de_la_entidad, orden_entidad, municipio_entidad, departamento_entidad, modalidad_de_contratacion, "
          "causal_de_otras_formas_de, nombre_regimen_de_contratacion, estado_del_proceso, tipo_de_contrato, "
          "detalle_del_objeto_a_contratar, objeto_del_contrato_a_la, tipo_identifi_del_contratista, "
          "identificacion_del_contratista, nom_razon_social_contratista, fecha_de_firma_del_contrato, "
          "fecha_ini_ejec_contrato, fecha_fin_ejec_contrato, cuantia_contrato, valor_total_de_adiciones, "
          "valor_contrato_con_adiciones, ruta_proceso_en_secop_i, codigo_bpin, fecha_de_cargue_en_el_secop")


def cualquiera(patrones: list[str]) -> str:
    return "(" + " OR ".join(f"{c} like '{p}'" for c in OBJETO for p in patrones) + ")"


DESDE = f"fecha_de_firma_del_contrato >= '{FECHA_SISMO}'"
DEPTOS_SECOP1 = ", ".join(f"'{d}'" for d in ("Valle del Cauca", "Risaralda", "Caldas", "Antioquia", "Quindío", "Santander",
                                             "Chocó", "Norte de Santander", "Cauca", "Cundinamarca", "Huila", "Tolima",
                                             "Nariño", "Sucre", "Caquetá", "Bogotá D.C."))
CAMARAS_EJE = " OR ".join(f"upper(nombre_entidad) like '%{c}%'" for c in (
    "MARA DE COMERCIO DE PEREIRA", "MARA DE COMERCIO DE MANIZALES", "MARA DE COMERCIO DE ARMENIA",
    "MARA DE COMERCIO DE DOSQUEBRADAS", "MARA DE COMERCIO DE CARTAGO", "MARA DE COMERCIO DE TULU",
    "MARA DE COMERCIO DE BUGA", "MARA DE COMERCIO DE PALMIRA", "MARA DE COMERCIO DE BUENAVENTURA"))
DE_CALI = "(municipio_entidad = 'Cali' OR upper(nombre_entidad) like '%SANTIAGO DE CALI%')"
FILTROS = {          # en orden de prioridad: un contrato queda con el primer origen que lo trae
    "secop1_camara": f"{DESDE} AND upper(nombre_entidad) like '%MARA DE COMERCIO DE CALI%'",
    "secop1_cali": f"{DESDE} AND {DE_CALI} AND ({cualquiera(SISMO)} OR {cualquiera(APOYOS)})",
    # territorio afectado: entidades de los departamentos con damnificados en el RUD que contratan por el sismo
    "secop1_territorio": f"{DESDE} AND departamento_entidad in ({DEPTOS_SECOP1}) AND {cualquiera(SISMO)}",
    # cámaras de comercio de las ciudades del reto y del Eje Cafetero: manejan recursos de reactivación
    "secop1_camaras_eje": f"{DESDE} AND ({CAMARAS_EJE}) AND ({cualquiera(SISMO)} OR {cualquiera(APOYOS)})",
    # entidades nacionales en cualquier territorio: lo que contratan por el sismo
    "secop1_nacional": f"{DESDE} AND upper(orden_entidad) like 'NACIONAL%' AND {cualquiera(SISMO)}",
}
# Ley 1581: algunas entidades publican en el objeto el nombre de la persona que recibe la ayuda. Esos no entran.
RX_NOMBRA_BENEFICIARIO = re.compile(r"PERSONA NATURAL [A-ZÑ]{3,} [A-ZÑ]{3,}|PARA (LA|EL) SE[ÑN]ORA? [A-ZÑ]{3,}|"
                                    r"BENEFICI\w+ (LA|EL) SE[ÑN]ORA? |IDENTIFICAD[OA] CON (C\.?C|C[EÉ]DULA)", re.I)


def traer(cli: httpx.Client, ds: str, where: str, select: str | None = None) -> list[dict]:
    filas, paso = [], 5000
    while True:
        params = {"$where": where, "$limit": paso, "$offset": len(filas), "$order": ":id"}
        if select:
            params["$select"] = select
        for intento in range(4):
            r = cli.get(BASE.format(ds), params=params)
            if r.status_code < 500 and r.status_code != 429:
                break
            time.sleep(2 ** intento)
        r.raise_for_status()
        lote = r.json()
        filas += lote
        if len(lote) < paso:
            return filas


def main() -> None:
    consola_utf8()
    con = conectar()
    contratos, origen, omitidos = {}, {}, set()
    with httpx.Client(timeout=180, headers={"User-Agent": "piloto-datos/1.0"}) as cli:
        for nombre, where in FILTROS.items():
            filas = traer(cli, DS_CONTRATOS, where, CAMPOS)
            nuevos = 0
            for f in filas:                       # el conjunto repite la fila por rubro presupuestal
                if RX_NOMBRA_BENEFICIARIO.search(f.get("detalle_del_objeto_a_contratar") or "") or \
                        RX_NOMBRA_BENEFICIARIO.search(f.get("objeto_del_contrato_a_la") or ""):
                    omitidos.add(f.get("uid"))
                    continue
                if f.get("uid") and f["uid"] not in contratos:
                    contratos[f["uid"]] = f
                    origen[f["uid"]] = nombre
                    nuevos += 1
            print(f"  {nombre}: {len(filas)} filas, {nuevos} contratos nuevos")
        constancias = sorted({c["numero_de_constancia"] for c in contratos.values() if c.get("numero_de_constancia")})
        archivos = []
        for i in range(0, len(constancias), 60):
            lote = ", ".join(f"'{c}'" for c in constancias[i:i + 60])
            archivos += traer(cli, DS_ARCHIVOS, f"numero_de_constancia in ({lote})",
                              "identificador, descripcion, nombrearchivo, extension, tama_o, fecha_creacion, "
                              "numero_de_constancia, ruta_descarga")
    guardar_json(CRUDOS / "secop1" / "contratos.json", list(contratos.values()))
    guardar_json(CRUDOS / "secop1" / "archivos.json", archivos)

    for fid, nombre, url in (("secop1_contratos", "SECOP I - Procesos de Compra Pública", "https://www.datos.gov.co/d/f789-7hwg"),
                             ("secop1_archivos", "SECOP I - Archivos Descarga 2023-2027", "https://www.datos.gov.co/d/ps88-5e3v")):
        upsert(con, "fuentes", {"id": fid, "nombre": nombre, "tipo": "secop", "url": url, "fecha_corte": None,
                                "descargada_en": ahora(), "sha256": None})

    por_constancia: dict[str, set] = {}
    for uid, c in contratos.items():
        cid = f"S1.{uid}"
        ent_id = f"secop1_{c.get('c_digo_de_la_entidad') or c.get('nit_de_la_entidad')}"
        orden = "Nacional" if "NACIONAL" in norm(c.get("orden_entidad") or "") else "Territorial"
        upsert(con, "entidades", {"id": ent_id, "nombre": c.get("nombre_entidad"),
                                  "tipo": tipo_entidad(c.get("nombre_entidad") or "", orden),
                                  "nit": normalizar_documento(c.get("nit_de_la_entidad")), "municipio": c.get("municipio_entidad"),
                                  "departamento": c.get("departamento_entidad"), "orden": orden})
        objeto = c.get("detalle_del_objeto_a_contratar") or c.get("objeto_del_contrato_a_la")
        obj_n = norm(objeto)
        doc = normalizar_documento(c.get("identificacion_del_contratista"))
        tipo = c.get("tipo_de_contrato") or ""
        natural = "DULA" in norm(c.get("tipo_identifi_del_contratista") or "") or es_persona_natural(doc)
        upsert(con, "contratos", {
            "id_contrato": cid, "referencia": c.get("numero_de_contrato"), "proceso": c.get("numero_de_constancia"),
            "entidad_id": ent_id, "programa_id": None, "contratista": c.get("nom_razon_social_contratista"),
            "documento_contratista": doc,
            # mismo rótulo que SECOP II para que las reglas de personal apliquen igual
            "tipo_contrato": "Prestación de servicios" if norm(tipo).startswith("PRESTACION DE SERVICIOS") else tipo,
            "modalidad": c.get("modalidad_de_contratacion"),
            "justificacion_modalidad": c.get("causal_de_otras_formas_de") or c.get("nombre_regimen_de_contratacion"),
            "objeto": objeto,
            "valor": num(c.get("valor_contrato_con_adiciones")) or num(c.get("cuantia_contrato")),
            "valor_facturado": None, "valor_pagado": None,          # SECOP I no publica pagos
            "fecha_firma": fecha(c.get("fecha_de_firma_del_contrato")), "fecha_inicio": fecha(c.get("fecha_ini_ejec_contrato")),
            "fecha_fin": fecha(c.get("fecha_fin_ejec_contrato")), "estado": c.get("estado_del_proceso"),
            "municipio": c.get("municipio_entidad"), "departamento": c.get("departamento_entidad"),
            "url_proceso": (c.get("ruta_proceso_en_secop_i") or {}).get("url"), "origen": origen[uid],
            "valor_tablero": None, "fuente_id": "secop1_contratos",
            "canaliza_apoyos": int(bool(RX_APOYOS.search(obj_n)) and not RX_NO_APOYOS.search(obj_n)
                                   and not (norm(tipo).startswith("PRESTACION DE SERVICIOS") and natural)),
            "operador_mencionado": None,
        })
        if c.get("numero_de_constancia"):
            por_constancia.setdefault(c["numero_de_constancia"], set()).add(cid)

    n_docs = 0
    for d in archivos:
        did = f"S1.{d['identificador']}"
        cands = por_constancia.get(d.get("numero_de_constancia"), set())
        cid = next(iter(cands)) if len(cands) == 1 else None        # varios contratos en el proceso: queda sin asignar
        if con.execute("SELECT 1 FROM documentos WHERE id_documento = ?", (did,)).fetchone():
            con.execute("UPDATE documentos SET contrato_id = COALESCE(?, contrato_id) WHERE id_documento = ?", (cid, did))
            continue
        ext = (d.get("extension") or "").lower()
        # en SECOP I el nombre del archivo es un código; lo que dice qué es va en la descripción
        nombre = (d.get("descripcion") or d.get("nombrearchivo") or did).strip()
        upsert(con, "documentos", {
            "id_documento": did, "contrato_id": cid, "proceso": d.get("numero_de_constancia"),
            "nombre_archivo": nombre if nombre.lower().endswith(ext) else nombre + ext, "extension": ext.lstrip("."),
            "tamano": int(num(d.get("tama_o")) or 0), "fecha_carga": fecha(d.get("fecha_creacion")),
            "url": d.get("ruta_descarga"), "etapa": None, "categoria": None, "periodo": None, "confianza": None,
            "metodo_clasificacion": None, "ruta_local": None, "sha256": None, "paginas": None, "tiene_texto": None,
            "resumen_texto": None,
        })
        n_docs += 1
    con.commit()

    print(f"SECOP I: {len(contratos)} contratos, {len(archivos)} archivos ({n_docs} nuevos); "
          f"{len(omitidos)} descartados por nombrar a un beneficiario")
    for r in con.execute("SELECT origen, count(*) n, sum(valor) v, sum(canaliza_apoyos) ap FROM contratos "
                         "WHERE origen LIKE 'secop1%' GROUP BY 1"):
        print(f"  {r['origen']:22s} {r['n']:4d} contratos  ${(r['v'] or 0) / 1e6:>10,.0f} M  canalizan apoyos: {r['ap']}")


if __name__ == "__main__":
    main()
