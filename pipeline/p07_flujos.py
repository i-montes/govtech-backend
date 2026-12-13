"""
Paso 7. Arma el flujo de la plata (tabla `flujos`) y exporta el Sankey.

Tramos, de arriba hacia abajo:
  1. Fuente → Alcaldía            PAE: costo planeado por fuente (Nación, municipio...)       etapa planeado
                                  (es el costo del plan, NO plata girada: va en su propia etapa)
  1b. Nación → Alcaldía           giros de la Nación (semillas/giros_nacion.csv, p. ej. UNGRD arriendo)  etapa girado
  2. Alcaldía → organismo         Rentas reorientadas (Hacienda): asignado, RP, pagos         asignado/contratado/pagado
  3. Entidad → contratista        SECOP: valor del contrato y valor pagado                    contratado/pagado
     (los convenios interadministrativos son entidad → entidad)
  4. Intermediario → operador     documentos del contrato que nombran al operador (MOVii...)  girado
  5. Operador → beneficiarios     tablero de Cali, hoja SUBSIDIOS                             girado
  Brechas (tipo empieza por "brecha"): lo que no tiene soporte público.
    brecha_sin_contrato  el operador reporta dispersión pero no hay contrato ni documento que muestre cómo le llegó la plata
                         (sale de quien recibió el giro de la Nación; si no hay giro, de "Origen sin soporte público")
    brecha_saldo         lo girado por la Nación que no aparece dispersado en el tablero (ojo: fechas de corte distintas)

Salida: datos/salidas/sankey.json  {nodes:[{id,name,tipo}], links:[{source,target,value,etapa,tipo,evidencias}]}
Los contratos de prestación de servicios a personas naturales se agrupan por entidad.

    python piloto_cali/p07_flujos.py
"""

from __future__ import annotations

import json
from collections import defaultdict

import csv

from comun import CRUDOS, RAIZ, SALIDAS, conectar, consola_utf8, es_persona_natural, guardar_json, norm, upsert

CALI = ("cali_alcaldia", "Alcaldía de Santiago de Cali", "alcaldia")
FUENTES_PAE = {"nacional": ("nacion", "Gobierno nacional", "nacion"),
               "departamental": ("gob_valle", "Gobernación del Valle", "gobernacion"),
               "municipal": ("cali_recursos_propios", "Recursos propios de Cali", "alcaldia"),
               "privado": ("privados", "Sector privado", "privado")}
SIN_SOPORTE = ("sin_soporte", "Origen sin soporte público", "brecha")
NOMBRE_OPERADOR = {"MOVII": "MOVii", "SUPERGIROS": "SuperGIROS", "EFECTY": "Efecty", "NEQUI": "Nequi"}


