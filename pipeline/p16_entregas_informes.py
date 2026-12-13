"""
Paso 16. Entregas reales que reportan los informes de los contratos locales que entregan apoyos.

Las cifras de entrega por ciudad (personas atendidas y plata entregada) no están en ninguna base pública: la UNGRD
y el Fondo Milagro no publican sus contratos en SECOP (p02 ya los busca). Lo que sí hay son los documentos de
ejecución de los contratos de alcaldías y gobernaciones que entregan apoyos (`canaliza_apoyos = 1`): informes del
contratista o del supervisor, actas de cierre, órdenes de pago y cuentas de cobro. Ahí el operador reporta, por
ejemplo, «pagos a 1.598 beneficiarios de subsidios por valor de $…».

Cómo se sacan (el código busca y Jev elige; nada se genera):
  1. El código recorre el texto completo de esos documentos y toma cada cifra que tenga cerca una palabra de
     entrega o de beneficiarios, con su fragmento alrededor.
  2. Jev responde, para cada cifra, qué representa: beneficiarios ya atendidos, plata ya entregada a los
     beneficiarios, afectados o inscritos, algo previsto (meta, cupo, valor del contrato) u otra cosa; y si es
     un total acumulado.
  3. Por contrato se toma la cifra más alta que Jev da por entrega con probabilidad >= 0.7 (>= 0.95 si las hay).
     Es un piso: lo que el operador dijo que entregó, no el total del programa. Ojo: en subsidios mensuales
     (arriendo) cuenta subsidios pagados, que pueden repetir hogar de un mes a otro.
  4. Cada contrato con beneficiarios reportados queda como una ayuda agregada real (`es_agregada = 1`,
     `fuente = 'secop'`, `estado = 'reportada'`), con el documento de donde sale en `referencia_origen`.

Así quedan separadas las dos versiones de una entrega: lo que reporta el operador en SECOP (esta tabla) y lo que
confirma el beneficiario (confirmaciones). Los fragmentos de texto quedan solo en la base local; nunca se publican.
No se cuentan contratos cuyo programa ya tiene una ayuda agregada real de otra fuente en la misma ciudad (el
tablero de Cali), para no contar dos veces.

    python piloto_cali/p16_entregas_informes.py [--concurrencia 16] [--limite N]
"""
from __future__ import annotations

import argparse
import asyncio
import re
import sys
import unicodedata
from collections import Counter, defaultdict
from pathlib import Path

import jev
from comun import completar_departamento, conectar, consola_utf8, extraer_texto, upsert

VERSION = "entregas-v2"
UMBRAL = 0.7
FUENTE_ID = "secop_informes"
CATEGORIAS_EJECUCION = ("informe_tecnico", "informe_supervision", "informe_contratista", "acta_cierre", "orden_pago",
                        "cuenta_cobro", "acta_liquidacion")
VENTANA = 220                 # caracteres de contexto a cada lado de la cifra
MAX_POR_DOC = 60

PALABRAS = re.compile(r"beneficiari|familia|hogar|persona|comerciante|negocio|unidades productivas|emprendedor|"
                      r"subsidio|apoyo|pagad|pago|dispers|entregad|girad|transferid|giro", re.I)
CIFRA = re.compile(r"(\$\s*)?(\d{1,3}(?:[.,]\d{3})+|\d+)(?:[.,]\d{1,2})?(\s*(?:pesos|millones|%))?", re.I)

CLASES = {
    "beneficiarios_atendidos": "La cifra es el TOTAL de beneficiarios (personas, familias, hogares, negocios o "
                               "comerciantes) que YA recibieron el apoyo que entrega este contrato (subsidio, pago, "
                               "transferencia, kit o ración). No cuenta atención en salud, rescate ni otras atenciones "
                               "de la emergencia.",
    "monto_entregado": "La cifra es el TOTAL de dinero que YA se pagó, giró o dispersó a los beneficiarios del apoyo de "
                       "este contrato (no al contratista, no honorarios, no el valor del contrato).",
    "pago_individual": "La cifra es lo que recibió UNA sola persona, hogar o negocio, o el número de una fila, por "
                       "ejemplo en un listado de pagos o de beneficiarios.",
    "afectados_o_inscritos": "La cifra cuenta afectados, damnificados, censados, inscritos, postulados o priorizados, "
                             "sin decir que ya recibieron el apoyo.",
    "previsto": "La cifra es algo previsto o pendiente: meta, cupo, programado, presupuestado, valor o saldo del "
                "contrato, o lo que falta por pagar.",
    "otro": "Otra cosa: honorarios o pagos al contratista, fechas, cédulas, NIT, códigos, numerales, artículos, "
            "porcentajes, cantidades de bienes u otra cifra que no es una entrega a beneficiarios.",
}


