"""
Paso 11c. Acto de asignación: ¿hay un acto administrativo publicado que asigne el apoyo a beneficiarios?

La norma que crea un programa (decreto, resolución de procedimiento) no basta para dar un subsidio: hace falta un
acto que asigne la plata a un corte o a un listado de beneficiarios (resolución de reconocimiento, circular, acta de
comité que aprueba el listado, orden de pago). Este paso lo busca en los documentos ya descargados de los contratos de
cada programa:

  1. El código toma los pasajes que citan un acto (resolución, acta, circular, acuerdo, decreto, comité, junta) cerca de
     palabras de asignación (asigna, reconoce, aprueba, listado, corte, beneficiarios, focalización).
  2. Jev decide qué es cada pasaje (Choice):
       asigna_a_beneficiarios · describe_procedimiento · aprueba_linea · otro_acto
     Un acto de asignación tiene que estar identificado (número o fecha); si no, cuenta como procedimiento.
  3. Queda todo en `actos_asignacion`; p15 arma con eso el eslabón «asignación».

    python piloto_cali/p11c_asignacion.py
"""

from __future__ import annotations

import asyncio
import re
from collections import Counter
from pathlib import Path

import jev
from comun import RAIZ, conectar, consola_utf8, extraer_texto

VERSION = "asignacion-v2"
UMBRAL = 0.7
MAX_CAND = 25
VENTANA = 450

DDL = """CREATE TABLE IF NOT EXISTS actos_asignacion (
    programa_id TEXT NOT NULL, n INTEGER NOT NULL, documento_id TEXT, contrato_id TEXT, acto TEXT, pasaje TEXT,
    tipo TEXT, probabilidad REAL, metodo TEXT, fecha_acto TEXT, PRIMARY KEY (programa_id, n))"""
MESES = {"ENERO": 1, "FEBRERO": 2, "MARZO": 3, "ABRIL": 4, "MAYO": 5, "JUNIO": 6, "JULIO": 7, "AGOSTO": 8,
         "SEPTIEMBRE": 9, "SETIEMBRE": 9, "OCTUBRE": 10, "NOVIEMBRE": 11, "DICIEMBRE": 12}
RX_FECHA = re.compile(r"(\d{1,2})\s+DE\s+([A-ZÁÉÍÓÚ]+)\s+DE(?:L)?\s+(20\d\d)", re.I)
RX_FECHA_ISO = re.compile(r"(20\d\d)[-/](\d{2})[-/](\d{2})")


def fecha_de(texto: str) -> str | None:
    """«14 de septiembre de 2026» o «2026-11-10» → 2026-09-14 / 2026-11-10."""
    m = RX_FECHA.search(texto or "")
    if m and m.group(2).upper().replace("Í", "I") in MESES:
        return f"{m.group(3)}-{MESES[m.group(2).upper().replace('Í', 'I')]:02d}-{int(m.group(1)):02d}"
    m = RX_FECHA_ISO.search(texto or "")
    return f"{m.group(1)}-{m.group(2)}-{m.group(3)}" if m else None

RX_ACTO = re.compile(r"\b(RESOLUCI[OÓ]N|ACTA|CIRCULAR|ACUERDO|DECRETO|COMIT[EÉ]\s+\w+|JUNTA\s+DIRECTIVA)\b", re.I)
RX_ASIGNA = re.compile(r"asign|reconoc|aprob|listado|corte\b|benefici|focaliz|seleccion|desembols|orden de pago|giro", re.I)
RX_NUMERO = re.compile(r"(RESOLUCI[OÓ]N|ACTA|CIRCULAR|ACUERDO|DECRETO)\s*(?:No\.?|N[°º]|N[UÚ]MERO)?\s*([\d][\d.\-]*)"
                       r"(?:\s*(?:DEL?|DE FECHA)?\s*(\d{1,2}\s+DE\s+\w+\s+DE\s+20\d\d|20\d\d))?", re.I)
# declaratorias y trámites que no asignan nada: no se le preguntan a Jev
RX_NO = re.compile(r"calamidad p[uú]blica|urgencia manifiesta|emergencia econ[oó]mica|situaci[oó]n de desastre|"
                   r"justifica (una|la) contrataci[oó]n|disponibilidad presupuestal|delegaci[oó]n", re.I)

CRITERIOS = {
    "asigna_a_beneficiarios": "El pasaje cita un acto concreto YA EXPEDIDO (con número o fecha) que asigna, reconoce, aprueba "
                              "o paga el apoyo a beneficiarios concretos: un listado, un corte, un número de personas, hogares "
                              "o negocios, o un monto entregado.",
    "describe_procedimiento": "El pasaje describe cómo se asignará o pagará el apoyo (mediante resolución, acta, desembolsos, "
                              "actas de inicio o de entrega) sin citar un acto concreto ya expedido que asigne a beneficiarios.",
    "aprueba_linea": "El pasaje cita un acto que crea o aprueba el programa, la línea de apoyo, el proyecto, sus reglas o su "
                     "presupuesto, pero no asigna el apoyo a beneficiarios concretos.",
    "otro_acto": "El pasaje cita otro tipo de acto: declaratoria de calamidad o urgencia, justificación de la contratación, "
                 "trámite presupuestal, delegación, o algo que no tiene que ver con dar el apoyo.",
}


