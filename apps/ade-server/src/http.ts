import * as Effect from "effect/Effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Socket from "effect/socket/Socket";

import { tokenMatches } from "./auth.ts";
import { withSocketHeartbeat } from "./socketHeartbeat.ts";

/** `GET /health`: no auth. Polled by the Tauri shell before handing `{port, token}` to the UI. */
export const layerHealthRoute = (version: string) =>
  HttpRouter.add("GET", "/health", HttpServerResponse.jsonUnsafe({ ok: true, version }));

const unauthorized = () => HttpServerResponse.jsonUnsafe({ ok: false, error: "unauthorized" }, { status: 401 });

/** Reads `?token=` from the request URL. The URL itself is never logged. */
const readToken = (request: HttpServerRequest.HttpServerRequest): string | null => {
  try {
    return new URL(request.url, "http://127.0.0.1").searchParams.get("token");
  } catch {
    return null;
  }
};

/**
 * Placeholder connection handler: echoes text frames back.
 *
 * Plug point for 0.4.3: replace this with `RpcServer.makeProtocolWithHttpEffectWebsocket` +
 * `RpcServer.make(<RpcGroup from packages/contracts>)`, as T3's `ws.ts` does, keeping the token
 * check in `layerWsRoute` in front of it. Message contents are never logged.
 */
export const echoConnection = (socket: Socket.Socket): Effect.Effect<void> =>
  Effect.scoped(
    Effect.gen(function* () {
      const writer = yield* socket.writer;
      const pull = yield* Socket.readerString(socket);
      for (;;) {
        const chunks = yield* pull;
        for (const chunk of chunks) yield* writer.write(chunk);
      }
    }),
  ).pipe(Effect.catch(() => Effect.void));

/** `GET /ws?token=`: checks the token (constant time) and upgrades to a WebSocket. */
export const layerWsRoute = (token: string) =>
  HttpRouter.add(
    "GET",
    "/ws",
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      if (!tokenMatches(readToken(request), token)) {
        yield* Effect.logWarning("ws.rejected").pipe(Effect.annotateLogs({ reason: "invalid_token" }));
        return unauthorized();
      }
      const socket = withSocketHeartbeat(yield* request.upgrade);
      yield* Effect.logInfo("ws.connected");
      yield* echoConnection(socket);
      yield* Effect.logInfo("ws.disconnected");
      return HttpServerResponse.empty();
    }),
  );

export const layerRoutes = (options: { readonly version: string; readonly token: string }) =>
  Layer.mergeAll(layerHealthRoute(options.version), layerWsRoute(options.token));
