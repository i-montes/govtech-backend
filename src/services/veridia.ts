import Anthropic from '@anthropic-ai/sdk'
import { z } from 'zod'
import { referenciaDe } from './portal.ts'

/**
 * Agente Verídia: busca en fuentes oficiales validadas la cifra más clara de cada programa local (beneficiarios
 * atendidos y plata entregada), la guarda con su fuente y la contrasta con lo que reportamos. Si no cuadra,
 * levanta una alerta pública «Alertado por Verídia». El modelo sólo busca y escoge; el contraste es código.
 */

export const MODELO_VERIDIA = 'claude-opus-5-5'
/** Diferencia relativa a partir de la cual hay alerta, y a partir de la cual es alta. */
export const UMBRAL_ALERTA = 0.2
export const UMBRAL_ALTA = 0.5
/** Una ciudad revisada hace menos de esto no se vuelve a revisar (cada revisión cuesta búsquedas web). */
export const DIAS_ENTRE_REVISIONES = 7

const NACIONALES = ['gestiondelriesgo.gov.co', 'presidencia.gov.co', 'prosperidadsocial.gov.co', 'minvivienda.gov.co']

/** Ciudades que revisa el agente y los dominios oficiales en que puede buscar (incluyen subdominios). */
export const CIUDADES_VERIDIA = [
  { municipio: 'Cali', divipola: '76001', departamento: 'VALLE DEL CAUCA', dominios: ['cali.gov.co', 'valledelcauca.gov.co', ...NACIONALES] },
  { municipio: 'Pereira', divipola: '66001', departamento: 'RISARALDA', dominios: ['pereira.gov.co', 'risaralda.gov.co', ...NACIONALES] },
  { municipio: 'Manizales', divipola: '17001', departamento: 'CALDAS', dominios: ['manizales.gov.co', 'gobernaciondecaldas.gov.co', ...NACIONALES] },
  { municipio: 'Armenia', divipola: '63001', departamento: 'QUINDÍO', dominios: ['armenia.gov.co', 'quindio.gov.co', ...NACIONALES] }
] as const

export type Ciudad = (typeof CIUDADES_VERIDIA)[number]

/** Una cifra agregada que ya tenemos (ayuda agregada real) y que el agente puede contrastar. */
export type Reporte = {
  id: string
  descripcion: string
  /** Qué cuenta `beneficiarios`: personas u hogares, o registros de pago (un hogar puede tener varios). */
  unidad: string
  programa_id: string | null
  beneficiarios: number | null
  monto: number | null
  fecha: string | null
  fuente: string
  fuente_url: string | null
  /** De dónde sale: lo que reportó la entidad u operador, o la suma de nuestros registros individuales. */
  origen: 'agregado' | 'registros_individuales'
  /** Lo real y lo sintético nunca se comparan juntos: cada alerta queda del lado (real o demo) de su ayuda. */
  sintetico: boolean
  /** Ayuda a la que se ancla la alerta (la agregada misma, o una de los registros individuales del grupo). */
  ancla: string
}

export type ProgramaLocal = { id: string; nombre: string }

const cifraSchema = z.object({
  programa: z.string().trim().min(1).max(300),
  programa_id: z.string().nullable(),
  corresponde_a: z.array(z.string()),
  partes: z.array(z.string()),
  indicador: z.enum(['beneficiarios', 'monto']),
  valor: z.number().positive(),
  fecha_dato: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
  fuente_nombre: z.string().trim().min(1).max(200),
  fuente_url: z.string().url().max(1000),
  cita: z.string().trim().min(1).max(600)
})
export type Cifra = z.infer<typeof cifraSchema>

