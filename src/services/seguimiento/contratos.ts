/**
 * ¿Un contrato nuevo entrega apoyos a afectados, y de qué programa es? Mismas reglas y mismas preguntas a Jev
 * que el paso p11b del pipeline histórico (pipeline/p11b_alcance.py), para que lo del worker y lo del histórico
 * se puedan comparar.
 *
 *  1. Reglas: prestación de servicios con persona natural, o beneficios para funcionarios → no entrega apoyos.
 *  2. Mismo programa: si comparte proceso, o contratista y entidad, con un contrato que ya ejecuta un programa,
 *     queda con ese programa (relación `por_revisar` si sólo coincide el contratista).
 *  3. Si no, Jev: alcance (Choice) y, si entrega apoyos, a cuál programa del catálogo pertenece (Choice con la
 *     opción «ninguno»: entonces se abre una línea de apoyo nueva identificada por el contrato).
 */
import { normalizar } from './documentos.ts'

export type Alcance = 'apoyo_afectados_sismo' | 'subsidio_otro' | 'no_entrega_apoyos' | 'dudoso'

export const UMBRAL = 0.7

export const CRITERIOS_ALCANCE: Record<Exclude<Alcance, 'dudoso'>, string> = {
  apoyo_afectados_sismo:
    'El contrato entrega, canaliza u opera apoyos directos (dinero, bonos, arriendo, mercados o kits, alimentación, ' +
    'capital semilla, insumos para negocios) para personas, hogares o negocios afectados por el sismo o la ' +
    'emergencia. Incluye las líneas de crédito en condiciones especiales para negocios afectados.',
  subsidio_otro:
    'Entrega o transfiere subsidios o apoyos directos a personas, hogares o negocios, pero no por el sismo (por ' +
    'ejemplo subsidios de servicios públicos o programas sociales ordinarios).',
  no_entrega_apoyos:
    'Compra bienes, obras o servicios para la entidad o para atender la emergencia (demoliciones, logística, ' +
    'personal, estudios, maquinaria, comunicaciones) sin entregar apoyos directos a personas, hogares o negocios.'
}

export const INSTRUCCION_ALCANCE =
  'Contrato público firmado después del sismo del 10 de agosto de 2026 en el Valle del Cauca. Según su objeto ' +
  '(`objeto`), ¿qué hace el contrato frente a apoyos directos a la población?'

/** Cédula: hasta 8 dígitos, o 10 que empiezan por 1. Los NIT tienen 9 (mismo criterio que el pipeline). */
export function esPersonaNatural(doc: string | null | undefined): boolean {
  const d = (doc ?? '').trim()
  return /^\d+$/.test(d) && (d.length <= 8 || (d.length === 10 && d[0] === '1'))
}

/** Beneficios o colectas para funcionarios de la entidad: no son apoyos a afectados. */
export const RX_FUNCIONARIOS =
  /SERVIDORES\s+P\S*BLICOS|FUNCIONARIOS|TRABAJADORES\s+(OFICIALES|DE\s+LA\s+ENTIDAD|DEL\s+|DE\s+LA\s+ALCALD)|EMPLEADOS\s+(DE\s+LA\s+ENTIDAD|DEL\s+)|DOTACI\S*N\s+DE\s+CALZADO|FONDO\s+DE\s+EMPLEADOS|APORTES?\s+(ECON\S*\s+)?VOLUNTARI|DESCUENTO\s+POR\s+N\S*MINA/

export type ContratoParaClasificar = {
  idContrato: string
  objeto: string | null
  tipoContrato: string | null
  contratista: string | null
  documentoContratista: string | null
  entidadId: string | null
  entidad?: string | null
  proceso: string | null
}

export type Decision = {
  alcance: Alcance
  probabilidad: number | null
  metodo: string
  motivo: string | null
}

/** Paso 1: reglas que no necesitan modelo. `null` si ninguna aplica. */
export function reglaAlcance(c: ContratoParaClasificar): Decision | null {
  if ((c.tipoContrato ?? '').startsWith('Prestaci') && esPersonaNatural(c.documentoContratista)) {
    return { alcance: 'no_entrega_apoyos', probabilidad: null, metodo: 'regla_ps_persona_natural', motivo: 'prestación de servicios con persona natural' }
  }
  if (RX_FUNCIONARIOS.test(normalizar(c.objeto))) {
    return { alcance: 'no_entrega_apoyos', probabilidad: null, metodo: 'regla_funcionarios', motivo: 'beneficio para funcionarios de la entidad, no apoyo a afectados' }
  }
  return null
}

export type Vinculo = {
  contratoId: string
  programaId: string
  relacion: string
  proceso: string | null
  documentoContratista: string | null
  entidadId: string | null
}

export type MismoPrograma = { programaId: string; relacion: 'ejecuta' | 'por_revisar'; evidencia: string }

/**
 * Paso 2: ¿va con un programa que ya seguimos? Mismo proceso de compra → mismo programa (`ejecuta`).
 * Mismo contratista (NIT, no persona natural) y misma entidad → `por_revisar` (puede ser otra línea).
 */
export function buscarMismoPrograma(c: ContratoParaClasificar, vinculos: Vinculo[]): MismoPrograma | null {
  const ejecutan = vinculos.filter((v) => v.relacion === 'ejecuta' || v.relacion === 'constituye')
  if (c.proceso) {
    const v = ejecutan.find((x) => x.proceso === c.proceso && x.contratoId !== c.idContrato)
    if (v) return { programaId: v.programaId, relacion: 'ejecuta', evidencia: `mismo proceso de compra que ${v.contratoId}` }
  }
  const doc = (c.documentoContratista ?? '').trim()
  if (doc && !esPersonaNatural(doc) && c.entidadId) {
    const v = ejecutan.find((x) => x.documentoContratista === doc && x.entidadId === c.entidadId && x.contratoId !== c.idContrato)
    if (v) {
      return {
        programaId: v.programaId,
        relacion: 'por_revisar',
        evidencia: `mismo contratista y misma entidad que ${v.contratoId}, que ejecuta ${v.programaId}`
      }
    }
  }
  return null
}

