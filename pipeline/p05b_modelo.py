"""
Paso 5b. Clasificación y extracción con modelo, en cascada, para todo el volumen de documentos.

Cascada por documento (cada nivel sólo recibe lo que el anterior no resolvió):
  1. Reglas (p03 / p05). Gratis. Si la regla clasificó con confianza >= --umbral-reglas no se llama a ningún modelo.
  2. Jev (TypeSafe System One). Juicios tipados con probabilidad, no texto generado.
     - categoria: Choice entre las categorías del clasificador, cada una con su definición.
     - campos: el código encuentra candidatos con regex (montos $, rangos de fechas, cifras de beneficiarios,
       operadores nombrados) y Jev ELIGE cuál es el que se pide o "ninguno". El valor se copia del texto.
  3. Claude Haiku 5.5. Sólo para lo que Jev deja por debajo de --umbral-modelo (o si no hay llave de TypeSafe).
     Respuesta con esquema JSON fijo. Cada número se verifica contra los montos que hay en el texto y se
     descarta si no aparece: el modelo no puede meter cifras que el documento no tiene.

Resultados:
  documentos.categoria/etapa/confianza/metodo_clasificacion  (metodo = 'jev' o 'claude'; sólo si supera a la regla)
  extracciones (metodo = 'jev' o 'claude'; reemplaza el valor de regex del mismo campo)
  juicios_modelo  caché por hash de (backend, modelo, versión de preguntas, contenido): re-ejecutar no vuelve a cobrar

Llaves (nunca en el repo):  TYPESAFE_API_KEY  para Jev;  ANTHROPIC_API_KEY  (o `ant auth login`) para Claude.

Uso:
  python p05b_modelo.py                              # auto: jev y/o claude según las llaves que haya
  python p05b_modelo.py --backend jev
  python p05b_modelo.py --backend claude --lote      # Message Batches API: mitad de precio, asíncrono (<24 h)
  python p05b_modelo.py --validar 200                # mide acuerdo del modelo con reglas de alta confianza
  python p05b_modelo.py --seco --limite 20           # arma las preguntas y las guarda en datos/salidas, sin llamar
"""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import os
import random
import sys
import time
from collections import Counter, defaultdict
from pathlib import Path

import httpx

from comun import SALIDAS, ahora, conectar, consola_utf8, extraer_texto, norm
from p03_clasificar import REGLAS
import p05_extraer as rx
import jev
from jev import JEV_MODELO, llamar_jev

REGLA_FUERTE = 0.85                    # desde aquí una regla no se cambia por el modelo
VERSION_PREGUNTAS = "v3"              # cambiarla invalida la caché
CLAUDE_MODELO = os.environ.get("CLAUDE_MODELO", "claude-haiku-5-5")
MAX_CHARS = int(os.environ.get("MODELO_MAX_CHARS", "12000"))   # texto que se manda por documento
MAX_CANDIDATOS = 60

# Categorías: etapa sale de las reglas de p03; la definición es lo que lee el modelo.
ETAPA = {}
for _e, _c, _conf, _rx in REGLAS:
    ETAPA.setdefault(_c, _e)
ETAPA["informe_tecnico"] = "precontractual"
ETAPA["otro"] = "otro"
# Para decidir si un documento es evidencia de ejecución basta saber si es "previo" a ejecutar o no:
# precontractual y contractual se suman juntas al medir la confianza de la etapa.
GRUPO = {"precontractual": "previo", "contractual": "previo"}


def grupo(cat: str) -> str:
    e = ETAPA.get(cat, "otro")
    return GRUPO.get(e, e)

