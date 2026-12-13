"""
Exporta la base del pipeline histórico (pipeline/datos/piloto.db) al esquema D1 de Verídia.

Escribe archivos SQL comprimidos (.sql.gz) en `datos/d1/reales/` y `datos/d1/sinteticos/`, uno por tabla y en orden de llaves foráneas, con
`INSERT … ON CONFLICT DO UPDATE`: los datos del pipeline tienen prioridad sobre lo que ya haya en D1, pero no se
borra nada (un REPLACE borraría filas referenciadas por otras tablas).

Qué NO se exporta, a propósito:
  - en `reales/`, nada de beneficiarios, ayudas individuales ni confirmaciones: en el piloto son sintéticos. Van en
    `sinteticos/`, marcados con `sintetico = 1` y la fuente `sintetico_p12` (las vistas públicas no los cuentan).
    Los contratos, documentos, facturas y programas son reales y nunca van marcados como sintéticos.
  - alertas sobre ayudas sintéticas y alertas sólo de programa (Verídia exige ayuda o contrato).
  - el documento del contratista cuando es persona natural (cédula), y el texto de gestión y evidencia de los
    informes (puede nombrar a terceros; el documento sigue en SECOP).
  - `ruta_local` de los documentos (es una ruta de este equipo, no una llave de R2) ni su `resumen_texto`.

Cargar en el D1 local:   bun scripts/db-local.ts cargar [--sinteticos]
Cargar en el D1 remoto:  ver README, sección «Datos del pipeline histórico».

    python pipeline/exportar_d1.py [--db pipeline/datos/piloto.db] [--salida datos/d1]
"""

from __future__ import annotations

import argparse
import gzip
import json
import re
import sqlite3
import sys
from datetime import datetime, timezone
from pathlib import Path

AQUI = Path(__file__).resolve().parent
RAIZ = AQUI.parent
MAX_BYTES = 90_000          # D1 acepta sentencias de hasta 100 KB
ID_ALERTAS = 1_000_000      # alertas del pipeline: ids propios


def _sal() -> bytes:
    """La sal del piloto (PILOTO_SAL o ~/.piloto_cali/sal), la misma de p12. Nunca se imprime."""
    import os
    v = os.environ.get("PILOTO_SAL")
    if v:
        return v.encode()
    ruta = Path.home() / ".piloto_cali" / "sal"
    if not ruta.exists():
        sys.exit("Falta la sal del piloto (PILOTO_SAL o ~/.piloto_cali/sal): sin ella no se pueden ocultar los nodos de personas")
    return ruta.read_text(encoding="ascii").strip().encode()


def nodo_publico(v, sal: bytes):
    """`ctr:<cédula>` de un contratista persona natural → `ctr:pn-<12 hex>` (HMAC con la sal): el mismo nodo en todos
    sus flujos, sin el número. Los NIT de empresas y cualquier otro nodo quedan igual."""
    import hashlib
    import hmac
    if isinstance(v, str) and v.startswith("ctr:") and es_persona_natural(v[4:]):
        return "ctr:pn-" + hmac.new(sal, normalizar_documento(v[4:]).encode(), hashlib.sha256).hexdigest()[:12]
    return v


# Copia de comun.py (este script no lo importa). Números de documento de contratistas y entidades: un solo formato (igual que src/lib/documentos.ts del backend).
# Orden Administrativa DIAN 0004 de 1989: NIT de persona jurídica de 800.000.000 a 999.999.999; el de una persona
# natural es su cédula (y los rangos 600.000.000–799.999.999 eran de personas naturales); dígito de verificación
# módulo 11 con pesos 3, 7, 13, 17, 19, 23, 29, 37, 41, 43, 47, 53, 59, 67, 71 desde el último dígito.
_PESOS_DV = (3, 7, 13, 17, 19, 23, 29, 37, 41, 43, 47, 53, 59, 67, 71)
_RX_CON_GUION = re.compile(r"([\d.,\s]+?)\s*-\s*(\d)")


def digito_verificacion(base: str) -> int:
    r = sum(int(d) * _PESOS_DV[i] for i, d in enumerate(reversed(base))) % 11
    return 11 - r if r > 1 else r


