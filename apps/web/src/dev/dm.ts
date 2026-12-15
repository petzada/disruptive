import type { ConversationMessage, RunView } from "@disruptive/contracts";
import type { I18n } from "@disruptive/i18n";
import { createBotsApi } from "../lib/bots/api.ts";
import { createConversation } from "../lib/bots/conversation.ts";

export const dmCases = [
  "emptyState",
  "loading",
  "error",
  "streaming",
  "queue",
  "parallel",
  "offline",
  "interrupted",
  "waiting",
] as const;
export function galleryConversation(key: (typeof dmCases)[number], i18n: I18n) {
  const api = createBotsApi(async () => {
    throw { code: "unavailable" };
  });
  const messages: ConversationMessage[] = [];
  const runs: RunView[] = [];
  const add = (id: string, state: RunView["state"], text: string) => {
    const base = { runId: id, conversationId: "dm", createdAt: "2026-12-03T14:30:00Z" };
    runs.push({ id, conversationId: "dm", sessionId: id, state, lastSeq: 1 });
    messages.push({ ...base, id, role: "owner", text });
    if (state !== "queued")
      messages.push({
        ...base,
        id: `${id}-bot`,
        role: "bot",
        text: i18n.t(state === "waiting" ? "bots.dm.sampleQuestion" : "bots.dm.sampleReply"),
      });
  };
  if (!["emptyState", "loading", "error", "offline"].includes(key))
    add("a", key === "interrupted" || key === "waiting" ? key : "running", i18n.t("bots.dm.sampleTask"));
  if (key === "queue" || key === "parallel")
    add("b", key === "queue" ? "queued" : "running", i18n.t("bots.dm.sampleOther"));
  return createConversation("bot", api, () => key !== "offline", {
    status: key === "loading" || key === "error" ? key : "ready",
    messages,
    runs,
    draft: key === "offline" ? i18n.t("bots.dm.sampleTask") : "",
    cards:
      key === "waiting"
        ? [
            { id: "1", type: "proposal.changed", runId: "a", state: "pending" },
            { id: "2", type: "approval.changed", runId: "a", state: "pending" },
          ]
        : [],
  });
}
