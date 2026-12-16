import {
  GitError,
  NoRemote,
  NotFound,
  type PrMergeRpc,
  type PrOpenForReviewRpc,
  type PrStatus,
  type PrSubmitReviewRpc,
  RepoNotCloned,
} from "@disruptive/contracts";
import * as Effect from "effect/Effect";
import type * as Rpc from "effect/rpc/Rpc";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import { parseGitHubRemote } from "../git/pullRequests.ts";
import { runGit } from "../git/runGit.ts";
import { resolveGitHubToken } from "../github/auth.ts";
import type { GitHubClient } from "../github/client.ts";
import { gitHubAuthEnv } from "../project/git.ts";
import { ThreadService } from "../thread/ThreadService.ts";
import type { PrWatchOptions } from "./PrWatcher.ts";
import { rollUpChecks, toReviews } from "./prGitHub.ts";
import { invalid, reviewApi, validBranch, validSha } from "./reviewGitHub.ts";

const validRepo = (repo: string) => /^[a-z0-9][a-z0-9-]{0,38}\/(?!\.{1,2}$)[a-z0-9_.-]{1,100}$/i.test(repo);
function normalized(url: string | null) {
  if (!url || !/^(?:https:\/\/github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])/i.test(url)) return null;
  const ref = parseGitHubRemote(url);
  if (!ref) return null;
  const repo = `${ref.owner}/${ref.repo}`.toLowerCase();
  return validRepo(repo) ? repo : null;
}

const fetchHead = (git: typeof runGit, cwd: string, repo: string, number: number, sha: string, token: string) =>
  Effect.gen(function* () {
    const opts = { cwd, env: process.env };
    const fail = () => Effect.fail(new GitError({ stderr: "Could not verify the pull request head" }));
    const origin = yield* Effect.promise(() => git(["remote", "get-url", "origin"], opts));
    if (origin.code !== 0 || normalized(origin.stdout.trim()) !== repo) return yield* fail();
    const result = yield* Effect.promise(() =>
      git(
        [
          "-c",
          "core.hooksPath=/dev/null",
          "fetch",
          "--no-tags",
          "--no-recurse-submodules",
          "origin",
          `refs/pull/${number}/head`,
        ],
        { ...opts, extraEnv: gitHubAuthEnv(token), timeoutMs: 120000 },
      ),
    );
    if (result.code !== 0) return yield* fail();
    const fetched = yield* Effect.promise(() => git(["rev-parse", "--verify", "FETCH_HEAD"], opts));
    if (fetched.code !== 0 || fetched.stdout.trim() !== sha) return yield* fail();
  });