DEFINICIONES = {
    "verificacion_requisitos": "Lista o acta de verificación de requisitos / documentos del contratista antes de firmar.",
    "acta_cierre": "Acta de terminación, liquidación, cierre o paz y salvo del contrato.",
    "modificacion": "Otrosí, adición de valor, prórroga, suspensión, cesión o modificación del contrato.",
    "informe_supervision": "Informe del supervisor o interventor, certificado de cumplimiento o recibido a satisfacción que autoriza un pago.",
    "informe_contratista": "Informe de actividades o de ejecución que presenta el contratista sobre lo que hizo en un periodo.",
    "cuenta_cobro": "Cuenta de cobro o factura con la que el contratista cobra un valor.",
    "seguridad_social": "Planilla PILA o certificado de pago de aportes a salud, pensión, ARL o parafiscales.",
    "orden_pago": "Orden de pago, comprobante de egreso o relación de pagos de la entidad (o de giros a beneficiarios).",
    "designacion_supervisor": "Oficio o memorando que designa al supervisor del contrato.",
    "acta_inicio": "Acta de inicio del contrato.",
    "poliza": "Póliza o garantía de cumplimiento, calidad o responsabilidad civil.",
    "registro_presupuestal": "Registro presupuestal (RP o RPC) que compromete los recursos.",
    "arl": "Afiliación a la ARL del contratista.",
    "contrato": "El contrato o convenio firmado, su minuta o complemento, o la constancia del contrato que genera SECOP (CO1_PCCNTR_..._Firmado / En ejecución).",
    "estudios_previos": "Estudios previos o documento de necesidad de la contratación.",
    "analisis_sector": "Análisis del sector o estudio de mercado.",
    "cdp": "Certificado de disponibilidad presupuestal (CDP).",
    "matriz_riesgo": "Matriz de riesgos.",
    "idoneidad": "Certificado de idoneidad y experiencia del contratista.",
    "insuficiencia_personal": "Certificado de insuficiencia o inexistencia de personal de planta.",
    "ficha_proyecto": "Ficha del proyecto de inversión (EBI, BP).",
    "designacion_estructurador": "Designación del estructurador del proceso.",
    "invitacion": "Invitación a cotizar o a presentar oferta.",
    "paquete_contractual": "Expediente o PDF que junta varios documentos contractuales en uno.",
    "documentos_contratista": "Documentos personales o de la propuesta del contratista: hoja de vida, RUT, cédula, antecedentes, títulos, certificados.",
    "informe_tecnico": ("Informe técnico o diagnóstico de la emergencia (afectaciones, daños en vías, colegios, "
                        "comunicaciones, albergues, demoliciones) que sustenta la necesidad de contratar. "
                        "No reporta lo que hizo un contratista."),
    "acto_administrativo": "Decreto, resolución, circular o acto administrativo (incluye declaratorias de urgencia y justificaciones).",
}
for _c in ETAPA:
    DEFINICIONES.setdefault(_c, _c.replace("_", " "))
DEFINICIONES["otro"] = "Ninguna de las anteriores describe el documento."
CATEGORIAS = sorted(c for c in ETAPA if c != "otro") + ["otro"]

CATS_EXTRAER = {"informe_supervision", "informe_contratista", "cuenta_cobro", "seguridad_social", "orden_pago",
                "modificacion", "acta_cierre", "paquete_contractual", "otro"}
OPERADORES = sorted({"MOVII" if o == "MOVI" else o.replace("SUPER GIROS", "SUPERGIROS").replace("PAGA TODO", "PAGATODO")
                     for o in rx.OPERADORES})


# ------------------------------------------------------------------ caché (datos/cache_modelo.db, ver jev.py)

def clave(backend: str, modelo: str, contenido) -> str:
    return jev.clave(backend, modelo, VERSION_PREGUNTAS, contenido)


# ------------------------------------------------------------------ candidatos (los encuentra el código)

def ctx(t: str, i: int, j: int, n: int = 70) -> str:
    return " ".join(t[max(0, i - n): j + n].split())


def candidatos(t: str) -> dict:
    """Spans del texto entre los que el modelo puede elegir. Claves cortas -> (valor, contexto)."""
    montos, vistos = {}, set()
    for m in rx.RX_PESOS.finditer(t):
        v = rx.a_pesos(m.group(1))
        if not v or v < 1000 or v in vistos:
            continue
        vistos.add(v)
        montos[f"m{len(montos)}"] = (v, ctx(t, m.start(), m.end()))
        if len(montos) >= MAX_CANDIDATOS:
            break
    periodos = {}
    for m in rx.RX_RANGO.finditer(t[:40000]):
        a1 = m.group(3) or m.group(6) or "2026"
        a2 = m.group(6) or a1
        try:
            ini = f"{a1}-{rx.MESES[m.group(2)]:02d}-{int(m.group(1)):02d}"
            fin = f"{a2}-{rx.MESES[m.group(5)]:02d}-{int(m.group(4)):02d}"
        except (KeyError, ValueError):
            continue
        if (ini, fin) not in [p[0] for p in periodos.values()]:
            periodos[f"p{len(periodos)}"] = ((ini, fin), ctx(t, m.start(), m.end(), 50))
        if len(periodos) >= 20:
            break
    cifras = {}
    for m in rx.RX_N_BENEF.finditer(t):
        n = rx.a_pesos(m.group(1))
        if n and 2 <= n <= 500_000:
            cifras[f"n{len(cifras)}"] = ((n, m.group(2)), ctx(t, m.start(), m.end(), 60))
        if len(cifras) >= 30:
            break
    ops = {}
    for m in rx.RX_OPERADOR.finditer(t):
        o = m.group(1)
        o = "MOVII" if o == "MOVI" else o.replace("SUPER GIROS", "SUPERGIROS").replace("PAGA TODO", "PAGATODO")
        ops.setdefault(o, ctx(t, m.start(), m.end(), 100))
    return {"montos": montos, "periodos": periodos, "cifras": cifras, "operadores": ops,
            "dispersion": bool(ops) or bool(rx.RX_DISPERSADO.search(t))}


