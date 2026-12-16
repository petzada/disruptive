/**
 * Modo simples ou Avançado (spec M3-08 [3.8.3], `docs/07` §I1). O simples esconde detalhes técnicos nas telas
 * de bots, rotinas e ajustes; o Avançado mostra tudo. É só visual: nunca muda o que vai para o servidor, nem
 * relaxa permissões, aprovações ou validações (regra de segurança 3).
 *
 * Padrão `"simple"`. Fica no `localStorage` (lido antes da primeira tela) e, no desktop, também nos ajustes do
 * ade-server (`settings.get`/`settings.update`, chave `uiMode`), que vale quando responde. No PWA, só o
 * `localStorage`. Compartilhado por `<UiModeProvider>` / `useUiMode()`.
 */
import type { AdeClient } from "@disruptive/contracts/client";
import {
  type Accessor,
  createComponent,
  createContext,
  createEffect,
  createSignal,
  type Element as SolidElement,
  useContext,
} from "solid-js";

import type { AdeStatus } from "../ade/context.ts";
import { browserStore, type KeyValueStore, readString, STORAGE_PREFIX, writeString } from "./storage.ts";

export const uiModes = ["simple", "advanced"] as const;
export type UiMode = (typeof uiModes)[number];

export const UI_MODE_STORAGE_KEY = `${STORAGE_PREFIX}uiMode`;
export const DEFAULT_UI_MODE: UiMode = "simple";

export function isUiMode(value: unknown): value is UiMode {
  return typeof value === "string" && (uiModes as readonly string[]).includes(value);
}

/** Modo guardado; ausente ou desconhecido vira `"simple"`. */
export function loadUiMode(store: KeyValueStore | undefined): UiMode {
  const raw = readString(store, UI_MODE_STORAGE_KEY);
  return isUiMode(raw) ? raw : DEFAULT_UI_MODE;
}

export function saveUiMode(store: KeyValueStore | undefined, mode: UiMode): void {
  writeString(store, UI_MODE_STORAGE_KEY, mode);
}

/** Onde o modo também fica guardado fora do navegador (os ajustes do ade-server, no desktop). */
export interface UiModeRemote {
  /** O modo salvo, ou `undefined` quando o servidor não tem a chave. */
  readonly read: () => Promise<UiMode | undefined>;
  readonly write: (mode: UiMode) => Promise<void>;
}

/** `settings.get`/`settings.update` do ade-server. */
export function adeUiModeRemote(client: Pick<AdeClient, "run">): UiModeRemote {
  return {
    read: async () => {
      const state = await client.run((rpc) => rpc["settings.get"]({}));
      return isUiMode(state.settings.uiMode) ? state.settings.uiMode : undefined;
    },
    write: async (mode) => {
      await client.run((rpc) => rpc["settings.update"]({ uiMode: mode }));
    },
  };
}

export interface UiModeController {
  readonly mode: Accessor<UiMode>;
  /** Atalho para `mode() === "advanced"`. */
  readonly advanced: Accessor<boolean>;
  readonly setMode: (mode: UiMode) => void;
  readonly toggle: () => void;
  /**
   * Lê o modo do servidor e o adota, a menos que a pessoa já tenha trocado nesta abertura (a escolha dela
   * vence uma resposta que chega depois). Resolve quando terminou; uma falha deixa o modo local.
   */
  readonly sync: () => Promise<void>;
}

export interface UiModeOptions {
  readonly store?: KeyValueStore | undefined;
  readonly remote?: UiModeRemote | undefined;
}

/** Cria o estado do modo. Não renderiza nada; o provider o compartilha. */
export function createUiMode(options: UiModeOptions = {}): UiModeController {
  const store = "store" in options ? options.store : browserStore();
  const remote = options.remote;
  const [mode, setModeSignal] = createSignal<UiMode>(loadUiMode(store));
  let touched = false;

  const apply = (next: UiMode) => {
    saveUiMode(store, next);
    setModeSignal(() => next);
  };

  const setMode = (next: UiMode) => {
    touched = true;
    apply(next);
    remote?.write(next).catch(() => {
      // Sem servidor agora: fica no localStorage e vale nesta máquina.
    });
  };

  return {
    mode,
    advanced: () => mode() === "advanced",
    setMode,
    toggle: () => setMode(mode() === "advanced" ? "simple" : "advanced"),
    sync: async () => {
      if (remote === undefined) return;
      try {
        const saved = await remote.read();
        if (!touched && saved !== undefined) apply(saved);
      } catch {
        // O servidor não respondeu: segue o modo local.
      }
    },
  };
}

export const UiModeContext = createContext<UiModeController>();

export interface UiModeProviderProps {
  readonly controller: UiModeController;
  /**
   * Estado da conexão com o ade-server. Quando passa a `open` pela primeira vez, o modo é lido do servidor.
   * Sem ele (PWA, testes), vale só o `localStorage`.
   */
  readonly connection?: Accessor<AdeStatus> | undefined;
  readonly children?: SolidElement;
}

export function UiModeProvider(props: UiModeProviderProps): SolidElement {
  const controller = props.controller;
  const connection = props.connection;
  if (connection !== undefined) {
    let synced = false;
    createEffect(connection, (state) => {
      if (state !== "open" || synced) return;
      synced = true;
      void controller.sync();
    });
  }
  return createComponent(UiModeContext, {
    value: controller,
    get children() {
      return props.children;
    },
  });
}

export function useUiMode(): UiModeController {
  try {
    return useContext(UiModeContext);
  } catch (cause) {
    throw new Error("useUiMode() must be called inside a <UiModeProvider>.", { cause });
  }
}
