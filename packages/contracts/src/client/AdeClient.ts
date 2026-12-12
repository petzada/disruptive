/**
 * Framework-agnostic RPC client of the ade-server: one WebSocket at a time, automatic reconnection
 * with exponential backoff (capped at 5 s), and the connection state as a plain observable.
 *
 * Each socket is its own session (protocol + `RpcClient`), like T3's `RpcSession`: when it drops,
 * the session is torn down and a new one is dialed, resolving the endpoint again. That is how a new
 * `{port, token}` (the desktop shell restarted the server) gets applied. The token is never logged.
 */
import * as Data from "effect/Data";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Schedule from "effect/Schedule";
import * as Socket from "effect/socket/Socket";

import type { ServerInfo } from "../groups/server.ts";
import { ADE_RPC_PATH, type AdeRpcClient, AdeRpcGroup } from "../rpc.ts";
import { type BackoffOptions, backoffDelay } from "./backoff.ts";
import { makeObservable, type Observable } from "./observable.ts";

/** Where the server listens. `url` is the WebSocket URL without the token (`ws://127.0.0.1:<port>/ws`). */
export interface AdeEndpoint {
  readonly url: string;
  /** Secret. Goes only in the `?token=` of the dialed URL. */
  readonly token: string;
}

/** A fixed endpoint, or a function read again before every dial. */
export type AdeEndpointSource = AdeEndpoint | (() => AdeEndpoint | Promise<AdeEndpoint>);

export type ConnectionState = "connecting" | "open" | "reconnecting" | "closed";

export interface AdeClientOptions {
  readonly endpoint: AdeEndpointSource;
  readonly backoff?: BackoffOptions;
  /** Max time for the WebSocket handshake. Default 5 s. */
  readonly openTimeoutMs?: number;
  /** Idle time before the client pings. Default 5 s. */
  readonly pingIntervalMs?: number;
  /** Time without any frame from the server before the socket is dropped. Default 15 s. */
  readonly pingTimeoutMs?: number;
}

export class AdeClientClosedError extends Data.TaggedError("AdeClientClosed") {
  override get message(): string {
    return "the ADE client was closed";
  }
}

export interface AdeClient {
  /** `connecting` (first dial), `open`, `reconnecting` (after a drop or a failed dial), `closed`. */
  readonly state: Observable<ConnectionState>;
  /** The RPC client of the open session; waits while (re)connecting. */
  readonly client: Effect.Effect<AdeRpcClient, AdeClientClosedError>;
  /** Runs `f` with the RPC client of the open session, as a Promise. */
  readonly run: <A, E>(f: (client: AdeRpcClient) => Effect.Effect<A, E>) => Promise<A>;
  /** `server.info`. */
  readonly serverInfo: () => Promise<ServerInfo>;
  /** Replaces the endpoint and reconnects right away (the server restarted on a new port/token). */
  readonly setEndpoint: (endpoint: AdeEndpointSource) => void;
  /** Drops the socket and reconnects right away, with the backoff reset. */
  readonly reconnect: () => void;
  /** Closes the socket and stops reconnecting. Pending `client` waits fail with `AdeClientClosedError`. */
  readonly close: () => Promise<void>;
}

/** WebSocket URL with the token in `?token=`. */
export function endpointSocketUrl(endpoint: AdeEndpoint): string {
  const url = new URL(endpoint.url);
  url.searchParams.set("token", endpoint.token);
  return url.toString();
}

/** `{url, token}` of a server on `127.0.0.1:<port>`. */
export function localEndpoint(port: number, token: string): AdeEndpoint {
  return { url: `ws://127.0.0.1:${port}${ADE_RPC_PATH}`, token };
}

/** Splits a full URL (`ws://host:port/ws?token=...`, as in `VITE_ADE_URL`) into `{url, token}`. */
export function parseEndpointUrl(raw: string): AdeEndpoint {
  const url = new URL(raw);
  const token = url.searchParams.get("token");
  if (token === null || token === "") throw new Error("ADE URL without ?token=");
  url.searchParams.delete("token");
  return { url: url.toString(), token };
}

const DEFAULT_OPEN_TIMEOUT_MS = 5000;
const DEFAULT_PING_INTERVAL_MS = 5000;
const DEFAULT_PING_TIMEOUT_MS = 15000;

