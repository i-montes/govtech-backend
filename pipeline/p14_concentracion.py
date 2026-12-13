"""
Paso 14. Concentración y combinación de ayudas (sobre las ayudas individuales, hoy sintéticas).

No decide si dos programas son compatibles. Mide:
  - concentración de la plata entre beneficiarios, entre comunas y entre programas:
    Gini, parte que se lleva el 1 %, 5 % y 10 % que más recibe, y HHI;
  - por cada par de programas: cuántos beneficiarios reciben los dos, cuántos se esperarían si recibir uno no
    tuviera que ver con recibir el otro, el cociente (lift), qué tan rara es esa diferencia y qué parte de la
    plata concentran esos beneficiarios;
  - lo mismo para tríos y para el conjunto exacto de programas de cada beneficiario (combinaciones de 3 o más).

«Esperado» usa como universo a todas las personas registradas (jefes de hogar del RUD y propietarios del censo
de afectación): n_a x n_b / N. La rareza es -log10 de la probabilidad de ver una cifra tan alejada de la esperada
(hipergeométrica para pares, binomial para tríos y conjuntos). Lift > 1: ocurre más de lo esperado; < 1: menos.

Privacidad: todo sale agregado con k >= 5. Una celda con menos de 5 beneficiarios se suprime (n, lift y montos
vacíos, suprimido = 1) o se agrupa en «otras». Al final se revisan todos los datos/salidas/benef_*.csv.

Tablas: concentracion, concentracion_detalle, combinaciones.
Salidas: benef_concentracion.csv, benef_por_comuna.csv, benef_por_programa.csv, benef_n_programas.csv,
         benef_pares.csv, benef_combinaciones.csv

    python piloto_cali/p14_concentracion.py
"""

from __future__ import annotations

import math
import sys
from itertools import combinations

import numpy as np
import pandas as pd
from scipy import stats

from comun import SALIDAS, conectar, consola_utf8

K_MIN = 5
FUENTE_ID = "sintetico_p12"
TOPES = (0.01, 0.05, 0.10)
RAREZA_MAX = 999.0
LN10 = math.log(10)


def gini(x: np.ndarray) -> float | None:
    x = np.sort(np.asarray(x, dtype=float))
    n, s = len(x), x.sum()
    if n == 0 or s == 0:
        return None
    return float(2 * (np.arange(1, n + 1) * x).sum() / (n * s) - (n + 1) / n)


def medidas(valores, n_beneficiarios: int, unidad: str) -> dict:
    """Gini, participación del top 1/5/10 % y HHI de un reparto. `valores`: plata por unidad."""
    x = np.sort(np.asarray(valores, dtype=float))[::-1]
    total = x.sum()
    fila = {"n": int(n_beneficiarios), "unidades": len(x), "monto_total": float(total), "gini": gini(x),
            "hhi": float(((x / total) ** 2).sum()) if total else None}
    for p in TOPES:
        k = max(1, math.ceil(p * len(x)))
        etiqueta = f"top{int(p * 100)}"
        oculto = unidad == "beneficiario" and k < K_MIN            # el grupo de arriba no puede tener menos de 5 personas
        fila[f"{etiqueta}_pct"] = None if oculto or not total else float(x[:k].sum() / total)
        fila[f"n_{etiqueta}"] = None if oculto else k
    return fila


def rareza_cola(logp_mas: float, logp_menos: float, mas: bool) -> float:
    lp = logp_mas if mas else logp_menos
    return float(min(RAREZA_MAX, -lp / LN10)) if np.isfinite(lp) else RAREZA_MAX


