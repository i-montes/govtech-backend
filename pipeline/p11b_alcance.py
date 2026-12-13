"""
Paso 11b. Alcance: ¿qué contratos tienen que ver con subsidios o apoyos directos a los afectados?

El reto es seguir los APOYOS; la mayoría de los contratos de la emergencia son compras y personal
(demoliciones, logística, prestación de servicios) y no entregan apoyos a nadie. Cada contrato queda en
`contrato_alcance` con una de estas marcas:

  apoyo_afectados_sismo   entrega, canaliza u opera apoyos directos a personas, hogares o negocios afectados
  subsidio_otro           entrega subsidios, pero no por el sismo (p. ej. subsidios de servicios públicos)
  no_entrega_apoyos       compra bienes, obras o servicios
  dudoso                  Jev no llegó a 0,7

Cómo se decide:
  1. Prestación de servicios con una persona natural → no_entrega_apoyos (regla). Lo mismo lo que es para
     funcionarios de las entidades (dotación, colectas por nómina): no aplica.
  2. Los demás: Jev lee el objeto del contrato (Choice con probabilidad).
  3. Los contratos que una semilla (proyectos_subsidios.csv o contratos_programa.csv) amarra como ejecutores
     de un programa del catálogo quedan como apoyo_afectados_sismo.

Después amarra cada contrato a su programa en `contrato_programa` (un contrato puede servir a varios). Ningún
contrato de apoyos queda sin programa: si no está en el catálogo anunciado, la línea de apoyo se toma de la
semilla de proyectos, del BPIN que lo paga o del contrato mismo (`programa_derivado`).

    python piloto_cali/p11b_alcance.py
"""

from __future__ import annotations

import asyncio
import csv
import re
from collections import Counter, defaultdict

import jev
from comun import RAIZ, conectar, consola_utf8, es_persona_natural

VERSION = "alcance-v2"
UMBRAL = 0.7
CRITERIOS = {
    "apoyo_afectados_sismo": "El contrato entrega, canaliza u opera apoyos directos (dinero, bonos, arriendo, mercados o "
                             "kits, alimentación, capital semilla, insumos para negocios) para personas, hogares o "
                             "negocios afectados por el sismo o la emergencia. Incluye las líneas de crédito en "
                             "condiciones especiales para negocios afectados.",
    "subsidio_otro": "Entrega o transfiere subsidios o apoyos directos a personas, hogares o negocios, pero no por el "
                     "sismo (por ejemplo subsidios de servicios públicos o programas sociales ordinarios).",
    "no_entrega_apoyos": "Compra bienes, obras o servicios para la entidad o para atender la emergencia (demoliciones, "
                         "logística, personal, estudios, maquinaria, comunicaciones) sin entregar apoyos directos a "
                         "personas, hogares o negocios.",
}
PREGUNTA = {"alcance": {"type": "choice", "criteria": CRITERIOS, "instructions":
            "Contrato público firmado después del sismo del 10 de agosto de 2026 en el Valle del Cauca. "
            "Según su objeto (`objeto`), ¿qué hace el contrato frente a apoyos directos a la población?"}}
RX_NO_SUBSIDIO = re.compile(r"gasto de inversi|^servicios?\b", re.I)     # filas de la semilla que no son apoyos
# apoyos o beneficios para funcionarios de las entidades (dotación, colectas por nómina): no son apoyos a afectados
RX_FUNCIONARIOS = re.compile(r"SERVIDORES\s+P\S*BLICOS|FUNCIONARIOS|TRABAJADORES\s+(OFICIALES|DE\s+LA\s+ENTIDAD|DEL\s+|"
                             r"DE\s+LA\s+ALCALD)|EMPLEADOS\s+(DE\s+LA\s+ENTIDAD|DEL\s+)|DOTACI\S*N\s+DE\s+CALZADO|"
                             r"FONDO\s+DE\s+EMPLEADOS|APORTES?\s+(ECON\S*\s+)?VOLUNTARI|DESCUENTO\s+POR\s+N\S*MINA")


def filas_semilla(con) -> tuple[list[dict], dict[int, str]]:
    """Filas de proyectos_subsidios.csv que son apoyos, y a qué programa del catálogo corresponde cada una."""
    filas = list(csv.DictReader((RAIZ / "semillas" / "proyectos_subsidios.csv").open(encoding="utf-8-sig")))
    programa_de_fila = {}
    if con.execute("SELECT 1 FROM sqlite_master WHERE name = 'programa_atributos'").fetchone():
        for r in con.execute("SELECT programa_id, filas_semilla FROM programa_atributos WHERE filas_semilla IS NOT NULL"):
            for i in str(r["filas_semilla"]).split(";"):
                if i.strip().isdigit():
                    programa_de_fila[int(i)] = r["programa_id"]
    return filas, programa_de_fila


