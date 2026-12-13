# Inicio de sesión del operador: plan de implementación

> **Para agentes:** SUB-SKILL REQUERIDA: usar superpowers:subagent-driven-development o superpowers:executing-plans para ejecutar este plan tarea por tarea. Los pasos usan casillas (`- [ ]`) para el seguimiento.

**Objetivo:** que la app del operador recorra las pantallas 1 a 5 (pedir código, verificarlo, crear el PIN local, preparar la jornada, inicio) contra la API desplegada. El inicio de sesión es real y corre sobre tablas nuevas, sembradas con datos de ejemplo.

**Arquitectura:**
- Rutas nuevas bajo `/operador` en el worker Hono existente.
- Las sesiones usan tokens opacos `vso_…`, guardados como HMAC en D1, con caché y marca de revocación en KV. Es el mismo patrón que `src/services/tokens.ts`.
- Los datos de ejemplo los crea una función idempotente `asegurarDemo`. La llaman un Cron Trigger diario y una ruta `/admin/demo/sembrar`.

**Tecnologías:** Hono 5, Drizzle ORM + D1, KV, zod + @hono/zod-validator, vitest, `hono batch` (con `scripts/test-http.ts`), CLI `cf`, bun.

**Spec:** `docs/superpowers/specs/2026-12-12-login-operador-design.md`

## Restricciones globales

- Usa bun y el CLI `cf`. No agregues configuración de wrangler. No arranques `npm run dev`/`cf dev` para comprobar tu trabajo.
- Bindings: solo en `cloudflare.config.ts` con los helpers de `cf/config`. Después corre `bun run typecheck` y usa el `Env` generado. Nunca escribas a mano el tipo de los bindings.
- No crees recursos de Cloudflare ni cambies IDs.
- Commits sin `Co-Authored-By`, `Claude-Session`, "Generated with Claude Code" ni nada parecido. Mensajes en español, en estilo convencional (`feat(operador): …`).
- Errores con `ApiError` y el formato `{ error: { codigo, mensaje } }`. En los logs solo va `resumenError(err)`: nunca documento, fecha, código, teléfono, token ni `id_protegido`.
- Hora de Colombia = UTC−5 fijo (Colombia no tiene horario de verano). Fechas `AAAA-MM-DD`, horas `HH:MM`. Los instantes guardados van en ISO UTC con `Z`.
- Prefijo del token de sesión: `vso_<16 [a-z0-9]>_<43 base64url>`. Hash = `hmacHex(TOKEN_PEPPER, secreto)`. Un `vso_` nunca autentica en `/v1` y un `vrd_` nunca autentica en `/operador`.
- Código de acceso: 4 dígitos, vence en 5 minutos, 3 intentos por solicitud. Respuesta de fallo, siempre igual: 401 `codigo_invalido`, "Datos o código incorrectos.", más `intentos_restantes`.
- Tipos de documento: `CC`, `PPT`, `PA`. `documento_hash = idProtegido(env, tipo, numero)` (`src/services/identity.ts`).
- Los ids de toda fila de ejemplo empiezan por `demo_`. `asegurarDemo` no toca ninguna otra fila.
- **Cambio frente a la spec, decidido al planear:** la jornada de ejemplo va de 00:00 a 23:59 (no de 07:00 a 18:00), para que la demo y las pruebas funcionen a cualquier hora. La semilla corre como función del worker (`asegurarDemo`, vía cron y `POST /admin/demo/sembrar`) y no como script con Miniflare, porque necesita `HMAC_SECRET` y el worker ya lo tiene.
- Datos de ejemplo fijos:
  - Operador A: `demo_op_a`, CC `1000000001`, fecha `2010-05-14`, tel `+573000004521`, dispositivo aprobado `demo-dispositivo-00000000000001`.
  - Operador B: `demo_op_b`, CC `1000000002`, fecha `2012-08-20`, tel `+573110004521`, sin dispositivo.
  - Código fijo de ejemplo: `1234`.
  - Entidades propias de la demo (no dependen de `seed/synthetic.sql`): `demo_ent_cali` "Alcaldía de Cali" (NIT 890399011-3, dueña del punto), `demo_ent_operador` "Operador Logístico del Valle S.A.S." (NIT 900123456-7, organización de los operadores A y B, vía `usuarios.entidad_id`) y `demo_ent_nacion` "Gobierno nacional".
  - Punto `demo_punto_centro`, "Punto Centro", Cali.
  - Tipos de apoyo `demo_ap_mercado`, `demo_ap_kit`, `demo_ap_transferencia`.
  - Compatibilidad versión 3, como en la spec.
  - Jornada `demo_jor_<AAAAMMDD>`: Mercado, 1 por persona, cupo 200, tope de amarillos 3.

