import { describe, expect, it } from 'vitest'
import { docs as app } from '../../src/routes/docs.ts'

describe('GET /v1/openapi.json', () => {
  it('es JSON válido y lista las rutas de administración, internas, webhook, servicio y transparencia', async () => {
    const res = await app.fetch(new Request('http://x/v1/openapi.json'), { BASE_URL: 'http://x' } as Env, {
      waitUntil() {},
      passThroughOnException() {}
    } as unknown as ExecutionContext)
    expect(res.status).toBe(200)
    const doc = (await res.json()) as { paths: Record<string, Record<string, { tags: string[] }>> }
    const esperadas: [string, string, string][] = [
      ['post', '/admin/tokens', 'Administración'],
      ['get', '/admin/consumidores', 'Administración'],
      ['post', '/admin/tokens/{id}/revocar', 'Administración'],
      ['post', '/admin/consumidores/{id}/suspender', 'Administración'],
      ['post', '/admin/consumidores/{id}/reactivar', 'Administración'],
      ['post', '/admin/consumidores/{id}/reemitir', 'Administración'],
      ['get', '/admin/dispositivos', 'Administración'],
      ['post', '/admin/dispositivos/{id}/aprobar', 'Administración'],
      ['post', '/admin/dispositivos/{id}/rechazar', 'Administración'],
      ['post', '/admin/usuarios/{id}/desactivar', 'Administración'],
      ['post', '/admin/demo/sembrar', 'Administración'],
      ['post', '/admin/panel/cuentas', 'Administración'],
      ['post', '/panel/sesion/codigo', 'Panel'],
      ['post', '/panel/sesion/verificar', 'Panel'],
      ['get', '/panel/sesion', 'Panel'],
      ['post', '/panel/sesion/cerrar', 'Panel'],
      ['get', '/panel/bitacora', 'Panel'],
      ['post', '/import', 'Interno'],
      ['post', '/beneficiarios', 'Interno'],
      ['get', '/beneficiarios/{id}/estado', 'Interno'],
      ['post', '/entregas', 'Interno'],
      ['get', '/semaforo/{id_protegido}', 'Interno'],
      ['post', '/alertas/contratos/{id}/evaluar', 'Interno'],
      ['post', '/reportes', 'Interno'],
      ['get', '/webhook/whatsapp', 'Webhooks'],
      ['post', '/webhook/whatsapp', 'Webhooks'],
      ['post', '/webhook/twilio', 'Webhooks'],
      ['post', '/webhook/twilio/estado', 'Webhooks'],
      ['post', '/notificaciones/ayudas/{id}', 'Interno'],
      ['get', '/notificaciones', 'Interno'],
      ['get', '/confirmaciones/seguimiento', 'Interno'],
      ['get', '/public/whatsapp', 'Portal (público)'],
      ['get', '/health', 'Servicio']
    ]
    for (const [metodo, ruta, tag] of esperadas) {
      expect(doc.paths[ruta]?.[metodo]?.tags, `${metodo} ${ruta}`).toEqual([tag])
    }
    const info = (doc as unknown as { info: { description: string } }).info.description
    expect(info).toContain('Cómo autenticarse y usuarios de prueba')
    expect(info).toContain('admin.demo@cali.gov.co')
    expect(info).not.toContain('dev-admin-token')
  })
})

describe('GET /v1/openapi.json: transparencia (parte 2)', () => {
  it('lista las rutas del observatorio con la etiqueta Transparencia', async () => {
    const res = await app.fetch(new Request('http://x/v1/openapi.json'), { BASE_URL: 'http://x' } as Env, {
      waitUntil() {},
      passThroughOnException() {}
    } as unknown as ExecutionContext)
    const doc = (await res.json()) as { paths: Record<string, Record<string, { tags: string[] }>> }
    const esperadas: [string, string, string][] = [
      ['get', '/public/transparencia/territorios', 'Transparencia'],
      ['get', '/public/transparencia/resumen', 'Transparencia'],
      ['get', '/public/transparencia/programas', 'Transparencia'],
      ['get', '/public/transparencia/programas/{id}', 'Transparencia'],
      ['get', '/public/transparencia/subsidios-contratacion', 'Transparencia'],
      ['get', '/public/transparencia/territorio', 'Transparencia'],
      ['get', '/public/transparencia/beneficiarios', 'Transparencia'],
      ['get', '/public/transparencia/contratos', 'Transparencia'],
      ['get', '/public/transparencia/ruta-del-dinero', 'Transparencia'],
      ['get', '/public/transparencia/control', 'Transparencia'],
      ['get', '/public/transparencia/fuentes', 'Transparencia']
    ]
    for (const [metodo, ruta, tag] of esperadas) {
      expect(doc.paths[ruta]?.[metodo]?.tags, `${metodo} ${ruta}`).toEqual([tag])
    }
  })
})
