"""
Paso 12. Beneficiarios SINTÉTICOS de Cali y sus ayudas.

Nada de lo que escribe este paso corresponde a una persona real (Ley 1581). Los individuos se inventan
con una semilla fija; lo único real son los TOTALES públicos a los que se hace cuadrar la suma:

  - hogares: familias, personas y condición de vivienda del RUD oficial de Cali (tabla rud_municipio);
  - arriendo UNGRD: giros y monto por operador del tablero de Cali (ayudas agregadas que cargó p01) y
    jefes de hogar pagados por operador del boletín del 14-nov;
  - unidades productivas: tamaño del censo de afectación económica y, para la demografía, las proporciones
    agregadas del CENU 2024 de Cali (tipo de unidad, sexo y etnia del propietario, RUT, cámara, sector);
  - comuna: puntos de calor del tablero (agregados_geo) + punto en polígono sobre comunas.geojson.

Todo lo demás es supuesto y está abajo como parámetro. La tabla sint_parametros guarda cuál es cuál.

Marca de sintético: `ayudas.fuente = 'sintetico'`, `ayudas.fuente_id = 'sintetico_p12'`, ids `sint_a_…`, y fila en `sint_ayudas`.
(El CHECK de `ayudas.fuente` no admite 'sintetico'; se usa 'csv', que es el tipo de fuente que estos datos
simulan, hasta que el esquema lo permita.)

Casos puestos a propósito, con la verdad en sint_verdad: personas con ayudas de varios programas, hogares
pagados por los dos operadores, registros duplicados (mismo teléfono / nombre parecido), teléfonos
compartidos que NO son duplicado, giros con monto distinto al anunciado y solicitudes de confirmación sin
respuesta. Además detecta los posibles duplicados (tabla posibles_duplicados) y mide contra la verdad.

Idempotente: borra sus filas y las vuelve a crear iguales (misma semilla, misma sal).
OJO: al borrar las ayudas se borran sus confirmaciones; después de p12 hay que volver a correr p13 y p14.

    python piloto_cali/p12_sinteticos.py
"""

from __future__ import annotations

import hashlib
import hmac
import json
import math
import os
import secrets
import sys
from collections import Counter, defaultdict
from datetime import date, timedelta
from difflib import SequenceMatcher
from pathlib import Path

import numpy as np
import pandas as pd
from shapely.geometry import Point, shape

from comun import CRUDOS, completar_departamento, conectar, consola_utf8

# ================================================================== PARÁMETROS

SEMILLA = 20260810
MUNICIPIO = "Cali"
DIVIPOLA_CALI = "76001"   # código DANE de Santiago de Cali
FUENTE_ID = "sintetico_p12"
LOTE = 5000                                   # filas por transacción

# ---- cifras públicas (con su fuente) ---------------------------------------------------------------
MENSUALIDAD = 1_050_543                       # Res. UNGRD 0765/2026: apoyo de arriendo mensual (distritos y cat. 1-2)
MAX_MESES = 3                                 # ídem: por 3 meses (tope $3.151.629)
ARRIENDO = "ps_ungrd_arriendo"                # un programa (Res. UNGRD 0765) pagado en Cali por dos canales
HOGARES_PAGADOS = {                           # boletín Alcaldía de Cali, 14-nov-2026: 16.685 jefes de hogar pagados, por canal
    "MOVII": 9_294,
    "SUPERGIROS": 7_391,
}                                             # giros y monto por canal: se leen de las ayudas agregadas (p01, tablero 1-oct)
PMA = {"programa": "ps_cali_pma_alimentos", "hogares": 20_750, "monto": 120_000}   # estudios previos del convenio: 1.ª entrega
WWB = {"programa": "cali_capital_semilla", "total": 7_359_027_735,                         # CCC: 867 unidades en la línea WWB
       "categorias": {"A": (533, 5_783e6, 20e6), "B": (261, 1_247e6, 10e6), "C": (73, 328e6, 5e6)}}  # (n, $ redondeado, tope)
MILAGRO = {"programa": "ps_milagro_cali_negocios", "apoyos": 920, "monto": 5_000_000}       # anuncio del 23-oct: 920 apoyos de $5 M
CENSO_AFECTACION = {"registros": 7_380, "afectadas": 6_699, "pidieron_capital_semilla": 2_778}

# ---- supuestos (no hay cifra pública) --------------------------------------------------------------
P_UN_GIRO = 0.10                 # parte de los hogares de arriendo con un solo giro (el resto, 2 o 3: lo fija el total de giros)
TASA_MONTO_DISTINTO = 0.02       # giros de arriendo cuyo monto no es múltiplo de la mensualidad anunciada
DEFICIT = {0.10: 0.5, 0.20: 0.3, 0.50: 0.2}   # cuánto menos traen esos giros (fracción: probabilidad), antes de ajustar al total
TASA_DOBLE_OPERADOR = 0.005      # hogares de arriendo que cobran por los DOS operadores con el mismo registro
P_DUENO_ES_JEFE_HOGAR = 0.15     # propietarios de unidad productiva que además son jefe de hogar del RUD
TASA_DUP_TELEFONO = 0.004        # pares de registros de la misma persona con el mismo teléfono (sobre el total de personas)
TASA_DUP_NOMBRE = 0.003          # pares de registros de la misma persona con nombre parecido y la misma comuna
TASA_TEL_COMPARTIDO = 0.004      # pares de personas DISTINTAS que comparten teléfono (no son duplicado)
P_DUP_ENTRE_OPERADORES = 0.5     # parte de los duplicados que queda con un registro en cada operador de arriendo
PMA_OPERADORES = {"EFECTY": 0.5, "SUPERGIROS": 0.5}   # reparto de la dispersión del PMA
N_SOLICITUDES = 680              # cohorte del piloto de confirmación por WhatsApp (mitad por operador de arriendo)
TASA_SIN_RESPUESTA = 0.12        # solicitudes que nunca se contestan
VERDAD_RESPUESTA = {"todo": 0.70, "menos": 0.09, "nada": 0.08, "no_es_la_persona": 0.05, "otro": 0.08}
ARRIENDO_DESDE, ARRIENDO_HASTA = date(2026, 9, 4), date(2026, 11, 14)
WWB_DESDE, WWB_HASTA = date(2026, 11, 20), date(2026, 12, 11)      # la CCC reporta entregas desde el 20-nov
UMBRAL_NOMBRE = 0.85             # similitud mínima de nombre para proponer un duplicado

