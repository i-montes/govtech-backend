"""
Paso 12b. Beneficiarios SINTÉTICOS de otras ciudades afectadas (Pereira, Manizales, Armenia) y sus ayudas.

p12 arma Cali con cifras públicas de Cali. Este paso agrega las otras ciudades con el mismo método, más simple:
  - hogares: viviendas destruidas o no habitables del RUD oficial de cada municipio (rud_municipio), con las
    personas por hogar del mismo RUD; son la población del arriendo;
  - negocios: unidades del CENU del municipio (cenu_municipio) por la tasa de afectación que midió el censo de
    afectación de Cali (supuesto: la misma proporción); tipo de puesto, sexo y etnia del propietario, RUT, cámara
    y sector salen de las proporciones agregadas del CENU de ese municipio;
  - ayudas: arriendo UNGRD (Res. 0765: $1.050.543 por mes, hasta 3 meses) y los programas de cada ciudad, con su
    monto anunciado (programas) y una parte ejecutada que es SUPUESTO;
  - confirmaciones: una cohorte por ciudad con casos que cuadran (recibió todo) y que no cuadran (recibió menos,
    no recibió, no es la persona), más solicitudes sin respuesta; p13 escribe los mensajes y los clasifica con Jev.

Todo es SINTÉTICO (no son personas reales). Usa la fuente `sintetico_p12` para que p13, p14 y el exportador lo
traten igual que a Cali; sus filas se reconocen por el prefijo de id (`sint_b_`, `sint_bup_`, `SINT-B-`).
Corre después de p12 (p12 borra todas las tablas sint_*) y antes de p13. Idempotente: borra lo suyo y reinserta.

    python piloto_cali/p12b_sinteticos_ciudades.py
"""

from __future__ import annotations

import sys
from collections import defaultdict
from datetime import date, timedelta

import numpy as np

from comun import completar_departamento, conectar, consola_utf8
from p12_sinteticos import fechas, leer_sal, lotes, nombre_sintetico, protege, repartir_con_tope

SEMILLA = 20260811
FUENTE_ID = "sintetico_p12"          # la misma de p12: p13, p14 y el exportador la usan para encontrar lo sintético
PREFIJO_AYUDA, PREFIJO_UP, PREFIJO_PERSONA = "sint_b_", "sint_bup_", "SINT-B-"

# ---- cifras públicas -------------------------------------------------------------------------------
MENSUALIDAD = 1_050_543              # Res. UNGRD 0765/2026 (distritos y categorías 1-2: las tres ciudades)
ARRIENDO = "ps_ungrd_arriendo"

# ---- supuestos (no hay cifra pública) --------------------------------------------------------------
TASA_AFECTACION = 7_380 / 44_418     # censo de afectación de Cali / unidades del CENU de Cali: se supone igual
P_ARRIENDO_PAGADO = 0.55             # parte de los hogares con vivienda destruida o no habitable que ya recibió arriendo
MESES_ARRIENDO = {1: 0.25, 2: 0.45, 3: 0.30}
TASA_MONTO_DISTINTO = 0.03           # giros reportados por menos de lo anunciado
P_DUENO_ES_JEFE_HOGAR = 0.15
COMUNAS = {"Pereira": 19, "Manizales": 11, "Armenia": 10}   # número de comunas urbanas (supuesto del generador)
CANALES_ARRIENDO = {"MOVII": 0.5, "SUPERGIROS": 0.5}
CANALES_NEGOCIOS = {"DAVIPLATA": 0.6, "NEQUI": 0.4}
# programas de cada ciudad: (programa, a quién, parte del monto anunciado ya entregada, tope por ayuda, monto fijo)
PROGRAMAS = {
    "Pereira": [("ps_pereira_comerciantes", "negocio", 0.55, 5_000_000, None),
                ("ps_pereira_arriendo_informales", "negocio_informal", None, None, 1_500_000)],
    "Manizales": [("manizales_ccm", "negocio", 0.70, 3_000_000, None),
                  ("ps_manizales_arriendo", "hogar", 1.00, None, 700_000)],
    "Armenia": [("ps_armenia_alianza", "negocio", 0.45, 5_000_000, None)],
}
N_INFORMALES_PEREIRA = 600           # capital semilla a vendedores informales (sin cifra pública de cuántos)
# confirmación por WhatsApp: tamaño de la cohorte por ciudad y qué pasó de verdad. Hay casos que cuadran (todo) y
# que no cuadran (menos, nada, no es la persona) para mostrar la confirmación.
COHORTE = {"Pereira": 320, "Manizales": 160, "Armenia": 220}
TASA_SIN_RESPUESTA = 0.12
VERDAD_RESPUESTA = {"todo": 0.55, "menos": 0.18, "nada": 0.12, "no_es_la_persona": 0.05, "otro": 0.10}
ARRIENDO_DESDE, ARRIENDO_HASTA = date(2026, 9, 4), date(2026, 11, 30)
NEGOCIOS_DESDE, NEGOCIOS_HASTA = date(2026, 10, 15), date(2026, 12, 11)
DIVIPOLA = {"Pereira": "66001", "Manizales": "17001", "Armenia": "63001"}