## Foco de revisión

1. **Enumeración:** un documento inexistente, una fecha incorrecta, un usuario desactivado y un límite superado deben responder exactamente lo mismo (forma y campos) que un operador real en `/sesion/codigo`. El celular falso debe ser estable para el mismo documento.
2. **Revocación inmediata:** desactivar un usuario, aprobar otro dispositivo o cerrar la sesión debe dar 401 en la petición siguiente, aunque la sesión esté en la caché de KV.
3. **Bordes de hora en Colombia:** entre las 19:00 y las 23:59 de Colombia ya es el día siguiente en UTC. "Hoy", el vencimiento y la jornada elegida deben salir en hora de Colombia, no en UTC.
4. **Reuso de código:** dos verificaciones simultáneas con el mismo código correcto crean una sola sesión (consumo atómico). Un código usado o vencido falla igual que uno incorrecto.
5. **Fuga en la lista:** `/operador/jornada/lista` y `/operador/jornada` no deben traer `id_protegido`, documentos completos, teléfonos ni montos.

---

### Task 1: Esquema, migración 0004 y consultas

**Archivos:**
- Modificar: `src/db/schema.ts`
- Crear: `migrations/0004_*.sql` (generada con `bun run db:generate`) y su entrada en `migrations/meta/`
- Crear: `src/db/operador.ts` (consultas de esta funcionalidad)
- Prueba: `test/unit/esquema-operador.test.ts`

**Interfaces que produce:**
- Tablas Drizzle exportadas desde `schema.ts`: `usuarios`, `dispositivos`, `codigosAcceso`, `sesiones`, `puntos`, `tiposApoyo`, `compatibilidadVersiones`, `compatibilidadReglas`, `jornadas`, `jornadaOperadores`, `listaJornada`, `entregasJornada`.
  - Columnas y CHECK exactamente como en la sección "Modelo de datos" de la spec.
  - Además, `codigos_acceso.origen` (texto: hash de la IP agrupada, para el límite por IP) e índices `(usuario_id, creado_en)` en `codigos_acceso` y `(usuario_id)` en `sesiones`.
- `src/db/operador.ts` exporta funciones con nombres explícitos, una por consulta que usen las tareas 3 a 6. Las firmas exactas quedan a criterio de quien implementa, pero todas reciben `env: Pick<Env,'DB'>`.

- [ ] **Paso 1:** Escribe la prueba `esquema-operador.test.ts`. Aplica las migraciones 0000 a 0004 sobre un sqlite en memoria (`bun:sqlite` o el mecanismo que ya usan las pruebas que leen `migrations/`; revisa `test/unit` y copia el patrón) y verifica:
  - que `usuarios.rol` rechaza `'admin'`;
  - que `documento_hash` y `telefono` son UNIQUE;
  - que `dispositivos` tiene UNIQUE (`usuario_id`, `huella_hash`);
  - que `compatibilidad_reglas.resultado` solo acepta `compatible` e `incompatible`;
  - que `lista_jornada` tiene PK (`jornada_id`, `clave`).
- [ ] **Paso 2:** Corre `bunx vitest run test/unit/esquema-operador.test.ts`. Esperado: FALLA (las tablas no existen).
- [ ] **Paso 3:** Agrega las tablas a `schema.ts` y corre `bun run db:generate`. Revisa que el SQL generado no toque tablas existentes.
- [ ] **Paso 4:** Corre la prueba y `bun run typecheck && bun run test && bun run test:http`. Esperado: todo pasa, porque `test:http` ya aplica la 0004.
- [ ] **Paso 5:** Commit `feat(operador): esquema de usuarios, dispositivos, sesiones, puntos y jornadas (migración 0004)`.

### Task 2: Utilidades puras (hora de Colombia, token de sesión, enmascarado, clave de lista)

**Archivos:**
- Crear: `src/lib/hora-co.ts`, `src/services/sesion-token.ts`
- Modificar: `src/services/tokens.ts`, solo para exportar `nuevoTokenId` y `expirado` sin cambiar su comportamiento
- Prueba: `test/unit/hora-co.test.ts`, `test/unit/sesion-token.test.ts`

