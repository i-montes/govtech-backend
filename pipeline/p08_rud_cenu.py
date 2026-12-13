"""
Paso 8. Carga el RUD oficial (UNGRD) y el CENU (DANE) agregados por municipio y los cruza.

  RUD oficial: https://rud.gestiondelriesgo.gov.co/home/json.php?temp=2026T  (sismo del 10-ago-2026)
     - foto del día: se consulta en cada corrida y se guarda con la fecha de hoy (la serie crece sola)
     - fotos históricas: copias crudas de ese mismo endpoint que el monitor guardó día a día en
       github.com/18orkidea/monitor-terremoto-colombia (data/snapshots/<fecha>/rud_2026T.json)
     El endpoint sólo publica municipio: no acepta filtros ni trae comuna o barrio.
  DIVIPOLA: datos.gov.co gdxc-w37w (DANE)
  CENU: base anonimizada del DANE (BDATOS-CENU-2024.zip), códigos según el diccionario oficial (catálogo 917)

Salidas: tablas rud_municipio (una fila por municipio y fecha de corte) y cenu_municipio,
y datos/salidas/rud_cenu_municipios.csv con el último corte.

    python piloto_cali/p08_rud_cenu.py [--cenu RUTA_ZIP_O_CSV] [--sin-historico]
"""

from __future__ import annotations

import argparse
import json
import zipfile
from datetime import date
from pathlib import Path

import httpx
import pandas as pd

from comun import CRUDOS, SALIDAS, conectar, consola_utf8, norm

RUD_OFICIAL = "https://rud.gestiondelriesgo.gov.co/home/json.php?temp=2026T"
REPO = "18orkidea/monitor-terremoto-colombia"
DIVIPOLA = "https://www.datos.gov.co/resource/gdxc-w37w.json?$limit=5000"
CENU_ZIP = Path.home() / "Downloads" / "BDATOS-CENU-2024.zip"
CENU_CSV = "base_anonimizada_categoricas.csv"
COLS = ["municipality_code", "unit_type", "single_tax_registry_flag", "economic_unit_record_in_chamber_of_commerce",
        "gender", "ethnic_group_flag", "economic_unit_owner_age_range", "ciiu_economic_sector"]
UA = {"User-Agent": "Mozilla/5.0"}


def clave(mun: str, dep: str) -> str:
    m = norm(mun).replace("SANTIAGO DE ", "").replace(", D.C.", "").replace(" D.C.", "")
    return f"{m}|{norm(dep)}"


def gini(x) -> float:
    x = sorted(v for v in x if v is not None and v >= 0)
    n, s = len(x), sum(x)
    if n == 0 or s == 0:
        return 0.0
    return sum((2 * (i + 1) - n - 1) * v for i, v in enumerate(x)) / (n * s)


def json_oficial(contenido: bytes) -> list[dict]:
    return json.loads(contenido.decode("utf-8-sig"))


def bajar_rud(carpeta: Path, historico: bool) -> dict[str, list[dict]]:
    """{fecha_corte: filas crudas del endpoint oficial}. Guarda cada foto en datos/crudos/rud/oficial/."""
    destino = carpeta / "oficial"
    destino.mkdir(parents=True, exist_ok=True)
    with httpx.Client(headers=UA, timeout=120, follow_redirects=True) as cli:
        hoy = date.today().isoformat()
        r = cli.get(RUD_OFICIAL)
        r.raise_for_status()
        (destino / f"rud_2026T_{hoy}.json").write_bytes(r.content)
        if historico:
            arbol = cli.get(f"https://api.github.com/repos/{REPO}/git/trees/HEAD?recursive=1").json()["tree"]
            for x in arbol:
                p = x["path"]
                if p.startswith("data/snapshots/") and p.endswith("/rud_2026T.json"):
                    f = p.split("/")[2]
                    local = destino / f"rud_2026T_{f}.json"
                    if not local.exists():
                        c = cli.get(f"https://raw.githubusercontent.com/{REPO}/HEAD/{p}")
                        if c.status_code == 200:
                            local.write_bytes(c.content)
    return {f.stem.rsplit("_", 1)[1]: json_oficial(f.read_bytes()) for f in sorted(destino.glob("rud_2026T_*.json"))}


def cargar_rud(con, carpeta: Path, historico: bool) -> pd.DataFrame:
    fotos = bajar_rud(carpeta, historico)
    div = httpx.get(DIVIPOLA, headers=UA, timeout=120).json()
    idx = {clave(d["nom_mpio"], d["dpto"]): d["cod_mpio"].zfill(5) for d in div}
    entero = lambda v: int(float(v or 0))
    filas = []
    for fecha, lista in fotos.items():
        for m in lista:
            if norm(m.get("evento")) != "SISMO":
                continue
            filas.append((idx.get(clave(m["municipio"], m["departamento"])), m["departamento"], m["municipio"], fecha,
                          entero(m["familias"]), entero(m["personas"]), entero(m["destruidas"]),
                          entero(m["averiadas"]), entero(m["habitables"]), entero(m["nohabitables"]), None, None))
    con.execute("DELETE FROM rud_municipio")
    con.executemany(f"INSERT OR REPLACE INTO rud_municipio VALUES ({','.join('?' * 12)})", filas)
    con.commit()
    corte = max(fotos)
    final = pd.read_sql("SELECT * FROM rud_municipio WHERE fecha_corte = ?", con, params=(corte,))
    sin = final[final.divipola.isna()]
    print(f"RUD oficial: {len(fotos)} fotos ({min(fotos)} a {corte}); último corte {len(final)} municipios, "
          f"{int(final.familias.sum()):,} familias; sin DIVIPOLA: {', '.join(sin.municipio) or 'ninguno'}")
    return final