def preguntas() -> dict:
    base = ("`fragmento` es un pedazo de un documento de ejecución (informe, acta, orden de pago o cuenta de cobro) de "
            "`contrato`, un contrato público colombiano para entregar apoyos tras el sismo. `cifra` es un número que "
            "aparece en el fragmento")
    return {
        "clase": {"type": "choice", "instructions": f"{base}. ¿Qué representa `cifra`?", "criteria": CLASES},
        "acumulado": {"type": "noul",
                      "instructions": f"{base}. Si `cifra` es una entrega, ¿es un total acumulado desde el inicio del "
                                      "contrato o del programa (y no solo de un mes, un periodo o un lote)?"},
    }


def numero(m: re.Match) -> tuple[float | None, bool]:
    """(valor, es_plata). Ignora porcentajes, años y números de documento."""
    pesos, cuerpo, sufijo = m.group(1), m.group(2), (m.group(3) or "").strip().lower()
    if sufijo == "%":
        return None, False
    limpio = re.sub(r"[.,]", "", cuerpo)
    if not limpio.isdigit():
        return None, False
    v = float(limpio)
    if sufijo == "millones":
        v *= 1_000_000
    es_plata = bool(pesos) or sufijo in ("pesos", "millones") or v >= 1_000_000
    if not es_plata and (2020 <= v <= 2030 or v < 2 or v > 2_000_000):
        return None, False
    if not es_plata and len(limpio) >= 7 and not re.search(r"[.,]", cuerpo):
        return None, False                         # cédula, NIT o radicado sin separadores
    return v, es_plata


def candidatos(texto: str) -> list[dict]:
    t = " ".join(texto.split())
    vistos, salida = set(), []
    for m in CIFRA.finditer(t):
        v, es_plata = numero(m)
        if v is None:
            continue
        a, b = max(0, m.start() - VENTANA), min(len(t), m.end() + VENTANA)
        frag = t[a:b]
        if not PALABRAS.search(frag):
            continue
        k = (v, es_plata)
        if k in vistos:
            continue
        vistos.add(k)
        salida.append({"valor": v, "es_plata": es_plata, "cifra": m.group(0).strip(), "fragmento": frag})
        if len(salida) >= MAX_POR_DOC:
            break
    return salida


def sin_tildes(s: str | None) -> str:
    s = unicodedata.normalize("NFKD", s or "")
    return "".join(ch for ch in s if not unicodedata.combining(ch)).upper().strip()


def codigos(con) -> dict[tuple[str, str], str]:
    """(MUNICIPIO, DEPARTAMENTO) sin tildes -> DIVIPOLA, del RUD. Por nombre Y departamento: nunca solo por nombre."""
    return {(sin_tildes(m), sin_tildes(d)): c for c, m, d in
            con.execute("SELECT DISTINCT divipola, municipio, departamento FROM rud_municipio WHERE divipola IS NOT NULL")}


def crear_tabla(con) -> None:
    con.execute("""CREATE TABLE IF NOT EXISTS entregas_informes (
        id_documento TEXT NOT NULL, contrato_id TEXT NOT NULL, cifra TEXT NOT NULL, valor REAL NOT NULL,
        es_plata INTEGER NOT NULL, clase TEXT, probabilidad REAL, acumulado REAL,
        fragmento TEXT,                               -- solo local: nunca se exporta
        PRIMARY KEY (id_documento, cifra))""")
    # resumen por contrato: lo que el operador reporta como entregado (también si solo hay plata y no personas)
    con.execute("""CREATE TABLE IF NOT EXISTS entregas_contrato (
        contrato_id TEXT PRIMARY KEY, municipio TEXT, divipola TEXT, beneficiarios INTEGER, monto REAL,
        documento_beneficiarios TEXT, documento_monto TEXT, fecha TEXT, en_ayudas INTEGER NOT NULL)""")


