import { I18nProvider } from "@disruptive/i18n";
import { render } from "@solidjs/web";
import { For } from "solid-js";
import type { BotsApiTransport } from "../lib/bots/api.ts";
import { memoryStore } from "../lib/prefs/storage.ts";
import { createUiMode, UI_MODE_STORAGE_KEY, UiModeProvider } from "../lib/prefs/uiMode.ts";
import { HistorySection } from "../settings/HistorySection.tsx";
import "../settings/settings.css";

const cases = ["ready", "empty", "unavailable", "loading", "invalid"] as const;
export function sample(kind: (typeof cases)[number]): BotsApiTransport {
  return async ({ path }) => {
    if (kind === "loading") return new Promise(() => {});
    if (kind === "unavailable") throw new Error();
    const empty = kind === "empty";
    const checked = empty ? 0 : 2;
    const second = path.includes("after=page_2");
    const nextCursor = second || empty ? null : "page_2";
    const botId = "00000000-0000-4000-8000-000000000001";
    if (path === "/audit/integrity")
      return {
        status: 200,
        body: {
          ok: kind !== "invalid",
          checked,
          headSeq: checked,
          verifiedThrough: kind === "invalid" ? 1 : checked,
          ...(kind === "invalid" ? { firstInvalidSeq: 2, reason: "hash" } : {}),
        },
      };
    if (path.startsWith("/audit"))
      return {
        status: 200,
        body: {
          items: empty
            ? []
            : [
                {
                  id: second ? "evt-1" : "evt-2",
                  seq: second ? 1 : 2,
                  actorType: "bot",
                  actorId: "bot:1",
                  botId,
                  action: "secret.read",
                  target: "vault",
                  purpose: "api.access",
                  result: "blocked",
                  createdAt: "2026-12-15T15:00:00Z",
                  hash: "abc",
                  previousHash: "def",
                },
              ],
          nextCursor,
        },
      };
    const costs = empty
      ? []
      : [
          { amount: "0", currency: "BRL" },
          { amount: "12.345678", currency: "USD" },
        ];
    const tokens = { inputTokens: 1234, outputTokens: 300 };
    return {
      status: 200,
      body: {
        items: empty
          ? []
          : second
            ? [{ botId, model: "beta", ...tokens, amount: null, currency: null }]
            : costs.map((cost) => ({ botId, model: "alpha", ...tokens, ...cost })),
        totals: {
          byCurrency: costs,
          byBot: empty ? [] : [{ botId, costs, inputTokens: 3702, outputTokens: 900, hasUnknownCost: true }],
          hasUnknownCost: !empty,
        },
        nextCursor,
      },
    };
  };
}
export function mount(root: HTMLElement) {
  return render(
    () => (
      <I18nProvider locale="pt-BR">
        {/* Avançado: a galeria mostra todos os detalhes do registro. */}
        <UiModeProvider controller={createUiMode({ store: memoryStore({ [UI_MODE_STORAGE_KEY]: "advanced" }) })}>
          <div class="history-gallery">
            <For each={["light", "dark"]}>
              {(theme) => (
                <For each={cases}>
                  {(kind) => (
                    <For each={kind === "invalid" ? (["audit"] as const) : (["usage", "audit"] as const)}>
                      {(report) => (
                        <article data-theme={theme} data-state={kind} data-report={report}>
                          <div class="set-col">
                            <HistorySection report={report} send={sample(kind)} />
                          </div>
                        </article>
                      )}
                    </For>
                  )}
                </For>
              )}
            </For>
          </div>
        </UiModeProvider>
      </I18nProvider>
    ),
    root,
  );
}
