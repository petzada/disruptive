/** The errors of `github.listIssues`/`github.getIssue` as the issue screens show them. */
import { type Failure, failureOf } from "../lib/projects/store.ts";

export interface IssueFailure extends Failure {
  /** `auth`: "Conecte o GitHub" card; `noRemote`: the project has no GitHub `origin`; `other`: the message. */
  readonly kind: "auth" | "noRemote" | "other";
}

const tagOf = (error: unknown): unknown =>
  typeof error === "object" && error !== null && "_tag" in error ? (error as { _tag: unknown })._tag : undefined;

export function issueFailureOf(error: unknown): IssueFailure {
  const tag = tagOf(error);
  const kind = tag === "GitHubAuthMissing" ? "auth" : tag === "NoRemote" ? "noRemote" : "other";
  return { ...failureOf(error), kind };
}
