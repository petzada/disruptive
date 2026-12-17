// Envio pelo adaptador (issue #287): MIME sem cópia oculta, cabeçalhos de resposta, saída protegida e classificação
// das falhas entre "o servidor com certeza não aceitou" e "incerto" (que nunca é repetido sozinho).
import { describe, expect, test } from "bun:test";
import type { DnsResolve } from "../net/guarded-fetch.ts";
import { classifySendError, type MailConnectConfig, MailSendError, type SmtpClient, sendMail } from "./adapter.ts";

const PASSWORD = `sentinela-senha-de-app-${crypto.randomUUID()}`;
const resolve: DnsResolve = async (host) =>
  host === "privado.servico.com" ? [{ address: "10.0.0.7", family: 4 }] : [{ address: "142.250.79.43", family: 4 }];
const account = (smtpHost = "smtp.servico.com") => ({
  imapHost: "imap.servico.com",
  smtpHost,
  smtpPort: 465 as const,
  username: "dono@servico.com",
  password: PASSWORD,
});

function fakeSmtp(fail?: unknown) {
  const sent: { envelope: { from: string; to: string[] }; raw: string; config: MailConnectConfig }[] = [];
  let closed = 0;
  const createSmtp = (config: MailConnectConfig): SmtpClient => ({
    async verify() {},
    async send(envelope, raw) {
      if (fail) throw fail;
      sent.push({ envelope, raw: new TextDecoder().decode(raw), config });
    },
    close() {
      closed += 1;
    },
  });
  return { sent, createSmtp, closed: () => closed };
}

describe("sendMail", () => {
  test("monta o MIME só com Para, sem Cc/Bcc, e entrega ao endereço conferido", async () => {
    const smtp = fakeSmtp();
    await sendMail(
      account(),
      { from: "dono@servico.com", to: ["cliente@empresa.test", "ana@parceiro.test"], subject: "Resumo", text: "Olá" },
      { resolve, createSmtp: smtp.createSmtp },
    );
    expect(smtp.sent).toHaveLength(1);
    const [first] = smtp.sent;
    expect(first?.envelope).toEqual({ from: "dono@servico.com", to: ["cliente@empresa.test", "ana@parceiro.test"] });
    expect(first?.config).toMatchObject({ host: "smtp.servico.com", address: "142.250.79.43", port: 465 });
    expect(first?.raw).toMatch(/^To: cliente@empresa\.test, ana@parceiro\.test\r?$/m);
    expect(first?.raw).toMatch(/^Subject: Resumo\r?$/m);
    expect(first?.raw).toMatch(/^Message-ID: <[0-9a-f-]+@servico\.com>\r?$/im);
    expect(first?.raw).not.toMatch(/^(Cc|Bcc):/im);
    expect(first?.raw).not.toContain(PASSWORD);
    expect(smtp.closed()).toBe(1);
  });

  test("resposta a um Message-ID põe In-Reply-To, References e Re: no assunto", async () => {
    const smtp = fakeSmtp();
    await sendMail(
      account(),
      {
        from: "dono@servico.com",
        to: ["cliente@empresa.test"],
        subject: "Pedido 42",
        text: "Recebido",
        inReplyTo: "<p42@empresa.test>",
      },
      { resolve, createSmtp: smtp.createSmtp },
    );
    const raw = smtp.sent[0]?.raw ?? "";
    expect(raw).toMatch(/^In-Reply-To: <p42@empresa\.test>\r?$/m);
    expect(raw).toMatch(/^References: <p42@empresa\.test>\r?$/m);
    expect(raw).toMatch(/^Subject: Re: Pedido 42\r?$/m);
  });

  test("host SMTP privado é recusado antes de conectar", async () => {
    const smtp = fakeSmtp();
    const error = await sendMail(
      account("privado.servico.com"),
      { from: "dono@servico.com", to: ["cliente@empresa.test"], subject: "x", text: "y" },
      { resolve, createSmtp: smtp.createSmtp },
    ).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MailSendError);
    expect(error).toMatchObject({ code: "blocked", sent: "no" });
    expect(smtp.sent).toHaveLength(0);
  });

  test("conversa que cai no meio vira incerta e fecha a conexão", async () => {
    const smtp = fakeSmtp(new Error("socket hang up"));
    const error = await sendMail(
      account(),
      { from: "dono@servico.com", to: ["cliente@empresa.test"], subject: "x", text: "y" },
      { resolve, createSmtp: smtp.createSmtp },
    ).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "uncertain", sent: "unknown" });
    expect(smtp.closed()).toBe(1);
  });
});

describe("classifySendError", () => {
  test("só o que o servidor com certeza não aceitou pode voltar para a fila", () => {
    expect(classifySendError({ responseCode: 451 })).toMatchObject({ code: "deferred", sent: "no" });
    expect(classifySendError({ responseCode: 550 })).toMatchObject({ code: "rejected", sent: "no" });
    expect(classifySendError({ code: "ECONNREFUSED" })).toMatchObject({ code: "unreachable", sent: "no" });
    expect(classifySendError(new Error("socket hang up"))).toMatchObject({ code: "uncertain", sent: "unknown" });
    expect(classifySendError({ code: "EAUTH", responseCode: 535 })).toMatchObject({ sent: "no" });
  });
});
