"""
Paso 11. Catálogo ampliado de programas de apoyo y qué comparten entre sí.

Une semillas/programas.csv (ya cargado por p01 en `programas`) con las filas de programas y subsidios
de semillas/proyectos_subsidios.csv (las que traen la columna `programa`), sin duplicar los que ya
están. Los programas de plata privada no entran (p01 no los carga: el piloto sigue recursos públicos).

  programa_atributos   una fila por programa: tipo de apoyo, población declarada, unidad beneficiaria,
                       monto por beneficiario (si la fuente lo dice), operador, norma, territorio y si la
                       descripción disponible menciona de forma explícita exclusión o condición frente a
                       otros apoyos (Jev, con su probabilidad).
  programa_pares       un par por fila con lo que comparten: unidad, municipio, tipo de apoyo, población,
                       entidad, operador. NO dice si son compatibles: sólo deja el dato.

Las etiquetas (territorio, tipo de apoyo, población, entidad, operador) salen por palabras clave del
texto de la fuente. Jev lee la descripción y responde tres preguntas tipadas; sólo se usa su respuesta
si la probabilidad de la opción elegida es >= 0.7 (si no, 'dudoso').

    python piloto_cali/p11_programas.py [--concurrencia 6]
"""

from __future__ import annotations

import argparse
import asyncio
import csv
import json
import re
import sys
from collections import Counter
from itertools import combinations

from comun import RAIZ, SALIDAS, ahora, conectar, consola_utf8, norm, num
import jev

VERSION = "benef-p11-v2"
UMBRAL = 0.7

# ------------------------------------------------------------------ parámetros (curaduría de la semilla)

# Filas de proyectos_subsidios.csv que describen un programa que YA está en programas.csv.
# (fila, fragmento que debe aparecer en nombre_proyecto, id existente, papel)
EQUIVALENTES = [
    # Un programa es lo que recibe el beneficiario. Los dos anuncios (Fondo Solidario, $5.000 M; Alcaldía + CCC + WWB,
    # $10.300 M) son el mismo capital semilla: el contrato con WWB es «la línea de Capital Semilla del Programa Fondo
    # Solidario» y los dos hablan de los mismos 867 negocios.
    (0, "LINEA DE CAPITAL SEMILLA", "cali_capital_semilla", "vehiculo_contractual"),
    (1, "PLAN DE ALIVIOS Y FONDO", "cali_capital_semilla", "vehiculo_contractual"),
    (2, "CALI SOMOS TODOS", "cali_capital_semilla", "principal"),
    (23, "PLAN DE RECONSTRUCCION Y REACTIVACION", "nacion_plan_reconstruccion", "principal"),
    (24, "REAPERTURA DE 3.500 NEGOCIOS", "privado_bavaria", "principal"),
    (27, "REAPERTURA DE RESTAURANTES", "pereira_reapertura", "principal"),
    (30, "EMPRESTITO DE RECONSTRUCCION", "manizales_emprestito", "principal"),
    (33, "CAMARA DE COMERCIO DE MANIZALES", "manizales_ccm", "principal"),
]

