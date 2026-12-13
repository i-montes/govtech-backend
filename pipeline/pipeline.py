"""
Pipeline completo, de las fuentes a las medidas: un solo comando.

    python piloto_cali/pipeline.py                     # todo (reutiliza la base y lo ya descargado)
    python piloto_cali/pipeline.py --desde-cero        # borra piloto.db y la reconstruye desde las fuentes
    python piloto_cali/pipeline.py --desde p06         # retomar desde un paso
    python piloto_cali/pipeline.py --sin-descarga      # no baja documentos (usa los que ya hay)
    python piloto_cali/pipeline.py --lista             # muestra los pasos

--desde-cero borra sólo la base. Se conservan: los archivos descargados (datos/docs, datos/crudos), que se
verifican y se vuelven a bajar si faltan, y la caché del modelo (datos/cache_modelo.db), para no pagar dos veces
el mismo juicio. Cada corrida queda registrada en datos/salidas/corrida.json.
"""

from __future__ import annotations

import argparse
import json
import os
import sqlite3
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path

AQUI = Path(__file__).resolve().parent
DB = AQUI / "datos" / "piloto.db"
CORRIDA = AQUI / "datos" / "salidas" / "corrida.json"

# (nombre, script, argumentos, qué hace)
PASOS = [
    ("p01", "p01_fuentes_cali.py", [], "tablero de Cali y programas semilla"),
    ("p02", "p02_secop.py", [], "SECOP II: contratos, facturas, lista de documentos, otros contratos de los contratistas"),
    ("p02b", "p02b_secop1.py", [], "SECOP I: contratos y lista de archivos (Cámara de Comercio de Cali y entidades de Cali)"),
    ("p10", "p10_proyectos.py", [], "proyectos y programas con BPIN + MapaInversiones"),
    ("p11", "p11_programas.py", [], "catálogo de programas y pares de programas"),
    ("p11b", "p11b_alcance.py", [], "alcance: qué contratos son de subsidios o apoyos y de qué programa (Jev + semillas)"),
    ("p03", "p03_clasificar.py", [], "clasificación por nombre de archivo (reglas)"),
    ("p04", "p04_descargar.py", [], "descarga de los documentos que sirven para medir y de todos los de contratos de apoyos"),
    ("p03b", "p03_clasificar.py", [], "clasificación con el texto de lo descargado (reglas)"),
    ("p05", "p05_extraer.py", [], "extracción de campos por expresiones regulares"),
    ("p05b", "p05b_modelo.py", ["--backend", "jev"], "Jev: clasifica los dudosos y extrae campos"),
    ("p04b", "p04_descargar.py", ["--dudosos"], "descarga de los que siguen sin categoría ni etapa confiable"),
    ("p03c", "p03_clasificar.py", [], "clasificación por texto de los recién descargados"),
    ("p05c", "p05_extraer.py", [], "extracción por reglas otra vez (incluye los recién descargados)"),
    ("p05d", "p05b_modelo.py", ["--backend", "jev"], "Jev otra vez (lo ya juzgado sale de la caché)"),
    ("p05e", "p05e_etapas.py", [], "Jev: segunda pasada por etapa, con el objeto del contrato, para los que siguen dudosos"),
    ("p08", "p08_rud_cenu.py", [], "RUD oficial (UNGRD) por municipio y fecha + censo económico (CENU)"),
    ("p09", "p09_cumplimiento_actividades.py", [], "cumplimiento por actividad en cada informe (Jev)"),
    ("p04c", "p04_descargar.py", ["--obligaciones"], "descarga los contratos que faltan para leer las obligaciones"),
    ("p09b", "p09b_cumplimiento_apoyos.py", [], "cumplimiento por obligación en los contratos de los programas (Jev)"),
    ("p16", "p16_entregas_informes.py", [], "entregas que reportan los informes de contratos locales: beneficiarios y plata (Jev)"),
    ("p11c", "p11c_asignacion.py", [], "acto de asignación: ¿hay un acto publicado que asigne el apoyo a beneficiarios? (Jev)"),
    ("p12", "p12_sinteticos.py", [], "beneficiarios y ayudas sintéticos"),
    ("p12b", "p12b_sinteticos_ciudades.py", [], "sintéticos de Pereira, Manizales y Armenia (con casos que cuadran y que no)"),
    ("p13", "p13_confirmaciones.py", [], "confirmaciones por WhatsApp sintéticas clasificadas con Jev"),
    ("p06", "p06_evaluar.py", [], "medidas M1..M18 → verificaciones y alertas"),
    ("p14", "p14_concentracion.py", [], "concentración y combinaciones de ayudas"),
    ("p07", "p07_flujos.py", [], "flujos de la plata → sankey.json"),
    ("p15", "p15_subsidios.py", [], "resumen por programa público: cadena anuncio → contrato → pagos → entrega y qué falta en cada eslabón"),
    ("ver", "verificar.py", [], "benchmarks de aceptación"),
]
OPCIONALES_SI_FALTA = {"p11", "p12", "p13", "p14", "ver"}     # se saltan si el script aún no existe
NO_DETIENE = {"ver"}                                          # su código de salida se registra pero no corta