**Interfaces que produce:**
- `hora-co.ts`:
  - `fechaCo(ms: number): string` devuelve `AAAA-MM-DD` en hora de Colombia.
  - `instanteCo(fecha: string, hora: string): string` devuelve el ISO UTC de esa fecha y hora de Colombia.
  - `finDelDiaCo(ms: number): string` devuelve el ISO de las 23:59:59 de hoy en Colombia.
- `sesion-token.ts`:
  - `formatoSesion(id, secreto): string` y `parsearSesion(raw): {id, secreto} | null`, con la regex `^vso_([a-z0-9]{16})_([A-Za-z0-9_-]{43})$`.
  - `celularEnmascarado(tel: string): string` devuelve `***` + últimos 4.
  - `celularFalso(env: Pick<Env,'HMAC_SECRET'>, documentoHash: string): Promise<string>` devuelve `***` + 4 dígitos derivados de `hmacHex(HMAC_SECRET, "mask:"+documentoHash)`.
  - `claveLista(claveJornada: string, tipo: string, numero: string): Promise<string>` calcula HMAC(claveJornada, `"TIPO:NUMERO"`) con la misma normalización que `idProtegido`.
  - `nombreEnmascarado(nombre)` convierte "María López" en "Mar** L***".
  - `documentoEnmascarado(numero)` convierte "1000000001" en "****0001".

- [ ] **Paso 1:** Escribe las pruebas:
  - `fechaCo(Date.UTC(2026,11,13,3,0))` = `'2026-12-12'` (22:00 en Colombia).
  - `instanteCo('2026-12-12','23:59')` = `'2026-12-13T04:59:00.000Z'`.
  - `parsearSesion` acepta un token formado con `formatoSesion` y rechaza uno `vrd_`.
  - `celularEnmascarado('+573000004521')` = `'***4521'`.
  - `celularFalso` es igual para el mismo hash, distinto entre dos hashes y siempre cumple `^\*\*\*\d{4}$`.
  - `claveLista` con `'cc'` y `' 1.000.000.001 '` es igual que con `'CC'` y `'1000000001'`.
  - `nombreEnmascarado('María López')` = `'Mar** L***'`.
- [ ] **Paso 2:** Corre las pruebas. Esperado: FALLA.
- [ ] **Paso 3:** Implementa. La normalización de `claveLista` debe ser la misma de `idProtegido`: extráela a una función compartida en `identity.ts` en vez de copiarla.
- [ ] **Paso 4:** Corre `bun run typecheck && bun run test`. Esperado: pasa.
- [ ] **Paso 5:** Commit `feat(operador): utilidades de hora de Colombia, token de sesión y enmascarado`.

### Task 3: Datos de ejemplo (`asegurarDemo`), ruta de siembra y Cron Trigger

**Archivos:**
- Crear: `src/services/demo-operador.ts`
- Modificar: `src/routes/admin.ts`, `src/index.ts`, `cloudflare.config.ts`
- Prueba: `test/unit/demo-operador.test.ts`, `test/http/operador.jsonl` (lo crea esta tarea; las tareas 4 a 6 le agregan líneas)

**Interfaces que consume:**
- Tarea 1: tablas y consultas.
- Tarea 2: `claveLista`, `nombreEnmascarado`, `documentoEnmascarado`, `fechaCo`.
- `idProtegido`.

**Interfaces que produce:**
- `asegurarDemo(env: Env, ahoraMs: number): Promise<{ jornadaId: string; creadas: number }>`. Es idempotente (usa INSERT … ON CONFLICT DO NOTHING) y crea, si faltan:
  - los operadores A y B y el dispositivo aprobado de A;
  - el punto y los tipos de apoyo;
  - la compatibilidad versión 3 con sus 7 reglas (2 pares sin regla);
  - 10 beneficiarios de ejemplo (`demo_benef_01..10`, documentos CC `2000000001..2000000010`) y sus ayudas previas, para que haya historial: al menos uno con Mercado de otra entidad, uno con Kit y uno sin ayudas;
  - la jornada de hoy (`demo_jor_<AAAAMMDD>`), sus dos operadores y su lista con `clave_lista` aleatoria;
  - 1 `entregas_jornada` amarilla del operador A.
