import {
  type AuditIntegrity,
  type AuditItem,
  decodeAuditIntegrity,
  decodeAuditList,
  decodeUsageList,
  type UsageItem,
  type UsageTotals,
} from "@disruptive/contracts";
import { createStore } from "solid-js";
import type { BotsApiTransport } from "../lib/bots/api.ts";

export type Report = "usage" | "audit";

export function period(days: number, today = new Date()) {
  const end = new Date(today);
  end.setHours(0, 0, 0, 0);
  end.setDate(end.getDate() + 1);
  const start = new Date(end);
  start.setDate(start.getDate() - days);
  return { from: start.toISOString(), to: end.toISOString() };
}

interface HistoryState {
  busy: boolean;
  failed: boolean;
  usage: readonly UsageItem[];
  totals?: UsageTotals;
  events: readonly AuditItem[];
  chain?: AuditIntegrity;
  chainFailed: boolean;
  next: string | null;
  selected?: AuditItem;
}

export function createHistory(report: Report, send: BotsApiTransport | undefined) {
  const [state, update] = createStore<HistoryState>({
    busy: true,
    failed: false,
    usage: [],
    events: [],
    chainFailed: false,
    next: null,
  });
  let generation = 0;
  let query = "";
  async function read(path: string) {
    const response = await send?.({ method: "GET", path });
    if (response?.status !== 200) throw new Error();
    return response.body;
  }
  async function verify(id: number) {
    try {
      const chain = decodeAuditIntegrity(await read("/audit/integrity"));
      if (id === generation)
        update((d) => {
          d.chain = chain;
        });
    } catch {
      if (id === generation)
        update((d) => {
          d.chainFailed = true;
        });
    }
  }
  async function load(after: string | null) {
    const id = generation;
    update((d) => {
      d.busy = true;
      d.failed = false;
      if (!after) {
        d.next = null;
        d.usage = [];
        d.events = [];
        delete d.selected;
        delete d.totals;
        delete d.chain;
        d.chainFailed = false;
      }
    });
    if (report === "audit" && !after) void verify(id);
    try {
      const body = await read(`/${report}?limit=50${query}${after ? `&after=${after}` : ""}`);
      if (id !== generation) return;
      if (report === "usage") {
        const page = decodeUsageList(body);
        update((d) => {
          d.usage = [...d.usage, ...page.items];
          d.totals = page.totals;
          d.next = page.nextCursor;
        });
      } else {
        const page = decodeAuditList(body);
        update((d) => {
          d.events = [...d.events, ...page.items];
          d.next = page.nextCursor;
        });
      }
    } catch {
      if (id === generation)
        update((d) => {
          d.failed = true;
        });
    } finally {
      if (id === generation)
        update((d) => {
          d.busy = false;
        });
    }
  }
  function refresh(filters: Record<string, string>) {
    generation++;
    // The bridge accepts literal ISO timestamps and encodes each validated pair itself.
    query = "";
    for (const [key, value] of Object.entries(filters)) {
      if (value) query += `&${key}=${value}`;
    }
    return load(null);
  }
  return {
    state,
    refresh,
    more: () => {
      if (!state.busy && state.next) return load(state.next);
    },
    select: (item?: AuditItem) =>
      update((d) => {
        if (item) d.selected = item;
        else delete d.selected;
      }),
    dispose: () => {
      generation++;
    },
  };
}
