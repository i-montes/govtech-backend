"""
Paso 10. Proyectos de inversión y programas de subsidio, con su BPIN y lo que reporta MapaInversiones (DNP).

  1. semillas/proyectos_subsidios.csv  → tabla `proyectos` (programas y proyectos hallados en contratos, prensa y normas).
  2. SECOP II "BPIN por proceso" (datos.gov.co d9na-abhe) para nuestros contratos → tabla `contrato_proyecto`.
  3. Cada BPIN que aparece en contratos y no está en la semilla se consulta en MapaInversiones
     (https://mapainversiones.dnp.gov.co/ApiProxy/Get?FichasProyectosDG?bpin=...) y se agrega a `proyectos`.

Lo crudo queda en datos/crudos/proyectos/. Con --sin-red se reutiliza lo ya bajado.

    python piloto_cali/p10_proyectos.py [--sin-red]
"""

from __future__ import annotations

import argparse
import asyncio
import csv
import json
import re

import httpx

from comun import CRUDOS, RAIZ, ahora, conectar, consola_utf8, upsert
from descargar_contratos import buscar_por_ids

DIR = CRUDOS / "proyectos"
MI_API = "https://mapainversiones.dnp.gov.co/ApiProxy/Get?FichasProyectosDG?bpin={}"
MI_URL = "https://mapainversiones.dnp.gov.co/Home/FichaProyectosMenu?Id={}"
UA = {"User-Agent": "Mozilla/5.0 (piloto-datos-abiertos)"}


def cargar_hacienda(con) -> None:
    """Ejecución de las rentas reorientadas por proyecto (tablero de Cali, recurso `rentas-reorientadas`, lo bajó p01).

    Cada fila: proyecto BP del banco de Cali, concepto, actividad del PAE, asignado, comprometido (RP) y pagado. El BP se
    traduce a BPIN con las equivalencias que ya trae `proyectos` (ficha EBI, documentos de los contratos). Las filas
    «agrupadas» traen RP y pagos de varias actividades juntos: no se prorratean."""
    ruta = CRUDOS / "cali" / "rentas-reorientadas.json"
    con.execute("DELETE FROM presupuesto_hacienda")
    if not ruta.exists():
        print("  (sin rentas-reorientadas.json: corre p01)")
        return
    j = json.loads(ruta.read_text(encoding="utf-8"))
    d = j.get("data", j)
    corte = "Hacienda 30/11/2026"
    for n in (t for t in d["tablas"] if t["nombre"] == "Notas"):
        corte = next((f["c2"] for f in n["filas"] if f.get("c1") == "Corte"), corte)
    bp_a_bpin = {}
    for r in con.execute("SELECT bpin, bpin_fuente, notas FROM proyectos WHERE bpin NOT LIKE '%;%'"):
        for bp in set(re.findall(r"BP-?\s?(\d{8})", f"{r['bpin_fuente'] or ''} {r['notas'] or ''}")):
            bp_a_bpin.setdefault(bp, r["bpin"])
    upsert(con, "fuentes", {"id": "cali_api_rentas", "nombre": (j.get("meta") or {}).get("fuente") or "rentas reorientadas",
                            "tipo": "api", "url": "https://transparenciaenlaemergencia.ia.cali.gov.co/",
                            "fecha_corte": corte, "descargada_en": ahora(), "sha256": None})
    n = 0
    for t in d["tablas"]:
        if t["nombre"] not in ("Detalle vinculado", "Pendientes"):
            continue
        col = {c["label"]: c["key"] for c in t["columnas"]}
        for f in t["filas"]:
            g = lambda *etqs: next((f.get(col[e]) for e in etqs if e in col), None)
            bp = re.sub(r"\D", "", str(g("BP") or ""))[-8:] or None
            criterio = g("Criterio") or ("pendiente de validar" if t["nombre"] == "Pendientes" else None)
            con.execute("INSERT INTO presupuesto_hacienda VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)", (
                g("Fila Hacienda"), g("ID PAE", "ID candidato (no confirmado)"), f"BP-{bp}" if bp else None,
                bp_a_bpin.get(bp), g("Organismo"), g("Concepto Hacienda", "Concepto", "Proyecto"), criterio,
                num(g("Asignado COP")), num(g("RP individual", "RP")), num(g("Pago individual", "Pagos")),
                1 if "agrupad" in (criterio or "").lower() else 0, t["nombre"], corte, "cali_api_rentas"))
            n += 1
    con.commit()
    con_bpin = con.execute("SELECT count(*), count(bpin) FROM presupuesto_hacienda").fetchone()
    print(f"Ejecución de Hacienda (rentas reorientadas): {n} filas, {con_bpin[1]} con BPIN conocido")