const HERRAMIENTA_REPORTE = {
  name: 'reportar_cifras',
  description:
    'Entrega las cifras oficiales escogidas. Llámala una sola vez al final, con una lista vacía si ninguna cifra cumple las reglas.',
  strict: true,
  input_schema: {
    type: 'object',
    additionalProperties: false,
    required: ['cifras'],
    properties: {
      cifras: {
        type: 'array',
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['programa', 'programa_id', 'corresponde_a', 'partes', 'indicador', 'valor', 'fecha_dato', 'fuente_nombre', 'fuente_url', 'cita'],
          properties: {
            programa: { type: 'string', description: 'Nombre del programa como lo llama la fuente.' },
            programa_id: { type: ['string', 'null'], description: 'Id del programa de la lista dada, o null si no está.' },
            corresponde_a: { type: 'array', items: { type: 'string' }, description: 'Ids de nuestros reportes que miden exactamente lo mismo (mismo programa, ciudad e indicador). Vacía si ninguno.' },
            partes: { type: 'array', items: { type: 'string' }, description: 'Ids de nuestros reportes que son UNA PARTE de esta cifra (p. ej. el informe de un operador dentro del total del programa en la ciudad). Vacía si ninguno.' },
            indicador: { type: 'string', enum: ['beneficiarios', 'monto'] },
            valor: { type: 'number', description: 'Personas, hogares o negocios atendidos; o pesos colombianos entregados.' },
            fecha_dato: { type: ['string', 'null'], description: 'Fecha de corte de la cifra (o, si no la dice, de publicación), AAAA-MM-DD.' },
            fuente_nombre: { type: 'string', description: 'Entidad y documento o página, p. ej. «Alcaldía de Pereira – boletín de prensa».' },
            fuente_url: { type: 'string', description: 'URL exacta donde aparece la cifra (de un resultado de búsqueda o de una página leída).' },
            cita: { type: 'string', description: 'Frase textual corta de la fuente con la cifra.' }
          }
        }
      }
    }
  }
} as const

const REGLAS = `Eres Verídia, un verificador de ayudas públicas tras el sismo del 10 de agosto de 2026 en Colombia.
Busca en las fuentes oficiales permitidas cuántos beneficiarios han sido atendidos y cuánta plata se ha entregado en
los programas de ayuda LOCALES (de la alcaldía o la gobernación, o nacionales ejecutados en la ciudad) para afectados
del sismo en la ciudad indicada. De cada programa e indicador escoge UNA cifra, la más clara, con estas reglas en orden:
1. Fuente oficial (alcaldía, gobernación o entidad que entrega) antes que cualquier otra.
2. Cifra de ejecución (entregado, pagado, girado, atendido, beneficiado). Nunca lo anunciado, presupuestado,
   proyectado, inscrito, censado o damnificado.
3. Con fecha: la de corte si la fuente la dice y, si no, la de publicación del boletín; entre varias, la más reciente. Antes de reportar, busca a propósito el último
   balance del programa (p. ej. «balance», «corte», «van», «meses después del sismo») y usa ese si existe.
4. Acumulada para el programa en toda la ciudad, no la de un día, un barrio o una jornada.
5. Que puedas citar textualmente y con la URL exacta donde aparece.
Sólo compara (corresponde_a o partes) con nuestros reportes de la MISMA unidad: personas u hogares no se comparan
con registros de pago, y beneficiarios no se comparan con plata.
Si una cifra no cumple todo, no la reportes. No inventes ni calcules cifras. Los datos de personas no se reportan.
Al terminar, llama a reportar_cifras una sola vez.`

function preguntaCiudad(ciudad: Ciudad, programas: ProgramaLocal[], reportes: Reporte[]): string {
  return JSON.stringify(
    {
      ciudad: `${ciudad.municipio} (${ciudad.departamento}, DIVIPOLA ${ciudad.divipola})`,
      dominios_permitidos: ciudad.dominios,
      programas_conocidos: programas,
      nuestros_reportes: reportes.map((r) => ({
        id: r.id,
        origen: r.origen,
        descripcion: r.descripcion,
        unidad_de_beneficiarios: r.unidad,
        beneficiarios: r.beneficiarios,
        monto: r.monto,
        fecha: r.fecha,
        fuente: r.fuente
      })),
      instruccion:
        'Para cada cifra oficial que encuentres, di en corresponde_a cuáles de nuestros_reportes miden exactamente lo mismo y ' +
        'en partes cuáles son sólo una parte de ella (p. ej. el informe de un operador dentro del total del programa). ' +
        'No uses como fuente la misma de nuestros reportes (sería compararlos consigo mismos).'
    },
    null,
    1
  )
}