def main() -> None:
    consola_utf8()
    con = conectar()
    con.execute("DELETE FROM flujos")
    filas = []

    def flujo(o, dd, etapa, tipo, monto, ev_tipo, ev_id, conf=1.0, n=None, fecha=None):
        if not monto or monto <= 0:
            return
        filas.append((o[0], o[1], o[2], dd[0], dd[1], dd[2], etapa, tipo, float(monto), n, fecha, ev_tipo, ev_id, conf))

    # 1. PAE: fuentes de financiación del plan de acción (costo planeado)
    pae = json.loads((CRUDOS / "cali" / "pae.json").read_text(encoding="utf-8"))["data"]["actividades"]
    suma = defaultdict(float)
    for a in pae:
        for campo, nodo in FUENTES_PAE.items():
            if a.get(campo):
                suma[nodo] += a[campo]
    for nodo, v in suma.items():
        flujo(nodo, CALI, "planeado", "plan_accion_costo", v, "fuente", "cali_api_pae")

    # 1b. Giros de la Nación a la Alcaldía (prensa / resoluciones): semillas/giros_nacion.csv
    giros = list(csv.DictReader((RAIZ / "semillas" / "giros_nacion.csv").open(encoding="utf-8-sig")))
    giro_por_programa = {}
    for i, g in enumerate(giros, 1):
        fid = f"giro_nacion_{i}"
        upsert(con, "fuentes", {"id": fid, "nombre": f"{g['origen_nombre']} → {g['destino_nombre']}: {g['norma']}",
                                "tipo": "web", "url": g["fuente_url"], "fecha_corte": g["fecha_corte"]})
        o = (g["origen_id"], g["origen_nombre"], g["origen_tipo"])
        dd = (g["destino_id"], g["destino_nombre"], g["destino_tipo"])
        flujo(o, dd, "girado", "giro_nacion", float(g["monto"]), "fuente", fid, conf=0.7, fecha=g["fecha_corte"])
        g["_dest"], g["_fid"], g["_dispersado"] = dd, fid, 0.0
        for prog in filter(None, g["programas_destino"].split("|")):
            giro_por_programa[prog] = g

    # 2. Rentas reorientadas: ejecución presupuestal por organismo (asignado → RP → pagos)
    rr = json.loads((CRUDOS / "cali" / "rentas-reorientadas.json").read_text(encoding="utf-8"))["data"]["tablas"][0]
    for f in rr["filas"]:
        org = (f"cali_org:{norm(f['c1'])}", f"Cali · {f['c1']}", "alcaldia")
        flujo(CALI, org, "asignado", "presupuesto", f.get("c2"), "fuente", "cali_api_rentas")
        flujo(CALI, org, "contratado", "registro_presupuestal", f.get("c3"), "fuente", "cali_api_rentas")
        flujo(CALI, org, "pagado", "pago_presupuestal", f.get("c4"), "fuente", "cali_api_rentas")

    entradas_op = defaultdict(float)     # (operador, programa) → plata que le llegó con soporte documental

    # 3. Contratos SECOP: entidad → contratista (o entidad → entidad en interadministrativos)
    for c in con.execute("""SELECT c.*, e.nombre AS ent_nombre, e.tipo AS ent_tipo FROM contratos c
                            LEFT JOIN entidades e ON e.id = c.entidad_id"""):
        ent = (c["entidad_id"], c["ent_nombre"], c["ent_tipo"])
        doc = c["documento_contratista"] or ""
        ctr = f"ctr:{doc}" if doc.isdigit() else f"ctr:{norm(c['contratista'] or 'sin nombre')}"   # "No Definido"
        inter = "nteradministrativ" in (c["justificacion_modalidad"] or "")
        if inter:
            dest = (ctr, c["contratista"], "entidad_publica")
            tipo = "convenio_interadministrativo"
        elif c["canaliza_apoyos"]:
            dest = (ctr, c["contratista"], "intermediario")
            tipo = "convenio_apoyos"
        elif (c["tipo_contrato"] or "").startswith("Prestaci") and es_persona_natural(doc):
            dest = (f"ps:{c['entidad_id']}", f"Contratistas PS · {c['ent_nombre']}", "contratistas_ps")
            tipo = "contrato_ps"
        else:
            dest = (ctr, c["contratista"], "contratista")
            tipo = "contrato"
        flujo(ent, dest, "contratado", tipo, c["valor"], "contrato", c["id_contrato"], fecha=c["fecha_firma"])
        flujo(ent, dest, "pagado", tipo, c["valor_pagado"], "contrato", c["id_contrato"], fecha=c["fecha_firma"])

        # 4. intermediario → operador, según sus documentos
        # (sólo en contratos que canalizan apoyos: en los demás el "operador" suele ser la cuenta del contratista)
        if c["operador_mencionado"] and (c["canaliza_apoyos"] or inter):
            # sólo lo que reportan documentos de ejecución o cierre (los previos traen lo planeado); un archivo repetido cuenta una vez
            girado = con.execute("""SELECT sum(v) FROM (SELECT DISTINCT COALESCE(d.sha256, d.nombre_archivo), x.valor_num AS v
                                    FROM extracciones x JOIN documentos d ON d.id_documento = x.id_documento
                                    WHERE d.contrato_id = ? AND x.campo = 'monto_dispersado'
                                      AND d.etapa IN ('ejecucion', 'cierre'))""",
                                 (c["id_contrato"],)).fetchone()[0]
            ops = c["operador_mencionado"].split(",")
            for op in ops:
                entradas_op[(f"op:{op}", c["programa_id"])] += (girado or 0) / len(ops)
                flujo((ctr, c["contratista"], "intermediario"),
                      (f"op:{op}", NOMBRE_OPERADOR.get(op, op.title()), "operador_pago"), "girado", "subcontrato_dispersion",
                      (girado or 0) / len(ops), "contrato", c["id_contrato"], conf=0.6)

    # 5. operador → beneficiarios (tablero SUBSIDIOS) + brecha si el operador no tiene entrada documentada
    for a in con.execute("SELECT * FROM ayudas WHERE es_agregada = 1 AND canal IS NOT NULL"):
        op = (f"op:{a['canal']}", NOMBRE_OPERADOR.get(a["canal"], a["canal"].title()))
        opn = (op[0], op[1], "operador_pago")
        benef = (f"benef:{a['municipio']}", f"Beneficiarios en {a['municipio']}", "beneficiarios")
        flujo(opn, benef, "girado", "dispersion", a["monto"], "ayuda", a["id"], n=a["n_beneficiarios"], fecha=a["fecha"])
        hueco = a["monto"] - entradas_op.get((op[0], a["programa_id"]), 0)
        giro = giro_por_programa.get(a["programa_id"])
        if giro:
            giro["_dispersado"] += a["monto"]
        if hueco > 0:
            flujo(giro["_dest"] if giro else SIN_SOPORTE, opn, "girado", "brecha_sin_contrato", hueco,
                  "ayuda", a["id"], conf=0.0, fecha=a["fecha"])
    for g in giros:
        saldo = float(g["monto"]) - g["_dispersado"]
        if g["programas_destino"] and saldo > 0:
            flujo(g["_dest"], ("saldo_sin_dispersion", "Girado por la Nación sin dispersión reportada", "brecha"),
                  "girado", "brecha_saldo", saldo, "fuente", g["_fid"], conf=0.0, fecha=g["fecha_corte"])

    con.executemany("""INSERT INTO flujos (origen_id, origen_nombre, origen_tipo, destino_id, destino_nombre,
                       destino_tipo, etapa, tipo, monto, n_beneficiarios, fecha, evidencia_tipo, evidencia_id, confianza)
                       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)""", filas)
    con.commit()

    # Sankey: agrega por (origen, destino, etapa, tipo)
    nodos, links = {}, defaultdict(lambda: {"value": 0.0, "evidencias": 0, "n_beneficiarios": 0})
    for r in con.execute("SELECT * FROM flujos"):
        nodos[r["origen_id"]] = {"id": r["origen_id"], "name": r["origen_nombre"], "tipo": r["origen_tipo"]}
        nodos[r["destino_id"]] = {"id": r["destino_id"], "name": r["destino_nombre"], "tipo": r["destino_tipo"]}
        k = (r["origen_id"], r["destino_id"], r["etapa"], r["tipo"])
        links[k]["value"] += r["monto"]
        links[k]["evidencias"] += 1
        links[k]["n_beneficiarios"] += r["n_beneficiarios"] or 0
    guardar_json(SALIDAS / "sankey.json", {
        "nota": "Montos en pesos. Filtrar por 'etapa' (planeado, asignado, contratado, pagado, girado) para no sumar "
                "etapas distintas. 'planeado' es el costo del plan de acción, no plata movida. Los tipos que "
                "empiezan por 'brecha' son huecos sin soporte público.",
        "nodes": list(nodos.values()),
        "links": [{"source": k[0], "target": k[1], "etapa": k[2], "tipo": k[3], **v} for k, v in links.items()],
    })
    print(f"{len(filas)} aristas de flujo, {len(nodos)} nodos, {len(links)} enlaces en el Sankey")
    for etapa, tipo, n, total in con.execute("SELECT etapa, tipo, count(*), sum(monto) FROM flujos GROUP BY 1, 2 ORDER BY 1, 4 DESC"):
        print(f"  {etapa:11s} {tipo:28s} {n:5d}  ${total / 1e6:>14,.0f} M")


if __name__ == "__main__":
    main()