# ------------------------------------------------------------------ Jev

def opciones(cands: dict, fmt) -> dict:
    d = {k: fmt(v, c) for k, (v, c) in cands.items()}
    d["ninguno"] = "Ninguna de estas opciones es el valor que se pide, o el documento no lo trae."
    return d


def preguntas_jev(doc: dict, cands: dict | None) -> dict:
    q = {"categoria": {
        "type": "choice",
        "instructions": ("Documento cargado en SECOP II dentro de un contrato público colombiano. Según `archivo` "
                         "(nombre del archivo) y `texto` (inicio del contenido, puede faltar), ¿qué tipo de documento es?"),
        "criteria": {c: DEFINICIONES[c] for c in CATEGORIAS}}}
    if not cands:
        return q
    pesos = lambda v, c: f"$ {v:,.0f} — «{c}»"
    if cands["montos"] and doc["categoria"] == "seguridad_social":
        q["valor_aportes"] = {"type": "choice", "criteria": opciones(cands["montos"], pesos), "instructions":
            "¿Cuál de estos montos es el total pagado en aportes a seguridad social (salud, pensión, ARL) en esta planilla?"}
        q["ibc"] = {"type": "choice", "criteria": opciones(cands["montos"], pesos), "instructions":
            "¿Cuál de estos montos es el ingreso base de cotización (IBC) del cotizante en esta planilla?"}
    if cands["montos"] and doc["categoria"] not in ("modificacion", "seguridad_social"):
        q["valor_pago"] = {"type": "choice", "criteria": opciones(cands["montos"], pesos), "instructions":
            "¿Cuál de estos montos es el valor que este documento cobra, autoriza o paga por el periodo o cuota que "
            "cubre? No es el valor total del contrato ni un saldo, salvo que el documento cobre exactamente eso."}
    if cands["montos"] and cands["dispersion"]:
        q["monto_dispersado"] = {"type": "choice", "criteria": opciones(cands["montos"], pesos), "instructions":
            "¿Cuál de estos montos es el total que el documento reporta como girado, dispersado, transferido o "
            "entregado a beneficiarios de ayudas (no pagos al contratista ni honorarios)?"}
    if cands["montos"] and (doc["categoria"] == "modificacion" or doc["confianza"] < 0.85):
        q["valor_adicion"] = {"type": "choice", "criteria": opciones(cands["montos"], pesos), "instructions":
            "¿Cuál de estos montos es el valor en que se adiciona o aumenta el contrato con esta modificación?"}
    if cands["periodos"]:
        q["periodo"] = {"type": "choice", "instructions":
            "¿Cuál de estos rangos de fechas es el periodo de ejecución que cubre este informe, cobro o pago?",
            "criteria": opciones(cands["periodos"], lambda v, c: f"del {v[0]} al {v[1]} — «{c}»")}
    if cands["cifras"]:
        q["n_beneficiarios"] = {"type": "choice", "instructions":
            "¿Cuál de estas cifras es el número total de beneficiarios, hogares o giros atendidos o pagados que "
            "reporta el documento?",
            "criteria": opciones(cands["cifras"], lambda v, c: f"{v[0]:,.0f} {v[1]} — «{c}»")}
    for o, c in cands["operadores"].items():
        q[f"operador:{o}"] = {"type": "noul", "instructions":
            f"¿El documento muestra que se pagó o giró dinero a beneficiarios a través de {o} (como operador o canal "
            f"de pago), y no sólo que lo nombra? Fragmento donde aparece: «{c}»"}
    if doc["categoria"] in ("informe_supervision", "informe_contratista") or doc["confianza"] < 0.85:
        q["cumplimiento"] = {"type": "choice", "instructions":
            "¿Qué dice el documento sobre el cumplimiento de las obligaciones del contratista en el periodo?",
            "criteria": {"cumple": "Certifica que cumplió o recibe a satisfacción.",
                         "no_cumple": "Dice que no cumplió, hubo incumplimiento o no recibe a satisfacción.",
                         "no_dice": "No se pronuncia sobre el cumplimiento."}}
    return q