def main() -> None:
    consola_utf8()
    con = conectar()
    ay = pd.read_sql("SELECT id, id_protegido, programa_id, monto, comuna FROM ayudas "
                     "WHERE fuente_id = ? AND es_agregada = 0 AND id_protegido IS NOT NULL", con, params=(FUENTE_ID,))
    N = con.execute("SELECT count(*) FROM sint_beneficiarios").fetchone()[0]
    unidad_prog = dict(con.execute("SELECT programa_id, unidad_beneficiaria FROM programa_atributos").fetchall())
    comparten = {(r["programa_a"], r["programa_b"]): dict(r) for r in con.execute("SELECT * FROM programa_pares")}
    con.commit()
    if ay.empty:
        sys.exit("No hay ayudas individuales: corre antes p12_sinteticos.py")
    total = ay["monto"].sum()
    por_benef = ay.groupby("id_protegido")["monto"].sum()
    n_recep = len(por_benef)
    progs = sorted(ay["programa_id"].unique())
    de_prog = {p: set(g) for p, g in ay.groupby("programa_id")["id_protegido"]}
    print(f"Ayudas individuales: {len(ay):,} | beneficiarios con alguna ayuda: {n_recep:,} de {N:,} registrados | "
          f"plata: ${total:,.0f} | programas: {len(progs)}")

    # ------------------------------------------------------------ concentración
    conc = []

    def agrega(corte, unidad, valores, n, nota=None):
        if n >= K_MIN:
            conc.append({"corte": corte, "unidad": unidad, **medidas(valores, n, unidad), "nota": nota})

    agrega("todas", "beneficiario", por_benef.to_numpy(), n_recep, "entre quienes recibieron al menos una ayuda")
    agrega("todas_con_registrados_sin_ayuda", "beneficiario",
           np.concatenate([por_benef.to_numpy(), np.zeros(N - n_recep)]), N,
           "incluye con $0 a las personas registradas que no recibieron nada")
    unidades = ay["programa_id"].map(unidad_prog).fillna("sin_catalogo")
    for u in sorted(unidades.unique()):
        sub = ay[unidades == u]
        g = sub.groupby("id_protegido")["monto"].sum()
        agrega(f"unidad:{u}", "beneficiario", g.to_numpy(), len(g),
               f"sólo programas cuya unidad beneficiaria en el catálogo (p11) es {u}: " + ", ".join(sorted(sub["programa_id"].unique())))
    for p in progs:
        g = ay[ay["programa_id"] == p].groupby("id_protegido")["monto"].sum()
        agrega(f"programa:{p}", "beneficiario", g.to_numpy(), len(g))
    por_comuna = ay.groupby("comuna").agg(monto=("monto", "sum"), n=("id_protegido", "nunique"), ayudas=("id", "count"))
    por_prog = ay.groupby("programa_id").agg(monto=("monto", "sum"), n=("id_protegido", "nunique"), ayudas=("id", "count"))
    agrega("todas", "comuna", por_comuna["monto"].to_numpy(), n_recep,
           "reparto entre comunas; top N % = las comunas que más reciben (mínimo una)")
    agrega("todas", "programa", por_prog["monto"].to_numpy(), n_recep,
           "reparto entre programas; top N % = el programa más grande")
    for c in por_comuna.index:
        g = ay[ay["comuna"] == c].groupby("id_protegido")["monto"].sum()
        agrega(f"comuna:{c}", "beneficiario", g.to_numpy(), len(g))
    conc = pd.DataFrame(conc)

    # ------------------------------------------------------------ detalle por comuna, programa y número de programas
    det = []

    def celda(dimension, clave, sub):
        g = sub.groupby("id_protegido")["monto"].sum()
        det.append({"dimension": dimension, "clave": str(clave), "n": len(g), "ayudas": len(sub),
                    "monto": float(sub["monto"].sum()), "participacion": float(sub["monto"].sum() / total),
                    "monto_medio": float(g.mean()), "gini_interno": gini(g.to_numpy())})

    chicas = [c for c in por_comuna.index if por_comuna.loc[c, "n"] < K_MIN]
    for c in por_comuna.index:
        if c not in chicas:
            celda("comuna", c, ay[ay["comuna"] == c])
    if chicas:
        resto = ay[ay["comuna"].isin(chicas)]
        if resto["id_protegido"].nunique() >= K_MIN:
            celda("comuna", "otras (comunas con n<5)", resto)
        else:
            print(f"  comunas suprimidas por k<{K_MIN}: {len(chicas)} (ni agrupadas llegan a {K_MIN})")
    for p in progs:
        celda("programa", p, ay[ay["programa_id"] == p])
    n_progs = ay.groupby("id_protegido")["programa_id"].nunique()
    for k in sorted(n_progs.unique()):
        ids = n_progs.index[n_progs == k]
        if len(ids) >= K_MIN:
            celda("n_programas", k, ay[ay["id_protegido"].isin(ids)])
    det = pd.DataFrame(det)

    # ------------------------------------------------------------ pares, tríos y conjuntos exactos
    comb = []

    def fila_comb(tipo, miembros, ids, esperado, logp_mas, logp_menos, extra=None):
        n = len(ids)
        visible = n >= K_MIN
        mas = n > esperado
        plata = float(por_benef.loc[list(ids)].sum()) if n else 0.0
        comb.append({
            "tipo": tipo, "clave": "|".join(miembros), "programa_a": miembros[0] if tipo == "par" else None,
            "programa_b": miembros[1] if tipo == "par" else None, "k": len(miembros),
            "n_a": len(de_prog[miembros[0]]) if tipo == "par" else None,
            "n_b": len(de_prog[miembros[1]]) if tipo == "par" else None, "universo": N,
            "n": n if visible else None, "esperado": float(esperado),
            "lift": float(n / esperado) if visible and esperado else None,
            "rareza": rareza_cola(logp_mas, logp_menos, mas) if visible else None,
            "sentido": ("mas_de_lo_esperado" if mas else "menos_de_lo_esperado") if visible else None,
            "monto": plata if visible else None, "pct_monto": plata / total if visible else None,
            "pct_beneficiarios": n / n_recep if visible else None, "suprimido": int(not visible), **(extra or {})})

    for a, b in combinations(progs, 2):
        ids = de_prog[a] & de_prog[b]
        na, nb = len(de_prog[a]), len(de_prog[b])
        fila_comb("par", (a, b), ids, na * nb / N,
                  stats.hypergeom.logsf(len(ids) - 1, N, na, nb), stats.hypergeom.logcdf(len(ids), N, na, nb))
    prob = {p: len(de_prog[p]) / N for p in progs}
    for trio in combinations(progs, 3):
        ids = set.intersection(*(de_prog[p] for p in trio))
        pe = math.prod(prob[p] for p in trio)
        fila_comb("trio", trio, ids, N * pe, stats.binom.logsf(len(ids) - 1, N, pe), stats.binom.logcdf(len(ids), N, pe))
    conjuntos = ay.groupby("id_protegido")["programa_id"].agg(lambda s: tuple(sorted(set(s))))
    otras = {}
    for miembros, ids in conjuntos.groupby(conjuntos).groups.items():
        pe = math.prod(prob[p] if p in miembros else 1 - prob[p] for p in progs)
        if len(ids) >= K_MIN:
            fila_comb("conjunto", miembros, set(ids), N * pe,
                      stats.binom.logsf(len(ids) - 1, N, pe), stats.binom.logcdf(len(ids), N, pe))
        else:                                                    # conjuntos con menos de 5: se agrupan por tamaño
            k = "3+" if len(miembros) >= 3 else str(len(miembros))
            otras.setdefault(k, [set(), 0.0])
            otras[k][0] |= set(ids)
            otras[k][1] += N * pe
    for k, (ids, esp) in sorted(otras.items()):
        if len(ids) >= K_MIN:
            comb.append({"tipo": "conjunto", "clave": f"otras combinaciones de {k} programas (cada una con n<5)",
                         "programa_a": None, "programa_b": None, "k": int(k[0]), "n_a": None, "n_b": None, "universo": N,
                         "n": len(ids), "esperado": esp, "lift": len(ids) / esp if esp else None, "rareza": None,
                         "sentido": None, "monto": float(por_benef.loc[list(ids)].sum()),
                         "pct_monto": float(por_benef.loc[list(ids)].sum() / total),
                         "pct_beneficiarios": len(ids) / n_recep, "suprimido": 0})
    comb = pd.DataFrame(comb)

    # ------------------------------------------------------------ tablas
    for tabla, df in (("concentracion", conc), ("concentracion_detalle", det), ("combinaciones", comb)):
        cols = [r[1] for r in con.execute(f"PRAGMA table_info({tabla})")]
        con.execute(f"DELETE FROM {tabla}")
        con.executemany(f"INSERT INTO {tabla} ({', '.join(cols)}) VALUES ({', '.join('?' * len(cols))})",
                        df[cols].astype(object).where(df[cols].notna(), None).values.tolist())
        con.commit()

    # ------------------------------------------------------------ salidas (agregadas, k >= 5)
    def guardar(nombre: str, df: pd.DataFrame) -> None:
        df.to_csv(SALIDAS / nombre, index=False, encoding="utf-8-sig")

    guardar("benef_concentracion.csv", conc)
    guardar("benef_por_comuna.csv", det[det["dimension"] == "comuna"].drop(columns="dimension").rename(columns={"clave": "comuna"}))
    guardar("benef_por_programa.csv", det[det["dimension"] == "programa"].drop(columns="dimension").rename(columns={"clave": "programa"}))
    guardar("benef_n_programas.csv", det[det["dimension"] == "n_programas"].drop(columns="dimension").rename(columns={"clave": "n_programas"}))
    pares = comb[comb["tipo"] == "par"].drop(columns=["tipo", "clave", "k"]).copy()
    for col in ("n_coincidencias", "misma_unidad", "mismo_municipio", "mismo_tipo_apoyo", "misma_poblacion",
                "misma_entidad", "mismo_operador", "alguno_menciona_condicion"):
        pares[col] = [comparten.get((a, b), {}).get(col) for a, b in zip(pares["programa_a"], pares["programa_b"])]
    guardar("benef_pares.csv", pares.sort_values("rareza", ascending=False))
    guardar("benef_combinaciones.csv", comb[comb["tipo"] != "par"].drop(columns=["programa_a", "programa_b", "n_a", "n_b"])
            .sort_values(["tipo", "k", "rareza"], ascending=[True, False, False]))

    # ------------------------------------------------------------ reporte
    def pct(v):
        return "—" if v is None or pd.isna(v) else f"{100 * v:.1f}%"

    print("\nConcentración (beneficiario = entre personas; comuna / programa = entre esas unidades):")
    print(f"  {'corte':34s} {'unidad':12s} {'n':>7s} {'gini':>6s} {'top1':>7s} {'top5':>7s} {'top10':>7s} {'hhi':>7s}")
    for r in conc[~conc["corte"].str.startswith("comuna:")].itertuples():
        print(f"  {r.corte:34s} {r.unidad:12s} {r.n:7,d} {r.gini:6.3f} {pct(r.top1_pct):>7s} {pct(r.top5_pct):>7s} "
              f"{pct(r.top10_pct):>7s} {r.hhi:7.4f}")
    print("\nNúmero de programas por beneficiario:")
    for r in det[det["dimension"] == "n_programas"].itertuples():
        print(f"  {r.clave} programa(s): {r.n:7,d} beneficiarios, {pct(r.participacion)} de la plata, media ${r.monto_medio:,.0f}")
    print("\nPares de programas (ordenados por rareza):")
    for r in pares.sort_values("rareza", ascending=False).itertuples():
        if r.suprimido:
            print(f"  {r.programa_a} + {r.programa_b}: n<5 (suprimido); esperado {r.esperado:,.1f}")
        else:
            print(f"  {r.programa_a} + {r.programa_b}: n={int(r.n):,} esperado={r.esperado:,.1f} lift={r.lift:.2f} "
                  f"rareza={r.rareza:.0f} ({r.sentido}) plata={pct(r.pct_monto)} comparten {r.n_coincidencias} de 6")
    print("\nCombinaciones de 3 o más programas (conjunto exacto):")
    for r in comb[(comb["tipo"] == "conjunto") & (comb["k"] >= 3)].sort_values("n", ascending=False).itertuples():
        print(f"  {r.clave}: n={int(r.n):,} esperado={r.esperado:,.2f} lift={r.lift:.1f} plata={pct(r.pct_monto)}")

    # ------------------------------------------------------------ control de k en todas las salidas benef_*.csv
    malas = []
    for ruta in sorted(SALIDAS.glob("benef_*.csv")):
        df = pd.read_csv(ruta)
        if "n" in df.columns and (pd.to_numeric(df["n"], errors="coerce") < K_MIN).any():
            malas.append(ruta.name)
        print(f"  {ruta.name}: {len(df)} filas" + ("" if "n" in df.columns else " (sin conteos de personas)"))
    en_tablas = sum(con.execute(f"SELECT count(*) FROM {t} WHERE n < ?", (K_MIN,)).fetchone()[0]
                    for t in ("concentracion", "concentracion_detalle", "combinaciones"))
    if malas or en_tablas:
        sys.exit(f"HAY CELDAS CON n<{K_MIN}: {malas} / filas en tablas: {en_tablas}")
    print(f"Control k>={K_MIN}: ninguna salida benef_*.csv ni tabla agregada trae n<{K_MIN} "
          f"({int(comb['suprimido'].sum())} combinaciones suprimidas)")


if __name__ == "__main__":
    main()
