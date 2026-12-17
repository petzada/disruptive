/**
 * "Entrar no Claude" de um bot (#350): inicia `claude auth login` no container do bot, mostra a página de login da
 * Anthropic e manda o código colado pelo dono de volta ao processo. Usado na DM (turno com `login_required`) e na
 * edição do bot. O código só vive neste componente até o envio; a URL é dado de terceiro, conferida antes de virar link.
 */
import { type ConnectionState, isClaudeAuthUrl } from "@disruptive/contracts";
import { useI18n } from "@disruptive/i18n";
import { Button, buttonClass, Icon, Input } from "@disruptive/ui";
import type { JSX } from "@solidjs/web";
import { createSignal, createUniqueId, Match, onSettled, Show, Switch } from "solid-js";
import type { ClaudeLoginApi } from "../lib/bots/claude-login.ts";
import { toBotsError } from "../lib/bots/errors.ts";

type Phase =
  | { readonly kind: "idle" }
  | { readonly kind: "starting" }
  | { readonly kind: "awaiting"; readonly url: string }
  | { readonly kind: "submitting"; readonly url: string }
  | { readonly kind: "ok" };

type Problem = "failed" | "unavailable" | "busy" | "offline" | "invalidCode";

const CODE = /^[\x21-\x7e]{8,2048}$/;

export interface ClaudeLoginPanelProps {
  readonly botId: string;
  readonly botName: string;
  readonly api: ClaudeLoginApi | undefined;
  readonly offline?: boolean;
  /** `required`: aviso de turno que falhou por falta de login (DM). `settings`: seção da edição do bot. */
  readonly variant: "required" | "settings";
  /** Chamado quando o bot entrou. */
  readonly onSignedIn?: () => void;
}

