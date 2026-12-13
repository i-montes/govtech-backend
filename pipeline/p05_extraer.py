"""
Paso 5. Extrae campos del texto de los documentos descargados (reglas, sin modelos externos).

Por documento guarda en `extracciones` (un valor por campo):
  valor_pago          $ a pagar / cobrado / pagado (cuentas de cobro, informes, órdenes de pago)
  valor_adicion       $ adicionado (modificaciones)
  ibc                 ingreso base de cotización (planillas)
  periodo_inicio/fin  periodo que cubre el informe o el cobro
  cumplimiento        1 si certifica cumplimiento / recibido a satisfacción, 0 si dice que no cumplió
  beneficiario_pago   a favor de quién es el pago
  operador            operadores de pago nombrados (MOVII, SUPERGIROS, EFECTY...)
  n_beneficiarios     número de beneficiarios / giros / familias que reporta
  monto_dispersado    $ girado / dispersado / transferido

Y deja en contratos.operador_mencionado los operadores que aparecen en sus documentos.

    python piloto_cali/p05_extraer.py
"""

from __future__ import annotations

import re
from collections import defaultdict
from pathlib import Path

from comun import conectar, consola_utf8, extraer_texto, norm

MESES = {"ENERO": 1, "FEBRERO": 2, "MARZO": 3, "ABRIL": 4, "MAYO": 5, "JUNIO": 6, "JULIO": 7, "AGOSTO": 8,
         "SEPTIEMBRE": 9, "SETIEMBRE": 9, "OCTUBRE": 10, "NOVIEMBRE": 11, "DICIEMBRE": 12}
MES_RX = "|".join(MESES)

RX_PESOS = re.compile(r"\$\s*([0-9]{1,3}(?:[.,][0-9]{3})+(?:[.,][0-9]{1,2})?|[0-9]{4,}(?:[.,][0-9]{1,2})?)")
RX_VALOR_PAGO = re.compile(r"VALOR (?:A PAGAR|DEL PAGO|DE LA CUOTA|CUOTA|A COBRAR|DE LA CUENTA|BRUTO|NETO A PAGAR|"
                           r"PAGADO|DEL PERIODO|MENSUAL|DEL DESEMBOLSO)|TOTAL A PAGAR|PAGO POR VALOR DE|"
                           r"(?:POR|LA) SUMA DE")
RX_ADICION = re.compile(r"ADICION(?:AR|A)?\b.{0,80}?(?:VALOR|SUMA)|VALOR (?:DE LA )?ADICION")
RX_IBC = re.compile(r"(?:\bIBC\b|INGRESO BASE DE COTIZACION)\D{0,40}?([0-9]{1,3}(?:[.,][0-9]{3})+|[0-9]{6,})")
RX_RANGO = re.compile(rf"\b(\d{{1,2}})\s+(?:DE\s+)?({MES_RX})(?:\s+(?:DE|DEL)\s+(20\d\d))?\s+(?:AL|HASTA(?: EL)?|A)\s+"
                      rf"(?:EL\s+)?(\d{{1,2}})\s+(?:DE\s+)?({MES_RX})(?:\s+(?:DE|DEL)\s+(20\d\d))?")
RX_CUMPLE = re.compile(r"CUMPLIO (?:A|CON) (?:ENTERA )?SATISFACCION|A ENTERA SATISFACCION|RECIBIDO A SATISFACCION|"
                       r"CUMPLE A SATISFACCION|CERTIFICA QUE .{0,250}?CUMPLI")
RX_NO_CUMPLE = re.compile(r"NO CUMPLIO|INCUMPLI(?:O|MIENTO)|NO SE RECIBE A SATISFACCION")
RX_BENEF_PAGO = re.compile(r"(?:A FAVOR DE|BENEFICIARIO(?: DEL PAGO)?|PAGUESE A|PAGAR A)\s*:?\s*"
                           r"([A-Z][A-Z0-9.&\- ]{4,80}?)(?=\s+(?:NIT|C\.?C\.?|CEDULA|IDENTIFICAD|CON |POR |IDENTIFICACION)|\s*[,;:]|\s+\d)")
OPERADORES = ["MOVII", "SUPERGIROS", "SUPER GIROS", "EFECTY", "MATRIX GIROS", "GIROS Y FINANZAS", "DAVIPLATA",
              "NEQUI", "SURED", "PAGATODO", "PAGA TODO", "POWWI", "APOSTAR", "RED DE SERVICIOS DE OCCIDENTE", "GANA"]
RX_OPERADOR = re.compile(r"\b(" + "|".join(re.escape(o) for o in OPERADORES) + r"|MOVI)\b")
RX_N_BENEF = re.compile(r"\b(\d{1,3}(?:[.,]\d{3})+|\d{2,6})\s+(BENEFICIARIOS|FAMILIAS|HOGARES|PERSONAS|GIROS|"
                        r"TRANSFERENCIAS|DESEMBOLSOS|UNIDADES PRODUCTIVAS|COMERCIANTES)")
RX_DISPERSADO = re.compile(r"(?:GIRAD|DISPERSAD|TRANSFERID|DESEMBOLSAD|ENTREGAD)[OA]S?|"
                           r"SE (?:GIRARON|DISPERSARON|TRANSFIRIERON|DESEMBOLSARON|ENTREGARON)")

CATS_PAGO = {"cuenta_cobro", "informe_supervision", "informe_contratista", "orden_pago", "otro", "paquete_contractual"}


