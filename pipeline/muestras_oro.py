"""
Hojas de etiquetado a mano («muestras de oro») para medir el piloto contra una persona.

Saca de la base una muestra aleatoria (semilla fija), estratificada, y la deja en datos/oro/ como CSV
para abrir en Excel, con la columna de respuesta VACÍA. Lo que respondió el sistema queda aparte, en
clave_*.csv, para que quien etiqueta no lo vea en la misma hoja. Aquí no se llama a ningún modelo y
no se escribe ninguna etiqueta: las respuestas sólo las pone una persona.

  oro_categorias.csv    150 documentos con archivo descargado      -> categoria_correcta
  oro_valores.csv        50 extracciones de valor_pago              -> valor_correcto (número o no_tiene)
  oro_actividades.csv    40 juicios por obligación de un informe    -> resultado_correcto
  oro_alertas.csv        30 alertas                                 -> es_real (si / no / no_se)
  oro_*_opciones.csv     respuestas válidas y su definición
  clave_*.csv            lo que dijo el sistema al muestrear, estrato y tamaño del estrato
  LEEME_oro.txt          cómo llenar cada hoja

Si una hoja ya existe y tiene respuestas, las filas etiquetadas se conservan y sólo se completa hasta
el tamaño con filas nuevas. --rehacer la vuelve a sacar entera (borra las respuestas).

    python piloto_cali/muestras_oro.py
    python piloto_cali/muestras_oro.py --rehacer
    python piloto_cali/muestras_oro.py --sep ","        # separador del CSV (por defecto, el de Excel en este equipo)

verificar.py lee estas hojas para los benchmarks 2, 4, 6 y 7.
"""

from __future__ import annotations

import argparse
import ast
import csv
import random
import re
import sqlite3
import unicodedata
from collections import Counter, defaultdict
from pathlib import Path

from comun import DATOS, RAIZ, ahora, conectar, consola_utf8

SEMILLA = 20260810                       # fecha del sismo; cambiarla cambia las muestras
ORO = DATOS / "oro"
UMBRAL_FIABLE = 0.7                      # el mismo de p05b (--umbral-modelo)
UMBRAL_REGLA_ALTA = 0.85                 # el mismo de p05b (--umbral-reglas)
MODELOS = ("jev", "claude")              # prefijos de documentos.metodo_clasificacion que son juicio de modelo

HOJAS = {
    "categorias": {"archivo": "oro_categorias.csv", "clave": "clave_categorias.csv", "n": 150,
                   "ids": ("id_documento",), "respuesta": "categoria_correcta",
                   "columnas": ["id_documento", "contrato_id", "nombre_archivo", "ruta_local", "url",
                                "categoria_correcta", "notas"],
                   "columnas_clave": ["id_documento", "categoria_sistema", "etapa_sistema", "confianza",
                                      "metodo_clasificacion", "tiene_texto"]},
    "valores": {"archivo": "oro_valores.csv", "clave": "clave_valores.csv", "n": 50,
                "ids": ("id_documento",), "respuesta": "valor_correcto",
                "columnas": ["id_documento", "nombre_archivo", "ruta_local", "url", "valor_correcto", "notas"],
                "columnas_clave": ["id_documento", "valor_sistema", "metodo", "categoria_documento", "contexto"]},
    "actividades": {"archivo": "oro_actividades.csv", "clave": "clave_actividades.csv", "n": 40,
                    "ids": ("id_documento", "n"), "respuesta": "resultado_correcto",
                    "columnas": ["id_documento", "contrato_id", "n", "obligacion", "gestion", "evidencia",
                                 "ruta_local", "resultado_correcto", "notas"],
                    "columnas_clave": ["id_documento", "n", "resultado_sistema", "probabilidad", "metodo",
                                       "segmentacion"]},
    "alertas": {"archivo": "oro_alertas.csv", "clave": "clave_alertas.csv", "n": 30,
                "ids": ("tipo", "objeto"), "respuesta": "es_real",
                "columnas": ["id_alerta", "contrato_id", "objeto", "tipo", "detalle", "url_proceso",
                             "es_real", "notas"],
                "columnas_clave": ["tipo", "objeto", "id_alerta", "severidad", "estado", "detalle_sistema"]},
}