def leer_jev(resp: dict, cands: dict | None) -> dict:
    """Respuesta Jev -> {campo: (valor_num, valor_txt, contexto, probabilidad)} + categoria."""
    a, out = resp.get("answers", {}), {}
    if "categoria" in a:
        ch = a["categoria"]
        # Jev reparte la probabilidad entre categorías vecinas (p. ej. documentos del contratista / paquete
        # contractual): se suma por etapa para saber si al menos la etapa es confiable.
        por_etapa: dict[str, float] = defaultdict(float)
        for c, p in ch["probabilities"].items():
            por_etapa[grupo(c)] += p
        g, p_etapa = max(por_etapa.items(), key=lambda x: x[1])
        mejor = max((c for c in ch["probabilities"] if grupo(c) == g), key=ch["probabilities"].get)
        out["categoria"] = (ch["choice"], ch["probabilities"].get(ch["choice"], 0.0), g, p_etapa, mejor)
    if not cands:
        return out
    for campo in ("valor_pago", "monto_dispersado", "valor_adicion", "valor_aportes", "ibc"):
        ch = a.get(campo)  # preguntas que no aplicaban no vienen
        if ch and ch["choice"] != "ninguno":
            v, c = cands["montos"][ch["choice"]]
            out[campo] = (v, None, c, ch["probabilities"][ch["choice"]])
    ch = a.get("periodo")
    if ch and ch["choice"] != "ninguno":
        (ini, fin), c = cands["periodos"][ch["choice"]]
        p = ch["probabilities"][ch["choice"]]
        out["periodo_inicio"], out["periodo_fin"] = (None, ini, c, p), (None, fin, c, p)
    ch = a.get("n_beneficiarios")
    if ch and ch["choice"] != "ninguno":
        (n, unidad), c = cands["cifras"][ch["choice"]]
        out["n_beneficiarios"] = (n, unidad, c, ch["probabilities"][ch["choice"]])
    ops = [(k.split(":", 1)[1], v["noul"]) for k, v in a.items() if k.startswith("operador:")]
    pagan = [(o, p) for o, p in ops if p >= 0.5]
    if pagan:
        out["operador"] = (None, ",".join(sorted(o for o, _ in pagan)),
                           " | ".join(cands["operadores"][o] for o, _ in pagan)[:300], min(p for _, p in pagan))
    elif ops:
        out["_operador_dudoso"] = max(1 - p for _, p in ops)   # sólo para decidir si escalar
    ch = a.get("cumplimiento")
    if ch and ch["choice"] != "no_dice":
        out["cumplimiento"] = (1 if ch["choice"] == "cumple" else 0, None, None, ch["probabilities"][ch["choice"]])
    return out


# ------------------------------------------------------------------ Claude

ESQUEMA_CLAUDE = {
    "type": "object",
    "properties": {
        "categoria": {"type": "string", "enum": CATEGORIAS},
        "valor_pago": {"anyOf": [{"type": "number"}, {"type": "null"}]},
        "monto_dispersado": {"anyOf": [{"type": "number"}, {"type": "null"}]},
        "valor_adicion": {"anyOf": [{"type": "number"}, {"type": "null"}]},
        "periodo_inicio": {"anyOf": [{"type": "string", "format": "date"}, {"type": "null"}]},
        "periodo_fin": {"anyOf": [{"type": "string", "format": "date"}, {"type": "null"}]},
        "n_beneficiarios": {"anyOf": [{"type": "integer"}, {"type": "null"}]},
        "operadores_pago": {"type": "array", "items": {"type": "string", "enum": OPERADORES}},
        "cumplimiento": {"type": "string", "enum": ["cumple", "no_cumple", "no_dice"]},
        "evidencia": {"type": "string"},
    },
    "required": ["categoria", "valor_pago", "monto_dispersado", "valor_adicion", "periodo_inicio", "periodo_fin",
                 "n_beneficiarios", "operadores_pago", "cumplimiento", "evidencia"],
    "additionalProperties": False,
}

SISTEMA_CLAUDE = (
    "Clasificas documentos cargados en SECOP II dentro de contratos públicos colombianos de la emergencia por el "
    "sismo del 10 de agosto de 2026, y extraes campos para auditar pagos. Recibes el nombre del archivo y el inicio "
    "de su texto. Responde sólo con el JSON del esquema.\n\n"
    "Categorías:\n" + "\n".join(f"- {c}: {DEFINICIONES[c]}" for c in CATEGORIAS) + "\n\n"
    "Campos (null si el documento no lo trae; nunca estimes ni calcules un valor que no esté escrito):\n"
    "- valor_pago: pesos que este documento cobra, autoriza o paga por el periodo o cuota que cubre (no el valor "
    "total del contrato).\n"
    "- monto_dispersado: pesos que reporta como girados o entregados a beneficiarios de ayudas.\n"
    "- valor_adicion: pesos en que una modificación aumenta el contrato.\n"
    "- periodo_inicio / periodo_fin: fechas (AAAA-MM-DD) del periodo de ejecución que cubre.\n"
    "- n_beneficiarios: total de beneficiarios, hogares o giros pagados que reporta.\n"
    "- operadores_pago: operadores por los que el documento muestra que se pagó a beneficiarios (no los que sólo "
    "nombra).\n"
    "- cumplimiento: si certifica cumplimiento, dice que no cumplió, o no dice nada.\n"
    "- evidencia: la frase del texto, copiada literal y corta, de donde sale el valor más importante."
)


def mensaje_claude(doc: dict, texto: str) -> list:
    return [{"role": "user", "content": f"<archivo>{doc['nombre_archivo']}</archivo>\n<texto>\n{texto}\n</texto>"}]