- `POST /admin/demo/sembrar` (con `ADMIN_TOKEN`) devuelve 200 `{ jornada_id, creadas }`.
- El export default de `src/index.ts` pasa a `{ fetch: app.fetch, scheduled }`. `scheduled` llama `asegurarDemo(env, Date.now())` dentro de `ctx.waitUntil`.
- `cloudflare.config.ts`: `triggers: [triggers.scheduled({ schedule: '5 5 * * *' })]`, con `triggers` importado de `cf/config`. Revisa con `npx cf cli search` o con los tipos de `node_modules/@cloudflare/config` dónde va la llave `triggers` dentro de `worker`.

- [ ] **Paso 1:** Escribe `test/unit/demo-operador.test.ts` para las partes puras: la lista de 10 personas y el historial que se arma, por ejemplo con una función `datosDemo()` que devuelve las filas.
- [ ] **Paso 2:** Crea `test/http/operador.jsonl` con:
  1. `POST /admin/demo/sembrar` → 200 y `jornada_id` que empieza por `demo_jor_`.
  2. La misma llamada otra vez → 200 con `creadas: 0`.
  3. Sin `ADMIN_TOKEN` → 401.

  Usa la IP `203.0.113.30` en todas las líneas del archivo.
- [ ] **Paso 3:** Corre `bun run test:http`. Esperado: FALLA en `operador.jsonl`.
- [ ] **Paso 4:** Implementa. La jornada usa `fecha = fechaCo(ahoraMs)`, `hora_inicio '00:00'`, `hora_fin '23:59'` y `compatibilidad_version 3`.
- [ ] **Paso 5:** Corre `bun run typecheck && bun run test && bun run test:http`. Esperado: pasa.
- [ ] **Paso 6:** Commit `feat(operador): datos de ejemplo diarios con cron y ruta de siembra`.

### Task 4: Pedir código y verificar (`/operador/sesion/codigo`, `/operador/sesion/verificar`)

**Archivos:**
- Crear: `src/services/acceso-operador.ts`, `src/routes/operador.ts`
- Modificar: `src/index.ts` (montar `/operador` con `rateLimitIp` en `/operador/*`)
- Prueba: `test/unit/acceso-operador.test.ts`, líneas nuevas en `test/http/operador.jsonl`

**Interfaces que consume:**
- Tareas 1 a 3.
- `RL_REGISTRO`, `claveIp` (`src/middleware/rate-limit.ts`), `enviarTexto` (`src/services/whatsapp.ts`).
- El criterio de modo local de `correo.ts`. Si hace falta, extrae a una función compartida `esLocal(env)` en vez de copiarlo.

**Interfaces que produce:**
- `solicitarCodigo(env, ctx, entrada, origen): Promise<RespuestaCodigo>`, con `RespuestaCodigo = { solicitud: string; celular: string; canal: 'whatsapp'; expira_en: string; intentos_max: 3 }`.
- `verificarCodigo(env, entrada): Promise<{ tipo:'sesion'; token; expira_en; usuario:{nombre,entidad}; jornada:{id}|null } | { tipo:'pendiente' } | { tipo:'fallo'; intentos_restantes:number }>`.
- `crearSesion(env, usuarioId, dispositivoId, ahoraMs)`, que elige la jornada y el vencimiento según la spec.

Reglas, todas de la spec, secciones "API" y "Envío del código":
- `/codigo`: zod sobre el cuerpo. Un cuerpo inválido responde 400 `datos_invalidos`, que es un error de formato, no de identidad. Luego `RL_REGISTRO` por IP.
  - **Antes de responder**, ambos caminos generan el id de `solicitud`, calculan `documento_hash` y `fecha_expedicion_hash`, y leen el usuario una sola vez.
  - **Después** (en `waitUntil`): revisan los límites (5 por hora por usuario y origen, 15 por hora por usuario), invalidan los códigos anteriores, insertan el código y lo envían.
  - Modos de envío: `es_demo=1` → código `1234` sin envío; local → `console.log` del código; real → `enviarTexto`, y si falla, `console.error` con `resumenError`.
  - Un documento que no corresponde a un operador activo, no bloqueado y con fecha correcta → `celularFalso` y no se escribe nada.