# Programas nuevos: (fila, fragmento de control, id, entidad_id, nombre de la entidad, tipo de entidad)
NUEVOS = [
    (3, "ASISTENCIA ALIMENTARIA", "ps_cali_pma_alimentos", "cali_alcaldia", "Alcaldía de Santiago de Cali", "alcaldia"),
    (4, "ACTIVACION PRODUCTIVA POST SISMO", "ps_cali_pae_reactivacion", "cali_alcaldia", "Alcaldía de Santiago de Cali", "alcaldia"),
    (8, "BONOS DISTRITALES DE VIVIENDA", "ps_cali_bonos_vivienda", "cali_alcaldia", "Alcaldía de Santiago de Cali", "alcaldia"),
    (9, "ALIVIOS TRIBUTARIOS DISTRITALES", "ps_cali_alivios_tributarios", "cali_alcaldia", "Alcaldía de Santiago de Cali", "alcaldia"),
    (10, "ANUNCIOS DEL GOBIERNO NACIONAL PARA CALI", "ps_milagro_cali", "fondo_milagro", "Fondo Milagro (Gobierno nacional, Fiducoldex)", "nacion"),
    (11, "SUBSIDIO DE ARRIENDO", "ps_ungrd_arriendo", "ungrd", "UNGRD / FNGRD", "nacion"),
    (12, "SUBSIDIO FAMILIAR DE VIVIENDA NUEVA", "ps_fonvivienda_vivienda_nueva", "minvivienda", "MinVivienda / Fonvivienda", "nacion"),
    (13, "RECURSOS FOVIS", "ps_fovis_cajas", "cajas_compensacion", "Cajas de Compensación Familiar", "privado"),
    (14, "TRABAJADORES CESANTES", "ps_fosfec_cesantes", "cajas_compensacion", "Cajas de Compensación Familiar", "privado"),
    (15, "PAGO DE NOMINA", "ps_nomina_empleadores", "gobierno_nacional", "Gobierno nacional", "nacion"),
    (16, "PROSPERIDAD SOCIAL", "ps_prosperidad_continuidad", "prosperidad_social", "Prosperidad Social", "nacion"),
    (18, "LINEA BANCOLDEX", "ps_bancoldex_mipymes", "bancoldex", "Bancóldex", "nacion"),
    (19, "TURISMO MILAGRO", "ps_turismo_milagro", "bancoldex", "Bancóldex", "nacion"),
    (20, "BANCOLDEX PARA QUINDIO", "ps_bancoldex_quindio", "bancoldex", "Bancóldex", "nacion"),
    (21, "BANCAMIA", "ps_fng_garantias_milagro", "fng", "Fondo Nacional de Garantías", "nacion"),
    (22, "ALIVIOS TRIBUTARIOS NACIONALES", "ps_dian_alivios", "dian", "DIAN", "nacion"),
    (25, "CAJAS DE COMPENSACION REGIONALES", "ps_cajas_regionales", "cajas_compensacion", "Cajas de Compensación Familiar", "privado"),
    (26, "VALLEINN", "ps_valle_creditos", "valle_gobernacion", "Gobernación del Valle del Cauca", "gobernacion"),
    (28, "PAQUETE DE LA ALCALDIA DE PEREIRA", "ps_pereira_arriendo_informales", "pereira_alcaldia", "Alcaldía de Pereira", "alcaldia"),
    (29, "APOYO A COMERCIANTES DE PEREIRA", "ps_pereira_comerciantes", "pereira_alcaldia", "Alcaldía de Pereira", "alcaldia"),
    (31, "ARRENDAMIENTO MUNICIPAL DE MANIZALES", "ps_manizales_arriendo", "manizales_alcaldia", "Alcaldía de Manizales", "alcaldia"),
    (32, "SUBSIDIO DEPARTAMENTAL DE ARRENDAMIENTO", "ps_caldas_arriendo", "caldas_gobernacion", "Gobernación de Caldas", "gobernacion"),
    (34, "REACTIVACION EMPRESARIAL DE ARMENIA", "ps_armenia_alianza", "cc_armenia", "Cámara de Comercio de Armenia y del Quindío", "camara_comercio"),
]

# Filas de la semilla que NO son programas: canales de pago, bolsas de plata y vehículos. Quedan como dato del
# programa al que sirven (canal) o como fuente de financiación, no como un programa más.
CANALES = [   # (fila, fragmento, programa, canal)
    (5, "DISPERSION EN CALI POR MOVI", "ps_ungrd_arriendo", "MOVii"),
    (6, "DISPERSION EN CALI POR SUPERGIROS", "ps_ungrd_arriendo", "SuperGIROS"),
]
NO_PROGRAMA = {   # fila: por qué no es un programa
    7: "bolsa de financiación (rentas reorientadas, Acuerdo 0648): paga muchas cosas; su ejecución por proyecto "
       "es el eslabón de presupuesto de los programas que financia",
    17: "vehículo (patrimonio autónomo Fondo Milagro): financia programas, no es uno",
}
# Filas que juntan dos apoyos distintos: (fila, programa de la semilla, [(id, nombre, tipo de apoyo, población, monto, nota)])
DIVIDIR = {
    "ps_milagro_cali": [
        ("ps_milagro_cali_vivienda", "Bonos de vivienda del Fondo Milagro para hogares de Cali (150 anunciados)",
         "vivienda (bono)", "hogares damnificados de Cali", None,
         "Anuncio del Gobierno nacional para Cali: 150 bonos de vivienda (Semana dice 155). El valor por bono no es claro "
         "en las fuentes; no se pone monto total."),
        ("ps_milagro_cali_negocios", "Apoyos de $5 M a pequeños negocios de Cali (920 anunciados, Fondo Milagro)",
         "transferencia a negocios", "pequeños negocios afectados de Cali", 4_600_000_000,
         "Anuncio del Gobierno nacional para Cali: 920 apoyos de $5 M = $4.600 M."),
    ],
}

# Normas citadas en programas.csv que se revisaron en fuente oficial. (patrón sobre la norma citada, lo que se verificó)
NORMAS_VERIFICADAS = [
    (r"\b1418\b",
     "Decreto Legislativo 1418 del 17-sep-2026 (MinCIT; Diario Oficial 53.630), leído el 12-dic-2026 en el Gestor "
     "Normativo de Función Pública (https://www.funcionpublica.gov.co/eva/gestornormativo/norma.php?i=280151) y en el "
     "normograma de Cancillería (https://cancilleria.gov.co/normograma/compilacion/docs/decreto_1418_2026.htm). Tiene las "
     "dos cosas: el capítulo II (arts. 2 a 8) habilita de forma excepcional y transitoria a las cámaras de comercio para "
     "destinar recursos de su aporte a programas de recuperación empresarial en los municipios afectados, y el capítulo "
     "III (arts. 9 a 16) trae medidas societarias temporales. No crea ningún programa ni subsidio concreto y no dice nada "
     "sobre combinar apoyos: es la norma que habilita el uso de recursos camerales, no la que crea este programa."),
]