def normalizar_documento(valor) -> str | None:
    """'16.123.456' → '16123456'; '899999466-8' → '899999466'; '8903990113' → '890399011' (si el dígito cuadra);
    sin ceros a la izquierda; letras en mayúscula; None si no trae dígitos ('No Definido')."""
    s = str(valor if valor is not None else "").strip().upper()
    if not re.search(r"\d", s):
        return None
    m = _RX_CON_GUION.fullmatch(s)
    if m:
        s = m.group(1)
    s = re.sub(r"[^0-9A-Z]", "", s)
    if s.isdigit():
        s = s.lstrip("0")
        if len(s) == 10 and s[0] in "89" and digito_verificacion(s[:9]) == int(s[9]):
            s = s[:9]
    return s or None


def es_nit_persona_juridica(doc: str | None) -> bool:
    return bool(doc) and len(doc) == 9 and doc.isdigit() and doc[0] in "89"


def es_persona_natural(doc) -> bool:
    """Todo documento que, normalizado, no es el NIT de una empresa: cédulas (con o sin puntos o dígito de
    verificación), pasaportes y rangos de NIT de personas naturales. Ante la duda, persona."""
    n = normalizar_documento(doc)
    return n is not None and not es_nit_persona_juridica(n)


def documento_guardable(doc) -> str | None:
    """Lo que puede salir a D1 como documento de contratista: el NIT normalizado de una empresa, o None."""
    n = normalizar_documento(doc)
    return n if es_nit_persona_juridica(n) else None


def lit(v) -> str:
    if v is None:
        return "NULL"
    if isinstance(v, bool):
        return "1" if v else "0"
    if isinstance(v, (int, float)):
        if isinstance(v, float) and (v != v or v in (float("inf"), float("-inf"))):
            return "NULL"
        return repr(v) if isinstance(v, float) else str(v)
    s = " ".join(str(v).split())            # sin saltos de línea: el cargador parte por «;» + fin de línea
    return "'" + s.replace("'", "''") + "'"


# un número de 6 a 12 cifras, seguidas o con puntos de miles (16.123.456): se compara ya normalizado con las cédulas
# factura electrónica de la DIAN: «fv» (o nc, nd, ad) + NIT del emisor en 10 cifras + consecutivo; si el emisor es una
# persona natural, ese NIT es su cédula
RX_FACTURA = re.compile(r"(?i)(?<![a-z])(fv|nc|nd|ad)(\d{10})(\d+)")
RX_NUMERO = re.compile(r"(?<![\d.])(?<!PCCNTR\.)(?<!PPI\.)(\d{1,3}(?:\.\d{3}){1,3}|\d{6,12})(?![\d])")


def es_identificador(col: str) -> bool:
    """Llaves y códigos (`id`, `*_id`, `id_*`, hashes): una cifra dentro de ellos no es una cédula y cambiarla rompe
    los enlaces. Los nodos de flujos con cédula se ocultan aparte (nodo_publico)."""
    c = col.lower()
    return c == "id" or c.startswith("id_") or c.endswith("_id") or "hash" in c or "sha" in c or c in ("referencia", "proceso", "bpin", "divipola")