def candidatos(texto: str) -> list[tuple[str, str]]:
    """(acto, pasaje) que citan un acto cerca de palabras de asignación."""
    t = " ".join(texto.split())
    out, vistos = [], set()
    for m in RX_ACTO.finditer(t):
        a, b = max(0, m.start() - VENTANA // 2), min(len(t), m.end() + VENTANA // 2)
        pasaje = t[a:b]
        if not RX_ASIGNA.search(pasaje) or RX_NO.search(t[max(0, m.start() - 80):m.end() + 160]):
            continue
        num = RX_NUMERO.search(t, m.start(), min(len(t), m.end() + 120))
        acto = " ".join(x for x in (num.group(1), num.group(2), num.group(3) or "") if x).strip() if num else m.group(0)
        k = (acto.upper(), pasaje[VENTANA // 2 - 40: VENTANA // 2 + 40].upper())
        if k in vistos or acto.upper() in {v[0] for v in vistos if len(acto) > 12}:
            continue
        vistos.add(k)
        out.append((acto, pasaje))
    return out


async def main() -> None:
    consola_utf8()
    con = conectar()
    con.execute(DDL)
    programas = [r[0] for r in con.execute(
        "SELECT programa_id FROM programa_atributos WHERE programa_id NOT LIKE 'privado\\_%' ESCAPE '\\' "
        "UNION SELECT programa_id FROM programa_derivado")]
    cache, sem, stats = jev.abrir_cache(), asyncio.Semaphore(6), Counter()
    if not jev.hay_llave():
        raise SystemExit("Falta TYPESAFE_API_KEY")
    filas = []
    async with jev.cliente() as cli:
        async def uno(pid: str):
            docs = con.execute(
                """SELECT d.id_documento, d.contrato_id, d.ruta_local FROM documentos d
                   WHERE d.ruta_local IS NOT NULL AND d.contrato_id IN
                         (SELECT contrato_id FROM contrato_programa WHERE programa_id = ? AND relacion IN ('ejecuta','constituye'))
                   ORDER BY d.fecha_carga""", (pid,)).fetchall()
            cands, vistos = [], set()
            for did, cid, ruta in docs:
                try:
                    _, texto = extraer_texto(Path(ruta), did)
                except Exception:
                    continue
                for acto, pasaje in candidatos(texto or ""):
                    if acto.upper() in vistos:
                        continue
                    vistos.add(acto.upper())
                    cands.append((did, cid, acto, pasaje))
            cands = cands[:MAX_CAND]
            if not cands:
                stats["sin_candidatos"] += 1
                return
            nombre = con.execute("SELECT nombre FROM programa_atributos WHERE programa_id = ? UNION "
                                 "SELECT nombre FROM programa_derivado WHERE programa_id = ?", (pid, pid)).fetchone()
            estado = {"programa": (nombre[0] if nombre else pid)[:300],
                      "pasajes": [{"acto": a, "pasaje": p} for _, _, a, p in cands]}
            q = {f"p{i}": {"type": "choice", "criteria": CRITERIOS, "instructions": (
                f"Pasaje de un documento de un contrato del programa `programa`. Mira el acto `pasajes[{i}].acto` en "
                f"`pasajes[{i}].pasaje`: ¿qué hace ese acto frente al apoyo que entrega el programa?")}
                for i in range(len(cands))}
            try:
                resp, de_cache = await jev.preguntar(cli, sem, cache, estado, q, pid, VERSION)
            except Exception as e:
                stats["error"] += 1
                print(f"  ! {pid}: {str(e)[:160]}", flush=True)
                return
            stats["cache" if de_cache else "llamadas"] += 1
            for i, (did, cid, acto, pasaje) in enumerate(cands):
                a = resp["answers"].get(f"p{i}")
                if not a:
                    continue
                pr = a["probabilities"][a["choice"]]
                tipo = a["choice"] if pr >= UMBRAL else "dudoso"
                # un acto de asignación tiene que estar identificado (número o fecha); si no, es un procedimiento
                if tipo == "asigna_a_beneficiarios" and not re.search(r"\d", acto):
                    tipo = "describe_procedimiento"
                stats[tipo] += 1
                # la fecha del acto: la que trae su número; si no, la primera fecha cerca del acto en el pasaje
                fecha = fecha_de(acto) or fecha_de(pasaje[VENTANA // 2 - 40: VENTANA // 2 + 160])
                filas.append((pid, i + 1, did, cid, acto, pasaje[:500], tipo, round(pr, 3), "jev", fecha))

        await asyncio.gather(*(uno(p) for p in programas))
    con.execute("DELETE FROM actos_asignacion")
    con.executemany("INSERT INTO actos_asignacion (programa_id, n, documento_id, contrato_id, acto, pasaje, tipo, probabilidad, "
                    "metodo, fecha_acto) VALUES (?,?,?,?,?,?,?,?,?,?)", filas)
    con.commit()
    print(f"Programas: {len(programas)} · " + ", ".join(f"{k}={v}" for k, v in sorted(stats.items())))
    for r in con.execute("""SELECT programa_id, tipo, count(*), group_concat(acto, ' | ') FROM actos_asignacion
                            WHERE tipo IN ('asigna_a_beneficiarios','aprueba_linea') GROUP BY 1, 2 ORDER BY 1, 2"""):
        print(f"  {r[0]:34s} {r[1]:24s} {r[2]:>3}  {r[3][:150]}")


if __name__ == "__main__":
    asyncio.run(main())