- `/verificar`: zod con `codigo` `^\d{4}$` y `dispositivo` `^[A-Za-z0-9_-]{22,64}$`, luego `RL_REGISTRO`.
  - Toda falla resta un intento: en D1 si la solicitud es real, en KV `sol:<id>` (TTL 300) si no. Responde 401 `codigo_invalido` con `intentos_restantes`.
  - El acierto consume el código con `UPDATE … WHERE usado_en IS NULL AND intentos < 3 AND expira_en > ahora RETURNING`.
  - Luego mira el dispositivo (`sha256Hex(dispositivo)`): aprobado → 200 con sesión; nuevo o pendiente → fila `pendiente` y 202 `{estado:'pendiente_aprobacion'}`; rechazado o desactivado → fallo.

- [ ] **Paso 1:** Escribe las pruebas unitarias de la elección de jornada y del vencimiento, con un reloj inyectado:
  - jornada en curso;
  - jornada próxima;
  - todas terminadas, que da sin jornada y vencimiento a las 23:59 de Colombia;
  - una jornada `cerrada` que se ignora.
- [ ] **Paso 2:** Agrega a `operador.jsonl` (después de sembrar):
  1. Código para A → 202, `celular` `***4521`, `canal` `whatsapp`, `intentos_max` 3. Guarda `solA`.
  2. Código para CC `9999999999` con cualquier fecha → 202 con la misma forma.
  3. Repetir el paso 2 → el mismo `celular` (`expectSaved`).
  4. Código para A con la fecha mal → 202. Guarda `solMal`.
  5. Verificar `solMal` con `1234` → 401 `codigo_invalido`, `intentos_restantes` 2.
  6. Verificar `solA` con `0000` y luego con `0001` → 401, con restantes 2 y luego 1.
  7. Verificar `solA` con `1234` y el dispositivo demo → 200 con `token` que empieza por `vso_` (guárdalo), `usuario.nombre`, `jornada.id`.
  8. Repetir el paso 7 → 401, porque el código ya se usó.
  9. Pedir código para B y verificar con `1234` y el dispositivo `dispositivo-nuevo-b-000000000001` → 202 `pendiente_aprobacion`.
  10. Tres verificaciones malas sobre una solicitud nueva y luego `1234` → 401, `intentos_restantes` 0.
  11. Ninguna respuesta contiene `+573`, `1000000001` ni `2010-05-14` (`expectNotContains`).
- [ ] **Paso 3:** Corre `bun run test:http`. Esperado: FALLA.
- [ ] **Paso 4:** Implementa.
- [ ] **Paso 5:** Corre `bun run typecheck && bun run test && bun run test:http`. Esperado: pasa.
- [ ] **Paso 6:** Commit `feat(operador): pedir y verificar código de acceso con sesión atada al dispositivo`.

### Task 5: Sesión y jornada (middleware, `/sesion`, `/jornada`, `/jornada/lista`, `/compatibilidad`, `/sesion/cerrar`)

**Archivos:**
- Crear: `src/middleware/sesion.ts`
- Modificar: `src/services/acceso-operador.ts` (verificar y revocar sesión), `src/routes/operador.ts`, `src/types.ts` (variable `operador` del contexto)
- Prueba: `test/unit/sesion.test.ts`, líneas nuevas en `test/http/operador.jsonl`

**Interfaces que produce:**
- `verificarSesion(env, raw): Promise<SesionValida | null>`, con `SesionValida = { sesionId; usuarioId; dispositivoId; jornadaId: string|null; expiraEn }`.
  - Orden: marca `rses:<id>` en KV → caché `ses:<id>` (60 s) → D1 con JOIN a usuarios y dispositivos.
  - Exige que no esté vencida ni revocada, que el usuario esté `activo` y que el dispositivo esté `aprobado`.
- `revocarSesiones(env, sesionIds: string[])`: escribe `rses:<id>` (TTL 120 s, mayor que la caché), marca `revocada_en` y borra `ses:<id>`.
- Middleware `requireSesionOperador`. Un token ausente, con otro formato (incluido `vrd_`) o inválido responde 401 `sesion_invalida`, "Sesión ausente o vencida.".
- Las rutas, con los cuerpos que da la spec:
  - `GET /operador/sesion`
  - `GET /operador/jornada`, o 404 `sin_jornada`
  - `GET /operador/jornada/lista`, con `Cache-Control: no-store`
  - `GET /operador/compatibilidad`
  - `POST /operador/sesion/cerrar`, que responde 204