async def clasificar(con, filas: list[dict], args) -> Counter:
    cache, sem, stats = jev.abrir_cache(), asyncio.Semaphore(args.concurrencia), Counter()
    q = preguntas()

    async def uno(cli, f, c):
        estado = {"contrato": {"objeto": (f["objeto"] or "")[:500], "municipio": f["municipio"], "entidad": f["entidad"]},
                  "documento": f["categoria"], "fragmento": c["fragmento"], "cifra": c["cifra"]}
        try:
            resp, de_cache = await jev.preguntar(cli, sem, cache, estado, q, f["id_documento"], VERSION, "entregas")
        except Exception as ex:
            stats["error"] += 1
            print(f"  ! {f['id_documento']}: {str(ex)[:160]}", flush=True)
            return
        stats["cache" if de_cache else "llamadas"] += 1
        a = resp.get("answers", {})
        cl = (a.get("clase") or {}).get("choice")
        p = ((a.get("clase") or {}).get("probabilities") or {}).get(cl, 0.0) if cl else 0.0
        acu = (a.get("acumulado") or {}).get("noul")
        con.execute("INSERT OR REPLACE INTO entregas_informes VALUES (?,?,?,?,?,?,?,?,?)",
                    (f["id_documento"], f["contrato_id"], c["cifra"], c["valor"], int(c["es_plata"]), cl, round(p, 3),
                     None if acu is None else round(acu, 3), c["fragmento"]))
        stats[cl or "sin_respuesta"] += 1

    trabajos = []
    for f in filas:
        texto = ""
        try:
            _, texto = extraer_texto(Path(f["ruta_local"]), f["id_documento"])
        except Exception:
            stats["sin_texto"] += 1
            continue
        cs = candidatos(texto or "")
        stats["documentos_con_cifras"] += bool(cs)
        trabajos += [(f, c) for c in cs]
    print(f"Cifras candidatas: {len(trabajos):,} en {stats['documentos_con_cifras']} documentos", flush=True)
    async with jev.cliente() as cli:
        await asyncio.gather(*(uno(cli, f, c) for f, c in trabajos))
    con.commit()
    return stats


def mejor(cifras: list[dict], clase: str, es_plata: bool) -> dict | None:
    """La cifra más alta de esa clase con probabilidad >= UMBRAL (>= 0.95 si las hay). Es un piso: si el informe
    reporta por periodos sin acumulado, la más alta es menor que el total."""
    ok = [c for c in cifras if c["clase"] == clase and c["probabilidad"] >= UMBRAL and bool(c["es_plata"]) == es_plata]
    if not ok:
        return None
    ok = [c for c in ok if c["probabilidad"] >= 0.95] or ok          # entre cifras parecidas, las más seguras
    return max(ok, key=lambda c: c["valor"])          # un acumulado solo crece: la más alta es la más reciente


