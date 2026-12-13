"""
Paso 13. Confirmaciones por WhatsApp: mensajes SINTÉTICOS con verdad conocida, clasificados con Jev.

Para cada solicitud de confirmación que p12 marcó como respondida (sint_solicitudes) se escribe un mensaje
en español coloquial que dice lo que de verdad pasó con ese pago: recibió todo, recibió menos, no recibió,
no es la persona, o pregunta / otra cosa; con o sin monto, con montos escritos de muchas formas.

Después se lee cada mensaje como lo haría el sistema:
  1. el código busca en el texto todos los montos posibles (cifras, «800 mil», «millón cincuenta», «500 lucas»);
  2. Jev responde dos preguntas tipadas: el tipo de respuesta (Choice) y cuál de esos montos es lo que la
     persona dice que recibió, o «ninguno» (Choice);
  3. sólo se actúa si la probabilidad de la opción elegida es >= 0.7; si no, queda 'dudoso'.

Salidas:
  confirmaciones_msg     texto, verdad, respuesta de Jev y probabilidad, por mensaje
  confirmaciones         las que quedaron en todo / menos / nada (y `ayudas.estado` pasa a confirmada / en_disputa)
  confirmaciones_eval    matriz de confusión verdad x clasificación
  datos/salidas/benef_confirmaciones.csv   exactitud por tipo (agregado, n >= 5)

Idempotente: borra sus filas y las vuelve a crear; las respuestas de Jev salen de la caché.

    python piloto_cali/p13_confirmaciones.py [--concurrencia 8] [--limite N]
"""

from __future__ import annotations

import argparse
import asyncio
import csv
import json
import re
import sys
import unicodedata
from collections import Counter
from datetime import date, timedelta

import numpy as np

from comun import SALIDAS, ahora, conectar, consola_utf8
import jev

# ================================================================== PARÁMETROS
SEMILLA = 20260813
VERSION = "benef-p13-v2"
UMBRAL = 0.7
FUENTE_ID = "sintetico_p12"
K_MIN = 5
P_MONTO = {"todo": 0.40, "menos": 0.75, "nada": 0.15, "otro": 0.15, "no_es_la_persona": 0.0}   # mensajes que nombran un monto
P_SIN_TILDES, P_MINUSCULAS, P_ERRATAS = 0.5, 0.6, 0.35
TIPOS = ["todo", "menos", "nada", "no_es_la_persona", "otro"]
ESTADO = {"todo": "confirmada", "menos": "en_disputa", "nada": "en_disputa"}

CRITERIOS_TIPO = {
    "todo": "Dice que recibió el apoyo completo, o confirma sin reparos que le llegó (cobrar, reclamar o retirar cuenta "
            "como recibir). Si nombra el monto redondeado («un millón cincuenta» por 1.050.543) sigue siendo completo.",
    "menos": "Dice que recibió algo, pero menos de lo registrado: incompleto, con descuento o comisión, o le falta una "
             "parte. Una diferencia de redondeo al hablar no cuenta como menos.",
    "nada": "Dice que no ha recibido nada de ese apoyo.",
    "no_es_la_persona": "Quien contesta dice que no es la persona buscada, que el número está equivocado o que no tiene "
                        "nada que ver con ese apoyo.",
    "otro": "No dice si recibió o no: hace una pregunta, pide un trámite, saluda o habla de otra cosa.",
}

# ================================================================== plantillas
# {m} monto registrado tal como lo diría la persona · {r} lo que dice que recibió · {f} lo que dice que le falta · {op} operador
SALUDOS = ["", "", "", "Buenas. ", "Buenos días, ", "Hola, ", "Buenas tardes ", "Buen día. ", "Hola buenas, ", "Qué más, "]
CIERRES = ["", "", "", " Gracias.", " gracias", " Dios los bendiga", " Muchas gracias", " Quedo atenta", " Bendiciones",
           " Feliz día", " 🙏"]

