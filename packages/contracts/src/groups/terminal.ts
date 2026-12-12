/**
 * `terminal` group: the PTY terminals of the bottom panel (spec m1/06). Terminals are global (not
 * tied to a thread), live only in the server's memory and are never persisted.
 */

import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";

import { NotAFolder, NotFound } from "../errors.ts";

/** Columns or rows of a terminal: an integer from 1 to 1000 (the server clamps out-of-range values). */
const Dimension = Schema.Int;

export const Terminal = Schema.Struct({
  id: Schema.String,
  /** Name of the `cwd` folder. Renaming the tab is a UI concern. */
  title: Schema.String,
  cwd: Schema.String,
  cols: Dimension,
  rows: Dimension,
  status: Schema.Literals(["running", "exited"]),
  /** Set once the shell ended: its exit code, or 128 + signal number. */
  exitCode: Schema.optionalKey(Schema.Int),
});
export type Terminal = typeof Terminal.Type;

/**
 * Recent output of a terminal (up to the last 256 KiB, cut at a line break when possible), sent once
 * per open terminal at the start of `terminal.subscribe`, before any live event. The UI writes it into
 * a fresh (or reset) surface to bring a reloaded tab back.
 */
export const TerminalSnapshotEvent = Schema.Struct({
  type: Schema.Literal("terminal.snapshot"),
  id: Schema.String,
  data: Schema.String,
});

export const TerminalOutputEvent = Schema.Struct({
  type: Schema.Literal("terminal.output"),
  id: Schema.String,
  /** Raw output (UTF-8 decoded, escape sequences included), batched every ~12 ms. */
  data: Schema.String,
});

export const TerminalExitedEvent = Schema.Struct({
  type: Schema.Literal("terminal.exited"),
  id: Schema.String,
  exitCode: Schema.Int,
});

export const TerminalEvent = Schema.Union([TerminalSnapshotEvent, TerminalOutputEvent, TerminalExitedEvent]);
export type TerminalEvent = typeof TerminalEvent.Type;

export const TerminalCreateRpc = Rpc.make("terminal.create", {
  payload: {
    /** Working folder. Wins over `threadId`. */
    cwd: Schema.optionalKey(Schema.String),
    /**
     * Without `cwd`: the terminal opens in this thread's workspace (its worktree, or the project
     * folder). `NotFound` when the thread does not exist. Without either, the user's home folder.
     */
    threadId: Schema.optionalKey(Schema.String),
    /** Initial size; defaults to 120x30. */
    cols: Schema.optionalKey(Dimension),
    rows: Schema.optionalKey(Dimension),
  },
  success: Terminal,
  error: Schema.Union([NotAFolder, NotFound]),
});

export const TerminalWriteRpc = Rpc.make("terminal.write", {
  payload: { id: Schema.String, data: Schema.String },
  success: Schema.Struct({}),
  error: NotFound,
});

export const TerminalResizeRpc = Rpc.make("terminal.resize", {
  payload: { id: Schema.String, cols: Dimension, rows: Dimension },
  success: Schema.Struct({}),
  error: NotFound,
});

export const TerminalCloseRpc = Rpc.make("terminal.close", {
  payload: { id: Schema.String },
  success: Schema.Struct({}),
  error: NotFound,
});

/** The open terminals (running or exited, not yet closed). Lets a reloaded UI find its tabs again. */
export const TerminalListRpc = Rpc.make("terminal.list", {
  payload: Schema.Struct({}),
  success: Schema.Array(Terminal),
});

/**
 * First one `terminal.snapshot` per open terminal (its recent output, from memory), then the live
 * output and exits of every terminal. Snapshot and live part are taken together: nothing is lost or
 * repeated between them. Not part of the persisted `events.subscribe` (no `seq`): terminal output is
 * high-volume and never stored on disk.
 */
export const TerminalSubscribeRpc = Rpc.make("terminal.subscribe", {
  payload: Schema.Struct({}),
  success: TerminalEvent,
  stream: true,
});

export const TerminalRpcs = RpcGroup.make(
  TerminalCreateRpc,
  TerminalWriteRpc,
  TerminalResizeRpc,
  TerminalCloseRpc,
  TerminalListRpc,
  TerminalSubscribeRpc,
);
