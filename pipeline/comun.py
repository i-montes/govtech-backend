"""Utilidades compartidas del piloto de Cali: rutas, base de datos y normalización."""

from __future__ import annotations

import hashlib
import json
import os
import sqlite3
import sys
import unicodedata
from datetime import datetime, timezone
from pathlib import Path

RAIZ = Path(__file__).resolve().parent
DATOS = RAIZ / "datos"
CRUDOS = DATOS / "crudos"
DOCS = DATOS / "docs"
SALIDAS = DATOS / "salidas"
DB_PATH = Path(os.environ["PILOTO_DB"]) if os.environ.get("PILOTO_DB") else DATOS / "piloto.db"   # PILOTO_DB: otra base (pruebas)

# para reutilizar descargar_secop.py y descargar_contratos.py de la raíz del repo
sys.path.insert(0, str(RAIZ.parent))

FECHA_SISMO = "2026-08-10"
CALI_API = "https://transparenciaenlaemergencia.ia.cali.gov.co/api/v1/"

TEXTOS = DATOS / "texto"          # caché del texto extraído de cada documento
MAX_PAGINAS = 12                  # páginas por PDF que se leen
MAX_MIEMBRO_ZIP = 60 * 1024 * 1024

for d in (CRUDOS, DOCS, SALIDAS, TEXTOS):
    d.mkdir(parents=True, exist_ok=True)


def cargar_env() -> None:
    """Carga variables de ../.env (llaves) sin pisar las que ya existan en el entorno. Nunca las imprime."""
    import os
    ruta = RAIZ.parent / ".env"
    if not ruta.exists():
        return
    for linea in ruta.read_text(encoding="utf-8").splitlines():
        linea = linea.strip()
        if linea and not linea.startswith("#") and "=" in linea:
            k, v = linea.split("=", 1)
            os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))


cargar_env()


def extraer_texto(ruta: Path, id_documento: str, refrescar: bool = False) -> tuple[int | None, str]:
    """Texto de un PDF, o de los PDF dentro de un ZIP (leídos en memoria, sin extraer a disco).
    Devuelve (páginas, texto) y lo deja en caché en datos/texto/<id>.txt."""
    cache = TEXTOS / f"{id_documento}.txt"
    if cache.exists() and not refrescar:
        cab, _, cuerpo = cache.read_text(encoding="utf-8").partition("\n")
        return (int(cab.split("=")[1]) if cab.startswith("#paginas=") else None), cuerpo

    import zipfile
    import fitz  # PyMuPDF

    partes: list[str] = []
    paginas = 0

    def de_pdf(**kw):
        nonlocal paginas
        with fitz.open(**kw) as doc:
            paginas += doc.page_count
            partes.append("\n".join(doc[i].get_text() for i in range(min(MAX_PAGINAS, doc.page_count))))

    suf = ruta.suffix.lower()
    if suf == ".pdf":
        de_pdf(filename=str(ruta))
    elif suf == ".zip":
        with zipfile.ZipFile(ruta) as z:
            for info in z.infolist()[:40]:
                if info.filename.lower().endswith(".pdf") and info.file_size <= MAX_MIEMBRO_ZIP:
                    try:
                        de_pdf(stream=z.read(info), filetype="pdf")
                    except Exception:
                        continue
    else:
        return None, ""

    texto = "\n\f\n".join(partes)
    cache.write_text(f"#paginas={paginas}\n{texto}", encoding="utf-8")
    return paginas, texto


def consola_utf8() -> None:
    for s in (sys.stdout, sys.stderr):
        try:
            s.reconfigure(encoding="utf-8")
        except AttributeError:
            pass


def conectar() -> sqlite3.Connection:
    """Abre piloto.db y aplica esquema.sql y los esquema_*.sql. Varios procesos pueden escribir a la vez."""
    con = sqlite3.connect(DB_PATH, timeout=60)
    con.row_factory = sqlite3.Row
    try:
        if con.execute("PRAGMA journal_mode").fetchone()[0] != "wal":
            con.execute("PRAGMA busy_timeout = 1000")
            con.execute("PRAGMA journal_mode = WAL")
    except sqlite3.Error:
        pass                                    # otro proceso tiene la base abierta: se intenta la próxima vez
    con.execute("PRAGMA busy_timeout = 60000")
    con.execute("PRAGMA foreign_keys = ON")
    _migrar_antes(con)
    for esquema in [RAIZ / "esquema.sql", *sorted(RAIZ.glob("esquema_*.sql"))]:
        con.executescript(esquema.read_text(encoding="utf-8"))
    _migrar_despues(con)
    return con