# Opción que sólo existe para quien etiqueta: la fila no es una obligación del contrato (el informe quedó mal partido).
NO_ES_OBLIGACION = "no_es_obligacion"
CRITERIOS_RESPALDO = {                    # copia por si p09 no se puede leer
    "realizada_con_evidencia": "Describe una actividad concreta hecha en el periodo y cita evidencia verificable.",
    "realizada_sin_evidencia": "Describe una actividad concreta hecha en el periodo, pero sin evidencia verificable.",
    "generica": "Sólo repite o parafrasea la obligación, o usa frases genéricas sin hechos concretos.",
    "no_requerida": "Dice que la actividad no se requirió, no se asignó o no aplicó en el periodo.",
    "no_reporta": "No dice nada sobre lo hecho para esta obligación, o dice que no se realizó sin justificarlo.",
}
ES_REAL = {"si": "La alerta describe un problema que sí está en SECOP o en los documentos del contrato.",
           "no": "Falsa alarma: lo que dice la alerta no es cierto, o no es un problema.",
           "no_se": "No se puede decidir con lo que hay publicado (no entra en la cuenta)."}


# ------------------------------------------------------------------ utilidades compartidas con verificar.py

def separador_sistema() -> str:
    """Separador de listas de Windows: con el que Excel abre un CSV de doble clic (';' en es-CO)."""
    try:
        import winreg
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, r"Control Panel\International") as k:
            s = winreg.QueryValueEx(k, "sList")[0]
        return s if s in (",", ";", "\t") else ","
    except Exception:
        return ","


def leer_csv(ruta: Path) -> tuple[list[str], list[dict]]:
    """Lee un CSV sin importar si Excel lo guardó con ';' o ',', en UTF-8 (con o sin BOM) o en cp1252."""
    crudo = Path(ruta).read_bytes()
    try:
        texto = crudo.decode("utf-8-sig")
    except UnicodeDecodeError:
        texto = crudo.decode("cp1252", errors="replace")
    cabecera = texto.partition("\n")[0]
    sep = max((";", ",", "\t"), key=cabecera.count)
    lector = csv.reader(texto.splitlines(keepends=True), delimiter=sep)
    filas = [f for f in lector if any(c.strip() for c in f)]
    if not filas:
        return [], []
    campos = [c.strip() for c in filas[0]]
    return campos, [{c: (f[i].strip() if i < len(f) else "") for i, c in enumerate(campos)} for f in filas[1:]]


def escribir_csv(ruta: Path, campos: list[str], filas: list[dict], sep: str = ",") -> None:
    ruta.parent.mkdir(parents=True, exist_ok=True)
    with open(ruta, "w", newline="", encoding="utf-8-sig") as f:
        w = csv.DictWriter(f, fieldnames=campos, delimiter=sep, extrasaction="ignore")
        w.writeheader()
        w.writerows(filas)


def norm_etiqueta(s) -> str:
    """'Informe Supervisión ' -> 'informe_supervision'. Para comparar lo que escribe una persona."""
    t = unicodedata.normalize("NFD", str(s or "").strip().lower())
    t = "".join(c for c in t if unicodedata.category(c) != "Mn")
    return "_".join(t.replace("-", " ").replace("_", " ").split())


def celda(v) -> str:
    """Texto en una sola línea; si empieza por = + - @ lleva un espacio delante para que Excel no lo tome por fórmula."""
    if v is None:
        return ""
    if isinstance(v, float) and v.is_integer():
        v = int(v)
    t = " ".join(str(v).split())
    return " " + t if t[:1] in "=+-@" else t


def constante(script: str, nombre: str):
    """Valor de una constante literal de otro script, leído del código sin ejecutarlo. None si no se puede."""
    try:
        arbol = ast.parse((RAIZ / script).read_text(encoding="utf-8"))
        for nodo in arbol.body:
            objetivos = nodo.targets if isinstance(nodo, ast.Assign) else \
                [nodo.target] if isinstance(nodo, ast.AnnAssign) else []
            if any(isinstance(t, ast.Name) and t.id == nombre for t in objetivos) and nodo.value is not None:
                return ast.literal_eval(nodo.value)
    except Exception:
        pass
    return None


def categorias_validas() -> list[tuple[str, str, str]]:
    """[(categoria, etapa, definición)] tal como las usa el clasificador (p05b; si no carga, p03 + definiciones)."""
    try:
        import p05b_modelo as m
        return [(c, m.ETAPA.get(c, "otro"), m.DEFINICIONES.get(c, "")) for c in m.CATEGORIAS]
    except Exception:
        etapa = {}
        for e, c, _conf, _rx in constante("p03_clasificar.py", "REGLAS") or []:
            etapa.setdefault(c, e)
        defs = constante("p05b_modelo.py", "DEFINICIONES") or {}
        for c in defs:
            etapa.setdefault(c, "")
        etapa.pop("otro", None)
        return [(c, etapa[c], defs.get(c, c.replace("_", " "))) for c in sorted(etapa)] + \
               [("otro", "otro", "Ninguna de las anteriores describe el documento.")]


