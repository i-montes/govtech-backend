"""
Paso 5e. Segunda pasada con Jev para los documentos que siguen sin categoría ni etapa confiable.

p05b pregunta la categoría con ~30 opciones a la vez y sólo con el nombre del archivo y el comienzo del texto: en
documentos ambiguos Jev reparte la probabilidad entre categorías vecinas y ninguna llega a 0.7. Aquí se pregunta en
una sola llamada, con más contexto (objeto del contrato, entidad, tipo de contrato):

  - la etapa (antes de ejecutar, ejecución, modificación, cierre u otro), 5 opciones;
  - la categoría dentro de «antes de ejecutar» (20 opciones) y dentro de «ejecución» (5), como preguntas paralelas:
    se usa sólo la de la etapa que Jev eligió.

Se aplica sólo si Jev está seguro (probabilidad >= 0.7) y la regla era débil (< 0.85, la misma frontera de p05b):
  - etapa y categoría seguras → categoría de Jev (método `jev`);
  - sólo la etapa segura → la mejor categoría de esa etapa con `confianza_etapa` (método `jev_etapa`).
Lo que Jev no resuelva queda como estaba. Idempotente: las respuestas salen de la caché.

    python piloto_cali/p05e_etapas.py [--concurrencia 16] [--limite N]
"""
from __future__ import annotations

import argparse
import asyncio
import sys
from collections import Counter, defaultdict
from pathlib import Path

import jev
from comun import conectar, consola_utf8, extraer_texto
from p05b_modelo import CATEGORIAS, DEFINICIONES, ETAPA, MAX_CHARS, REGLA_FUERTE, grupo

VERSION = "etapas-v1"
UMBRAL = 0.7
NO_CONFIABLE = ("NOT (COALESCE(d.confianza,0) >= 0.85 OR COALESCE(d.metodo_clasificacion,'') = 'jev' "
                "OR COALESCE(d.confianza_etapa,0) >= 0.7)")

ETAPAS = {
    "previo": "Antes de ejecutar: planeación, selección, documentos del contratista, contrato, pólizas, presupuesto, "
              "designaciones y acta de inicio.",
    "ejecucion": "Ejecución: informes del contratista o del supervisor, cuentas de cobro, facturas, órdenes de pago, "
                 "planillas de seguridad social.",
    "modificacion": "Modificación del contrato: otrosí, adición, prórroga, suspensión o cesión.",
    "cierre": "Cierre: acta de terminación, de liquidación o paz y salvo.",
    "otro": "Ninguna de las anteriores (fotos, anexos sueltos, documentos ajenos al contrato).",
}
POR_GRUPO: dict[str, list[str]] = defaultdict(list)
for _c in CATEGORIAS:
    POR_GRUPO[grupo(_c)].append(_c)


def preguntas() -> dict:
    base = ("Documento cargado en SECOP dentro de un contrato público colombiano. Según `archivo` (nombre del archivo), "
            "`texto` (comienzo del contenido, puede faltar) y `contrato` (objeto, entidad y tipo de contrato)")
    q = {"etapa": {"type": "choice", "instructions": f"{base}, ¿a qué etapa del contrato pertenece el documento?",
                   "criteria": ETAPAS}}
    for g in ("previo", "ejecucion"):
        q[f"cat_{g}"] = {"type": "choice",
                         "instructions": f"{base}, y suponiendo que es un documento de la etapa «{ETAPAS[g].split(':')[0]}», "
                                         "¿qué tipo de documento es?",
                         "criteria": {c: DEFINICIONES[c] for c in POR_GRUPO[g]}}
    return q


def decidir(resp: dict) -> tuple[str | None, str | None, float, float]:
    """(categoría, etapa, p_categoría, p_etapa) a partir de la respuesta de Jev."""
    a = resp.get("answers", {})
    et = a.get("etapa") or {}
    g = et.get("choice")
    pe = (et.get("probabilities") or {}).get(g, 0.0) if g else 0.0
    if not g:
        return None, None, 0.0, 0.0
    if g in ("cierre", "modificacion", "otro"):
        return POR_GRUPO[g][0], g, pe, pe
    cat = a.get(f"cat_{g}") or {}
    c = cat.get("choice")
    return c, g, (cat.get("probabilities") or {}).get(c, 0.0), pe