# Etiquetas por palabras clave (sobre el texto normalizado: mayúsculas, sin tildes).
TERRITORIOS = [            # (patrón, etiqueta)
    (r"\bCALI\b", "Cali"), (r"\bPEREIRA\b", "Pereira"), (r"\bMANIZALES\b", "Manizales"), (r"\bARMENIA\b", "Armenia"),
    (r"VALLE DEL CAUCA|\bVALLE\b", "Valle del Cauca"), (r"\bRISARALDA\b", "Risaralda"), (r"\bCALDAS\b", "Caldas"),
    (r"\bQUINDIO\b", "Quindío"), (r"\bCHOCO\b", "Chocó"), (r"(?<!VALLE DEL )\bCAUCA\b", "Cauca"),
    (r"REGIONES AFECTADAS|ZONAS? AFECTADAS?|ZONA DE EMERGENCIA|MUNICIPIOS CON AFECTACION|\d+ DEPARTAMENTOS", "ZONA_AFECTADA"),
]
CONTIENE = {"Valle del Cauca": {"Cali"}, "Risaralda": {"Pereira"}, "Caldas": {"Manizales"}, "Quindío": {"Armenia"}}
MUNICIPIOS = {"Cali", "Pereira", "Manizales", "Armenia"}

TIPOS = [
    (r"ARRIENDO|ARRENDAMIENTO", "arriendo"), (r"TRANSFERENCIA|APORTE ECONOMICO|APOYO ECONOMICO", "transferencia"),
    (r"\bBONO", "bonos"), (r"VIVIENDA", "vivienda"), (r"ESPECIE|KITS?\b|EQUIPOS|MOBILIARIO", "especie"),
    (r"CAPITAL SEMILLA", "capital_semilla"), (r"CREDITO|GARANTIA|EMPRESTITO|TASA COMPENSADA|TASA DIFERENCIAL", "credito"),
    (r"ALIVIO", "alivio"), (r"TRIBUTARI|PREDIAL|\bICA\b", "tributario"), (r"ASISTENCIA TECNICA|ACOMPANAMIENTO", "asistencia_tecnica"),
    (r"DONACION", "donacion"), (r"VEHICULO DE FINANCIACION|VARIOS", "varios_o_vehiculo"),
]
POBLACIONES = [
    (r"\bRUD\b|DAMNIFICAD", "damnificados_rud"), (r"DESTRUIDA|NO HABITABLE|INHABITABLE|COLAPSAD", "vivienda_destruida_o_no_habitable"),
    (r"HOGAR|FAMILIA", "hogares"), (r"JEFES? DE HOGAR", "jefes_de_hogar"),
    (r"UNIDADES PRODUCTIVAS|NEGOCIO|EMPREND", "unidades_productivas"), (r"INFORMAL|VENDEDORES", "informales"),
    (r"MIPYME|MICROEMPRESARI|MICRO Y PEQUENAS|PEQUENOS NEGOCIOS|\bEMPRESAS\b", "mipymes"),
    (r"COMERCIANTE|TIENDAS|ESTABLECIMIENTO", "comerciantes"), (r"TURISTIC|\bRNT\b", "turismo"),
    (r"GASTRONOMIC|RESTAURANTE|BARES|ENTRETENIMIENTO", "gastronomia_y_bares"),
    (r"CESANTE|TRABAJADOR|SIN EMPLEO", "trabajadores"), (r"EMPLEADOR", "empleadores"),
    (r"PROPIETARIO", "propietarios"), (r"AFILIADO", "afiliados_cajas"), (r"CONTRIBUYENTE", "contribuyentes"),
    (r"RENTA CIUDADANA|COMPENSACION DEL IVA", "beneficiarios_prosperidad_social"), (r"EVACUAD", "evacuados"),
]
ENTIDADES = [
    (r"ALCALDIA DE (SANTIAGO DE )?CALI", "ALCALDIA DE CALI"), (r"CAMARA DE COMERCIO DE CALI", "CAMARA DE COMERCIO DE CALI"),
    (r"WWB", "FUNDACION WWB"), (r"UNGRD|FNGRD", "UNGRD"), (r"FONDO MILAGRO", "FONDO MILAGRO"), (r"FIDUCOLDEX", "FIDUCOLDEX"),
    (r"MINVIVIENDA|FONVIVIENDA", "MINVIVIENDA"), (r"CAJAS? DE COMPENSACION|COMFAMILIAR|COMFANDI|COMFENALCO", "CAJAS DE COMPENSACION"),
    (r"PROSPERIDAD SOCIAL", "PROSPERIDAD SOCIAL"), (r"MINHACIENDA", "MINHACIENDA"), (r"BANCOLDEX", "BANCOLDEX"),
    (r"FONTUR", "FONTUR"), (r"FONDO NACIONAL DE GARANTIAS|\bFNG\b", "FNG"), (r"BANCAMIA", "BANCAMIA"), (r"\bDIAN\b", "DIAN"),
    (r"MINISTERIO DE COMERCIO|MINCIT", "MINCIT"), (r"BAVARIA", "BAVARIA"), (r"GOBIERNO NACIONAL", "GOBIERNO NACIONAL"),
    (r"GOBERNACION DEL VALLE", "GOBERNACION DEL VALLE"), (r"INFIVALLE", "INFIVALLE"),
    (r"ALCALDIA DE PEREIRA", "ALCALDIA DE PEREIRA"), (r"ALCALDIA DE MANIZALES", "ALCALDIA DE MANIZALES"),
    (r"GOBERNACION DE CALDAS", "GOBERNACION DE CALDAS"), (r"CAMARA DE COMERCIO DE MANIZALES", "CAMARA DE COMERCIO DE MANIZALES"),
    (r"CAMARA DE COMERCIO DE ARMENIA", "CAMARA DE COMERCIO DE ARMENIA"), (r"ALCALDIA DE ARMENIA", "ALCALDIA DE ARMENIA"),
    (r"GILINSKI", "GILINSKI"), (r"\bARA\b", "ARA"), (r"HONDA", "HONDA"), (r"PROPACIFICO", "PROPACIFICO"),
]
OPERADORES = [
    (r"MOVII?\b", "MOVII"), (r"SUPER ?GIROS", "SUPERGIROS"), (r"EFECTY", "EFECTY"), (r"\bPMA\b|\bWFP\b", "PMA"),
    (r"WWB", "FUNDACION WWB"), (r"CAMARA DE COMERCIO DE CALI", "CAMARA DE COMERCIO DE CALI"), (r"CORPOVALLE", "CORPOVALLE"),
    (r"FIDUCOLDEX", "FIDUCOLDEX"), (r"CAJAS? DE COMPENSACION", "CAJAS DE COMPENSACION"),
    (r"INTERMEDIARIOS FINANCIEROS", "INTERMEDIARIOS FINANCIEROS"), (r"CRUZ ROJA", "CRUZ ROJA"), (r"BAVARIA", "BAVARIA"),
    (r"ASOBARES", "ASOBARES"), (r"FINANFUTURO", "FINANFUTURO"), (r"CAMARA DE COMERCIO DE PEREIRA", "CAMARA DE COMERCIO DE PEREIRA"),
    (r"SECRETARIA DE VIVIENDA", "SECRETARIA DE VIVIENDA DE CALI"), (r"CUENTA BANCARIA", "CUENTA BANCARIA"),
]
UNIDAD_REGLA = [
    (r"HOGAR|FAMILIA|VIVIENDA|ARRIENDO|ARRENDAMIENTO|EVACUAD", "hogar"),
    (r"NEGOCIO|UNIDADES PRODUCTIVAS|MIPYME|EMPRESA|COMERCIANTE|TIENDAS|EMPREND|EMPLEADOR|TURISTIC|MICROEMPRESARI", "negocio"),
    (r"CESANTE|TRABAJADOR|MAYORES DE EDAD", "persona"),
]

