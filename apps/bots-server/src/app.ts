import { Hono } from "hono";

export interface AppDeps {
  /** Verdadeiro só depois das migrações e com o banco saudável. */
  isReady: () => Promise<boolean>;
}

export type ErrorCode = "not_found" | "unavailable";

const STATUS: Record<ErrorCode, 404 | 503> = { not_found: 404, unavailable: 503 };

/** App HTTP do ingresso privado. Por enquanto só `/healthz`; as rotas de `/api/v1` chegam nas próximas issues. */
export function createApp(deps: AppDeps): Hono {
  const app = new Hono();

  app.use(async (c, next) => {
    await next();
    c.header("Cache-Control", "no-store");
    c.header("X-Content-Type-Options", "nosniff");
  });

  app.get("/healthz", async (c) => {
    const ready = await deps.isReady().catch(() => false);
    return c.json({ ready }, ready ? 200 : 503);
  });

  const fail = (code: ErrorCode) => ({ error: { code, requestId: crypto.randomUUID() } });
  app.notFound((c) => c.json(fail("not_found"), STATUS.not_found));
  app.onError((_err, c) => c.json(fail("unavailable"), STATUS.unavailable));

  return app;
}