def params_claude(doc: dict, texto: str) -> dict:
    return dict(model=CLAUDE_MODELO, max_tokens=2048, output_config={
                    "effort": "low", "format": {"type": "json_schema", "schema": ESQUEMA_CLAUDE}},
                system=[{"type": "text", "text": SISTEMA_CLAUDE, "cache_control": {"type": "ephemeral"}}],
                messages=mensaje_claude(doc, texto))


def leer_claude(d: dict, t: str, cands: dict | None) -> tuple[dict, list[str]]:
    """JSON de Claude -> campos. Los montos se aceptan sólo si aparecen en el texto. Devuelve (campos, descartes)."""
    out, descartes = {"categoria": (d["categoria"], None)}, []
    montos = {v: c for v, c in (cands or {}).get("montos", {}).values()}
    for campo in ("valor_pago", "monto_dispersado", "valor_adicion"):
        v = d.get(campo)
        if v is None:
            continue
        if v in montos:
            out[campo] = (float(v), None, montos[v], None)
        else:
            descartes.append(f"{campo}={v}")
    for campo in ("periodo_inicio", "periodo_fin"):
        if d.get(campo):
            out[campo] = (None, d[campo], d.get("evidencia", "")[:300], None)
    n = d.get("n_beneficiarios")
    if n is not None:
        if any(abs(c[0][0] - n) < 0.5 for c in (cands or {}).get("cifras", {}).values()) or f"{n:,}".replace(",", ".") in t or str(n) in t:
            out["n_beneficiarios"] = (float(n), None, d.get("evidencia", "")[:300], None)
        else:
            descartes.append(f"n_beneficiarios={n}")
    ops = [o for o in d.get("operadores_pago", []) if o in (cands or {}).get("operadores", {})]
    if ops:
        out["operador"] = (None, ",".join(sorted(ops)), d.get("evidencia", "")[:300], None)
    if d.get("cumplimiento") in ("cumple", "no_cumple"):
        out["cumplimiento"] = (1 if d["cumplimiento"] == "cumple" else 0, None, d.get("evidencia", "")[:300], None)
    return out, descartes


async def llamar_claude(cli, sem: asyncio.Semaphore, params: dict) -> tuple[dict, int, int]:
    import anthropic
    async with sem:
        try:
            r = await cli.messages.create(**params)
        except anthropic.BadRequestError as e:
            raise RuntimeError(f"Claude 400: {e.message}")
    if r.stop_reason == "refusal":
        raise RuntimeError("Claude rechazó la solicitud")
    if r.stop_reason == "max_tokens":
        raise RuntimeError("Claude: respuesta cortada por max_tokens")
    texto = next(b.text for b in r.content if b.type == "text")
    return json.loads(texto), r.usage.input_tokens, r.usage.output_tokens


def lote_claude(trabajos: list[dict]) -> dict[str, dict]:
    """Message Batches API: crea el lote, espera y devuelve {id_documento: json}. Guarda el id para reanudar."""
    import anthropic
    from anthropic.types.message_create_params import MessageCreateParamsNonStreaming
    from anthropic.types.messages.batch_create_params import Request
    cli = anthropic.Anthropic()
    marca = SALIDAS / "lote_claude.json"
    if marca.exists():
        lote_id = json.loads(marca.read_text())["id"]
        print(f"  reanudando lote {lote_id}")
    else:
        reqs = [Request(custom_id=w["doc"]["id_documento"],
                        params=MessageCreateParamsNonStreaming(**params_claude(w["doc"], w["texto"])))
                for w in trabajos]
        lote_id = cli.messages.batches.create(requests=reqs).id
        marca.write_text(json.dumps({"id": lote_id, "creado": ahora(), "n": len(reqs)}))
        print(f"  lote creado {lote_id} con {len(reqs)} solicitudes")
    while True:
        b = cli.messages.batches.retrieve(lote_id)
        if b.processing_status == "ended":
            break
        print(f"  lote {b.processing_status}: {b.request_counts.processing} en proceso", flush=True)
        time.sleep(60)
    out = {}
    for res in cli.messages.batches.results(lote_id):
        if res.result.type == "succeeded":
            msg = res.result.message
            if msg.stop_reason == "end_turn":
                out[res.custom_id] = (json.loads(next(x.text for x in msg.content if x.type == "text")),
                                      msg.usage.input_tokens, msg.usage.output_tokens)
    marca.unlink()
    return out


# ------------------------------------------------------------------ orquestación

