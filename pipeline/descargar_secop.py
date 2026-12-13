"""
Descarga un documento público de SECOP II (community.secop.gov.co)
replicando la petición que hace el navegador.

Uso:
    python descargar_secop.py                 # descarga el DocumentId por defecto
    python descargar_secop.py 793885461       # uno o varios DocumentId
    python descargar_secop.py 793885461 123 --out descargas
"""

import argparse
import re
import sys
from pathlib import Path
from urllib.parse import unquote

import requests

BASE_URL = "https://community.secop.gov.co/Public/Archive/RetrieveFile/Index"

HEADERS = {
    "Accept": (
        "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,"
        "image/webp,image/apng,*/*;q=0.8,application/signed-exchange;v=b3;q=0.7"
    ),
    "Accept-Language": "es-ES,es;q=0.9,en;q=0.8",
    "Upgrade-Insecure-Requests": "1",
    "Sec-Fetch-Dest": "document",
    "Sec-Fetch-Mode": "navigate",
    "Sec-Fetch-Site": "none",
    "Sec-Fetch-User": "?1",
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/158.0.0.0 Safari/537.36"
    ),
}


def nombre_desde_headers(resp, document_id: str) -> str:
    """Saca el nombre del archivo de Content-Disposition o usa uno por defecto."""
    cd = resp.headers.get("Content-Disposition", "")
    # filename*=UTF-8''nombre.pdf  (RFC 5987)
    m = re.search(r"filename\*\s*=\s*[^']*''([^;]+)", cd, re.I)
    if m:
        nombre = unquote(m.group(1))
    else:
        m = re.search(r'filename\s*=\s*"?([^";]+)"?', cd, re.I)
        nombre = m.group(1) if m else f"{document_id}.pdf"
        # los headers suelen decodificarse como latin-1; recuperar tildes/ñ si venían en UTF-8
        try:
            nombre = nombre.encode("latin-1").decode("utf-8")
        except (UnicodeEncodeError, UnicodeDecodeError):
            pass
        # a veces SECOP lo manda percent-encoded: "P%c3%93LIZA.pdf"
        if re.search(r"%[0-9a-fA-F]{2}", nombre):
            nombre = unquote(nombre)
    # quitar caracteres inválidos en Windows
    return re.sub(r'[\\/:*?"<>|]', "_", nombre).strip()


def _params(document_id: str) -> dict:
    return {
        "DocumentId": document_id,
        "InCommunity": "False",
        "InPaymentGateway": "False",
        "DocUniqueIdentifier": "",
    }


def descargar(session: requests.Session, document_id: str, out_dir: Path) -> Path:
    with session.get(BASE_URL, params=_params(document_id), stream=True, timeout=60) as resp:
        resp.raise_for_status()

        ctype = resp.headers.get("Content-Type", "")
        if "text/html" in ctype:
            # SECOP devuelve HTML cuando el documento no existe o pide captcha
            raise RuntimeError(
                f"DocumentId {document_id}: la respuesta fue HTML, no un archivo "
                "(documento inexistente, privado o bloqueado por captcha)."
            )

        destino = out_dir / nombre_desde_headers(resp, document_id)
        with open(destino, "wb") as f:
            for chunk in resp.iter_content(chunk_size=64 * 1024):
                f.write(chunk)
    return destino


async def descargar_async(client, document_id: str, out_dir: Path, prefijo: str = "") -> Path:
    """Versión async (httpx.AsyncClient) de `descargar`. El cliente debe llevar HEADERS."""
    async with client.stream("GET", BASE_URL, params=_params(document_id), timeout=120) as resp:
        resp.raise_for_status()
        if "text/html" in resp.headers.get("Content-Type", ""):
            raise RuntimeError(
                f"DocumentId {document_id}: la respuesta fue HTML, no un archivo "
                "(documento inexistente, privado o bloqueado por captcha)."
            )
        destino = out_dir / f"{prefijo}{nombre_desde_headers(resp, document_id)}"
        parcial = destino.with_name(destino.name + ".part")
        with open(parcial, "wb") as f:
            async for chunk in resp.aiter_bytes(64 * 1024):
                f.write(chunk)
        parcial.replace(destino)
    return destino


def main() -> int:
    parser = argparse.ArgumentParser(description="Descarga documentos públicos de SECOP II")
    parser.add_argument("document_ids", nargs="*", default=["793885461"])
    parser.add_argument("--out", default="descargas", help="Carpeta de salida")
    args = parser.parse_args()

    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)

    session = requests.Session()
    session.headers.update(HEADERS)  # la sesión guarda PublicSessionCookie y ROUTEID solas

    errores = 0
    for doc_id in args.document_ids:
        try:
            ruta = descargar(session, doc_id, out_dir)
            print(f"OK  {doc_id} -> {ruta} ({ruta.stat().st_size:,} bytes)")
        except Exception as e:  # noqa: BLE001
            errores += 1
            print(f"ERR {doc_id}: {e}", file=sys.stderr)
    return 1 if errores else 0


if __name__ == "__main__":
    sys.exit(main())