async def correr(args) -> None:
    con = conectar()
    filas = [dict(r) for r in con.execute(f"""
        SELECT d.id_documento, d.nombre_archivo, d.ruta_local, d.categoria, COALESCE(d.confianza, 0) AS confianza,
               c.objeto, c.tipo_contrato, e.nombre AS entidad
        FROM documentos d LEFT JOIN contratos c ON c.id_contrato = d.contrato_id
        LEFT JOIN entidades e ON e.id = c.entidad_id
        WHERE {NO_CONFIABLE} AND COALESCE(d.confianza, 0) < ? ORDER BY d.id_documento""", (REGLA_FUERTE,))]
    if args.limite:
        filas = filas[: args.limite]
    print(f"Documentos sin categoría ni etapa confiable: {len(filas)}", flush=True)
    cache, sem, stats = jev.abrir_cache(), asyncio.Semaphore(args.concurrencia), Counter()
    q = preguntas()

    async def uno(cli, f):
        texto = ""
        if f["ruta_local"] and Path(f["ruta_local"]).exists():
            try:
                _, texto = extraer_texto(Path(f["ruta_local"]), f["id_documento"])
            except Exception:
                texto = ""
        estado = {"archivo": f["nombre_archivo"], "texto": " ".join(texto.split())[:MAX_CHARS] or None,
                  "contrato": {"objeto": (f["objeto"] or "")[:600] or None, "entidad": f["entidad"],
                               "tipo": f["tipo_contrato"]}}
        try:
            resp, de_cache = await jev.preguntar(cli, sem, cache, estado, q, f["id_documento"], VERSION, "etapas")
        except Exception as ex:
            stats["error"] += 1
            print(f"  ! {f['id_documento']}: {str(ex)[:160]}", flush=True)
            return
        stats["cache" if de_cache else "llamadas"] += 1
        c, g, pc, pe = decidir(resp)
        if c and pc >= UMBRAL and pe >= UMBRAL:
            con.execute("""UPDATE documentos SET categoria=?, etapa=?, confianza=?, confianza_etapa=?, metodo_clasificacion='jev'
                           WHERE id_documento=?""", (c, ETAPA.get(c, "otro"), round(min(pc, pe), 3), round(pe, 3), f["id_documento"]))
            stats["categoria_y_etapa"] += 1
        elif c and g != "otro" and pe >= UMBRAL:
            con.execute("""UPDATE documentos SET categoria=?, etapa=?, confianza=?, confianza_etapa=?, metodo_clasificacion='jev_etapa'
                           WHERE id_documento=?""", (c, ETAPA.get(c, "otro"), round(pc, 3), round(pe, 3), f["id_documento"]))
            stats["solo_etapa"] += 1
        else:
            stats["sigue_dudoso"] += 1
        if (stats["cache"] + stats["llamadas"]) % 200 == 0:
            con.commit()
            print(f"  … {stats['cache'] + stats['llamadas']} documentos", flush=True)

    async with jev.cliente() as cli:
        await asyncio.gather(*(uno(cli, f) for f in filas))
    con.commit()
    print("Resultado:", dict(stats), flush=True)
    n = con.execute(f"SELECT count(*) FROM documentos d WHERE {NO_CONFIABLE}").fetchone()[0]
    t = con.execute("SELECT count(*) FROM documentos").fetchone()[0]
    print(f"Documentos sin categoría ni etapa confiable ahora: {n:,} de {t:,} ({100 * n / max(t, 1):.2f} %)")


def main() -> None:
    consola_utf8()
    ap = argparse.ArgumentParser()
    ap.add_argument("--concurrencia", type=int, default=16)
    ap.add_argument("--limite", type=int, default=0)
    args = ap.parse_args()
    if not jev.hay_llave():
        sys.exit("Falta TYPESAFE_API_KEY (../.env)")
    asyncio.run(correr(args))


if __name__ == "__main__":
    main()
