"""
Cliente compartido de Jev (TypeSafe System One): estado + preguntas tipadas -> respuestas con probabilidad.

La caché vive en datos/cache_modelo.db, aparte de piloto.db, para que reconstruir la base desde cero
no vuelva a cobrar llamadas ya hechas. La llave es el hash de (modelo, versión, estado, preguntas).

    from jev import abrir_cache, cliente, preguntar
    cache = abrir_cache()
    async with cliente() as cli:
        resp, de_cache = await preguntar(cli, sem, cache, estado, preguntas, ref="id", version="v1")
    resp["answers"]["mi_pregunta"]  ->  {"type": "choice", "choice": ..., "probabilities": {...}}  |  {"type": "noul", "noul": 0.93}
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import random
import sqlite3

import httpx

from comun import DATOS, DB_PATH, ahora

JEV_URL = "https://api.typesafe.ai/v1/systemone"
JEV_MODELO = os.environ.get("JEV_MODELO", "jev-latest")
CACHE_PATH = DATOS / "cache_modelo.db"

DDL = """CREATE TABLE IF NOT EXISTS juicios_modelo (
    clave TEXT PRIMARY KEY, backend TEXT, modelo TEXT, id_documento TEXT,
    respuesta TEXT, tokens_in INTEGER, tokens_out INTEGER, creado TEXT)"""


def hay_llave() -> bool:
    return bool(os.environ.get("TYPESAFE_API_KEY"))


def abrir_cache() -> sqlite3.Connection:
    con = sqlite3.connect(CACHE_PATH, timeout=60, isolation_level=None)   # autocommit: cada juicio queda guardado
    con.execute("PRAGMA journal_mode=WAL")
    con.execute(DDL)
    # migración: juicios guardados antes dentro de piloto.db
    if DB_PATH.exists():
        try:
            con.execute("ATTACH DATABASE ? AS piloto", (str(DB_PATH),))
            if con.execute("SELECT 1 FROM piloto.sqlite_master WHERE name='juicios_modelo'").fetchone():
                con.execute("INSERT OR IGNORE INTO main.juicios_modelo SELECT * FROM piloto.juicios_modelo")
            con.execute("DETACH DATABASE piloto")
        except sqlite3.Error:
            pass
    return con


def clave(backend: str, modelo: str, version: str, contenido) -> str:
    s = json.dumps([backend, modelo, version, contenido], sort_keys=True, ensure_ascii=False)
    return hashlib.sha256(s.encode()).hexdigest()


def cliente(timeout: float = 120) -> httpx.AsyncClient:
    return httpx.AsyncClient(headers={"Authorization": f"Bearer {os.environ.get('TYPESAFE_API_KEY', '')}"},
                             timeout=timeout)


async def llamar_jev(cli: httpx.AsyncClient, sem: asyncio.Semaphore, estado, preguntas: dict) -> dict:
    cuerpo = {"model": JEV_MODELO, "state": estado, "questions": preguntas}
    async with sem:
        ultimo = ""
        for intento in range(6):
            try:
                r = await cli.post(JEV_URL, json=cuerpo)
            except httpx.HTTPError as e:
                ultimo = repr(e)
                await asyncio.sleep(min(30, 2 ** intento) + random.random())
                continue
            if r.status_code in (429, 500, 502, 503, 504):
                ultimo = f"{r.status_code}"
                await asyncio.sleep(min(30, 2 ** intento) + random.random())
                continue
            if r.status_code >= 400:
                raise RuntimeError(f"Jev {r.status_code}: {r.text[:300]}")
            return r.json()
    raise RuntimeError(f"Jev: sin respuesta tras reintentos ({ultimo})")


async def preguntar(cli, sem, cache: sqlite3.Connection, estado, preguntas: dict, ref: str = "",
                    version: str = "", etiqueta: str | None = None) -> tuple[dict, bool]:
    """Devuelve (respuesta, vino_de_cache). Guarda cada respuesta nueva en la caché.
    `version` y `etiqueta` entran en la llave: cambiarlas obliga a preguntar de nuevo."""
    contenido = [estado, preguntas] if etiqueta is None else [etiqueta, estado, preguntas]
    k = clave("jev", JEV_MODELO, version, contenido)
    fila = cache.execute("SELECT respuesta FROM juicios_modelo WHERE clave=?", (k,)).fetchone()
    if fila:
        return json.loads(fila[0]), True
    resp = await llamar_jev(cli, sem, estado, preguntas)
    u = resp.get("usage", {})
    cache.execute("INSERT OR REPLACE INTO juicios_modelo VALUES (?,?,?,?,?,?,?,?)",
                  (k, "jev", resp.get("model", JEV_MODELO), ref, json.dumps(resp),
                   u.get("input_tokens"), u.get("output_tokens"), ahora()))
    return resp, False