CRITERIOS_CONDICION = {
    "exclusion": "El texto dice de forma explícita que este apoyo NO se puede recibir junto con otro apoyo: lo declara "
                 "incompatible o no acumulable, o excluye a quien ya recibió otro subsidio o ayuda.",
    "condicion": "El texto ata de forma explícita este apoyo a OTRO apoyo: exige estar o haber estado en otro programa, "
                 "lo complementa hasta un tope conjunto, descuenta lo recibido por otra vía, o es la continuación de "
                 "una ayuda que la persona ya recibía.",
    "no_menciona": "El texto no dice nada explícito sobre recibir otros apoyos. Estar inscrito en un registro o censo "
                   "(RUD, censo de afectación, RNT, Cámara de Comercio) o cumplir requisitos de ingreso no cuenta.",
}
CRITERIOS_UNIDAD = {
    "hogar": "Lo recibe un hogar, una familia o un jefe de hogar (por ejemplo arriendo, vivienda, alimentos).",
    "negocio": "Lo recibe un negocio, unidad productiva, empresa, comerciante o empleador.",
    "persona": "Lo recibe una persona individual por su condición propia (por ejemplo un trabajador cesante).",
    "varios_o_no_aplica": "Mezcla varias de las anteriores, o no entrega nada directo a beneficiarios "
                          "(es una bolsa de recursos, un vehículo de financiación o gasto institucional).",
}
RX_MONTO = re.compile(r"(?:\$|COP)\s?(\d[\d.]*(?:,\d+)?)\s?(MIL MILLONES|MILLONES|M\b)?", re.I)


def etiquetas(texto: str | None, reglas) -> list[str]:
    t = norm(texto)
    return [e for rx, e in reglas if re.search(rx, t)] if t else []


def unir(xs) -> str | None:
    xs = sorted(set(x for x in xs if x))
    return ";".join(xs) or None


def montos_candidatos(*textos: str) -> dict:
    """Montos en pesos que aparecen en el texto, con el fragmento que los rodea. {llave: (valor, contexto)}"""
    cands, vistos = {}, set()
    for texto in textos:
        for m in RX_MONTO.finditer(texto or ""):
            crudo, mult = m.group(1).rstrip("."), (m.group(2) or "").upper()
            try:
                v = float(crudo.replace(".", "").replace(",", "."))
            except ValueError:
                continue
            if mult == "MIL MILLONES":
                v *= 1e9
            elif mult:
                v *= 1e6
            if v < 10_000 or v in vistos:
                continue
            vistos.add(v)
            ini, fin = max(0, m.start() - 70), min(len(texto), m.end() + 50)
            cands[f"m{len(cands) + 1}"] = (v, " ".join(texto[ini:fin].split()))
            if len(cands) >= 10:
                return cands
    return cands