def a_pesos(s: str) -> float | None:
    s = s.strip()
    m = re.match(r"^(.*?)([.,]\d{1,2})$", s)
    if m and not re.search(r"[.,]\d{3}$", s):
        s = m.group(1)
    d = re.sub(r"\D", "", s)
    return float(d) if d else None


def pesos_tras(rx: re.Pattern, t: str, ventana: int = 160) -> tuple[float | None, str | None]:
    """Primer monto en $ después de cada coincidencia de rx; devuelve el mayor (evita subtotales)."""
    mejor, ctx = None, None
    for m in rx.finditer(t):
        trozo = t[m.end(): m.end() + ventana]
        p = RX_PESOS.search(trozo)
        if p:
            v = a_pesos(p.group(1))
            if v and 1000 <= v < 1e13 and (mejor is None or v > mejor):
                mejor, ctx = v, t[max(0, m.start() - 40): m.end() + p.end() + 10]
    return mejor, ctx


def extraer(t: str, categoria: str) -> dict[str, tuple]:
    """Devuelve {campo: (valor_num, valor_txt, contexto)}."""
    out: dict[str, tuple] = {}
    if categoria in CATS_PAGO:
        v, ctx = pesos_tras(RX_VALOR_PAGO, t)
        if v:
            out["valor_pago"] = (v, None, ctx)
    if categoria == "modificacion":
        v, ctx = pesos_tras(RX_ADICION, t, 200)
        if v:
            out["valor_adicion"] = (v, None, ctx)
    if categoria == "seguridad_social" or "PLANILLA" in t[:600]:
        m = RX_IBC.search(t)
        if m:
            out["ibc"] = (a_pesos(m.group(1)), None, t[max(0, m.start() - 30): m.end() + 10])
    m = RX_RANGO.search(t[:6000])
    if m:
        a1 = m.group(3) or m.group(6) or "2026"
        a2 = m.group(6) or a1
        try:
            out["periodo_inicio"] = (None, f"{a1}-{MESES[m.group(2)]:02d}-{int(m.group(1)):02d}", m.group(0))
            out["periodo_fin"] = (None, f"{a2}-{MESES[m.group(5)]:02d}-{int(m.group(4)):02d}", m.group(0))
        except ValueError:
            pass
    if categoria.startswith("informe"):
        if RX_NO_CUMPLE.search(t):
            out["cumplimiento"] = (0, None, RX_NO_CUMPLE.search(t).group(0))
        elif RX_CUMPLE.search(t):
            out["cumplimiento"] = (1, None, RX_CUMPLE.search(t).group(0)[:160])
    m = RX_BENEF_PAGO.search(t)
    if m:
        out["beneficiario_pago"] = (None, m.group(1).strip(), t[max(0, m.start() - 20): m.end() + 20])
    ops = sorted({("MOVII" if o == "MOVI" else o.replace("SUPER GIROS", "SUPERGIROS").replace("PAGA TODO", "PAGATODO"))
                  for o in RX_OPERADOR.findall(t)})
    if ops:
        m = RX_OPERADOR.search(t)
        out["operador"] = (None, ",".join(ops), t[max(0, m.start() - 80): m.end() + 80])
    ns = [(a_pesos(m.group(1)), m) for m in RX_N_BENEF.finditer(t)]
    ns = [(n, m) for n, m in ns if n and 2 <= n <= 500_000]
    if ns:
        n, m = max(ns, key=lambda x: x[0])
        out["n_beneficiarios"] = (n, m.group(2), t[max(0, m.start() - 60): m.end() + 30])
    v, ctx = pesos_tras(RX_DISPERSADO, t, 120)
    if v:
        out["monto_dispersado"] = (v, None, ctx)
    return out


def main() -> None:
    consola_utf8()
    con = conectar()
    filas = con.execute("""SELECT id_documento, contrato_id, categoria, ruta_local FROM documentos
                           WHERE ruta_local IS NOT NULL""").fetchall()
    con.execute("DELETE FROM extracciones WHERE metodo = 'regex'")
    conteo = defaultdict(int)
    ops_contrato: dict[str, set] = defaultdict(set)
    for f in filas:
        ruta = Path(f["ruta_local"])
        if not ruta.exists():
            continue
        try:
            _, texto = extraer_texto(ruta, f["id_documento"])
        except Exception:
            continue
        t = norm(texto)
        if len(t) < 40:
            continue
        for campo, (vn, vt, ctx) in extraer(t, f["categoria"] or "otro").items():
            con.execute("INSERT OR REPLACE INTO extracciones VALUES (?,?,?,?,?, 'regex')",
                        (f["id_documento"], campo, vn, vt, (ctx or "")[:300]))
            conteo[campo] += 1
            if campo == "operador" and f["contrato_id"]:
                ops_contrato[f["contrato_id"]].update(vt.split(","))
    for cid, ops in ops_contrato.items():
        con.execute("UPDATE contratos SET operador_mencionado = ? WHERE id_contrato = ?", (",".join(sorted(ops)), cid))
    con.commit()
    print(f"Extracción sobre {len(filas)} documentos descargados")
    for k, v in sorted(conteo.items(), key=lambda x: -x[1]):
        print(f"  {k:20s} {v:6d}")
    print(f"  contratos con operador nombrado: {len(ops_contrato)}")


if __name__ == "__main__":
    main()