def es_de_cali(c: dict) -> int:
    return int("SANTIAGO DE CALI" in (c.get("entidad") or "").upper() or "COMERCIO DE CALI" in (c.get("entidad") or "").upper()
               or (c.get("municipio") or "") == "Cali")


def nombre_por_objeto(objeto) -> str:
    """Nombre corto de una línea de apoyo a partir del objeto del contrato: sin el «aunar esfuerzos…» ni el marco legal."""
    t = " ".join((objeto or "").replace(";", ",").split())
    t = re.sub(r"(?i)^(contrato interadministrativo para|aunar esfuerzos[^,]*(,[^,]*){0,3}? (para|con el fin de)|"
               r"prestar,?( de manera [^,]+,)?( como [^,]+,)?( el)?( los)? servicios?( integral(es)?)? (de|para)?)\s*", "", t)
    t = re.split(r"(?i),? en el marco de|,? de conformidad con|,? según|,? mediante el decreto", t)[0]
    return (t[:1].upper() + t[1:])[:180] or "Línea de apoyo identificada por contrato"


def enlazar(con, contratos: dict, filas: dict) -> tuple[list, dict]:
    """Amarra cada contrato a su programa. Devuelve (enlaces, programas derivados)."""
    semilla, programa_de_fila = filas_semilla(con)
    catalogo = ({r[0] for r in con.execute("SELECT programa_id FROM programa_atributos")}
                if con.execute("SELECT 1 FROM sqlite_master WHERE name = 'programa_atributos'").fetchone() else set())
    enlaces: dict[tuple, tuple] = {}            # (contrato, programa) → (relacion, fuente, evidencia)
    sin_catalogo = defaultdict(list)            # contrato → filas de la semilla que lo nombran y no están en el catálogo

    # 1. la semilla de proyectos (cada fila trae su fuente)
    for i, f in enumerate(semilla):
        if RX_NO_SUBSIDIO.search(f["tipo_apoyo"] or ""):
            continue
        for cid in re.split(r"[;,\s]+", f.get("contratos_relacionados") or ""):
            if cid not in contratos:
                continue
            if i in programa_de_fila:
                enlaces.setdefault((cid, programa_de_fila[i]), (
                    "ejecuta", "semilla_proyectos", f"semilla fila {i + 1}: {f['nombre_proyecto'][:160]}"))
            else:
                sin_catalogo[cid].append((i, f))
    # 2. enlaces explícitos encontrados buscando en SECOP (cada uno con su evidencia)
    ruta = RAIZ / "semillas" / "contratos_programa.csv"
    for f in (csv.DictReader(ruta.open(encoding="utf-8-sig")) if ruta.exists() else []):
        if f["contrato_id"] in contratos and f["programa_id"] in catalogo:
            enlaces[(f["contrato_id"], f["programa_id"])] = (f["relacion"], "semilla_contratos", f["evidencia"])
    ejecuta = {cid for (cid, _), v in enlaces.items()}      # con cualquier relación a un programa del catálogo

    # 3. contratos de apoyos sin programa del catálogo: la línea de apoyo sale de la semilla, del BPIN o del contrato
    bpin_de = defaultdict(set)
    proyecto = {}
    if con.execute("SELECT 1 FROM sqlite_master WHERE name = 'contrato_proyecto'").fetchone():
        for r in con.execute("SELECT contrato_id, bpin FROM contrato_proyecto"):
            bpin_de[r["contrato_id"]] |= {b.strip() for b in r["bpin"].split(";") if b.strip()}
        proyecto = {r["bpin"]: dict(r) for r in con.execute("SELECT * FROM proyectos WHERE bpin IS NOT NULL GROUP BY bpin")}
    # BPIN que ya son de un programa del catálogo: suelen ser proyectos amplios (p. ej. el de Gestión del Riesgo paga
    # transferencias, demoliciones y logística). Otro contrato con ese BPIN no es por eso del mismo programa.
    bpin_catalogo = {}
    for r in con.execute("SELECT programa_id, bpin FROM programa_atributos WHERE bpin IS NOT NULL"):
        for b in r["bpin"].split(";"):
            bpin_catalogo.setdefault(b.strip(), r["programa_id"])
    derivados = {}
    for cid, fila in filas.items():
        if fila[0] != "apoyo_afectados_sismo" or cid in ejecuta:
            continue
        c = contratos[cid]
        if sin_catalogo.get(cid):
            i, f = sin_catalogo[cid][0]
            pid = f"linea_fila{i + 1}"
            derivados.setdefault(pid, {
                "programa_id": pid, "nombre": (f.get("programa") or f["nombre_proyecto"])[:240], "entidad": f.get("entidad"),
                "municipio": f.get("municipio"), "en_cali": es_de_cali(c), "tipo_apoyo": f.get("tipo_apoyo"),
                "monto_anunciado": float(f["monto"]) if (f.get("monto") or "").replace(".", "").isdigit() else None,
                "norma": f.get("norma"), "bpin": f.get("bpin"), "fuente_url": f.get("fuente_url"),
                "origen": "semilla_proyectos", "motivo": f"semilla fila {i + 1}: {f['nombre_proyecto'][:160]}"})
            enlaces[(cid, pid)] = ("ejecuta", "semilla_proyectos", f"semilla fila {i + 1}: {f['nombre_proyecto'][:160]}")
        elif (len(bpin_de.get(cid, ())) == 1 and next(iter(bpin_de[cid])) in proyecto
              and next(iter(bpin_de[cid])) not in bpin_catalogo):
            b = next(iter(bpin_de[cid]))
            pr = proyecto[b]
            pid = f"linea_bpin_{b}"
            derivados.setdefault(pid, {
                "programa_id": pid, "nombre": f"Proyecto de inversión: {pr.get('nombre')}"[:240], "entidad": pr.get("entidad") or c["entidad"],
                "municipio": c.get("municipio"), "en_cali": es_de_cali(c), "tipo_apoyo": None, "monto_anunciado": None,
                "norma": None, "bpin": b, "fuente_url": pr.get("mi_url") or pr.get("fuente_url"), "origen": "bpin",
                "motivo": "No hay programa anunciado: la línea se identifica por el proyecto de inversión (BPIN) que paga el contrato"})
            enlaces[(cid, pid)] = ("ejecuta", "bpin", f"SECOP relaciona el contrato con el BPIN {b}")
        else:
            pid = f"linea_{cid}"
            derivados[pid] = {
                "programa_id": pid, "nombre": nombre_por_objeto(c["objeto"]), "entidad": c["entidad"],
                "municipio": c.get("municipio"), "en_cali": es_de_cali(c), "tipo_apoyo": None, "monto_anunciado": None,
                "norma": None, "bpin": ";".join(sorted(bpin_de.get(cid, ()))) or None, "fuente_url": c.get("url_proceso"),
                "origen": "contrato",
                "motivo": ("No hay programa anunciado. " + (
                    f"El BPIN que lo paga ({next(iter(bpin_de[cid]))}) es un proyecto amplio que también financia "
                    f"{bpin_catalogo[next(iter(bpin_de[cid]))]}: la línea de apoyo se identifica por lo que entrega el contrato"
                    if len(bpin_de.get(cid, ())) == 1 and next(iter(bpin_de[cid])) in bpin_catalogo
                    else "Tampoco un único BPIN: la línea de apoyo se identifica por lo que entrega el contrato"))}
            enlaces[(cid, pid)] = ("ejecuta", "contrato", "el objeto del contrato entrega apoyos a afectados")
    return [(cid, pid, *v) for (cid, pid), v in enlaces.items()], derivados