def criterios_actividad() -> dict[str, str]:
    """Respuestas válidas del juicio por obligación (CRITERIOS de p09) más la de «la fila no es una obligación»."""
    c = dict(constante("p09_cumplimiento_actividades.py", "CRITERIOS") or CRITERIOS_RESPALDO)
    c[NO_ES_OBLIGACION] = ("La fila no es una obligación del contrato o quedó mal cortada: el sistema partió mal "
                           "el informe. Cuenta como error del sistema.")
    return c


def grupo_metodo(categoria, confianza, metodo) -> str:
    """Estrato por método de clasificación (sólo para repartir la muestra; el benchmark 3 tiene su propia definición):
      dudoso        sin categoría, en 'otro' sin juicio de modelo, o confianza < 0.7 (incluye las `jev_etapa`)
      modelo        categoría puesta por el modelo (jev / claude) con probabilidad >= 0.7
      reglas_alta   regla de p03 con confianza >= 0.85
      reglas_media  regla de p03 con confianza entre 0.7 y 0.85
    """
    conf = confianza or 0.0
    de_modelo = str(metodo or "").startswith(MODELOS)
    if not categoria or conf < UMBRAL_FIABLE or (categoria == "otro" and not de_modelo):
        return "dudoso"
    if de_modelo:
        return "modelo"
    return "reglas_alta" if conf >= UMBRAL_REGLA_ALTA else "reglas_media"


def objeto_alerta(contrato_id, programa_id, ayuda_id, detalle) -> str:
    """Identificador estable de lo que señala una alerta (alertas.id cambia cada vez que corre p06).
    Las alertas de un giro cuelgan del programa y traen '[giro <id>]' al inicio del detalle."""
    m = re.match(r"\[(\w+) ([^\]]+)\]", detalle or "")
    if m and not contrato_id:
        return f"{m.group(1)}:{m.group(2)}"
    return (f"contrato:{contrato_id}" if contrato_id else
            f"programa:{programa_id}" if programa_id else f"ayuda:{ayuda_id}")


# ------------------------------------------------------------------ muestreo

def asignar(disponibles: dict[str, int], total: int, ya: dict[str, int], pesos: dict[str, float],
            piso: int = 1) -> dict[str, int]:
    """Reparte `total` filas nuevas entre estratos: primero `piso` por estrato y luego en proporción al peso
    (cocientes sucesivos), sin pasar de lo disponible. `ya` = filas que cada estrato ya tiene en la hoja."""
    nuevo = dict.fromkeys(disponibles, 0)
    for _ in range(max(0, total)):
        cands = [h for h in disponibles if nuevo[h] < disponibles[h]]
        if not cands:
            break
        h = max(cands, key=lambda h: (ya.get(h, 0) + nuevo[h] < piso, pesos[h] / (ya.get(h, 0) + nuevo[h] + 1), h))
        nuevo[h] += 1
    return nuevo