def leer_semilla() -> list[dict]:
    with open(RAIZ / "semillas" / "proyectos_subsidios.csv", encoding="utf-8-sig") as f:
        filas = list(csv.DictReader(f))
    return filas


def armar_catalogo(con) -> list[dict]:
    """Una ficha por programa, uniendo `programas` (p01) con las filas de la semilla."""
    semilla = leer_semilla()
    # la semilla trae primero los programas y subsidios y después los proyectos de inversión (BPIN):
    # el bloque de programas termina en la primera fila sin `programa`
    fin = next((i for i, f in enumerate(semilla) if not (f.get("programa") or "").strip()), len(semilla))
    de_programa = set(range(fin))

    def control(i: int, frag: str) -> dict:
        f = semilla[i]
        if frag not in norm(f["nombre_proyecto"]):
            sys.exit(f"proyectos_subsidios.csv cambió: la fila {i} ya no contiene «{frag}». Revisa EQUIVALENTES / NUEVOS.")
        return f

    existentes = {r["id"]: dict(r) for r in con.execute(
        """SELECT p.*, e.nombre AS entidad_nombre, o.nombre AS operador_nombre
           FROM programas p LEFT JOIN entidades e ON e.id = p.entidad_id LEFT JOIN entidades o ON o.id = p.operador_id""")}
    fichas: dict[str, dict] = {}

    # 1) los que ya están en `programas` y no son nuestros (programas.csv y aportes privados del tablero)
    for pid, p in existentes.items():
        if pid.startswith("ps_"):
            continue
        fichas[pid] = {
            "programa_id": pid, "nombre": p["nombre"],
            "origen": "tablero_cali" if pid.endswith("_aporte") else "programas_csv", "filas": [],
            "entidad": p["entidad_nombre"], "entidad_id": p["entidad_id"], "operador": p["operador_nombre"],
            "municipio": p["municipio"], "tipo_apoyo": p["tipo_apoyo"], "poblacion": p["poblacion"],
            "monto_programa": p["monto_anunciado"], "norma": p["norma"], "bpin": None,
            "url_fuente": p["url_referencia"], "notas": None, "es_nuevo": False,
            "norma_verificacion": next((txt for rx, txt in NORMAS_VERIFICADAS if re.search(rx, p["norma"] or "")), None),
            "norma_citada": p["norma"],
        }
    # 2) filas de la semilla que describen uno existente: completan la ficha, no crean programa
    usados = set()
    for i, frag, pid, papel in EQUIVALENTES:
        f = control(i, frag)
        usados.add(i)
        if pid not in fichas:
            print(f"  · fila {i} ({pid}): programa de plata privada, fuera del MVP" if pid.startswith("privado_")
                  else f"  ! {pid} no está en `programas` (¿corrió p01?): la fila {i} se omite")
            continue
        fi = fichas[pid]
        fi["filas"].append(i)
        if papel == "principal":
            for campo, col in (("entidad", "entidad"), ("operador", "operador"), ("tipo_apoyo", "tipo_apoyo"),
                               ("poblacion", "poblacion"), ("bpin", "bpin")):
                if f[col].strip():
                    fi[campo] = f[col].strip()
            if f["municipio"].strip() and not fi["municipio"]:
                fi["municipio"] = f["municipio"].strip()
            fi["norma_semilla"] = f["norma"].strip() or None
            fi["notas"] = " | ".join(x for x in (fi["notas"], f["notas"].strip()) if x) or None
            fi["monto_programa"] = fi["monto_programa"] or num(f["monto"])
        else:
            fi["operador"] = fi["operador"] or f["operador"].strip() or None
            fi["bpin"] = fi["bpin"] or f["bpin"].strip() or None
            fi["notas"] = " | ".join(x for x in (
                fi["notas"], f"Vehículo contractual (fila {i}): {f['nombre_proyecto']}. Operador: {f['operador']}. "
                             f"Población: {f['poblacion']}. {f['notas']}") if x)
    # 3) programas nuevos
    for i, frag, pid, ent_id, ent_nombre, ent_tipo in NUEVOS:
        f = control(i, frag)
        usados.add(i)
        fichas[pid] = {
            "programa_id": pid, "nombre": f["nombre_proyecto"].strip(), "origen": "proyectos_subsidios", "filas": [i],
            "entidad": f["entidad"].strip(), "entidad_id": ent_id, "entidad_nombre_corto": ent_nombre,
            "entidad_tipo": ent_tipo, "operador": f["operador"].strip() or None,
            "municipio": f["municipio"].strip() or None, "tipo_apoyo": f["tipo_apoyo"].strip() or None,
            "poblacion": f["poblacion"].strip() or None, "monto_programa": num(f["monto"]),
            "norma": f["norma"].strip() or None, "bpin": f["bpin"].strip() or None,
            "url_fuente": f["fuente_url"].strip() or None, "notas": f["notas"].strip() or None,
            "programa_semilla": f["programa"].strip(), "es_nuevo": True,
        }
    # canales de pago: se anotan en el programa al que sirven
    for i, frag, pid, canal in CANALES:
        f = control(i, frag)
        usados.add(i)
        fi = fichas[pid]
        fi["filas"].append(i)
        fi.setdefault("canales", []).append(canal)
        fi["notas"] = " | ".join(x for x in (fi["notas"], f"Canal de pago en Cali: {canal} (fila {i}). {f['notas']}".strip()) if x)
    for pid in {c[2] for c in CANALES}:
        ops = fichas[pid].get("canales", [])
        fichas[pid]["operador"] = f"en Cali: {' y '.join(ops)} (canales de pago)" + (
            f"; {fichas[pid]['operador']}" if fichas[pid]["operador"] else "")
        fichas[pid]["municipio"] = ", ".join(x for x in (fichas[pid]["municipio"], "Cali") if x)
    for i, motivo in NO_PROGRAMA.items():
        usados.add(i)
        print(f"  · fila {i}: no es un programa ({motivo})")
    # filas que juntan apoyos distintos
    for pid, partes in DIVIDIR.items():
        base = fichas.pop(pid)
        for nid, nombre, tipo, pob, monto, nota in partes:
            fichas[nid] = {**base, "programa_id": nid, "nombre": nombre, "tipo_apoyo": tipo, "poblacion": pob,
                           "monto_programa": monto, "notas": " | ".join(x for x in (nota, base["notas"]) if x)}
    faltan = sorted(de_programa - usados)
    if faltan:
        print(f"  ! filas de programa en la semilla sin clasificar en este script: {faltan}")

    for fi in fichas.values():
        fi["territorios"] = etiquetas(fi["municipio"], TERRITORIOS) or ["ZONA_AFECTADA"]
        fi["tipos"] = etiquetas(fi["tipo_apoyo"], TIPOS)
        fi["poblaciones"] = etiquetas(fi["poblacion"], POBLACIONES)
        fi["entidades"] = etiquetas(fi["entidad"], ENTIDADES)
        fi["operadores"] = etiquetas(fi["operador"], OPERADORES)
        regla = etiquetas(" ".join(x for x in (fi["poblacion"], fi["tipo_apoyo"]) if x), UNIDAD_REGLA)
        fi["unidad_regla"] = regla[0] if len(regla) == 1 else ("varios_o_no_aplica" if regla else None)
        fi["candidatos"] = montos_candidatos(fi["poblacion"] or "", fi["tipo_apoyo"] or "", fi["notas"] or "")
        fi["estado"] = {k: v for k, v in {
            "programa": fi["nombre"], "entidad": fi["entidad"], "tipo_de_apoyo": fi["tipo_apoyo"],
            "poblacion_objetivo": fi["poblacion"], "operador": fi["operador"],
            "norma": fi.get("norma_semilla") or fi["norma"], "notas": (fi["notas"] or "")[:1500] or None,
        }.items() if v}
    return list(fichas.values())


