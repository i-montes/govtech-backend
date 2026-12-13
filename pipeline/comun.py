"""Utilidades compartidas del piloto de Cali: rutas, base de datos y normalización."""

from __future__ import annotations

import hashlib
import json
import os
import sqlite3
import sys
import unicodedata
from datetime import datetime, timezone
import re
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


EXT_TEXTO = (".pdf", ".zip", ".rar", ".docx", ".docm", ".pptx", ".xlsx", ".xlsm", ".xls")
MAX_FILAS_HOJA = 400                  # filas por hoja de cálculo
MAX_CARACTERES = 400_000              # por documento (los modelos sólo leen el comienzo)
VERSION_TEXTO = 2                     # 2: lee Word, Excel, PowerPoint y RAR, y los de adentro de ZIP/RAR


def _texto_ooxml(datos: bytes, ext: str) -> str:
    """Word y PowerPoint (OOXML): el texto de sus XML, sin dependencias."""
    import io
    import re as _re
    import zipfile
    import html as _html
    with zipfile.ZipFile(io.BytesIO(datos)) as z:
        if ext in (".docx", ".docm"):
            nombres = [n for n in z.namelist() if _re.match(r"word/(document|header\d*|footer\d*)\.xml$", n)]
        else:
            nombres = sorted((n for n in z.namelist() if _re.match(r"ppt/slides/slide\d+\.xml$", n)),
                             key=lambda n: int(_re.search(r"(\d+)", n.rsplit("/", 1)[1]).group(1)))
        partes = []
        for n in nombres:
            xml = z.read(n).decode("utf-8", "ignore")
            xml = _re.sub(r"</(w|a):p>", "\n", xml)
            partes.append(_html.unescape(_re.sub(r"<[^>]+>", "", xml)))
    return "\n".join(partes)


def _texto_hoja(datos: bytes, ext: str) -> str:
    """Excel: una línea por fila, celdas separadas por « | », hasta MAX_FILAS_HOJA filas por hoja."""
    import io
    lineas = []
    if ext == ".xls":
        import xlrd
        libro = xlrd.open_workbook(file_contents=datos, on_demand=True)
        for h in libro.sheets():
            lineas.append(f"[{h.name}]")
            for r in range(min(h.nrows, MAX_FILAS_HOJA)):
                celdas = [str(v).strip() for v in h.row_values(r) if str(v).strip()]
                if celdas:
                    lineas.append(" | ".join(celdas))
    else:
        import openpyxl
        libro = openpyxl.load_workbook(io.BytesIO(datos), read_only=True, data_only=True)
        for h in libro.worksheets:
            lineas.append(f"[{h.title}]")
            for i, fila in enumerate(h.iter_rows(values_only=True)):
                if i >= MAX_FILAS_HOJA:
                    break
                celdas = [str(v).strip() for v in fila if v is not None and str(v).strip()]
                if celdas:
                    lineas.append(" | ".join(celdas))
        libro.close()
    return "\n".join(lineas)


def _texto_de_bytes(nombre: str, datos: bytes, nivel: int = 0) -> tuple[int, list[str]]:
    """(páginas, partes de texto) de un archivo en memoria. ZIP y RAR se abren hasta dos niveles."""
    import io
    import zipfile
    ext = Path(nombre).suffix.lower()
    try:
        if ext == ".pdf":
            import fitz  # PyMuPDF
            with fitz.open(stream=datos, filetype="pdf") as doc:
                return doc.page_count, ["\n".join(doc[i].get_text() for i in range(min(MAX_PAGINAS, doc.page_count)))]
        if ext in (".docx", ".docm", ".pptx"):
            return 1, [_texto_ooxml(datos, ext)]
        if ext in (".xlsx", ".xlsm", ".xls"):
            return 1, [_texto_hoja(datos, ext)]
        if ext in (".zip", ".rar") and nivel < 2:
            miembros = _miembros_zip(datos) if ext == ".zip" else _miembros_rar(datos)
            paginas, partes = 0, []
            for n, d in miembros:
                p, t = _texto_de_bytes(n, d, nivel + 1)
                paginas += p
                partes += [f"[{Path(n).name}]\n{x}" for x in t if x.strip()]
            return paginas, partes
    except Exception:
        pass
    return 0, []


def _miembros_zip(datos: bytes) -> list[tuple[str, bytes]]:
    import io
    import zipfile
    with zipfile.ZipFile(io.BytesIO(datos)) as z:
        return [(i.filename, z.read(i)) for i in z.infolist()[:40]
                if not i.is_dir() and i.file_size <= MAX_MIEMBRO_ZIP and Path(i.filename).suffix.lower() in EXT_TEXTO]


def _miembros_rar(datos: bytes) -> list[tuple[str, bytes]]:
    """RAR con 7-Zip (no hay lector de RAR en Python puro): se descomprime en una carpeta temporal."""
    import shutil
    import subprocess
    import tempfile
    exe = shutil.which("7z") or next((p for p in (r"C:\Program Files\7-Zip\7z.exe", r"C:\Program Files (x86)\7-Zip\7z.exe")
                                       if Path(p).exists()), None)
    if not exe:
        return []
    with tempfile.TemporaryDirectory() as tmp:
        arch = Path(tmp) / "a.rar"
        arch.write_bytes(datos)
        subprocess.run([exe, "x", "-y", "-bd", f"-o{tmp}/x", str(arch)], capture_output=True, timeout=120)
        out = []
        for f in sorted((Path(tmp) / "x").rglob("*"))[:200]:
            if f.is_file() and f.suffix.lower() in EXT_TEXTO and f.stat().st_size <= MAX_MIEMBRO_ZIP:
                out.append((str(f.relative_to(Path(tmp) / "x")), f.read_bytes()))
            if len(out) >= 40:
                break
        return out