def generar(nombre: str, poblacion: list[dict], rehacer: bool, sep: str) -> dict:
    """Escribe la hoja y su clave. `poblacion`: filas con las columnas de la hoja, las de la clave y '_estrato'."""
    cfg = HOJAS[nombre]
    ruta, ruta_clave = ORO / cfg["archivo"], ORO / cfg["clave"]
    ident = lambda f: tuple(str(f.get(k, "")).strip() for k in cfg["ids"])
    pob = {ident(f): f for f in poblacion}

    conservadas, clave_previa = [], {}
    if ruta.exists() and not rehacer:
        _, previas = leer_csv(ruta)
        conservadas = [f for f in previas if f.get(cfg["respuesta"]) or f.get("notas")]
        if conservadas and ruta_clave.exists():
            clave_previa = {ident(f): f for f in leer_csv(ruta_clave)[1]}
    ya_ids = {ident(f) for f in conservadas}

    por_estrato = defaultdict(list)
    for i, f in pob.items():
        por_estrato[f["_estrato"]].append(i)
    tam = {h: len(v) for h, v in por_estrato.items()}
    ya = Counter(pob[i]["_estrato"] for i in ya_ids if i in pob)
    disponibles = {h: sum(1 for i in v if i not in ya_ids) for h, v in por_estrato.items()}
    cupo = asignar(disponibles, cfg["n"] - len(conservadas), ya, {h: n ** 0.5 for h, n in tam.items()})

    nuevas = []
    for h in sorted(por_estrato):
        orden = sorted(por_estrato[h])
        random.Random(f"{SEMILLA}|{nombre}|{h}").shuffle(orden)      # el orden por estrato no cambia entre corridas
        nuevas += [i for i in orden if i not in ya_ids][: cupo[h]]
    random.Random(f"{SEMILLA}|{nombre}|orden").shuffle(nuevas)       # mezcladas: el orden no delata el estrato

    filas = [{c: f.get(c, "") for c in cfg["columnas"]} for f in conservadas]
    filas += [{c: celda(pob[i].get(c)) for c in cfg["columnas"]} for i in nuevas]
    claves, momento = [], ahora()
    for i in [ident(f) for f in conservadas] + nuevas:
        if i in clave_previa:                                         # lo que dijo el sistema cuando se etiquetó
            claves.append(clave_previa[i])
        elif i in pob:
            f = pob[i]
            claves.append({**{c: celda(f.get(c)) for c in cfg["columnas_clave"]},
                           "estrato": f["_estrato"], "n_estrato": tam[f["_estrato"]], "muestreado_en": momento})
    escribir_csv(ruta, cfg["columnas"], filas, sep)
    escribir_csv(ruta_clave, cfg["columnas_clave"] + ["estrato", "n_estrato", "muestreado_en"], claves, sep)
    return {"hoja": cfg["archivo"], "filas": len(filas), "pedido": cfg["n"], "conservadas": len(conservadas),
            "poblacion": len(pob), "estratos": len(tam),
            "por_estrato": dict(sorted(Counter(pob[i]["_estrato"] for i in nuevas).items()))}


# ------------------------------------------------------------------ poblaciones

def existe(ruta) -> bool:
    try:
        return bool(ruta) and Path(ruta).exists()
    except OSError:
        return False


def pob_categorias(con) -> list[dict]:
    out = []
    for r in con.execute("""SELECT id_documento, contrato_id, nombre_archivo, ruta_local, url, categoria, etapa,
                                   confianza, metodo_clasificacion, tiene_texto
                            FROM documentos WHERE ruta_local IS NOT NULL"""):
        if not existe(r["ruta_local"]):
            continue
        g = grupo_metodo(r["categoria"], r["confianza"], r["metodo_clasificacion"])
        out.append({**dict(r), "categoria_sistema": r["categoria"], "etapa_sistema": r["etapa"],
                    "_estrato": f"{g}|{r['categoria'] or 'sin_categoria'}"})
    return out


def pob_valores(con) -> list[dict]:
    out = []
    for r in con.execute("""SELECT x.id_documento, d.nombre_archivo, d.ruta_local, d.url, x.valor_num AS valor_sistema,
                                   x.metodo, d.categoria AS categoria_documento, x.contexto
                            FROM extracciones x JOIN documentos d ON d.id_documento = x.id_documento
                            WHERE x.campo = 'valor_pago' AND d.ruta_local IS NOT NULL"""):
        if existe(r["ruta_local"]):
            out.append({**dict(r), "_estrato": f"{r['metodo'] or 'regex'}|{r['categoria_documento'] or 'sin_categoria'}"})
    return out


def pob_actividades(con) -> list[dict]:
    out = []
    for r in con.execute("""SELECT a.id_documento, a.contrato_id, a.n, a.obligacion, a.gestion, a.evidencia,
                                   d.ruta_local, a.resultado AS resultado_sistema, a.probabilidad, a.metodo,
                                   a.segmentacion
                            FROM actividades_informe a LEFT JOIN documentos d ON d.id_documento = a.id_documento
                            WHERE a.n > 0"""):
        out.append({**dict(r), "_estrato": r["resultado_sistema"] or "sin_resultado"})
    return out


