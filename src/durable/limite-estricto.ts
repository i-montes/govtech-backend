import { DurableObject } from 'cloudflare:workers'
import { decidirVentana } from '../lib/limite.ts'

export type ResultadoLimite = { permitido: boolean; reiniciaEnMs: number }

/**
 * Límite exacto por llave (capa + IP agrupada); se direcciona por nombre = llave. El limitador de Cloudflare
 * (`RL_*`) es aproximado: cada instancia cuenta en local y se sincroniza después, así que una ráfaga lo supera.
 * Este DO procesa una llamada a la vez y el read-modify-write va en una transacción síncrona, así que no se pasa.
 * Se usa sólo en rutas de poco tráfico (login, registro y `/admin`).
 */
export class LimiteEstricto extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS ventana (id INTEGER PRIMARY KEY CHECK (id = 1), inicio INTEGER NOT NULL, n INTEGER NOT NULL)')
  }

  async consumir(limite: number, ventanaMs: number, ahoraMs: number): Promise<ResultadoLimite> {
    const sql = this.ctx.storage.sql
    const r = this.ctx.storage.transactionSync(() => {
      const fila = sql.exec<{ inicio: number; n: number }>('SELECT inicio, n FROM ventana WHERE id = 1').toArray()[0] ?? null
      const d = decidirVentana(fila, limite, ventanaMs, ahoraMs)
      if (d.permitido || !fila || fila.inicio !== d.inicio) {
        sql.exec(
          'INSERT INTO ventana (id, inicio, n) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET inicio = excluded.inicio, n = excluded.n',
          d.inicio,
          d.n
        )
      }
      return d
    })
    // Sin actividad, el estado sobra: se borra cuando vence la ventana.
    await this.ctx.storage.setAlarm(r.reiniciaEnMs)
    return { permitido: r.permitido, reiniciaEnMs: r.reiniciaEnMs }
  }

  async alarm(): Promise<void> {
    this.ctx.storage.sql.exec('DELETE FROM ventana WHERE inicio + ? <= ?', 60_000, Date.now())
  }
}
