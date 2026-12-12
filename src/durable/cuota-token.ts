import { DurableObject } from 'cloudflare:workers'
import { DIA_MS, DIAS_HISTORIAL, decidirCuota, diaUtc } from '../lib/cuota.ts'

export { diaUtc, inicioSiguienteDiaUtc } from '../lib/cuota.ts'

export type ResultadoCuota = { permitido: boolean; restante: number; reiniciaEnMs: number }

/**
 * Contador diario de cuota de un token; se direcciona por nombre = tokenId. El DO procesa una
 * llamada a la vez y `consumir` no espera I/O entre la lectura y la escritura, así que el
 * read-modify-write es atómico.
 */
export class CuotaToken extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    ctx.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS uso (dia TEXT PRIMARY KEY, n INTEGER NOT NULL)'
    )
  }

  async consumir(limite: number, ahoraMs: number): Promise<ResultadoCuota> {
    const sql = this.ctx.storage.sql
    const dia = diaUtc(ahoraMs)
    return this.ctx.storage.transactionSync(() => {
      sql.exec('DELETE FROM uso WHERE dia < ?', diaUtc(ahoraMs - DIAS_HISTORIAL * DIA_MS))
      const fila = sql.exec<{ n: number }>('SELECT n FROM uso WHERE dia = ?', dia).toArray()[0]
      const d = decidirCuota(fila?.n ?? 0, limite, ahoraMs)
      if (d.permitido) {
        sql.exec(
          'INSERT INTO uso (dia, n) VALUES (?, ?) ON CONFLICT(dia) DO UPDATE SET n = excluded.n',
          dia,
          d.nuevoN
        )
      }
      return { permitido: d.permitido, restante: d.restante, reiniciaEnMs: d.reiniciaEnMs }
    })
  }

  async uso(): Promise<{ dia: string; n: number }[]> {
    return this.ctx.storage.sql
      .exec<{ dia: string; n: number }>('SELECT dia, n FROM uso ORDER BY dia DESC')
      .toArray()
      .map((f) => ({ dia: f.dia, n: f.n }))
  }
}