def proporciones(con, divipola: str) -> dict:
    """Proporciones agregadas del CENU del municipio (sin filas individuales)."""
    r = dict(con.execute("SELECT * FROM cenu_municipio WHERE divipola = ?", (divipola,)).fetchone())
    tot_t = r["fijo"] + r["semifijo"] + r["vivienda"] + r["movil"]
    tot_s = r["comercio"] + r["servicios"] + r["industria"]
    return {
        "unidades": r["unidades"],
        "tipo": {"fijo": r["fijo"] / tot_t, "semifijo": r["semifijo"] / tot_t,
                 "vivienda_con_actividad": r["vivienda"] / tot_t, "movil": r["movil"] / tot_t},
        "mujer": r["mujeres"] / r["con_dato_sexo"],
        "etnia": {"negro_afro": r["afro"] / r["con_dato_etnia"], "indigena": r["indigena"] / r["con_dato_etnia"]},
        "sin_rut": r["sin_rut"] / r["con_dato_rut"],
        "sin_camara": r["sin_camara"] / r["con_dato_camara"],
        "sector": {"Comercio": r["comercio"] / tot_s, "Servicios": r["servicios"] / tot_s, "Industria": r["industria"] / tot_s},
    }


def sorteo(rng, dist: dict, n: int) -> np.ndarray:
    claves = list(dist)
    p = np.array([dist[k] for k in claves], dtype=float)
    return np.array(claves, dtype=object)[rng.choice(len(claves), size=n, p=p / p.sum())]


def borrar_lo_mio(con) -> None:
    mias = f"SELECT id FROM ayudas WHERE id LIKE '{PREFIJO_AYUDA}%'"
    personas = f"SELECT id_protegido FROM sint_beneficiarios WHERE id_sintetico LIKE '{PREFIJO_PERSONA}%'"
    for sql in (f"DELETE FROM confirmaciones WHERE ayuda_id IN ({mias})",
                f"DELETE FROM alertas WHERE ayuda_id IN ({mias})",
                f"DELETE FROM sint_solicitudes WHERE ayuda_id LIKE '{PREFIJO_AYUDA}%'",
                f"DELETE FROM sint_ayudas WHERE ayuda_id LIKE '{PREFIJO_AYUDA}%'",
                f"DELETE FROM sint_verdad WHERE ayuda_id LIKE '{PREFIJO_AYUDA}%' OR id_protegido IN ({personas})",
                f"DELETE FROM ayudas WHERE id LIKE '{PREFIJO_AYUDA}%'",
                f"DELETE FROM sint_unidades WHERE id LIKE '{PREFIJO_UP}%'",
                f"DELETE FROM unidades_productivas WHERE id LIKE '{PREFIJO_UP}%'",
                f"DELETE FROM posibles_duplicados WHERE id_protegido_a IN ({personas}) OR id_protegido_b IN ({personas})",
                f"DELETE FROM beneficiarios WHERE id_protegido IN ({personas})",
                f"DELETE FROM sint_beneficiarios WHERE id_sintetico LIKE '{PREFIJO_PERSONA}%'",
                "DELETE FROM sint_parametros WHERE parametro LIKE 'p12b_%'"):
        con.execute(sql)
        con.commit()


