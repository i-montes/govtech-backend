"""
Dado un filtro sobre «SECOP II - Contratos Electrónicos» (jbjy-vk9h), busca cada
contrato, sus facturas (ibyt-yi2f) y sus documentos («Archivos Descarga Histórico»,
una tabla por año) en datos.gov.co (API SODA 2) y descarga los documentos de SECOP
en paralelo, limitado por un semáforo.

Ejemplos:
    # Un contrato puntual
    python descargar_contratos.py --id CO1.PCCNTR.7282862

    # Todos los contratos de un contratista (cédula)
    python descargar_contratos.py --filtro documento_proveedor=1060649072

    # Filtro SoQL libre
    python descargar_contratos.py --where "nit_entidad='830114475' AND valor_del_contrato > 100000000" --limite 20

    # Solo metadatos, sin bajar archivos
    python descargar_contratos.py --id CO1.PCCNTR.7282862 --sin-descargar

Salida (por defecto en ./salida):
    contratos.json
    <id_contrato>/contrato.json
    <id_contrato>/facturas.json
    <id_contrato>/documentos.json
    <id_contrato>/docs/<id_documento>_<nombre del archivo>

Opcional: exporta SOCRATA_APP_TOKEN para que datos.gov.co no limite tanto las consultas.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import random
import re
import sys
from collections import defaultdict
from pathlib import Path

import httpx

from descargar_secop import HEADERS, descargar_async

SODA = "https://www.datos.gov.co/resource/{}.json"
DS_CONTRATOS = "jbjy-vk9h"
DS_FACTURAS = "ibyt-yi2f"
DS_ARCHIVOS = {
    2022: "kgcd-kt7i",
    2023: "3skv-9na7",
    2024: "nbae-kzan",
    2025: "h4m3-b4e2",
    2026: "dmgg-8hin",
}

PAGINA = 1000   # filas por página de la API
LOTE_IN = 50    # ids por consulta "campo in (...)"
REINTENTOS = 5


# ----------------------------------------------------------------- utilidades

def soql_str(valor: str) -> str:
    return "'" + str(valor).replace("'", "''") + "'"


def en_lotes(items: list, n: int):
    for i in range(0, len(items), n):
        yield items[i:i + n]


def guardar_json(ruta: Path, datos) -> None:
    ruta.parent.mkdir(parents=True, exist_ok=True)
    ruta.write_text(json.dumps(datos, ensure_ascii=False, indent=1), encoding="utf-8")


def carpeta_segura(nombre: str) -> str:
    return re.sub(r'[\\/:*?"<>|]', "_", nombre).strip()


# ------------------------------------------------------------------ API SODA

async def get_con_reintentos(client: httpx.AsyncClient, url: str, **kw) -> httpx.Response:
    for intento in range(REINTENTOS):
        try:
            resp = await client.get(url, **kw)
            if resp.status_code in (429, 500, 502, 503, 504):
                raise httpx.HTTPStatusError("reintentable", request=resp.request, response=resp)
            resp.raise_for_status()
            return resp
        except (httpx.TransportError, httpx.HTTPStatusError) as e:
            status = getattr(getattr(e, "response", None), "status_code", None)
            if status is not None and status not in (429, 500, 502, 503, 504):
                raise
            if intento == REINTENTOS - 1:
                raise
            await asyncio.sleep(2 ** intento + random.random())
    raise RuntimeError("inalcanzable")


async def soda(client, sem: asyncio.Semaphore, dataset: str, where: str | None = None,
               params: dict | None = None, limite: int | None = None) -> list[dict]:
    """Trae todas las filas que cumplen el filtro, paginando con $limit/$offset."""
    filas: list[dict] = []
    offset = 0
    while True:
        tam = PAGINA if limite is None else min(PAGINA, limite - len(filas))
        if tam <= 0:
            break
        q = {"$limit": tam, "$offset": offset, "$order": ":id", **(params or {})}
        if where:
            q["$where"] = where
        async with sem:
            resp = await get_con_reintentos(client, SODA.format(dataset), params=q, timeout=120)
        pagina = resp.json()
        filas.extend(pagina)
        if len(pagina) < tam:
            break
        offset += tam
    return filas


async def buscar_por_ids(client, sem, dataset: str, campo: str, ids: list[str]) -> list[dict]:
    """Consulta `campo in (...)` en lotes, en paralelo."""
    tareas = [
        soda(client, sem, dataset, where=f"{campo} in ({', '.join(soql_str(i) for i in lote)})")
        for lote in en_lotes(ids, LOTE_IN)
    ]
    resultados = await asyncio.gather(*tareas)
    return [fila for r in resultados for fila in r]


# ---------------------------------------------------------------- descargas

async def descargar_documento(client, sem: asyncio.Semaphore, doc: dict, carpeta: Path,
                              progreso: dict) -> dict:
    doc_id = doc["id_documento"]
    prefijo = f"{doc_id}_"
    carpeta.mkdir(parents=True, exist_ok=True)

    existentes = [p for p in carpeta.glob(f"{prefijo}*") if not p.name.endswith(".part")]
    if existentes:
        progreso["omitidos"] += 1
        return {"id_documento": doc_id, "estado": "ya_existia", "archivo": str(existentes[0])}

    async with sem:
        for intento in range(REINTENTOS):
            try:
                ruta = await descargar_async(client, doc_id, carpeta, prefijo=prefijo)
                progreso["ok"] += 1
                print(f"  OK  [{progreso['ok'] + progreso['err']}/{progreso['total']}] {ruta}")
                return {"id_documento": doc_id, "estado": "ok", "archivo": str(ruta)}
            except (httpx.TransportError, httpx.HTTPStatusError) as e:
                if intento == REINTENTOS - 1:
                    error = str(e)
                    break
                await asyncio.sleep(2 ** intento + random.random())
            except Exception as e:  # HTML en vez de archivo, etc.: no reintentar
                error = str(e)
                break
    progreso["err"] += 1
    print(f"  ERR {doc_id}: {error}", file=sys.stderr)
    return {"id_documento": doc_id, "estado": "error", "error": error}


# --------------------------------------------------------------------- main

def armar_where(args) -> str:
    partes = []
    if args.id:
        partes.append(f"id_contrato in ({', '.join(soql_str(i) for i in args.id)})")
    for f in args.filtro or []:
        campo, _, valor = f.partition("=")
        if not valor:
            sys.exit(f"--filtro mal formado: {f!r} (usa campo=valor)")
        partes.append(f"{campo.strip()} = {soql_str(valor.strip())}")
    if args.where:
        partes.append(f"({args.where})")
    if not partes:
        sys.exit("Indica al menos un filtro: --id, --filtro o --where")
    return " AND ".join(partes)


async def run(args) -> int:
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)

    soda_headers = {"Accept": "application/json"}
    if os.environ.get("SOCRATA_APP_TOKEN"):
        soda_headers["X-App-Token"] = os.environ["SOCRATA_APP_TOKEN"]

    sem_api = asyncio.Semaphore(args.concurrencia_api)
    sem_dl = asyncio.Semaphore(args.concurrencia)
    limites = httpx.Limits(max_connections=max(args.concurrencia, args.concurrencia_api) * 2)

    async with httpx.AsyncClient(headers=soda_headers, limits=limites) as api, \
               httpx.AsyncClient(headers=HEADERS, limits=limites, follow_redirects=True) as secop:

        # 1. Contratos
        where = armar_where(args)
        print(f"Buscando contratos: {where}")
        contratos = await soda(api, sem_api, DS_CONTRATOS, where=where, limite=args.limite)
        print(f"  {len(contratos)} contratos")
        if not contratos:
            return 0
        guardar_json(out / "contratos.json", contratos)

        ids_contrato = sorted({c["id_contrato"] for c in contratos})
        procesos = sorted({c["proceso_de_compra"] for c in contratos if c.get("proceso_de_compra")})
        proceso_a_contratos = defaultdict(set)
        for c in contratos:
            if c.get("proceso_de_compra"):
                proceso_a_contratos[c["proceso_de_compra"]].add(c["id_contrato"])

        # 2. Facturas y documentos, todo en paralelo
        anios = args.anios or sorted(DS_ARCHIVOS)
        print(f"Buscando facturas y documentos (años {', '.join(map(str, anios))})...")
        tareas = [buscar_por_ids(api, sem_api, DS_FACTURAS, "id_contrato", ids_contrato)]
        for a in anios:
            tareas.append(buscar_por_ids(api, sem_api, DS_ARCHIVOS[a], "n_mero_de_contrato", ids_contrato))
            if args.incluir_proceso and procesos:
                tareas.append(buscar_por_ids(api, sem_api, DS_ARCHIVOS[a], "proceso", procesos))
        resultados = await asyncio.gather(*tareas)
        facturas = resultados[0]

        # Agrupar documentos por contrato, sin duplicados
        docs_por_contrato: dict[str, dict[str, dict]] = defaultdict(dict)
        for filas in resultados[1:]:
            for d in filas:
                destinos = {d["n_mero_de_contrato"]} if d.get("n_mero_de_contrato") in ids_contrato \
                    else proceso_a_contratos.get(d.get("proceso"), set())
                for cid in destinos:
                    docs_por_contrato[cid][d["id_documento"]] = d

        facturas_por_contrato = defaultdict(list)
        for f in facturas:
            facturas_por_contrato[f["id_contrato"]].append(f)

        total_docs = sum(len(v) for v in docs_por_contrato.values())
        print(f"  {len(facturas)} facturas, {total_docs} documentos")

        # 3. Guardar metadatos por contrato
        for c in contratos:
            cid = c["id_contrato"]
            carpeta = out / carpeta_segura(cid)
            guardar_json(carpeta / "contrato.json", c)
            guardar_json(carpeta / "facturas.json", facturas_por_contrato.get(cid, []))
            guardar_json(carpeta / "documentos.json",
                         sorted(docs_por_contrato.get(cid, {}).values(),
                                key=lambda d: d.get("fecha_carga", "")))

        if args.sin_descargar:
            print(f"Listo (sin descargar). Metadatos en {out.resolve()}")
            return 0

        # 4. Descargar documentos con semáforo
        print(f"Descargando {total_docs} documentos (concurrencia {args.concurrencia})...")
        progreso = {"ok": 0, "err": 0, "omitidos": 0, "total": total_docs}
        tareas = [
            descargar_documento(secop, sem_dl, d, out / carpeta_segura(cid) / "docs", progreso)
            for cid, docs in docs_por_contrato.items()
            for d in docs.values()
        ]
        estados = await asyncio.gather(*tareas)
        guardar_json(out / "descargas.json", estados)

    print(f"\nListo: {progreso['ok']} descargados, {progreso['omitidos']} ya existían, "
          f"{progreso['err']} con error. Resultados en {out.resolve()}")
    return 1 if progreso["err"] else 0


def main() -> int:
    for stream in (sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8")
        except AttributeError:
            pass
    p = argparse.ArgumentParser(
        description="Busca contratos de SECOP II, sus facturas y documentos, y descarga los documentos.")
    p.add_argument("--id", nargs="+", help="Uno o varios id_contrato (CO1.PCCNTR.xxx)")
    p.add_argument("--filtro", action="append",
                   help="Igualdad campo=valor sobre jbjy-vk9h; se puede repetir. "
                        "Ej: documento_proveedor=1060649072")
    p.add_argument("--where", help="Cláusula SoQL libre sobre jbjy-vk9h")
    p.add_argument("--limite", type=int, help="Máximo de contratos a procesar")
    p.add_argument("--anios", type=int, nargs="+", choices=sorted(DS_ARCHIVOS),
                   help="Años de las tablas de archivos a consultar (por defecto todos)")
    p.add_argument("--incluir-proceso", action="store_true",
                   help="Incluir también los documentos del proceso de compra (sin número de contrato)")
    p.add_argument("--concurrencia", type=int, default=4, help="Descargas simultáneas a SECOP")
    p.add_argument("--concurrencia-api", type=int, default=4, help="Consultas simultáneas a datos.gov.co")
    p.add_argument("--out", default="salida", help="Carpeta de salida")
    p.add_argument("--sin-descargar", action="store_true", help="Solo guardar metadatos")
    args = p.parse_args()
    return asyncio.run(run(args))


if __name__ == "__main__":
    sys.exit(main())
