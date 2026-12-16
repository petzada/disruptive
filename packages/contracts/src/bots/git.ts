import * as Schema from "effect/Schema";

const repoPattern = /^(?!.*[.][.])(?![.]\/)(?!.*\/[.]$)(?!.*[.]git$)[a-z0-9_.-]+\/[a-z0-9_.-]+$/;
export const ProjectRepoCreateRequest = Schema.Struct({
  repo: Schema.String.check(Schema.isPattern(new RegExp(repoPattern, "i"))),
});
export type ProjectRepoCreateRequest = typeof ProjectRepoCreateRequest.Type;

export const ProjectRepo = Schema.Struct({
  id: Schema.String.check(Schema.isUUID()),
  repo: Schema.String.check(Schema.isPattern(repoPattern)),
  defaultBranch: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(120))),
  createdAt: Schema.String,
});
export type ProjectRepo = typeof ProjectRepo.Type;

export const ProjectRepoList = Schema.Struct({
  items: Schema.Array(ProjectRepo),
  nextCursor: Schema.NullOr(Schema.String),
});
export type ProjectRepoList = typeof ProjectRepoList.Type;

export const BotGitPermissions = Schema.Struct({
  gitRead: Schema.Boolean,
  gitWrite: Schema.Boolean,
  allowMerge: Schema.Boolean,
  allowDeploy: Schema.Boolean,
  updatedAt: Schema.String,
}).check(Schema.makeFilter((p) => !p.gitWrite || p.gitRead));
export type BotGitPermissions = typeof BotGitPermissions.Type;

export const BotGitPermissionsPatch = Schema.Struct({
  gitRead: Schema.optionalKey(Schema.Boolean),
  gitWrite: Schema.optionalKey(Schema.Boolean),
  allowMerge: Schema.optionalKey(Schema.Boolean),
  allowDeploy: Schema.optionalKey(Schema.Boolean),
}).check(Schema.makeFilter((p) => Object.keys(p).length > 0 && !(p.gitWrite && p.gitRead === false)));
export type BotGitPermissionsPatch = typeof BotGitPermissionsPatch.Type;

const strict = { onExcessProperty: "error" } as const;
export const decodeProjectRepoCreateRequest = Schema.decodeUnknownSync(ProjectRepoCreateRequest, strict);
export const decodeBotGitPermissionsPatch = Schema.decodeUnknownSync(BotGitPermissionsPatch, strict);
export const decodeProjectRepo = Schema.decodeUnknownSync(ProjectRepo);
export const decodeProjectRepoList = Schema.decodeUnknownSync(ProjectRepoList);
export const decodeBotGitPermissions = Schema.decodeUnknownSync(BotGitPermissions);