def preguntas(fi: dict) -> dict:
    q = {
        "condicion_otros_apoyos": {
            "type": "choice", "criteria": CRITERIOS_CONDICION,
            "instructions": "Ficha de un programa de apoyo tras el sismo del 10 de agosto de 2026 en Colombia. Lee todos "
                            "los campos, incluidas `poblacion_objetivo` y `notas`. Según lo que dice la ficha (no lo que "
                            "sería razonable suponer), ¿menciona de forma explícita alguna exclusión o condición frente "
                            "a OTROS apoyos, subsidios o programas?"},
        "unidad_beneficiaria": {
            "type": "choice", "criteria": CRITERIOS_UNIDAD,
            "instructions": "Según la ficha, ¿quién es la unidad que recibe directamente este apoyo?"},
    }
    if fi["candidatos"]:
        crit = {k: f"$ {v:,.0f} — «{c}»" for k, (v, c) in fi["candidatos"].items()}
        crit["ninguno"] = ("Ninguno de estos montos es lo que recibe cada beneficiario: son totales del programa, "
                           "topes de crédito, cifras de otros programas, o la ficha no lo dice.")
        q["monto_por_beneficiario"] = {
            "type": "choice", "criteria": crit,
            "instructions": "¿Cuál de estos montos es lo que la ficha dice que recibe CADA beneficiario de este programa "
                            "(cada hogar, negocio o persona), por entrega o por mes? No el total del programa."}
    return q