# ---- códigos del CENU, según datos/crudos/cenu/doc/diccionario_cenu.xlsx ----------------------------
UNIT_TYPE = {1: "fijo", 2: "semifijo", 3: "vivienda_con_actividad", 6: "movil"}   # 5, 8 y vacío se agrupan en 1 (diccionario)
SEXO = {1: "hombre", 2: "mujer", 3: "no_binaria", 4: "otra"}
ETNIA = {1: "indigena", 2: "rrom", 3: "raizal", 4: "palenquero", 5: "negro_afro", 6: "ninguno", 9: "no_sabe_no_responde"}
RUT = {1: "si", 2: "no"}
CAMARA = {1: "si", 0: "no"}

# ================================================================== utilidades


def leer_sal() -> bytes:
    """PILOTO_SAL del entorno o, si no existe, ~/.piloto_cali/sal (se crea aleatoria). Nunca se imprime."""
    v = os.environ.get("PILOTO_SAL")
    if v:
        return v.encode()
    ruta = Path.home() / ".piloto_cali" / "sal"
    if not ruta.exists():
        ruta.parent.mkdir(parents=True, exist_ok=True)
        ruta.write_text(secrets.token_hex(32), encoding="ascii")
        try:
            ruta.chmod(0o600)
        except OSError:
            pass
    return ruta.read_text(encoding="ascii").strip().encode()


def protege(sal: bytes, texto: str) -> str:
    return hmac.new(sal, texto.encode(), hashlib.sha256).hexdigest()


CONS = ["b", "c", "d", "f", "g", "j", "l", "m", "n", "p", "r", "s", "t", "v", "z", "ch", "ll", "qu"]
VOC_Q = "ei"


def palabra(rng, silabas: int) -> str:
    out = []
    for _ in range(silabas):
        c = CONS[rng.integers(len(CONS))]
        v = VOC_Q[rng.integers(2)] if c == "qu" else "aeiou"[rng.integers(5)]
        out.append(c + v)
    return "".join(out).upper()


def nombre_sintetico(rng) -> str:
    """Seudónimo por sílabas (no sale de ninguna lista de nombres reales)."""
    return f"{palabra(rng, int(rng.integers(2, 4)))} {palabra(rng, 3)} {palabra(rng, 3)}"


def variante(rng, nombre: str) -> str:
    """El mismo nombre como quedaría en un segundo registro: una letra cambiada, perdida o traspuesta."""
    partes = nombre.split()
    modo = int(rng.integers(4))
    if modo == 3:
        return " ".join(partes[:2])                                 # sin segundo apellido
    i = int(rng.integers(len(partes)))
    w = list(partes[i])
    j = int(rng.integers(1, len(w) - 1))
    if modo == 0:
        w[j], w[j + 1] = w[j + 1], w[j]
    elif modo == 1:
        del w[j]
    else:
        w[j] = "AEIOU"[("AEIOU".find(w[j]) + 1) % 5] if w[j] in "AEIOU" else "S"
    partes[i] = "".join(w)
    return " ".join(partes)


def reparto_entero(total: int, pesos) -> np.ndarray:
    """Reparte `total` en enteros proporcionales a `pesos` (resto mayor)."""
    p = np.asarray(pesos, dtype=float)
    crudo = p / p.sum() * total
    base = np.floor(crudo).astype(int)
    for i in np.argsort(-(crudo - base))[: total - base.sum()]:
        base[i] += 1
    return base


def repartir_con_tope(rng, total: float, n: int, tope: float) -> np.ndarray:
    """n montos enteros que suman `total`, ninguno por encima de `tope`."""
    assert total <= n * tope + 1e-6, "el total no cabe bajo el tope"
    crudo = tope * (0.15 + 0.85 * rng.beta(2.0, 2.0, n))
    libre = np.ones(n, dtype=bool)
    m = np.zeros(n)
    for _ in range(100):
        m[libre] = crudo[libre] * (total - m[~libre].sum()) / crudo[libre].sum()
        pasados = libre & (m > tope)
        if not pasados.any():
            break
        m[pasados] = tope
        libre &= ~pasados
    m = np.floor(m)
    sueltos = np.flatnonzero(libre)
    m[sueltos[np.argmin(m[sueltos])]] += total - m.sum()             # los pesos del redondeo, al más pequeño de los que no están en el tope
    return m


def fechas(rng, desde: date, hasta: date, n: int) -> list[str]:
    dias = rng.integers(0, (hasta - desde).days + 1, n)
    return [(desde + timedelta(days=int(d))).isoformat() for d in dias]


def lotes(con, sql: str, filas: list[tuple]) -> None:
    for i in range(0, len(filas), LOTE):
        con.executemany(sql, filas[i:i + LOTE])
        con.commit()


# ================================================================== insumos reales (agregados)


