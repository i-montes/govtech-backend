"""
Paso 9. Cumplimiento por actividad (obligación) de cada contrato, a partir de sus informes.

1. El código parte cada informe (de supervisión o del contratista, o la cuenta de cobro cuando el contrato no
   publica el informe aparte) en obligaciones:
     a) tabla del PDF (obligación | gestión realizada | evidencias), si la tiene con bordes;
     b) si no, bloques numerados del texto después de "Obligaciones específicas" / "Actividades".
2. Jev juzga cada obligación del informe (una pregunta Choice por obligación, todas en una llamada):
     realizada_con_evidencia · realizada_sin_evidencia · generica · no_reporta
3. Se agrega por contrato y número de obligación a lo largo de las cuotas.

Salidas:
  actividades_informe   una fila por informe y obligación, con el juicio y su probabilidad
  datos/salidas/cumplimiento_actividades.csv   contrato × obligación: cuántos informes, cuántos con evidencia...
  datos/salidas/cumplimiento_contratos.csv     contrato: % de obligación-cuota con actividad concreta

    python piloto_cali/p09_cumplimiento_actividades.py [--limite N] [--concurrencia 6] [--seco]
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import re
import sys
from collections import Counter
import os
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

import httpx
import pandas as pd

from comun import SALIDAS, ahora, conectar, consola_utf8, extraer_texto
import jev

VERSION = "act-v2"
VERSION_BASE = "v3"          # parte fija de la llave de caché (no cambiar: invalida juicios ya pagados)
UMBRAL = 0.7
MAX_OBLIG = 25
MAX_CELDA = 900

DDL_ACT = """CREATE TABLE IF NOT EXISTS actividades_informe (
    id_documento TEXT NOT NULL, contrato_id TEXT, n INTEGER NOT NULL,
    obligacion TEXT, gestion TEXT, evidencia TEXT, segmentacion TEXT,
    resultado TEXT, probabilidad REAL, metodo TEXT DEFAULT 'jev',
    PRIMARY KEY (id_documento, n))"""

RX_NUM = re.compile(r"^\s*(\d{1,2})\s*[.)\-]+\s*\)?\s*")
RX_INICIO = re.compile(r"OBLIGACI[OÓ]N(?:ES)?\s+(?:ESPEC[IÍ]FICAS|DEL CONTRATISTA|CONTRACTUALES)|"
                       r"ACTIVIDADES\s+(?:PARA EL CUMPLIMIENTO|REALIZADAS|DESARROLLADAS)", re.I)
RX_FIN = re.compile(r"CERTIFICADO DE CUMPLIMIENTO|SEGURIDAD SOCIAL|OBSERVACIONES|FIRMA DEL|FIRMAS RESPONSABLES|"
                    r"RECOMENDACIONES PARA|"
                    r"PARA CONSTANCIA|RECIBIDO A SATISFACCI", re.I)
RX_ENCAB = re.compile(r"OBLIGACI|ACTIVIDAD|GESTI[OÓ]N REALIZADA|RESULTADOS Y AVANCES", re.I)
RX_FIN_TAB = re.compile(r"SEGURIDAD SOCIAL|PLANILLA|CERTIFICA|FIRMA|OBSERVACIONES|RECOMENDACIONES|VALOR TOTAL|INFORMACI[OÓ]N DEL PAGO", re.I)
RX_SECCION = re.compile(r"RECOMENDACIONES|FIRMAS? RESPONSABLES?|TIPO DE INFORME|ASPECTOS GENERALES|INFORMACI[OÓ]N|DATOS DEL|IDENTIFICACI|VALOR|SEGURIDAD SOCIAL|"
                        r"PLAZO|OBJETO DEL CONTRATO|CONTRATISTA:|SUPERVISOR:|PERIODO", re.I)
RX_ITEM = re.compile(r"(?m)^\s*(\d{1,2})\s*[.)]+\s+(?=\S)")
RX_ITEM_TOL = re.compile(r"(?m)^\s*(\d{1,2})\s*[.)]+\s*(?=[^\W\d_])")        # también "1.Participar" (sin espacio)
RX_INVISIBLE = re.compile("[\u200b\u200c\u200d\u2060\ufeff]")                   # espacios de ancho cero de Word

CRITERIOS = {
    "realizada_con_evidencia": "Describe una actividad concreta hecha en el periodo (qué, dónde, cuándo o cuánto) "
                               "y cita evidencia verificable: enlace, acta, listado, registro fotográfico, "
                               "número de documento o radicado.",
    "realizada_sin_evidencia": "Describe una actividad concreta hecha en el periodo, pero sin evidencia verificable.",
    "generica": "Sólo repite o parafrasea la obligación, o usa frases genéricas sin hechos concretos "
                "(«se dio cumplimiento», «apoyó en lo requerido»).",
    "no_requerida": "Dice que la actividad no se requirió, no se asignó o no aplicó en el periodo.",
    "no_reporta": "No dice nada sobre lo hecho para esta obligación, o dice que no se realizó sin justificarlo.",
}


def limpia(s) -> str:
    return " ".join(str(s or "").split())[:MAX_CELDA]


def por_tablas(ruta: Path) -> list[dict]:
    """Filas (obligación | gestión | evidencia) de las tablas que siguen a un encabezado de obligaciones."""
    import fitz
    filas: list[dict] = []
    try:
        doc = fitz.open(ruta)
    except Exception:
        return filas
    tablas = []
    for page in doc:
        try:
            tablas += [t for t in page.find_tables().tables if t.col_count >= 2]
        except Exception:
            continue
    datos = [[[limpia(x) for x in r] + ["", ""] for r in t.extract()] for t in tablas]
    encabezado = [any(RX_ENCAB.search(" ".join(r)) for r in d[:2]) for d in datos]
    dentro = False
    for t, d, enc in zip(tablas, datos, encabezado):
        primera = " ".join(d[0]) if d else ""
        if enc:
            dentro = True
        elif dentro and RX_FIN_TAB.search(primera[:120]):
            dentro = False
        # sin encabezado en ninguna tabla: se aceptan tablas de 3+ columnas con filas numeradas
        if not (dentro or (not any(encabezado) and t.col_count >= 3)):
            continue
        for celdas in d:
            m = RX_NUM.match(celdas[0])
            if m and len(celdas[0]) > 40 and not RX_SECCION.match(celdas[0][m.end():m.end() + 40]):
                filas.append({"n": int(m.group(1)), "obligacion": celdas[0], "gestion": celdas[1],
                              "evidencia": celdas[2] if t.col_count > 2 else ""})
            elif filas and not celdas[0] and (celdas[1] or celdas[2]):   # continuación de la fila anterior
                filas[-1]["gestion"] = limpia(filas[-1]["gestion"] + " " + celdas[1])
                filas[-1]["evidencia"] = limpia(filas[-1]["evidencia"] + " " + celdas[2])
    vistos, out = set(), []
    for f in filas:
        if f["n"] not in vistos:
            vistos.add(f["n"])
            out.append(f)
    return out[:MAX_OBLIG]


def por_texto(texto: str) -> list[dict]:
    """Bloques numerados después del encabezado de obligaciones. Primero la lectura estricta (lista 1, 2, 3...
    desde el primer encabezado); si no da, una tolerante: sin espacios invisibles, probando cada encabezado,
    y aceptando que falte un número."""
    m = RX_INICIO.search(texto)
    if not m:
        return []
    b = _bloques(texto[m.end():], estricto=True)
    if len(b) >= 2:
        return b
    texto = RX_INVISIBLE.sub(" ", texto)
    mejor: list[dict] = []
    for m in RX_INICIO.finditer(texto):
        b = _bloques(texto[m.end():], estricto=False)
        if len(b) > len(mejor):
            mejor = b
        if len(mejor) >= 3:
            break
    return mejor


def _bloques(cuerpo: str, estricto: bool) -> list[dict]:
    f = RX_FIN.search(cuerpo, 200)
    cuerpo = cuerpo[: f.start()] if f else cuerpo[:30000]
    items = list((RX_ITEM if estricto else RX_ITEM_TOL).finditer(cuerpo))
    out, esperado = [], (1 if estricto else None)
    for i, it in enumerate(items):
        n = int(it.group(1))
        if esperado is None:
            if n > 2:                # la lista arranca en 1 (o en 2 si el 1 quedó pegado al encabezado)
                continue
        elif n != esperado and (estricto or n != esperado + 1):   # numeraciones internas se ignoran
            continue
        j = i + 1
        while j < len(items) and int(items[j].group(1)) not in ((n + 1,) if estricto else (n + 1, n + 2)):
            j += 1
        fin = items[j].start() if j < len(items) else len(cuerpo)
        out.append({"n": n, "bloque": limpia(cuerpo[it.start():fin][:2500])})
        esperado = n + 1
    return out[:MAX_OBLIG]


def segmentar(ruta: Path, texto: str) -> tuple[list[dict], str]:
    t = por_tablas(ruta) if ruta.suffix.lower() == ".pdf" else []
    vacias = sum(1 for f in t if not (f["gestion"] or f["evidencia"]))
    if len(t) >= 2 and vacias <= len(t) / 2:
        return t, "tabla"
    b = por_texto(texto)
    return (b, "texto") if len(b) >= 2 else ([], "sin_obligaciones")


def preguntas(oblig: list[dict]) -> dict:
    q = {}
    for i, o in enumerate(oblig):
        ruta = f"`obligaciones[{i}]`"
        q[f"o{o['n']}"] = {"type": "choice", "criteria": CRITERIOS, "instructions": (
            f"Informe de ejecución de un contrato público. Para la obligación número {o['n']} ({ruta}), "
            "¿qué reporta el informe sobre lo que hizo el contratista en el periodo?" +
            (" El bloque mezcla el texto de la obligación con lo reportado; separa una cosa de la otra."
             if "bloque" in o else ""))}
    return q


def linea_contrato(con, cid: str) -> str:
    r = con.execute("""SELECT COUNT(DISTINCT id_documento), COUNT(DISTINCT n),
                              SUM(resultado='realizada_con_evidencia'), SUM(resultado='realizada_sin_evidencia'),
                              SUM(resultado='generica'), SUM(resultado='no_reporta'), SUM(resultado IN ('dudoso','celda_vacia','no_requerida'))
                       FROM actividades_informe WHERE contrato_id=? AND n > 0""", (cid,)).fetchone()
    inf, obl, ce, se, ge, nr, du = [x or 0 for x in r]
    juz = ce + se + ge + nr
    if not juz:
        return f"  {cid}: sin obligaciones legibles en sus informes"
    return (f"  {cid}: {inf} informes, {obl} obligaciones | concreta {100 * (ce + se) / juz:.0f}% "
            f"(con evidencia {100 * ce / juz:.0f}%), genérica {100 * ge / juz:.0f}%, no reporta {nr}, no requerida/dudosa/vacía {du}")


def segmentar_fila(f: dict) -> tuple[list[dict], str]:
    """Lee y parte un informe. Va en un proceso aparte (ProcessPoolExecutor): debe ser de nivel de módulo."""
    ruta = Path(f["ruta_local"])
    if not ruta.exists():
        return [], "sin_archivo"
    try:
        _, texto = extraer_texto(ruta, f["id_documento"])
    except Exception:
        return [], "sin_texto"
    return segmentar(ruta, texto)


async def correr(args) -> None:
    con = conectar()
    con.execute(DDL_ACT)
    cache = jev.abrir_cache()
    hechos = set() if args.rehacer else {r[0] for r in con.execute("SELECT DISTINCT id_documento FROM actividades_informe")}
    filas = [dict(f) for f in con.execute(
        """SELECT d.id_documento, d.contrato_id, d.nombre_archivo, d.ruta_local, c.objeto
           FROM documentos d LEFT JOIN contratos c ON c.id_contrato = d.contrato_id
           WHERE d.ruta_local IS NOT NULL AND (d.categoria IN ('informe_supervision','informe_contratista')
                 -- muchos contratistas pegan el informe de actividades a la cuenta de cobro: se leen las de los
                 -- contratos que no publican el informe aparte
                 OR (d.categoria = 'cuenta_cobro' AND d.contrato_id NOT IN (
                     SELECT contrato_id FROM documentos WHERE categoria IN ('informe_supervision','informe_contratista')
                       AND contrato_id IS NOT NULL)))
           ORDER BY d.contrato_id, d.fecha_carga""").fetchall() if f["id_documento"] not in hechos]
    if args.limite:
        filas = filas[: args.limite]
    if not args.seco and not os.environ.get("TYPESAFE_API_KEY"):
        sys.exit("Falta TYPESAFE_API_KEY")
    pendientes = Counter(f["contrato_id"] for f in filas)
    print(f"Informes por procesar: {len(filas)} de {len(pendientes)} contratos (ya hechos: {len(hechos)})", flush=True)

    loop = asyncio.get_running_loop()
    # PyMuPDF no se puede usar desde varios hilos, pero sí desde varios procesos: un PDF por proceso
    pool = ProcessPoolExecutor(max_workers=args.procesos)
    cola: asyncio.Queue = asyncio.Queue(maxsize=args.concurrencia * 3)
    stats, seg = Counter(), Counter()
    ejemplos = []
    print(f"Lectura de PDF en {args.procesos} procesos; {args.concurrencia} preguntas a Jev a la vez", flush=True)

    async def segmentar_una(f):
        return f, await loop.run_in_executor(pool, segmentar_fila, {"ruta_local": f["ruta_local"], "id_documento": f["id_documento"]})

    async def productor():
        # los informes pasan a Jev a medida que termina su lectura (no en orden)
        for tarea in asyncio.as_completed([segmentar_una(f) for f in filas]):
            f, (oblig, como) = await tarea
            seg[como] += 1
            await cola.put((f, oblig, como))
        for _ in range(args.concurrencia):
            await cola.put(None)

    sem = asyncio.Semaphore(args.concurrencia)
    async with jev.cliente() as cli:
        async def juzgar(f, oblig, como):
            if not oblig or args.seco:
                if args.seco and oblig and len(ejemplos) < 15:
                    ejemplos.append({"doc": f["nombre_archivo"], "como": como, "obligaciones": oblig})
                if not args.seco:   # marca el informe para no volver a segmentarlo
                    con.execute("INSERT OR REPLACE INTO actividades_informe (id_documento, contrato_id, n, segmentacion, resultado) "
                                "VALUES (?,?,0,?,'sin_obligaciones')", (f["id_documento"], f["contrato_id"], como))
                return
            estado = {"contrato_objeto": (f["objeto"] or "")[:600], "archivo": f["nombre_archivo"],
                      "obligaciones": [{k: v for k, v in o.items() if k != "n"} | {"numero": o["n"]} for o in oblig]}
            vacias = [o for o in oblig if "bloque" not in o and not (o["gestion"] or o["evidencia"])]
            for o in vacias:
                con.execute("INSERT OR REPLACE INTO actividades_informe VALUES (?,?,?,?,?,?,?,?,?,'codigo')",
                            (f["id_documento"], f["contrato_id"], o["n"], o["obligacion"], "", "", como,
                             "celda_vacia", None))
            oblig = [o for o in oblig if o not in vacias]
            if not oblig:
                return
            estado["obligaciones"] = [{k: v for k, v in o.items() if k != "n"} | {"numero": o["n"]} for o in oblig]
            q = preguntas(oblig)
            try:
                resp, de_cache = await jev.preguntar(cli, sem, cache, estado, q, f["id_documento"],
                                                     VERSION_BASE, VERSION)
            except Exception as e:
                stats["error"] += 1; print(f"  ! {f['id_documento']}: {str(e)[:160]}", flush=True); return
            if de_cache:
                stats["cache"] += 1
            else:
                stats["tokens_in"] += resp.get("usage", {}).get("input_tokens", 0); stats["llamadas"] += 1
            for o in oblig:
                a = resp["answers"].get(f"o{o['n']}")
                if not a:
                    continue
                p = a["probabilities"][a["choice"]]
                res = a["choice"] if p >= UMBRAL else "dudoso"
                stats[res] += 1
                con.execute("INSERT OR REPLACE INTO actividades_informe VALUES (?,?,?,?,?,?,?,?,?,'jev')",
                            (f["id_documento"], f["contrato_id"], o["n"],
                             o.get("obligacion") or o.get("bloque", "")[:400], o.get("gestion"), o.get("evidencia"),
                             como, res, round(p, 3)))

        async def trabajador():
            while (item := await cola.get()) is not None:
                f = item[0]
                await juzgar(*item)
                con.commit()
                pendientes[f["contrato_id"]] -= 1
                if pendientes[f["contrato_id"]] == 0 and not args.seco:
                    print(linea_contrato(con, f["contrato_id"]), flush=True)

        await asyncio.gather(productor(), *(trabajador() for _ in range(args.concurrencia)))
    pool.shutdown()
    con.commit()
    print(f"\nSegmentación: {dict(seg)}")
    print("  " + ", ".join(f"{k}={v:,}" for k, v in sorted(stats.items())))
    if args.seco:
        ruta = SALIDAS / "actividades_seco.json"
        ruta.write_text(json.dumps(ejemplos, ensure_ascii=False, indent=1), encoding="utf-8")
        print(f"Ejemplos de segmentación en {ruta}")
        return
    resumir(con)


def resumir(con) -> None:
    df = pd.read_sql("SELECT * FROM actividades_informe WHERE n > 0", con)
    if df.empty:
        return
    piv = (df.assign(v=1).pivot_table(index=["contrato_id", "n"], columns="resultado", values="v",
                                      aggfunc="sum", fill_value=0).reset_index())
    for c in [*CRITERIOS, "dudoso", "celda_vacia"]:
        if c not in piv:
            piv[c] = 0
    piv["informes"] = piv[[*CRITERIOS, "dudoso", "celda_vacia"]].sum(axis=1)
    juzgables = (piv[[*CRITERIOS]].sum(axis=1) - piv.no_requerida).clip(lower=1)
    piv["pct_concreta"] = ((piv.realizada_con_evidencia + piv.realizada_sin_evidencia) / juzgables).round(2)
    piv["nunca_concreta"] = ((piv.realizada_con_evidencia + piv.realizada_sin_evidencia == 0)
                             & ((piv.generica + piv.no_reporta) > 0))
    texto = df.sort_values("id_documento").groupby(["contrato_id", "n"]).obligacion.first().str[:200]
    piv = piv.merge(texto.reset_index(), on=["contrato_id", "n"])
    piv.to_csv(SALIDAS / "cumplimiento_actividades.csv", index=False, encoding="utf-8")

    g = df[df.resultado.isin([c for c in CRITERIOS if c != "no_requerida"])].groupby("contrato_id")
    por_c = pd.DataFrame({
        "informes": df.groupby("contrato_id").id_documento.nunique(),
        "obligaciones": df.groupby("contrato_id").n.nunique(),
        "juicios": g.size(),
        "pct_con_evidencia": g.resultado.apply(lambda s: (s == "realizada_con_evidencia").mean()).round(2),
        "pct_concreta": g.resultado.apply(lambda s: s.isin(["realizada_con_evidencia", "realizada_sin_evidencia"]).mean()).round(2),
        "pct_generica": g.resultado.apply(lambda s: (s == "generica").mean()).round(2),
        "obligaciones_nunca_concretas": piv.groupby("contrato_id").nunca_concreta.sum(),
    }).fillna(0).reset_index()
    por_c.to_csv(SALIDAS / "cumplimiento_contratos.csv", index=False, encoding="utf-8")

    tot = df.resultado.value_counts()
    print("\nJuicios por obligación-informe:", tot.to_dict())
    print(f"Contratos: {len(por_c)}; con alguna obligación nunca reportada en concreto: "
          f"{int((por_c.obligaciones_nunca_concretas > 0).sum())}; "
          f"mediana % concreta: {por_c.pct_concreta.median():.0%}")
    print("\nContratos con menor % de actividad concreta:")
    print(por_c.sort_values(["pct_concreta", "juicios"], ascending=[True, False]).head(10).to_string(index=False))
    print(f"\nSalidas: {SALIDAS / 'cumplimiento_actividades.csv'} y {SALIDAS / 'cumplimiento_contratos.csv'}")


def main() -> None:
    consola_utf8()
    ap = argparse.ArgumentParser()
    ap.add_argument("--limite", type=int, default=0)
    ap.add_argument("--concurrencia", type=int, default=10, help="preguntas a Jev a la vez")
    ap.add_argument("--procesos", type=int, default=max(1, min(8, (os.cpu_count() or 2) - 2)), help="PDF leídos a la vez")
    ap.add_argument("--seco", action="store_true", help="Sólo segmenta y guarda ejemplos, sin llamar a Jev")
    ap.add_argument("--rehacer", action="store_true", help="Vuelve a procesar informes ya hechos")
    asyncio.run(correr(ap.parse_args()))


if __name__ == "__main__":
    main()