- [ ] **Paso 1:** Agrega a `operador.jsonl`, con el token de A:
  1. `GET /operador/sesion` → 200.
  2. `GET /operador/jornada` → 200 con `punto.nombre` "Punto Centro", `punto.entidad` "Alcaldía de Cali", `apoyo.nombre` "Mercado", `apoyo.cantidad_por_persona` 1, `tope_amarillos` 3, `amarillos_usados` 1, `compatibilidad_version` 3.
  3. `GET /operador/jornada/lista` → 200 con 10 entradas, `clave_lista` presente, `expectNotContains` de `id_protegido`, `2000000001`, `monto` y `+573`, y `cache-control: no-store` (`expectSaved`).
  4. `GET /operador/compatibilidad` → 200 con `version` 3 y 7 reglas.
  5. El token de A en `GET /v1/programas` → 401 `token_invalido`.
  6. El token de prueba `vrd_testtoken0000002_…` en `GET /operador/sesion` → 401 `sesion_invalida`.
  7. `POST /operador/sesion/cerrar` → 204, y después `GET /operador/sesion` → 401.

  Para seguir probando, inicia otra sesión de A antes del paso 7.
- [ ] **Paso 2:** Escribe la prueba unitaria de `verificarSesion` con KV y D1 falsos (sigue el estilo de las pruebas de `tokens`): la marca de revocación gana sobre una caché válida.
- [ ] **Paso 3:** Corre las pruebas. Esperado: FALLA.
- [ ] **Paso 4:** Implementa.
- [ ] **Paso 5:** Corre `bun run typecheck && bun run test && bun run test:http`. Esperado: pasa.
- [ ] **Paso 6:** Commit `feat(operador): sesión, jornada, lista del punto y compatibilidad`.

### Task 6: Aprobación provisional de dispositivos, desactivación de usuarios y documentación

**Archivos:**
- Modificar: `src/routes/admin.ts`, `src/services/acceso-operador.ts`, `docs/api.md`, `README.md`
- Prueba: líneas nuevas en `test/http/operador.jsonl`

**Interfaces que consume:** `revocarSesiones` (Tarea 5).

**Interfaces que produce** (todas con `ADMIN_TOKEN`):
- `GET /admin/dispositivos?estado=pendiente` devuelve 200 `[{ id, usuario: { id, nombre, entidad }, estado, creado_en }]`, sin `huella_hash`.
- `POST /admin/dispositivos/:id/aprobar` devuelve 200. Desactiva los demás dispositivos aprobados del usuario y revoca sus sesiones. 404 si no existe; 409 si no está `pendiente`.
- `POST /admin/dispositivos/:id/rechazar` devuelve 200. 409 si no está `pendiente`.
- `POST /admin/usuarios/:id/desactivar` devuelve 200 `{ sesiones_revocadas }`. Revoca todas sus sesiones vivas.

- [ ] **Paso 1:** Agrega a `operador.jsonl`:
  1. Listar pendientes → 200 con el dispositivo de B y sin `huella`.
  2. Aprobarlo → 200.
  3. B pide código y verifica con el mismo dispositivo → 200 con token. Guarda `tokB`.
  4. Desactivar a B → 200 con `sesiones_revocadas` 1.
  5. `GET /operador/sesion` con `tokB` → 401 inmediato.
  6. Aprobar el mismo dispositivo otra vez → 409.
- [ ] **Paso 2:** Corre `bun run test:http`. Esperado: FALLA.
- [ ] **Paso 3:** Implementa.
- [ ] **Paso 4:** Documenta:
  - En `docs/api.md`, una sección "App del operador" con las rutas, los cuerpos, los errores nuevos (`codigo_invalido`, `sesion_invalida`, `sin_jornada`, `datos_invalidos`, si no existe ya) y el flujo de las 5 pantallas.
  - En `README.md`: los datos de ejemplo (operadores A y B, código `1234`, dispositivo demo), cómo sembrar en producción la primera vez (`curl -X POST $BASE_URL/admin/demo/sembrar -H "Authorization: Bearer $ADMIN_TOKEN"`), el cron diario y la advertencia de la plantilla de WhatsApp.
- [ ] **Paso 5:** Corre `bun run typecheck && bun run test && bun run build && bun run test:http`. Esperado: pasa.
- [ ] **Paso 6:** Commit `feat(operador): aprobación provisional de dispositivos, desactivación y documentación`.