def cargar_cenu(con, ruta: Path) -> pd.DataFrame:
    if ruta.suffix == ".zip":
        with zipfile.ZipFile(ruta) as z, z.open(CENU_CSV) as f:
            df = pd.read_csv(f, usecols=COLS, dtype=str, low_memory=False)
    else:
        df = pd.read_csv(ruta, usecols=COLS, dtype=str, low_memory=False)
    df["divipola"] = df.municipality_code.str.zfill(5)
    ut = df.unit_type.fillna("1")
    edad_ini = pd.to_numeric(df.economic_unit_owner_age_range.str.extract(r"^(\d+)")[0], errors="coerce")
    d = pd.DataFrame({
        "divipola": df.divipola,
        "unidades": 1,
        "fijo": ut.isin(["1", "5", "8"]), "semifijo": ut == "2", "vivienda": ut == "3", "movil": ut == "6",
        "con_dato_rut": df.single_tax_registry_flag.isin(["1", "2"]), "sin_rut": df.single_tax_registry_flag == "2",
        "con_dato_camara": df.economic_unit_record_in_chamber_of_commerce.isin(["0", "1"]),
        "sin_camara": df.economic_unit_record_in_chamber_of_commerce == "0",
        "con_dato_sexo": df.gender.isin(["1", "2", "3", "4"]), "mujeres": df.gender == "2",
        "con_dato_etnia": df.ethnic_group_flag.isin(["1", "2", "3", "4", "5", "6"]),
        "afro": df.ethnic_group_flag == "5", "indigena": df.ethnic_group_flag == "1",
        "propietario_60_mas": edad_ini >= 60,
        "comercio": df.ciiu_economic_sector == "Comercio", "servicios": df.ciiu_economic_sector == "Servicios",
        "industria": df.ciiu_economic_sector == "Industria",
    })
    agg = d.groupby("divipola").sum(numeric_only=True).astype(int).reset_index()
    con.execute("DELETE FROM cenu_municipio")
    agg.to_sql("cenu_municipio", con, if_exists="append", index=False)
    con.commit()
    print(f"CENU: {len(df):,} unidades en {len(agg)} municipios")
    return agg


def main() -> None:
    consola_utf8()
    ap = argparse.ArgumentParser()
    ap.add_argument("--cenu", type=Path, default=CENU_ZIP)
    ap.add_argument("--sin-historico", action="store_true", help="Sólo la foto de hoy del endpoint oficial")
    args = ap.parse_args()
    carpeta = CRUDOS / "rud"
    con = conectar()
    rud = cargar_rud(con, carpeta, not args.sin_historico)
    local = CRUDOS / "cenu" / CENU_CSV            # copia ya extraída dentro del proyecto
    cenu = cargar_cenu(con, local if (args.cenu == CENU_ZIP and local.exists()) else args.cenu)

    x = rud.merge(cenu, on="divipola", how="left")
    x["pct_sin_rut"] = (x.sin_rut / x.con_dato_rut).round(3)
    x["pct_movil_semifijo_vivienda"] = ((x.movil + x.semifijo + x.vivienda) / x.unidades).round(3)
    x["pct_mujeres"] = (x.mujeres / x.con_dato_sexo).round(3)
    x["pct_afro"] = (x.afro / x.con_dato_etnia).round(3)
    x["familias_por_100_unidades_cenu"] = (100 * x.familias / x.unidades).round(1)
    x["unidades_por_100_familias_damnificadas"] = (100 * x.unidades / x.familias).round(1)
    x = x.sort_values("familias", ascending=False)
    ruta = SALIDAS / "rud_cenu_municipios.csv"
    x.to_csv(ruta, index=False, encoding="utf-8")

    tot = x.familias.sum()
    print(f"\nConcentración del daño (RUD, familias por municipio): Gini {gini(x.familias):.2f}; "
          f"top 5 = {x.familias.head(5).sum() / tot:.0%}, top 10 = {x.familias.head(10).sum() / tot:.0%}")
    c = x.dropna(subset=["unidades"])
    print(f"Municipios del RUD con datos del CENU: {len(c)} de {len(x)}")
    if len(c) > 5:
        print(f"Correlación (Spearman) familias damnificadas por 100 unidades vs % sin RUT: "
              f"{c.familias_por_100_unidades_cenu.corr(c.pct_sin_rut, method='spearman'):.2f}; "
              f"vs % móvil+semifijo+vivienda: "
              f"{c.familias_por_100_unidades_cenu.corr(c.pct_movil_semifijo_vivienda, method='spearman'):.2f}")
    serie = pd.read_sql("""SELECT fecha_corte, municipio, familias FROM rud_municipio
                           WHERE municipio IN ('CALI','PEREIRA','MANIZALES') ORDER BY fecha_corte""", con)
    print("\nSerie del RUD oficial (familias):")
    print(serie.pivot(index="fecha_corte", columns="municipio", values="familias").to_string())
    cols = ["municipio", "familias", "unidades", "pct_sin_rut", "pct_movil_semifijo_vivienda",
            "pct_mujeres", "pct_afro"]
    print("\n" + x[cols].head(12).to_string(index=False))
    print(f"\nPiloto:\n" + x[x.municipio.isin(["CALI", "PEREIRA", "MANIZALES"])][cols].to_string(index=False))
    print(f"\nSalida: {ruta}")


if __name__ == "__main__":
    main()
