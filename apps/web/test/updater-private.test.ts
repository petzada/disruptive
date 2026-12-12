import { describe, expect, test } from "bun:test";
import { DesktopCommand, type UpdateMetadata } from "@disruptive/desktop";

import { createUpdater, type UpdateDownloadEvent, type UpdaterPort } from "../src/lib/updater/machine.ts";
import { type ChannelFactory, checkPrivate, type Invoke, privateUpdaterEnabled } from "../src/lib/updater/private.ts";

type Call = { readonly command: string; readonly args: Record<string, unknown> | undefined };

/** The desktop shell in memory: answers each command and records the calls. */
function fakeShell(
  options: {
    readonly private?: boolean | Error;
    readonly metadata?: UpdateMetadata | null;
    readonly checkError?: string;
    readonly downloadError?: string;
    readonly events?: ReadonlyArray<UpdateDownloadEvent>;
  } = {},
) {
  const calls: Call[] = [];
  const invoke: Invoke = async <T>(command: string, args?: Record<string, unknown>): Promise<T> => {
    calls.push({ command, args });
    switch (command) {
      case DesktopCommand.updaterEnabled:
        return true as T;
      case DesktopCommand.updaterPrivate:
        if (options.private instanceof Error) throw options.private;
        return (options.private ?? true) as T;
      case DesktopCommand.updaterCheck:
        if (options.checkError !== undefined) throw options.checkError;
        return (options.metadata === undefined ? null : options.metadata) as T;
      case DesktopCommand.updaterDownload: {
        if (options.downloadError !== undefined) throw options.downloadError;
        const channel = args?.onEvent as FakeChannel;
        for (const event of options.events ?? []) channel.onmessage(event);
        return undefined as T;
      }
      case DesktopCommand.updaterInstall:
      case DesktopCommand.updaterClose:
        return undefined as T;
      default:
        throw new Error(`unexpected command ${command}`);
    }
  };
  const channel: ChannelFactory = (onMessage) => new FakeChannel(onMessage);
  return { invoke, channel, calls, commands: () => calls.map((call) => call.command) };
}

class FakeChannel {
  constructor(readonly onmessage: (event: UpdateDownloadEvent) => void) {}
}

const METADATA: UpdateMetadata = {
  version: "0.5.0",
  currentVersion: "0.4.2",
  date: "2026-12-12T10:00:00Z",
  body: "Novidades",
};

/** The same wiring as `tauriUpdaterPort()`, over the fake shell. */
function portOver(shell: ReturnType<typeof fakeShell>): UpdaterPort {
  return {
    enabled: async () => (await shell.invoke<boolean>(DesktopCommand.updaterEnabled)) === true,
    async check() {
      if (!(await privateUpdaterEnabled(shell.invoke))) throw new Error("plugin path");
      return checkPrivate(shell.invoke, shell.channel);
    },
  };
}

describe("updater over the private repository", () => {
  test("the shell says whether it carries the token; an old shell without the command does not", async () => {
    expect(await privateUpdaterEnabled(fakeShell({ private: true }).invoke)).toBe(true);
    expect(await privateUpdaterEnabled(fakeShell({ private: false }).invoke)).toBe(false);
    expect(await privateUpdaterEnabled(fakeShell({ private: new Error("unknown command") }).invoke)).toBe(false);
  });

  test("up to date: null, and nothing else is called", async () => {
    const shell = fakeShell({ metadata: null });
    expect(await checkPrivate(shell.invoke, shell.channel)).toBeNull();
    expect(shell.commands()).toEqual([DesktopCommand.updaterCheck]);
  });

  test("an update: the shell's metadata as an update handle", async () => {
    const shell = fakeShell({ metadata: { ...METADATA, date: null, body: null } });
    const handle = await checkPrivate(shell.invoke, shell.channel);
    expect(handle?.version).toBe("0.5.0");
    expect(handle?.currentVersion).toBe("0.4.2");
    expect(handle?.date).toBeUndefined();
    expect(handle?.body).toBeUndefined();
  });

  test("download streams the shell's events through the channel; install and close call the shell", async () => {
    const events: UpdateDownloadEvent[] = [
      { event: "Started", data: { contentLength: 100 } },
      { event: "Progress", data: { chunkLength: 100 } },
      { event: "Finished" },
    ];
    const shell = fakeShell({ metadata: METADATA, events });
    const handle = await checkPrivate(shell.invoke, shell.channel);
    const seen: UpdateDownloadEvent[] = [];
    await handle?.download((event) => seen.push(event));
    expect(seen).toEqual(events);
    const download = shell.calls.find((call) => call.command === DesktopCommand.updaterDownload);
    expect(download?.args?.onEvent).toBeInstanceOf(FakeChannel);
    await handle?.install();
    await handle?.close();
    expect(shell.commands()).toEqual([
      DesktopCommand.updaterCheck,
      DesktopCommand.updaterDownload,
      DesktopCommand.updaterInstall,
      DesktopCommand.updaterClose,
    ]);
  });

  test("the state machine over the shell: checks, downloads with progress, installs", async () => {
    const shell = fakeShell({
      metadata: METADATA,
      events: [
        { event: "Started", data: { contentLength: 100 } },
        { event: "Progress", data: { chunkLength: 60 } },
        { event: "Progress", data: { chunkLength: 40 } },
        { event: "Finished" },
      ],
    });
    const updater = createUpdater(portOver(shell));
    const kinds: string[] = [];
    updater.subscribe((state) => kinds.push(state.kind));
    await updater.check();
    expect(updater.state()).toEqual({ kind: "ready", version: "0.5.0", notes: "Novidades" });
    expect(kinds).toEqual([
      "checking",
      "available",
      "downloading",
      "downloading",
      "downloading",
      "downloading",
      "downloading",
      "ready",
    ]);
    await updater.restart();
    expect(updater.state()).toEqual({ kind: "installing", version: "0.5.0" });
    expect(shell.commands()).toContain(DesktopCommand.updaterInstall);
    // The token never crosses: no command gets anything but the download channel.
    expect(shell.calls.filter((call) => call.args !== undefined).map((call) => Object.keys(call.args ?? {}))).toEqual([
      ["onEvent"],
    ]);
  });

  test("the shell's errors become the machine's errors, one line", async () => {
    const checkFails = createUpdater(
      portOver(fakeShell({ checkError: "o GitHub recusou o token do updater (HTTP 401)\nmais" })),
    );
    await checkFails.check();
    expect(checkFails.state()).toEqual({
      kind: "error",
      step: "check",
      message: "o GitHub recusou o token do updater (HTTP 401)",
    });

    const shell = fakeShell({ metadata: METADATA, downloadError: "Download request failed with status: 404" });
    const downloadFails = createUpdater(portOver(shell));
    await downloadFails.check();
    expect(downloadFails.state()).toEqual({
      kind: "error",
      step: "download",
      message: "Download request failed with status: 404",
    });
    expect(shell.commands()).toContain(DesktopCommand.updaterClose);
  });
});
