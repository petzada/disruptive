/**
 * Gateway de WhatsApp simulado, para testes (spec M4-03 [4.3.2] §Testes 5). Porte do `createFakeWhatsAppGateway` de
 * `D/packages/adapters/src/whatsapp.ts` (DougBot v0.8.38, AGPL-3.0), reduzido à interface do disruptive.
 *
 * Não fala com rede nem com o WhatsApp: guarda as instâncias e as mensagens enviadas em memória, registra cada
 * chamada (sem a chave, só se ela bateu) e monta eventos no formato do webhook do WhatsMiau, para os testes passarem
 * pelo mesmo leitor (`parseWhatsMiauEvent`) que a produção.
 */
import {
  bareJid,
  type WhatsAppConnection,
  type WhatsAppGateway,
  WhatsAppGatewayError,
  type WhatsAppGatewayErrorCode,
  type WhatsAppInboundMessage,
} from "./types.ts";
import { parseWhatsMiauEvent } from "./whatsmiau.ts";

export type FakeWhatsAppCall =
  | { op: "create"; instanceId: string; webhookUrl: string }
  | { op: "connect"; instanceId: string; phone?: string }
  | { op: "status"; instanceId: string }
  | { op: "webhook"; instanceId: string; webhookUrl: string }
  | { op: "logout"; instanceId: string }
  | { op: "delete"; instanceId: string }
  | { op: "send"; instanceId: string; to: string; text: string }
  | { op: "get"; instanceId: string; chatJid: string; id: string }
  | { op: "typing"; instanceId: string; to: string; ms: number }
  | { op: "participants"; instanceId: string; groupJid: string };

interface FakeInstance {
  webhookUrl: string;
  state: WhatsAppConnection;
  qrSeq: number;
}

export interface FakeWhatsAppGateway extends WhatsAppGateway {
  readonly calls: FakeWhatsAppCall[];
  readonly instances: Map<string, FakeInstance>;
  /** Mensagens que o "celular" tem, por id: o que `getMessage` confirma. */
  readonly phone: Map<string, WhatsAppInboundMessage>;
  /** Participantes de cada grupo (por JID); grupo ausente responde `null`. */
  readonly groups: Map<string, string[]>;
  /** A próxima chamada falha com este código, uma vez. */
  failNext: WhatsAppGatewayErrorCode | null;
  /** A chave aceita; outra responde `unauthorized`. */
  apiKey: string;
  /** Prefixo do QR simulado (o teste procura o valor em logs, banco e respostas). */
  qrPrefix: string;
  /** Simula o celular lendo o QR: a instância fica `connected`. */
  pair(instanceId: string): void;
  /** Eventos no formato do webhook do WhatsMiau. */
  readonly payload: {
    message(instanceId: string, message: Partial<WhatsAppInboundMessage> & { id: string; chatJid: string }): unknown;
    history(
      instanceId: string,
      messages: readonly (Partial<WhatsAppInboundMessage> & { id: string; chatJid: string })[],
      done: boolean,
    ): unknown;
    connection(
      instanceId: string,
      state: "open" | "connecting" | "close",
      extra?: { wuid?: string; statusReason?: number },
    ): unknown;
  };
}

function wook(message: Partial<WhatsAppInboundMessage> & { id: string; chatJid: string }) {
  const kind = message.kind ?? "text";
  const text = message.text ?? "";
  const raw =
    kind === "text"
      ? { conversation: text }
      : kind === "other"
        ? { locationMessage: {} }
        : { [`${kind}Message`]: { caption: text } };
  return {
    key: {
      id: message.id,
      remoteJid: message.chatJid,
      fromMe: message.fromMe ?? false,
      ...(message.senderJid ? { participant: message.senderJid } : {}),
    },
    pushName: message.senderName ?? "",
    message: raw,
    messageTimestamp: Math.floor((message.sentAt ?? new Date()).getTime() / 1000),
  };
}