def pesos_por_comuna(con) -> dict[str, pd.Series]:
    """Peso de cada comuna según los puntos de calor del tablero, por programa y combinado."""
    geo = json.loads((CRUDOS / "geo" / "comunas.geojson").read_text(encoding="utf-8"))
    poligonos = [(str(f["properties"]["numero"]), shape(f["geometry"])) for f in geo["features"]]
    filas = []
    for r in con.execute("SELECT canal AS programa_id, lat, lng, n FROM agregados_geo WHERE programa_id = ?", (ARRIENDO,)):
        pt = Point(r["lng"], r["lat"])
        comuna = next((num for num, pol in poligonos if pol.contains(pt)), "fuera_de_comunas")
        filas.append((r["programa_id"], comuna, r["n"]))
    df = pd.DataFrame(filas, columns=["programa", "comuna", "n"])
    if df.empty:
        sys.exit("No hay puntos de calor en agregados_geo: corre antes p01_fuentes_cali.py")
    pesos = {prog: g.groupby("comuna")["n"].sum() for prog, g in df.groupby("programa")}
    pesos["combinado"] = df.groupby("comuna")["n"].sum()
    return pesos


def sortear_comunas(rng, pesos: pd.Series, n: int) -> np.ndarray:
    return rng.choice(pesos.index.to_numpy(), size=n, p=(pesos / pesos.sum()).to_numpy())


def tablas_cenu() -> tuple[pd.Series, dict]:
    """Proporciones agregadas del CENU de Cali: tipo de unidad y, dentro de cada tipo, cada atributo."""
    cols = ["unit_type", "gender", "ethnic_group_flag", "single_tax_registry_flag",
            "economic_unit_record_in_chamber_of_commerce", "ciiu_economic_sector"]
    df = pd.read_csv(CRUDOS / "cenu" / "cenu_cali.csv", usecols=cols, low_memory=False)
    df["unit_type"] = df["unit_type"].fillna(1).replace({5: 1, 8: 1}).astype(int)   # diccionario: 1, 5, 8 y vacío = fijo
    assert set(df["unit_type"]) <= set(UNIT_TYPE), "códigos de unit_type fuera del diccionario"
    marginal = df["unit_type"].value_counts(normalize=True).sort_index()
    cond = {}
    for col in cols[1:]:
        t = df.assign(v=df[col].astype(object).where(df[col].notna(), "sin_dato")).groupby("unit_type")["v"].value_counts(normalize=True)
        cond[col] = {ut: t[ut] for ut in marginal.index}
    return marginal, cond


def rud_cali(con) -> dict:
    r = con.execute("""SELECT * FROM rud_municipio WHERE divipola = '76001' ORDER BY fecha_corte DESC LIMIT 1""").fetchone()
    if not r:
        sys.exit("No está el RUD de Cali en rud_municipio: corre antes p08_rud_cenu.py")
    return dict(r)


# ================================================================== generación


def giros_arriendo(rng, n_hogares: int, n_giros: int, total: float) -> pd.DataFrame:
    """Giros de un operador: (hogar 0..H-1, n_giro, meses, monto, esperado). Cuadra hogares, giros y monto.

    Un giro cubre 1, 2 o 3 mensualidades y un hogar no pasa de 3. Los giros 'normales' valen meses x mensualidad;
    una parte pequeña (TASA_MONTO_DISTINTO) trae menos, y esos faltantes se ajustan para que la suma dé el total público.
    """
    H, G = n_hogares, n_giros
    x1 = round(P_UN_GIRO * H)
    x3 = G - 2 * H + x1
    x2 = H - x1 - x3
    assert min(x1, x2, x3) >= 0, "no hay reparto de 1/2/3 giros que cuadre hogares y giros"
    por_hogar = np.array([1] * x1 + [2] * x2 + [3] * x3)
    rng.shuffle(por_hogar)

    k = round(TASA_MONTO_DISTINTO * G)
    deficit_medio = sum(f * p for f, p in DEFICIT.items())
    M = math.ceil((total + k * deficit_medio * MENSUALIDAD * (total / MENSUALIDAD / G)) / MENSUALIDAD)   # mensualidades
    quitar = MAX_MESES * H - M
    assert 0 <= quitar <= 2 * x1 + x2, "las mensualidades que pide el total no caben en los hogares"
    meses = [[3] if g == 1 else ([1, 2] if rng.random() < 0.5 else [2, 1]) if g == 2 else [1, 1, 1] for g in por_hogar]
    cupos = np.array([h for h, g in enumerate(por_hogar) for _ in range({1: 2, 2: 1, 3: 0}[g])])
    for h in rng.choice(cupos, size=quitar, replace=False):
        i = int(np.argmax(meses[h]))
        meses[h][i] -= 1

    df = pd.DataFrame([(h, i + 1, m) for h, ms in enumerate(meses) for i, m in enumerate(ms)],
                      columns=["hogar", "n_giro", "meses"])
    assert len(df) == G and df["meses"].sum() == M and df.groupby("hogar")["meses"].sum().max() <= MAX_MESES
    df["esperado"] = df["meses"] * float(MENSUALIDAD)
    df["monto"] = df["esperado"]
    falta = M * MENSUALIDAD - total                                   # lo que hay que restar entre los giros distintos
    idx = rng.choice(G, size=k, replace=False)
    frac = rng.choice(list(DEFICIT), size=k, p=list(DEFICIT.values()))
    crudo = frac * df.loc[idx, "esperado"].to_numpy()
    resta = np.round(crudo * falta / crudo.sum())
    assert (resta < df.loc[idx, "esperado"].to_numpy()).all() and (resta > 0).all()
    df.loc[idx, "monto"] = df.loc[idx, "esperado"].to_numpy() - resta
    df.loc[idx[-1], "monto"] += total - df["monto"].sum()             # centavos del total publicado
    df["distinto"] = False
    df.loc[idx, "distinto"] = True
    return df


