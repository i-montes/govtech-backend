"""
Paso 1. Ingesta de fuentes no-SECOP:
  - semillas/programas.csv: programas de apoyo de Cali, Pereira, Manizales y Nación.
    El piloto sigue la cadena sólo de recursos públicos. Los programas de plata privada (donaciones de empresas) de
    la semilla y los «aliados privados» del tablero se cargan como sector privado (entidad tipo 'privado', id
    `privado_*`): quedan de referencia y para cruzar duplicidades, pero no entran en la cadena de seguimiento.
  - API del tablero "Transparencia en la emergencia" de la Alcaldía de Cali
    (https://transparenciaenlaemergencia.ia.cali.gov.co/api/v1/<recurso>).

Carga entidades, programas, ayudas agregadas (hoja SUBSIDIOS), agregados_geo y los
contratos de urgencia del tablero (hoja Contratos_Urg), que el paso 2 completa con SECOP.

    python piloto_cali/p01_fuentes_cali.py
"""

from __future__ import annotations

import csv
import json

import httpx

from comun import (CALI_API, CRUDOS, RAIZ, ahora, conectar, consola_utf8, fecha, num,
                   sha256_bytes, upsert)

RECURSOS = [
    "subsidios", "contratos", "demoliciones", "aliados-privados", "pae", "rentas-reorientadas",
    "resumen", "tipos-ayuda", "destinos", "ingresos_total", "internacional", "municipios",
    "puntos-colapso", "situacion", "hoteles", "apartamentos", "vistete-de-esperanza", "dona-vistete",
]


def descargar_api_cali() -> dict[str, dict]:
    datos = {}
    with httpx.Client(timeout=120, headers={"User-Agent": "Mozilla/5.0"}) as c:
        for r in RECURSOS:
            resp = c.get(CALI_API + r)
            resp.raise_for_status()
            (CRUDOS / "cali").mkdir(exist_ok=True)
            (CRUDOS / "cali" / f"{r}.json").write_bytes(resp.content)
            datos[r] = {"json": resp.json(), "sha": sha256_bytes(resp.content)}
    return datos


def cargar_programas(con) -> None:
    with open(RAIZ / "semillas" / "programas.csv", encoding="utf-8") as f:
        filas = list(csv.DictReader(f))
    upsert(con, "fuentes", {"id": "semilla_programas", "nombre": "Programas de apoyo (prensa y sitios oficiales)",
                            "tipo": "web", "url": None, "fecha_corte": None,
                            "descargada_en": ahora(), "sha256": None})
    privados = [p["id"] for p in filas if p["entidad_tipo"] == "privado"]   # se cargan como sector privado (referencia)
    for p in filas:
        upsert(con, "entidades", {"id": p["entidad_id"], "nombre": p["entidad_nombre"],
                                  "tipo": p["entidad_tipo"], "nit": None,
                                  "municipio": p["municipio"] or None, "departamento": None, "orden": None})
        if p["operador_id"]:
            upsert(con, "entidades", {"id": p["operador_id"], "nombre": p["operador_nombre"],
                                      "tipo": "operador_pago", "nit": None, "municipio": None,
                                      "departamento": None, "orden": None})
        upsert(con, "programas", {
            "id": p["id"], "nombre": p["nombre"], "entidad_id": p["entidad_id"],
            "operador_id": p["operador_id"] or None, "municipio": p["municipio"] or None,
            "tipo_apoyo": p["tipo_apoyo"], "poblacion": p["poblacion"],
            "incluye_informales": int(p["incluye_informales"]) if p["incluye_informales"] else None,
            "monto_anunciado": num(p["monto_anunciado"]), "norma": p["norma"] or None,
            "fecha_inicio": None, "fecha_fin": None, "fuente_id": "semilla_programas",
            "url_referencia": p["url_referencia"],
        })
    print(f"  {len(filas)} programas semilla ({len(privados)} de plata privada, como sector privado: {', '.join(privados) or 'ninguno'})")


ARRIENDO = "ps_ungrd_arriendo"


def canal_de(operador: str) -> str:
    """Nombre del operador de pago del tablero → canal (MOVI y MOVII son el mismo)."""
    o = "".join(ch for ch in operador.upper() if ch.isalnum())
    return "MOVII" if o.startswith("MOVI") else o


DIVIPOLA_CALI = "76001"   # código DANE de Santiago de Cali

