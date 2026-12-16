import type { ServerInfo } from "@disruptive/contracts";
import * as Effect from "effect/Effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import * as Layer from "effect/Layer";
import { tokenMatches } from "./auth.ts";
import type { VaultBridgeConfig } from "./github/auth.ts";
import { rpcHandlers, serveRpcConnection } from "./rpc.ts";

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
 * `GET /ws?token=`: checks the token (constant time) before the upgrade, then serves the RPC
 * contract (`AdeRpcGroup`, JSON) on the socket until it closes. Message contents are never logged.
 */
export const layerWsRoute = (options: {
  readonly token: string;
  readonly info: ServerInfo;
  readonly bridge?: VaultBridgeConfig | undefined;
}) =>
  Layer.unwrap(
    Effect.map(rpcHandlers(options.info, options.bridge), (handlers) =>
      HttpRouter.add(
        "GET",
        "/ws",
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          if (!tokenMatches(readToken(request), options.token)) {
            yield* Effect.logWarning("ws.rejected").pipe(Effect.annotateLogs({ reason: "invalid_token" }));
            return unauthorized();
          }
          yield* Effect.logInfo("ws.connected");
          const response = yield* serveRpcConnection(handlers);
          yield* Effect.logInfo("ws.disconnected");
          return response;
        }),
      ),
    ),
  );

export const layerRoutes = (options: {
  readonly token: string;
  readonly info: ServerInfo;
  readonly bridge?: VaultBridgeConfig | undefined;
}) => Layer.mergeAll(layerHealthRoute(options.info.version), layerWsRoute(options));