class Escritor:
    def __init__(self, salida: Path, inicio: int = 0, cedulas: set[str] | None = None):
        # cédulas de contratistas personas naturales: se reemplazan por «[documento]» en cualquier texto (nombres de
        # archivo, objetos, detalles), porque a veces aparecen ahí aunque documento_contratista ya vaya vacío
        self.cedulas = cedulas or set()
        self.salida = salida
        salida.mkdir(parents=True, exist_ok=True)
        for viejo in list(salida.glob("*.sql")) + list(salida.glob("*.sql.gz")):
            viejo.unlink()
        self.n = inicio
        self.resumen = []

    def tabla(self, nombre: str, cols: list[str], pk: list[str], filas: list[dict], antes: str | None = None) -> None:
        """Upsert por `pk`. Una tabla sin llave (pk vacía) se reemplaza: `antes` borra sus filas del pipeline."""
        self.n += 1
        ruta = self.salida / f"{self.n:02d}_{nombre}.sql.gz"
        upd = [c for c in cols if c not in pk]
        if not pk:
            cola = ""
        else:
            cola = (f" ON CONFLICT ({', '.join(pk)}) DO UPDATE SET " + ", ".join(f"{c} = excluded.{c}" for c in upd)
                    if upd else f" ON CONFLICT ({', '.join(pk)}) DO NOTHING")
        cab = f"INSERT INTO {nombre} ({', '.join(cols)}) VALUES\n"
        partes, lote, tam = ([antes.rstrip(";") + ";\n"] if antes else []), [], len(cab) + len(cola)
        limpiar = (lambda v: RX_FACTURA.sub(
            lambda m: m.group(1) + "[documento]" + m.group(3) if normalizar_documento(m.group(2)) in self.cedulas else m.group(0),
            RX_NUMERO.sub(lambda m: "[documento]" if normalizar_documento(m.group(1)) in self.cedulas else m.group(0), v))) \
            if self.cedulas else None
        for f in filas:
            if limpiar:
                f = {c: (limpiar(v) if isinstance(v, str) and not es_identificador(c) else v) for c, v in f.items()}
            fila = "(" + ", ".join(lit(f.get(c)) for c in cols) + ")"
            if lote and tam + len(fila) + 2 > MAX_BYTES:
                partes.append(cab + ",\n".join(lote) + cola + ";\n")
                lote, tam = [], len(cab) + len(cola)
            lote.append(fila)
            tam += len(fila) + 2
        if lote:
            partes.append(cab + ",\n".join(lote) + cola + ";\n")
        texto = (f"-- {nombre}: {len(filas)} filas (pipeline histórico, {datetime.now(timezone.utc):%Y-%m-%d %H:%M} UTC)\n"
                 + "".join(partes))
        ruta.write_bytes(gzip.compress(texto.encode("utf-8"), mtime=0))
        self.resumen.append((nombre, len(filas), ruta.stat().st_size))


def filas(con, sql: str, args=()) -> list[dict]:
    return [dict(r) for r in con.execute(sql, args)]


def con_departamento(con, ayudas: list[dict]) -> None:
    """Completa el departamento de cada ayuda por su DIVIPOLA (último corte del RUD), nunca por el nombre del municipio."""
    if not hay(con, "rud_municipio"):
        return
    dep = {r["divipola"]: r["departamento"]
           for r in filas(con, "SELECT divipola, departamento FROM rud_municipio WHERE divipola IS NOT NULL ORDER BY fecha_corte")}
    for r in ayudas:
        if not r.get("departamento") and r.get("divipola"):
            r["departamento"] = dep.get(r["divipola"])


def hay(con, tabla: str) -> bool:
    return con.execute("SELECT 1 FROM sqlite_master WHERE name = ?", (tabla,)).fetchone() is not None


