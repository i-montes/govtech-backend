import { describe, expect, it } from 'vitest'
import {
  buscarMismoPrograma,
  esPersonaNatural,
  interpretarJev,
  interpretarMismoPrograma,
  nombrePorObjeto,
  preguntaMismoPrograma,
  preguntasJev,
  reglaAlcance,
  type ContratoParaClasificar,
  type Vinculo
} from '../../src/services/seguimiento/contratos.ts'
import { clasificarNombre, normalizarNombre } from '../../src/services/seguimiento/documentos.ts'
import {
  enLista,
  filtrosContratos,
  mapearArchivo,
  mapearContratoSecop,
  mapearFactura,
  tipoEntidad
} from '../../src/services/seguimiento/secop.ts'

const base: ContratoParaClasificar = {
  idContrato: 'CO1.PCCNTR.1',
  objeto: 'Aunar esfuerzos para entregar capital semilla a unidades productivas afectadas por el sismo',
  tipoContrato: 'Otro',
  contratista: 'FUNDACION X',
  documentoContratista: '900123456',
  entidadId: 'secop_701',
  entidad: 'ALCALDIA DE SANTIAGO DE CALI',
  proceso: 'CO1.REQ.1'
}

describe('clasificación de documentos por nombre (reglas de p03)', () => {
  it('normaliza tildes, guiones y guiones bajos', () => {
    expect(normalizarNombre('Informe_de-supervisión.pdf')).toBe('INFORME DE SUPERVISION PDF')
  })
  it.each([
    ['INFORME DE SUPERVISIÓN Y ANEXOS CUOTA 1.pdf', 'ejecucion', 'informe_supervision'],
    ['Cuenta de cobro septiembre.pdf', 'ejecucion', 'cuenta_cobro'],
    ['Planilla PILA.pdf', 'ejecucion', 'seguridad_social'],
    ['ACTA DE LIQUIDACION.pdf', 'cierre', 'acta_cierre'],
    ['CO1_PCCNTR_10037221_Firmado.pdf', 'contractual', 'contrato'],
    ['03_ESTUDIOS_PREVIOS.pdf', 'precontractual', 'estudios_previos'],
    ['foto.jpg', 'otro', 'otro']
  ])('%s → %s / %s', (nombre, etapa, categoria) => {
    const k = clasificarNombre(nombre)
    expect([k.etapa, k.categoria]).toEqual([etapa, categoria])
  })
  it('el orden importa: «informe de supervisión» gana a «informe» genérico', () => {
    expect(clasificarNombre('informe supervision').confianza).toBe(0.95)
    expect(clasificarNombre('informe 3').confianza).toBe(0.6)
  })
})

describe('alcance de un contrato nuevo', () => {
  it('cédula: hasta 8 dígitos o 10 que empiezan por 1; NIT de 9 no', () => {
    expect(esPersonaNatural('12345678')).toBe(true)
    expect(esPersonaNatural('1144123456')).toBe(true)
    expect(esPersonaNatural('900123456')).toBe(false)
    expect(esPersonaNatural(null)).toBe(false)
  })
  it('prestación de servicios con persona natural → no entrega apoyos (regla)', () => {
    const d = reglaAlcance({ ...base, tipoContrato: 'Prestación de servicios', documentoContratista: '31999888' })
    expect(d?.alcance).toBe('no_entrega_apoyos')
    expect(d?.metodo).toBe('regla_ps_persona_natural')
  })
  it('beneficios para funcionarios → no entrega apoyos (regla)', () => {
    const d = reglaAlcance({ ...base, objeto: 'Suministro de bonos para la dotación de calzado a trabajadores oficiales del distrito' })
    expect(d?.metodo).toBe('regla_funcionarios')
  })
  it('un contrato de apoyos no cae en ninguna regla', () => {
    expect(reglaAlcance(base)).toBeNull()
  })
})

describe('¿va con un programa que ya seguimos?', () => {
  const vinculos: Vinculo[] = [
    { contratoId: 'CO1.PCCNTR.9', programaId: 'cali_capital_semilla', relacion: 'ejecuta', proceso: 'CO1.REQ.1', documentoContratista: '900123456', entidadId: 'secop_701' },
    { contratoId: 'CO1.PCCNTR.8', programaId: 'ps_ungrd_arriendo', relacion: 'otro_territorio', proceso: 'CO1.REQ.8', documentoContratista: '800111222', entidadId: 'secop_9' }
  ]
  it('mismo proceso de compra → mismo programa (ejecuta)', () => {
    expect(buscarMismoPrograma(base, vinculos)).toMatchObject({ programaId: 'cali_capital_semilla', relacion: 'ejecuta' })
  })
  it('mismo contratista y entidad sin mismo proceso → por revisar', () => {
    expect(buscarMismoPrograma({ ...base, proceso: 'OTRO' }, vinculos)).toMatchObject({ relacion: 'por_revisar' })
  })
  it('una persona natural no amarra programas por su documento', () => {
    expect(buscarMismoPrograma({ ...base, proceso: null, documentoContratista: '31999888' }, [
      { ...vinculos[0]!, documentoContratista: '31999888' }
    ])).toBeNull()
  })
  it('los vínculos de otro territorio no cuentan', () => {
    expect(buscarMismoPrograma({ ...base, proceso: 'CO1.REQ.8' }, vinculos.slice(1))).toBeNull()
  })
})