PLANTILLAS = {
    "todo": {
        False: ["Sí señor, me llegó completo.", "Sí, ya recibí la plata completa.", "Todo bien, me llegó todo.",
                "Listo, ya lo cobré en {op}, completico.", "Confirmo que recibí el giro completo.",
                "Sisas, todo completo.", "Sí me llegó todo, gracias a Dios.", "Ya me llegó a {op}, completo.",
                "Afirmativo, ya reclamé y estaba completo.", "Sí señora, ya lo retiré y estaba toda la plata.",
                "Recibido, todo en orden.", "Sí, ayer fui a {op} y me pagaron lo que era.",
                "Ya me pagaron, no me faltó nada.", "Claro que sí, recibí el auxilio completo.",
                "Sí lo recibí, sin problema."],
        True: ["Sí recibí los {m}.", "Sí me consignaron los {m} completos.", "Ya reclamé, {m}. Dios les pague.",
               "Afirmativo, cobré {m} en {op}.", "Me llegaron {m}, completo.", "Sí, me dieron los {m} que decían.",
               "Listo, retiré {m} en {op}, todo bien.", "Confirmado, {m} recibidos.",
               "Sí señor, los {m} me llegaron completicos.", "Ya cobré, fueron {m}, lo que era."],
    },
    "menos": {
        False: ["No me llegó completo.", "Me llegó menos de lo que decían.", "Recibí pero no fue todo, ¿y el resto qué?",
                "Me faltaron {f}.", "Llegó incompleto, me quedaron debiendo {f}.",
                "Sí me pagaron pero me descontaron una parte.", "En {op} me cobraron comisión y no me dieron todo.",
                "Me dieron una parte no más.", "Cobré, pero faltó plata."],
        True: ["Me llegó fue {r} no más.", "No me llegó completo, solo me dieron {r}.", "Solo recibí {r}, faltó plata.",
               "Me dijeron {m} y me entregaron {r}.", "Me descontaron, llegaron {r}.", "Incompleto. Solo {r}.",
               "En {op} me cobraron comisión y me dieron {r}.", "A mí me pagaron {r}, no los {m} que dice ahí.",
               "Recibí {r}. Me faltan {f}.", "Eran {m} y solo me salieron {r} en {op}.",
               "Me llegaron {r}, ¿y lo demás cuándo?", "No fue todo: {r} de los {m}."],
    },
    "nada": {
        False: ["No me ha llegado nada.", "A mí no me han dado ni un peso.", "No señor, no he recibido nada.",
                "Nada, fui a {op} y dicen que no hay giro a mi nombre.", "Todavía nada.", "No, nada que me llega eso.",
                "Fui tres veces a {op} y nada.", "No me han pagado.", "No he recibido ningún auxilio.",
                "Eso no me ha llegado, sigo esperando.", "Negativo, a mí no me ha llegado ninguna plata.",
                "No. En {op} me dicen que no aparezco.", "Yo no he cobrado nada de eso."],
        True: ["Eso es mentira, yo no he recibido esos {m}.", "A mí no me han llegado los {m}, nada.",
               "No señor, de esos {m} no he visto un peso.", "¿Cuáles {m}? A mí no me ha llegado nada.",
               "Dicen que me giraron {m} pero en {op} no hay nada a mi nombre."],
    },
    "no_es_la_persona": {
        False: ["Número equivocado.", "Yo no soy esa persona.", "Aquí no vive nadie con ese nombre.",
                "Este celular ya no es de esa señora.", "Se equivocó de número, yo no pedí ningún subsidio.",
                "No sé de qué me habla, yo no soy damnificado.", "¿Quién es? No conozco a esa persona.",
                "Ese no soy yo, este número es nuevo.", "Equivocado, no tengo nada que ver con eso.",
                "Yo no me he inscrito en nada, creo que tienen mal el número.",
                "Este teléfono es de una empresa, no de esa persona."],
        True: [],
    },
    "otro": {
        False: ["¿Cuándo pagan el segundo giro?", "Buenas, ¿dónde puedo reclamar?",
                "¿Y para los que no hemos salido en la lista qué?", "Necesito actualizar mi número de cédula, ¿cómo hago?",
                "Ok.", "¿Quién me escribe?", "¿Cómo hago para inscribirme en el RUD?", "Me pueden llamar por favor.",
                "¿A qué hora atienden en el punto de {op}?", "¿Y lo del mercado cuándo lo entregan?",
                "¿Eso es para todos los del barrio?", "Mi vecina también necesita, ¿dónde se anota?",
                "¿Hasta cuándo hay plazo para reclamar?", "Estoy en el trabajo, ahora no puedo contestar."],
        True: ["¿Los {m} son cada mes?", "¿Cuánto es lo que dan? ¿Sí son {m}?", "¿Los {m} los pagan en {op} o en el banco?",
               "¿Con la cédula no más puedo reclamar los {m}?"],
    },
}
OPERADORES = {"MOVII": ["Movii", "movi", "la app de Movii", "MOVII"],
              "SUPERGIROS": ["Supergiros", "super giros", "el Gane", "SuperGiros"],
              "DAVIPLATA": ["Daviplata", "davi plata", "el Daviplata", "DaviPlata"],      # programas de negocios (p12b)
              "NEQUI": ["Nequi", "nequi", "la app de Nequi", "NEQUI"]}
