```txt
npm install
npm run dev
```

```txt
npm run deploy
```

Bindings are declared in `cloudflare.config.ts`. To generate the `Env` type from it, run:

```txt
npm run typecheck
```

Then pass `Env` as the generic when instantiating `Hono`:

```ts
// src/index.ts
const app = new Hono<{ Bindings: Env }>()
```

## Verídia

Worker `veridia`: API de transparencia sobre Hono y Cloudflare Workers.

- Bindings (D1, KV, R2, rate limit, correo, secretos) en `cloudflare.config.ts`.
- Secretos locales: copiar `.dev.vars.example` a `.dev.vars`.
- `bun run typecheck` genera el tipo `Env`; `bun run test` corre vitest.
- `bun run test:http` reinicia el estado local y ejecuta los escenarios `test/http/*.jsonl` con `hono batch`.