describe('Jev: preguntas y lectura de la respuesta', () => {
  const programas = [{ id: 'cali_capital_semilla', nombre: 'Capital semilla', descripcion: 'Capital semilla — negocio' }]
  it('arma un Choice de alcance y uno de programa con la opción «ninguno»', () => {
    const { preguntas, estado } = preguntasJev(base, programas)
    expect(Object.keys(preguntas.programa.criteria)).toEqual(['cali_capital_semilla', 'ninguno'])
    expect(estado.programas).toHaveLength(1)
  })
  it('alcance con probabilidad ≥ 0,7 y programa elegido', () => {
    const d = interpretarJev({
      answers: {
        alcance: { choice: 'apoyo_afectados_sismo', probabilities: { apoyo_afectados_sismo: 0.93 } },
        programa: { choice: 'cali_capital_semilla', probabilities: { cali_capital_semilla: 0.81 } }
      }
    })
    expect(d).toMatchObject({ alcance: 'apoyo_afectados_sismo', programaId: 'cali_capital_semilla' })
  })
  it('por debajo del umbral queda dudoso y sin programa', () => {
    const d = interpretarJev({
      answers: {
        alcance: { choice: 'apoyo_afectados_sismo', probabilities: { apoyo_afectados_sismo: 0.55 } },
        programa: { choice: 'cali_capital_semilla', probabilities: { cali_capital_semilla: 0.9 } }
      }
    })
    expect(d.alcance).toBe('dudoso')
    expect(d.programaId).toBeNull()
  })
  it('«ninguno» deja el programa vacío (se abre una línea nueva)', () => {
    const d = interpretarJev({
      answers: {
        alcance: { choice: 'apoyo_afectados_sismo', probabilities: { apoyo_afectados_sismo: 0.9 } },
        programa: { choice: 'ninguno', probabilities: { ninguno: 0.9 } }
      }
    })
    expect(d.programaId).toBeNull()
  })
  it('nombre de una línea nueva a partir del objeto', () => {
    expect(nombrePorObjeto('Aunar esfuerzos técnicos, administrativos y financieros para entregar kits alimentarios, en el marco del Decreto 1'))
      .toBe('Entregar kits alimentarios')
  })
})

describe('consultas y mapeos de SECOP', () => {
  it('filtros de p02 con la fecha como literal', () => {
    const f = filtrosContratos('2026-12-01')
    expect(Object.keys(f)).toContain('nacional_apoyos')
    expect(f.entidad_cali).toContain("fecha_de_firma >= '2026-12-01'")
    expect(() => filtrosContratos("2026-12-01' OR 1=1")).toThrow(RangeError)
  })
  it('IN con comillas escapadas', () => {
    expect(enLista('proceso', ["a'b", 'c'])).toBe("proceso in ('a''b', 'c')")
  })
  it('tipo de entidad como en el pipeline', () => {
    expect(tipoEntidad('CÁMARA DE COMERCIO DE CALI', null)).toBe('camara_comercio')
    expect(tipoEntidad('UNGRD', 'Nacional')).toBe('nacion')
    expect(tipoEntidad('ALCALDIA DE SANTIAGO DE CALI', 'Territorial')).toBe('alcaldia')
  })
  it('contrato de SECOP → contrato y entidad `secop_<codigo>`', () => {
    const m = mapearContratoSecop(
      { id_contrato: 'CO1.PCCNTR.5', codigo_entidad: '701', nombre_entidad: 'ALCALDIA DE SANTIAGO DE CALI', valor_del_contrato: '1000',
        fecha_de_firma: '2026-11-03T00:00:00.000', urlproceso: { url: 'https://x' } },
      'worker_entidad_cali'
    )
    expect(m.entidad.id).toBe('secop_701')
    expect(m.contrato).toMatchObject({ valor: 1000, fecha_firma: '2026-11-03', url_proceso: 'https://x', origen: 'worker_entidad_cali' })
  })
  it('archivo y factura', () => {
    expect(mapearArchivo({ id_documento: '9', extensi_n: 'PDF', url_descarga_documento: { url: 'u' } })).toMatchObject({ extension: 'pdf', url: 'u' })
    expect(mapearArchivo({})).toBeNull()
    expect(mapearFactura({ id_contrato: 'C', id_pago: 'P', pago_confirmado: true })).toMatchObject({ pago_confirmado: 1 })
  })
})

describe('segunda pregunta a Jev para un vínculo por revisar', () => {
  const programa = { id: 'cali_capital_semilla', nombre: 'Capital semilla', descripcion: 'Capital semilla — negocio' }
  it('arma una pregunta sí/no con el contrato ya vinculado como contexto', () => {
    const { estado, preguntas } = preguntaMismoPrograma(base, programa, 'Entregar capital semilla')
    expect(preguntas.mismo.type).toBe('noul')
    expect(estado.contrato_que_ya_lo_ejecuta).toBe('Entregar capital semilla')
  })
  it('≥ 0,7 → ejecuta; por debajo, el vínculo se descarta', () => {
    expect(interpretarMismoPrograma({ answers: { mismo: { noul: 0.82 } } })).toEqual({ relacion: 'ejecuta', probabilidad: 0.82 })
    expect(interpretarMismoPrograma({ answers: { mismo: { noul: 0.4 } } }).relacion).toBeNull()
    expect(interpretarMismoPrograma({}).relacion).toBeNull()
  })
})
