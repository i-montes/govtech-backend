import type { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { publicarAlertasDemo } from '../../src/services/alertas-demo.ts'
import { buscarAlertas } from '../../src/services/portal.ts'
import { cifrasOficiales, detalleContrato } from '../../src/services/transparencia.ts'
import {
  CIUDADES_VERIDIA,
  contrastar,
  correrVeridia,
  depurarCifras,
  textoAlerta,
  urlsVistas,
  type Cifra,
  type ClienteClaude,
  type Reporte
} from '../../src/services/veridia.ts'
import { nuevaBase } from './base-sqlite.ts'

/** D1 sobre node:sqlite con run/first/all y meta.changes. */
function d1(db: DatabaseSync): D1Database {
  return {
    prepare(sql: string) {
      const stmt = db.prepare(sql)
      const hacer = (args: (string | number | null)[]) => ({
        async run() {
          const r = stmt.run(...args)
          return { success: true, meta: { changes: Number(r.changes) } }
        },
        async first() {
          return stmt.get(...args) ?? null
        },
        async all() {
          return { results: stmt.all(...args), success: true, meta: {} }
        }
      })
      return { bind: (...args: (string | number | null)[]) => hacer(args), ...hacer([]) }
    }
  } as unknown as D1Database
}

const manizales = CIUDADES_VERIDIA.find((c) => c.municipio === 'Manizales')!
const URL_OF = 'https://manizales.gov.co/boletin/ayudas-sismo'

const reporte: Reporte = {
  id: 'inf_CO1.PCCNTR.1',
  descripcion: 'Entrega de bonos de mercado',
  unidad: 'beneficiarios (personas u hogares)',
  programa_id: null,
  beneficiarios: 1230,
  monto: 439_110_000,
  fecha: '2026-10-07',
  fuente: 'Informes de operadores en SECOP II',
  fuente_url: 'https://community.secop.gov.co/',
  origen: 'agregado',
  sintetico: false,
  ancla: 'inf_CO1.PCCNTR.1'
}

const cifra = (c: Partial<Cifra> = {}): Cifra => ({
  programa: 'Bonos de mercado',
  programa_id: null,
  corresponde_a: [reporte.id],
  partes: [],
  indicador: 'beneficiarios',
  valor: 2000,
  fecha_dato: '2026-09-30',
  fuente_nombre: 'Alcaldía de Manizales – boletín',
  fuente_url: URL_OF,
  cita: '2.000 familias recibieron bonos de mercado',
  ...c
})

describe('depurarCifras', () => {
  const vistas = new Set([URL_OF.toLowerCase()])
  it('acepta una cifra de un dominio permitido y una URL que el agente vio', () => {
    const r = depurarCifras({ cifras: [cifra()] }, manizales, vistas, [], [reporte])
    expect(r).toEqual({ cifras: [cifra()], descartadas: 0 })
  })
  it('descarta dominios fuera de la lista, URLs no vistas y valores no positivos', () => {
    const r = depurarCifras(
      {
        cifras: [
          cifra({ fuente_url: 'https://periodico.com/nota' }),
          cifra({ fuente_url: 'https://manizales.gov.co/otra' }),
          cifra({ valor: 0 }),
          { basura: true }
        ]
      },
      manizales,
      new Set([...vistas, 'https://periodico.com/nota']),
      [],
      [reporte]
    )
    expect(r).toEqual({ cifras: [], descartadas: 4 })
  })
  it('borra programas e ids de reportes que no conoce', () => {
    const r = depurarCifras({ cifras: [cifra({ programa_id: 'inventado', corresponde_a: ['x', reporte.id] })] }, manizales, vistas, [], [reporte])
    expect(r.cifras[0]).toMatchObject({ programa_id: null, corresponde_a: [reporte.id] })
  })
  it('urlsVistas toma búsquedas y páginas leídas', () => {
    const v = urlsVistas([
      { type: 'web_search_tool_result', content: [{ type: 'web_search_result', url: 'https://a.gov.co/x/' }] },
      { type: 'web_fetch_tool_result', content: { type: 'web_fetch_result', url: 'https://B.gov.co/y#z' } }
    ])
    expect([...v].sort()).toEqual(['https://a.gov.co/x', 'https://b.gov.co/y'])
  })
})

describe('contrastar', () => {
  it('alerta si difieren más del 20 % (alta si más del 50 %)', () => {
    const [k] = contrastar([cifra({ valor: 2000, fecha_dato: '2026-10-01' })], [reporte])
    expect(k).toMatchObject({ ayudaId: reporte.id, reportado: 1230, severidad: 'media' })
    expect(contrastar([cifra({ valor: 500 })], [reporte])[0]?.severidad).toBe('alta')
  })
  it('no alerta con diferencias pequeñas, sin correspondencia o de la misma fuente', () => {
    expect(contrastar([cifra({ valor: 1300 })], [reporte])).toEqual([])
    expect(contrastar([cifra({ corresponde_a: [] })], [reporte])).toEqual([])
    expect(contrastar([cifra({ fuente_url: 'https://community.secop.gov.co/x' })], [reporte])).toEqual([])
  })
  it('no alerta si la oficial es mayor y más reciente (las cifras acumuladas crecen)', () => {
    expect(contrastar([cifra({ valor: 2000, fecha_dato: '2026-11-30' })], [reporte])).toEqual([])
  })
  it('suma los reportes que miden lo mismo y compara la plata', () => {
    const otro = { ...reporte, id: 'inf_CO1.PCCNTR.2', monto: 60_890_000 }
    const [k] = contrastar([cifra({ indicador: 'monto', valor: 900_000_000, corresponde_a: [reporte.id, otro.id] })], [reporte, otro])
    expect(k?.reportado).toBe(500_000_000)
  })
  it('regla de partes: los informes de operadores no pueden sumar más que el total oficial del mismo corte', () => {
    const parte = cifra({ corresponde_a: [], partes: [reporte.id], valor: 900, fecha_dato: '2026-10-31' })
    expect(contrastar([parte], [reporte])[0]).toMatchObject({ regla: 'partes', reportado: 1230, severidad: 'media' })
    // si el total oficial es más viejo que nuestro reporte, no se compara
    expect(contrastar([{ ...parte, fecha_dato: '2026-09-01' }], [reporte])).toEqual([])
    // si las partes no superan el total, nada
    expect(contrastar([{ ...parte, valor: 8511 }], [reporte])).toEqual([])
  })
  it('el texto público dice las dos cifras, la fuente y la cita', () => {
    const [k] = contrastar([cifra({ fecha_dato: '2026-10-01' })], [reporte])
    const t = textoAlerta(k!)
    expect(t.titulo).toMatch(/^Alertado por Verídia/)
    expect(t.descripcion_publica).toContain('Alcaldía de Manizales')
    expect(t.descripcion_publica).toContain('«2.000 familias recibieron bonos de mercado»')
  })
})

function baseConManizales() {
  const db = nuevaBase()
  db.exec(`
    INSERT INTO entidades (id, nombre, tipo) VALUES ('ent', 'Alcaldía', 'alcaldia');
    INSERT INTO fuentes (id, nombre, tipo, url) VALUES ('secop_informes', 'Informes de operadores en SECOP II', 'secop', 'https://community.secop.gov.co/');
    INSERT INTO contratos (id_contrato, entidad_id, objeto, valor, municipio, departamento, origen, documento_contratista, contratista)
      VALUES ('CO1.PCCNTR.1', 'ent', 'Entrega de bonos de mercado', 500000000, 'Manizales', 'CALDAS', 'secop', '900123456', 'OPERADOR SAS');
    INSERT INTO ayudas (id, entidad_id, monto, fecha, fuente, fuente_id, estado, municipio, departamento, divipola, es_agregada, n_beneficiarios)
      VALUES ('inf_CO1.PCCNTR.1', 'ent', 439110000, '2026-10-07', 'secop', 'secop_informes', 'reportada', 'Manizales', 'CALDAS', '17001', 1, 1230);
  `)
  return db
}

/** Cliente simulado: primero pausa (pause_turn), luego busca y reporta. */
function clienteSimulado(entrada: unknown): ClienteClaude & { llamadas: number } {
  const c = {
    llamadas: 0,
    async crear() {
      c.llamadas++
      if (c.llamadas === 1) return { stop_reason: 'pause_turn', content: [{ type: 'text', text: 'buscando' }] } as never
      return {
        stop_reason: 'tool_use',
        content: [
          { type: 'web_search_tool_result', tool_use_id: 's1', content: [{ type: 'web_search_result', url: URL_OF, title: 'Boletín' }] },
          { type: 'tool_use', id: 't1', name: 'reportar_cifras', input: entrada }
        ]
      } as never
    }
  }
  return c
}

describe('correrVeridia', () => {
  it('guarda la cifra, levanta una alerta pública «Alertado por Verídia» y no repite la ciudad en 7 días', async () => {
    const sqlite = baseConManizales()
    const db = d1(sqlite)
    const cliente = clienteSimulado({ cifras: [cifra({ fecha_dato: '2026-10-01' })] })
    const ahoraMs = Date.parse('2026-12-13T10:00:00Z')
    const r = await correrVeridia(db, cliente, { ahoraMs, ciudades: [manizales] })
    expect(r).toMatchObject({ cifras: 1, nuevas: 1, errores: 0 })
    expect(cliente.llamadas).toBe(2)

    const publicas = await buscarAlertas(db, { demo: false, ciudad: 'Manizales', pagina: 1, porPagina: 10 })
    expect(publicas.total).toBe(1)
    expect(publicas.datos[0]).toMatchObject({
      tipo: 'discrepancia_beneficiarios',
      estado_entrega: 'con_alerta',
      alertado_por: 'veridia',
      fuente_url: URL_OF,
      detalle_disponible: 1
    })
    expect(String(publicas.datos[0]!.referencia)).toMatch(/^REC-\d{4,}$/)

    const contrato = await detalleContrato(db, 'CO1.PCCNTR.1')
    expect(contrato?.alertas_abiertas).toBe(1)
    expect(contrato?.contratista).toBe('OPERADOR SAS')
    const manizalesCifras = await cifrasOficiales(db, 'Manizales', false)
    expect(manizalesCifras.oficiales).toHaveLength(1)
    expect(manizalesCifras.reportadas).toEqual([expect.objectContaining({ origen: 'agregado', unidad: 'beneficiarios', beneficiarios: 1230 })])

    // segunda corrida el mismo día: no llama al modelo
    const otra = clienteSimulado({ cifras: [] })
    const r2 = await correrVeridia(db, otra, { ahoraMs: ahoraMs + 3_600_000, ciudades: [manizales] })
    expect(otra.llamadas).toBe(0)
    expect(r2.detalle[0]).toMatch(/menos de 7 días/)

    // forzada, con la misma discrepancia: actualiza la alerta abierta, no crea otra
    const r3 = await correrVeridia(db, clienteSimulado({ cifras: [cifra({ fecha_dato: '2026-10-01', valor: 2100 })] }), {
      ahoraMs, ciudades: [manizales], forzar: true
    })
    expect(r3).toMatchObject({ nuevas: 0, actualizadas: 1 })
  })

  it('regla fija: sin agregado, la cifra nuestra sale de los registros individuales; lo sintético sólo alerta en la demo', async () => {
    const sqlite = nuevaBase()
    const armenia = CIUDADES_VERIDIA.find((c) => c.municipio === 'Armenia')!
    const URL_AR = 'https://armenia.gov.co/noticias/balance-ayudas'
    sqlite.exec(`INSERT INTO entidades (id, nombre, tipo) VALUES ('ent', 'Alcaldía', 'alcaldia');
      INSERT INTO programas (id, nombre, entidad_id) VALUES ('ps_armenia_alianza', 'Alianza por la Reactivación Empresarial de Armenia', 'ent');`)
    const ins = sqlite.prepare(`INSERT INTO beneficiarios (id_protegido, municipio, sintetico) VALUES (?, 'Armenia', 1)`)
    const ay = sqlite.prepare(`INSERT INTO ayudas (id, id_protegido, entidad_id, programa_id, monto, fecha, fuente, estado, municipio, comuna, divipola, sintetico)
      VALUES (?, ?, 'ent', 'ps_armenia_alianza', 1000000, '2026-10-01', 'api', 'reportada', 'Armenia', '7', '63001', 1)`)
    for (let i = 1; i <= 6; i++) (ins.run(`b${i}`), ay.run(`s${i}`, `b${i}`))
    const db = d1(sqlite)
    const cifraAr = cifra({
      programa: 'Alianza por la Reactivación Empresarial', programa_id: 'ps_armenia_alianza',
      corresponde_a: ['ind_demo_ps_armenia_alianza'], valor: 40, fecha_dato: '2026-09-30', fuente_url: URL_AR
    })
    const cliente: ClienteClaude = {
      crear: async () => ({
        stop_reason: 'tool_use',
        content: [
          { type: 'web_fetch_tool_result', tool_use_id: 'f1', content: { type: 'web_fetch_result', url: URL_AR } },
          { type: 'tool_use', id: 't1', name: 'reportar_cifras', input: { cifras: [cifraAr] } }
        ]
      }) as never
    }
    const r = await correrVeridia(db, cliente, { ciudades: [armenia] })
    expect(r).toMatchObject({ cifras: 1, nuevas: 1 })
    const demo = await buscarAlertas(db, { demo: true, ciudad: 'Armenia', pagina: 1, porPagina: 10 })
    expect(demo.total).toBe(1)
    // sin la comuna de una persona: la alerta es del agregado de registros individuales
    expect(demo.datos[0]).toMatchObject({ alertado_por: 'veridia', comuna: null, tipo: 'discrepancia_beneficiarios' })
    expect((await buscarAlertas(db, { demo: false, ciudad: 'Armenia', pagina: 1, porPagina: 10 })).total).toBe(0)

    const demoCifras = await cifrasOficiales(db, 'Armenia', true)
    expect(demoCifras.reportadas).toEqual([
      expect.objectContaining({ origen: 'registros_individuales', unidad: 'personas', beneficiarios: 6, monto: 6000000 })
    ])
    expect((await cifrasOficiales(db, 'Armenia', false)).reportadas).toEqual([])
  })

  it('un error del cliente queda en el resultado y no rompe la corrida', async () => {
    const db = d1(baseConManizales())
    const malo: ClienteClaude = { crear: async () => { throw new Error('red caída') } }
    const r = await correrVeridia(db, malo, { ciudades: [manizales] })
    expect(r).toMatchObject({ errores: 1, nuevas: 0 })
    expect(r.detalle[0]).toContain('red caída')
  })
})

describe('publicarAlertasDemo', () => {
  it('publica alertas sólo de ayudas sintéticas con confirmación nada o menos (< 90 %), sin duplicar', async () => {
    const sqlite = nuevaBase()
    sqlite.exec(`
      INSERT INTO entidades (id, nombre, tipo) VALUES ('ent', 'Alcaldía', 'alcaldia');
      INSERT INTO ayudas (id, entidad_id, monto, fecha, fuente, estado, municipio, comuna, sintetico) VALUES
        ('s1', 'ent', 500000, '2026-09-01', 'api', 'reportada', 'Cali', '3', 1),
        ('s2', 'ent', 500000, '2026-09-01', 'api', 'reportada', 'Cali', '4', 1),
        ('s3', 'ent', 500000, '2026-09-01', 'api', 'reportada', 'Cali', '5', 1),
        ('r1', 'ent', 500000, '2026-09-01', 'api', 'reportada', 'Cali', '3', 0);
      INSERT INTO confirmaciones (ayuda_id, canal, respuesta, monto_reportado, fecha) VALUES
        ('s1', 'whatsapp', 'nada', NULL, '2026-09-10'),
        ('s2', 'whatsapp', 'menos', 200000, '2026-09-11'),
        ('s3', 'whatsapp', 'menos', 480000, '2026-09-12'),
        ('r1', 'whatsapp', 'nada', NULL, '2026-09-10');
    `)
    const db = d1(sqlite)
    expect(await publicarAlertasDemo(db)).toEqual({ nuevas: 2, publicadas: 2 })
    expect(await publicarAlertasDemo(db)).toEqual({ nuevas: 0, publicadas: 0 })

    const demo = await buscarAlertas(db, { demo: true, ciudad: 'Cali', pagina: 1, porPagina: 10 })
    expect(demo.total).toBe(2)
    expect(demo.datos.map((d) => d.tipo).sort()).toEqual(['confirmacion_menos', 'confirmacion_nada'])
    expect(demo.datos.every((d) => d.estado_entrega === 'con_alerta' && d.alertado_por === null)).toBe(true)
    // R11: la ayuda real no se publica
    expect((await buscarAlertas(db, { demo: false, ciudad: 'Cali', pagina: 1, porPagina: 10 })).total).toBe(0)
  })
})