def cargar_subsidios(con, rec: dict) -> None:
    meta, data = rec["json"]["meta"], rec["json"]["data"]
    upsert(con, "fuentes", {"id": "cali_api_subsidios", "nombre": meta.get("fuente"), "tipo": "api",
                            "url": CALI_API + "subsidios", "fecha_corte": data.get("corteTexto"),
                            "descargada_en": ahora(), "sha256": rec["sha"]})
    # La hoja SUBSIDIOS es el apoyo de arriendo de la UNGRD (Res. 0765) pagado en Cali por dos operadores: un programa,
    # dos canales. Cada grupo del tablero queda como una ayuda agregada del programa con su canal.
    con.execute("DELETE FROM agregados_geo WHERE programa_id = ?", (ARRIENDO,))
    mapa_estado = {"CONFIRMADA": "confirmada", "PAGADO": "reportada"}
    for g in data["grupos"]:
        prog = ARRIENDO
        canal = canal_de(g["operador"])
        upsert(con, "ayudas", {
            "id": f"{prog}_{canal.lower()}_{g['estado'].lower()}", "id_protegido": None, "entidad_id": "cali_alcaldia",
            "programa_id": prog, "canal": canal, "monto": g["monto"], "tipo": "transferencia",
            "fecha": "2026-10-01", "fuente": "agregado", "fuente_id": "cali_api_subsidios",
            # 'PAGADO' es lo que dice la entidad; para nosotros sigue 'reportada' hasta que el
            # beneficiario confirme. Conservamos el estado original en estado_fuente.
            "estado": mapa_estado.get(g["estado"], "reportada"), "estado_fuente": g["estado"],
            "municipio": "Cali", "divipola": DIVIPOLA_CALI, "comuna": None, "es_agregada": 1, "n_beneficiarios": g["registros"],
        })
        for pt in g.get("puntos", []):
            con.execute("INSERT INTO agregados_geo (programa_id, estado_fuente, lat, lng, n, canal) VALUES (?,?,?,?,?,?)",
                        (prog, g["estado"], pt["lat"], pt["lng"], pt["peso"], canal))
        print(f"  ayuda agregada {prog} por {canal}: {g['registros']:,} registros, ${g['monto']:,.0f} ({g['estado']})")


def cargar_contratos_tablero(con, rec: dict) -> None:
    meta, items = rec["json"]["meta"], rec["json"]["data"]["items"]
    upsert(con, "fuentes", {"id": "cali_api_contratos", "nombre": meta.get("fuente"), "tipo": "api",
                            "url": CALI_API + "contratos", "fecha_corte": meta.get("corte"),
                            "descargada_en": ahora(), "sha256": rec["sha"]})
    # Se guardan por referencia; el paso 2 los reemplaza con el registro SECOP (id CO1.PCCNTR).
    (CRUDOS / "cali" / "contratos_tablero_referencias.json").write_text(
        json.dumps([{"referencia": i["numero"], "valor_tablero": i["valor"], "organismo": i["organismo"],
                     "secop": i.get("secop")} for i in items], ensure_ascii=False), encoding="utf-8")
    print(f"  {len(items)} contratos de urgencia en el tablero (se cruzan con SECOP en el paso 2)")


def cargar_aliados(con, rec: dict) -> None:
    for a in rec["json"]["data"]["aliados"]:
        slug = "privado_" + "".join(ch for ch in a["nombre"].lower() if ch.isalnum())[:40]
        upsert(con, "entidades", {"id": slug, "nombre": a["nombre"], "tipo": "privado", "nit": None,
                                  "municipio": "Cali", "departamento": "Valle del Cauca", "orden": None})
        upsert(con, "programas", {
            "id": slug + "_aporte", "nombre": f"Aporte {a['nombre']} ({a.get('modalidad')})",
            "entidad_id": slug, "operador_id": None, "municipio": "Cali", "tipo_apoyo": a.get("modalidad"),
            "poblacion": a.get("destino"), "incluye_informales": None,
            "monto_anunciado": (a.get("aporteMillones") or 0) * 1e6 or None, "norma": None,
            "fecha_inicio": None, "fecha_fin": None, "fuente_id": "cali_api_subsidios",
            "url_referencia": "https://transparenciaenlaemergencia.ia.cali.gov.co/",
        })


def main() -> None:
    consola_utf8()
    con = conectar()
    print("Programas semilla...")
    cargar_programas(con)
    print("API tablero Cali...")
    datos = descargar_api_cali()
    cargar_subsidios(con, datos["subsidios"])
    cargar_contratos_tablero(con, datos["contratos"])
    cargar_aliados(con, datos["aliados-privados"])      # sector privado: referencia, fuera de la cadena de seguimiento
    print(f"  {len(datos['aliados-privados']['json']['data']['aliados'])} aliados privados del tablero, cargados como sector privado")
    con.commit()
    print(f"Crudos en {CRUDOS / 'cali'}")


if __name__ == "__main__":
    main()
