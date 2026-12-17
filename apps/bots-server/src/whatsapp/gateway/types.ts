/**
 * Interface do gateway de WhatsApp (spec M4-03 [4.3.2]; ADR 0007).
 *
 * Portada e reduzida de `D/packages/adapters/src/whatsapp.ts` (DougBot v0.8.38, AGPL-3.0): ficam só instância,
 * conexão (QR ou código), status, logout, apagar a instância, trocar o webhook, enviar texto e consultar mensagem.
 * Não há `markRead` de propósito: a leitura dos bots nunca envia confirmação de leitura. Mídia, reações, presença e
 * grupos ficam fora do M4.
 *
 * A chave do gateway chega a cada chamada, lida do Vault sob bloqueio pelo chamador: a implementação nunca a guarda.
 * Tudo que o gateway devolve (nomes, textos) é conteúdo externo e não confiável.
 */

/** Endereço de uma conversa ou pessoa (`5511999999999@s.whatsapp.net`, `…@g.us` para grupo). */
export type WhatsAppJid = string;

export type WhatsAppMessageKind = "text" | "image" | "audio" | "video" | "document" | "sticker" | "other";

/** Uma mensagem como o gateway a conta, de quem quer que seja. Texto e nome são não confiáveis. */
export interface WhatsAppInboundMessage {
  /** Id do próprio WhatsApp; a mesma mensagem nunca tem dois. */
  readonly id: string;
  readonly chatJid: WhatsAppJid;
  readonly fromMe: boolean;
  readonly senderJid: WhatsAppJid | null;
  /** Nome que o celular do remetente informa; vazio quando não veio. */
  readonly senderName: string;
  readonly kind: WhatsAppMessageKind;
  /** Texto ou legenda; mídia sem legenda vem vazia (a UI mostra "[imagem]" etc.). */
  readonly text: string;
  readonly sentAt: Date;
}

/** Estado de conexão como o gateway informa. */
export type WhatsAppConnection = "connected" | "connecting" | "pending_qr" | "logged_out";

/** O que o gateway avisa pelo webhook, já normalizado. */
export type WhatsAppEvent =
  | {
      readonly kind: "connection";
      readonly instanceId: string;
      readonly state: WhatsAppConnection;
      /** Número do dono, presente quando conectou. */
      readonly ownerJid?: WhatsAppJid;
    }
  | { readonly kind: "message"; readonly instanceId: string; readonly message: WhatsAppInboundMessage }
  /** Um pedaço do histórico importado no pareamento. `done`: foi o último. */
  | {
      readonly kind: "history";
      readonly instanceId: string;
      readonly messages: readonly WhatsAppInboundMessage[];
      readonly done: boolean;
    };

export interface WhatsAppConnectResult {
  readonly connected: boolean;
  /** QR em PNG base64 (ou `data:` URL). Só vai para o evento `whatsapp.changed`; nunca é guardado nem registrado. */
  readonly qr?: string;
  /** Código de pareamento por número. Mesmo tratamento do QR. */
  readonly pairingCode?: string;
}

export interface WhatsAppGateway {
  readonly name: string;
  /**
   * Cria a instância do número, já com o webhook (`webhookUrl`, com o token no caminho), sem marcar mensagens como
   * lidas e pedindo o histórico completo no pareamento.
   */
  createInstance(apiKey: string, input: { instanceId: string; webhookUrl: string }): Promise<{ instanceId: string }>;
  /** Começa (ou retoma) a conexão. Com `phone`, pede o código de pareamento em vez do QR. */
  connect(apiKey: string, instanceId: string, input?: { phone?: string }): Promise<WhatsAppConnectResult>;
  status(apiKey: string, instanceId: string): Promise<WhatsAppConnection>;
  /** Troca o endereço do webhook (rotação do token). */
  setWebhook(apiKey: string, instanceId: string, webhookUrl: string): Promise<void>;
  /** Desconecta também no celular ("Aparelhos conectados"). */
  logout(apiKey: string, instanceId: string): Promise<void>;
  deleteInstance(apiKey: string, instanceId: string): Promise<void>;
  sendText(
    apiKey: string,
    instanceId: string,
    input: { to: WhatsAppJid; text: string },
  ): Promise<{ id: string; at: Date }>;
  /**
   * Consulta uma mensagem no gateway (confirmação de que a mensagem do dono existe de fato no número dele, spec M4-03
   * §Regras 3). `null`: o gateway não a conhece.
   */
  getMessage(
    apiKey: string,
    instanceId: string,
    input: { chatJid: WhatsAppJid; id: string; fromMe: boolean },
  ): Promise<WhatsAppInboundMessage | null>;
  /**
   * Mostra "digitando" na conversa por `ms` antes de um envio (humanização da fila, #291). Opcional: o motor ignora
   * a falha e envia mesmo assim.
   */
  sendTyping?(apiKey: string, instanceId: string, input: { to: WhatsAppJid; ms: number }): Promise<void>;
  /**
   * Participantes de um grupo, sem a parte de aparelho (cálculo de `owner_only`, #291). `null`: o gateway não soube
   * dizer, e o grupo continua como de terceiros (falha segura).
   */
  groupParticipants?(apiKey: string, instanceId: string, groupJid: WhatsAppJid): Promise<WhatsAppJid[] | null>;
  /** Lê um evento do webhook deste gateway. `null`: evento que não guardamos. */
  parseEvent(payload: unknown): WhatsAppEvent | null;
}

/** Código curto de falha do gateway. Nunca carrega texto do provedor, URL ou chave. */
export type WhatsAppGatewayErrorCode =
  | "blocked_target"
  | "unreachable"
  | "unauthorized"
  | "not_found"
  | "conflict"
  | "rejected"
  | "invalid_response";

export class WhatsAppGatewayError extends Error {
  constructor(readonly code: WhatsAppGatewayErrorCode) {
    super(code);
    this.name = "WhatsAppGatewayError";
  }
}

/** JID sem a parte de aparelho (`5511…:12@s.whatsapp.net`). */
export function bareJid(jid: string): WhatsAppJid {
  const at = jid.indexOf("@");
  if (at < 0) return jid;
  return `${jid.slice(0, at).split(":")[0]}${jid.slice(at)}`;
}

export const isGroupJid = (jid: string) => jid.endsWith("@g.us");