export function createAdeClient(options: AdeClientOptions): AdeClient {
  const state = makeObservable<ConnectionState>("connecting");
  let source = options.endpoint;
  let closed = false;
  // Completed with the client of the open session; replaced when that session ends.
  let ready = Deferred.makeUnsafe<AdeRpcClient, AdeClientClosedError>();
  // Completed to drop the current session (or skip the backoff wait) and dial again now.
  let kick = Deferred.makeUnsafe<void>();

  const resolveEndpoint = Effect.tryPromise(async () => {
    const current = source;
    return typeof current === "function" ? await current() : current;
  });

  /** One socket: resolves `true` if it opened (and has since dropped or been kicked), `false` if it never opened. */
  const session = (endpoint: AdeEndpoint, kicked: Deferred.Deferred<void>) =>
    Effect.scoped(
      Effect.gen(function* () {
        const connected = yield* Deferred.make<void>();
        const disconnected = yield* Deferred.make<void>();
        const hooks = RpcClient.ConnectionHooks.of({
          onConnect: Deferred.succeed(connected, undefined).pipe(Effect.asVoid),
          onDisconnect: Deferred.succeed(disconnected, undefined).pipe(Effect.asVoid),
        });
        const layerProtocol = RpcClient.layerProtocolSocket({
          pingInterval: options.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS,
          pingTimeout: options.pingTimeoutMs ?? DEFAULT_PING_TIMEOUT_MS,
          // The session loop below owns reconnection, so a dropped socket ends this session.
          retryTransientErrors: false,
          retryPolicy: Schedule.recurs(0),
        }).pipe(
          Layer.provide(
            Layer.mergeAll(
              Socket.layerWebSocket(endpointSocketUrl(endpoint), {
                openTimeout: options.openTimeoutMs ?? DEFAULT_OPEN_TIMEOUT_MS,
              }).pipe(Layer.provide(Socket.layerWebSocketConstructorGlobal)),
              RpcSerialization.layerJson,
              Layer.succeed(RpcClient.ConnectionHooks, hooks),
            ),
          ),
        );
        const context = yield* Layer.build(layerProtocol);
        const client = yield* RpcClient.make(AdeRpcGroup).pipe(Effect.provide(context));

        const opened = yield* Effect.raceAllFirst([
          Deferred.await(connected).pipe(Effect.as(true)),
          Deferred.await(disconnected).pipe(Effect.as(false)),
          Deferred.await(kicked).pipe(Effect.as(false)),
        ]);
        if (!opened) return false;

        state.set("open");
        yield* Deferred.succeed(ready, client);
        yield* Effect.raceFirst(Deferred.await(disconnected), Deferred.await(kicked));
        return true;
      }),
    );

  const loop = Effect.gen(function* () {
    let attempt = 0;
    let everOpened = false;
    for (;;) {
      if (Deferred.isDoneUnsafe(kick)) {
        kick = Deferred.makeUnsafe<void>();
        attempt = 0;
      }
      const kicked = kick;
      state.set(everOpened || attempt > 0 ? "reconnecting" : "connecting");

      const endpoint = yield* Effect.option(resolveEndpoint);
      const opened = Option.isSome(endpoint) ? yield* session(endpoint.value, kicked) : false;
      if (Deferred.isDoneUnsafe(ready)) ready = Deferred.makeUnsafe();
      if (opened) {
        everOpened = true;
        attempt = 0;
      }
      if (Deferred.isDoneUnsafe(kicked)) continue;

      state.set("reconnecting");
      yield* Effect.raceFirst(Effect.sleep(backoffDelay(attempt, options.backoff)), Deferred.await(kick));
      attempt += 1;
    }
  });

  const fiber = Effect.runFork(loop);

  const client: AdeClient["client"] = Effect.suspend(() =>
    closed ? Effect.fail(new AdeClientClosedError()) : Deferred.await(ready),
  );

  const run: AdeClient["run"] = (f) => Effect.runPromise(Effect.flatMap(client, f));

  const kickNow = () => {
    if (!closed) Deferred.doneUnsafe(kick, Effect.void);
  };

  return {
    state,
    client,
    run,
    serverInfo: () => run((rpc) => rpc["server.info"]({})),
    setEndpoint: (endpoint) => {
      source = endpoint;
      kickNow();
    },
    reconnect: kickNow,
    close: async () => {
      if (closed) return;
      closed = true;
      await Effect.runPromise(Fiber.interrupt(fiber));
      Deferred.doneUnsafe(ready, Effect.fail(new AdeClientClosedError()));
      state.set("closed");
    },
  };
}
