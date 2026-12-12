import { DurableObject } from 'cloudflare:workers'

// Contador diario de cuota por token. La lógica llega en la Task 6.
export class CuotaToken extends DurableObject<Env> {}