def consolidar(con) -> Counter:
    stats = Counter()
    con.execute("DELETE FROM ayudas WHERE fuente_id = ?", (FUENTE_ID,))
    con.execute("DELETE FROM entregas_contrato")
    upsert(con, "fuentes", {"id": FUENTE_ID, "nombre": "Informes de ejecución de contratos locales que entregan apoyos (SECOP)",
                            "tipo": "secop", "url": "https://www.colombiacompra.gov.co/secop-ii"})
    cod = codigos(con)
    # programas+ciudad que ya tienen una ayuda agregada real de otra fuente (el tablero de Cali): no se suman dos veces
    ya = {(r[0], r[1]) for r in con.execute(
        "SELECT programa_id, municipio FROM ayudas WHERE es_agregada = 1 AND fuente <> 'sintetico' AND fuente_id <> ?",
        (FUENTE_ID,))}
    por_contrato = defaultdict(list)
    for r in con.execute("""SELECT x.*, d.fecha_carga FROM entregas_informes x JOIN documentos d ON d.id_documento = x.id_documento"""):
        por_contrato[r["contrato_id"]].append(dict(r))
    for cid, cifras in por_contrato.items():
        k = con.execute("""SELECT c.*, (SELECT cp.programa_id FROM contrato_programa cp WHERE cp.contrato_id = c.id_contrato
                                        ORDER BY cp.programa_id LIKE 'linea_%', cp.programa_id LIMIT 1) AS programa
                           FROM contratos c WHERE c.id_contrato = ?""", (cid,)).fetchone()
        n, plata = mejor(cifras, "beneficiarios_atendidos", False), mejor(cifras, "monto_entregado", True)
        divipola = cod.get((sin_tildes(k["municipio"]), sin_tildes(k["departamento"])))
        docs = [d for d in ((n or {}).get("id_documento"), (plata or {}).get("id_documento")) if d]
        fecha = max((c["fecha_carga"] or "" for c in cifras if c["id_documento"] in docs), default="") or None
        if n or plata:
            con.execute("INSERT OR REPLACE INTO entregas_contrato VALUES (?,?,?,?,?,?,?,?,0)",
                        (cid, k["municipio"], divipola, int(n["valor"]) if n else None, plata["valor"] if plata else None,
                         (n or {}).get("id_documento"), (plata or {}).get("id_documento"), fecha))
        if not n:
            stats["solo_plata" if plata else "sin_entregas_confiables"] += 1
            continue
        programa = next((p for p in (k["programa"], k["programa_id"]) if p and
                         con.execute("SELECT 1 FROM programas WHERE id = ?", (p,)).fetchone()), None)
        if (programa, k["municipio"]) in ya:
            stats["ya_en_otra_fuente"] += 1
            continue
        fuente_doc = n["id_documento"]
        upsert(con, "ayudas", {
            "id": f"inf_{cid}", "id_protegido": None, "entidad_id": k["entidad_id"], "programa_id": programa,
            "monto": plata["valor"] if plata else None, "tipo": "transferencia",
            "fecha": fecha,
            "fuente": "secop", "fuente_id": FUENTE_ID, "estado": "reportada", "estado_fuente": "informe_operador",
            "municipio": k["municipio"] if divipola else None, "divipola": divipola, "departamento": None,
            "comuna": None, "es_agregada": 1, "n_beneficiarios": int(n["valor"]), "referencia_origen": fuente_doc,
        })
        con.execute("UPDATE entregas_contrato SET en_ayudas = 1 WHERE contrato_id = ?", (cid,))
        stats["ayudas_agregadas"] += 1
        stats["sin_municipio_conocido"] += divipola is None
    completar_departamento(con)
    con.commit()
    return stats


def main() -> None:
    consola_utf8()
    ap = argparse.ArgumentParser()
    ap.add_argument("--concurrencia", type=int, default=16)
    ap.add_argument("--limite", type=int, default=0)
    args = ap.parse_args()
    if not jev.hay_llave():
        sys.exit("Falta TYPESAFE_API_KEY (../.env)")
    con = conectar()
    crear_tabla(con)
    filas = [dict(r) for r in con.execute(f"""
        SELECT d.id_documento, d.ruta_local, d.categoria, d.contrato_id, c.objeto, c.municipio, e.nombre AS entidad
        FROM documentos d JOIN contratos c ON c.id_contrato = d.contrato_id JOIN entidades e ON e.id = c.entidad_id
        WHERE c.canaliza_apoyos = 1 AND e.orden = 'Territorial' AND d.ruta_local IS NOT NULL
          AND d.categoria IN ({",".join("?" * len(CATEGORIAS_EJECUCION))})
        ORDER BY d.id_documento""", CATEGORIAS_EJECUCION)]
    if args.limite:
        filas = filas[: args.limite]
    print(f"Documentos de ejecución de contratos locales que entregan apoyos: {len(filas)}", flush=True)
    print("Clasificación:", dict(asyncio.run(clasificar(con, filas, args))), flush=True)
    print("Consolidación:", dict(consolidar(con)), flush=True)
    print("Entregas reportadas por contrato:")
    for r in con.execute("""SELECT municipio, contrato_id, beneficiarios, monto, en_ayudas FROM entregas_contrato
                            ORDER BY municipio, contrato_id"""):
        print(f"  {r[0] or '(sin municipio)':14} {r[1]:22} beneficiarios {r[2] or 0:>7,}  plata ${(r[3] or 0):>16,.0f}"
              f"  {'→ ayuda agregada' if r[4] else '(sin número de beneficiarios: solo para validar)'}")


if __name__ == "__main__":
    main()
