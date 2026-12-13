"""
Paso 4. Descarga de SECOP los documentos que sirven para medir, con semáforo.

Qué baja (no los 17.000):
  - documentos de ejecución de cualquier contrato: informes, cuentas de cobro, planillas,
    órdenes de pago, modificaciones, actas de cierre;
  - TODOS los documentos de los contratos que canalizan apoyos y de los interadministrativos,
    porque ahí aparecen el subcontrato con el operador de pago y lo que se giró;
  - TODOS los documentos de los contratos de subsidios o apoyos (p11b: enlazados a un programa o en
    alcance de apoyos, otros subsidios o dudosos), para seguirlos hasta donde haya soporte.

Los documentos de SECOP II se bajan por su id; los de SECOP I (id «S1.…») por la URL que publica el
conjunto de archivos de SECOP I.

Los archivos quedan en datos/docs/<id_contrato>/<id_documento>_<nombre>. Si ya existen no se
vuelven a bajar (se puede cortar y retomar). Actualiza documentos.ruta_local y sha256.

    python piloto_cali/p04_descargar.py --concurrencia 12
"""

from __future__ import annotations

import argparse
import asyncio
import re
import sys

import httpx

from comun import DOCS, conectar, consola_utf8, sha256_archivo
from descargar_contratos import descargar_documento
from descargar_secop import HEADERS

CATEGORIAS = ("informe_supervision", "informe_contratista", "cuenta_cobro", "seguridad_social",
              "orden_pago", "modificacion", "acta_cierre", "paquete_contractual")

SQL = f"""
SELECT d.id_documento, d.contrato_id, d.nombre_archivo, d.url
FROM documentos d JOIN contratos c ON c.id_contrato = d.contrato_id
WHERE d.categoria IN ({', '.join('?' for _ in CATEGORIAS)})
   OR c.canaliza_apoyos = 1
   OR c.justificacion_modalidad LIKE '%nteradministrativ%'
   OR (d.categoria = 'otro' AND (upper(d.nombre_archivo) LIKE '%CUOTA%' OR upper(d.nombre_archivo) LIKE '%PAGO%'))
   {{alcance}}
ORDER BY c.canaliza_apoyos DESC, d.contrato_id
"""
SQL_ALCANCE = """OR d.contrato_id IN (SELECT contrato_id FROM contrato_programa
                         UNION SELECT contrato_id FROM contrato_alcance
                               WHERE alcance IN ('apoyo_afectados_sismo', 'subsidio_otro', 'dudoso'))"""


# Documentos sin categoría ni etapa confiable después de reglas y Jev sobre el nombre: se bajan para leerlos.
SQL_DUDOSOS = """
SELECT d.id_documento, COALESCE(d.contrato_id, 'sin_contrato') AS contrato_id, d.nombre_archivo, d.url
FROM documentos d
WHERE d.ruta_local IS NULL
  AND NOT (COALESCE(d.confianza, 0) >= 0.85 OR d.metodo_clasificacion = 'jev' OR COALESCE(d.confianza_etapa, 0) >= 0.7)
  AND COALESCE(d.tamano, 0) <= ?
ORDER BY d.contrato_id
"""


# Documentos del contrato (contrato, paquete, estudios previos) que faltan para leer las obligaciones de los
# contratos cuyos informes p09 no pudo partir: p09b los necesita.
SQL_OBLIGACIONES = """
SELECT d.id_documento, d.contrato_id, d.nombre_archivo, d.url
FROM documentos d
WHERE d.ruta_local IS NULL
  AND d.categoria IN ('contrato', 'paquete_contractual', 'estudios_previos')
  AND d.contrato_id IN (SELECT a.contrato_id FROM actividades_informe a WHERE a.resultado = 'sin_obligaciones')
  AND COALESCE(d.tamano, 0) <= ?
ORDER BY d.contrato_id
"""