export const makeReview = (
  client: GitHubClient,
  options: PrWatchOptions,
  locked: <A, E>(id: string, effect: Effect.Effect<A, E>) => Effect.Effect<A, E>,
  afterMerge: (id: string, status: PrStatus) => Effect.Effect<void>,
) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const threads = yield* ThreadService;
    const token = resolveGitHubToken(options.token);
    const opening = yield* Semaphore.make(1);
    const openForReview = (input: Rpc.Payload<typeof PrOpenForReviewRpc>) =>
      opening.withPermits(1)(
        Effect.gen(function* () {
          const repo = input.repo.toLowerCase(),
            number = input.prNumber;
          if (
            !validRepo(repo) ||
            !Number.isSafeInteger(number) ||
            number <= 0 ||
            (input.branch !== undefined && !validBranch(input.branch))
          )
            return yield* invalid("Invalid pull request");
          const projects = yield* sql<{
            id: string;
            remote_url: string | null;
            path: string;
          }>`SELECT id,remote_url,path FROM projects`.pipe(Effect.orDie);
          const project = projects.find((p) => normalized(p.remote_url) === repo);
          if (!project) return yield* Effect.fail(new RepoNotCloned({ repo }));
          const auth = yield* token;
          const pr = yield* reviewApi(client, auth, repo, number).detail;
          const [existing] = yield* sql<{
            id: string;
          }>`SELECT id FROM threads WHERE project_id=${project.id} AND review_pr_repo=${repo} AND review_pr_number=${number} AND status!='archived'`.pipe(
            Effect.orDie,
          );
          const summary = { number, url: pr.url, state: pr.state, checks: "none" as const };
          if (existing) {
            const prior = yield* threads.find(existing.id);
            const thread = yield* threads.setPr({
              id: existing.id,
              pr: { ...summary, checks: prior.pr?.checks ?? "none" },
            });
            return { thread, projectId: project.id, pr };
          }
          if (pr.state !== "open") return yield* invalid("PR is not open", 409);
          yield* fetchHead(options.reviewGit ?? runGit, project.path, repo, number, pr.headSha, auth);
          // Never feed PR text to the title generator or start a repository setup script.
          const thread = yield* threads.create({
            projectId: project.id,
            review: {
              repo,
              pr: summary,
              headSha: pr.headSha,
              baseBranch: pr.baseBranch,
              ...(input.botId ? { botId: input.botId } : {}),
            },
          });
          return { thread, projectId: project.id, pr };
        }),
      );
    const target = (id: string) =>
      Effect.gen(function* () {
        const thread = yield* threads.find(id);
        if (!thread.pr) return yield* Effect.fail(new NotFound());
        const [row] = yield* sql<{
          remote_url: string | null;
          review_pr_repo: string | null;
          review_pr_number: number | null;
        }>`SELECT p.remote_url,t.review_pr_repo,t.review_pr_number FROM threads t JOIN projects p ON p.id=t.project_id WHERE t.id=${id}`.pipe(
          Effect.orDie,
        );
        const repo = normalized(row?.remote_url ?? null);
        const number = thread.pr.number;
        if (
          !repo ||
          !Number.isSafeInteger(number) ||
          number <= 0 ||
          thread.pr.url.toLowerCase() !== `https://github.com/${repo}/pull/${number}` ||
          (row?.review_pr_repo && (repo !== row.review_pr_repo || number !== row.review_pr_number))
        )
          return yield* Effect.fail(new NoRemote());
        return reviewApi(client, yield* token, repo, number);
      });
    const getReview = (id: string) => target(id).pipe(Effect.flatMap((api) => api.get));
    const submitReview = (input: Rpc.Payload<typeof PrSubmitReviewRpc>) =>
      Effect.gen(function* () {
        const api = yield* target(input.threadId);
        const pr = yield* api.detail;
        if (pr.state !== "open") return yield* invalid("PR is not open", 409);
        const result = yield* api.write("POST", {
          event: input.event,
          body: input.body,
          comments: input.comments,
          commit_id: pr.headSha,
        });
        const [review] = toReviews([result]);
        if (!review) return yield* invalid("Invalid review response", 502);
        return { reviewId: review.id, state: review.state };
      });
    const merge = (input: Rpc.Payload<typeof PrMergeRpc>) =>
      locked(
        input.threadId,
        Effect.gen(function* () {
          const id = input.threadId;
          const api = yield* target(id);
          const pr = yield* api.detail;
          if (pr.state !== "open" || pr.draft || pr.mergeable === false)
            return yield* invalid("PR cannot be merged", 405);
          if (pr.headSha !== input.expectedHeadSha) return yield* invalid("PR head changed", 409);
          const checkList = yield* api.checks(pr.headSha);
          const checks = rollUpChecks(checkList);
          if (checks === "failing") return yield* invalid("PR checks failed", 405);
          // Persist the owner's branch policy even if the connection drops after GitHub accepts the merge.
          yield* sql`UPDATE threads SET keep_local_branch=1 WHERE id=${id}`.pipe(Effect.orDie);
          const result = yield* api.write("PUT", {
            sha: input.expectedHeadSha,
            merge_method: input.method,
            commit_title: input.commitTitle,
            commit_message: input.commitMessage,
          });
          if (result.merged !== true || !validSha(result.sha)) return yield* invalid("Merge not confirmed", 409);
          const at = new Date().toISOString();
          const status: PrStatus = {
            number: pr.number,
            url: pr.url,
            state: "merged",
            draft: false,
            mergeable: null,
            headSha: pr.headSha,
            checks,
            checkList,
            reviews: [],
            pendingComments: [],
            pendingReviews: [],
            canFix: false,
            checkedAt: at,
            mergedAt: at,
          };
          yield* threads.setPr({ id, pr: { number: pr.number, url: pr.url, state: "merged", checks } });
          yield* afterMerge(id, status);
          return { merged: true as const, sha: result.sha };
        }),
      );
    return { openForReview, getReview, submitReview, merge };
  });
export type ReviewService = Effect.Success<ReturnType<typeof makeReview>>;
export type ReviewGit = typeof runGit;
