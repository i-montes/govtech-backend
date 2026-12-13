"""
Paso 9b. Cumplimiento por actividad de los contratos que ejecutan apoyos (los de los programas), y de cualquier
contrato cuyo informe p09 no pudo partir por obligaciones.

p09 parte cada informe por su tabla «obligación | gestión | evidencia», el formato de los contratos de prestación de
servicios. Los convenios que entregan apoyos (capital semilla, comedores, alimentos, crédito) no informan así: sus
informes, actas de cierre y cuentas de cobro son documentos libres. Aquí las obligaciones salen del contrato y cada
documento de ejecución se lee contra ellas:

  1. El código toma del contrato (y del paquete contractual y los estudios previos) los ítems numerados que siguen a
     un encabezado de alcance u obligaciones, y las frases numeradas que empiezan con un verbo
     («1. Entregar…», «9.4 Transferir…», «b) Presentar…»).
  2. Jev decide cuáles son obligaciones, actividades o entregables de quien ejecuta el contrato (Noul por frase):
     descarta funciones de la entidad, requisitos de los beneficiarios y considerandos.
  3. Para cada documento de ejecución (informes, actas de cierre, cuentas de cobro…) y cada obligación, el código
     busca el pasaje del documento que más se le parece (palabras en común).
  4. Jev juzga el pasaje con los mismos criterios de p09: realizada_con_evidencia · realizada_sin_evidencia ·
     generica · no_requerida · no_reporta.

Salidas:
  obligaciones_contrato   una fila por obligación de cada contrato, con su fuente y la probabilidad de Jev
  actividades_informe     las filas de esos documentos (segmentacion = 'obligaciones_del_contrato')
  datos/salidas/cumplimiento_*.csv   se rehacen con todo (p09.resumir)

    python piloto_cali/p09b_cumplimiento_apoyos.py [--concurrencia 6]
"""

from __future__ import annotations

import argparse
import asyncio
import re
import unicodedata
from collections import Counter
from pathlib import Path

import jev
from comun import conectar, consola_utf8, extraer_texto
from p09_cumplimiento_actividades import CRITERIOS, DDL_ACT, UMBRAL, linea_contrato, resumir

VERSION = "oblig-apoyos-v1"
MAX_OBLIG = 25
MAX_CANDIDATOS = 80
VENTANA, PASO, MAX_PASAJE = 1500, 700, 1500

DDL_OBLIG = """CREATE TABLE IF NOT EXISTS obligaciones_contrato (
    contrato_id TEXT NOT NULL, n INTEGER NOT NULL, texto TEXT, documento_fuente TEXT,
    probabilidad REAL, metodo TEXT, PRIMARY KEY (contrato_id, n))"""

# «1. Entregar…», «9.4. Transferir…», «b) Presentar…»: número o letra y un verbo en infinitivo
RX_CAND = re.compile(r"(?:^|(?<=[\s;:.]))(?:\d{1,2}(?:\.\d{1,2}){0,2}[.)]?|[a-zñ]\))\s+"
                     r"(?:[A-ZÁÉÍÓÚÑ]|[a-záéíóúñ])[a-záéíóúñ]{2,}(?:ar|er|ir)(?:se|le|les|lo|la|los|las)?\b", re.M)
# encabezados detrás de los cuales vienen las obligaciones o el alcance
RX_ANCLA = re.compile(r"ALCANCE DEL OBJETO|OBLIGACIONES (ESPEC[IÍ]FICAS|DEL (CONTRATISTA|ALIADO|OPERADOR|ASOCIADO|COOPERANTE))|"
                      r"COMPROMISOS DE(L| LAS PARTES)|ACTIVIDADES (A DESARROLLAR|ESPEC[IÍ]FICAS)|ENTREGABLES|PRODUCTOS ESPERADOS", re.I)
RX_ITEM_NUM = re.compile(r"(?:^|(?<=[\s;:.]))(?:\d{1,2}(?:\.\d{1,2}){0,2}[.)]|[a-zñ]\)|[a-zñ]\.(?=\s)|(?:i{1,3}|iv|vi{0,3}|ix|x)[.)]"
                         r"|[•·▪●◦■□➢►\-–*])\s+[A-ZÁÉÍÓÚÑ¿a-záéíóúñ]", re.M)
