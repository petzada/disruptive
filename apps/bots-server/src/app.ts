import { Hono } from "hono";
import { type AuthDeps, type AuthEnv, createAuthRoutes } from "./auth/routes.ts";
import { fail } from "./http.ts";

export interface AppDeps {
  /** Verdadeiro só depois das migrações e com o banco saudável. */
  isReady: () => Promise<boolean>;
  /** Login e logout do dono em `/api/v1/session`. Sem isso, só `/healthz` existe. */
  auth?: AuthDeps;
}

/** App HTTP do ingresso privado: `/healthz` e as rotas de `/api/v1`. */
export function createApp(deps: AppDeps): Hono<AuthEnv> {
  const app = new Hono<AuthEnv>();

  app.use(async (c, next) => {
    await next();
    c.header("Cache-Control", "no-store");
    c.header("X-Content-Type-Options", "nosniff");
  });

  app.get("/healthz", async (c) => {
    const ready = await deps.isReady().catch(() => false);
    return c.json({ ready }, ready ? 200 : 503);
  });

  if (deps.auth !== undefined) app.route("/api/v1", createAuthRoutes(deps.auth));

  app.notFound((c) => fail(c, "not_found"));
  app.onError((_err, c) => fail(c, "unavailable"));

  return app;
}