/** URLs que el agente vio de verdad: resultados de búsqueda y páginas leídas. Una cifra con otra URL se descarta. */
export function urlsVistas(contenido: readonly unknown[]): Set<string> {
  const out = new Set<string>()
  const agregar = (u: unknown) => typeof u === 'string' && out.add(normalizarUrl(u))
  for (const b of contenido as Array<Record<string, unknown>>) {
    if (b?.type === 'web_search_tool_result' && Array.isArray(b.content)) {
      for (const r of b.content as Array<Record<string, unknown>>) agregar(r?.url)
    }
    if (b?.type === 'web_fetch_tool_result' && b.content && typeof b.content === 'object') {
      agregar((b.content as Record<string, unknown>).url)
    }
  }
  return out
}

const normalizarUrl = (u: string) => u.trim().replace(/#.*$/, '').replace(/\/+$/, '').toLowerCase()

const hostDe = (u: string) => {
  try {
    return new URL(u).hostname.toLowerCase()
  } catch {
    return ''
  }
}

const enDominios = (u: string, dominios: readonly string[]) => {
  const h = hostDe(u)
  return dominios.some((d) => h === d || h.endsWith(`.${d}`))
}

/**
 * Filtra lo que devolvió el modelo: esquema, dominio permitido, URL efectivamente vista, programa e ids conocidos.
 * Pura.
 */
export function depurarCifras(
  entrada: unknown,
  ciudad: Ciudad,
  vistas: Set<string>,
  programas: ProgramaLocal[],
  reportes: Reporte[]
): { cifras: Cifra[]; descartadas: number } {
  const lista = z.object({ cifras: z.array(z.unknown()) }).safeParse(entrada)
  if (!lista.success) return { cifras: [], descartadas: 0 }
  const idsProgramas = new Set(programas.map((p) => p.id))
  const idsReportes = new Set(reportes.map((r) => r.id))
  const cifras: Cifra[] = []
  let descartadas = 0
  for (const bruta of lista.data.cifras) {
    const c = cifraSchema.safeParse(bruta)
    if (!c.success || !enDominios(c.data.fuente_url, ciudad.dominios) || !vistas.has(normalizarUrl(c.data.fuente_url))) {
      descartadas++
      continue
    }
    cifras.push({
      ...c.data,
      programa_id: c.data.programa_id && idsProgramas.has(c.data.programa_id) ? c.data.programa_id : null,
      corresponde_a: [...new Set(c.data.corresponde_a.filter((id) => idsReportes.has(id)))].sort(),
      partes: [...new Set(c.data.partes.filter((id) => idsReportes.has(id) && !c.data.corresponde_a.includes(id)))].sort()
    })
  }
  return { cifras, descartadas }
}

export type Contraste = {
  cifra: Cifra
  ayudaId: string
  reportado: number
  fechaReportado: string | null
  diferencia: number
  severidad: 'media' | 'alta'
  fuenteReportado: string
  /** `igual`: miden lo mismo. `partes`: nuestros reportes son partes de la cifra oficial y la superan. */
  regla: 'igual' | 'partes'
  individual: boolean
  sintetico: boolean
}

/**
 * Compara cada cifra oficial con la suma de los reportes que dice medir lo mismo. Hay alerta si difieren más del
 * 20 %, salvo que la oficial sea mayor y más reciente (las cifras acumuladas crecen) o venga de la misma fuente
 * que nuestro reporte. Pura.
 */
export function contrastar(cifras: Cifra[], reportes: Reporte[]): Contraste[] {
  const porId = new Map(reportes.map((r) => [r.id, r]))
  const out: Contraste[] = []
  const valorDe = (c: Cifra, r: Reporte) => (c.indicador === 'beneficiarios' ? r.beneficiarios : r.monto)
  for (const cifra of cifras) {
    for (const [regla, sintetico] of [['igual', false], ['partes', false], ['igual', true], ['partes', true]] as const) {
      const ids = regla === 'igual' ? cifra.corresponde_a : cifra.partes
      const propios = ids.map((id) => porId.get(id)).filter((r): r is Reporte => !!r && r.sintetico === sintetico)
      const valores = propios.map((r) => valorDe(cifra, r))
      if (propios.length === 0 || valores.some((v) => v === null)) continue
      if (propios.some((r) => r.fuente_url && hostDe(r.fuente_url) === hostDe(cifra.fuente_url))) continue
      const reportado = (valores as number[]).reduce((s, v) => s + v, 0)
      if (reportado <= 0) continue
      const fechaReportado = propios.map((r) => r.fecha).filter((f): f is string => !!f).sort().at(-1) ?? null
      let diferencia: number
      if (regla === 'igual') {
        diferencia = Math.abs(cifra.valor - reportado) / Math.max(cifra.valor, reportado)
        const crecioDespues = cifra.valor > reportado && !!cifra.fecha_dato && !!fechaReportado && cifra.fecha_dato > fechaReportado
        if (diferencia <= UMBRAL_ALERTA || crecioDespues) continue
      } else {
        // las partes no pueden sumar más que el todo: sólo si el total oficial es del mismo corte o posterior
        if (reportado <= cifra.valor * (1 + UMBRAL_ALERTA)) continue
        if (cifra.fecha_dato && fechaReportado && cifra.fecha_dato < fechaReportado) continue
        diferencia = (reportado - cifra.valor) / reportado
      }
      out.push({
        cifra,
        ayudaId: propios[0]!.ancla,
        reportado,
        fechaReportado,
        diferencia,
        severidad: diferencia > UMBRAL_ALTA ? 'alta' : 'media',
        fuenteReportado: [...new Set(propios.map((r) => r.fuente))].join(' y '),
        regla,
        individual: propios.every((r) => r.origen === 'registros_individuales'),
        sintetico
      })
    }
  }
  return out
}

const pesos = (v: number) => `$${Math.round(v).toLocaleString('es-CO')}`
const cantidad = (ind: Cifra['indicador'], v: number) =>
  ind === 'monto' ? pesos(v) : `${Math.round(v).toLocaleString('es-CO')} beneficiarios`

/** Textos públicos de la alerta. Sin datos de personas: sólo cifras agregadas y sus fuentes. */
export function textoAlerta(k: Contraste) {
  const que = k.cifra.indicador === 'monto' ? 'la plata entregada' : 'los beneficiarios atendidos'
  const fechaRep = k.fechaReportado ? ` con corte ${k.fechaReportado}` : ''
  const fechaOf = k.cifra.fecha_dato ? ` con corte ${k.cifra.fecha_dato}` : ''
  return {
    titulo: `Alertado por Verídia: ${que} en ${k.cifra.programa}`.slice(0, 160),
    descripcion_publica:
      `Lo reportado (${k.fuenteReportado}) suma ${cantidad(k.cifra.indicador, k.reportado)}${fechaRep}. ` +
      `${k.cifra.fuente_nombre} publica ${cantidad(k.cifra.indicador, k.cifra.valor)}${fechaOf}: «${k.cifra.cita}». ` +
      (k.regla === 'partes'
        ? `Lo reportado es sólo una parte de ese total y aun así lo supera en ${Math.round(k.diferencia * 100)} %.`
        : `La diferencia es de ${Math.round(k.diferencia * 100)} %.`),
    proximo_paso: 'La entidad debe aclarar cuál de las dos cifras es la correcta y publicar el soporte.'
  }
}

type Mensaje = Anthropic.Beta.Messages.BetaMessageParam

/** Cliente mínimo que usa el agente (así las pruebas lo simulan sin red). */
export type ClienteClaude = {
  crear(params: Anthropic.Beta.Messages.MessageCreateParamsNonStreaming): Promise<Anthropic.Beta.Messages.BetaMessage>
}

export function clienteAnthropic(apiKey: string): ClienteClaude {
  const c = new Anthropic({ apiKey, maxRetries: 2, timeout: 10 * 60_000 })
  return { crear: (params) => c.beta.messages.stream(params).finalMessage() }
}

/**
 * Una revisión de una ciudad: búsqueda web restringida + `reportar_cifras`. Reenvía los turnos pausados
 * (`pause_turn`) y, si el modelo termina sin reportar, se lo pide una vez.
 */
export async function preguntarCiudad(
  cliente: ClienteClaude,
  ciudad: Ciudad,
  programas: ProgramaLocal[],
  reportes: Reporte[]
): Promise<{ cifras: Cifra[]; descartadas: number; detalle: string }> {
  const messages: Mensaje[] = [{ role: 'user', content: preguntaCiudad(ciudad, programas, reportes) }]
  const contenido: unknown[] = []
  let pedido = false
  for (let vuelta = 0; vuelta < 8; vuelta++) {
    const r = await cliente.crear({
      model: MODELO_VERIDIA,
      max_tokens: 16000,
      betas: ['server-side-fallback-2026-07-01'],
      fallbacks: 'default',
      output_config: { effort: 'medium' },
      system: REGLAS,
      tools: [
        { type: 'web_search_20260318', name: 'web_search', max_uses: 8, allowed_domains: [...ciudad.dominios] },
        { type: 'web_fetch_20260318', name: 'web_fetch', max_uses: 6, allowed_domains: [...ciudad.dominios] },
        HERRAMIENTA_REPORTE as unknown as Anthropic.Beta.Messages.BetaTool
      ],
      tool_choice: { type: 'auto' },
      messages
    })
    contenido.push(...r.content)
    if (r.stop_reason === 'refusal') return { cifras: [], descartadas: 0, detalle: `${ciudad.municipio}: el modelo no respondió (refusal)` }
    if (r.stop_reason === 'pause_turn') {
      messages.push({ role: 'assistant', content: r.content })
      continue
    }
    const reporte = r.content.find((b) => b.type === 'tool_use' && b.name === 'reportar_cifras')
    if (reporte && reporte.type === 'tool_use') {
      if (r.stop_reason === 'max_tokens') return { cifras: [], descartadas: 0, detalle: `${ciudad.municipio}: respuesta cortada` }
      const d = depurarCifras(reporte.input, ciudad, urlsVistas(contenido), programas, reportes)
      return { ...d, detalle: `${ciudad.municipio}: ${d.cifras.length} cifras, ${d.descartadas} descartadas` }
    }
    if (pedido) break
    pedido = true
    messages.push({ role: 'assistant', content: r.content })
    messages.push({ role: 'user', content: 'Llama ahora a reportar_cifras con lo que encontraste (lista vacía si nada cumple).' })
  }
  return { cifras: [], descartadas: 0, detalle: `${ciudad.municipio}: el agente no reportó cifras` }
}

type Fila = Record<string, unknown>
const n = (v: unknown) => (v === null || v === undefined ? null : Number(v))

/** Programas locales de la ciudad y nuestras cifras agregadas reales, que es lo que se contrasta. */
export async function datosCiudad(db: D1Database, ciudad: Ciudad): Promise<{ programas: ProgramaLocal[]; reportes: Reporte[] }> {
  const [programas, reportes, individualesFilas] = await Promise.all([
    db
      .prepare(
        // Las líneas de SECOP I (`linea_S1…`) son solicitudes sueltas que a veces nombran a personas naturales:
        // al modelo no se le manda ningún nombre de persona.
        `SELECT p.id, p.nombre FROM programa_seguimiento s JOIN programas p ON p.id = s.programa_id
         WHERE (s.municipio LIKE ? OR (? = 'Cali' AND s.en_cali = 1)) AND p.id NOT LIKE 'linea\\_S1%' ESCAPE '\\'
           AND upper(p.nombre) NOT LIKE '%PERSONA NATURAL%'
         ORDER BY p.nombre LIMIT 60`
      )
      .bind(`%${ciudad.municipio}%`, ciudad.municipio)
      .all<Fila>(),
    db
      .prepare(
        `SELECT a.id, a.programa_id, p.nombre AS programa, c.objeto, a.n_beneficiarios, a.monto, a.fecha, a.estado_fuente, a.fuente_id,
           f.nombre AS fuente, f.url AS fuente_url
         FROM ayudas a LEFT JOIN programas p ON p.id = a.programa_id LEFT JOIN fuentes f ON f.id = a.fuente_id
         LEFT JOIN contratos c ON c.id_contrato = substr(a.id, 5) AND a.id LIKE 'inf\\_%' ESCAPE '\\'
         WHERE a.sintetico = 0 AND a.es_agregada = 1 AND (a.divipola = ? OR (a.divipola IS NULL AND a.municipio = ?))
         ORDER BY a.id`
      )
      .bind(ciudad.divipola, ciudad.municipio)
      .all<Fila>(),
    db.prepare(SQL_INDIVIDUALES).bind(ciudad.divipola, ciudad.municipio).all<Fila>()
  ])
  const agregados: Reporte[] = (reportes.results ?? []).map((r) => ({
      id: String(r.id),
      descripcion: [r.programa ?? r.objeto ?? 'Ayuda agregada', r.estado_fuente ? `(${r.estado_fuente})` : '']
        .join(' ')
        .trim()
        .slice(0, 400),
      unidad: FUENTES_POR_REGISTRO.has(String(r.fuente_id))
        ? 'registros de pago (un hogar puede tener varios)'
        : 'beneficiarios (personas u hogares)',
      programa_id: r.programa_id === null ? null : String(r.programa_id),
      beneficiarios: n(r.n_beneficiarios),
      monto: n(r.monto),
      fecha: r.fecha === null ? null : String(r.fecha).slice(0, 10),
      fuente: String(r.fuente ?? 'fuente sin nombre'),
      fuente_url: r.fuente_url === null ? null : String(r.fuente_url),
      origen: 'agregado' as const,
      sintetico: false,
      ancla: String(r.id)
  }))
  // Regla fija: si de un programa no hay agregado reportado, la cifra nuestra es la suma de los registros
  // individuales (personas distintas, plata, última fecha), cada modo por su lado.
  const conAgregado = new Set(agregados.map((r) => r.programa_id ?? ''))
  const individuales: Reporte[] = (individualesFilas.results ?? [])
    .filter((r) => Number(r.sintetico) === 1 || !conAgregado.has(String(r.programa_id ?? '')))
    .map((r) => {
      const sintetico = Number(r.sintetico) === 1
      const prog = r.programa_id === null ? 'sin_programa' : String(r.programa_id)
      return {
        id: `ind_${sintetico ? 'demo' : 'real'}_${prog}`,
        descripcion: `${r.programa ?? 'Ayudas sin programa'}: suma de registros individuales${sintetico ? ' (sintéticos de la demo)' : ''}`.slice(0, 400),
        unidad: 'beneficiarios (personas distintas, de registros individuales)',
        programa_id: r.programa_id === null ? null : String(r.programa_id),
        beneficiarios: n(r.personas),
        monto: n(r.monto),
        fecha: r.fecha === null ? null : String(r.fecha).slice(0, 10),
        fuente: sintetico ? 'Registros individuales de Verídia (sintéticos, demo)' : 'Registros individuales de Verídia',
        fuente_url: null,
        origen: 'registros_individuales' as const,
        sintetico,
        ancla: String(r.ancla)
      }
    })
  return {
    programas: (programas.results ?? []).map((p) => ({ id: String(p.id), nombre: String(p.nombre) })),
    reportes: [...agregados, ...individuales]
  }
}

/**
 * Registros individuales por programa y modo (real o sintético), con k ≥ 5 personas distintas. Comparte la
 * definición de «atendidos» del portal: beneficiarios distintos con al menos una ayuda.
 */
export const SQL_INDIVIDUALES = `SELECT a.programa_id, p.nombre AS programa, a.sintetico,
    COUNT(DISTINCT a.id_protegido) AS personas, SUM(a.monto) AS monto, MAX(a.fecha) AS fecha, MIN(a.id) AS ancla
  FROM ayudas a LEFT JOIN programas p ON p.id = a.programa_id
  WHERE a.es_agregada = 0 AND a.id_protegido IS NOT NULL AND (a.divipola = ? OR (a.divipola IS NULL AND a.municipio = ?))
  GROUP BY a.programa_id, a.sintetico HAVING COUNT(DISTINCT a.id_protegido) >= 5
  ORDER BY a.sintetico, personas DESC`

/** Fuentes cuyo conteo son registros de pago, no personas: el tablero de Cali cuenta giros, y un hogar recibe varios. */
const FUENTES_POR_REGISTRO = new Set(['cali_api_subsidios'])

const slug = (s: string) =>
  s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 80)