ERRATAS = [("recibí", "resiví"), ("recibí", "recibi"), ("llegó", "yegó"), ("que ", "q "), ("porque", "xq"), ("también", "tambn"),
           ("nada", "nd"), ("plata", "plta"), ("completo", "conpleto"), ("pagaron", "pagaro"), ("señor", "sr"),
           ("gracias", "grasias"), ("todavía", "todabia"), ("hay", "ay")]

# ================================================================== montos: escribirlos y encontrarlos
UNIDADES = {"un": 1, "uno": 1, "una": 1, "dos": 2, "tres": 3, "cuatro": 4, "cinco": 5, "seis": 6, "siete": 7, "ocho": 8,
            "nueve": 9, "diez": 10, "once": 11, "doce": 12, "trece": 13, "catorce": 14, "quince": 15, "dieciseis": 16,
            "diecisiete": 17, "dieciocho": 18, "diecinueve": 19, "veinte": 20, "veintiun": 21, "veintiuno": 21,
            "veintidos": 22, "veintitres": 23, "veinticuatro": 24, "veinticinco": 25, "veintiseis": 26, "veintisiete": 27,
            "veintiocho": 28, "veintinueve": 29, "treinta": 30, "cuarenta": 40, "cincuenta": 50, "sesenta": 60,
            "setenta": 70, "ochenta": 80, "noventa": 90, "cien": 100, "ciento": 100, "doscientos": 200,
            "trescientos": 300, "cuatrocientos": 400, "quinientos": 500, "seiscientos": 600, "setecientos": 700,
            "ochocientos": 800, "novecientos": 900}
MIL = {"mil", "lucas", "luca", "luquitas", "k"}
MILLON = {"millon", "millones", "palo", "palos"}
_DEC = ["", "", "veinti", "treinta", "cuarenta", "cincuenta", "sesenta", "setenta", "ochenta", "noventa"]
_UNI = ["", "un", "dos", "tres", "cuatro", "cinco", "seis", "siete", "ocho", "nueve", "diez", "once", "doce", "trece",
        "catorce", "quince", "dieciséis", "diecisiete", "dieciocho", "diecinueve", "veinte"]
_CEN = ["", "ciento", "doscientos", "trescientos", "cuatrocientos", "quinientos", "seiscientos", "setecientos",
        "ochocientos", "novecientos"]
_VEINTI = {1: "veintiún", 2: "veintidós", 3: "veintitrés", 6: "veintiséis"}