async def main() -> None:
    consola_utf8()
    con = conectar()
    contratos = [dict(r) for r in con.execute(
        """SELECT c.id_contrato, c.objeto, c.tipo_contrato, c.contratista, c.documento_contratista, c.valor,
                  c.programa_id, c.municipio, c.url_proceso, e.nombre AS entidad
           FROM contratos c LEFT JOIN entidades e ON e.id = c.entidad_id""")]
    cache, sem, stats = jev.abrir_cache(), asyncio.Semaphore(8), Counter()
    filas = {}

    async def uno(cli, c):
        estado = {"objeto": (c["objeto"] or "")[:1500], "tipo_de_contrato": c["tipo_contrato"],
                  "contratista": c["contratista"], "entidad": c["entidad"]}
        try:
            resp, de_cache = await jev.preguntar(cli, sem, cache, estado, PREGUNTA, c["id_contrato"], VERSION)
        except Exception as e:
            stats["error"] += 1
            print(f"  ! {c['id_contrato']}: {str(e)[:150]}", flush=True)
            return
        stats["cache" if de_cache else "llamadas"] += 1
        a = resp["answers"]["alcance"]
        p = a["probabilities"][a["choice"]]
        filas[c["id_contrato"]] = (a["choice"] if p >= UMBRAL else "dudoso", round(p, 3), "jev", c["programa_id"],
                                   None if p >= UMBRAL else f"Jev: {a['choice']} con {p:.2f}")

    pendientes = []
    for c in contratos:
        if (c["tipo_contrato"] or "").startswith("Prestaci") and es_persona_natural(c["documento_contratista"]):
            filas[c["id_contrato"]] = ("no_entrega_apoyos", None, "regla_ps_persona_natural", None,
                                       "prestación de servicios con persona natural")
        elif RX_FUNCIONARIOS.search((c["objeto"] or "").upper()):
            filas[c["id_contrato"]] = ("no_entrega_apoyos", None, "regla_funcionarios", None,
                                       "beneficio para funcionarios de la entidad, no apoyo a afectados")
        else:
            pendientes.append(c)
    if pendientes and not jev.hay_llave():
        raise SystemExit("Falta TYPESAFE_API_KEY")
    async with jev.cliente() as cli:
        await asyncio.gather(*(uno(cli, c) for c in pendientes))
    por_id = {c["id_contrato"]: c for c in contratos}
    # un contrato que la semilla amarra como ejecutor de un programa de apoyo es de apoyos, diga lo que diga el objeto
    enlaces, _ = enlazar(con, por_id, filas)
    for cid, pid, relacion, fuente, evidencia in enlaces:
        if relacion == "ejecuta" and cid in filas and filas[cid][0] != "apoyo_afectados_sismo":
            previo = filas[cid]
            filas[cid] = ("apoyo_afectados_sismo", previo[1], "semilla", None,
                          f"{evidencia} · Jev había dicho {previo[0]} ({previo[1]})")
    enlaces, derivados = enlazar(con, por_id, filas)
    primero = {}
    for cid, pid, relacion, *_ in sorted(enlaces, key=lambda x: (x[2] != "ejecuta", x[1].startswith("linea_"))):
        primero.setdefault(cid, pid)
    filas = {cid: (f[0], f[1], f[2], primero.get(cid), f[4]) for cid, f in filas.items()}

    con.execute("DELETE FROM contrato_programa")
    con.executemany("INSERT INTO contrato_programa VALUES (?,?,?,?,?)", enlaces)
    con.execute("DELETE FROM programa_derivado")
    for d in derivados.values():
        con.execute(f"INSERT INTO programa_derivado ({', '.join(d)}) VALUES ({', '.join('?' * len(d))})", list(d.values()))
    con.execute("DELETE FROM contrato_alcance")
    con.executemany("INSERT INTO contrato_alcance VALUES (?,?,?,?,?,?)", [(k, *v) for k, v in filas.items()])
    con.commit()
    print(f"Contratos: {len(contratos)} · por Jev: {len(pendientes)} ({dict(stats)})")
    for r in con.execute("""SELECT a.alcance, a.metodo, count(*) n, sum(c.valor) v FROM contrato_alcance a
                            JOIN contratos c ON c.id_contrato = a.contrato_id GROUP BY 1, 2 ORDER BY 1, 2"""):
        print(f"  {r['alcance']:24s} {r['metodo']:26s} {r['n']:4d}  ${(r['v'] or 0) / 1e6:>10,.0f} M")
    print(f"Enlaces contrato–programa: {len(enlaces)} · líneas de apoyo derivadas: {len(derivados)}")
    for r in con.execute("""SELECT cp.programa_id, cp.relacion, cp.fuente, cp.contrato_id, c.contratista, c.valor, a.alcance, a.probabilidad
                            FROM contrato_programa cp JOIN contratos c ON c.id_contrato = cp.contrato_id
                            JOIN contrato_alcance a ON a.contrato_id = cp.contrato_id ORDER BY 1, c.valor DESC"""):
        print(f"  {r['programa_id'][:34]:34s} {r['relacion']:15s} {r['fuente']:18s} {r['contrato_id']:26s} "
              f"${(r['valor'] or 0) / 1e6:>8,.0f} M  {r['alcance'][:6]} p={r['probabilidad']}  {(r['contratista'] or '')[:30]}")
    print("Dudosos (los revisa una persona):")
    for r in con.execute("""SELECT a.*, c.contratista, c.valor, c.objeto FROM contrato_alcance a
                            JOIN contratos c ON c.id_contrato = a.contrato_id WHERE a.alcance = 'dudoso' ORDER BY c.valor DESC"""):
        print(f"  {r['contrato_id']:26s} ${(r['valor'] or 0) / 1e6:>8,.0f} M  p={r['probabilidad']}  "
              f"{(r['contratista'] or '')[:28]:28s} {(r['objeto'] or '')[:80]!r}")


if __name__ == "__main__":
    asyncio.run(main())