def main() -> None:
    consola_utf8()
    rng = np.random.default_rng(SEMILLA)
    sal = leer_sal()
    con = conectar()
    if not con.execute("SELECT 1 FROM sint_beneficiarios WHERE id_sintetico NOT LIKE ? LIMIT 1", (f"{PREFIJO_PERSONA}%",)).fetchone():
        sys.exit("No están los sintéticos de Cali: corre antes p12_sinteticos.py")
    todos = [ARRIENDO] + [p[0] for ps in PROGRAMAS.values() for p in ps]
    entidad_de = {r["id"]: r["entidad_id"] for r in con.execute("SELECT id, entidad_id FROM programas")}
    anunciado = {r["id"]: r["monto_anunciado"] for r in con.execute("SELECT id, monto_anunciado FROM programas")}
    faltan = [p for p in todos if p not in entidad_de]
    if faltan:
        sys.exit(f"Faltan programas {faltan}: corre antes p01 y p11")
    borrar_lo_mio(con)

    personas, unidades, ayudas, anexos, verdad, solicitudes, parametros = [], [], [], [], [], [], []
    resumen = {}

    def nueva_persona(municipio: str, comuna: str, jefe: int, dueno: int, cond=None, n_hog=None, sexo=None, etnia=None) -> int:
        i = len(personas)
        id_sint = f"{PREFIJO_PERSONA}{i + 1:06d}"
        tel = int(rng.integers(0, 9_999_999))
        personas.append({"id": protege(sal, id_sint), "id_sint": id_sint, "nombre": "SINT " + nombre_sintetico(rng),
                         "municipio": municipio, "comuna": comuna, "tel": protege(sal, f"tel:sintb:{tel:07d}"),
                         "jefe": jefe, "dueno": dueno, "cond": cond, "n_hog": n_hog, "sexo": sexo, "etnia": etnia})
        return i

    def agrega(persona: int, programa: str, monto: float, fecha: str, canal: str, municipio: str, comuna: str,
               esperado: float | None, base: str, n_giro=None, meses=None) -> str:
        aid = f"{PREFIJO_AYUDA}{len(ayudas) + 1:06d}"
        ayudas.append((aid, personas[persona]["id"], entidad_de[programa], programa, float(monto), "transferencia", fecha,
                       "sintetico", FUENTE_ID, "reportada", "PAGADO", municipio, comuna, 0, None, canal))
        anexos.append((aid, 1, canal, n_giro, meses, None, esperado, base))
        return aid

    for ciudad, divipola in DIVIPOLA.items():
        rud = con.execute("""SELECT * FROM rud_municipio WHERE divipola = ? ORDER BY fecha_corte DESC LIMIT 1""",
                          (divipola,)).fetchone()
        if not rud:
            sys.exit(f"No está el RUD de {ciudad}: corre antes p08_rud_cenu.py")
        cenu = proporciones(con, divipola)
        comunas = [str(c) for c in range(1, COMUNAS[ciudad] + 1)]
        peso_comuna = rng.dirichlet(np.full(len(comunas), 2.0))
        sortea_comuna = lambda n: np.array(comunas, dtype=object)[rng.choice(len(comunas), size=n, p=peso_comuna)]

        # ---- hogares con vivienda destruida o no habitable (RUD del municipio)
        n_hog = int(rud["viv_destruidas"] + rud["viv_nohabitables"])
        cond = np.array(["destruida"] * int(rud["viv_destruidas"]) + ["no_habitable"] * int(rud["viv_nohabitables"]), dtype=object)
        rng.shuffle(cond)
        tam = max(1.0, rud["personas"] / rud["familias"])
        com_h = sortea_comuna(n_hog)
        hogares = [nueva_persona(ciudad, com_h[h], 1, 0, cond[h], int(1 + rng.poisson(tam - 1))) for h in range(n_hog)]

        # ---- negocios afectados (CENU del municipio × tasa de afectación supuesta)
        n_up = int(round(cenu["unidades"] * TASA_AFECTACION))
        tipo = sorteo(rng, cenu["tipo"], n_up)
        sector = sorteo(rng, cenu["sector"], n_up)
        mujer = rng.random(n_up) < cenu["mujer"]
        u_etnia = rng.random(n_up)
        sin_rut = rng.random(n_up) < cenu["sin_rut"]
        sin_cam = rng.random(n_up) < cenu["sin_camara"]
        com_u = sortea_comuna(n_up)
        ups = []
        for u in range(n_up):
            sexo = "mujer" if mujer[u] else "hombre"
            etnia = ("negro_afro" if u_etnia[u] < cenu["etnia"]["negro_afro"]
                     else "indigena" if u_etnia[u] < sum(cenu["etnia"].values()) else "ninguno")
            if rng.random() < P_DUENO_ES_JEFE_HOGAR and hogares:
                p = int(hogares[int(rng.integers(len(hogares)))])
                personas[p].update(dueno=1, sexo=sexo, etnia=etnia)
                comuna = personas[p]["comuna"] if tipo[u] == "vivienda_con_actividad" else com_u[u]
            else:
                comuna = com_u[u]
                p = nueva_persona(ciudad, comuna, 0, 1, sexo=sexo, etnia=etnia)
            uid = f"{PREFIJO_UP}{len(unidades) + 1:05d}"
            informal = 1 if sin_rut[u] else 0
            unidades.append(((uid, personas[p]["id"], ciudad, comuna, sector[u], None if tipo[u] == "movil" else informal,
                              tipo[u], "afectada_sin_nivel", FUENTE_ID),
                             (uid, {"fijo": 1, "semifijo": 2, "vivienda_con_actividad": 3, "movil": 6}[tipo[u]],
                              "no" if sin_rut[u] else "si", "no" if sin_cam[u] else "si", 1, 0)))
            ups.append((p, comuna, tipo[u], informal))

        ids_por_programa = defaultdict(list)

        # ---- arriendo UNGRD
        pagados = rng.choice(len(hogares), size=int(round(P_ARRIENDO_PAGADO * len(hogares))), replace=False)
        for h in pagados:
            p = hogares[int(h)]
            canal = sorteo(rng, CANALES_ARRIENDO, 1)[0]
            n_meses = int(sorteo(rng, MESES_ARRIENDO, 1)[0])
            inicio = int(rng.integers(0, 40))
            for g in range(n_meses):
                dia = min((ARRIENDO_HASTA - ARRIENDO_DESDE).days, inicio + 30 * g + int(rng.integers(0, 6)))
                monto = float(MENSUALIDAD)
                distinto = rng.random() < TASA_MONTO_DISTINTO
                if distinto:
                    monto = float(round(MENSUALIDAD * float(rng.choice([0.5, 0.8, 0.9])), -3))
                aid = agrega(p, ARRIENDO, monto, (ARRIENDO_DESDE + timedelta(days=dia)).isoformat(), canal, ciudad,
                             personas[p]["comuna"], float(MENSUALIDAD), "res_ungrd_0765(mensualidad)+supuesto",
                             n_giro=g + 1, meses=1)
                ids_por_programa[ARRIENDO].append((aid, monto))
                if distinto:
                    verdad.append(("monto_distinto", personas[p]["id"], None, aid, float(MENSUALIDAD), monto,
                                   "giro de arriendo reportado por menos de lo anunciado"))

        # ---- programas de la ciudad
        for prog, quien, parte, tope, fijo in PROGRAMAS[ciudad]:
            if quien == "hogar":
                total = float(anunciado[prog] or 0) * parte
                n = int(min(len(hogares), total // fijo))
                elegidos = [(hogares[int(h)], personas[hogares[int(h)]]["comuna"])
                            for h in rng.choice(len(hogares), size=n, replace=False)]
                montos = np.full(n, float(fijo))
                base = "monto_anunciado_programa+supuesto"
            else:
                pool = [i for i, x in enumerate(ups) if quien == "negocio" or x[3] == 1 or x[2] == "movil"]
                if fijo is not None:
                    n = min(len(pool), N_INFORMALES_PEREIRA)
                    montos = np.full(n, float(fijo))
                    base = "supuesto"
                else:
                    total = float(anunciado[prog]) * parte
                    n = min(len(pool), int(total / (0.6 * tope)))
                    montos = repartir_con_tope(rng, round(total), n, tope)
                    base = "monto_anunciado_programa+supuesto"
                elegidos = [(ups[pool[int(i)]][0], ups[pool[int(i)]][1]) for i in rng.choice(len(pool), size=n, replace=False)]
            fs = fechas(rng, NEGOCIOS_DESDE, NEGOCIOS_HASTA, len(elegidos))
            for (p, comuna), m, f in zip(elegidos, montos, fs):
                canal = sorteo(rng, CANALES_NEGOCIOS, 1)[0]
                aid = agrega(p, prog, float(m), f, canal, ciudad, comuna, float(fijo) if fijo else None, base)
                ids_por_programa[prog].append((aid, float(m)))

        # ---- cohorte de confirmación: arriendo y programas de la ciudad, en proporción a sus ayudas
        candidatas = [x for xs in ids_por_programa.values() for x in xs]
        tipos, probs = list(VERDAD_RESPUESTA), list(VERDAD_RESPUESTA.values())
        n_coh = min(COHORTE[ciudad], len(candidatas))
        for i in rng.choice(len(candidatas), size=n_coh, replace=False):
            aid, monto = candidatas[int(i)]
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
                recibido = float(max(round(recibido, -3), 0))
            else:
                recibido = 0.0 if t == "nada" else None
            solicitudes.append((aid, 1, t, monto, recibido))

        resumen[ciudad] = {"hogares": n_hog, "negocios": n_up, "ayudas": sum(len(v) for v in ids_por_programa.values()),
                           "por_programa": {k: len(v) for k, v in ids_por_programa.items()}, "cohorte": n_coh}
        parametros += [(f"p12b_{ciudad.lower()}_hogares_rud", n_hog, "cifra_publica",
                        f"RUD oficial UNGRD, {ciudad}: viviendas destruidas + no habitables, corte {rud['fecha_corte']}"),
                       (f"p12b_{ciudad.lower()}_unidades_cenu", cenu["unidades"], "cifra_publica", f"CENU 2024 DANE, {ciudad}"),
                       (f"p12b_{ciudad.lower()}_negocios_afectados", n_up, "supuesto", "CENU × tasa de afectación de Cali")]

    parametros += [("p12b_semilla", SEMILLA, "derivado", "generador numpy default_rng"),
                   ("p12b_tasa_afectacion", round(TASA_AFECTACION, 4), "supuesto", "censo de afectación de Cali / CENU de Cali"),
                   ("p12b_p_arriendo_pagado", P_ARRIENDO_PAGADO, "supuesto", ""),
                   ("p12b_comunas", str(COMUNAS), "supuesto", "número de comunas urbanas; nombres no asignados"),
                   ("p12b_verdad_respuesta", str(VERDAD_RESPUESTA), "supuesto", "casos que cuadran y que no, para la demo"),
                   ("p12b_tasa_sin_respuesta", TASA_SIN_RESPUESTA, "supuesto", "")]

    # ------------------------------------------------------------ escribir
    lotes(con, "INSERT INTO beneficiarios (id_protegido, nombre_normalizado, municipio, comuna, telefono_hash) VALUES (?,?,?,?,?)",
          [(p["id"], p["nombre"], p["municipio"], p["comuna"], p["tel"]) for p in personas])
    lotes(con, "INSERT INTO sint_beneficiarios VALUES (?,?,?,?,?,?,?,?,1)",
          [(p["id"], p["id_sint"], p["jefe"], p["dueno"], p["cond"], p["n_hog"], p["sexo"], p["etnia"]) for p in personas])
    lotes(con, "INSERT INTO unidades_productivas VALUES (?,?,?,?,?,?,?,?,?)", [u[0] for u in unidades])
    lotes(con, "INSERT INTO sint_unidades VALUES (?,?,?,?,?,?)", [u[1] for u in unidades])
    lotes(con, "INSERT INTO ayudas (id, id_protegido, entidad_id, programa_id, monto, tipo, fecha, fuente, fuente_id, "
               "estado, estado_fuente, municipio, comuna, es_agregada, n_beneficiarios, canal, divipola) "
               "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)", [(*a, DIVIPOLA[a[11]]) for a in ayudas])
    completar_departamento(con)
    lotes(con, "INSERT INTO sint_ayudas VALUES (?,?,?,?,?,?,?,?)", anexos)
    lotes(con, "INSERT INTO sint_verdad (caso, id_protegido, id_protegido_b, ayuda_id, valor_esperado, valor_real, detalle) "
               "VALUES (?,?,?,?,?,?,?)", verdad)
    lotes(con, "INSERT INTO sint_solicitudes VALUES (?,?,?,?,?)", solicitudes)
    lotes(con, "INSERT OR REPLACE INTO sint_parametros VALUES (?,?,?,?)", [(a, str(b), c, d) for a, b, c, d in parametros])

    print(f"Personas sintéticas: {len(personas):,} | negocios: {len(unidades):,} | ayudas: {len(ayudas):,} | "
          f"${sum(a[4] for a in ayudas):,.0f}")
    for c, r in resumen.items():
        print(f"  {c}: {r}")
    respondidas = [s for s in solicitudes if s[1]]
    print(f"Solicitudes de confirmación: {len(solicitudes)} ({len(respondidas)} con respuesta); verdad: "
          f"{dict(sorted((t, sum(1 for s in respondidas if s[2] == t)) for t in VERDAD_RESPUESTA))}")


if __name__ == "__main__":
    main()