def main() -> None:
    sys.stdout.reconfigure(encoding="utf-8")
    ap = argparse.ArgumentParser(description=__doc__.split("\n")[1])
    ap.add_argument("--db", default=str(AQUI / "datos" / "piloto.db"))
    ap.add_argument("--salida", default=str(RAIZ / "datos" / "d1"))
    a = ap.parse_args()
    con = sqlite3.connect(a.db)
    con.row_factory = sqlite3.Row
    salida = Path(a.salida)
    cedulas = set()
    for t in ("contratos", "otros_contratos"):
        if hay(con, t):
            cedulas |= {normalizar_documento(d) for (d,) in con.execute(f"SELECT DISTINCT documento_contratista FROM {t}")
                        if es_persona_natural(d) and len(normalizar_documento(d)) >= 6}
    w = Escritor(salida / "reales", cedulas=cedulas)
    ahora = datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    # ---------------------------------------------------------------- catálogos
    fuentes = filas(con, "SELECT * FROM fuentes")
    TIPOS_FUENTE = {"api", "csv", "secop", "resolucion", "web", "formulario", "whatsapp"}
    for f in fuentes:
        if f["tipo"] not in TIPOS_FUENTE:
            f["tipo"] = "web"
    w.tabla("fuentes", ["id", "nombre", "tipo", "url", "fecha_corte", "descargada_en", "sha256"], ["id"], fuentes)
    ids_fuente = {f["id"] for f in fuentes}

    entidades = [{**e, "nit": normalizar_documento(e.get("nit"))} for e in filas(con, "SELECT * FROM entidades")]
    w.tabla("entidades", ["id", "nombre", "tipo", "nit", "municipio", "departamento", "orden"], ["id"], entidades)
    ids_ent = {e["id"] for e in entidades}

    # programas: los de `programas` (p01), los del catálogo (p11) y las líneas derivadas (p11b)
    progs = {p["id"]: p for p in filas(con, "SELECT * FROM programas")}
    at = {r["programa_id"]: r for r in filas(con, "SELECT * FROM programa_atributos")} if hay(con, "programa_atributos") else {}
    for pid, r in at.items():
        if pid not in progs:
            progs[pid] = {"id": pid, "nombre": r["nombre"], "entidad_id": r.get("entidad_id"), "operador_id": None,
                          "municipio": r.get("municipio"), "tipo_apoyo": r.get("tipo_apoyo"), "poblacion": r.get("poblacion"),
                          "monto_anunciado": r.get("monto_programa"), "norma": r.get("norma"),
                          "url_referencia": r.get("url_fuente"), "fuente_id": None}
    if hay(con, "programa_derivado"):
        for r in filas(con, "SELECT * FROM programa_derivado"):
            progs.setdefault(r["programa_id"], {"id": r["programa_id"], "nombre": r["nombre"], "entidad_id": None,
                                                "operador_id": None, "municipio": r.get("municipio"),
                                                "tipo_apoyo": r.get("tipo_apoyo"), "monto_anunciado": r.get("monto_anunciado"),
                                                "norma": r.get("norma"), "url_referencia": r.get("fuente_url"), "fuente_id": None})
    for p in progs.values():
        for k in ("entidad_id", "operador_id"):
            if p.get(k) not in ids_ent:
                p[k] = None
        if p.get("fuente_id") not in ids_fuente:
            p["fuente_id"] = None
    w.tabla("programas", ["id", "nombre", "entidad_id", "operador_id", "municipio", "tipo_apoyo", "poblacion",
                          "incluye_informales", "monto_anunciado", "norma", "fecha_inicio", "fecha_fin", "fuente_id",
                          "url_referencia"], ["id"], list(progs.values()))

    if at:
        pa = []
        for pid, r in at.items():
            pa.append({**r, "territorios": r.get("territorios_norm")})
        w.tabla("programa_atributos", ["programa_id", "tipo_apoyo_cat", "poblacion_etiquetas", "unidad_beneficiaria",
                                       "unidad_prob", "monto_por_beneficiario", "monto_por_beneficiario_nota", "territorios",
                                       "nombra_cali", "bpin", "norma_verificacion", "condicion_otros_apoyos", "condicion_prob",
                                       "condicion_probabilidades", "descripcion_evaluada", "modelo", "actualizado_en"],
                ["programa_id"], pa)
    if hay(con, "programa_pares"):
        pares = [r for r in filas(con, "SELECT * FROM programa_pares") if r["programa_a"] in progs and r["programa_b"] in progs]
        w.tabla("programa_pares", ["programa_a", "programa_b", "misma_unidad", "unidad_comun", "mismo_municipio",
                                   "municipio_comun", "territorio_solapa", "territorio_comun", "mismo_tipo_apoyo",
                                   "tipo_apoyo_comun", "misma_poblacion", "poblacion_comun", "misma_entidad", "entidad_comun",
                                   "mismo_operador", "operador_comun", "n_coincidencias", "alguno_menciona_condicion"],
                ["programa_a", "programa_b"], pares)

    # ---------------------------------------------------------------- contratación
    bpin_de = {}
    if hay(con, "contrato_proyecto"):
        for r in con.execute("SELECT contrato_id, group_concat(bpin, ';') FROM contrato_proyecto GROUP BY 1"):
            bpin_de[r[0]] = r[1]
    contratos = filas(con, "SELECT * FROM contratos")
    for c in contratos:
        c["documento_contratista"] = documento_guardable(c.get("documento_contratista"))
        if c.get("entidad_id") not in ids_ent:
            c["entidad_id"] = None
        if c.get("programa_id") not in progs:
            c["programa_id"] = None
        if c.get("fuente_id") not in ids_fuente:
            c["fuente_id"] = None
        c["bpin"] = bpin_de.get(c["id_contrato"])
        c["actualizado_en"] = ahora
        c["origen"] = c.get("origen") or "pipeline"
    w.tabla("contratos", ["id_contrato", "referencia", "proceso", "entidad_id", "programa_id", "contratista",
                          "documento_contratista", "tipo_contrato", "modalidad", "objeto", "valor", "valor_facturado",
                          "valor_pagado", "fecha_firma", "fecha_inicio", "fecha_fin", "estado", "municipio", "departamento",
                          "url_proceso", "origen", "valor_tablero", "fuente_id", "justificacion_modalidad", "canaliza_apoyos",
                          "operador_mencionado", "bpin", "actualizado_en"], ["id_contrato"], contratos)
    ids_c = {c["id_contrato"] for c in contratos}

    w.tabla("pagos", ["contrato_id", "id_pago", "numero_factura", "fecha_factura", "valor_total", "valor_a_pagar", "estado",
                      "pago_confirmado", "fecha_estimada_pago"], ["contrato_id", "id_pago"],
            [p for p in filas(con, "SELECT * FROM pagos") if p["contrato_id"] in ids_c])

    docs = filas(con, "SELECT * FROM documentos")
    for d in docs:
        d["ruta_local"] = None
        d["resumen_texto"] = None          # trozo del texto del PDF: puede nombrar a terceros; la API no lo publica
        if d.get("contrato_id") not in ids_c:
            d["contrato_id"] = None
    w.tabla("documentos", ["id_documento", "contrato_id", "proceso", "nombre_archivo", "extension", "tamano", "fecha_carga",
                           "url", "etapa", "categoria", "periodo", "cuota", "confianza", "metodo_clasificacion", "ruta_local",
                           "sha256", "paginas", "tiene_texto", "resumen_texto"], ["id_documento"], docs)

    ver = filas(con, "SELECT * FROM verificaciones")
    w.tabla("verificaciones", ["contrato_id", "regla", "resultado", "esperado", "observado", "detalle", "calculado_en"],
            ["contrato_id", "regla"],
            [{**v, "contrato_id": v["objeto_id"]} for v in ver if v["objeto_tipo"] == "contrato" and v["objeto_id"] in ids_c])
    agregadas = {r["id"] for r in con.execute("SELECT id FROM ayudas WHERE es_agregada = 1")}
    w.tabla("verificaciones_objeto", ["objeto_tipo", "objeto_id", "regla", "resultado", "esperado", "observado", "detalle",
                                      "calculado_en"], ["objeto_tipo", "objeto_id", "regla"],
            [v for v in ver if v["objeto_tipo"] in ("programa", "giro") or (v["objeto_tipo"] == "ayuda" and v["objeto_id"] in agregadas)])

    w.tabla("alertas", ["id", "ayuda_id", "contrato_id", "tipo", "severidad", "estado", "detalle", "creada"], ["id"],
            # ids desde 1.000.000: no pisan las alertas que Verídia crea por su cuenta (autoincrement)
            [{**r, "id": ID_ALERTAS + r["id"], "ayuda_id": None}
             for r in filas(con, "SELECT * FROM alertas WHERE contrato_id IS NOT NULL") if r["contrato_id"] in ids_c])

    # ---------------------------------------------------------------- ayudas reales (sólo agregadas)
    ay = filas(con, "SELECT * FROM ayudas WHERE es_agregada = 1 AND fuente <> 'sintetico'")
    for r in ay:
        r["id_protegido"] = None
        if r.get("programa_id") not in progs:
            r["programa_id"] = None
        if r.get("fuente_id") not in ids_fuente:
            r["fuente_id"] = None
    con_departamento(con, ay)
    w.tabla("ayudas", ["id", "id_protegido", "entidad_id", "programa_id", "monto", "tipo", "fecha", "fuente", "fuente_id",
                       "estado", "estado_fuente", "municipio", "departamento", "divipola", "comuna", "es_agregada",
                       "n_beneficiarios", "canal", "referencia_origen"], ["id"],
            [r for r in ay if r["entidad_id"] in ids_ent and (r.get("n_beneficiarios") or 0) >= 1])

    # ---------------------------------------------------------------- seguimiento
    if hay(con, "contrato_alcance"):
        w.tabla("contrato_alcance", ["contrato_id", "alcance", "probabilidad", "metodo", "programa_id", "motivo",
                                     "actualizado_en"], ["contrato_id"],
                [{**r, "actualizado_en": ahora} for r in filas(con, "SELECT * FROM contrato_alcance") if r["contrato_id"] in ids_c])
    if hay(con, "contrato_programa"):
        w.tabla("contrato_programa", ["contrato_id", "programa_id", "relacion", "fuente", "evidencia", "actualizado_en"],
                ["contrato_id", "programa_id"],
                [{**r, "actualizado_en": ahora} for r in filas(con, "SELECT * FROM contrato_programa")
                 if r["contrato_id"] in ids_c and r["programa_id"] in progs])
    if hay(con, "subsidio_resumen"):
        cols_seg = ["programa_id", "origen", "foco", "foco_regla", "en_cali", "departamento", "municipio", "unidad_beneficiaria", "operador", "girado_nacion",
                    "n_contratos", "n_contratos_marco", "valor_contratos", "pagado_secop", "n_facturas", "n_docs",
                    "n_docs_ejecucion", "beneficiarios_en_docs", "dispersado_reportado", "pagos_reportados",
                    "brecha_sin_soporte", "bpin", "mi_valor_ejecutado", "hacienda_asignado", "hacienda_comprometido",
                    "hacienda_pagado", "hacienda_detalle", "alertas_abiertas", "medidas_no_cumple", "que_se_puede_seguir",
                    "pasos_si", "pasos_aplican", "falta", "entrega_detalle", "fuente_url", "calculado_en"]
        w.tabla("programa_seguimiento", cols_seg, ["programa_id"],
                [{**r, "calculado_en": ahora} for r in filas(con, "SELECT * FROM subsidio_resumen") if r["programa_id"] in progs])
    if hay(con, "actos_asignacion"):
        w.tabla("actos_asignacion", ["programa_id", "n", "documento_id", "contrato_id", "acto", "pasaje", "tipo", "probabilidad",
                                     "metodo", "fecha_acto"], ["programa_id", "n"],
                [r for r in filas(con, "SELECT * FROM actos_asignacion") if r["programa_id"] in progs])
    if hay(con, "proyectos"):
        w.tabla("proyectos", ["id", "bpin", "nombre", "entidad", "municipio", "tipo_apoyo", "bpin_fuente", "mi_valor_total",
                              "mi_valor_ejecutado", "mi_fuente_recursos", "mi_estado", "mi_url", "fuente_url", "notas"], ["id"],
                filas(con, "SELECT * FROM proyectos"))
    if hay(con, "contrato_proyecto"):
        w.tabla("contrato_proyecto", ["contrato_id", "bpin", "fuente"], ["contrato_id", "bpin"],
                [r for r in filas(con, "SELECT * FROM contrato_proyecto") if r["contrato_id"] in ids_c])
    if hay(con, "presupuesto_hacienda"):
        w.tabla("presupuesto_hacienda", ["fila_hacienda", "id_pae", "bp", "bpin", "organismo", "concepto", "criterio",
                                         "asignado", "rp", "pagos", "agrupado", "tabla", "corte", "fuente_id"], ["fila_hacienda"],
                [{**r, "fuente_id": r["fuente_id"] if r.get("fuente_id") in ids_fuente else None}
                 for r in filas(con, "SELECT * FROM presupuesto_hacienda")])
    if hay(con, "obligaciones_contrato"):
        w.tabla("obligaciones_contrato", ["contrato_id", "n", "texto", "documento_fuente", "probabilidad", "metodo"],
                ["contrato_id", "n"], [r for r in filas(con, "SELECT * FROM obligaciones_contrato") if r["contrato_id"] in ids_c])
    if hay(con, "actividades_informe"):
        w.tabla("actividades_informe", ["id_documento", "contrato_id", "n", "obligacion", "gestion", "evidencia",
                                        "segmentacion", "resultado", "probabilidad", "metodo"], ["id_documento", "n"],
                [{**r, "gestion": None, "evidencia": None, "contrato_id": r["contrato_id"] if r["contrato_id"] in ids_c else None}
                 for r in filas(con, "SELECT * FROM actividades_informe")])
    if hay(con, "flujos"):
        sal = _sal()
        w.tabla("flujos", ["id", "origen_id", "origen_nombre", "origen_tipo", "destino_id", "destino_nombre", "destino_tipo",
                           "etapa", "tipo", "monto", "n_beneficiarios", "fecha", "evidencia_tipo", "evidencia_id", "confianza"],
                ["id"], [{**r, "origen_id": nodo_publico(r["origen_id"], sal), "destino_id": nodo_publico(r["destino_id"], sal),
                          # la evidencia puede ser el contrato (ok) o el nodo del contratista
                          "evidencia_id": nodo_publico(r["evidencia_id"], sal)}
                         for r in filas(con, "SELECT * FROM flujos")],
                # p07 vuelve a numerar los flujos en cada corrida y sólo el pipeline los escribe: se reemplaza la tabla
                # entera, para que no queden flujos viejos (con ids que ya no existen) de cargas anteriores
                antes="DELETE FROM flujos")

    # ---------------------------------------------------------------- contexto real (p05, p08, p02)
    if hay(con, "agregados_geo"):
        # puntos de calor del tablero por canal; sólo puntos con 5 o más
        w.tabla("agregados_geo", ["programa_id", "estado_fuente", "lat", "lng", "n", "canal"], [],
                [r for r in filas(con, "SELECT * FROM agregados_geo WHERE n >= 5") if r.get("programa_id") in progs],
                antes="DELETE FROM agregados_geo WHERE canal IS NOT NULL")
    if hay(con, "rud_municipio"):
        w.tabla("rud_municipio", ["divipola", "departamento", "municipio", "fecha_corte", "familias", "personas", "viv_destruidas",
                                  "viv_averiadas", "viv_habitables", "viv_nohabitables", "poblacion_2026", "tasa_pct"],
                ["departamento", "municipio", "fecha_corte"], filas(con, "SELECT * FROM rud_municipio"))
    if hay(con, "cenu_municipio"):
        cols_cenu = [r[1] for r in con.execute("PRAGMA table_info(cenu_municipio)")]
        w.tabla("cenu_municipio", cols_cenu, ["divipola"], filas(con, "SELECT * FROM cenu_municipio"))
    if hay(con, "extracciones"):
        # sin `contexto`: es un trozo del texto del documento y puede nombrar a terceros
        w.tabla("extracciones", ["id_documento", "campo", "valor_num", "valor_txt", "metodo"], ["id_documento", "campo"],
                filas(con, "SELECT id_documento, campo, valor_num, valor_txt, metodo FROM extracciones"))
    if hay(con, "otros_contratos"):
        oc = filas(con, "SELECT * FROM otros_contratos")
        for r in oc:
            r["documento_contratista"] = documento_guardable(r.get("documento_contratista"))
        w.tabla("otros_contratos", ["id_contrato", "documento_contratista", "entidad", "tipo_contrato", "valor", "fecha_inicio",
                                    "fecha_fin", "objeto"], ["id_contrato"], oc)

    # marca de agua para los workers: desde dónde seguir buscando
    ult = con.execute("SELECT max(fecha_firma) FROM contratos WHERE id_contrato NOT LIKE 'S1.%'").fetchone()[0]
    w.tabla("sync_estado", ["clave", "valor", "actualizado_en"], ["clave"],
            [{"clave": "historico_cargado_en", "valor": ahora, "actualizado_en": ahora},
             {"clave": "contratos_desde", "valor": (ult or "2026-08-10")[:10], "actualizado_en": ahora}])

    # ---------------------------------------------------------------- sintéticos (personas, negocios y sus ayudas)
    # Son la simulación del piloto (p12/p13): nombres, teléfonos e ids son inventados. Van aparte, marcados con
    # `sintetico = 1` y con su propia fuente; las vistas públicas no los cuentan. Los contratos NO son sintéticos.
    ws = Escritor(salida / "sinteticos", inicio=50)
    FUENTE_SINT = "sintetico_p12"
    ws.tabla("fuentes", ["id", "nombre", "tipo", "url", "fecha_corte", "descargada_en", "sha256"], ["id"],
             [{"id": FUENTE_SINT, "nombre": "Datos sintéticos del piloto (p12/p13): NO son personas ni ayudas reales",
               "tipo": "csv", "descargada_en": ahora}])
    if hay(con, "beneficiarios"):
        ws.tabla("beneficiarios", ["id_protegido", "nombre_normalizado", "municipio", "comuna", "telefono_hash", "creado_en",
                                   "sintetico"], ["id_protegido"],
                 [{**r, "sintetico": 1} for r in filas(con, "SELECT * FROM beneficiarios")])
    if hay(con, "unidades_productivas"):
        ws.tabla("unidades_productivas", ["id", "id_protegido", "municipio", "comuna", "sector", "es_informal", "tipo_puesto",
                                          "nivel_afectacion", "fuente_id", "sintetico"], ["id"],
                 [{**r, "fuente_id": FUENTE_SINT, "sintetico": 1} for r in filas(con, "SELECT * FROM unidades_productivas")])
    sint = filas(con, "SELECT * FROM ayudas WHERE fuente = 'sintetico'")
    for r in sint:
        r.update({"fuente": "csv", "fuente_id": FUENTE_SINT, "sintetico": 1, "es_agregada": 0, "n_beneficiarios": None})
        if r.get("programa_id") not in progs:
            r["programa_id"] = None
    con_departamento(con, sint)
    ws.tabla("ayudas", ["id", "id_protegido", "entidad_id", "programa_id", "monto", "tipo", "fecha", "fuente", "fuente_id",
                        "estado", "estado_fuente", "municipio", "departamento", "divipola", "comuna", "es_agregada",
                        "n_beneficiarios", "canal", "sintetico"],
             ["id"], [r for r in sint if r["entidad_id"] in ids_ent and r.get("id_protegido")])
    ids_sint = {r["id"] for r in sint}
    if hay(con, "confirmaciones"):
        ws.tabla("confirmaciones", ["id", "ayuda_id", "canal", "respuesta", "monto_reportado", "fecha"], ["id"],
                 [{**r, "id": ID_ALERTAS + r["id"]} for r in filas(con, "SELECT * FROM confirmaciones") if r["ayuda_id"] in ids_sint])
    if hay(con, "posibles_duplicados"):
        ws.tabla("posibles_duplicados", ["id", "id_protegido_a", "id_protegido_b", "metodo", "score", "estado"], ["id"],
                 [{**r, "id": ID_ALERTAS + r["id"]} for r in filas(con, "SELECT * FROM posibles_duplicados")],
                 # p12 vuelve a numerar los pares al regenerar: se reemplazan los del pipeline (ids >= ID_ALERTAS);
                 # los que crea la API (ids bajos) no se tocan
                 antes=f"DELETE FROM posibles_duplicados WHERE id >= {ID_ALERTAS}")

    for t in ("sint_beneficiarios", "sint_unidades", "sint_ayudas", "confirmaciones_msg", "combinaciones", "concentracion",
              "concentracion_detalle"):
        if hay(con, t):
            cols_t = [r[1] for r in con.execute(f"PRAGMA table_info({t})")]
            pk_t = [r[1] for r in sorted(con.execute(f"PRAGMA table_info({t})"), key=lambda r: r[5]) if r[5] > 0]
            ws.tabla(t, cols_t, pk_t, filas(con, f"SELECT * FROM {t}"))

    for titulo, esc in (("reales", w), ("sintéticos", ws)):
        total = sum(b for _, _, b in esc.resumen)
        print(f"{titulo} ({esc.salida}):")
        for nombre, n, b in esc.resumen:
            print(f"  {nombre:24s} {n:>8,} filas  {b / 1e6:6.2f} MB (comprimido)")
        print(f"  total {total / 1e6:.1f} MB")
    (salida / "resumen.json").write_text(json.dumps({"generado": ahora, "reales": [
        {"tabla": n, "filas": f, "bytes_gz": b} for n, f, b in w.resumen], "sinteticos": [
        {"tabla": n, "filas": f, "bytes_gz": b} for n, f, b in ws.resumen]}, ensure_ascii=False, indent=1), encoding="utf-8")


if __name__ == "__main__":
    main()
