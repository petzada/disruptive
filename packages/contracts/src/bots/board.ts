import * as Schema from "effect/Schema";
import { ProjectRepoCreateRequest } from "./git.ts";

const id = Schema.String.check(Schema.isUUID());
const text = (max: number, min = 1) =>
  Schema.String.check(Schema.makeFilter((s) => !s.includes("\0") && s.trim().length >= min && s.length <= max));
const position = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 2147483647 }));
const positive = position.check(Schema.isGreaterThan(0));
const slug = Schema.String.check(Schema.isPattern(/^[a-z0-9_-]{1,40}$/));
const opt = Schema.optionalKey;
const nullable = Schema.NullOr;
const title = text(200);
const description = text(16000, 0);
const name = text(60);
const issue = { ...ProjectRepoCreateRequest.fields, number: positive };
export const BoardIssue = Schema.Struct({ ...issue, title, url: Schema.String, untrusted: Schema.Literal(true) });
export type BoardIssue = typeof BoardIssue.Type;
export const BoardColumn = Schema.Struct({ id, projectId: id, slug, name, position, isDone: Schema.Boolean });
export type BoardColumn = typeof BoardColumn.Type;
export const BoardTask = Schema.Struct({
  id,
  projectId: id,
  columnId: id,
  title,
  description,
  position,
  assignedBotId: nullable(id),
  conversationId: nullable(id),
  githubRepo: nullable(Schema.String),
  githubIssueNumber: nullable(positive),
  githubIssueUrl: nullable(Schema.String),
  githubPrNumber: nullable(positive),
  githubPrUrl: nullable(Schema.String),
  version: positive,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type BoardTask = typeof BoardTask.Type;
export const Board = Schema.Struct({
  columns: Schema.Array(BoardColumn),
  tasks: Schema.Array(BoardTask),
  nextCursor: nullable(Schema.String),
});
export type Board = typeof Board.Type;
export const BoardIssueList = Schema.Struct({ items: Schema.Array(BoardIssue) });
const strict = { onExcessProperty: "error" } as const;
const nonempty = Schema.makeFilter((p: object) => Object.keys(p).length > 0);
const column = { position: opt(position), isDone: opt(Schema.Boolean) };
export const BoardColumnCreate = Schema.Struct({ ...column, name, slug });
export const BoardColumnPatch = Schema.Struct({ ...column, name: opt(name) }).check(nonempty);
const shared = {
  title: opt(title),
  description: opt(description),
  assignedBotId: opt(nullable(id)),
  columnId: opt(id),
};
export const BoardTaskCreate = Schema.Struct({
  ...shared,
  githubIssue: opt(Schema.Struct(issue)),
  startBot: opt(Schema.Boolean),
}).check(Schema.makeFilter((p) => !!(p.title || p.githubIssue) && (!p.startBot || !!p.assignedBotId)));
const move = {
  version: positive,
  columnId: opt(id),
  position: opt(position),
  githubPrNumber: opt(positive),
  githubPrUrl: opt(text(512)),
};
export const BoardTaskPatch = Schema.Struct({ ...shared, ...move }).check(
  Schema.makeFilter((p) => Object.keys(p).length > 1),
);
export const BoardToolUpdate = Schema.Struct({ ...move, taskId: id, note: opt(text(2000)), projectId: opt(id) }).check(
  Schema.makeFilter((p) => Object.keys(p).some((k) => !["version", "projectId", "taskId"].includes(k))),
);
export const decodeBoard = Schema.decodeUnknownSync(Board);
export const decodeBoardTask = Schema.decodeUnknownSync(BoardTask);
export const decodeBoardColumn = Schema.decodeUnknownSync(BoardColumn);
export const decodeBoardIssueList = Schema.decodeUnknownSync(BoardIssueList);
export const decodeBoardColumnCreate = Schema.decodeUnknownSync(BoardColumnCreate, strict);
export const decodeBoardColumnPatch = Schema.decodeUnknownSync(BoardColumnPatch, strict);
export const decodeBoardTaskCreate = Schema.decodeUnknownSync(BoardTaskCreate, strict);
export const decodeBoardTaskPatch = Schema.decodeUnknownSync(BoardTaskPatch, strict);
export const decodeBoardToolUpdate = Schema.decodeUnknownSync(BoardToolUpdate, strict);