def documentos(con, args) -> list[dict]:
    if args.validar:
        filas = con.execute("""SELECT * FROM documentos WHERE confianza >= 0.9 AND categoria != 'otro'
                               ORDER BY random() LIMIT ?""", (args.validar,)).fetchall()
    else:
        filas = con.execute("""SELECT * FROM documentos WHERE COALESCE(confianza,0) < ?
                                  OR (ruta_local IS NOT NULL AND categoria IN (%s))
                               ORDER BY ruta_local IS NULL, id_documento""" %
                            ",".join("?" * len(CATS_EXTRAER)), (args.umbral_reglas, *CATS_EXTRAER)).fetchall()
    docs = [dict(f) for f in filas]
    for d in docs:
        d["confianza"] = d["confianza"] or 0.0
        d["categoria"] = d["categoria"] or "otro"
    return docs[: args.limite] if args.limite else docs


def preparar(d: dict, args) -> dict:
    texto = ""
    if d["ruta_local"] and Path(d["ruta_local"]).exists():
        try:
            _, texto = extraer_texto(Path(d["ruta_local"]), d["id_documento"])
        except Exception:
            texto = ""
    t = norm(texto)
    extraer = len(t) >= 40 and not args.validar and (d["categoria"] in CATS_EXTRAER or d["confianza"] < args.umbral_reglas)
    cands = candidatos(t) if extraer else None
    return {"doc": d, "t": t, "texto": " ".join(texto.split())[:MAX_CHARS], "cands": cands,
            "clasificar": bool(args.validar) or d["confianza"] < args.umbral_reglas}


async def correr(trabajos: list[dict], args, con) -> None:
    usar_jev = args.backend in ("jev", "auto") and os.environ.get("TYPESAFE_API_KEY")
    usar_claude = args.backend in ("claude", "auto") and (os.environ.get("ANTHROPIC_API_KEY") or args.backend == "claude")
    if args.backend == "jev" and not usar_jev:
        sys.exit("Falta TYPESAFE_API_KEY")
    if not (usar_jev or usar_claude) and not args.seco:
        if args.backend == "auto":   # en el pipeline: se sigue con lo que dieron las reglas
            print("  Sin TYPESAFE_API_KEY ni ANTHROPIC_API_KEY: se omite el modelo; quedan los resultados de reglas")
            return
        sys.exit("No hay llave de modelo: defina TYPESAFE_API_KEY y/o ANTHROPIC_API_KEY (o use --seco)")
    sem = asyncio.Semaphore(args.concurrencia)
    cache = jev.abrir_cache()
    stats, gasto = Counter(), Counter()
    resultados: dict[str, dict] = {}
    escalar: list[dict] = []

    # --- nivel 2: Jev
    if usar_jev or (args.seco and args.backend != "claude"):
        hdr = {"Authorization": f"Bearer {os.environ.get('TYPESAFE_API_KEY', '')}"}
        async with httpx.AsyncClient(headers=hdr, timeout=90) as cli:
            async def uno(w):
                d = w["doc"]
                estado = {"archivo": d["nombre_archivo"], "texto": w["texto"] or None}
                q = preguntas_jev(d, w["cands"]) if w["clasificar"] else \
                    {k: v for k, v in preguntas_jev(d, w["cands"]).items() if k != "categoria"}
                if not q:
                    return
                if args.seco:
                    w["_jev_pedido"] = {"state": estado, "questions": q}
                    return
                try:
                    resp, de_cache = await jev.preguntar(cli, sem, cache, estado, q, d["id_documento"],
                                                         VERSION_PREGUNTAS)
                except Exception as e:
                    stats["jev_error"] += 1; print(f"  ! {d['id_documento']}: {e}", flush=True); escalar.append(w); return
                if de_cache:
                    stats["jev_cache"] += 1
                else:
                    gasto["jev_in"] += resp.get("usage", {}).get("input_tokens", 0)
                    stats["jev_llamadas"] += 1
                    if stats["jev_llamadas"] % 200 == 0:
                        print(f"  … {stats['jev_llamadas']} llamadas a Jev", flush=True)
                r = leer_jev(resp, w["cands"])
                probs = [(v[1] if kk == "categoria" else v[-1]) for kk, v in r.items()
                         if not kk.startswith("_") and (v[1] if kk == "categoria" else v[-1]) is not None]
                minimo = min(probs + [1 - r.get("_operador_dudoso", 0)]) if probs else 1.0
                resultados[d["id_documento"]] = {"metodo": "jev", **r}
                if minimo < args.umbral_modelo:
                    escalar.append(w)
            await asyncio.gather(*(uno(w) for w in trabajos))
        con.commit()
    else:
        escalar = list(trabajos)

    # --- nivel 3: Claude (lo dudoso de Jev, o todo si no hay Jev)
    if usar_claude and escalar and not args.seco:
        print(f"  Claude ({CLAUDE_MODELO}) sobre {len(escalar)} documentos{' en lote' if args.lote else ''}")
        pendientes, respuestas = [], {}
        for w in escalar:
            k = clave("claude", CLAUDE_MODELO, [w["doc"]["nombre_archivo"], w["texto"]])
            w["_k"] = k
            fila = cache.execute("SELECT respuesta FROM juicios_modelo WHERE clave=?", (k,)).fetchone()
            if fila:
                respuestas[w["doc"]["id_documento"]] = (json.loads(fila[0]), None, None); stats["claude_cache"] += 1
            else:
                pendientes.append(w)
        if pendientes and args.lote:
            respuestas.update(lote_claude(pendientes))
        elif pendientes:
            import anthropic
            async with anthropic.AsyncAnthropic() as cli:
                async def uno_c(w):
                    try:
                        respuestas[w["doc"]["id_documento"]] = await llamar_claude(
                            cli, sem, params_claude(w["doc"], w["texto"]))
                    except Exception as e:
                        stats["claude_error"] += 1; print(f"  ! {w['doc']['id_documento']}: {e}")
                await asyncio.gather(*(uno_c(w) for w in pendientes))
        for w in escalar:
            did = w["doc"]["id_documento"]
            if did not in respuestas:
                continue
            js, tin, tout = respuestas[did]
            if tin is not None:
                gasto["claude_in"] += tin; gasto["claude_out"] += tout; stats["claude_llamadas"] += 1
                cache.execute("INSERT OR REPLACE INTO juicios_modelo VALUES (?,?,?,?,?,?,?,?)",
                              (w["_k"], "claude", CLAUDE_MODELO, did, json.dumps(js), tin, tout, ahora()))
            r, descartes = leer_claude(js, w["t"], w["cands"])
            stats["claude_valores_descartados"] += len(descartes)
            previo = resultados.get(did, {})
            # Claude decide lo que Jev dejó dudoso; lo que Jev resolvió con probabilidad alta se mantiene
            fusion = {"metodo": "claude"}
            for campo in set(previo) | set(r):
                if campo.startswith("_") or campo == "metodo":
                    continue
                pj = previo.get(campo)
                if pj and pj[-1] is not None and pj[-1] >= args.umbral_modelo:
                    fusion[campo] = pj + ("jev",)
                elif campo in r:
                    fusion[campo] = r[campo] + ("claude",)
            resultados[did] = fusion
        con.commit()

    if args.seco:
        muestra = [{"id": w["doc"]["id_documento"], "archivo": w["doc"]["nombre_archivo"],
                    "jev": w.get("_jev_pedido"), "claude_sistema_chars": len(SISTEMA_CLAUDE)} for w in trabajos[:20]]
        ruta = SALIDAS / "modelo_seco.json"
        ruta.write_text(json.dumps(muestra, ensure_ascii=False, indent=1), encoding="utf-8")
        n_q = Counter(k.split(":")[0] for w in trabajos if w.get("_jev_pedido") for k in w["_jev_pedido"]["questions"])
        print(f"  {len(trabajos)} documentos; preguntas Jev por tipo: {dict(n_q)}")
        print(f"  ejemplo de solicitudes en {ruta}")
        return

    guardar(con, trabajos, resultados, args, stats)
    print("  " + ", ".join(f"{k}={v}" for k, v in sorted(stats.items())))
    print("  tokens: " + ", ".join(f"{k}={v:,}" for k, v in sorted(gasto.items())))