def main() -> None:
    consola_utf8()
    rng = np.random.default_rng(SEMILLA)
    sal = leer_sal()
    con = conectar()

    faltan = [p for p in (PMA["programa"], WWB["programa"], MILAGRO["programa"], ARRIENDO)
              if not con.execute("SELECT 1 FROM programas WHERE id = ?", (p,)).fetchone()]
    if faltan:
        sys.exit(f"Faltan programas {faltan}: corre antes p01_fuentes_cali.py y p11_programas.py")
    agregadas = {r["canal"]: dict(r) for r in con.execute(
        "SELECT * FROM ayudas WHERE es_agregada = 1 AND programa_id = ?", (ARRIENDO,))}
    if set(agregadas) != set(HOGARES_PAGADOS):
        sys.exit("Faltan las ayudas agregadas del tablero (MOVI / SuperGIROS): corre antes p01_fuentes_cali.py")
    entidad_de = {r["id"]: r["entidad_id"] for r in con.execute("SELECT id, entidad_id FROM programas")}
    rud = rud_cali(con)
    pesos = pesos_por_comuna(con)
    cenu_marginal, cenu_cond = tablas_cenu()
    con.commit()

    # ------------------------------------------------------------ hogares (RUD)
    n_hog = rud["familias"]
    cond_nombres = ["destruida", "no_habitable", "averiada", "habitable"]
    cond_n = reparto_entero(n_hog, [rud["viv_destruidas"], rud["viv_nohabitables"], rud["viv_averiadas"], rud["viv_habitables"]])
    condicion = np.repeat(cond_nombres, cond_n)
    rng.shuffle(condicion)
    personas_hogar = 1 + rng.multinomial(rud["personas"] - n_hog, np.full(n_hog, 1 / n_hog))
    elegibles = np.flatnonzero(np.isin(condicion, ["destruida", "no_habitable"]))   # población de arriendo y del PMA

    prog_movi, prog_sg = "MOVII", "SUPERGIROS"          # canales del arriendo
    n_doble = round(TASA_DOBLE_OPERADOR * sum(HOGARES_PAGADOS.values()))
    n_arr = sum(HOGARES_PAGADOS.values()) - n_doble
    assert n_arr <= len(elegibles) and PMA["hogares"] <= len(elegibles)
    arr = rng.choice(elegibles, size=n_arr, replace=False)
    doble = arr[:n_doble]
    solo_movi = arr[n_doble:HOGARES_PAGADOS[prog_movi]]
    solo_sg = arr[HOGARES_PAGADOS[prog_movi]:]
    hogares_de = {prog_movi: np.concatenate([doble, solo_movi]), prog_sg: np.concatenate([doble, solo_sg])}
    assert all(len(hogares_de[p]) == HOGARES_PAGADOS[p] for p in HOGARES_PAGADOS)

    comuna_hogar = sortear_comunas(rng, pesos["combinado"], n_hog).astype(object)
    comuna_hogar[hogares_de[prog_sg]] = sortear_comunas(rng, pesos[prog_sg], HOGARES_PAGADOS[prog_sg])
    comuna_hogar[hogares_de[prog_movi]] = sortear_comunas(rng, pesos[prog_movi], HOGARES_PAGADOS[prog_movi])

    # ------------------------------------------------------------ unidades productivas (censo de afectación + CENU)
    n_up = CENSO_AFECTACION["registros"]
    ut = rng.choice(cenu_marginal.index.to_numpy(), size=n_up, p=cenu_marginal.to_numpy())
    atributos = {}
    for col, tablas in cenu_cond.items():
        vals = np.empty(n_up, dtype=object)
        for u, t in tablas.items():
            m = ut == u
            vals[m] = rng.choice(t.index.to_numpy(), size=int(m.sum()), p=t.to_numpy())
        atributos[col] = vals
    afectada = np.zeros(n_up, dtype=bool)
    afectada[rng.choice(n_up, size=CENSO_AFECTACION["afectadas"], replace=False)] = True
    pidio = np.zeros(n_up, dtype=bool)
    pidio[rng.choice(np.flatnonzero(afectada), size=CENSO_AFECTACION["pidieron_capital_semilla"], replace=False)] = True

    # propietarios: unos son jefes de hogar del RUD, los demás son personas nuevas
    dueno_en_rud = rng.random(n_up) < P_DUENO_ES_JEFE_HOGAR
    persona_up = np.empty(n_up, dtype=int)                              # índice de persona del propietario
    persona_up[dueno_en_rud] = rng.choice(n_hog, size=int(dueno_en_rud.sum()), replace=False)
    persona_up[~dueno_en_rud] = n_hog + np.arange(int((~dueno_en_rud).sum()))
    n_per = n_hog + int((~dueno_en_rud).sum())

    comuna_up = sortear_comunas(rng, pesos["combinado"], n_up).astype(object)
    en_casa = dueno_en_rud & (ut == 3)                                  # vivienda con actividad económica: misma comuna del hogar
    comuna_up[en_casa] = comuna_hogar[persona_up[en_casa]]
    comuna_persona = np.empty(n_per, dtype=object)
    comuna_persona[:n_hog] = comuna_hogar
    comuna_persona[persona_up[~dueno_en_rud]] = comuna_up[~dueno_en_rud]

    # ------------------------------------------------------------ personas: id, nombre, teléfono
    id_sint = [f"SINT-P-{i + 1:06d}" for i in range(n_per)]
    id_prot = [protege(sal, s) for s in id_sint]
    nombres = [nombre_sintetico(rng) for _ in range(n_per)]
    telefono = np.arange(n_per)                                         # número sintético: sólo se guarda su HMAC

    # duplicados y teléfonos compartidos
    n_dt, n_dn, n_tc = (round(t * n_per) for t in (TASA_DUP_TELEFONO, TASA_DUP_NOMBRE, TASA_TEL_COMPARTIDO))
    n_dup = n_dt + n_dn
    n_cruz = round(P_DUP_ENTRE_OPERADORES * n_dup)                      # un registro en MOVI y el otro en SuperGIROS
    a_cruz = rng.choice(solo_movi, size=n_cruz, replace=False)
    b_cruz = rng.choice(solo_sg, size=n_cruz, replace=False)
    usados = set(a_cruz) | set(b_cruz)
    libres = rng.permutation([i for i in range(n_per) if i not in usados])[: 2 * (n_dup - n_cruz + n_tc)]
    pares = list(zip(a_cruz, b_cruz)) + list(zip(libres[0::2], libres[1::2]))
    orden = rng.permutation(n_dup)                                      # mezcla cuáles pares son por teléfono y cuáles por nombre
    pares_dup = [pares[i] for i in orden]
    pares_comp = pares[n_dup:]
    verdad = []                                                         # filas de sint_verdad
    for j, (a, b) in enumerate(pares_dup):
        a, b = int(a), int(b)
        if j < n_dt:
            telefono[b] = telefono[a]
            if rng.random() < 0.5:                                      # la mitad, además, con el nombre parecido
                nombres[b] = variante(rng, nombres[a])
                comuna_persona[b] = comuna_persona[a]
            caso = "duplicado_telefono"
        else:
            nombres[b] = variante(rng, nombres[a])
            comuna_persona[b] = comuna_persona[a]
            caso = "duplicado_nombre"
        verdad.append((caso, id_prot[a], id_prot[b], None, None, None, "la misma persona en dos registros"))
    for a, b in pares_comp:
        telefono[int(b)] = telefono[int(a)]
        verdad.append(("telefono_compartido", id_prot[int(a)], id_prot[int(b)], None, None, None,
                       "personas distintas con el mismo teléfono: NO es duplicado"))
    cruzados = {(id_prot[int(a)], id_prot[int(b)]) for a, b in zip(a_cruz, b_cruz)}
    verdad = [(c, a, b, x, y, z, d + (" (un registro en cada operador de arriendo)" if (a, b) in cruzados else ""))
              for c, a, b, x, y, z, d in verdad]
    comuna_hogar = comuna_persona[:n_hog]                               # por si un duplicado movió la comuna de un hogar
    tel_hash = [protege(sal, f"tel:sint:{t:07d}") for t in telefono]

    # ------------------------------------------------------------ ayudas
    ayudas, anexos = [], []          # filas de `ayudas` y de `sint_ayudas`

    def agrega(persona: int, programa: str, monto: float, tipo: str, fecha, estado_fuente: str, comuna, operador,
               n_giro=None, meses=None, categoria=None, anunciado=None, base=None) -> str:
        aid = f"sint_a_{len(ayudas) + 1:06d}"
        ayudas.append((aid, id_prot[persona], entidad_de[programa], programa, float(monto), tipo, fecha, "sintetico",
                       FUENTE_ID, "reportada", estado_fuente, MUNICIPIO, comuna, 0, None, operador))
        anexos.append((aid, 1, operador, n_giro, meses, categoria, anunciado, base))
        return aid

    # arriendo UNGRD por los dos canales (operadores de pago)
    ids_arriendo = defaultdict(list)
    for prog, hogares in hogares_de.items():                            # prog = canal
        ag = agregadas[prog]
        g = giros_arriendo(rng, len(hogares), int(ag["n_beneficiarios"]), float(ag["monto"]))
        primera = rng.integers(0, 27, len(hogares))                     # día del primer giro de cada hogar
        tope_dias = (ARRIENDO_HASTA - ARRIENDO_DESDE).days
        for r in g.itertuples(index=False):
            h = int(hogares[r.hogar])
            dia = min(tope_dias, int(primera[r.hogar]) + 30 * (r.n_giro - 1) + int(rng.integers(0, 6)))
            aid = agrega(h, ARRIENDO, r.monto, "transferencia", (ARRIENDO_DESDE + timedelta(days=dia)).isoformat(),
                         ag["estado_fuente"], comuna_hogar[h], prog, n_giro=r.n_giro, meses=r.meses,
                         anunciado=r.esperado, base="tablero_cali_1oct+boletin_14nov")
            ids_arriendo[prog].append((aid, float(r.monto)))
            if r.distinto:
                verdad.append(("monto_distinto", id_prot[h], None, aid, float(r.esperado), float(r.monto),
                               f"giro de {r.meses} mensualidad(es) por menos de lo anunciado"))
    for h in doble:
        verdad.append(("doble_operador", id_prot[int(h)], None, None, None, None,
                       "el mismo registro cobra arriendo por MOVI y por SuperGIROS"))

    # PMA: transferencia para alimentos, misma población elegible (planeado: el convenio no registra pagos)
    ops_pma = rng.choice(list(PMA_OPERADORES), size=PMA["hogares"], p=list(PMA_OPERADORES.values()))
    for h, op in zip(rng.choice(elegibles, size=PMA["hogares"], replace=False), ops_pma):
        agrega(int(h), PMA["programa"], PMA["monto"], "transferencia", None, "PROGRAMADO", comuna_hogar[h], op,
               anunciado=PMA["monto"], base="estudios_previos_convenio_pma(planeado)")

    # línea WWB (Alcaldía + CCC + WWB): 867 unidades entre las que pidieron capital semilla
    n_wwb = sum(c[0] for c in WWB["categorias"].values())
    ups_wwb = rng.choice(np.flatnonzero(pidio), size=n_wwb, replace=False)
    redondeado = sum(c[1] for c in WWB["categorias"].values())
    fechas_wwb = fechas(rng, WWB_DESDE, WWB_HASTA, n_wwb)
    pos, resto = 0, float(WWB["total"])
    for i, (cat, (n_cat, parcial, tope)) in enumerate(WWB["categorias"].items()):
        total_cat = resto if i == len(WWB["categorias"]) - 1 else round(parcial / redondeado * WWB["total"])
        resto -= total_cat
        for u, m in zip(ups_wwb[pos:pos + n_cat], repartir_con_tope(rng, total_cat, n_cat, tope)):
            agrega(int(persona_up[u]), WWB["programa"], m, "especie", fechas_wwb[pos], "ASIGNADO", comuna_up[u],
                   "FUNDACION WWB", categoria=cat, anunciado=None, base="ccc_linea_wwb")
            pos += 1

    # Fondo Milagro: 920 apoyos de $5 M anunciados para Cali (sin ejecución encontrada)
    for u in rng.choice(np.flatnonzero(afectada), size=MILAGRO["apoyos"], replace=False):
        agrega(int(persona_up[u]), MILAGRO["programa"], MILAGRO["monto"], "transferencia", None, "ANUNCIADO",
               comuna_up[u], None, anunciado=MILAGRO["monto"], base="anuncio_23oct(sin_ejecucion)")

    # personas con ayudas de varios programas
    progs_de = defaultdict(set)
    for a in ayudas:
        progs_de[a[1]].add(a[3])
    for idp, ps in progs_de.items():
        if len(ps) > 1:
            verdad.append(("multi_programa", idp, None, None, None, None, "|".join(sorted(ps))))

    # ------------------------------------------------------------ solicitudes de confirmación (cohorte del piloto)
    solicitudes = []
    tipos, probs = list(VERDAD_RESPUESTA), list(VERDAD_RESPUESTA.values())
    for prog in HOGARES_PAGADOS:
        elegidas = rng.choice(len(ids_arriendo[prog]), size=N_SOLICITUDES // 2, replace=False)
        for i in elegidas:
            aid, monto = ids_arriendo[prog][int(i)]
            if rng.random() < TASA_SIN_RESPUESTA:
                solicitudes.append((aid, 0, None, monto, None))
                verdad.append(("sin_confirmar", None, None, aid, None, None, "se pidió confirmación y nadie contestó"))
                continue
            t = tipos[int(rng.choice(len(tipos), p=probs))]
            if t == "todo":
                recibido = monto
            elif t == "menos":
                recibido = (float(rng.choice([0.5, 0.7, 0.8, 0.9])) * monto if rng.random() < 0.6
                            else monto - float(rng.choice([50_000, 100_000, 200_000])))
                recibido = float(round(recibido, -3))
            else:
                recibido = 0.0 if t == "nada" else None
            solicitudes.append((aid, 1, t, monto, recibido))

    # ------------------------------------------------------------ escribir (borra lo propio y reinserta)
    mias = "SELECT id FROM ayudas WHERE fuente_id = ?"
    con.execute(f"DELETE FROM confirmaciones WHERE ayuda_id IN ({mias})", (FUENTE_ID,))
    con.execute(f"DELETE FROM alertas WHERE ayuda_id IN ({mias})", (FUENTE_ID,))
    for t in ("confirmaciones_msg", "confirmaciones_eval", "sint_solicitudes", "sint_verdad", "sint_ayudas",
              "sint_unidades", "sint_parametros"):
        con.execute(f"DELETE FROM {t}")
    con.commit()
    con.execute("DELETE FROM ayudas WHERE fuente_id = ?", (FUENTE_ID,))
    con.commit()
    con.execute("DELETE FROM unidades_productivas WHERE fuente_id = ?", (FUENTE_ID,))
    con.execute("""DELETE FROM posibles_duplicados WHERE id_protegido_a IN (SELECT id_protegido FROM sint_beneficiarios)
                                                     OR id_protegido_b IN (SELECT id_protegido FROM sint_beneficiarios)""")
    con.commit()
    con.execute("DELETE FROM beneficiarios WHERE id_protegido IN (SELECT id_protegido FROM sint_beneficiarios)")
    con.execute("DELETE FROM sint_beneficiarios")
    con.commit()

    con.execute("INSERT OR REPLACE INTO fuentes (id, nombre, tipo, url, fecha_corte, descargada_en, sha256) VALUES (?,?,?,?,?,?,?)",
                (FUENTE_ID, "DATOS SINTÉTICOS generados por p12_sinteticos.py (no son personas reales)", "csv", None,
                 None, date.today().isoformat(), None))
    con.commit()

    es_dueno = np.zeros(n_per, dtype=bool)
    es_dueno[persona_up] = True
    sexo_p, etnia_p = np.full(n_per, None, dtype=object), np.full(n_per, None, dtype=object)
    for u in range(n_up):
        s, e = atributos["gender"][u], atributos["ethnic_group_flag"][u]
        sexo_p[persona_up[u]] = SEXO[int(s)] if s != "sin_dato" else "sin_dato"
        etnia_p[persona_up[u]] = ETNIA[int(e)] if e != "sin_dato" else "sin_dato"

    lotes(con, "INSERT INTO beneficiarios (id_protegido, nombre_normalizado, municipio, comuna, telefono_hash) VALUES (?,?,?,?,?)",
          [(id_prot[i], "SINT " + nombres[i], MUNICIPIO, comuna_persona[i], tel_hash[i]) for i in range(n_per)])
    lotes(con, "INSERT INTO sint_beneficiarios VALUES (?,?,?,?,?,?,?,?,1)",
          [(id_prot[i], id_sint[i], int(i < n_hog), int(es_dueno[i]),
            condicion[i] if i < n_hog else None, int(personas_hogar[i]) if i < n_hog else None,
            sexo_p[i], etnia_p[i]) for i in range(n_per)])

    def etiqueta(v, mapa):
        return mapa[int(v)] if v != "sin_dato" else "sin_dato"

    filas_up, filas_su = [], []
    for u in range(n_up):
        rut = etiqueta(atributos["single_tax_registry_flag"][u], RUT)
        uid = f"sint_up_{u + 1:05d}"
        filas_up.append((uid, id_prot[persona_up[u]], MUNICIPIO, comuna_up[u], atributos["ciiu_economic_sector"][u],
                         {"si": 0, "no": 1}.get(rut), UNIT_TYPE[int(ut[u])],
                         "afectada_sin_nivel" if afectada[u] else "sin_afectacion", FUENTE_ID))
        filas_su.append((uid, int(ut[u]), rut, etiqueta(atributos["economic_unit_record_in_chamber_of_commerce"][u], CAMARA),
                         int(afectada[u]), int(pidio[u])))
    lotes(con, "INSERT INTO unidades_productivas VALUES (?,?,?,?,?,?,?,?,?)", filas_up)
    lotes(con, "INSERT INTO sint_unidades VALUES (?,?,?,?,?,?)", filas_su)
    lotes(con, "INSERT INTO ayudas (id, id_protegido, entidad_id, programa_id, monto, tipo, fecha, fuente, fuente_id, "
               "estado, estado_fuente, municipio, comuna, es_agregada, n_beneficiarios, canal, divipola) "
               "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", [(*a, DIVIPOLA_CALI) for a in ayudas])
    completar_departamento(con)
    lotes(con, "INSERT INTO sint_ayudas VALUES (?,?,?,?,?,?,?,?)", anexos)
    lotes(con, "INSERT INTO sint_verdad (caso, id_protegido, id_protegido_b, ayuda_id, valor_esperado, valor_real, detalle) "
               "VALUES (?,?,?,?,?,?,?)", verdad)
    lotes(con, "INSERT INTO sint_solicitudes VALUES (?,?,?,?,?)", solicitudes)

    # ------------------------------------------------------------ detección de posibles duplicados
    detectados: dict[tuple[str, str], tuple[str, float]] = {}
    por_tel = defaultdict(list)
    for i in range(n_per):
        por_tel[tel_hash[i]].append(i)
    for grupo in por_tel.values():
        for x in range(len(grupo)):
            for y in range(x + 1, len(grupo)):
                detectados[tuple(sorted((id_prot[grupo[x]], id_prot[grupo[y]])))] = ("mismo_telefono", 1.0)
    bloques = defaultdict(set)
    for i in range(n_per):
        p = nombres[i].split()
        for llave in {(p[0], p[1]), (p[1], p[-1]), (p[0], p[-1])}:
            bloques[(comuna_persona[i], llave)].add(i)
    for grupo in bloques.values():
        g = sorted(grupo)
        for x in range(len(g)):
            for y in range(x + 1, len(g)):
                s = SequenceMatcher(None, nombres[g[x]], nombres[g[y]]).ratio()
                if s >= UMBRAL_NOMBRE:
                    k = tuple(sorted((id_prot[g[x]], id_prot[g[y]])))
                    previo = detectados.get(k)
                    detectados[k] = ("mismo_telefono+nombre_similar", 1.0) if previo and "telefono" in previo[0] \
                        else ("nombre_similar+comuna", round(s, 3))
    lotes(con, "INSERT INTO posibles_duplicados (id_protegido_a, id_protegido_b, metodo, score) VALUES (?,?,?,?)",
          [(a, b, m, s) for (a, b), (m, s) in sorted(detectados.items())])

    # ------------------------------------------------------------ parámetros
    P = "cifra_publica"
    S = "supuesto"
    params = [
        ("semilla", SEMILLA, "derivado", "generador numpy default_rng"),
        ("rud_familias", rud["familias"], P, f"RUD oficial UNGRD, Cali, corte {rud['fecha_corte']}"),
        ("rud_personas", rud["personas"], P, "ídem"),
        ("rud_viviendas_destruida/no_habitable/averiada/habitable",
         f"{rud['viv_destruidas']}/{rud['viv_nohabitables']}/{rud['viv_averiadas']}/{rud['viv_habitables']}", P,
         "ídem; se reparten en proporción entre las familias (las viviendas suman un poco más que las familias)"),
        ("arriendo_mensualidad", MENSUALIDAD, P, "Res. UNGRD 0765/2026"),
        ("arriendo_max_meses", MAX_MESES, P, "Res. UNGRD 0765/2026"),
        *[(f"arriendo_{p}_hogares", n, P, "boletín Alcaldía de Cali 14-nov-2026") for p, n in HOGARES_PAGADOS.items()],
        *[(f"arriendo_{p}_giros", a["n_beneficiarios"], P, "tablero de Cali, hoja SUBSIDIOS, corte 1-oct-2026")
          for p, a in agregadas.items()],
        *[(f"arriendo_{p}_monto", a["monto"], P, "ídem (el tablero advierte que son estimaciones)")
          for p, a in agregadas.items()],
        ("pma_hogares", PMA["hogares"], P, "estudios previos del convenio Alcaldía-PMA: primera entrega (planeado, sin pagos en SECOP)"),
        ("pma_monto_por_hogar", PMA["monto"], P, "ídem"),
        ("wwb_unidades_por_categoria", json.dumps({k: v[0] for k, v in WWB["categorias"].items()}), P, "Cámara de Comercio de Cali"),
        ("wwb_total", WWB["total"], P, "ídem; los parciales por categoría vienen redondeados a millones y se escalan al total"),
        ("wwb_tope_por_categoria", json.dumps({k: v[2] for k, v in WWB["categorias"].items()}), P, "boletín Alcaldía de Cali"),
        ("milagro_apoyos", MILAGRO["apoyos"], P, "anuncio del 23-oct-2026 (sin ejecución encontrada)"),
        ("milagro_monto", MILAGRO["monto"], P, "ídem"),
        ("censo_afectacion", json.dumps(CENSO_AFECTACION), P, "Censo Único de Afectación Económica (documentos del contrato WWB)"),
        ("cenu_demografia", "tipo de unidad; sexo, etnia, RUT, cámara y sector dentro de cada tipo", P,
         "CENU 2024 DANE, Cali, proporciones agregadas; se supone que las unidades afectadas se parecen al censo"),
        ("comuna", "puntos de calor del tablero + punto en polígono", S,
         "hogares de cada operador: sus puntos; los demás hogares y las unidades productivas: los puntos de los dos operadores"),
        ("P_UN_GIRO", P_UN_GIRO, S, ""), ("TASA_MONTO_DISTINTO", TASA_MONTO_DISTINTO, S, ""),
        ("DEFICIT", json.dumps(DEFICIT), S, "se reescala para que la suma dé el monto del tablero"),
        ("TASA_DOBLE_OPERADOR", TASA_DOBLE_OPERADOR, S, ""), ("P_DUENO_ES_JEFE_HOGAR", P_DUENO_ES_JEFE_HOGAR, S, ""),
        ("TASA_DUP_TELEFONO", TASA_DUP_TELEFONO, S, ""), ("TASA_DUP_NOMBRE", TASA_DUP_NOMBRE, S, ""),
        ("TASA_TEL_COMPARTIDO", TASA_TEL_COMPARTIDO, S, ""), ("P_DUP_ENTRE_OPERADORES", P_DUP_ENTRE_OPERADORES, S, ""),
        ("PMA_OPERADORES", json.dumps(PMA_OPERADORES), S, "la fuente nombra a Efecty y SuperGIROS sin decir el reparto"),
        ("pma_y_arriendo_misma_poblacion", "hogares con vivienda destruida o no habitable", S,
         "los dos programas declaran esa población; el sorteo dentro de ella es independiente"),
        ("ara_poblacion", "cualquier hogar del RUD", S, "el tablero no dice a qué familias"),
        ("wwb_poblacion", "unidades que pidieron capital semilla", S, ""),
        ("milagro_poblacion", "unidades afectadas del censo", S, ""),
        ("N_SOLICITUDES", N_SOLICITUDES, S, ""), ("TASA_SIN_RESPUESTA", TASA_SIN_RESPUESTA, S, ""),
        ("VERDAD_RESPUESTA", json.dumps(VERDAD_RESPUESTA), S, ""),
        ("fechas_arriendo", f"{ARRIENDO_DESDE}..{ARRIENDO_HASTA}", S, ""),
        ("UMBRAL_NOMBRE", UMBRAL_NOMBRE, S, "similitud mínima (difflib) para proponer duplicado por nombre"),
    ]
    con.executemany("INSERT INTO sint_parametros VALUES (?,?,?,?)", [(a, str(b), c, d) for a, b, c, d in params])
    con.commit()

    # ------------------------------------------------------------ reporte
    print(f"Personas sintéticas: {n_per:,} ({n_hog:,} jefes de hogar del RUD, {n_up:,} unidades productivas, "
          f"{int(dueno_en_rud.sum()):,} propietarios que también son jefe de hogar)")
    print(f"Ayudas individuales: {len(ayudas):,}")
    print("\nCuadre con las cifras públicas (programa: beneficiarios, ayudas, monto):")
    esperado = {
        ARRIENDO: (n_arr, sum(a["n_beneficiarios"] for a in agregadas.values()), sum(a["monto"] for a in agregadas.values())),
        PMA["programa"]: (PMA["hogares"], PMA["hogares"], PMA["hogares"] * PMA["monto"]),
        WWB["programa"]: (n_wwb, n_wwb, WWB["total"]),
        MILAGRO["programa"]: (MILAGRO["apoyos"], MILAGRO["apoyos"], MILAGRO["apoyos"] * MILAGRO["monto"]),
    }
    todo_ok = True
    for r in con.execute("""SELECT programa_id, count(DISTINCT id_protegido) b, count(*) n, sum(monto) m
                            FROM ayudas WHERE fuente_id = ? GROUP BY 1 ORDER BY 1""", (FUENTE_ID,)):
        eb, en, em = esperado[r["programa_id"]]
        ok = r["b"] == eb and r["n"] == en and abs(r["m"] - em) < 1
        todo_ok &= ok
        print(f"  {'OK ' if ok else 'MAL'} {r['programa_id']:28s} {r['b']:>7,} / {eb:>7,}   {r['n']:>7,} / {en:>7,}   "
              f"${r['m']:>17,.2f} / ${em:>17,.2f}")
    print(f"  hogares distintos con arriendo: {n_arr:,} (= 16.685 menos {n_doble} que cobran por los dos operadores)")
    print(f"  personas en el RUD: {int(personas_hogar.sum()):,} / {rud['personas']:,}")

    casos = Counter(v[0] for v in verdad)
    print("\nCasos puestos a propósito (sint_verdad):", dict(casos))
    reales = {tuple(sorted((a, b))) for c, a, b, *_ in verdad if c.startswith("duplicado")}
    compartidos = {tuple(sorted((a, b))) for c, a, b, *_ in verdad if c == "telefono_compartido"}
    hallados = set(detectados)
    vp = len(hallados & reales)
    print(f"Posibles duplicados detectados: {len(hallados):,} | duplicados de verdad: {len(reales)} | "
          f"encontrados: {vp} (recall {vp / len(reales):.1%}, precisión {vp / len(hallados):.1%}); "
          f"{len(hallados & compartidos)} son teléfonos compartidos que no son duplicado; "
          f"{len(hallados - reales - compartidos)} coincidencias al azar")
    print(f"Solicitudes de confirmación: {len(solicitudes)} ({sum(1 for s in solicitudes if s[1])} con respuesta), verdad: "
          f"{dict(Counter(s[2] for s in solicitudes if s[1]))}")
    if not todo_ok:
        sys.exit("Algún total no cuadra con la cifra pública")


if __name__ == "__main__":
    main()
