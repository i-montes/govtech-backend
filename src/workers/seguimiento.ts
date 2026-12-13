/**
 * Workers de seguimiento: mantienen al día, en D1, lo que el pipeline histórico (pipeline/, en local) cargó.
 *
 *  - contratos:   trae de SECOP II los contratos nuevos (mismos filtros que p02), los clasifica (reglas →
 *                 mismo programa → Jev) y los amarra a su programa o abre una línea de apoyo nueva.
 *  - documentos:  revisa por turnos si cada contrato tiene documentos nuevos en SECOP y los clasifica por nombre.
 *  - facturas:    revisa por turnos las facturas de cada contrato.
 *
 * Tras cada tarea recuenta los programas tocados en `programa_seguimiento` (contratos, documentos, facturas).
 * La cadena completa de cada programa (anuncio → … → confirmación) la recalcula el pipeline (p15): aquí sólo
 * se actualizan los conteos y se marca `actualizado_por_worker_en`.
 */
import { documentoContratistaGuardable, esPersonaNatural } from '../lib/documentos.ts'
import {
  buscarMismoPrograma,
  interpretarJev,
  interpretarMismoPrograma,
  preguntaMismoPrograma,
  nombrePorObjeto,
  preguntasJev,
  reglaAlcance,
  type ContratoParaClasificar,
  type ProgramaCatalogo,
  type Vinculo
} from '../services/seguimiento/contratos.ts'
import { clasificarNombre, ETAPAS_EJECUCION } from '../services/seguimiento/documentos.ts'
import { publicarAlertasDemo } from '../services/alertas-demo.ts'
import { clienteAnthropic, correrVeridia, type ClienteClaude } from '../services/veridia.ts'
import {
  DS,
  enLista,
  filtrosContratos,
  mapearArchivo,
  mapearContratoSecop,
  mapearFactura,
  soda,
  type FilaContratoSecop
} from '../services/seguimiento/secop.ts'

export const JEV_URL = 'https://api.typesafe.ai/v1/systemone'
export const JEV_MODELO = 'jev-latest'

type Opciones = { fetcher?: typeof fetch; ahora?: () => string; limite?: number; maxJev?: number; claude?: ClienteClaude; forzar?: boolean }

export type Resultado = { tarea: string; nuevos: number; actualizados: number; errores: number; detalle: string[] }

const ahoraIso = () => new Date().toISOString().slice(0, 19) + 'Z'
const FECHA_SISMO = '2026-08-10'

async function leerEstado(db: D1Database, clave: string): Promise<string | null> {
  const r = await db.prepare('SELECT valor FROM sync_estado WHERE clave = ?').bind(clave).first<{ valor: string }>()
  return r?.valor ?? null
}

function fijarEstado(db: D1Database, clave: string, valor: string, ahora: string) {
  return db
    .prepare(
      'INSERT INTO sync_estado (clave, valor, actualizado_en) VALUES (?, ?, ?) ' +
        'ON CONFLICT (clave) DO UPDATE SET valor = excluded.valor, actualizado_en = excluded.actualizado_en'
    )
    .bind(clave, valor, ahora)
}

async function bitacora(db: D1Database, r: Resultado, inicio: string, fin: string) {
  await db
    .prepare(
      'INSERT INTO sync_bitacora (tarea, inicio, fin, nuevos, actualizados, errores, detalle) VALUES (?, ?, ?, ?, ?, ?, ?)'
    )
    .bind(r.tarea, inicio, fin, r.nuevos, r.actualizados, r.errores, r.detalle.slice(0, 50).join(' | ').slice(0, 4000))
    .run()
}

const restarDias = (fecha: string, dias: number) => {
  const d = new Date(`${fecha}T00:00:00Z`)
  d.setUTCDate(d.getUTCDate() - dias)
  return d.toISOString().slice(0, 10)
}