/** Guarda las cifras (una por ciudad, programa e indicador) y crea o actualiza las alertas públicas. */
export async function guardarRevision(
  db: D1Database,
  ciudad: Ciudad,
  cifras: Cifra[],
  contrastes: Contraste[],
  ahora: string
): Promise<{ cifras: number; nuevas: number; actualizadas: number }> {
  for (const c of cifras) {
    await db
      .prepare(
        `INSERT INTO cifras_oficiales (clave, municipio, divipola, programa_id, programa_nombre, indicador, valor, fecha_dato,
           fuente_nombre, fuente_url, cita, revisada_en, modelo) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(clave) DO UPDATE SET programa_id = excluded.programa_id, programa_nombre = excluded.programa_nombre,
           valor = excluded.valor, fecha_dato = excluded.fecha_dato, fuente_nombre = excluded.fuente_nombre,
           fuente_url = excluded.fuente_url, cita = excluded.cita, revisada_en = excluded.revisada_en, modelo = excluded.modelo`
      )
      .bind(
        `${ciudad.divipola}|${c.programa_id ?? slug(c.programa)}|${c.indicador}`,
        ciudad.municipio,
        ciudad.divipola,
        c.programa_id,
        c.programa,
        c.indicador,
        c.valor,
        c.fecha_dato,
        c.fuente_nombre,
        c.fuente_url,
        c.cita,
        ahora,
        MODELO_VERIDIA
      )
      .run()
  }
  // marca de revisión aunque no haya cifras: así la ciudad no se vuelve a revisar antes de tiempo
  await db
    .prepare(
      `INSERT INTO sync_estado (clave, actualizado_en) VALUES (?, ?)
       ON CONFLICT(clave) DO UPDATE SET actualizado_en = excluded.actualizado_en`
    )
    .bind(`veridia:${ciudad.divipola}`, ahora)
    .run()

  let nuevas = 0
  let actualizadas = 0
  for (const k of contrastes) {
    const t = textoAlerta(k)
    const tipo = k.cifra.indicador === 'monto' ? 'discrepancia_monto' : 'discrepancia_beneficiarios'
    const ayuda = await db
      .prepare('SELECT a.programa_id, a.municipio, a.comuna, c.id_contrato FROM ayudas a LEFT JOIN contratos c ON c.id_contrato = substr(a.id, 5) AND a.id LIKE ? WHERE a.id = ?')
      .bind('inf_%', k.ayudaId)
      .first<Fila>()
    const programa = k.cifra.programa_id ?? (ayuda?.programa_id as string | null) ?? null
    const detalle = `Verídia: oficial ${k.cifra.valor} vs reportado ${k.reportado} (${Math.round(k.diferencia * 100)} %).`
    const abierta = await db
      .prepare(
        `SELECT id FROM alertas WHERE ayuda_id = ? AND tipo = ? AND alertado_por = 'veridia'
         AND estado NOT IN ('resuelta','descartada') ORDER BY id DESC LIMIT 1`
      )
      .bind(k.ayudaId, tipo)
      .first<{ id: number }>()
    if (abierta) {
      await db
        .prepare(
          `UPDATE alertas SET severidad = ?, detalle = ?, titulo = ?, descripcion_publica = ?, fuente_nombre = ?, fuente_url = ?,
             fuente_fecha = ?, actualizada = ? WHERE id = ?`
        )
        .bind(k.severidad, detalle, t.titulo, t.descripcion_publica, k.cifra.fuente_nombre, k.cifra.fuente_url, k.cifra.fecha_dato, ahora, abierta.id)
        .run()
      actualizadas++
      continue
    }
    const r = await db
      .prepare(
        `INSERT INTO alertas (ayuda_id, contrato_id, tipo, severidad, estado, detalle, municipio, comuna, programa_id, titulo,
           descripcion_publica, estado_entrega, proximo_paso, detalle_disponible, actualizada, alertado_por, fuente_nombre,
           fuente_url, fuente_fecha, creada)
         VALUES (?, ?, ?, ?, 'abierta', ?, ?, ?, ?, ?, ?, 'con_alerta', ?, 1, ?, 'veridia', ?, ?, ?, ?) RETURNING id`
      )
      .bind(
        k.ayudaId,
        (ayuda?.id_contrato as string | null) ?? null,
        tipo,
        k.severidad,
        detalle,
        (ayuda?.municipio as string | null) ?? ciudad.municipio,
        k.individual ? null : ((ayuda?.comuna as string | null) ?? null),
        programa,
        t.titulo,
        t.descripcion_publica,
        t.proximo_paso,
        ahora,
        k.cifra.fuente_nombre,
        k.cifra.fuente_url,
        k.cifra.fecha_dato,
        ahora.replace('T', ' ').slice(0, 19)
      )
      .first<{ id: number }>()
    if (!r) continue
    await db.prepare('UPDATE alertas SET referencia_publica = ? WHERE id = ?').bind(referenciaDe(r.id), r.id).run()
    await db
      .prepare('INSERT INTO alertas_historial (alerta_id, titulo, descripcion_publica, fecha_evento) VALUES (?,?,?,?)')
      .bind(r.id, 'Verídia detectó la diferencia', `Fuente: ${k.cifra.fuente_nombre} (${k.cifra.fuente_url}).`, ahora.slice(0, 10))
      .run()
    nuevas++
  }
  return { cifras: cifras.length, nuevas, actualizadas }
}