# después de un encabezado, también los párrafos o ítems separados por «;» que empiezan con un verbo en infinitivo
RX_VERBO = re.compile(r"^\s*(?:[A-ZÁÉÍÓÚÑ]|[a-záéíóúñ])[a-záéíóúñ]{2,}(?:ar|er|ir)(?:se|le|les|lo|la|los|las)?\b")
RX_CONSIDERANDO = re.compile(r"(?i)que\b|por (medio|el cual)|art[ií]culo\b|ley\b|decreto\b")
# documentos de ejecución que no informan actividades
NO_EJECUCION = ("seguridad_social", "poliza", "registro_presupuestal", "cdp", "designacion_supervisor",
                "cuenta_cobro", "orden_pago", "factura")      # facturas y cobros no describen actividades
INFORMES = ("informe_supervision", "informe_contratista")
VACIAS = set("""contrato convenio contratista aliado actividades actividad cumplimiento ejecucion ejecutar
    municipio santiago distrito especial conforme establecido establecidos establecidas acuerdo presente
    realizar garantizar demas necesarias necesarios respectivo respectiva marco objeto entidad supervisor
    supervision durante mediante través traves cuales donde segun dicho dicha tales parte partes""".split())

P_ES_OBLIGACION = ("Frase numerada tomada del texto de un contrato público (`frase`). Quien ejecuta el contrato es "
                   "`contratista`. ¿Es una obligación, actividad o entregable que `contratista` debe cumplir en este "
                   "contrato? No lo es si es una función general de la entidad pública, una obligación de la entidad "
                   "contratante, un requisito que deben cumplir los beneficiarios, un considerando o una cláusula legal "
                   "genérica.")


def sin_tildes(s: str) -> str:
    return "".join(c for c in unicodedata.normalize("NFD", s) if unicodedata.category(c) != "Mn")


def _items(t: str, rx: re.Pattern, desde: int = 0, hasta: int | None = None) -> list[str]:
    ms = list(rx.finditer(t, desde, len(t) if hasta is None else hasta))
    out = []
    for i, m in enumerate(ms):
        fin = ms[i + 1].start() if i + 1 < len(ms) else m.end() + 600
        out.append(" ".join(t[m.start():min(fin, m.start() + 700)].split()))
    return out


def candidatos(texto: str) -> list[str]:
    """Primero los ítems numerados que siguen a un encabezado de alcance u obligaciones (aunque empiecen con un
    sustantivo: «7. Seguimiento a los apoyos otorgados»); después cualquier ítem numerado que empiece con un verbo."""
    t = re.sub(r"[ \t]+", " ", texto or "")
    crudos = []
    for m in RX_ANCLA.finditer(t):
        crudos += _items(t, RX_ITEM_NUM, m.end(), min(len(t), m.end() + 6000))
        # sin numeración: párrafos o ítems con «;» que empiezan con un verbo (Jev decide después si son obligaciones)
        for trozo in re.split(r"\n\s*\n|;\s*|\n(?=[A-ZÁÉÍÓÚÑ])", t[m.end():min(len(t), m.end() + 6000)]):
            if RX_VERBO.match(trozo):
                crudos.append(" ".join(trozo.split())[:700])
    crudos += _items(t, RX_CAND)
    out, vistos = [], set()
    for s in crudos:
        k = re.sub(r"^\S+\s+", "", s.lower())[:120]
        if len(s) >= 40 and k not in vistos and not RX_CONSIDERANDO.match(re.sub(r"^\S+\s+", "", s)):
            vistos.add(k)
            out.append(s)
    return out


def raices(s: str) -> set[str]:
    return {w[:7] for w in re.findall(r"[a-zñ]{5,}", sin_tildes(s.lower())) if w not in VACIAS}


