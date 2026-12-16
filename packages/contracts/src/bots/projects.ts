import * as Schema from "effect/Schema";
import { ProjectRepo } from "./git.ts";

export const BOT_PROJECT_NAME_MAX_LENGTH = 100;
export const BOT_PROJECT_DESCRIPTION_MAX_LENGTH = 500;
export const BOT_PROJECT_CONTEXT_MAX_LENGTH = 32_000;
export const PROJECT_MEMORY_CONTENT_MAX_LENGTH = 8_000;

const repoPattern = /^(?!.*[.][.])(?![.]\/)(?!.*\/[.]$)(?!.*[.]git$)[a-z0-9_.-]+\/[a-z0-9_.-]+$/i;
const noNullByte = (value: string) => !value.includes("\0");

const ProjectName = Schema.String.check(
  Schema.makeFilter((value) => {
    const trimmed = value.trim();
    return noNullByte(value) && trimmed.length >= 1 && trimmed.length <= BOT_PROJECT_NAME_MAX_LENGTH;
  }),
);

const ProjectDescription = Schema.String.check(
  Schema.makeFilter((value) => noNullByte(value) && value.length <= BOT_PROJECT_DESCRIPTION_MAX_LENGTH),
);

const ProjectContext = Schema.String.check(
  Schema.makeFilter((value) => noNullByte(value) && value.length <= BOT_PROJECT_CONTEXT_MAX_LENGTH),
);

const ProjectMemoryContent = Schema.String.check(
  Schema.makeFilter((value) => {
    const trimmed = value.trim();
    return noNullByte(value) && trimmed.length >= 1 && trimmed.length <= PROJECT_MEMORY_CONTENT_MAX_LENGTH;
  }),
);

const Uuid = Schema.String.check(Schema.isUUID());

export const BotProject = Schema.Struct({
  id: Uuid,
  name: Schema.String,
  description: Schema.String,
  context: Schema.String,
  personal: Schema.Boolean,
  botIds: Schema.Array(Uuid),
  repos: Schema.Array(ProjectRepo),
  archivedAt: Schema.optionalKey(Schema.String),
  updatedAt: Schema.String,
});
export type BotProject = typeof BotProject.Type;

export const BotProjectList = Schema.Struct({
  items: Schema.Array(BotProject),
  nextCursor: Schema.NullOr(Schema.String),
});
export type BotProjectList = typeof BotProjectList.Type;

export const BotProjectCreateRequest = Schema.Struct({
  name: ProjectName,
  description: Schema.optionalKey(ProjectDescription),
  context: Schema.optionalKey(ProjectContext),
  botIds: Schema.optionalKey(Schema.Array(Uuid).check(Schema.isMaxLength(100))),
  repos: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isPattern(repoPattern))).check(Schema.isMaxLength(100)),
  ),
});
export type BotProjectCreateRequest = typeof BotProjectCreateRequest.Type;

export const BotProjectPatchRequest = Schema.Struct({
  name: Schema.optionalKey(ProjectName),
  description: Schema.optionalKey(ProjectDescription),
  context: Schema.optionalKey(ProjectContext),
}).check(Schema.makeFilter((patch) => Object.keys(patch).length > 0));
export type BotProjectPatchRequest = typeof BotProjectPatchRequest.Type;

export const BotProjectBotLinkRequest = Schema.Struct({
  botId: Uuid,
});
export type BotProjectBotLinkRequest = typeof BotProjectBotLinkRequest.Type;

export const BotProjectBotLink = Schema.Struct({
  projectId: Uuid,
  botId: Uuid,
});
export type BotProjectBotLink = typeof BotProjectBotLink.Type;

export const ProjectMemoryItem = Schema.Struct({
  id: Uuid,
  projectId: Uuid,
  authorBotId: Schema.optionalKey(Uuid),
  content: Schema.String,
  external: Schema.Boolean,
  pending: Schema.Boolean,
  createdAt: Schema.String,
});
export type ProjectMemoryItem = typeof ProjectMemoryItem.Type;

export const ProjectMemoryList = Schema.Struct({
  items: Schema.Array(ProjectMemoryItem),
  nextCursor: Schema.NullOr(Schema.String),
});
export type ProjectMemoryList = typeof ProjectMemoryList.Type;

export const ProjectMemoryCreateRequest = Schema.Struct({
  content: ProjectMemoryContent,
});
export type ProjectMemoryCreateRequest = typeof ProjectMemoryCreateRequest.Type;

const strict = { onExcessProperty: "error" } as const;
export const decodeBotProject = Schema.decodeUnknownSync(BotProject);
export const decodeBotProjectList = Schema.decodeUnknownSync(BotProjectList);
export const decodeBotProjectCreateRequest = Schema.decodeUnknownSync(BotProjectCreateRequest, strict);
export const decodeBotProjectPatchRequest = Schema.decodeUnknownSync(BotProjectPatchRequest, strict);
export const decodeBotProjectBotLinkRequest = Schema.decodeUnknownSync(BotProjectBotLinkRequest, strict);
export const decodeBotProjectBotLink = Schema.decodeUnknownSync(BotProjectBotLink);
export const decodeProjectMemoryItem = Schema.decodeUnknownSync(ProjectMemoryItem);
export const decodeProjectMemoryList = Schema.decodeUnknownSync(ProjectMemoryList);
export const decodeProjectMemoryCreateRequest = Schema.decodeUnknownSync(ProjectMemoryCreateRequest, strict);