/** ¿Toca revisar la ciudad? No si se revisó hace menos de `DIAS_ENTRE_REVISIONES`. */
export async function tocaRevisar(db: D1Database, ciudad: Ciudad, ahoraMs: number): Promise<boolean> {
  const f = await db.prepare('SELECT actualizado_en FROM sync_estado WHERE clave = ?').bind(`veridia:${ciudad.divipola}`).first<Fila>()
  if (!f?.actualizado_en) return true
  return ahoraMs - Date.parse(String(f.actualizado_en)) >= DIAS_ENTRE_REVISIONES * 86_400_000
}

export type ResultadoVeridia = { cifras: number; nuevas: number; actualizadas: number; errores: number; detalle: string[] }

/** Revisa las ciudades que tocan. Una ciudad que falla no detiene a las demás. */
export async function correrVeridia(
  db: D1Database,
  cliente: ClienteClaude,
  opciones: { ahoraMs?: number; ciudades?: readonly Ciudad[]; forzar?: boolean } = {}
): Promise<ResultadoVeridia> {
  const ahoraMs = opciones.ahoraMs ?? Date.now()
  const out: ResultadoVeridia = { cifras: 0, nuevas: 0, actualizadas: 0, errores: 0, detalle: [] }
  for (const ciudad of opciones.ciudades ?? CIUDADES_VERIDIA) {
    try {
      if (!opciones.forzar && !(await tocaRevisar(db, ciudad, ahoraMs))) {
        out.detalle.push(`${ciudad.municipio}: revisada hace menos de ${DIAS_ENTRE_REVISIONES} días`)
        continue
      }
      const { programas, reportes } = await datosCiudad(db, ciudad)
      const r = await preguntarCiudad(cliente, ciudad, programas, reportes)
      const contrastes = contrastar(r.cifras, reportes)
      const g = await guardarRevision(db, ciudad, r.cifras, contrastes, new Date(ahoraMs).toISOString())
      out.cifras += g.cifras
      out.nuevas += g.nuevas
      out.actualizadas += g.actualizadas
      out.detalle.push(`${r.detalle}; ${contrastes.length} discrepancias`)
    } catch (e) {
      out.errores++
      out.detalle.push(`${ciudad.municipio}: ${e instanceof Anthropic.APIError ? `API ${e.status}` : (e as Error).message}`)
    }
  }
  return out
}
