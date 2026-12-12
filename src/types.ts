export type ConsumidorCtx = {
  id: string
  correo: string
  cuotaDiaria: number
}

export type AppEnv = {
  Bindings: Env
  Variables: {
    consumidor?: ConsumidorCtx
    tokenId?: string
  }
}