def extraer_texto(ruta: Path, id_documento: str, refrescar: bool = False) -> tuple[int | None, str]:
    """Texto de un PDF, Word, Excel o PowerPoint, o de los que vengan dentro de un ZIP o RAR (en memoria).
    Devuelve (páginas, texto) y lo deja en caché en datos/texto/<id>.txt. Una caché de una versión anterior que
    quedó sin texto se vuelve a leer (antes sólo se leían PDF)."""
    cache = TEXTOS / f"{id_documento}.txt"
    if cache.exists() and not refrescar:
        cab, _, cuerpo = cache.read_text(encoding="utf-8").partition("\n")
        vieja = "#v=" not in cab
        if not (vieja and not cuerpo.strip() and ruta.suffix.lower() in EXT_TEXTO[1:]):
            m = re.search(r"#paginas=(\d+)", cab)
            return (int(m.group(1)) if m else None), cuerpo
    if ruta.suffix.lower() not in EXT_TEXTO or not ruta.exists():
        return None, ""
    paginas, partes = _texto_de_bytes(ruta.name, ruta.read_bytes())
    texto = "\n\f\n".join(partes)[:MAX_CARACTERES]
    cache.write_text(f"#paginas={paginas} #v={VERSION_TEXTO}\n{texto}", encoding="utf-8")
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
                   # territorio por código: el nombre no basta (Armenia es 63001 en Quindío y 05059 en Antioquia)
                   ("ayudas", "divipola", "TEXT"), ("ayudas", "departamento", "TEXT"),
                   ("ayudas", "referencia_origen", "TEXT"),   # documento de donde sale una ayuda agregada (p16)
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


# Números de documento de contratistas y entidades: un solo formato (igual que src/lib/documentos.ts del backend).
# Orden Administrativa DIAN 0004 de 1989: NIT de persona jurídica de 800.000.000 a 999.999.999; el de una persona
# natural es su cédula (y los rangos 600.000.000–799.999.999 eran de personas naturales); dígito de verificación
# módulo 11 con pesos 3, 7, 13, 17, 19, 23, 29, 37, 41, 43, 47, 53, 59, 67, 71 desde el último dígito.
_PESOS_DV = (3, 7, 13, 17, 19, 23, 29, 37, 41, 43, 47, 53, 59, 67, 71)
_RX_CON_GUION = re.compile(r"([\d.,\s]+?)\s*-\s*(\d)")


def digito_verificacion(base: str) -> int:
    r = sum(int(d) * _PESOS_DV[i] for i, d in enumerate(reversed(base))) % 11
    return 11 - r if r > 1 else r


def normalizar_documento(valor) -> str | None:
    """'16.123.456' → '16123456'; '899999466-8' → '899999466'; '8903990113' → '890399011' (si el dígito cuadra);
    sin ceros a la izquierda; letras en mayúscula; None si no trae dígitos ('No Definido')."""
    s = str(valor if valor is not None else "").strip().upper()
    if not re.search(r"\d", s):
        return None
    m = _RX_CON_GUION.fullmatch(s)
    if m:
        s = m.group(1)
    s = re.sub(r"[^0-9A-Z]", "", s)
    if s.isdigit():
        s = s.lstrip("0")
        if len(s) == 10 and s[0] in "89" and digito_verificacion(s[:9]) == int(s[9]):
            s = s[:9]
    return s or None


def es_nit_persona_juridica(doc: str | None) -> bool:
    return bool(doc) and len(doc) == 9 and doc.isdigit() and doc[0] in "89"


def es_persona_natural(doc) -> bool:
    """Todo documento que, normalizado, no es el NIT de una empresa: cédulas (con o sin puntos o dígito de
    verificación), pasaportes y rangos de NIT de personas naturales. Ante la duda, persona."""
    n = normalizar_documento(doc)
    return n is not None and not es_nit_persona_juridica(n)


def documento_guardable(doc) -> str | None:
    """Lo que puede salir a D1 como documento de contratista: el NIT normalizado de una empresa, o None."""
    n = normalizar_documento(doc)
    return n if es_nit_persona_juridica(n) else None


def completar_departamento(con: sqlite3.Connection) -> int:
    """Pone el departamento de las ayudas que tienen DIVIPOLA y aún no lo tienen, por código (nunca por nombre),
    tomado del RUD (p08). Devuelve cuántas quedan con DIVIPOLA sin departamento (el RUD aún no está cargado)."""
    if con.execute("SELECT 1 FROM sqlite_master WHERE name = 'rud_municipio'").fetchone():
        con.execute("""UPDATE ayudas SET departamento = (SELECT r.departamento FROM rud_municipio r
                                                       WHERE r.divipola = ayudas.divipola ORDER BY r.fecha_corte DESC LIMIT 1)
                       WHERE departamento IS NULL AND divipola IS NOT NULL""")
    return con.execute("SELECT count(*) FROM ayudas WHERE departamento IS NULL AND divipola IS NOT NULL").fetchone()[0]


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