export function ClaudeLoginPanel(props: ClaudeLoginPanelProps): JSX.Element {
  const i18n = useI18n();
  const titleId = `claude-login-${createUniqueId()}`;
  const [phase, setPhase] = createSignal<Phase>({ kind: "idle" });
  const [problem, setProblem] = createSignal<Problem | undefined>();
  const [code, setCode] = createSignal("");
  const [status, setStatus] = createSignal<ConnectionState | undefined>();

  // Na edição do bot, mostra se o Claude dele já está logado (consulta `claude auth status` no container).
  onSettled(() => {
    const api = props.api;
    if (props.variant !== "settings" || api === undefined || props.offline === true) return;
    void api
      .status(props.botId)
      .then(setStatus)
      .catch(() => setStatus("unavailable"));
  });

  const url = () => {
    const current = phase();
    return current.kind === "awaiting" || current.kind === "submitting" ? current.url : undefined;
  };
  const busy = () => phase().kind === "starting" || phase().kind === "submitting";

  const problemFrom = (cause: unknown): Problem => {
    const error = toBotsError(cause).code;
    if (error === "conflict") return "busy";
    if (error === "invalid_input") return "invalidCode";
    if (error === "network") return "offline";
    return "unavailable";
  };

  const start = async () => {
    if (props.api === undefined || props.offline === true || busy()) {
      if (props.offline === true) setProblem("offline");
      return;
    }
    setProblem(undefined);
    setCode("");
    setPhase({ kind: "starting" });
    try {
      const result = await props.api.start(props.botId);
      if (result.state === "awaiting_code" && result.url !== undefined && isClaudeAuthUrl(result.url)) {
        setPhase({ kind: "awaiting", url: result.url });
        return;
      }
      setPhase({ kind: result.state === "ok" ? "ok" : "idle" });
      if (result.state === "ok") setStatus("ok");
      if (result.state === "ok") props.onSignedIn?.();
      else setProblem(result.state === "failed" ? "failed" : "unavailable");
    } catch (cause) {
      setPhase({ kind: "idle" });
      setProblem(problemFrom(cause));
    }
  };

  const submit = async (event: SubmitEvent) => {
    event.preventDefault();
    const current = url();
    const value = code().trim();
    if (props.api === undefined || current === undefined || busy()) return;
    if (!CODE.test(value)) {
      setProblem("invalidCode");
      return;
    }
    setProblem(undefined);
    setPhase({ kind: "submitting", url: current });
    try {
      const result = await props.api.submit(props.botId, value);
      setCode("");
      if (result.state === "ok") {
        setPhase({ kind: "ok" });
        setStatus("ok");
        props.onSignedIn?.();
        return;
      }
      // O processo da CLI já saiu: o dono precisa de outro link.
      setPhase({ kind: "idle" });
      setProblem(result.state === "unavailable" ? "unavailable" : "failed");
    } catch (cause) {
      setCode("");
      setPhase({ kind: "idle" });
      setProblem(problemFrom(cause));
    }
  };

  return (
    <section
      class={["claude-login", props.variant === "required" ? "notice danger" : "fsec"]}
      aria-labelledby={titleId}
    >
      <Show when={props.variant === "required"}>
        <Icon name="alert-circle" />
      </Show>
      <div class="claude-login-body">
        <Switch>
          <Match when={props.variant === "required"}>
            <b id={titleId}>{i18n.t("claudeLogin.required", { name: props.botName })}</b>
            <span>{i18n.t("claudeLogin.requiredBody")}</span>
          </Match>
          <Match when={true}>
            <h3 id={titleId}>
              <Icon name="key" /> {i18n.t("claudeLogin.title")}
            </h3>
            <p class="cap">{i18n.t("claudeLogin.body")}</p>
            <Show when={phase().kind !== "ok" && status()}>
              {(current) => (
                <p class={["claude-login-status", { ok: current() === "ok" }]} role="status">
                  <Icon name={current() === "ok" ? "circle-check" : "alert-circle"} />
                  {i18n.t(
                    current() === "ok"
                      ? "claudeLogin.statusOk"
                      : current() === "unavailable"
                        ? "claudeLogin.statusUnknown"
                        : "claudeLogin.statusMissing",
                  )}
                </p>
              )}
            </Show>
          </Match>
        </Switch>

        <Switch>
          <Match when={phase().kind === "ok"}>
            <p class="claude-login-ok" role="status">
              <Icon name="circle-check" /> {i18n.t("claudeLogin.ok", { name: props.botName })}
            </p>
          </Match>
          <Match when={url()}>
            {(link) => (
              <form class="claude-login-steps" onSubmit={(event) => void submit(event)}>
                <ol>
                  <li>
                    <span>{i18n.t("claudeLogin.step1")}</span>
                    <a class={buttonClass("secondary", "sm")} href={link()} target="_blank" rel="noopener noreferrer">
                      <Icon name="external-link" />
                      {i18n.t("claudeLogin.open")}
                    </a>
                    <span class="cap">{i18n.t("claudeLogin.urlLabel")}</span>
                    <code class="claude-login-url">{link()}</code>
                  </li>
                  <li>
                    <span>{i18n.t("claudeLogin.step2")}</span>
                    <Input
                      mono
                      label={i18n.t("claudeLogin.codeLabel")}
                      help={i18n.t("claudeLogin.codeHelp")}
                      autocomplete="off"
                      spellcheck={false}
                      value={code()}
                      disabled={phase().kind === "submitting"}
                      onInput={(event) => setCode(event.currentTarget.value)}
                    />
                  </li>
                </ol>
                <div class="claude-login-actions">
                  <Button type="submit" variant="primary" loading={phase().kind === "submitting"}>
                    {phase().kind === "submitting" ? i18n.t("claudeLogin.submitting") : i18n.t("claudeLogin.submit")}
                  </Button>
                  <Button type="button" variant="ghost" disabled={busy()} onClick={() => void start()}>
                    {i18n.t("claudeLogin.restart")}
                  </Button>
                </div>
              </form>
            )}
          </Match>
          <Match when={true}>
            <div class="claude-login-actions">
              <Button
                variant={props.variant === "required" ? "secondary" : "primary"}
                icon="key"
                loading={phase().kind === "starting"}
                disabled={props.api === undefined}
                onClick={() => void start()}
              >
                {phase().kind === "starting" ? i18n.t("claudeLogin.starting") : i18n.t("claudeLogin.start")}
              </Button>
            </div>
          </Match>
        </Switch>

        <Show when={problem()}>
          {(current) => (
            <p class="claude-login-problem" role="alert">
              {i18n.t(`claudeLogin.${current()}`)}
            </p>
          )}
        </Show>
      </div>
    </section>
  );
}