async def juzgar(fichas: list[dict], concurrencia: int) -> Counter:
    cache = jev.abrir_cache()
    sem = asyncio.Semaphore(concurrencia)
    stats = Counter()
    async with jev.cliente() as cli:
        async def uno(fi):
            try:
                resp, de_cache = await jev.preguntar(cli, sem, cache, fi["estado"], preguntas(fi),
                                                     ref=f"benef:p11:{fi['programa_id']}", version=VERSION)
            except Exception as e:                                    # sin Jev la ficha queda sin juicio, no se inventa
                stats["error"] += 1
                print(f"  ! {fi['programa_id']}: {str(e)[:160]}")
                fi["resp"] = None
                return
            fi["resp"] = resp
            if de_cache:
                stats["cache"] += 1
            else:
                u = resp.get("usage", {})
                stats["llamadas"] += 1
                stats["tokens_in"] += u.get("input_tokens", 0)
                stats["tokens_out"] += u.get("output_tokens", 0)
        await asyncio.gather(*(uno(fi) for fi in fichas))
    return stats


def elegida(resp: dict | None, pregunta: str) -> tuple[str | None, float | None, dict]:
    a = ((resp or {}).get("answers") or {}).get(pregunta)
    if not a:
        return None, None, {}
    return a["choice"], a["probabilities"][a["choice"]], a["probabilities"]


def guardar_atributos(con, fichas: list[dict]) -> None:
    con.execute("INSERT OR IGNORE INTO fuentes (id, nombre, tipo, url, descargada_en) VALUES (?,?,?,?,?)",
                ("semilla_proyectos_subsidios", "Programas y subsidios (semillas/proyectos_subsidios.csv)", "web", None, ahora()))
    con.execute("DELETE FROM programa_atributos")
    for fi in fichas:
        if fi["es_nuevo"]:
            con.execute("INSERT OR IGNORE INTO entidades (id, nombre, tipo) VALUES (?,?,?)",
                        (fi["entidad_id"], fi["entidad_nombre_corto"], fi["entidad_tipo"]))
            mun = [t for t in fi["territorios"] if t in MUNICIPIOS]
            con.execute(
                """INSERT INTO programas (id, nombre, entidad_id, operador_id, municipio, tipo_apoyo, poblacion,
                                          incluye_informales, monto_anunciado, norma, fuente_id, url_referencia)
                   VALUES (?,?,?,NULL,?,?,?,?,?,?,?,?)
                   ON CONFLICT(id) DO UPDATE SET nombre=excluded.nombre, entidad_id=excluded.entidad_id,
                       municipio=excluded.municipio, tipo_apoyo=excluded.tipo_apoyo, poblacion=excluded.poblacion,
                       incluye_informales=excluded.incluye_informales, monto_anunciado=excluded.monto_anunciado,
                       norma=excluded.norma, fuente_id=excluded.fuente_id, url_referencia=excluded.url_referencia""",
                (fi["programa_id"], fi["nombre"], fi["entidad_id"], mun[0] if len(mun) == 1 else None,
                 fi["tipos"][0] if fi["tipos"] else None, fi["poblacion"],
                 1 if "informales" in fi["poblaciones"] else None, fi["monto_programa"], fi["norma"],
                 "semilla_proyectos_subsidios", fi["url_fuente"]))
        cond, p_cond, probs = elegida(fi["resp"], "condicion_otros_apoyos")
        uni, p_uni, _ = elegida(fi["resp"], "unidad_beneficiaria")
        mon, p_mon, _ = elegida(fi["resp"], "monto_por_beneficiario")
        monto_b = nota_b = None
        if mon and mon != "ninguno":
            v, ctx = fi["candidatos"][mon]
            nota_b = f"${v:,.0f} — «{ctx}»" + ("" if p_mon >= UMBRAL else " (dudoso: no se usa)")
            monto_b = v if p_mon >= UMBRAL else None
        fi["condicion"] = (cond if p_cond >= UMBRAL else "dudoso") if cond else None
        fi["unidad"] = (uni if p_uni >= UMBRAL else "dudoso") if uni else None
        con.execute(
            "INSERT INTO programa_atributos VALUES (" + ",".join("?" * 35) + ")",
            (fi["programa_id"], fi["nombre"], fi["origen"], ";".join(map(str, fi["filas"])) or None,
             fi["entidad"], fi["entidad_id"], unir(fi["entidades"]), fi["operador"], unir(fi["operadores"]),
             fi["municipio"], unir(fi["territorios"]), int("Cali" in fi["territorios"]),
             fi["tipo_apoyo"], unir(fi["tipos"]), fi["poblacion"], unir(fi["poblaciones"]),
             fi["unidad"], round(p_uni, 3) if p_uni is not None else None, fi["unidad_regla"],
             fi["monto_programa"], monto_b, round(p_mon, 3) if p_mon is not None else None, nota_b,
             json.dumps({k: v for k, (v, _) in fi["candidatos"].items()}) if fi["candidatos"] else None,
             " | ".join(dict.fromkeys(x for x in (fi.get("norma_citada"), fi.get("norma_semilla"), fi["norma"]) if x)) or None,
             fi.get("norma_verificacion"), fi["bpin"], fi["url_fuente"], fi["notas"],
             json.dumps(fi["estado"], ensure_ascii=False),
             fi["condicion"], round(p_cond, 3) if p_cond is not None else None,
             json.dumps(probs) if probs else None, (fi["resp"] or {}).get("model"), ahora()))
    con.commit()


