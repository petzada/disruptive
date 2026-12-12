/** `approval` group: answering the agent's permission requests and questions (spec m1/03, ADR 0003 §Permissão). */

import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";

import { NotFound } from "../errors.ts";

export const ApprovalDecideRpc = Rpc.make("approval.decide", {
  payload: Schema.Struct({
    approvalId: Schema.String,
    decision: Schema.Literals(["approve", "deny"]),
    /**
     * "Sempre neste projeto": the permission rule goes to `.claude/settings.local.json` of the thread
     * folder (the worktree), so the same request is not asked again.
     */
    remember: Schema.optionalKey(Schema.Boolean),
    /** Answers of a `question` approval: question text → chosen label(s), comma-separated. */
    answers: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  }),
  success: Schema.Struct({}),
  /** `NotFound`: unknown id, or the request is no longer pending (already decided, or its turn ended). */
  error: NotFound,
});

export const ApprovalRpcs = RpcGroup.make(ApprovalDecideRpc);