def guardar(con, trabajos, resultados, args, stats) -> None:
    acuerdo, matriz = Counter(), Counter()
    ops_contrato: dict[str, set] = defaultdict(set)
    for w in trabajos:
        d = w["doc"]
        r = resultados.get(d["id_documento"])
        if not r:
            continue
        metodo = r["metodo"]
        cat = r.get("categoria")
        if cat:
            c, p = cat[0], cat[1]
            if args.validar:
                acuerdo[c == d["categoria"]] += 1
                if c != d["categoria"]:
                    matriz[(d["categoria"], c)] += 1
                continue
            conf = p if p is not None else 0.8   # Claude no da probabilidad calibrada
            etapa, p_etapa, mejor = cat[2:5] if len(cat) >= 5 else (ETAPA.get(c, "otro"), conf, c)
            debil = d["confianza"] < REGLA_FUERTE    # regla de nombre o de texto (0.8) o sin regla
            if conf >= args.umbral_modelo:
                # Jev seguro: confirma la regla (dos fuentes de acuerdo) o, si la regla era débil, la reemplaza.
                # Antes sólo se aplicaba si superaba la confianza de la regla, así que un 0.75 que coincidía con una
                # regla de 0.8 se descartaba y el documento quedaba «no confiable».
                if c == d["categoria"] or debil or conf > d["confianza"]:
                    nueva = max(conf, d["confianza"]) if c == d["categoria"] else conf
                    con.execute("""UPDATE documentos SET categoria=?, etapa=?, confianza=?, confianza_etapa=?,
                                   metodo_clasificacion=? WHERE id_documento=?""",
                                (c, ETAPA.get(c, "otro"), round(nueva, 3), round(max(nueva, p_etapa), 3), metodo, d["id_documento"]))
                    stats["confirma_reglas" if c == d["categoria"] else f"reclasificados_{metodo}"] += 1
                else:
                    stats["reglas_prevalecen"] += 1
            elif p_etapa >= args.umbral_modelo and etapa != "otro":
                # seguro de la etapa, no de la categoría exacta
                if grupo(d["categoria"]) == etapa:
                    con.execute("UPDATE documentos SET confianza_etapa=? WHERE id_documento=?",
                                (round(p_etapa, 3), d["id_documento"]))
                elif debil:
                    # la regla débil apuntaba a otra etapa: se toma la mejor categoría de la etapa en que Jev está seguro
                    con.execute("""UPDATE documentos SET categoria=?, etapa=?, confianza=?, confianza_etapa=?,
                                   metodo_clasificacion=? WHERE id_documento=?""",
                                (mejor, ETAPA.get(mejor, "otro"), round(cat[1] if mejor == c else 0.0, 3), round(p_etapa, 3),
                                 f"{metodo}_etapa", d["id_documento"]))
                stats["solo_etapa"] += 1
            else:
                stats["categoria_dudosa"] += 1
        for campo, v in r.items():
            if campo in ("metodo", "categoria") or campo.startswith("_"):
                continue
            vn, vt, contexto, p = v[:4]
            quien = v[4] if len(v) > 4 else metodo
            if p is not None and p < args.umbral_modelo:   # sin nivel siguiente: queda para revisión
                stats[f"dudoso_{campo}"] += 1
                continue
            con.execute("INSERT OR REPLACE INTO extracciones VALUES (?,?,?,?,?,?)",
                        (d["id_documento"], campo, vn, vt,
                         ((f"[p={p:.2f}] " if p is not None else "") + (contexto or ""))[:300], quien))
            stats[f"campo_{campo}"] += 1
            if campo == "operador" and d["contrato_id"]:
                ops_contrato[d["contrato_id"]].update(vt.split(","))
    for cid, ops in ops_contrato.items():
        previos = con.execute("SELECT operador_mencionado FROM contratos WHERE id_contrato=?", (cid,)).fetchone()
        todos = set(filter(None, ((previos[0] if previos else "") or "").split(","))) | ops
        con.execute("UPDATE contratos SET operador_mencionado=? WHERE id_contrato=?", (",".join(sorted(todos)), cid))
    if not args.validar:
        # Un valor "a pagar" sólo vale en documentos de ejecución o pago: si el documento terminó clasificado
        # como otra cosa (contrato, póliza, propuesta...), lo extraído era el valor del contrato u otra cifra.
        validas = sorted(CATS_EXTRAER - {"otro"})
        n = con.execute(f"""DELETE FROM extracciones WHERE campo IN ('valor_pago', 'valor_aportes', 'ibc')
                            AND id_documento IN (SELECT id_documento FROM documentos
                                                 WHERE categoria NOT IN ({','.join('?' * len(validas))}))""",
                        validas).rowcount
        stats["valor_en_documento_no_de_pago_descartado"] = n
    con.commit()
    if args.validar:
        n = sum(acuerdo.values())
        print(f"  acuerdo con reglas de alta confianza: {acuerdo[True]}/{n} = {acuerdo[True] / max(n, 1):.1%}")
        for (a, b), k in matriz.most_common(15):
            print(f"    regla={a:28s} modelo={b:28s} {k}")