def conteos() -> dict:
    if not DB.exists():
        return {}
    con = sqlite3.connect(f"file:{DB.as_posix()}?mode=ro", uri=True)
    try:
        return {t: con.execute(f"SELECT count(*) FROM [{t}]").fetchone()[0]
                for (t,) in con.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY 1")}
    finally:
        con.close()


def ahora() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def main() -> int:
    nombres = [p[0] for p in PASOS]
    ap = argparse.ArgumentParser()
    ap.add_argument("--desde", default=nombres[0], choices=nombres)
    ap.add_argument("--hasta", default=nombres[-1], choices=nombres)
    ap.add_argument("--desde-cero", action="store_true", help="Borra piloto.db antes de empezar")
    ap.add_argument("--sin-descarga", action="store_true")
    ap.add_argument("--concurrencia", type=int, default=12, help="Descargas simultáneas")
    ap.add_argument("--lista", action="store_true")
    args = ap.parse_args()

    if args.lista:
        for n, script, extra, que in PASOS:
            print(f"{n:5s} {script + ' ' + ' '.join(extra):45s} {que}")
        return 0
    if args.desde_cero:
        if args.desde != nombres[0]:
            ap.error("--desde-cero no se combina con --desde")
        for f in (DB, DB.with_name(DB.name + "-wal"), DB.with_name(DB.name + "-shm")):
            if f.exists():
                f.unlink()
        print("Base borrada: se reconstruye desde las fuentes.")

    registro = {"inicio": ahora(), "fin": None, "desde_cero": bool(args.desde_cero),
                "desde": args.desde, "hasta": args.hasta, "pasos": [], "conteos": {}}
    env = {**os.environ, "PYTHONIOENCODING": "utf-8", "PYTHONUNBUFFERED": "1"}
    codigo_final = 0
    for nombre, script, extra, que in PASOS[nombres.index(args.desde): nombres.index(args.hasta) + 1]:
        if nombre in ("p04", "p04b", "p04c") and args.sin_descarga:
            continue
        if not (AQUI / script).exists():
            if nombre in OPCIONALES_SI_FALTA:
                print(f"\n=== {nombre}: {script} no existe todavía, se salta")
                continue
            print(f"\n!!! falta {script}")
            return 2
        extra = [*extra, "--concurrencia", str(args.concurrencia)] if nombre.startswith("p04") else extra
        print(f"\n=== {nombre}: {script} {' '.join(extra)}  —  {que}", flush=True)
        t = time.time()
        r = subprocess.run([sys.executable, str(AQUI / script), *extra], cwd=AQUI, env=env)
        seg = round(time.time() - t)
        print(f"--- {nombre} terminó en {seg}s (código {r.returncode})", flush=True)
        registro["pasos"].append({"paso": nombre, "script": script, "codigo": r.returncode, "segundos": seg})
        registro["fin"], registro["conteos"] = ahora(), conteos()
        CORRIDA.parent.mkdir(parents=True, exist_ok=True)
        CORRIDA.write_text(json.dumps(registro, ensure_ascii=False, indent=1), encoding="utf-8")
        if r.returncode != 0:
            codigo_final = r.returncode
            if nombre not in NO_DETIENE:
                return r.returncode
    return codigo_final


if __name__ == "__main__":
    sys.exit(main())