async def bajar_por_url(client, sem, f, carpeta, progreso) -> dict:
    """SECOP I: el conjunto de archivos publica la URL de descarga de cada documento."""
    doc_id = f["id_documento"]
    carpeta.mkdir(parents=True, exist_ok=True)
    existentes = [p for p in carpeta.glob(f"{doc_id}_*") if not p.name.endswith(".part")]
    if existentes:
        progreso["omitidos"] += 1
        return {"id_documento": doc_id, "estado": "ya_existia", "archivo": str(existentes[0])}
    nombre = re.sub(r'[\\/:*?"<>|\s]+', "_", f["nombre_archivo"] or "documento")[-120:]
    ruta = carpeta / f"{doc_id}_{nombre}"
    error = "sin URL"
    async with sem:
        for intento in range(3 if f["url"] else 0):
            try:
                r = await client.get(f["url"])
                r.raise_for_status()
                if not r.content or r.content[:15].lstrip().lower().startswith((b"<!doctype", b"<html")):
                    error = "la URL devolvió una página y no el archivo"
                    break
                parcial = ruta.with_name(ruta.name + ".part")
                parcial.write_bytes(r.content)
                parcial.replace(ruta)
                progreso["ok"] += 1
                print(f"  OK  [{progreso['ok'] + progreso['err']}/{progreso['total']}] {ruta}")
                return {"id_documento": doc_id, "estado": "ok", "archivo": str(ruta)}
            except (httpx.TransportError, httpx.HTTPStatusError) as e:
                error = str(e)
                await asyncio.sleep(2 ** intento)
    progreso["err"] += 1
    print(f"  ERR {doc_id}: {error}", file=sys.stderr)
    return {"id_documento": doc_id, "estado": "error", "error": error}


async def bajar(filas, concurrencia: int) -> list[dict]:
    sem = asyncio.Semaphore(concurrencia)
    progreso = {"ok": 0, "err": 0, "omitidos": 0, "total": len(filas)}
    limites = httpx.Limits(max_connections=concurrencia, max_keepalive_connections=concurrencia)
    async with httpx.AsyncClient(headers=HEADERS, limits=limites, follow_redirects=True,
                                 timeout=httpx.Timeout(180, connect=30)) as client:
        tareas = [(bajar_por_url(client, sem, f, DOCS / re.sub(r'[\\/:*?"<>|]', "_", f["contrato_id"]), progreso)
                   if f["id_documento"].startswith("S1.") else
                   descargar_documento(client, sem, {"id_documento": f["id_documento"]},
                                       DOCS / re.sub(r'[\\/:*?"<>|]', "_", f["contrato_id"]), progreso))
                  for f in filas]
        res = await asyncio.gather(*tareas)
    print(f"Descargados {progreso['ok']}, ya existían {progreso['omitidos']}, errores {progreso['err']}")
    return res


def main() -> None:
    consola_utf8()
    ap = argparse.ArgumentParser()
    ap.add_argument("--concurrencia", type=int, default=12)
    ap.add_argument("--max", type=int, help="Bajar como máximo N documentos (para probar)")
    ap.add_argument("--dudosos", action="store_true",
                    help="Bajar los documentos que siguen sin categoría ni etapa confiable")
    ap.add_argument("--max-mb", type=float, default=25, help="Con --dudosos u --obligaciones: tamaño máximo por archivo")
    ap.add_argument("--obligaciones", action="store_true",
                    help="Bajar contrato, paquete y estudios previos de los contratos cuyos informes quedaron sin obligaciones")
    args = ap.parse_args()

    con = conectar()
    if args.dudosos:
        filas = con.execute(SQL_DUDOSOS, (int(args.max_mb * 1024 * 1024),)).fetchall()
    elif args.obligaciones:
        hay = {r[0] for r in con.execute("SELECT name FROM sqlite_master")}
        filas = con.execute(SQL_OBLIGACIONES, (int(args.max_mb * 1024 * 1024),)).fetchall() if "actividades_informe" in hay else []
    else:
        hay = {r[0] for r in con.execute("SELECT name FROM sqlite_master")}
        alcance = SQL_ALCANCE if {"contrato_programa", "contrato_alcance"} <= hay else ""
        filas = con.execute(SQL.format(alcance=alcance), CATEGORIAS).fetchall()
    if args.max:
        filas = filas[: args.max]
    print(f"{len(filas)} documentos por descargar o verificar")
    resultados = asyncio.run(bajar(filas, args.concurrencia))

    for r in resultados:
        if r.get("archivo"):
            from pathlib import Path
            ruta = Path(r["archivo"])
            con.execute("UPDATE documentos SET ruta_local = ?, sha256 = ? WHERE id_documento = ?",
                        (str(ruta), sha256_archivo(ruta), r["id_documento"]))
    con.commit()


if __name__ == "__main__":
    main()