/** Llamada a Jev (TypeSafe). Sin llave, no se llama: el contrato queda `dudoso` para el pipeline. */
export async function preguntarJev(
  llave: string | undefined,
  estado: unknown,
  preguntas: unknown,
  fetcher: typeof fetch = fetch
): Promise<{ answers?: Record<string, { choice: string; probabilities: Record<string, number> }> } | null> {
  if (!llave) return null
  const res = await fetcher(JEV_URL, {
    method: 'POST',
    headers: { authorization: `Bearer ${llave}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model: JEV_MODELO, state: estado, questions: preguntas })
  })
  if (!res.ok) throw new Error(`Jev respondió ${res.status}`)
  return res.json()
}

/** Recalcula los conteos de los programas tocados (sin la cadena: eso es del pipeline). */
export async function recontarProgramas(db: D1Database, programas: Iterable<string>, ahora: string) {
  const ids = [...new Set(programas)]
  if (ids.length === 0) return
  const stmts = ids.map((pid) =>
    db
      .prepare(
        `INSERT INTO programa_seguimiento (programa_id, origen, n_contratos, valor_contratos, pagado_secop, n_facturas,
                                           n_docs, n_docs_ejecucion, actualizado_por_worker_en)
         SELECT ?1, 'contrato', count(*), sum(c.valor),
                sum(CASE WHEN c.id_contrato NOT LIKE 'S1.%' THEN c.valor_pagado END),
                (SELECT count(*) FROM pagos p WHERE p.contrato_id IN (SELECT contrato_id FROM contrato_programa
                   WHERE programa_id = ?1 AND relacion IN ('ejecuta','constituye'))),
                (SELECT count(*) FROM documentos d WHERE d.contrato_id IN (SELECT contrato_id FROM contrato_programa
                   WHERE programa_id = ?1 AND relacion IN ('ejecuta','constituye'))),
                (SELECT count(*) FROM documentos d WHERE d.etapa IN ('ejecucion','cierre') AND d.contrato_id IN
                   (SELECT contrato_id FROM contrato_programa WHERE programa_id = ?1 AND relacion IN ('ejecuta','constituye'))),
                ?2
         FROM contratos c WHERE c.id_contrato IN (SELECT contrato_id FROM contrato_programa
              WHERE programa_id = ?1 AND relacion IN ('ejecuta','constituye'))
         ON CONFLICT (programa_id) DO UPDATE SET
           n_contratos = excluded.n_contratos, valor_contratos = excluded.valor_contratos,
           pagado_secop = excluded.pagado_secop, n_facturas = excluded.n_facturas, n_docs = excluded.n_docs,
           n_docs_ejecucion = excluded.n_docs_ejecucion, actualizado_por_worker_en = excluded.actualizado_por_worker_en`
      )
      .bind(pid, ahora)
  )
  await db.batch(stmts)
}

// ---------------------------------------------------------------------------- contratos

export async function sincronizarContratos(env: Env, o: Opciones = {}): Promise<Resultado> {
  const fetcher = o.fetcher ?? fetch
  const ahora = (o.ahora ?? ahoraIso)()
  const db = env.DB
  const r: Resultado = { tarea: 'contratos', nuevos: 0, actualizados: 0, errores: 0, detalle: [] }
  // una semana hacia atrás: SECOP publica tarde muchos contratos firmados días antes
  const marca = (await leerEstado(db, 'contratos_desde')) ?? FECHA_SISMO
  const desde = restarDias(marca, 7) < FECHA_SISMO ? FECHA_SISMO : restarDias(marca, 7)

  const traidos = new Map<string, { fila: FilaContratoSecop; origen: string }>()
  for (const [origen, where] of Object.entries(filtrosContratos(desde))) {
    try {
      const filas = await soda<FilaContratoSecop>(
        DS.contratos,
        { $where: where, $limit: String(o.limite ?? 2000), $order: 'id_contrato' },
        fetcher
      )
      for (const f of filas) {
        const id = typeof f.id_contrato === 'string' ? f.id_contrato : null
        if (id && !traidos.has(id)) traidos.set(id, { fila: f, origen })
      }
    } catch (e) {
      r.errores++
      r.detalle.push(`${origen}: ${(e as Error).message}`)
    }
  }
  if (traidos.size === 0) return r

  const ids = [...traidos.keys()]
  const existentes = new Set<string>()
  for (let i = 0; i < ids.length; i += 90) {
    const lote = ids.slice(i, i + 90)
    const q = await db
      .prepare(`SELECT id_contrato FROM contratos WHERE id_contrato IN (${lote.map(() => '?').join(',')})`)
      .bind(...lote)
      .all<{ id_contrato: string }>()
    for (const x of q.results) existentes.add(x.id_contrato)
  }

  let maxFirma = marca
  const stmts: D1PreparedStatement[] = []
  const nuevos: ReturnType<typeof mapearContratoSecop>[] = []
  for (const { fila, origen } of traidos.values()) {
    const m = mapearContratoSecop(fila, `worker_${origen}`)
    if (m.contrato.fecha_firma && m.contrato.fecha_firma > maxFirma) maxFirma = m.contrato.fecha_firma
    stmts.push(
      db
        .prepare(
          'INSERT INTO entidades (id, nombre, tipo, nit, municipio, departamento, orden) VALUES (?, ?, ?, ?, ?, ?, ?) ' +
            'ON CONFLICT (id) DO NOTHING'
        )
        .bind(m.entidad.id, m.entidad.nombre, m.entidad.tipo, m.entidad.nit, m.entidad.municipio, m.entidad.departamento, m.entidad.orden)
    )
    const c = m.contrato
    stmts.push(
      db
        .prepare(
          `INSERT INTO contratos (id_contrato, referencia, proceso, entidad_id, contratista, documento_contratista,
             tipo_contrato, modalidad, justificacion_modalidad, objeto, valor, valor_facturado, valor_pagado, fecha_firma,
             fecha_inicio, fecha_fin, estado, municipio, departamento, url_proceso, origen, actualizado_en)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (id_contrato) DO UPDATE SET valor = excluded.valor, valor_facturado = excluded.valor_facturado,
             valor_pagado = excluded.valor_pagado, fecha_fin = excluded.fecha_fin, estado = excluded.estado,
             actualizado_en = excluded.actualizado_en`
        )
        .bind(
          c.id_contrato, c.referencia, c.proceso, c.entidad_id, c.contratista,
          // sólo el NIT normalizado de una empresa; de una persona natural no se guarda el número (como en el pipeline)
          documentoContratistaGuardable(c.documento_contratista),
          c.tipo_contrato, c.modalidad, c.justificacion_modalidad, c.objeto, c.valor, c.valor_facturado, c.valor_pagado,
          c.fecha_firma, c.fecha_inicio, c.fecha_fin, c.estado, c.municipio, c.departamento, c.url_proceso, c.origen, ahora
        )
    )
    if (existentes.has(c.id_contrato)) r.actualizados++
    else {
      r.nuevos++
      nuevos.push(m)
    }
  }
  for (let i = 0; i < stmts.length; i += 50) await db.batch(stmts.slice(i, i + 50))

  // clasificar los nuevos
  const tocados = new Set<string>()
  if (nuevos.length) {
    const vinculos = (
      await db
        .prepare(
          `SELECT cp.contrato_id AS contratoId, cp.programa_id AS programaId, cp.relacion, c.proceso,
                  c.documento_contratista AS documentoContratista, c.entidad_id AS entidadId
           FROM contrato_programa cp JOIN contratos c ON c.id_contrato = cp.contrato_id`
        )
        .all<Vinculo>()
    ).results
    const catalogo = (
      await db
        .prepare(
          `SELECT p.id, p.nombre, p.nombre || ' — ' || COALESCE(p.tipo_apoyo, '') || ' — ' ||
                  COALESCE(pa.unidad_beneficiaria, '') || ' — ' || COALESCE(e.nombre, '') AS descripcion
           FROM programas p JOIN programa_seguimiento s ON s.programa_id = p.id
           LEFT JOIN programa_atributos pa ON pa.programa_id = p.id LEFT JOIN entidades e ON e.id = p.entidad_id
           WHERE s.en_cali = 1 AND p.id NOT LIKE 'privado\\_%' ESCAPE '\\'`
        )
        .all<ProgramaCatalogo>()
    ).results
    let llamadas = 0
    const escribir: D1PreparedStatement[] = []
    for (const m of nuevos) {
      const c: ContratoParaClasificar = {
        idContrato: m.contrato.id_contrato,
        objeto: m.contrato.objeto,
        tipoContrato: m.contrato.tipo_contrato,
        contratista: m.contrato.contratista,
        documentoContratista: m.contrato.documento_contratista,
        entidadId: m.contrato.entidad_id,
        entidad: m.entidad.nombre,
        proceso: m.contrato.proceso
      }
      const alcance = (a: string, p: number | null, metodo: string, motivo: string | null, programa: string | null) =>
        escribir.push(
          db
            .prepare(
              `INSERT INTO contrato_alcance (contrato_id, alcance, probabilidad, metodo, programa_id, motivo, actualizado_en)
               VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (contrato_id) DO NOTHING`
            )
            .bind(c.idContrato, a, p, metodo, programa, motivo, ahora)
        )
      const vincular = (programa: string, relacion: string, fuente: string, evidencia: string) => {
        tocados.add(programa)
        escribir.push(
          db
            .prepare(
              `INSERT INTO contrato_programa (contrato_id, programa_id, relacion, fuente, evidencia, actualizado_en)
               VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (contrato_id, programa_id) DO NOTHING`
            )
            .bind(c.idContrato, programa, relacion, fuente, evidencia, ahora)
        )
      }

      const regla = reglaAlcance(c)
      if (regla) {
        alcance(regla.alcance, regla.probabilidad, regla.metodo, regla.motivo, null)
        continue
      }
      const mismo = buscarMismoPrograma(c, vinculos)
      if (mismo && mismo.relacion === 'ejecuta') {
        alcance('apoyo_afectados_sismo', null, 'worker_mismo_programa', mismo.evidencia, mismo.programaId)
        vincular(mismo.programaId, 'ejecuta', 'worker_mismo_programa', mismo.evidencia)
        continue
      }
      // mismo contratista y entidad: se decide con una segunda pregunta a Jev (nada queda `por_revisar`)
      if (mismo && env.TYPESAFE_API_KEY && llamadas < (o.maxJev ?? 40)) {
        const prog = catalogo.find((x) => x.id === mismo.programaId) ?? { id: mismo.programaId, nombre: mismo.programaId, descripcion: mismo.programaId }
        const vinculado = vinculos.find((v) => v.programaId === mismo.programaId && v.documentoContratista === c.documentoContratista)
        const objVinculado = vinculado
          ? ((await db.prepare('SELECT objeto FROM contratos WHERE id_contrato = ?').bind(vinculado.contratoId).first<{ objeto: string | null }>())?.objeto ?? null)
          : null
        try {
          llamadas++
          const { estado, preguntas } = preguntaMismoPrograma(c, prog, objVinculado)
          const resp = await preguntarJev(env.TYPESAFE_API_KEY, estado, preguntas, fetcher)
          const d = resp
            ? interpretarMismoPrograma(resp as { answers?: Record<string, { noul?: number }> })
            : { relacion: null, probabilidad: null }
          if (d.relacion === 'ejecuta') {
            const ev = `${mismo.evidencia}; Jev confirma que ejecuta el mismo programa (${d.probabilidad})`
            alcance('apoyo_afectados_sismo', d.probabilidad, 'worker_mismo_programa_jev', ev, mismo.programaId)
            vincular(mismo.programaId, 'ejecuta', 'worker_mismo_programa_jev', ev)
            continue
          }
          // Jev dice que no es el mismo programa: sigue la clasificación normal
        } catch (e) {
          r.errores++
          r.detalle.push(`${c.idContrato}: ${(e as Error).message}`)
        }
      }
      if (!env.TYPESAFE_API_KEY || llamadas >= (o.maxJev ?? 40)) {
        alcance('dudoso', null, 'pendiente_modelo', 'sin juicio del modelo todavía (lo hace el pipeline o el siguiente turno)', null)
        continue
      }
      try {
        llamadas++
        const { estado, preguntas } = preguntasJev(c, catalogo)
        const resp = await preguntarJev(env.TYPESAFE_API_KEY, estado, preguntas, fetcher)
        if (!resp) throw new Error('sin respuesta')
        const d = interpretarJev(resp)
        if (d.alcance === 'apoyo_afectados_sismo' && d.programaId) {
          alcance(d.alcance, d.probabilidad, d.metodo, d.motivo, d.programaId)
          vincular(d.programaId, 'ejecuta', 'worker_jev', `Jev: programa ${d.programaId} con ${d.programaProb}`)
        } else if (d.alcance === 'apoyo_afectados_sismo') {
          // otra línea de apoyo: se identifica por el contrato, como en p11b
          const pid = `linea_${c.idContrato}`
          const enCali = /CALI/.test((m.entidad.nombre ?? '').toUpperCase()) || m.contrato.municipio === 'Cali' ? 1 : 0
          escribir.push(
            db
              .prepare(
                `INSERT INTO programas (id, nombre, entidad_id, municipio, url_referencia) VALUES (?, ?, ?, ?, ?)
                 ON CONFLICT (id) DO NOTHING`
              )
              .bind(pid, nombrePorObjeto(c.objeto), m.entidad.id, m.contrato.municipio, m.contrato.url_proceso),
            db
              .prepare(
                `INSERT INTO programa_seguimiento (programa_id, origen, en_cali, falta, actualizado_por_worker_en)
                 VALUES (?, 'contrato', ?, ?, ?) ON CONFLICT (programa_id) DO NOTHING`
              )
              .bind(pid, enCali, 'línea nueva identificada por el worker: el pipeline debe recalcular su cadena', ahora)
          )
          alcance(d.alcance, d.probabilidad, d.metodo, 'no corresponde a ningún programa del catálogo (Jev)', pid)
          vincular(pid, 'ejecuta', 'worker_jev', 'el objeto del contrato entrega apoyos a afectados')
        } else {
          alcance(d.alcance, d.probabilidad, d.metodo, d.motivo, null)
        }
      } catch (e) {
        r.errores++
        r.detalle.push(`${c.idContrato}: ${(e as Error).message}`)
        alcance('dudoso', null, 'pendiente_modelo', 'Jev falló; se reintenta en el pipeline', null)
      }
    }
    for (let i = 0; i < escribir.length; i += 50) await db.batch(escribir.slice(i, i + 50))
  }
  await db.batch([fijarEstado(db, 'contratos_desde', maxFirma, ahora)])
  await recontarProgramas(db, tocados, ahora)
  r.detalle.unshift(`desde ${desde}: ${traidos.size} contratos en SECOP, ${tocados.size} programas tocados`)
  return r
}

/** Documento de persona natural (lib/documentos.ts): todo lo que, normalizado, no es el NIT de una empresa. */
export const esCedula = (doc: string | null) => esPersonaNatural(doc)

// ---------------------------------------------------------------------------- documentos y facturas

/** Contratos a revisar en este turno: primero los de programas y los de apoyos, luego los que hace más no se revisan. */
async function turnoDeContratos(db: D1Database, columnaRevision: string, limite: number) {
  return (
    await db
      .prepare(
        `SELECT c.id_contrato, c.proceso FROM contratos c
         LEFT JOIN contrato_alcance a ON a.contrato_id = c.id_contrato
         WHERE c.id_contrato NOT LIKE 'S1.%'
         ORDER BY (c.id_contrato IN (SELECT contrato_id FROM contrato_programa)
                   OR a.alcance IN ('apoyo_afectados_sismo','dudoso')) DESC,
                  c.${columnaRevision} IS NOT NULL, c.${columnaRevision}
         LIMIT ?`
      )
      .bind(limite)
      .all<{ id_contrato: string; proceso: string | null }>()
  ).results
}

async function programasDe(db: D1Database, contratos: string[]): Promise<string[]> {
  if (!contratos.length) return []
  const q = await db
    .prepare(
      `SELECT DISTINCT programa_id FROM contrato_programa WHERE relacion IN ('ejecuta','constituye')
       AND contrato_id IN (${contratos.map(() => '?').join(',')})`
    )
    .bind(...contratos)
    .all<{ programa_id: string }>()
  return q.results.map((x) => x.programa_id)
}

export async function sincronizarDocumentos(env: Env, o: Opciones = {}): Promise<Resultado> {
  const fetcher = o.fetcher ?? fetch
  const ahora = (o.ahora ?? ahoraIso)()
  const db = env.DB
  const r: Resultado = { tarea: 'documentos', nuevos: 0, actualizados: 0, errores: 0, detalle: [] }
  const turno = await turnoDeContratos(db, 'documentos_revisados_en', o.limite ?? 120)
  const porProceso = new Map<string, string[]>()
  for (const c of turno) if (c.proceso) porProceso.set(c.proceso, [...(porProceso.get(c.proceso) ?? []), c.id_contrato])
  const procesos = [...porProceso.keys()]
  const conNuevos = new Set<string>()
  const revisados: string[] = []
  for (let i = 0; i < procesos.length; i += 40) {
    const lote = procesos.slice(i, i + 40)
    try {
      const filas = await soda(DS.archivos, { $where: enLista('proceso', lote), $limit: '20000' }, fetcher)
      const stmts: D1PreparedStatement[] = []
      for (const f of filas) {
        const d = mapearArchivo(f)
        if (!d) continue
        const delProceso = porProceso.get(d.proceso ?? '') ?? []
        const contrato =
          d.contrato_numero && delProceso.includes(d.contrato_numero)
            ? d.contrato_numero
            : delProceso.length === 1
              ? delProceso[0]!
              : null
        const k = clasificarNombre(d.nombre_archivo)
        stmts.push(
          db
            .prepare(
              `INSERT INTO documentos (id_documento, contrato_id, proceso, nombre_archivo, extension, tamano, fecha_carga, url,
                                       etapa, categoria, confianza, metodo_clasificacion)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'worker_nombre') ON CONFLICT (id_documento) DO NOTHING`
            )
            .bind(d.id_documento, contrato, d.proceso, d.nombre_archivo, d.extension, d.tamano, d.fecha_carga, d.url,
              k.etapa, k.categoria, k.confianza)
        )
        if (contrato && ETAPAS_EJECUCION.has(k.etapa)) conNuevos.add(contrato)
      }
      for (let j = 0; j < stmts.length; j += 50) {
        const res = await db.batch(stmts.slice(j, j + 50))
        r.nuevos += res.reduce((s, x) => s + (x.meta.changes ?? 0), 0)
      }
      for (const p of lote) revisados.push(...(porProceso.get(p) ?? []))
    } catch (e) {
      r.errores++
      r.detalle.push(`archivos: ${(e as Error).message}`)
    }
  }
  // los contratos sin proceso también cuentan como revisados (no hay dónde buscar)
  revisados.push(...turno.filter((c) => !c.proceso).map((c) => c.id_contrato))
  for (let i = 0; i < revisados.length; i += 90) {
    const lote = revisados.slice(i, i + 90)
    await db
      .prepare(`UPDATE contratos SET documentos_revisados_en = ? WHERE id_contrato IN (${lote.map(() => '?').join(',')})`)
      .bind(ahora, ...lote)
      .run()
  }
  r.actualizados = revisados.length
  await recontarProgramas(db, await programasDe(db, revisados), ahora)
  r.detalle.unshift(`${revisados.length} contratos revisados; ${conNuevos.size} tienen documentos de ejecución publicados`)
  return r
}

export async function sincronizarFacturas(env: Env, o: Opciones = {}): Promise<Resultado> {
  const fetcher = o.fetcher ?? fetch
  const ahora = (o.ahora ?? ahoraIso)()
  const db = env.DB
  const r: Resultado = { tarea: 'facturas', nuevos: 0, actualizados: 0, errores: 0, detalle: [] }
  const turno = (await turnoDeContratos(db, 'pagos_revisados_en', o.limite ?? 120)).map((c) => c.id_contrato)
  const revisados: string[] = []
  const contarPagos = async () =>
    (await db.prepare('SELECT count(*) AS n FROM pagos').first<{ n: number }>())?.n ?? 0
  const antes = await contarPagos()
  for (let i = 0; i < turno.length; i += 60) {
    const lote = turno.slice(i, i + 60)
    try {
      const filas = await soda(DS.facturas, { $where: enLista('id_contrato', lote), $limit: '20000' }, fetcher)
      const stmts = filas
        .map(mapearFactura)
        .filter((x): x is NonNullable<ReturnType<typeof mapearFactura>> => x !== null)
        .map((p) =>
          db
            .prepare(
              `INSERT INTO pagos (contrato_id, id_pago, numero_factura, fecha_factura, valor_total, valor_a_pagar, estado,
                                  pago_confirmado, fecha_estimada_pago)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
               ON CONFLICT (contrato_id, id_pago) DO UPDATE SET estado = excluded.estado, valor_a_pagar = excluded.valor_a_pagar,
                 pago_confirmado = excluded.pago_confirmado, fecha_estimada_pago = excluded.fecha_estimada_pago`
            )
            .bind(p.contrato_id, p.id_pago, p.numero_factura, p.fecha_factura, p.valor_total, p.valor_a_pagar, p.estado,
              p.pago_confirmado, p.fecha_estimada_pago)
        )
      for (let j = 0; j < stmts.length; j += 50) await db.batch(stmts.slice(j, j + 50))
      revisados.push(...lote)
    } catch (e) {
      r.errores++
      r.detalle.push(`facturas: ${(e as Error).message}`)
    }
  }
  for (let i = 0; i < revisados.length; i += 90) {
    const lote = revisados.slice(i, i + 90)
    await db
      .prepare(`UPDATE contratos SET pagos_revisados_en = ? WHERE id_contrato IN (${lote.map(() => '?').join(',')})`)
      .bind(ahora, ...lote)
      .run()
  }
  r.nuevos = (await contarPagos()) - antes        // facturas que no estaban (las demás sólo se actualizan)
  r.actualizados = revisados.length
  await recontarProgramas(db, await programasDe(db, revisados), ahora)
  return r
}

/** Agente Verídia: contrasta lo reportado con fuentes oficiales (va después de contratos, documentos y facturas). */
async function revisarFuentes(env: Env, o: Opciones): Promise<Resultado> {
  if (!env.ANTHROPIC_API_KEY) {
    return { tarea: 'veridia', nuevos: 0, actualizados: 0, errores: 0, detalle: ['Sin ANTHROPIC_API_KEY: no se revisó nada'] }
  }
  const r = await correrVeridia(env.DB, o.claude ?? clienteAnthropic(env.ANTHROPIC_API_KEY), { forzar: o.forzar })
  return { tarea: 'veridia', nuevos: r.nuevas, actualizados: r.actualizadas, errores: r.errores, detalle: [`${r.cifras} cifras oficiales`, ...r.detalle] }
}

/** Alertas públicas de la demo (sólo ayudas sintéticas; R11 sigue para las reales). */
async function alertasDemo(env: Env): Promise<Resultado> {
  const r = await publicarAlertasDemo(env.DB)
  return { tarea: 'alertas_demo', nuevos: r.nuevas, actualizados: r.publicadas, errores: 0, detalle: [] }
}

export const TAREAS = {
  contratos: sincronizarContratos,
  documentos: sincronizarDocumentos,
  facturas: sincronizarFacturas,
  veridia: revisarFuentes,
  alertas_demo: alertasDemo
} as const
export type Tarea = keyof typeof TAREAS

/** Corre tareas en orden y deja cada una en la bitácora. Una que falla no detiene a las demás. */
export async function correrSeguimiento(env: Env, tareas: Tarea[] = ['contratos', 'documentos', 'facturas'], o: Opciones = {}) {
  const out: Resultado[] = []
  for (const t of tareas) {
    const inicio = ahoraIso()
    let r: Resultado
    try {
      r = await TAREAS[t](env, o)
    } catch (e) {
      r = { tarea: t, nuevos: 0, actualizados: 0, errores: 1, detalle: [(e as Error).message] }
    }
    // la bitácora nunca lleva datos de personas: sólo conteos y mensajes de error
    await bitacora(env.DB, r, inicio, ahoraIso())
    out.push(r)
  }
  return out
}
