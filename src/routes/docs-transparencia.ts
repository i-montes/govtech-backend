import { z } from '@hono/zod-openapi'
import type { Registro } from './docs-operador.ts'
import { ErrorSchema } from './v1/comun.ts'

/**
 * Documenta en /docs el observatorio `/public/transparencia/*` (Diseño parte 2). Son rutas Hono normales, no
 * OpenAPIHono: estos esquemas describen el contrato de `src/services/transparencia.ts` y de docs/api.md.
 */
export function registrarDocsTransparencia(registro: Registro) {
  const tags = ['Transparencia']
  const error = (description: string) => ({ description, content: { 'application/json': { schema: ErrorSchema } } })
  const ok = (schema: z.ZodType) => ({ 200: { description: 'OK', content: { 'application/json': { schema } } } })
  const errores = {
    400: error('`solicitud_invalida` (valor fuera de formato) o `parametro_invalido` (parámetro no admitido).'),
    429: error('`limite_ip`: más de 100 solicitudes por minuto desde la IP.')
  }

  const lugar = (description: string, example: string) =>
    z.string().min(1).max(80).optional().openapi({ param: { description }, example })
  const q = {
    departamento: lugar('Departamento, sin distinguir mayúsculas. En programas incluye los nacionales.', 'Valle del Cauca'),
    ciudad: lugar('Municipio, sin distinguir mayúsculas. `Cali` también toma las líneas marcadas `en_cali`.', 'Cali'),
    demo: z.enum(['0', '1']).optional().openapi({
      param: { description: '`1` = datos sintéticos de la demo. En las rutas de personas reemplaza lo real; en las demás agrega columnas `*_sintetico` o las medidas de simulación.' }
    }),
    programa: z.string().regex(/^[A-Za-z0-9._-]{1,120}$/).optional()
      .openapi({ param: { description: 'Id del programa (`/public/transparencia/programas`).' }, example: 'ps_ungrd_arriendo' })
  }
  const territorio = { departamento: q.departamento, ciudad: q.ciudad }

  const ruta = (
    path: string,
    summary: string,
    description: string,
    query: Record<string, z.ZodType>,
    respuesta: z.ZodType,
    extra: { params?: z.ZodObject; noEncontrado?: string } = {}
  ) =>
    registro.registerPath({
      method: 'get',
      path,
      summary,
      description: `${description} Sin token; límite por IP; caché de 5 minutos. Cualquier otro parámetro: \`400 parametro_invalido\`.`,
      tags,
      request: { query: z.object(query), ...(extra.params ? { params: extra.params } : {}) },
      responses: { ...ok(respuesta), ...errores, ...(extra.noEncontrado ? { 404: error(extra.noEncontrado) } : {}) }
    })

  const Suprimido = z.object({ suprimido: z.literal(true) }).openapi('CeldaSuprimida', {
    description: 'Conteo de personas menor que 5 (también 0): no se publica.'
  })
  const Territorio = z.object({ departamento: z.string().nullable(), ciudad: z.string().nullable() })
  const OrigenMixto = z.enum(['reales', 'reales_y_sinteticos']).openapi({
    description: '`reales_y_sinteticos` sólo con `demo=1`; lo sintético va en campos propios y nunca se suma a lo real.'
  })
  const OrigenPersonas = z.enum(['reales', 'sinteticos'])
  const Alertas = z.object({
    total: z.number(),
    por_severidad: z.object({ alta: z.number(), media: z.number(), baja: z.number() })
  })
  const EstadoEslabon = z.enum(['si', 'parcial', 'no', 'pendiente', 'no_aplica', 'sin_dato'])
  const ProgramaFila = z.object({
    programa_id: z.string(),
    nombre: z.string().nullable(),
    entidad: z.string().nullable(),
    foco: z.string().nullable(),
    a_usuarios_publicado: z.number().nullable().openapi({ description: 'Dispersado según la entidad (tablero). `null` = sin dato.' }),
    contratado: z.number().nullable().openapi({ description: 'Valor de los contratos que lo ejecutan; no es lo pagado.' }),
    contratos: z.number(),
    pagado_secop: z.number().nullable()
  })

  ruta(
    '/public/transparencia/territorios',
    'Territorios para el selector',
    'Departamentos y municipios con contratos (sin «No Definido»), con su número de contratos y su código DIVIPOLA del DANE (`divipola`, 5 dígitos; `cod_departamento`, 2). El código se busca por nombre en la lista oficial; si un nombre de SECOP no coincide con un solo municipio, sale `null` (nunca se adivina).',
    {},
    z.object({
      fuente_divipola: z.string().openapi({ example: 'DANE, DIVIPOLA (datos.gov.co gdxc-w37w)' }),
      departamentos: z.array(z.object({
        departamento: z.string(),
        cod_departamento: z.string().nullable().openapi({ example: '76' }),
        contratos: z.number(),
        municipios: z.array(z.object({ municipio: z.string(), divipola: z.string().nullable().openapi({ example: '76001' }), contratos: z.number() }))
      }))
    })
  )
  ruta(
    '/public/transparencia/resumen',
    'Panorama del observatorio',
    'Documentos (total, por etapa y agrupados en precontractual / contractual / otras), programas (inventario y del territorio), contratos, verificaciones, alertas abiertas y fecha de corte (hora de Colombia).',
    { ...territorio, demo: q.demo },
    z.object({
      origen_datos: OrigenMixto,
      territorio: Territorio,
      fecha_corte: z.string().nullable().openapi({ example: '2026-12-12' }),
      documentos: z.object({
        total: z.number(),
        agrupado: z.object({ precontractual: z.number(), contractual: z.number(), otras: z.number() }),
        por_etapa: z.record(z.string(), z.number())
      }),
      programas: z.object({ inventario: z.number(), en_territorio: z.number() }),
      contratos: z.object({ total: z.number() }),
      verificaciones: z.object({ total: z.number(), contratos: z.number(), otros_objetos: z.number() }),
      alertas_abiertas: Alertas
    }).openapi('TransparenciaResumen')
  )
  ruta(
    '/public/transparencia/programas',
    'Seguimiento de programas',
    'Inventario y programas del territorio: conteo por foco, la cadena de 11 eslabones (cuántos programas en cada estado) y una fila por programa.',
    { ...territorio, foco: z.enum(['reactivacion_negocios', 'apoyo_hogares', 'otro']).optional().openapi({ param: { description: 'Foco.' } }) },
    z.object({
      territorio: Territorio,
      foco: z.string().nullable(),
      inventario: z.number(),
      total: z.number(),
      por_foco: z.array(z.object({ foco: z.string().nullable(), programas: z.number(), pct: z.number().nullable() })),
      cadena: z.array(z.object({
        orden: z.number(), eslabon: z.string(), titulo: z.string(), descripcion: z.string(),
        si: z.number(), parcial: z.number(), no: z.number(), pendiente: z.number(), no_aplica: z.number(), sin_dato: z.number()
      })),
      programas: z.array(ProgramaFila.extend({
        monto_anunciado: z.number().nullable(),
        eslabones_con_evidencia: z.number(),
        eslabones_aplican: z.number()
      }))
    }).openapi('TransparenciaProgramas')
  )
  ruta(
    '/public/transparencia/programas/{id}',
    'Ficha pública de un programa',
    'La cadena del programa (estado y por qué falta cada eslabón), la plata por etapa, sus contratos (sin documento del contratista; el nombre sólo si es una empresa), el cumplimiento por obligación como conteo, las medidas de cada contrato, proyectos BPIN y actos de asignación. Nunca el texto de los informes.',
    {},
    z.object({
      programa_id: z.string(),
      nombre: z.string().nullable(),
      foco: z.string().nullable(),
      eslabones_con_evidencia: z.number(),
      eslabones_aplican: z.number(),
      cadena: z.array(z.object({ orden: z.number(), eslabon: z.string(), titulo: z.string(), estado: EstadoEslabon, falta: z.string().nullable() })),
      dinero: z.record(z.string(), z.number().nullable()),
      contratos: z.array(z.object({
        id_contrato: z.string(),
        relacion: z.string().nullable(),
        entidad: z.string().nullable(),
        contratista: z.string().nullable().openapi({ description: '`null` si es persona natural.' }),
        objeto: z.string().nullable(),
        valor: z.number().nullable(),
        valor_pagado: z.number().nullable(),
        url_proceso: z.string().nullable(),
        alcance: z.string().nullable(),
        documentos: z.number(),
        alertas_abiertas: z.number(),
        medidas: z.array(z.object({ regla: z.string(), resultado: z.string() })),
        cumplimiento: z.object({ informes: z.number(), por_resultado: z.record(z.string(), z.number()), pct: z.number().nullable() }).nullable()
      })),
      proyectos: z.array(z.record(z.string(), z.union([z.string(), z.number(), z.null()]))),
      actos_asignacion: z.array(z.record(z.string(), z.union([z.string(), z.number(), z.null()])))
    }).openapi('TransparenciaPrograma'),
    {
      params: z.object({ id: z.string().regex(/^[A-Za-z0-9._-]{1,120}$/).openapi({ param: { description: 'Id del programa.' }, example: 'cali_capital_semilla' }) }),
      noEncontrado: '`no_encontrado`: el programa no existe.'
    }
  )
  ruta(
    '/public/transparencia/subsidios-contratacion',
    'Subsidios frente a contratación',
    'Por programa: lo publicado a usuarios frente a lo contratado, n.º de contratos y lo pagado en SECOP. Con `demo=1` agrega `a_usuarios_sintetico` (si 5 o más personas) y `coincide_con_simulacion`; si el territorio no tiene ningún dato publicado, `totales.a_usuarios_publicado` es la suma sintética (`a_usuarios_origen = sinteticos`). Real y sintético no se suman.',
    { ...territorio, demo: q.demo },
    z.object({
      origen_datos: OrigenMixto,
      territorio: Territorio,
      totales: z.object({
        programas: z.number(),
        a_usuarios_publicado: z.number().nullable(),
        a_usuarios_origen: z.enum(['reales', 'sinteticos']).nullable(),
        contratado: z.number().nullable(),
        contratos: z.number(),
        programas_con_contratos: z.number(),
        pagado_secop: z.number().nullable()
      }),
      programas: z.array(ProgramaFila.extend({
        a_usuarios_sintetico: z.number().nullable().optional(),
        coincide_con_simulacion: z.boolean().optional()
      }))
    }).openapi('TransparenciaSubsidios')
  )
  ruta(
    '/public/transparencia/territorio',
    'Distribución territorial (personas)',
    'Por municipio y por comuna (o fuera de comunas): personas, negocios, ayudas, monto y promedio por persona, k ≥ 5 en cada conteo de personas. Sólo ayudas individuales; los totales agregados del tablero y de los informes van en `agregados_publicados`, sin personas. `fecha_corte` es la fecha más reciente de los datos de esta respuesta (no la del observatorio). `metricas` dice qué mide cada cifra y cómo se agrega: personas y negocios no se suman entre comunas (el total es la fila de `municipios`). Para el mapa: el municipio se une por `divipola` y la comuna por `divipola` + `comuna` (código sin ceros a la izquierda).',
    { ciudad: q.ciudad, demo: q.demo },
    (() => {
      const celdas = {
        suprimida: z.object({ suprimido: z.literal(true) }),
        publicada: z.object({
          suprimido: z.literal(false), personas: z.number(), negocios: z.union([z.number(), Suprimido]), ayudas: z.number(),
          monto: z.number(), promedio_por_persona: z.number()
        })
      }
      const conMetricas = <T extends z.ZodRawShape>(base: T) => z.union([celdas.suprimida.extend(base), celdas.publicada.extend(base)])
      return z.object({
        origen_datos: OrigenPersonas,
        ciudad: z.string().nullable(),
        fecha_corte: z.string().nullable().openapi({ example: '2026-12-11' }),
        agrupaciones: z.number(),
        celdas_suprimidas: z.number(),
        mayor_grupo: z.object({ municipio: z.string(), comuna: z.string().nullable(), personas: z.number(), monto: z.number() }).nullable(),
        metricas: z.array(z.object({
          id: z.enum(['personas', 'negocios', 'ayudas', 'monto', 'promedio_por_persona']), etiqueta: z.string(),
          tipo: z.enum(['conteo', 'dinero']), unidad: z.string(), agregacion: z.enum(['distintas', 'suma', 'ninguna']), nota: z.string()
        })),
        municipios: z.array(conMetricas({
          municipio: z.string(), departamento: z.string().nullable(), divipola: z.string().nullable(), fecha_corte: z.string().nullable()
        })),
        comunas: z.array(conMetricas({
          municipio: z.string(), divipola: z.string().nullable(), comuna: z.string().nullable(), fuera_de_comunas: z.boolean()
        })),
        agregados_publicados: z.array(z.object({
          municipio: z.string(), departamento: z.string().nullable(), divipola: z.string().nullable(), fecha_corte: z.string().nullable(),
          registros_de_pago: z.number(), monto: z.number()
        }))
      })
    })().openapi('TransparenciaTerritorio')
  )
  ruta(
    '/public/transparencia/beneficiarios',
    'Beneficiarios y combinaciones',
    'Personas según cuántos programas reciben, combinaciones de dos programas (20 mayores) y subsidios por persona (programas × rango de dinero). Toda celda con 5 o más personas.',
    { ciudad: q.ciudad, demo: q.demo },
    z.object({
      origen_datos: OrigenPersonas,
      ciudad: z.string().nullable(),
      total_personas: z.union([z.number(), Suprimido]),
      por_numero_de_programas: z.array(z.union([
        z.object({ programas: z.string(), etiqueta: z.string(), suprimido: z.literal(true) }),
        z.object({ programas: z.string(), etiqueta: z.string(), suprimido: z.literal(false), personas: z.number(), pct: z.number().nullable() })
      ])),
      combinaciones: z.array(z.object({
        programa_a: z.string(), nombre_a: z.string().nullable(), programa_b: z.string(), nombre_b: z.string().nullable(), personas: z.number()
      })),
      subsidios_por_persona: z.array(z.object({
        programas: z.string(), rango: z.string(), etiqueta: z.string(), personas: z.number(), monto: z.number(), promedio: z.number()
      }))
    }).openapi('TransparenciaBeneficiarios')
  )
  ruta(
    '/public/transparencia/contratos',
    'Contratos',
    'Inventario del territorio (contratos, valor, pagado y con alertas abiertas), por alcance, relaciones con programas y una fila por programa con contratos. El detalle de cada contrato está en `/public/transparencia/programas/{id}` y, con token, en `/v1/contratos/{id}`.',
    territorio,
    z.object({
      territorio: Territorio,
      inventario: z.object({ contratos: z.number(), valor: z.number().nullable(), pagado: z.number().nullable(), con_alertas_abiertas: z.number() }),
      por_alcance: z.array(z.object({ alcance: z.string(), contratos: z.number(), valor: z.number().nullable() })),
      relaciones_con_programas: z.number(),
      programas_con_contratos: z.number(),
      por_programa: z.array(z.object({
        programa_id: z.string(), nombre: z.string().nullable(), foco: z.string().nullable(), contratos: z.number(),
        valor_contratado: z.number().nullable(), pagado_secop: z.number().nullable()
      }))
    }).openapi('TransparenciaContratos')
  )
  const Contrato = z.object({
    id_contrato: z.string(), entidad: z.string().nullable(),
    contratista: z.string().nullable().openapi({ description: 'Nombre si es una empresa; «Persona natural» si no. El documento nunca sale.' }),
    objeto: z.string().nullable(), tipo_contrato: z.string().nullable(), modalidad: z.string().nullable(),
    valor: z.number().nullable(), valor_pagado: z.number().nullable(), fecha_firma: z.string().nullable(),
    fecha_inicio: z.string().nullable(), fecha_fin: z.string().nullable(), estado: z.string().nullable(),
    municipio: z.string().nullable(), departamento: z.string().nullable(), alcance: z.string(),
    programas: z.array(z.string()), alertas_abiertas: z.number(), url_secop: z.string().nullable()
  }).openapi('ContratoPublico')
  ruta(
    '/public/transparencia/contratos/lista',
    'Contratos uno por uno',
    'Contratos del territorio, paginados: primero los que no son `no_entrega_apoyos` y, dentro, los de mayor valor. Filtros: `alcance`, `programa` y `con_alertas=1`.',
    {
      ...territorio,
      alcance: z.string().regex(/^[a-z_]{1,40}$/).optional().openapi({ param: { description: 'apoyo_afectados_sismo, subsidio_otro, dudoso, no_entrega_apoyos o sin_clasificar.' } }),
      programa: q.programa,
      con_alertas: z.enum(['0', '1']).optional().openapi({ param: { description: '`1` = sólo los que tienen alertas abiertas.' } }),
      pagina: z.number().int().min(1).optional(),
      por_pagina: z.number().int().min(1).max(50).optional().openapi({ param: { description: 'De 1 a 50; por defecto 20.' } })
    },
    z.object({ territorio: Territorio, pagina: z.number(), por_pagina: z.number(), total: z.number(), datos: z.array(Contrato) })
  )
  ruta(
    '/public/transparencia/contratos/{id}',
    'Un contrato',
    'El contrato y sus alertas: las de sus reglas y las del agente Verídia (`alertado_por: "veridia"`, con la fuente oficial).',
    {},
    z.intersection(Contrato, z.object({
      alertas: z.array(z.object({
        tipo: z.string(), severidad: z.string(), estado: z.string(), fecha: z.string().nullable(),
        referencia: z.string().nullable(), titulo: z.string().nullable(), descripcion_publica: z.string().nullable(), alertado_por: z.string().nullable(), fuente_nombre: z.string().nullable(),
        fuente_url: z.string().nullable(), fuente_fecha: z.string().nullable()
      }))
    })),
    { params: z.object({ id: z.string().openapi({ example: 'CO1.PCCNTR.9809806' }) }), noEncontrado: '`no_encontrado`: el contrato no existe.' }
  )
  ruta(
    '/public/transparencia/cifras-oficiales',
    'Cifras oficiales de Verídia',
    'Lo que el agente Verídia encontró en sitios oficiales (cifra, fecha de corte, fuente, URL y cita textual) junto a nuestra cifra de la misma ciudad. Regla fija para la nuestra: el agregado que reportó la entidad u operador (`origen: agregado`) y, si un programa no tiene, la suma de los registros individuales (`origen: registros_individuales`, personas distintas, k ≥ 5). Sin `demo` sólo lo real; con `demo=1` sólo los registros sintéticos.',
    { ciudad: q.ciudad, demo: q.demo },
    z.object({
      origen_datos: z.enum(['reales', 'sinteticos']),
      ciudad: z.string().nullable(),
      oficiales: z.array(z.object({
        municipio: z.string(), divipola: z.string().nullable(), programa_id: z.string().nullable(), programa: z.string(),
        indicador: z.enum(['beneficiarios', 'monto']), valor: z.number(), fecha_dato: z.string().nullable(),
        fuente_nombre: z.string(), fuente_url: z.string(), cita: z.string(), revisada_en: z.string()
      })),
      reportadas: z.array(z.object({
        municipio: z.string().nullable(), divipola: z.string().nullable(), programa_id: z.string().nullable(),
        descripcion: z.string().nullable(), origen: z.enum(['agregado', 'registros_individuales']),
        unidad: z.enum(['beneficiarios', 'registros_de_pago', 'personas']), beneficiarios: z.number().nullable(), monto: z.number().nullable(),
        fecha: z.string().nullable(), fuente: z.string().nullable(), fuente_url: z.string().nullable()
      }))
    })
  )
  ruta(
    '/public/transparencia/ruta-del-dinero',
    'Ruta del dinero',
    'Las seis etapas (planeado → asignado → contratado → girado → pagado → recibido) con la evidencia esperada. Con `programa`, el monto de cada etapa, el estado de sus eslabones y los documentos publicados que la acreditan (`evidencias`: enlace, fecha y qué es esa fecha; las 10 más recientes, `evidencias_total` cuenta todas; `evidencia_publicada = false` si no hay ninguno). Nunca se enlazan contratos de personas naturales ni documentos personales del contratista; sin él, la suma de los programas del territorio y cuántos tienen dato (la asignación de Hacienda no se suma: se comparte entre líneas). `flujos` agrega el modelo completo por etapa y tipo, con lo que no tiene soporte.',
    { ...territorio, programa: q.programa },
    z.object({
      territorio: Territorio,
      programa: z.object({ programa_id: z.string(), nombre: z.string().nullable() }).nullable(),
      etapas: z.array(z.object({
        orden: z.number(), etapa: z.string(), titulo: z.string(), descripcion: z.string(), evidencia_esperada: z.string(),
        monto: z.number().nullable(), programas_con_dato: z.number().optional(), nota: z.string().optional(),
        evidencia_publicada: z.boolean().optional(), evidencias_total: z.number().optional(),
        evidencias: z.array(z.object({
          tipo: z.enum(['documento_secop', 'proceso_secop', 'acto', 'proyecto', 'fuente']), titulo: z.string(), url: z.string(),
          fecha: z.string().nullable(), fecha_tipo: z.enum(['carga', 'firma', 'acto', 'factura', 'corte', 'dato']).nullable(),
          contrato_id: z.string().nullable(), nota: z.string().optional()
        })).optional(),
        eslabones: z.array(z.object({ eslabon: z.string(), estado: EstadoEslabon, falta: z.string().nullable() })).optional()
      })),
      indicadores: z.object({
        a_usuarios_publicado: z.number().nullable(), pagado_secop: z.number().nullable(), brecha_sin_soporte: z.number().nullable()
      }),
      flujos: z.array(z.object({
        etapa: z.string(),
        tipos: z.array(z.object({
          tipo: z.string().nullable(), tramos: z.number(), monto: z.number(),
          sin_soporte: z.object({ tramos: z.number(), monto: z.number() })
        }))
      }))
    }).openapi('TransparenciaRutaDinero'),
    { noEncontrado: '`no_encontrado`: el programa no existe.' }
  )
  ruta(
    '/public/transparencia/control',
    'Control y verificación',
    'Verificaciones registradas, las 18 medidas (M1–M18) con sus resultados (cumple, no cumple, sin información, no aplica) y las alertas abiertas por severidad. M16–M18 se calculan sobre la simulación: sus resultados sólo con `demo=1`. Las alertas públicas una a una están en `/public/alertas/buscar`.',
    { ...territorio, demo: q.demo },
    z.object({
      origen_datos: OrigenMixto,
      territorio: Territorio,
      verificaciones: z.object({ total: z.number(), contratos: z.number(), otros_objetos: z.number() }),
      medidas_total: z.number(),
      medidas_con_resultados: z.number(),
      alertas_abiertas: Alertas,
      medidas: z.array(z.object({
        regla: z.string(), grupo: z.string(), objeto: z.string(), nombre: z.string(), simulacion: z.boolean(),
        resultados: z.object({ cumple: z.number(), no_cumple: z.number(), sin_info: z.number(), no_aplica: z.number() }).nullable(),
        evaluaciones: z.number().nullable()
      }))
    }).openapi('TransparenciaControl')
  )
  ruta(
    '/public/transparencia/fuentes',
    'Datos y método: fuentes',
    'Cada fuente con su tipo, URL, fecha de corte, fecha de descarga, si es sintética y cuántos registros aporta; y la última carga del histórico y de los workers (`sync_estado`).',
    {},
    z.object({
      k_anonimato: z.number(),
      fuentes: z.array(z.object({
        id: z.string(), nombre: z.string(), tipo: z.string(), url: z.string().nullable(), fecha_corte: z.string().nullable(),
        descargada_en: z.string().nullable(), sintetica: z.boolean(),
        registros: z.object({ programas: z.number(), contratos: z.number(), ayudas: z.number(), presupuesto: z.number() })
      })),
      actualizacion: z.array(z.object({ clave: z.string(), actualizado_en: z.string().nullable() }))
    }).openapi('TransparenciaFuentes')
  )
}
