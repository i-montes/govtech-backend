import { Hono } from 'hono'
import { beforeAll, describe, expect, it } from 'vitest'
import { errorHandler } from '../../src/lib/errors.ts'
import { transparencia } from '../../src/routes/transparencia.ts'
import {
  beneficiarios,
  buscadorDivipola,
  celda,
  contarCadena,
  contratistaPublico,
  contratos,
  control,
  dondeProgramas,
  esCali,
  evidenciasPrograma,
  fuentes,
  partirCadena,
  partirFalta,
  porcentajeCumplimiento,
  programa,
  programas,
  resumen,
  rutaDelDinero,
  subsidiosContratacion,
  territorioComunas,
  territorios
} from '../../src/services/transparencia.ts'
import type { AppEnv } from '../../src/types.ts'
import { d1Drizzle, nuevaBase } from './base-sqlite.ts'

const CADENA =
  'anuncio: sí · norma: sí · asignación: parcial · presupuesto: sí · compromiso: no · giro: no aplica · contrato: sí · ' +
  'ejecución: parcial · pagos: no · entrega: no · confirmación: pendiente'

describe('cadena de 11 eslabones', () => {
  it('parte `que_se_puede_seguir` en los 11 eslabones con estados normalizados', () => {
    const c = partirCadena(CADENA)
    expect(Object.keys(c)).toHaveLength(11)
    expect(c).toMatchObject({ anuncio: 'si', asignación: 'parcial', compromiso: 'no', giro: 'no_aplica', confirmación: 'pendiente' })
  })

  it('un eslabón ausente o un estado desconocido es `sin_dato`', () => {
    expect(partirCadena(null).anuncio).toBe('sin_dato')
    expect(partirCadena('anuncio: quizá').anuncio).toBe('sin_dato')
    expect(partirCadena('anuncio: sí').pagos).toBe('sin_dato')
  })

  it('parte `falta` por eslabón e ignora partes que no son eslabones', () => {
    const f = partirFalta('asignación: no hay acto | pagos: SECOP no registra facturas | otra cosa: x | sin dos puntos')
    expect(f).toEqual({ asignación: 'no hay acto', pagos: 'SECOP no registra facturas' })
  })

  it('cuenta programas por estado en cada eslabón', () => {
    const r = contarCadena([CADENA, 'anuncio: no', null])
    expect(r[0]).toMatchObject({ orden: 1, eslabon: 'anuncio', si: 1, no: 1, sin_dato: 1 })
    expect(r[5]).toMatchObject({ eslabon: 'giro', no_aplica: 1, sin_dato: 2 })
  })
})

describe('reglas de publicación', () => {
  it('k ≥ 5 en cada conteo de personas, también el cero', () => {
    expect(celda(5)).toBe(5)
    expect(celda(4)).toEqual({ suprimido: true })
    expect(celda(0)).toEqual({ suprimido: true })
  })

  it('el nombre del contratista sólo si su documento es un NIT', () => {
    expect(contratistaPublico('Fundación X', '890321989')).toBe('Fundación X')
    expect(contratistaPublico('Persona Natural', '1112223334')).toBeNull()
    expect(contratistaPublico('Persona Natural', '16789012')).toBeNull()
    expect(contratistaPublico('Sin documento', null)).toBeNull()
  })

  it('% de cumplimiento excluye `no_requerida` y es null sin base', () => {
    expect(porcentajeCumplimiento({ realizada_con_evidencia: 2, realizada_sin_evidencia: 1, no_reporta: 1, no_requerida: 3 })).toBe(0.75)
    expect(porcentajeCumplimiento({ no_requerida: 2 })).toBeNull()
  })

  it('territorio de programas: Cali toma `en_cali` y los comodines LIKE del usuario se escapan', () => {
    expect(esCali('Santiago de Cali')).toBe(true)
    expect(esCali('Calima')).toBe(false)
    const cali = dondeProgramas({ ciudad: 'CALI' })
    expect(cali.sql).toContain('s.en_cali = 1')
    expect(dondeProgramas({ ciudad: 'Pereira' }).sql).not.toContain('en_cali')
    expect(dondeProgramas({ ciudad: '50%_x' }).args).toEqual(['%50\\%\\_x%'])
    expect(dondeProgramas({ departamento: 'Valle del Cauca' }).sql).toContain("s.departamento = 'nacional'")
  })
})

