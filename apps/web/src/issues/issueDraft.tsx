/**
 * The issue of a new thread (`/new/<projeto>?issue=<n>`): fetches it with `github.getIssue` whenever
 * the project or the number changes, and keeps the answer (or why it failed) in a store. Call inside
 * an owner. (`.tsx` so that `bun test` loads it with the browser build of Solid, see
 * packages/ui/test/setup.ts; it has no JSX.)
 */
import type { GitHubIssue } from "@disruptive/contracts";
import { createEffect, createStore } from "solid-js";

import { type IssueFailure, issueFailureOf } from "./failure.ts";

export interface IssueDraftState {
  status: "none" | "loading" | "ready" | "failed";
  number: number | undefined;
  issue: GitHubIssue | undefined;
  failure: IssueFailure | undefined;
}

export interface IssueDraftSource {
  readonly projectId: () => string | undefined;
  readonly number: () => number | undefined;
  /** `github.getIssue`; undefined without a server. */
  readonly load: (() => ((projectId: string, number: number) => Promise<GitHubIssue>) | undefined) | undefined;
}

export function createIssueDraft(source: IssueDraftSource): IssueDraftState {
  const [state, setState] = createStore<IssueDraftState>({
    status: "none",
    number: undefined,
    issue: undefined,
    failure: undefined,
  });
  const assign = (values: IssueDraftState) =>
    setState((draft) => {
      Object.assign(draft, values);
    });
  let generation = 0;

  createEffect(
    () => ({ projectId: source.projectId(), number: source.number(), load: source.load?.() }),
    ({ projectId, number, load }) => {
      const mine = ++generation;
      if (projectId === undefined || number === undefined || load === undefined) {
        assign({ status: "none", number: undefined, issue: undefined, failure: undefined });
        return;
      }
      assign({ status: "loading", number, issue: undefined, failure: undefined });
      load(projectId, number).then(
        (issue) => {
          if (mine === generation) assign({ status: "ready", number, issue, failure: undefined });
        },
        (error: unknown) => {
          if (mine === generation)
            assign({ status: "failed", number, issue: undefined, failure: issueFailureOf(error) });
        },
      );
    },
  );

  return state;
}

/** The `thread.create` payload of the first message: with the issue, its number and title (slug `<n>-<título>`). */
export function threadCreateInput(
  projectId: string,
  text: string,
  issue: Pick<GitHubIssue, "number" | "title"> | undefined,
): { projectId: string; text: string; issueNumber?: number; issueTitle?: string } {
  return {
    projectId,
    text,
    ...(issue === undefined ? {} : { issueNumber: issue.number, issueTitle: issue.title }),
  };
}
