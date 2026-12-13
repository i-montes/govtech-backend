import type { SesionValida } from './services/acceso-operador.ts'
import type { SesionPanelValida } from './services/acceso-panel.ts'
import type { Scope } from './services/tokens.ts'

/** Datos del consumidor autenticado. Sin PII: el correo no pasa por la caché de tokens. */
export type ConsumidorCtx = {
  id: string
  scopes: Scope[]
  cuotaDiaria: number
}

export type AppEnv = {
  Bindings: Env
  Variables: {
    consumidor?: ConsumidorCtx
    tokenId?: string
    operador?: SesionValida
    sesionPanel?: SesionPanelValida
  }
}