describe('consultas sobre las migraciones (node:sqlite)', () => {
  let DB: D1Database

  beforeAll(() => {
    const db = nuevaBase()
    db.exec(`
      INSERT INTO fuentes (id, nombre, tipo, url, fecha_corte, descargada_en) VALUES
        ('secop_contratos', 'SECOP II', 'secop', 'https://www.datos.gov.co', NULL, '2026-12-12T23:00:00+00:00'),
        ('sintetico_p12', 'Datos sintéticos del piloto', 'csv', NULL, NULL, NULL);
      INSERT INTO entidades (id, nombre, tipo, municipio, departamento) VALUES ('ent', 'Alcaldía', 'alcaldia', 'Cali', 'Valle del Cauca');
      INSERT INTO programas (id, nombre, entidad_id, monto_anunciado, fuente_id) VALUES
        ('p_cali', 'Capital semilla', 'ent', 1000, 'secop_contratos'),
        ('p_hogar', 'Arriendo', 'ent', 5000, NULL),
        ('p_pereira', 'Apoyo Pereira', 'ent', NULL, NULL);
      INSERT INTO programa_atributos (programa_id, unidad_beneficiaria) VALUES ('p_cali', 'negocio'), ('p_hogar', 'hogar');
      INSERT INTO programa_seguimiento (programa_id, foco, en_cali, municipio, departamento, valor_contratos, n_contratos,
        pagado_secop, dispersado_reportado, hacienda_asignado, girado_nacion, que_se_puede_seguir, pasos_si, pasos_aplican, falta,
        calculado_en) VALUES
        ('p_cali', 'reactivacion_negocios', 1, NULL, NULL, 300, 2, 0, NULL, 700, NULL, '${CADENA}', 4, 10, 'pagos: SECOP no registra facturas', '2026-12-13T00:31:42Z'),
        ('p_hogar', 'apoyo_hogares', 1, NULL, NULL, NULL, 0, NULL, 900, 700, 800, 'anuncio: sí', 1, 11, NULL, NULL),
        ('p_pereira', 'otro', 0, 'Pereira', 'Risaralda', NULL, 0, NULL, NULL, NULL, NULL, NULL, 0, 0, NULL, NULL);
      INSERT INTO contratos (id_contrato, entidad_id, contratista, documento_contratista, objeto, valor, valor_pagado, municipio,
        departamento, origen, fuente_id) VALUES
        ('C1', 'ent', 'Fundación Operadora', '890321989', 'Operar el fondo', 200, 0, 'Cali', 'Valle del Cauca', 'tablero_cali', 'secop_contratos'),
        ('C2', 'ent', 'Persona Natural', NULL, 'Apoyo a la gestión', 100, 0, 'Cali', 'Valle del Cauca', 'tablero_cali', 'secop_contratos'),
        ('C3', 'ent', 'Otra SAS', '900111222', 'Obra', 50, 10, 'Pereira', 'Risaralda', 'palabra_clave', 'secop_contratos'),
        ('C4', 'ent', 'Sin lugar', NULL, 'x', 1, 0, 'No Definido', 'Caldas', 'palabra_clave', NULL);
      INSERT INTO contrato_programa (contrato_id, programa_id, relacion) VALUES ('C1', 'p_cali', 'ejecuta'), ('C2', 'p_cali', 'ejecuta');
      INSERT INTO contrato_alcance (contrato_id, alcance) VALUES ('C1', 'apoyo_afectados_sismo'), ('C2', 'no_entrega_apoyos');
      INSERT INTO documentos (id_documento, contrato_id, etapa, resumen_texto) VALUES
        ('d1', 'C1', 'precontractual', 'TEXTO-PRIVADO'), ('d2', 'C1', 'contractual', NULL), ('d3', 'C1', 'ejecucion', NULL),
        ('d4', 'C3', 'precontractual', NULL);
      INSERT INTO actividades_informe (id_documento, contrato_id, n, obligacion, gestion, resultado) VALUES
        ('d3', 'C1', 1, 'Obligación 1', 'GESTION-PRIVADA', 'realizada_con_evidencia'),
        ('d3', 'C1', 2, 'Obligación 2', NULL, 'no_reporta'),
        ('d3', 'C1', 0, 'encabezado', NULL, 'generica');
      INSERT INTO verificaciones (contrato_id, regla, resultado, calculado_en) VALUES
        ('C1', 'M1', 'cumple', '2026-12-12 23:12:06'), ('C1', 'M10', 'sin_info', NULL), ('C1', 'M2', 'no_cumple', NULL),
        ('C3', 'M1', 'no_cumple', NULL);
      INSERT INTO verificaciones_objeto (objeto_tipo, objeto_id, regla, resultado) VALUES
        ('programa', 'p_cali', 'M16', 'no_cumple'), ('giro', 'g1:esperado', 'M15', 'cumple');
      INSERT INTO alertas (contrato_id, tipo, severidad, estado, detalle) VALUES
        ('C1', 'M2', 'alta', 'abierta', 'DETALLE-INTERNO'), ('C3', 'M1', 'media', 'abierta', NULL), ('C3', 'M8', 'media', 'resuelta', NULL);
      INSERT INTO flujos (etapa, tipo, monto, confianza, destino_id) VALUES
        ('girado', 'giro_nacion', 800, 0.7, 'cali_alcaldia'), ('girado', 'brecha_sin_contrato', 100, 0, 'cali_alcaldia'),
        ('contratado', 'contrato_ps', 5, 1, 'ctr:16789012');
      INSERT INTO sync_estado (clave, valor, actualizado_en) VALUES ('historico_cargado_en', 'cursor-interno', '2026-12-13T00:31:42Z');
    `)
    // Ayudas sintéticas en Cali: comuna 1 con 6 personas (5 con negocio), comuna 2 con 2 personas y 3 sin comuna.
    // Cada persona del grupo «a» recibe los dos programas.
    const ins = db.prepare('INSERT INTO beneficiarios (id_protegido, municipio, comuna, sintetico) VALUES (?, ?, ?, 1)')
    const ay = db.prepare(
      `INSERT INTO ayudas (id, id_protegido, entidad_id, programa_id, monto, fecha, fuente, estado, municipio, comuna, sintetico)
       VALUES (?, ?, 'ent', ?, ?, '2026-10-01', 'csv', 'reportada', 'Cali', ?, 1)`
    )
    let i = 0
    const persona = (id: string, comuna: string | null, progs: [string, number][]) => {
      ins.run(id, 'Cali', comuna)
      for (const [p, monto] of progs) ay.run(`a${++i}`, id, p, monto, comuna)
    }
    for (let k = 1; k <= 5; k++) persona(`a${k}`, '1', [['p_cali', 2_000_000], ['p_hogar', 900]])
    persona('b1', '1', [['p_hogar', 500_000]])
    persona('c1', '2', [['p_hogar', 500_000]])
    persona('c2', '2', [['p_hogar', 500_000]])
    for (let k = 1; k <= 3; k++) persona(`f${k}`, 'fuera_de_comunas', [['p_hogar', 100]])
    // Real: un total agregado del tablero (sin personas).
    db.exec(`INSERT INTO ayudas (id, entidad_id, programa_id, monto, fuente, municipio, es_agregada, n_beneficiarios, sintetico)
      VALUES ('agr', 'ent', 'p_hogar', 900, 'agregado', 'Cali', 1, 37, 0)`)
    DB = d1Drizzle(db).DB
  })

  it('territorios: departamentos con sus municipios, sin «No Definido»', async () => {
    const r = await territorios(DB)
    expect(r.departamentos.map((d) => d.departamento)).toEqual(['Valle del Cauca', 'Risaralda'])
    expect(r.departamentos[0]).toMatchObject({ contratos: 2, municipios: [{ municipio: 'Cali', contratos: 2 }] })
  })

  it('resumen: documentos por etapa, territorio, verificaciones sin simulación y corte en hora de Colombia', async () => {
    const todo = await resumen(DB, {}, false)
    expect(todo.documentos).toEqual({
      total: 4,
      agrupado: { precontractual: 2, contractual: 1, otras: 1 },
      por_etapa: { contractual: 1, ejecucion: 1, precontractual: 2 }
    })
    expect(todo.programas).toEqual({ inventario: 3, en_territorio: 3 })
    expect(todo.verificaciones).toEqual({ total: 5, contratos: 4, otros_objetos: 1 })
    expect(todo.alertas_abiertas).toEqual({ total: 2, por_severidad: { alta: 1, media: 1, baja: 0 } })
    expect(todo.fecha_corte).toBe('2026-12-12')
    const cali = await resumen(DB, { ciudad: 'cali' }, true)
    expect(cali.origen_datos).toBe('reales_y_sinteticos')
    expect(cali.documentos.total).toBe(3)
    expect(cali.programas.en_territorio).toBe(2)
    expect(cali.contratos.total).toBe(2)
    expect(cali.verificaciones).toEqual({ total: 4, contratos: 3, otros_objetos: 1 })
    expect(JSON.stringify(cali)).not.toContain('cursor-interno')
  })

  it('programas: por foco, cadena y filas; `foco` filtra la lista pero no el conteo por foco', async () => {
    const r = await programas(DB, { ciudad: 'Cali' })
    expect(r.total).toBe(2)
    expect(r.por_foco).toEqual([
      { foco: 'reactivacion_negocios', programas: 1, pct: 0.5 },
      { foco: 'apoyo_hogares', programas: 1, pct: 0.5 }
    ])
    expect(r.cadena[0]).toMatchObject({ eslabon: 'anuncio', si: 2 })
    expect(r.programas[0]).toMatchObject({ programa_id: 'p_hogar', a_usuarios_publicado: 900, contratado: null })
    const f = await programas(DB, { ciudad: 'Cali' }, 'apoyo_hogares')
    expect(f.programas.map((p) => p.programa_id)).toEqual(['p_hogar'])
    expect(f.por_foco).toHaveLength(2)
    expect((await programas(DB, { departamento: 'Risaralda' })).programas.map((p) => p.programa_id)).toEqual(['p_pereira'])
  })

  it('ficha: cadena con lo que falta, contratos sin documento ni texto de informes, cumplimiento como conteo', async () => {
    const r = await programa(DB, 'p_cali')
    expect(r).not.toBeNull()
    expect(r!.cadena.find((e) => e.eslabon === 'pagos')).toMatchObject({ estado: 'no', falta: 'SECOP no registra facturas' })
    expect(r!.dinero).toMatchObject({ anunciado: 1000, contratado: 300, hacienda_asignado: 700, girado_nacion: null })
    const [c1, c2] = r!.contratos
    expect(c1).toMatchObject({ id_contrato: 'C1', contratista: 'Fundación Operadora', documentos: 3, alertas_abiertas: 1 })
    expect(c1!.medidas.map((m) => m.regla)).toEqual(['M1', 'M2', 'M10'])
    expect(c1!.cumplimiento).toMatchObject({ informes: 1, pct: 0.5 })
    expect(c2).toMatchObject({ id_contrato: 'C2', contratista: null, cumplimiento: null })
    const texto = JSON.stringify(r)
    for (const x of ['documento_contratista', '890321989', 'GESTION-PRIVADA', 'Obligación 1', 'TEXTO-PRIVADO', 'DETALLE-INTERNO']) {
      expect(texto).not.toContain(x)
    }
    expect(await programa(DB, 'no_existe')).toBeNull()
  })

  it('subsidios frente a contratación: lo sintético sólo con demo y con 5 o más personas', async () => {
    const real = await subsidiosContratacion(DB, { ciudad: 'Cali' }, false)
    expect(real.origen_datos).toBe('reales')
    expect(real.programas[0]).not.toHaveProperty('a_usuarios_sintetico')
    expect(real.totales).toMatchObject({ a_usuarios_publicado: 900, contratado: 300, contratos: 2, programas_con_contratos: 1 })
    const demo = await subsidiosContratacion(DB, { ciudad: 'Cali' }, true)
    const hogar = demo.programas.find((p) => p.programa_id === 'p_hogar')!
    // 5 × 900 + 500.000 × 3 + 3 × 100 (11 personas)
    expect(hogar).toMatchObject({ a_usuarios_sintetico: 4500 + 1_500_000 + 300, coincide_con_simulacion: false })
    expect(demo.programas.find((p) => p.programa_id === 'p_cali')).toMatchObject({ a_usuarios_sintetico: 10_000_000 })
    // Cali tiene dato real: el total sigue siendo sólo el real, con o sin demo
    expect(real.totales).toMatchObject({ a_usuarios_publicado: 900, a_usuarios_origen: 'reales' })
    expect(demo.totales).toMatchObject({ a_usuarios_publicado: 900, a_usuarios_origen: 'reales' })
  })

  it('subsidios frente a contratación: un territorio sin dato publicado muestra el total sintético sólo con demo', async () => {
    for (let k = 1; k <= 5; k++) {
      await DB.prepare(`INSERT INTO beneficiarios (id_protegido, municipio, sintetico) VALUES (?, 'Pereira', 1)`).bind(`per${k}`).run()
      await DB.prepare(
        `INSERT INTO ayudas (id, id_protegido, entidad_id, programa_id, monto, fecha, fuente, estado, municipio, sintetico)
         VALUES (?, ?, 'ent', 'p_pereira', 1000, '2026-10-01', 'csv', 'reportada', 'Pereira', 1)`
      ).bind(`per_a${k}`, `per${k}`).run()
    }
    const real = await subsidiosContratacion(DB, { ciudad: 'Pereira' }, false)
    expect(real.totales).toMatchObject({ a_usuarios_publicado: null, a_usuarios_origen: null })
    const demo = await subsidiosContratacion(DB, { ciudad: 'Pereira' }, true)
    expect(demo.totales).toMatchObject({ a_usuarios_publicado: 5000, a_usuarios_origen: 'sinteticos' })
  })

  it('territorio: k ≥ 5 por comuna y por negocios; fuera de comunas; agregados reales sin personas', async () => {
    const demo = await territorioComunas(DB, 'Cali', true)
    expect(demo.origen_datos).toBe('sinteticos')
    expect(demo.agrupaciones).toBe(3)
    expect(demo.celdas_suprimidas).toBe(2)
    expect(demo.comunas[0]).toEqual({ municipio: 'Cali', divipola: null, comuna: null, fuera_de_comunas: true, suprimido: true })
    expect(demo.comunas[1]).toMatchObject({ comuna: '1', suprimido: false, personas: 6, negocios: 5, ayudas: 11 })
    expect(demo.comunas[2]).toEqual({ municipio: 'Cali', divipola: null, comuna: '2', fuera_de_comunas: false, suprimido: true })
    expect(demo.mayor_grupo).toMatchObject({ comuna: '1', personas: 6 })
    // corte propio, total del municipio (personas distintas, no suma de comunas) y el contrato de métricas del mapa
    expect(demo.fecha_corte).toBe('2026-10-01')
    expect(demo.municipios).toHaveLength(1)
    expect(demo.municipios[0]).toMatchObject({ municipio: 'Cali', fecha_corte: '2026-10-01', suprimido: false })
    expect(demo.metricas.map((m) => [m.id, m.agregacion])).toEqual([
      ['personas', 'distintas'], ['negocios', 'distintas'], ['ayudas', 'suma'], ['monto', 'suma'], ['promedio_por_persona', 'ninguna']
    ])
    const real = await territorioComunas(DB, 'Cali', false)
    expect(real.comunas).toEqual([])
    expect(real.municipios).toEqual([])
    expect(real.agregados_publicados).toEqual([
      { municipio: 'Cali', departamento: null, divipola: null, fecha_corte: null, registros_de_pago: 37, monto: 900 }
    ])
    expect(JSON.stringify(demo)).not.toMatch(/"a[1-5]"|b1|c1|id_protegido/)
  })

  it('beneficiarios: grupos por n.º de programas, combinaciones y rangos con k ≥ 5', async () => {
    const r = await beneficiarios(DB, 'Cali', true)
    expect(r.total_personas).toBe(11)
    expect(r.por_numero_de_programas).toEqual([
      { programas: '1', etiqueta: 'Un programa', suprimido: false, personas: 6, pct: 0.545 },
      { programas: '2', etiqueta: 'Dos programas', suprimido: false, personas: 5, pct: 0.455 },
      { programas: '3_o_mas', etiqueta: 'Tres o más', suprimido: true }
    ])
    expect(r.combinaciones).toEqual([
      { programa_a: 'p_cali', nombre_a: 'Capital semilla', programa_b: 'p_hogar', nombre_b: 'Arriendo', personas: 5 }
    ])
    expect(r.subsidios_por_persona).toEqual([
      { programas: '1', rango: 'menos_de_1m', etiqueta: 'Menos de $1 M', personas: 6, monto: 1_500_300, promedio: 250_050 },
      { programas: '2', rango: '1m_a_3m', etiqueta: '$1 M a $3 M', personas: 5, monto: 10_004_500, promedio: 2_000_900 }
    ])
    const real = await beneficiarios(DB, 'Cali', false)
    expect(real.total_personas).toEqual({ suprimido: true })
    expect(real.combinaciones).toEqual([])
  })

  it('contratos: inventario del territorio, alcance y programas con contratos', async () => {
    const r = await contratos(DB, { ciudad: 'Cali' })
    expect(r.inventario).toEqual({ contratos: 2, valor: 300, pagado: 0, con_alertas_abiertas: 1 })
    expect(r.por_alcance).toEqual([
      { alcance: 'apoyo_afectados_sismo', contratos: 1, valor: 200 },
      { alcance: 'no_entrega_apoyos', contratos: 1, valor: 100 }
    ])
    expect(r).toMatchObject({ relaciones_con_programas: 2, programas_con_contratos: 1 })
    expect(r.por_programa).toEqual([
      { programa_id: 'p_cali', nombre: 'Capital semilla', foco: 'reactivacion_negocios', contratos: 2, valor_contratado: 300, pagado_secop: 0 }
    ])
  })

  it('ruta del dinero: la asignación no se suma entre programas; por programa sí, con sus eslabones', async () => {
    const r = await rutaDelDinero(DB, { ciudad: 'Cali' })
    const etapa = (k: string) => r!.etapas.find((e) => e.etapa === k)!
    expect(etapa('planeado')).toMatchObject({ monto: 6000, programas_con_dato: 2 })
    expect(etapa('asignado')).toMatchObject({ monto: null, programas_con_dato: 2 })
    expect(etapa('girado')).toMatchObject({ monto: 800, programas_con_dato: 1 })
    expect(r!.indicadores).toEqual({ a_usuarios_publicado: 900, pagado_secop: 0, brecha_sin_soporte: null })
    const girado = r!.flujos.find((f) => f.etapa === 'girado')!
    expect(girado.tipos).toContainEqual({ tipo: 'brecha_sin_contrato', tramos: 1, monto: 100, sin_soporte: { tramos: 1, monto: 100 } })
    expect(JSON.stringify(r)).not.toContain('16789012')
    const p = await rutaDelDinero(DB, {}, 'p_cali')
    expect(p!.etapas.find((e) => e.etapa === 'asignado')).toMatchObject({ monto: 700 })
    expect(p!.etapas.find((e) => e.etapa === 'pagado')!.eslabones).toEqual([
      { eslabon: 'pagos', estado: 'no', falta: 'SECOP no registra facturas' }
    ])
    expect(await rutaDelDinero(DB, {}, 'no_existe')).toBeNull()
  })

  it('control: 18 medidas; M16–M18 sólo con demo; giros sólo sin filtro de territorio', async () => {
    const r = await control(DB, {}, false)
    expect(r.medidas).toHaveLength(18)
    expect(r.verificaciones).toEqual({ total: 5, contratos: 4, otros_objetos: 1 })
    expect(r.medidas.find((m) => m.regla === 'M1')!.resultados).toEqual({ cumple: 1, no_cumple: 1, sin_info: 0, no_aplica: 0 })
    expect(r.medidas.find((m) => m.regla === 'M16')).toMatchObject({ simulacion: true, resultados: null })
    const demo = await control(DB, { ciudad: 'Cali' }, true)
    expect(demo.medidas.find((m) => m.regla === 'M16')!.resultados).toMatchObject({ no_cumple: 1 })
    expect(demo.medidas.find((m) => m.regla === 'M15')!.evaluaciones).toBe(0)
    expect(demo.alertas_abiertas.total).toBe(1)
  })

  it('fuentes: registros por fuente, sintética marcada y sync sin su valor interno', async () => {
    const r = await fuentes(DB)
    expect(r.fuentes.find((f) => f.id === 'secop_contratos')).toMatchObject({
      sintetica: false,
      registros: { programas: 1, contratos: 3, ayudas: 0, presupuesto: 0 }
    })
    expect(r.fuentes.find((f) => f.id === 'sintetico_p12')!.sintetica).toBe(true)
    expect(r.actualizacion).toEqual([{ clave: 'historico_cargado_en', actualizado_en: '2026-12-13T00:31:42Z' }])
  })
})

