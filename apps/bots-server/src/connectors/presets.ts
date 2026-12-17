/**
 * Predefinições do catálogo da folha "Adicionar" da tela 16 (spec M4-01 §[4.1.3]; issue #284).
 *
 * Só dados: uma URL sugerida que o dono pode editar antes de adicionar. Nenhuma conta é criada, nenhum servidor é
 * chamado e nada aqui recebe tratamento especial: o conector nasce pelo mesmo `POST /projects/:projectId/connectors`
 * de qualquer MCP por URL (`docs/07-decisoes-rodada-2.md` §E7).
 */
import type { ConnectorPreset } from "../../../../packages/contracts/src/bots/connectors.ts";

export const CONNECTOR_PRESETS: readonly ConnectorPreset[] = Object.freeze([
  {
    id: "executor-sh",
    name: "Executor.sh",
    // Endereço do MCP hospedado do Executor Cloud. Instalações próprias usam o endereço delas (termina em `/mcp`).
    url: "https://executor.sh/mcp",
    description: "MCP genérico que reúne integrações. Precisa de conta no serviço; a autorização abre no navegador.",
    homepage: "https://executor.sh",
  },
]);