def bajo_mil(n: int) -> str:
    if n == 100:
        return "cien"
    c, r = divmod(n, 100)
    partes = [_CEN[c]] if c else []
    if r <= 20:
        if r:
            partes.append(_UNI[r])
    elif r < 30:
        partes.append(_VEINTI.get(r - 20, "veinti" + _UNI[r - 20]))
    else:
        d, u = divmod(r, 10)
        partes.append(_DEC[d] + (f" y {_UNI[u]}" if u else ""))
    return " ".join(partes)


def en_palabras(n: int, corto: bool = False) -> str:
    """Miles redondos en palabras: 1.050.000 -> «un millón cincuenta mil» (o «un millón cincuenta» si corto)."""
    mill, miles = n // 1_000_000, (n % 1_000_000) // 1000
    partes = []
    if mill:
        partes.append("un millón" if mill == 1 else f"{bajo_mil(mill)} millones")
    if miles:
        partes.append(("mil" if miles == 1 and not mill else bajo_mil(miles)) +
                      ("" if (corto and mill) or (miles == 1 and not mill) else " mil"))
    return " ".join(partes)


def puntos(n: int) -> str:
    return f"{n:,}".replace(",", ".")


def decir_monto(rng, valor: float, exacto_ok: bool = True) -> tuple[str, int]:
    """Una forma de escribir el monto y el valor que esa forma dice (las formas habladas redondean)."""
    v = int(round(valor))
    redondo = v if v % 1000 == 0 else (v // 10_000) * 10_000
    formas = []
    if exacto_ok:
        formas += [(puntos(v), v), ("$" + puntos(v), v), (str(v), v), ("$ " + puntos(v) + " pesos", v)]
        if v >= 1_000_000:
            formas.append((f"{v // 1_000_000}'" + f"{v % 1_000_000:07,}".replace(",", "."), v))
    mill, miles = redondo // 1_000_000, (redondo % 1_000_000) // 1000
    if mill and miles:
        formas += [(f"{mill} {'millón' if mill == 1 else 'millones'} {miles} mil", redondo), (en_palabras(redondo), redondo)]
        if miles >= 20:                                              # «millón cincuenta», «2 millones 100»
            formas += [(f"{mill} {'millón' if mill == 1 else 'millones'} {miles}", redondo),
                       (en_palabras(redondo, corto=True), redondo)]
    elif mill:
        formas += [(f"{mill} {'millón' if mill == 1 else 'millones'}", redondo), (en_palabras(redondo), redondo),
                   (f"{mill} {'palo' if mill == 1 else 'palos'}", redondo)]
    elif miles:
        formas += [(f"{miles} mil", redondo), (f"{miles}mil", redondo), (f"{miles} lucas", redondo), (f"{miles}k", redondo),
                   (en_palabras(redondo), redondo), (puntos(redondo), redondo), ("$" + puntos(redondo), redondo)]
    return formas[int(rng.integers(len(formas)))]


def sin_tildes(s: str) -> str:
    return "".join(c for c in unicodedata.normalize("NFD", s) if unicodedata.category(c) != "Mn" or c == "̃") \
        .replace("ñ", "ñ").replace("Ñ", "Ñ")


RX_TOKEN = re.compile(r"\d[\d.,'’]*\d|\d|[a-zñ]+")
RX_MILES = re.compile(r"^\d{1,3}([.,'’]\d{3})+$")


def numero(tok: str) -> float | None:
    if RX_MILES.match(tok):
        return float(re.sub(r"\D", "", tok))
    if re.fullmatch(r"\d+", tok):
        return float(tok)
    if re.fullmatch(r"\d+[.,]\d{1,2}", tok):
        return float(tok.replace(",", "."))
    return None


def montos_en(texto: str) -> dict:
    """Todos los montos que el texto podría estar diciendo. {llave: (valor, fragmento)}"""
    t = sin_tildes(texto.lower()).replace("ñ", "n")          # mismo largo que el texto: las posiciones sirven
    toks = [(m.group(), m.start(), m.end()) for m in RX_TOKEN.finditer(t)]
    cands, vistos = {}, set()
    i = 0
    while i < len(toks):
        total, actual, hay_num, hay_mil, hay_millon, tras_millon = 0.0, 0.0, False, False, False, False
        j = i
        while j < len(toks):
            w = toks[j][0]
            n = numero(w)
            if n is not None:
                if hay_num and actual and n >= 1000:           # dos cifras seguidas: son montos distintos
                    break
                actual += n
                hay_num = True
            elif w in UNIDADES:
                actual += UNIDADES[w]
                hay_num = True
            elif w in MIL and (hay_num or w == "mil"):
                total += (actual or 1) * 1000
                actual, hay_mil, tras_millon = 0.0, True, False
            elif w in MILLON and hay_num:
                total += (actual or 1) * 1_000_000
                actual, hay_millon, tras_millon = 0.0, True, True
            elif w == "medio" and j + 1 < len(toks) and toks[j + 1][0] in MILLON:
                total += 500_000
                hay_num = hay_millon = True
                j += 1
            elif w == "y" and hay_num and j + 1 < len(toks) and (toks[j + 1][0] in UNIDADES or numero(toks[j + 1][0]) is not None):
                pass
            else:
                break
            j += 1
        if j == i:
            i += 1
            continue
        if actual:
            total += actual * 1000 if (tras_millon and actual < 1000) else actual   # «millón cincuenta» = 1.050.000
        if total >= 10_000 and total not in vistos:
            vistos.add(total)
            ini, fin = toks[i][1], toks[j - 1][2]
            cands[f"m{len(cands) + 1}"] = (float(total), " ".join(texto[max(0, ini - 30):fin + 15].split()))
        i = j
    return cands


# ================================================================== generación de mensajes


def ensuciar(rng, texto: str) -> str:
    if rng.random() < P_ERRATAS:
        a, b = ERRATAS[int(rng.integers(len(ERRATAS)))]
        texto = texto.replace(a, b)
    if rng.random() < P_SIN_TILDES:
        texto = sin_tildes(texto).replace("¿", "").replace("¡", "")
    if rng.random() < P_MINUSCULAS:
        texto = texto.lower()
    if rng.random() < 0.3:
        texto = texto.rstrip(".")
    return texto


def escribir(rng, sol: dict) -> dict:
    tipo, registrado, recibido = sol["verdad_tipo"], sol["monto_registrado"], sol["verdad_monto_recibido"]
    con_monto = bool(PLANTILLAS[tipo][True]) and rng.random() < P_MONTO[tipo]
    opciones = PLANTILLAS[tipo][con_monto]
    k = int(rng.integers(len(opciones)))
    plantilla = opciones[k]
    m_txt, _ = decir_monto(rng, registrado)
    verdad_monto = None
    r_txt = f_txt = ""
    if tipo == "todo" and con_monto:
        m_txt, verdad_monto = decir_monto(rng, registrado)
    if tipo == "menos":
        r_txt, dicho = decir_monto(rng, recibido)
        f_txt, _ = decir_monto(rng, registrado - recibido, exacto_ok=False)
        if "{r}" in plantilla:
            verdad_monto = dicho
    cuerpo = plantilla.format(m=m_txt, r=r_txt, f=f_txt, op=OPERADORES[sol["operador"]][int(rng.integers(4))])
    texto = SALUDOS[int(rng.integers(len(SALUDOS)))] + cuerpo + CIERRES[int(rng.integers(len(CIERRES)))]
    return {"texto": ensuciar(rng, texto), "plantilla": f"{tipo}/{'monto' if con_monto else 'sin_monto'}/{k}",
            "verdad_monto": float(verdad_monto) if verdad_monto is not None else None}


# ================================================================== Jev


def preguntas(cands: dict) -> dict:
    q = {"tipo": {
        "type": "choice", "criteria": CRITERIOS_TIPO,
        "instructions": "Respuesta por WhatsApp (español coloquial de Colombia) de una persona a la que se le preguntó si "
                        "recibió el apoyo económico que la entidad registra a su nombre por `monto_registrado` pesos, "
                        "pagado por `operador`. ¿Qué dice el `mensaje`?"}}
    if cands:
        crit = {k: f"$ {v:,.0f} — «{c}»" for k, (v, c) in cands.items()}
        crit["ninguno"] = ("El mensaje no dice cuánto recibió, o ninguno de estos montos es plata recibida "
                           "(es lo prometido, lo que falta, lo que no llegó o una pregunta).")
        q["monto"] = {
            "type": "choice", "criteria": crit,
            "instructions": "¿Cuál de estos montos es la plata que la persona dice que SÍ recibió (cobró, reclamó, retiró, "
                            "le pagaron o le llegó)? No vale el monto que le prometieron o que figura en el registro si "
                            "dice que no le llegó, ni lo que dice que le falta o le descontaron."}
    return q


async def clasificar(mensajes: list[dict], concurrencia: int) -> Counter:
    cache = jev.abrir_cache()
    sem = asyncio.Semaphore(concurrencia)
    stats = Counter()
    async with jev.cliente() as cli:
        async def uno(m):
            estado = {"mensaje": m["texto"], "monto_registrado": round(m["monto_registrado"]), "operador": m["operador"]}
            try:
                resp, de_cache = await jev.preguntar(cli, sem, cache, estado, preguntas(m["candidatos"]),
                                                     ref=f"benef:p13:{m['id']}", version=VERSION)
            except Exception as e:
                stats["error"] += 1
                print(f"  ! {m['id']}: {str(e)[:160]}", flush=True)
                m["resp"] = None
                return
            m["resp"] = resp
            if de_cache:
                stats["cache"] += 1
            else:
                u = resp.get("usage", {})
                stats["llamadas"] += 1
                stats["tokens_in"] += u.get("input_tokens", 0)
                stats["tokens_out"] += u.get("output_tokens", 0)
        await asyncio.gather(*(uno(m) for m in mensajes))
    return stats


def leer(m: dict) -> None:
    a = ((m["resp"] or {}).get("answers") or {})
    t = a.get("tipo")
    m["jev_tipo"] = t["choice"] if t else None
    m["jev_tipo_prob"] = t["probabilities"][t["choice"]] if t else None
    m["jev_tipo_probs"] = t["probabilities"] if t else None
    m["tipo_final"] = (m["jev_tipo"] if m["jev_tipo_prob"] >= UMBRAL else "dudoso") if t else "sin_respuesta"
    mo = a.get("monto")
    m["jev_monto_opcion"] = mo["choice"] if mo else None
    m["jev_monto_prob"] = mo["probabilities"][mo["choice"]] if mo else None
    m["monto_final"] = None
    if mo and mo["choice"] != "ninguno" and m["jev_monto_prob"] >= UMBRAL:
        m["monto_final"] = m["candidatos"][mo["choice"]][0]
    m["acierto_tipo"] = int(m["tipo_final"] == m["verdad_tipo"])
    m["acierto_monto"] = int(m["monto_final"] == m["verdad_monto"])


# ================================================================== principal


def main() -> None:
    consola_utf8()
    ap = argparse.ArgumentParser()
    ap.add_argument("--concurrencia", type=int, default=8)
    ap.add_argument("--limite", type=int, default=0, help="sólo los primeros N mensajes (prueba)")
    args = ap.parse_args()
    if not jev.hay_llave():
        sys.exit("Falta TYPESAFE_API_KEY (../.env)")
    rng = np.random.default_rng(SEMILLA)
    con = conectar()
    sols = [dict(r) for r in con.execute(
        """SELECT s.ayuda_id, s.verdad_tipo, s.monto_registrado, s.verdad_monto_recibido, a.fecha, x.operador
           FROM sint_solicitudes s JOIN ayudas a ON a.id = s.ayuda_id JOIN sint_ayudas x ON x.ayuda_id = s.ayuda_id
           WHERE s.responde = 1 ORDER BY s.ayuda_id""")]
    con.commit()
    if not sols:
        sys.exit("No hay solicitudes respondidas en sint_solicitudes: corre antes p12_sinteticos.py")

    mensajes = []
    for i, sol in enumerate(sols):
        m = {"id": f"msg_{i + 1:04d}", **sol, **escribir(rng, sol)}
        m["candidatos"] = montos_en(m["texto"])
        m["fecha_respuesta"] = (date.fromisoformat(sol["fecha"]) + timedelta(days=int(rng.integers(1, 11)))).isoformat()
        mensajes.append(m)
    if args.limite:
        mensajes = mensajes[: args.limite]
    con_monto = [m for m in mensajes if m["verdad_monto"] is not None]
    hallado = sum(1 for m in con_monto if any(v == m["verdad_monto"] for v, _ in m["candidatos"].values()))
    print(f"Mensajes: {len(mensajes)} | verdad: {dict(Counter(m['verdad_tipo'] for m in mensajes))}")
    print(f"Dicen cuánto recibieron: {len(con_monto)}; el código encuentra ese monto entre sus candidatos en {hallado} "
          f"({hallado / max(1, len(con_monto)):.1%}). Mensajes con algún candidato: {sum(1 for m in mensajes if m['candidatos'])}")

    stats = asyncio.run(clasificar(mensajes, args.concurrencia))
    for m in mensajes:
        leer(m)

    # ------------------------------------------------------------ escribir
    mias = "SELECT id FROM ayudas WHERE fuente_id = ?"
    con.execute(f"DELETE FROM confirmaciones WHERE ayuda_id IN ({mias})", (FUENTE_ID,))
    con.execute("DELETE FROM confirmaciones_msg")
    con.execute("DELETE FROM confirmaciones_eval")
    con.execute("UPDATE ayudas SET estado = 'reportada' WHERE fuente_id = ? AND estado <> 'reportada'", (FUENTE_ID,))
    con.commit()
    for n, m in enumerate(mensajes, 1):
        conf_id = None
        if m["tipo_final"] in ESTADO:
            conf_id = con.execute(
                "INSERT INTO confirmaciones (ayuda_id, canal, respuesta, monto_reportado, fecha) VALUES (?,?,?,?,?)",
                (m["ayuda_id"], "whatsapp", m["tipo_final"], m["monto_final"], m["fecha_respuesta"])).lastrowid
            con.execute("UPDATE ayudas SET estado = ? WHERE id = ?", (ESTADO[m["tipo_final"]], m["ayuda_id"]))
        con.execute(
            "INSERT INTO confirmaciones_msg VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (m["id"], m["ayuda_id"], conf_id, m["texto"], m["plantilla"], m["monto_registrado"], m["verdad_tipo"],
             m["verdad_monto"], json.dumps({k: v for k, (v, _) in m["candidatos"].items()}) if m["candidatos"] else None,
             m["jev_tipo"], m["jev_tipo_prob"], json.dumps(m["jev_tipo_probs"]) if m["jev_tipo_probs"] else None,
             m["tipo_final"], m["jev_monto_opcion"], m["jev_monto_prob"], m["monto_final"],
             m["acierto_tipo"], m["acierto_monto"], VERSION, ahora()))
        if n % 100 == 0:
            con.commit()
    matriz = Counter((m["verdad_tipo"], m["tipo_final"]) for m in mensajes)
    con.executemany("INSERT INTO confirmaciones_eval VALUES (?,?,?)", [(v, t, n) for (v, t), n in matriz.items()])
    con.commit()

    # ------------------------------------------------------------ evaluación
    n = len(mensajes)
    decididos = [m for m in mensajes if m["tipo_final"] not in ("dudoso", "sin_respuesta")]
    print(f"\nJev: {dict(stats)}")
    print(f"Tipo de respuesta: exactitud {sum(m['acierto_tipo'] for m in mensajes) / n:.1%} sobre {n} "
          f"(un 'dudoso' cuenta como fallo). Decididos con p >= {UMBRAL}: {len(decididos)} ({len(decididos) / n:.1%}), "
          f"acierto entre ellos {sum(m['acierto_tipo'] for m in decididos) / max(1, len(decididos)):.1%}. "
          f"Sin umbral: {sum(m['jev_tipo'] == m['verdad_tipo'] for m in mensajes) / n:.1%}")
    cols = TIPOS + ["dudoso"] + (["sin_respuesta"] if stats["error"] else [])
    print("\nMatriz de confusión (filas = verdad, columnas = clasificación):")
    print(f"{'':18s}" + "".join(f"{c[:9]:>10s}" for c in cols) + f"{'total':>8s}")
    for v in TIPOS:
        fila = [matriz.get((v, c), 0) for c in cols]
        print(f"{v:18s}" + "".join(f"{x:10d}" for x in fila) + f"{sum(fila):8d}")
    sin_monto = [m for m in mensajes if m["verdad_monto"] is None]
    print(f"\nMonto recibido: de {len(con_monto)} mensajes que lo dicen, exacto en "
          f"{sum(m['acierto_monto'] for m in con_monto)} ({sum(m['acierto_monto'] for m in con_monto) / max(1, len(con_monto)):.1%}); "
          f"de {len(sin_monto)} que no lo dicen, Jev no puso monto en {sum(m['acierto_monto'] for m in sin_monto)} "
          f"({sum(m['acierto_monto'] for m in sin_monto) / max(1, len(sin_monto)):.1%}); "
          f"{sum(1 for m in sin_monto if m['candidatos'])} de esos traían un monto que no era lo recibido")
    fallos = [m for m in mensajes if not m["acierto_tipo"]][:12]
    if fallos:
        print("\nEjemplos de fallo de tipo:")
        for m in fallos:
            print(f"  [{m['verdad_tipo']} -> {m['tipo_final']} ({m['jev_tipo']} p={m['jev_tipo_prob'] or 0:.2f})] {m['texto']}")
    fallos_m = [m for m in mensajes if not m["acierto_monto"]][:8]
    if fallos_m:
        print("Ejemplos de fallo de monto:")
        for m in fallos_m:
            print(f"  [verdad {m['verdad_monto']} -> {m['monto_final']} | candidatos "
                  f"{[v for v, _ in m['candidatos'].values()]} | {m['jev_monto_opcion']} p={m['jev_monto_prob'] or 0:.2f}] {m['texto']}")

    filas = []
    for v in TIPOS:
        g = [m for m in mensajes if m["verdad_tipo"] == v]
        if len(g) >= K_MIN:
            filas.append({"verdad_tipo": v, "n": len(g), "aciertos": sum(m["acierto_tipo"] for m in g),
                          "exactitud": round(sum(m["acierto_tipo"] for m in g) / len(g), 4),
                          "dudosos": sum(m["tipo_final"] == "dudoso" for m in g),
                          "monto_bien": sum(m["acierto_monto"] for m in g)})
    filas.append({"verdad_tipo": "TOTAL", "n": n, "aciertos": sum(m["acierto_tipo"] for m in mensajes),
                  "exactitud": round(sum(m["acierto_tipo"] for m in mensajes) / n, 4),
                  "dudosos": sum(m["tipo_final"] == "dudoso" for m in mensajes),
                  "monto_bien": sum(m["acierto_monto"] for m in mensajes)})
    with open(SALIDAS / "benef_confirmaciones.csv", "w", newline="", encoding="utf-8-sig") as f:
        w = csv.DictWriter(f, fieldnames=list(filas[0]))
        w.writeheader()
        w.writerows(filas)
    print(f"\nconfirmaciones registradas: {sum(1 for m in mensajes if m['tipo_final'] in ESTADO)} "
          f"({dict(Counter(m['tipo_final'] for m in mensajes if m['tipo_final'] in ESTADO))}) -> {SALIDAS / 'benef_confirmaciones.csv'}")


if __name__ == "__main__":
    main()