describe('rutas /public/transparencia: validación antes de tocar D1 o la caché', () => {
  const app = new Hono<AppEnv>()
  app.onError(errorHandler)
  app.route('/public/transparencia', transparencia)
  // Sin DB ni CACHE: si una de estas peticiones llegara a consultar, fallaría con 500.
  const pedir = (path: string) => app.request(path, {}, {} as Env)

  it.each([
    ['/public/transparencia/resumen?municipio=Cali', 'parametro_invalido'],
    ['/public/transparencia/resumen?demo=2', 'solicitud_invalida'],
    ['/public/transparencia/territorios?x=1', 'parametro_invalido'],
    ['/public/transparencia/programas?foco=hogares', 'solicitud_invalida'],
    ['/public/transparencia/programas?demo=1', 'parametro_invalido'],
    ['/public/transparencia/programas/a%20b', 'solicitud_invalida'],
    ['/public/transparencia/subsidios-contratacion?ciudad=', 'solicitud_invalida'],
    ['/public/transparencia/territorio?departamento=Valle', 'parametro_invalido'],
    ['/public/transparencia/beneficiarios?ciudad=' + 'x'.repeat(81), 'solicitud_invalida'],
    ['/public/transparencia/contratos?demo=1', 'parametro_invalido'],
    ['/public/transparencia/ruta-del-dinero?programa=a;b', 'solicitud_invalida'],
    ['/public/transparencia/control?pagina=1', 'parametro_invalido'],
    ['/public/transparencia/fuentes?demo=1', 'parametro_invalido']
  ])('%s → 400 %s', async (path, codigo) => {
    const res = await pedir(path)
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: { codigo: string } }).error.codigo).toBe(codigo)
  })
})