def pasaje(oblig: str, texto: str) -> tuple[str, int]:
    """El trozo del documento con más palabras en común con la obligación, y cuántas comparte."""
    r = raices(re.sub(r"^\S+\s+", "", oblig))
    if not r or not texto:
        return "", 0
    mejor, puntos = "", 0
    for i in range(0, max(1, len(texto) - VENTANA // 2), PASO):
        trozo = texto[i:i + VENTANA]
        p = len(r & raices(trozo))
        if p > puntos:
            mejor, puntos = trozo, p
    return " ".join(mejor.split())[:MAX_PASAJE], puntos


def texto_de(f) -> str:
    try:
        return extraer_texto(Path(f["ruta_local"]), f["id_documento"])[1] or ""
    except Exception:
        return ""


async def correr(args) -> None:
    con = conectar()
    con.execute(DDL_ACT)
    con.execute(DDL_OBLIG)
    cache, sem, stats = jev.abrir_cache(), asyncio.Semaphore(args.concurrencia), Counter()
    contratos = [dict(r) for r in con.execute(
        """SELECT c.id_contrato, c.objeto, c.contratista FROM contratos c
           WHERE c.id_contrato IN (SELECT contrato_id FROM contrato_programa WHERE relacion IN ('ejecuta', 'constituye'))
              -- y cualquier contrato con un informe legible que p09 no pudo partir (no trae la tabla de obligaciones)
              OR c.id_contrato IN (SELECT a.contrato_id FROM actividades_informe a JOIN documentos d ON d.id_documento = a.id_documento
                                   WHERE a.resultado = 'sin_obligaciones' AND COALESCE(d.tiene_texto, 1) = 1
                                     AND d.categoria IN ('informe_supervision', 'informe_contratista')
                                     AND a.id_documento NOT IN (SELECT id_documento FROM actividades_informe WHERE n > 0))
           ORDER BY c.valor DESC""")]
    de_programa = {r[0] for r in con.execute(
        "SELECT contrato_id FROM contrato_programa WHERE relacion IN ('ejecuta', 'constituye')")}
    # limpieza: juicios de versiones anteriores sobre documentos que ya no se leen aquí (facturas, cobros)
    con.execute(f"""DELETE FROM actividades_informe WHERE segmentacion = 'obligaciones_del_contrato' AND id_documento IN
                    (SELECT id_documento FROM documentos WHERE categoria IN ({','.join('?' * len(NO_EJECUCION))}))""", NO_EJECUCION)
    print(f"Contratos de apoyos y contratos con informes que p09 no pudo partir: {len(contratos)}", flush=True)
    if not jev.hay_llave():
        raise SystemExit("Falta TYPESAFE_API_KEY")

    async with jev.cliente() as cli:
        for c in contratos:
            cid = c["id_contrato"]
            # 1. obligaciones del contrato
            fuentes = [dict(r) for r in con.execute(
                """SELECT id_documento, categoria, ruta_local FROM documentos
                   WHERE contrato_id = ? AND ruta_local IS NOT NULL AND categoria IN ('contrato', 'paquete_contractual', 'estudios_previos')
                   ORDER BY CASE categoria WHEN 'contrato' THEN 0 WHEN 'paquete_contractual' THEN 1 ELSE 2 END, fecha_carga""", (cid,))]
            if not any(candidatos(texto_de(f)) for f in fuentes):
                # sin documento del contrato legible: los informes suelen repetir las obligaciones (columna o lista)
                fuentes += [dict(r) for r in con.execute(
                    """SELECT id_documento, categoria, ruta_local FROM documentos
                       WHERE contrato_id = ? AND ruta_local IS NOT NULL AND COALESCE(tiene_texto, 1) = 1
                         AND categoria IN ('informe_supervision', 'informe_contratista')
                       ORDER BY fecha_carga LIMIT 6""", (cid,))]
            cands, de_doc = [], {}
            for f in fuentes:
                for s in candidatos(texto_de(f)):
                    k = re.sub(r"^\S+\s+", "", s.lower())[:120]
                    if k not in de_doc:
                        de_doc[k] = f["id_documento"]
                        cands.append(s)
            cands = cands[:MAX_CANDIDATOS]
            if not cands:
                print(f"  {cid}: el contrato no tiene obligaciones legibles (sin texto o sin lista numerada)", flush=True)
                stats["contrato_sin_obligaciones"] += 1
                continue
            estado = {"contratista": c["contratista"], "objeto_del_contrato": (c["objeto"] or "")[:600],
                      "frases": [{"numero": i + 1, "frase": s[:700]} for i, s in enumerate(cands)]}
            q = {f"f{i + 1}": {"type": "noul", "instructions": P_ES_OBLIGACION.replace("`frase`", f"`frases[{i}].frase`")}
                 for i in range(len(cands))}
            try:
                resp, de_cache = await jev.preguntar(cli, sem, cache, estado, q, cid, VERSION, "obligaciones")
            except Exception as ex:
                print(f"  ! {cid}: {str(ex)[:160]}", flush=True)
                stats["error"] += 1
                continue
            stats["cache" if de_cache else "llamadas"] += 1
            oblig = [(s, resp["answers"][f"f{i + 1}"]["noul"]) for i, s in enumerate(cands)
                     if resp["answers"].get(f"f{i + 1}", {}).get("noul", 0) >= UMBRAL][:MAX_OBLIG]
            con.execute("DELETE FROM obligaciones_contrato WHERE contrato_id = ?", (cid,))
            con.executemany("INSERT INTO obligaciones_contrato VALUES (?,?,?,?,?,'jev')",
                            [(cid, n, s, de_doc[re.sub(r"^\S+\s+", "", s.lower())[:120]], round(p, 3))
                             for n, (s, p) in enumerate(oblig, 1)])
            if not oblig:
                print(f"  {cid}: {len(cands)} frases numeradas, ninguna es obligación del ejecutor según Jev", flush=True)
                continue

            # 2. cada documento de ejecución contra esas obligaciones
            docs = [dict(r) for r in con.execute(
                f"""SELECT d.id_documento, d.nombre_archivo, d.categoria, d.ruta_local FROM documentos d
                    WHERE d.contrato_id = ? AND d.etapa IN ('ejecucion', 'cierre') AND d.ruta_local IS NOT NULL
                      AND COALESCE(d.categoria, '') NOT IN ({','.join('?' * len(NO_EJECUCION))})
                      {"" if cid in de_programa else "AND d.categoria IN ('informe_supervision', 'informe_contratista')"}
                      AND NOT EXISTS (SELECT 1 FROM actividades_informe a WHERE a.id_documento = d.id_documento
                                      AND a.n > 0 AND a.segmentacion IN ('tabla', 'texto'))
                    ORDER BY d.fecha_carga""", (cid, *NO_EJECUCION))]
            for d in docs:
                texto = texto_de(d)
                con.execute("DELETE FROM actividades_informe WHERE id_documento = ?", (d["id_documento"],))
                if len(texto.strip()) < 200:
                    con.execute("INSERT INTO actividades_informe (id_documento, contrato_id, n, segmentacion, resultado, metodo) "
                                "VALUES (?,?,0,'obligaciones_del_contrato','sin_texto','codigo')", (d["id_documento"], cid))
                    stats["doc_sin_texto"] += 1
                    continue
                pas = [pasaje(s, texto) for s, _ in oblig]
                estado = {"objeto_del_contrato": (c["objeto"] or "")[:600], "documento": d["nombre_archivo"],
                          "tipo_de_documento": d["categoria"],
                          "obligaciones": [{"numero": n, "obligacion": s[:600], "pasaje_del_documento": p}
                                           for n, ((s, _), (p, _)) in enumerate(zip(oblig, pas), 1)]}
                q = {f"o{n}": {"type": "choice", "criteria": CRITERIOS, "instructions": (
                    f"Documento de ejecución de un contrato público. Para la obligación número {n} "
                    f"(`obligaciones[{n - 1}].obligacion`), `obligaciones[{n - 1}].pasaje_del_documento` es el trozo del "
                    "documento que más se le parece. ¿Qué reporta el documento sobre lo que hizo el contratista para "
                    "esa obligación? Si el pasaje habla de otra cosa, es que no la reporta.")}
                    for n in range(1, len(oblig) + 1)}
                try:
                    resp, de_cache = await jev.preguntar(cli, sem, cache, estado, q, d["id_documento"], VERSION, "actividades")
                except Exception as ex:
                    print(f"  ! {d['id_documento']}: {str(ex)[:160]}", flush=True)
                    stats["error"] += 1
                    continue
                stats["cache" if de_cache else "llamadas"] += 1
                for n, ((s, _), (p, _)) in enumerate(zip(oblig, pas), 1):
                    a = resp["answers"].get(f"o{n}")
                    if not a:
                        continue
                    pr = a["probabilities"][a["choice"]]
                    res = a["choice"] if pr >= UMBRAL else "dudoso"
                    stats[res] += 1
                    con.execute("INSERT OR REPLACE INTO actividades_informe VALUES (?,?,?,?,?,?,?,?,?,'jev')",
                                (d["id_documento"], cid, n, s[:400], p[:900], "", "obligaciones_del_contrato", res, round(pr, 3)))
            con.commit()
            print(f"  {cid}: {len(oblig)} obligaciones de {len(cands)} frases · {len(docs)} documentos de ejecución", flush=True)
            if docs:
                print("  " + linea_contrato(con, cid).strip(), flush=True)
    con.commit()
    print("  " + ", ".join(f"{k}={v:,}" for k, v in sorted(stats.items())))
    resumir(con)


def main() -> None:
    consola_utf8()
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[1])
    ap.add_argument("--concurrencia", type=int, default=6)
    asyncio.run(correr(ap.parse_args()))


if __name__ == "__main__":
    main()