def ambito(territorios: list[str]) -> set[str]:
    """Cada etiqueta con todo lo que la contiene: Cali -> {Cali, Valle del Cauca, ZONA_AFECTADA}."""
    s = set()
    for t in territorios:
        s.add(t)
        s.add("ZONA_AFECTADA")
        s.update(dep for dep, muns in CONTIENE.items() if t in muns)
    return s


def territorio_comun(a: list[str], b: list[str]) -> str | None:
    """El territorio más fino en que se solapan los ámbitos de dos programas."""
    comunes = (set(a) & ambito(b)) | (set(b) & ambito(a))
    for nivel in (MUNICIPIOS, set(CONTIENE) | {"Chocó", "Cauca"}, {"ZONA_AFECTADA"}):
        if comunes & nivel:
            return ";".join(sorted(comunes & nivel))
    return None


def guardar_pares(con, fichas: list[dict]) -> int:
    con.execute("DELETE FROM programa_pares")
    n = 0
    for a, b in combinations(sorted(fichas, key=lambda f: f["programa_id"]), 2):
        def comun(campo):
            return unir(set(a[campo]) & set(b[campo]))
        ua, ub = a["unidad"], b["unidad"]
        claras = all(u in ("hogar", "negocio", "persona") for u in (ua, ub))
        misma_unidad = int(ua == ub) if claras else None
        mun = unir(set(a["territorios"]) & set(b["territorios"]) & MUNICIPIOS)
        terr = territorio_comun(a["territorios"], b["territorios"])
        tipo, pob, ent, ope = comun("tipos"), comun("poblaciones"), comun("entidades"), comun("operadores")
        if a["entidad_id"] == b["entidad_id"] and not ent:
            ent = a["entidad_id"]
        coincidencias = [misma_unidad == 1, bool(mun), bool(tipo), bool(pob), bool(ent), bool(ope)]
        con.execute("INSERT INTO programa_pares VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    (a["programa_id"], b["programa_id"], misma_unidad, ua if misma_unidad == 1 else None,
                     int(bool(mun)), mun, int(bool(terr)), terr, int(bool(tipo)), tipo, int(bool(pob)), pob,
                     int(bool(ent)), ent, int(bool(ope)), ope, sum(coincidencias),
                     int(any(f["condicion"] in ("exclusion", "condicion") for f in (a, b)))))
        n += 1
    con.commit()
    return n


def main() -> None:
    consola_utf8()
    ap = argparse.ArgumentParser()
    ap.add_argument("--concurrencia", type=int, default=6)
    args = ap.parse_args()
    if not jev.hay_llave():
        sys.exit("Falta TYPESAFE_API_KEY (../.env)")
    con = conectar()
    fichas = armar_catalogo(con)
    con.commit()
    print(f"Catálogo: {len(fichas)} programas "
          f"({sum(not f['es_nuevo'] for f in fichas)} ya estaban en `programas`, {sum(f['es_nuevo'] for f in fichas)} nuevos)")
    stats = asyncio.run(juzgar(fichas, args.concurrencia))
    guardar_atributos(con, fichas)
    n_pares = guardar_pares(con, fichas)

    print(f"Jev: {dict(stats)}")
    print("Unidad beneficiaria:", dict(Counter(f["unidad"] for f in fichas)))
    print("Condición frente a otros apoyos:", dict(Counter(f["condicion"] for f in fichas)))
    for f in fichas:
        if f["condicion"] in ("exclusion", "condicion", "dudoso"):
            _, p, _ = elegida(f["resp"], "condicion_otros_apoyos")
            print(f"  {f['condicion']:10s} p={p:.2f}  {f['programa_id']}: {f['nombre'][:80]}")
    difieren = [f for f in fichas if f["unidad_regla"] and f["unidad"] not in (f["unidad_regla"], "dudoso", None)]
    print(f"Unidad: Jev y la regla de palabras clave difieren en {len(difieren)} programas:",
          ", ".join(f"{f['programa_id']} (Jev {f['unidad']} / regla {f['unidad_regla']})" for f in difieren) or "—")
    print(f"Pares: {n_pares}")
    for r in con.execute("""SELECT n_coincidencias, count(*) FROM programa_pares GROUP BY 1 ORDER BY 1 DESC"""):
        print(f"  comparten {r[0]} de 6 dimensiones: {r[1]} pares")

    # salida para lectura rápida (catálogo, sin conteos de personas)
    cols = ["programa_id", "nombre", "origen", "entidad", "operadores_norm", "territorios_norm", "tipo_apoyo_cat",
            "poblacion_etiquetas", "unidad_beneficiaria", "unidad_prob", "monto_programa", "monto_por_beneficiario",
            "monto_por_beneficiario_nota", "norma", "condicion_otros_apoyos", "condicion_prob", "url_fuente"]
    with open(SALIDAS / "benef_programas.csv", "w", newline="", encoding="utf-8-sig") as f:
        w = csv.writer(f)
        w.writerow(cols)
        w.writerows(con.execute(f"SELECT {', '.join(cols)} FROM programa_atributos ORDER BY programa_id"))
    print(f"-> {SALIDAS / 'benef_programas.csv'}")


if __name__ == "__main__":
    main()