describe('OpenAPI del observatorio', () => {
  it('documenta cada ruta con la etiqueta Transparencia y sus parámetros', async () => {
    const { docs } = await import('../../src/routes/docs.ts')
    const res = await docs.request('/v1/openapi.json', {}, { BASE_URL: 'https://veridia.example' } as Env)
    const doc = (await res.json()) as { paths: Record<string, { get?: { tags: string[]; parameters?: { name: string }[] } }> }
    const rutas = [
      'territorios', 'resumen', 'programas', 'programas/{id}', 'subsidios-contratacion', 'territorio', 'beneficiarios',
      'contratos', 'ruta-del-dinero', 'control', 'fuentes'
    ]
    for (const r of rutas) expect(doc.paths[`/public/transparencia/${r}`]?.get?.tags, r).toEqual(['Transparencia'])
    const nombres = (p: string) => doc.paths[p]!.get!.parameters!.map((x) => x.name)
    expect(nombres('/public/transparencia/ruta-del-dinero')).toEqual(expect.arrayContaining(['departamento', 'ciudad', 'programa']))
    expect(nombres('/public/transparencia/programas/{id}')).toContain('id')
  })
})

describe('DIVIPOLA del DANE y documentos que acreditan cada etapa', () => {
  let DB: D1Database

  beforeAll(() => {
    const db = nuevaBase()
    db.exec(`
      INSERT INTO entidades (id, nombre, tipo, municipio, departamento) VALUES ('ent', 'Alcaldía', 'alcaldia', 'Cali', 'Valle del Cauca');
      INSERT INTO programas (id, nombre, entidad_id, url_referencia) VALUES ('p', 'Arriendo', 'ent', 'https://www.cali.gov.co/arriendo');
      INSERT INTO contratos (id_contrato, entidad_id, contratista, documento_contratista, valor, url_proceso, fecha_firma, origen) VALUES
        ('E1', 'ent', 'Operador SAS', '900123456', 100, 'https://community.secop.gov.co/E1', '2026-09-01', 'secop'),
        ('N1', 'ent', 'Juana Pérez', '1234567', 50, 'https://community.secop.gov.co/N1', '2026-09-02', 'secop');
      INSERT INTO contrato_programa (contrato_id, programa_id, relacion) VALUES ('E1', 'p', 'ejecuta'), ('N1', 'p', 'ejecuta');
      INSERT INTO pagos (contrato_id, id_pago, fecha_factura, valor_total) VALUES ('E1', 'f1', '2026-10-20', 10), ('N1', 'f2', '2026-10-21', 5);
      INSERT INTO documentos (id_documento, contrato_id, categoria, url, fecha_carga) VALUES
        ('x1', 'E1', 'cuenta_cobro', 'https://community.secop.gov.co/x1', '2026-10-05'),
        ('x2', 'E1', 'idoneidad', 'https://community.secop.gov.co/x2', '2026-09-01'),
        ('x3', 'E1', 'informe_supervision', 'https://community.secop.gov.co/x3', '2026-11-01'),
        ('x4', 'N1', 'informe_supervision', 'https://community.secop.gov.co/x4', '2026-11-02');
    `)
    DB = d1Drizzle(db).DB
  })

  it('da el código por nombre, con los alias verificados, y null si no coincide', async () => {
    const b = await buscadorDivipola(DB)
    expect(b.municipio('Valle del Cauca', 'Cali')).toBe('76001')
    expect(b.municipio('Norte de Santander', 'Cúcuta')).toBe('54001')
    expect(b.municipio('Distrito Capital de Bogotá', 'Bogotá')).toBe('11001')
    expect(b.municipio('Bogotá D.C.', 'Bogotá D.C.')).toBe('11001')
    expect(b.municipio('Antioquia', 'Santafé De Antioquia')).toBe('05042')
    expect(b.municipio('Quindío', 'Armenia')).toBe('63001')
    expect(b.municipio('Antioquia', 'Armenia')).toBe('05059')
    expect(b.municipio('Valle del Cauca', 'No existe')).toBeNull()
    expect(b.departamento('Quindío')).toBe('63')
  })

  it('enlaza sólo lo publicado, con fecha; nunca contratos de personas naturales ni documentos personales', async () => {
    const ev = await evidenciasPrograma(DB, 'p')
    expect(ev.planeado).toMatchObject({ evidencia_publicada: true, evidencias_total: 1 })
    expect(ev.contratado!.evidencias).toEqual([
      { tipo: 'proceso_secop', titulo: 'Proceso E1 en SECOP', url: 'https://community.secop.gov.co/E1', fecha: '2026-09-01', fecha_tipo: 'firma', contrato_id: 'E1' }
    ])
    expect(ev.pagado!.evidencias.map((e) => [e.titulo, e.fecha, e.fecha_tipo])).toEqual([
      ['1 factura(s) del contrato E1 en SECOP', '2026-10-20', 'factura'],
      ['Cuenta de cobro', '2026-10-05', 'carga']
    ])
    expect(ev.recibido!.evidencias.map((e) => e.url)).toEqual(['https://community.secop.gov.co/x3'])
    expect(ev.girado).toEqual({ evidencia_publicada: false, evidencias_total: 0, evidencias: [] })
    const texto = JSON.stringify(ev)
    for (const x of ['N1', 'x2', 'x4', 'Juana', '1234567', '900123456']) expect(texto).not.toContain(x)
  })
})