def pob_alertas(con) -> list[dict]:
    out = []
    for r in con.execute("""SELECT a.id AS id_alerta, a.contrato_id, a.programa_id, a.ayuda_id, a.tipo, a.severidad,
                                   a.estado, a.detalle,
                                   COALESCE(c.url_proceso, p.url_referencia, p2.url_referencia) AS url_proceso
                            FROM alertas a
                            LEFT JOIN contratos c ON c.id_contrato = a.contrato_id
                            LEFT JOIN programas p ON p.id = a.programa_id
                            LEFT JOIN ayudas y ON y.id = a.ayuda_id
                            LEFT JOIN programas p2 ON p2.id = y.programa_id"""):
        objeto = objeto_alerta(r["contrato_id"], r["programa_id"], r["ayuda_id"], r["detalle"])
        out.append({**dict(r), "objeto": objeto, "detalle_sistema": r["detalle"], "_estrato": r["tipo"]})
    return out


POBLACIONES = {"categorias": pob_categorias, "valores": pob_valores, "actividades": pob_actividades,
               "alertas": pob_alertas}

LEEME = """MUESTRAS DE ORO: cómo llenar las hojas (se abren con doble clic en Excel; al terminar, Guardar como CSV UTF-8)

Sólo se escribe en la columna de respuesta y en `notas`. No borres filas ni cambies las demás columnas.
Una fila sin respuesta no cuenta: mejor dejarla vacía que adivinar. No abras los clave_*.csv: ahí está
lo que dijo el sistema, y verlo sesga la etiqueta.

oro_categorias.csv   Abre el archivo (ruta_local, o url si no abre) y escribe en `categoria_correcta` una de las
                     categorías de oro_categorias_opciones.csv, tal cual está escrita (ej. informe_supervision).
oro_valores.csv      Abre el documento y escribe en `valor_correcto` el valor en pesos que ese documento cobra,
                     autoriza o paga por su cuota o periodo (sólo el número: 6327000). Si no trae ninguno: no_tiene.
oro_actividades.csv  Para la obligación número `n` de ese informe, escribe en `resultado_correcto` una opción de
                     oro_actividades_opciones.csv. Si `gestion` está vacía, busca la obligación `n` en el PDF.
oro_alertas.csv      Mira el proceso en SECOP (url_proceso) y escribe en `es_real`: si, no o no_se.

Para ver el avance y los resultados: python verificar.py
"""


def main() -> None:
    consola_utf8()
    ap = argparse.ArgumentParser(description="Genera las hojas de etiquetado a mano en datos/oro/")
    ap.add_argument("--rehacer", action="store_true", help="Vuelve a sacar las hojas aunque tengan respuestas (se pierden)")
    ap.add_argument("--sep", default=None, help="Separador del CSV; por defecto el de Excel en este equipo")
    args = ap.parse_args()
    sep = {"tab": "\t", "\\t": "\t"}.get(args.sep, args.sep) if args.sep else separador_sistema()

    ORO.mkdir(parents=True, exist_ok=True)
    con = conectar()
    for nombre in HOJAS:
        try:
            pob = POBLACIONES[nombre](con)
        except sqlite3.Error as e:
            print(f"{HOJAS[nombre]['archivo']:22s} NO se generó: {e}")
            continue
        try:
            r = generar(nombre, pob, args.rehacer, sep)
        except PermissionError:
            print(f"{HOJAS[nombre]['archivo']:22s} NO se tocó: está abierta en otro programa (ciérrala y vuelve a correr)")
            continue
        falta = f" (sólo hay {r['poblacion']} en la base)" if r["filas"] < r["pedido"] else ""
        print(f"{r['hoja']:22s} {r['filas']:3d} filas{falta}; {r['conservadas']} ya etiquetadas conservadas; "
              f"población {r['poblacion']:,} en {r['estratos']} estratos")
        print("    nuevas por estrato: " + ", ".join(f"{h}={n}" for h, n in r["por_estrato"].items() if n))
    con.close()

    escribir_csv(ORO / "oro_categorias_opciones.csv", ["categoria", "etapa", "definicion"],
                 [{"categoria": c, "etapa": e, "definicion": d} for c, e, d in categorias_validas()], sep)
    escribir_csv(ORO / "oro_actividades_opciones.csv", ["resultado", "definicion"],
                 [{"resultado": k, "definicion": v} for k, v in criterios_actividad().items()], sep)
    escribir_csv(ORO / "oro_alertas_opciones.csv", ["es_real", "definicion"],
                 [{"es_real": k, "definicion": v} for k, v in ES_REAL.items()], sep)
    (ORO / "LEEME_oro.txt").write_text(LEEME, encoding="utf-8-sig")
    print(f"Hojas en {ORO} (separador {sep!r}). Las respuestas van vacías: las llena una persona.")


if __name__ == "__main__":
    main()