export function createFakeWhatsAppGateway(options: { apiKey?: string } = {}): FakeWhatsAppGateway {
  let sent = 0;
  const fake = {
    name: "fake",
    calls: [] as FakeWhatsAppCall[],
    instances: new Map<string, FakeInstance>(),
    phone: new Map<string, WhatsAppInboundMessage>(),
    groups: new Map<string, string[]>(),
    failNext: null as WhatsAppGatewayErrorCode | null,
    apiKey: options.apiKey ?? "chave-falsa",
    qrPrefix: "QRFALSO",
  };
  const guard = (apiKey: string) => {
    if (fake.failNext) {
      const code = fake.failNext;
      fake.failNext = null;
      throw new WhatsAppGatewayError(code);
    }
    if (apiKey !== fake.apiKey) throw new WhatsAppGatewayError("unauthorized");
  };
  const instance = (instanceId: string) => {
    const found = fake.instances.get(instanceId);
    if (!found) throw new WhatsAppGatewayError("not_found");
    return found;
  };

  const gateway: FakeWhatsAppGateway = Object.assign(fake, {
    async createInstance(apiKey: string, input: { instanceId: string; webhookUrl: string }) {
      guard(apiKey);
      if (fake.instances.has(input.instanceId)) throw new WhatsAppGatewayError("conflict");
      fake.calls.push({ op: "create", instanceId: input.instanceId, webhookUrl: input.webhookUrl });
      fake.instances.set(input.instanceId, { webhookUrl: input.webhookUrl, state: "pending_qr", qrSeq: 0 });
      return { instanceId: input.instanceId };
    },
    async connect(apiKey: string, instanceId: string, input?: { phone?: string }) {
      guard(apiKey);
      const found = instance(instanceId);
      fake.calls.push({ op: "connect", instanceId, ...(input?.phone ? { phone: input.phone } : {}) });
      if (found.state === "connected") return { connected: true };
      if (found.state === "logged_out") found.state = "pending_qr";
      found.qrSeq += 1;
      if (input?.phone) return { connected: false, pairingCode: `PAR${String(found.qrSeq).padStart(5, "0")}` };
      return { connected: false, qr: `data:image/png;base64,${fake.qrPrefix}${found.qrSeq}` };
    },
    async status(apiKey: string, instanceId: string) {
      guard(apiKey);
      fake.calls.push({ op: "status", instanceId });
      return instance(instanceId).state;
    },
    async setWebhook(apiKey: string, instanceId: string, webhookUrl: string) {
      guard(apiKey);
      instance(instanceId).webhookUrl = webhookUrl;
      fake.calls.push({ op: "webhook", instanceId, webhookUrl });
    },
    async logout(apiKey: string, instanceId: string) {
      guard(apiKey);
      instance(instanceId).state = "logged_out";
      fake.calls.push({ op: "logout", instanceId });
    },
    async deleteInstance(apiKey: string, instanceId: string) {
      guard(apiKey);
      fake.instances.delete(instanceId);
      fake.calls.push({ op: "delete", instanceId });
    },
    async sendText(apiKey: string, instanceId: string, input: { to: string; text: string }) {
      guard(apiKey);
      if (instance(instanceId).state !== "connected") throw new WhatsAppGatewayError("conflict");
      fake.calls.push({ op: "send", instanceId, to: input.to, text: input.text });
      const id = `SENT${++sent}`;
      const at = new Date();
      fake.phone.set(id, {
        id,
        chatJid: bareJid(input.to),
        fromMe: true,
        senderJid: null,
        senderName: "",
        kind: "text",
        text: input.text,
        sentAt: at,
      });
      return { id, at };
    },
    async getMessage(apiKey: string, instanceId: string, input: { chatJid: string; id: string; fromMe: boolean }) {
      guard(apiKey);
      instance(instanceId);
      fake.calls.push({ op: "get", instanceId, chatJid: input.chatJid, id: input.id });
      const found = fake.phone.get(input.id);
      if (!found || found.chatJid !== bareJid(input.chatJid) || found.fromMe !== input.fromMe) return null;
      return found;
    },
    async sendTyping(apiKey: string, instanceId: string, input: { to: string; ms: number }) {
      // "Digitando" não consome `failNext`: a falha simulada é do envio em si.
      if (apiKey !== fake.apiKey) throw new WhatsAppGatewayError("unauthorized");
      instance(instanceId);
      fake.calls.push({ op: "typing", instanceId, to: input.to, ms: input.ms });
    },
    async groupParticipants(apiKey: string, instanceId: string, groupJid: string) {
      guard(apiKey);
      instance(instanceId);
      fake.calls.push({ op: "participants", instanceId, groupJid });
      const found = fake.groups.get(groupJid);
      return found ? [...found] : null;
    },
    parseEvent: parseWhatsMiauEvent,
    pair(instanceId: string) {
      instance(instanceId).state = "connected";
    },
    payload: {
      message: (instanceId: string, message: Partial<WhatsAppInboundMessage> & { id: string; chatJid: string }) => ({
        event: "messages.upsert",
        instance: instanceId,
        data: wook(message),
      }),
      history: (
        instanceId: string,
        messages: readonly (Partial<WhatsAppInboundMessage> & { id: string; chatJid: string })[],
        done: boolean,
      ) => ({ event: "messages.set", instance: instanceId, isLatest: done, data: messages.map(wook) }),
      connection: (
        instanceId: string,
        state: "open" | "connecting" | "close",
        extra: { wuid?: string; statusReason?: number } = {},
      ) => ({ event: "connection.update", instance: instanceId, data: { instance: instanceId, state, ...extra } }),
    },
  });
  return gateway;
}
