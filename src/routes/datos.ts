import { nuevoRouter } from './v1/comun.ts'
import { catalogosRouter } from './v1/catalogos.ts'
import { contratosRouter } from './v1/contratos.ts'
import { seguimientoRouter } from './v1/seguimiento.ts'

/**
 * Rutas de datos `/v1` (todas con `conToken('publico')`, vía `rutaDatos`). Divididas por recurso
 * en `routes/v1/`. Se monta en la raíz para que el OpenAPI lleve las rutas con su prefijo `/v1`.
 */
export const datos = nuevoRouter()

datos.route('/v1', contratosRouter)
datos.route('/v1', catalogosRouter)
datos.route('/v1', seguimientoRouter)