export type ProgramaCatalogo = { id: string; nombre: string; descripcion: string }

/** Pregunta a Jev: alcance y, a la vez (especulativo), a qué programa del catálogo pertenecería. */
export function preguntasJev(c: ContratoParaClasificar, programas: ProgramaCatalogo[]) {
  const estado = {
    objeto: (c.objeto ?? '').slice(0, 1500),
    tipo_de_contrato: c.tipoContrato,
    contratista: c.contratista,
    entidad: c.entidad ?? null,
    programas: programas.map((p) => ({ id: p.id, programa: p.descripcion.slice(0, 300) }))
  }
  const criteriosPrograma: Record<string, string> = Object.fromEntries(
    programas.map((p, i) => [p.id, `El contrato ejecuta este programa: \`programas[${i}].programa\`.`])
  )
  criteriosPrograma.ninguno =
    'El contrato entrega apoyos, pero no corresponde a ninguno de los programas de la lista: es otra línea de apoyo.'
  const preguntas = {
    alcance: { type: 'choice', criteria: CRITERIOS_ALCANCE, instructions: INSTRUCCION_ALCANCE },
    programa: {
      type: 'choice',
      criteria: criteriosPrograma,
      instructions:
        'Suponiendo que el contrato (`objeto`, `entidad`, `contratista`) entrega apoyos directos a afectados, ¿qué ' +
        'programa de `programas` ejecuta? Compara qué se entrega, a quién y quién paga.'
    }
  }
  return { estado, preguntas }
}

type RespuestaChoice = { choice: string; probabilities: Record<string, number> }

/** Lee la respuesta de Jev. Por debajo del umbral, el alcance queda `dudoso` y no se asigna programa. */
export function interpretarJev(
  resp: { answers?: Record<string, RespuestaChoice> }
): Decision & { programaId: string | null; programaProb: number | null } {
  const a = resp.answers?.alcance
  if (!a) throw new Error('Jev no respondió el alcance')
  const p = a.probabilities[a.choice] ?? 0
  const alcance = (p >= UMBRAL ? a.choice : 'dudoso') as Alcance
  const pr = resp.answers?.programa
  const pp = pr ? (pr.probabilities[pr.choice] ?? 0) : null
  const programaId = alcance === 'apoyo_afectados_sismo' && pr && (pp ?? 0) >= UMBRAL && pr.choice !== 'ninguno' ? pr.choice : null
  return {
    alcance,
    probabilidad: Math.round(p * 1000) / 1000,
    metodo: 'jev_worker',
    motivo: p >= UMBRAL ? null : `Jev: ${a.choice} con ${p.toFixed(2)}`,
    programaId,
    programaProb: pp === null ? null : Math.round(pp * 1000) / 1000
  }
}

/** Nombre corto de una línea de apoyo a partir del objeto (como `nombre_por_objeto` de p11b). */
export function nombrePorObjeto(objeto: string | null | undefined): string {
  let t = (objeto ?? '').replaceAll(';', ',').split(/\s+/).filter(Boolean).join(' ')
  t = t.replace(
    /^(contrato interadministrativo para|aunar esfuerzos[^,]*(,[^,]*){0,3}? (para|con el fin de)|prestar,?( de manera [^,]+,)?( como [^,]+,)?( el)?( los)? servicios?( integral(es)?)? (de|para)?)\s*/i,
    ''
  )
  t = t.split(/,? en el marco de|,? de conformidad con|,? según|,? mediante el decreto/i)[0] ?? ''
  return (t.slice(0, 1).toUpperCase() + t.slice(1)).slice(0, 180) || 'Línea de apoyo identificada por contrato'
}

/**
 * Segunda pregunta a Jev para un vínculo `por_revisar` (mismo contratista y misma entidad que un contrato que ya
 * ejecuta un programa): ¿este contrato también ejecuta ese programa? Así ningún vínculo queda sin decidir.
 */
export function preguntaMismoPrograma(c: ContratoParaClasificar, programa: ProgramaCatalogo, objetoVinculado: string | null) {
  const estado = {
    objeto: (c.objeto ?? '').slice(0, 1500),
    entidad: c.entidad ?? null,
    contratista: c.contratista,
    programa: programa.descripcion.slice(0, 400),
    contrato_que_ya_lo_ejecuta: (objetoVinculado ?? '').slice(0, 800)
  }
  const preguntas = {
    mismo: {
      type: 'noul',
      instructions:
        'El contrato (`objeto`) tiene el mismo contratista y la misma entidad que `contrato_que_ya_lo_ejecuta`, que ejecuta el ' +
        'programa `programa`. ¿Este contrato también ejecuta ese programa (entrega o canaliza el mismo apoyo, a la misma ' +
        'población)? No lo ejecuta si es otra compra, otro servicio u otra línea de apoyo.'
    }
  }
  return { estado, preguntas }
}

/** `ejecuta` si Jev dice que sí con ≥ 0,7; si no, el vínculo se descarta y el contrato sigue la clasificación normal. */
export function interpretarMismoPrograma(resp: { answers?: Record<string, { noul?: number }> }): {
  relacion: 'ejecuta' | null
  probabilidad: number | null
} {
  const p = resp.answers?.mismo?.noul
  if (typeof p !== 'number') return { relacion: null, probabilidad: null }
  return { relacion: p >= UMBRAL ? 'ejecuta' : null, probabilidad: Math.round(p * 1000) / 1000 }
}