def num(v):
    try:
        return float(str(v).replace(",", "").strip()) if v not in (None, "") else None
    except ValueError:
        return None


async def bajar(ids: list[str], bpins_semilla: set[str]) -> tuple[list[dict], dict[str, dict]]:
    sem = asyncio.Semaphore(6)
    async with httpx.AsyncClient(headers=UA, timeout=60, follow_redirects=True) as cli:
        filas = await buscar_por_ids(cli, sem, "d9na-abhe", "id_contracto", ids)
        nuevos = sorted({b for f in filas for b in re.split(r"[;,\s]+", f.get("codigo_bpin") or "") if b} - bpins_semilla)

        async def ficha(b):
            async with sem:
                for _ in range(3):
                    try:
                        r = await cli.get(MI_API.format(b))
                        if r.status_code == 200 and r.text.strip().startswith("{"):
                            return b, r.json()
                    except httpx.HTTPError:
                        pass
                    await asyncio.sleep(2)
            return b, None
        fichas = dict(await asyncio.gather(*(ficha(b) for b in nuevos)))
    return filas, fichas


def main() -> None:
    consola_utf8()
    ap = argparse.ArgumentParser()
    ap.add_argument("--sin-red", action="store_true")
    args = ap.parse_args()
    con = conectar()
    DIR.mkdir(parents=True, exist_ok=True)

    # 1. semilla
    con.execute("DELETE FROM proyectos")
    con.execute("DELETE FROM contrato_proyecto")
    semilla = list(csv.DictReader((RAIZ / "semillas" / "proyectos_subsidios.csv").open(encoding="utf-8-sig")))
    bpins_semilla = set()
    validos = {r[0] for r in con.execute("SELECT id_contrato FROM contratos")}
    for i, r in enumerate(semilla, 1):
        bpin = (r.get("bpin") or "").strip() or None
        if bpin:
            bpins_semilla.add(bpin)
        upsert(con, "proyectos", {
            "id": f"p{i:03d}", "bpin": bpin, "nombre": r["nombre_proyecto"], "programa": r["programa"],
            "entidad": r["entidad"], "municipio": r["municipio"], "tipo_apoyo": r["tipo_apoyo"],
            "poblacion": r["poblacion"], "monto_anunciado": num(r["monto"]), "operador": r["operador"],
            "norma": r["norma"], "bpin_fuente": r["bpin_fuente"], "mi_valor_total": num(r["mi_valor_total"]),
            "mi_valor_ejecutado": num(r["mi_valor_ejecutado"]), "mi_fuente_recursos": r["mi_fuente_recursos"],
            "mi_estado": r["mi_estado"], "mi_url": r["mapainversiones_url"], "fuente_url": r["fuente_url"],
            "notas": r["notas"]})
        if bpin:
            for cid in (r.get("contratos_relacionados") or "").replace(";", ",").split(","):
                cid = cid.strip()
                if cid in validos:
                    upsert(con, "contrato_proyecto", {"contrato_id": cid, "bpin": bpin, "fuente": "semilla"})

    # 2 y 3. SECOP BPIN por proceso + fichas de MapaInversiones
    f_bpin, f_fichas = DIR / "secop_bpin.json", DIR / "mapainversiones_fichas.json"
    if args.sin_red and f_bpin.exists():
        filas = json.loads(f_bpin.read_text(encoding="utf-8"))
        fichas = json.loads(f_fichas.read_text(encoding="utf-8")) if f_fichas.exists() else {}
    else:
        filas, fichas = asyncio.run(bajar(sorted(validos), bpins_semilla))
        f_bpin.write_text(json.dumps(filas, ensure_ascii=False), encoding="utf-8")
        previas = json.loads(f_fichas.read_text(encoding="utf-8")) if f_fichas.exists() else {}
        fichas = {**previas, **{b: f for b, f in fichas.items() if f}}
        f_fichas.write_text(json.dumps(fichas, ensure_ascii=False), encoding="utf-8")

    for f in filas:
        if f.get("id_contracto") in validos:
            for b in re.split(r"[;,\s]+", f.get("codigo_bpin") or ""):     # a veces vienen varios en una celda
                if b:
                    upsert(con, "contrato_proyecto", {"contrato_id": f["id_contracto"], "bpin": b, "fuente": "secop_bpin"})
    en_contratos = {r[0] for r in con.execute("SELECT DISTINCT bpin FROM contrato_proyecto")}
    sin_ficha = 0
    for b in sorted(en_contratos - bpins_semilla):
        fi = fichas.get(b)
        if not fi:
            sin_ficha += 1
        upsert(con, "proyectos", {
            "id": f"bpin:{b}", "bpin": b, "nombre": (fi or {}).get("NombreProyecto"),
            "programa": (fi or {}).get("ProgramaPresupuestal"), "entidad": (fi or {}).get("EntidadEjecutora"),
            "bpin_fuente": "SECOP II BPIN por proceso (d9na-abhe)",
            "mi_valor_total": (fi or {}).get("ValorTotalProyecto"), "mi_valor_ejecutado": (fi or {}).get("ValorPagoProyecto"),
            "mi_estado": " / ".join(filter(None, [(fi or {}).get("EstadoProyecto"), (fi or {}).get("SubEstadoProyecto")])) or None,
            "mi_url": MI_URL.format(b),
            "notas": None if fi else "BPIN de SECOP sin ficha en MapaInversiones"})
    con.commit()

    cargar_hacienda(con)

    n_p, n_b = con.execute("SELECT count(*), count(DISTINCT bpin) FROM proyectos").fetchone()
    n_c, v_c = con.execute("""SELECT count(DISTINCT cp.contrato_id), sum(c.valor) FROM
                              (SELECT DISTINCT contrato_id FROM contrato_proyecto) cp
                              JOIN contratos c ON c.id_contrato = cp.contrato_id""").fetchone()
    total = con.execute("SELECT count(*), sum(valor) FROM contratos").fetchone()
    print(f"Proyectos: {n_p} ({n_b} BPIN distintos; {sin_ficha} BPIN de SECOP sin ficha en MapaInversiones)")
    print(f"Contratos con BPIN: {n_c} de {total[0]} (${(v_c or 0) / 1e6:,.0f} M de ${total[1] / 1e6:,.0f} M)")
    print("BPIN con más plata contratada:")
    for r in con.execute("""SELECT cp.bpin, count(*) n, sum(c.valor) v, max(p.nombre) nombre, max(p.mi_valor_ejecutado) pag
                            FROM contrato_proyecto cp JOIN contratos c ON c.id_contrato = cp.contrato_id
                            LEFT JOIN proyectos p ON p.bpin = cp.bpin GROUP BY 1 ORDER BY v DESC LIMIT 8"""):
        print(f"  {r['bpin']}  {r['n']:4d} contratos  ${r['v'] / 1e6:>10,.0f} M   {(r['nombre'] or '')[:70]}")


if __name__ == "__main__":
    main()