def main() -> None:
    consola_utf8()
    ap = argparse.ArgumentParser()
    ap.add_argument("--backend", choices=["auto", "jev", "claude"], default="auto")
    ap.add_argument("--umbral-reglas", type=float, default=0.85, help="Por debajo, la categoría va al modelo")
    ap.add_argument("--umbral-modelo", type=float, default=0.7, help="Probabilidad Jev mínima para no escalar a Claude")
    ap.add_argument("--concurrencia", type=int, default=8)
    ap.add_argument("--limite", type=int, default=0)
    ap.add_argument("--lote", action="store_true", help="Claude por Message Batches API (50%% del precio)")
    ap.add_argument("--validar", type=int, default=0, help="N documentos con regla >= 0.9 para medir acuerdo")
    ap.add_argument("--seco", action="store_true", help="Arma solicitudes sin llamar a ningún modelo")
    args = ap.parse_args()

    con = conectar()
    docs = documentos(con, args)
    trabajos = [preparar(d, args) for d in docs]
    trabajos = [w for w in trabajos if w["clasificar"] or w["cands"]]
    print(f"Modelo sobre {len(trabajos)} documentos "
          f"({sum(w['clasificar'] for w in trabajos)} a clasificar, {sum(bool(w['cands']) for w in trabajos)} a extraer)")
    asyncio.run(correr(trabajos, args, con))


if __name__ == "__main__":
    main()