COLUMNAS_NUEVAS = [("documentos", "confianza_etapa", "REAL"), ("pagos", "fecha_entrega", "TEXT"),
                   ("pagos", "radicado", "TEXT"),
                   ("ayudas", "canal", "TEXT"),            # operador que paga (MOVII, SUPERGIROS, EFECTY…): canal, no programa
                   ("agregados_geo", "canal", "TEXT"),
                   ("actos_asignacion", "fecha_acto", "TEXT")]   # fecha del acto (p11c), para la línea de tiempo


def _migrar_antes(con: sqlite3.Connection) -> None:
    """Bases creadas con un esquema anterior: las tablas derivadas se recrean si su CHECK quedó viejo."""
    for tabla, marca in (("flujos", "planeado"), ("verificaciones", "'giro'"),      # derivadas: p07 y p06 las rehacen
                          ("subsidio_resumen", "departamento ")):                          # p15
        fila = con.execute("SELECT sql FROM sqlite_master WHERE name=?", (tabla,)).fetchone()
        if fila and marca not in fila[0]:
            con.execute(f"DROP TABLE {tabla}")
            con.commit()


def _migrar_despues(con: sqlite3.Connection) -> None:
    for tabla, col, tipo in COLUMNAS_NUEVAS:
        if col not in {r[1] for r in con.execute(f"PRAGMA table_info({tabla})")}:
            try:
                con.execute(f"ALTER TABLE {tabla} ADD COLUMN {col} {tipo}")
            except sqlite3.OperationalError:
                pass                            # otro proceso la agregó primero
    con.commit()


def es_persona_natural(doc) -> bool:
    """Documento de persona natural: cédula (hasta 8 dígitos, o 10 que empiezan por 1). Los NIT tienen 9."""
    doc = (doc or "").strip()
    return doc.isdigit() and (len(doc) <= 8 or (len(doc) == 10 and doc[0] == "1"))


def upsert(con: sqlite3.Connection, tabla: str, fila: dict) -> None:
    cols = list(fila)
    con.execute(
        f"INSERT OR REPLACE INTO {tabla} ({', '.join(cols)}) "
        f"VALUES ({', '.join('?' for _ in cols)})",
        [fila[c] for c in cols],
    )


def ahora() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def sha256_bytes(b: bytes) -> str:
    return hashlib.sha256(b).hexdigest()


def sha256_archivo(ruta: Path) -> str:
    h = hashlib.sha256()
    with open(ruta, "rb") as f:
        for bloque in iter(lambda: f.read(1 << 20), b""):
            h.update(bloque)
    return h.hexdigest()


def norm(texto: str | None) -> str:
    """Mayúsculas, sin tildes, espacios simples. Para comparar y clasificar."""
    if not texto:
        return ""
    t = unicodedata.normalize("NFD", str(texto))
    t = "".join(c for c in t if unicodedata.category(c) != "Mn")
    return " ".join(t.upper().split())


def num(v) -> float | None:
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


def fecha(v) -> str | None:
    """'2026-08-17T00:00:00.000' -> '2026-08-17'"""
    return str(v)[:10] if v else None


def guardar_json(ruta: Path, datos) -> None:
    ruta.parent.mkdir(parents=True, exist_ok=True)
    ruta.write_text(json.dumps(datos, ensure_ascii=False, indent=1), encoding="utf-8")


def tipo_entidad(nombre: str, orden: str | None = None) -> str:
    n = norm(nombre)
    if "CAMARA DE COMERCIO" in n:
        return "camara_comercio"
    if orden and norm(orden) == "NACIONAL":
        return "nacion"
    if "GOBERNACION" in n or "DEPARTAMENTO DEL VALLE" in n:
        return "gobernacion"
    if any(k in n for k in ("SANTIAGO DE CALI", "ALCALDIA", "MUNICIPIO DE", "DISTRITO")):
        return "alcaldia"
    return "otro_publico"


def _texto_de(args: tuple[str, str]) -> bool:
    """Para el pool de procesos: extrae y deja en caché el texto de un documento."""
    try:
        extraer_texto(Path(args[0]), args[1])
        return True
    except Exception:
        return False


def precalentar_textos(pares: list[tuple[str, str]], procesos: int | None = None) -> int:
    """Extrae en paralelo (un PDF por proceso) el texto de los documentos que aún no están en la caché, para que los
    pasos que leen texto uno a uno (p03, p05, p05b, p09) lo encuentren hecho. Devuelve cuántos extrajo."""
    from concurrent.futures import ProcessPoolExecutor
    faltan = [(r, i) for r, i in pares if r and Path(r).exists() and not (TEXTOS / f"{i}.txt").exists()]
    if len(faltan) < 4:
        return 0
    n = procesos or max(1, min(8, (os.cpu_count() or 2) - 2))
    with ProcessPoolExecutor(max_workers=n) as ex:
        hechos = sum(ex.map(_texto_de, faltan, chunksize=4))
    print(f"  texto extraído en paralelo ({n} procesos): {hechos} de {len(faltan)} documentos", flush=True)
    return hechos
