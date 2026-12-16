import * as Schema from "effect/Schema";
import { ProjectRepo, ProjectRepoCreateRequest } from "./git.ts";

const Id = Schema.String.check(Schema.isUUID());
const fields = {
  kind: Schema.Literals(["pr", "branch", "task"]),
  repo: ProjectRepoCreateRequest.fields.repo,
  prNumber: Schema.optionalKey(
    Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(2147483647)),
  ),
  branch: Schema.optionalKey(Schema.String),
  baseBranch: Schema.optionalKey(Schema.String),
  title: Schema.String.check(Schema.isMaxLength(200)),
  summary: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2000))),
  url: Schema.optionalKey(Schema.String),
};

export const AdeSuggestOpen = Schema.Struct(fields);
export type AdeSuggestOpen = typeof AdeSuggestOpen.Type;
export const decodeAdeSuggestOpen = Schema.decodeUnknownSync(AdeSuggestOpen, { onExcessProperty: "error" });

export const AdeSuggestion = Schema.Struct({
  ...fields,
  id: Id,
  botId: Id,
  projectId: Id,
  conversationId: Id,
  messageId: Schema.optionalKey(Id),
  repo: ProjectRepo.fields.repo,
  summary: Schema.String,
  openedAt: Schema.optionalKey(Schema.String),
  createdAt: Schema.String,
});
export type AdeSuggestion = typeof AdeSuggestion.Type;
export const AdeSuggestionList = Schema.Struct({
  items: Schema.Array(AdeSuggestion),
  nextCursor: Schema.NullOr(Schema.String),
});
export type AdeSuggestionList = typeof AdeSuggestionList.Type;
export const decodeAdeSuggestionList = Schema.decodeUnknownSync(AdeSuggestionList);
export const AdeSuggestionCreated = Schema.Struct({
  id: Id,
  botId: Id,
  projectId: Id,
  conversationId: Id,
  kind: fields.kind,
  repo: ProjectRepo.fields.repo,
  prNumber: fields.prNumber,
});
