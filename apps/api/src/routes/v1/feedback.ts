/**
 * POST /v1/router/feedback — bounded structured feedback ingestion
 * (Stage 4, ADR-0010 D3).
 *
 * Roles `feedback` and `admin` only (inference keys are denied). The
 * shared strict Zod schema rejects unknown fields and any free text.
 * Acceptance requires an experiment observation for the request id in
 * the AUTHENTICATED project; cross-project and unknown requests get one
 * identical non-oracular response. Inserts are idempotent: identical
 * replays return 200, conflicting replays 409.
 */
import { Hono } from "hono";
import { FeedbackRequestSchema } from "@ai-smart-router/shared";
import { authMiddleware, forbiddenHeadersMiddleware } from "../../auth/middleware";
import { RouterError } from "../../errors";
import type { AppContext } from "../../middleware";
import { D1ExperimentStore } from "../../experiments/store";
import { D1AdaptiveStore } from "../../adaptive/store";
import { isApplicationJson, readJsonBody } from "../../util/body";

export const feedback = new Hono<AppContext>();

/** Feedback bodies are tiny by construction; anything larger is abuse. */
const FEEDBACK_BODY_MAX_BYTES = 4_096;

feedback.use("*", forbiddenHeadersMiddleware());
feedback.use("*", authMiddleware(["feedback", "admin"]));

/** The single non-oracular denial for missing/cross-project requests. */
const NO_ELIGIBLE_OBSERVATION = "no eligible request for feedback";

feedback.post("/", async (c) => {
  const auth = c.get("auth");
  if (auth === undefined) {
    throw new RouterError("router_internal_error", "authentication context missing");
  }
  const contentType = c.req.header("content-type") ?? "";
  if (!isApplicationJson(contentType)) {
    throw new RouterError("router_validation_failed", "content-type must be application/json");
  }
  const body = await readJsonBody(c.req.raw, FEEDBACK_BODY_MAX_BYTES);
  const parsed = FeedbackRequestSchema.safeParse(body);
  if (!parsed.success) {
    throw new RouterError(
      "router_validation_failed",
      "feedback body failed schema validation",
      parsed.error.issues.map((issue) => ({
        path: issue.path.map(String).join(".") || "(root)",
        code: issue.code,
      })),
    );
  }
  const input = parsed.data;

  const store = new D1ExperimentStore(c.env.DB);
  const observation = await store.observationForRequest(auth.project.id, input.request_id);

  if (observation !== null) {
    // Stage-4 experiment path (unchanged): idempotent insert, then
    // classify the replay.
    const inserted = await store.insertOutcome({
      id: crypto.randomUUID(),
      projectId: auth.project.id,
      requestId: input.request_id,
      experimentId: observation.experimentId,
      cohort: observation.cohort,
      signalType: input.signal_type,
      reward: input.reward,
      validatorVersion: input.validator_version,
      idempotencyKey: input.idempotency_key ?? null,
      createdAt: Date.now(),
    });
    if (inserted) {
      return c.json({ accepted: true, request_id: input.request_id }, 202);
    }
    const requestReplay = await store.outcomeForReplay(
      auth.project.id,
      input.request_id,
      input.signal_type,
    );
    const idempotencyReplay =
      requestReplay === null && input.idempotency_key !== undefined
        ? await store.outcomeByIdempotencyKey(auth.project.id, input.idempotency_key)
        : null;
    const existing = requestReplay ?? idempotencyReplay;
    const identical =
      existing !== null &&
      existing.requestId === input.request_id &&
      existing.signalType === input.signal_type &&
      existing.reward === input.reward &&
      existing.validatorVersion === input.validator_version;
    if (!identical) {
      throw new RouterError(
        "router_feedback_conflict",
        "feedback already recorded for this request with different values",
      );
    }
    return c.json({ accepted: true, replay: true, request_id: input.request_id }, 200);
  }

  // Stage-5 adaptive path (ADR-0011 D9): accept a same-project adaptive
  // observation with the same bounded replay semantics. Cross-project and
  // unknown requests keep one identical non-oracular denial.
  const adaptiveStore = new D1AdaptiveStore(c.env.DB);
  const adaptiveObservation = await adaptiveStore.observationForRequest(
    auth.project.id,
    input.request_id,
  );
  if (adaptiveObservation === null) {
    throw new RouterError("router_policy_denied", NO_ELIGIBLE_OBSERVATION);
  }

  const adaptiveInserted = await adaptiveStore.insertOutcome({
    id: crypto.randomUUID(),
    projectId: auth.project.id,
    pool: adaptiveObservation.pool,
    requestId: input.request_id,
    runId: adaptiveObservation.runId,
    cohort: adaptiveObservation.cohort,
    signalType: input.signal_type,
    reward: input.reward,
    validatorVersion: input.validator_version,
    idempotencyKey: input.idempotency_key ?? null,
    createdAt: Date.now(),
  });
  if (adaptiveInserted) {
    return c.json({ accepted: true, request_id: input.request_id }, 202);
  }
  const adaptiveReplay = await adaptiveStore.outcomeForReplay(
    auth.project.id,
    input.request_id,
    input.signal_type,
  );
  const adaptiveIdemReplay =
    adaptiveReplay === null && input.idempotency_key !== undefined
      ? await adaptiveStore.outcomeByIdempotencyKey(auth.project.id, input.idempotency_key)
      : null;
  const adaptiveExisting = adaptiveReplay ?? adaptiveIdemReplay;
  const adaptiveIdentical =
    adaptiveExisting !== null &&
    adaptiveExisting.requestId === input.request_id &&
    adaptiveExisting.pool === adaptiveObservation.pool &&
    adaptiveExisting.signalType === input.signal_type &&
    adaptiveExisting.reward === input.reward &&
    adaptiveExisting.validatorVersion === input.validator_version;
  if (!adaptiveIdentical) {
    throw new RouterError(
      "router_feedback_conflict",
      "feedback already recorded for this request with different values",
    );
  }
  return c.json({ accepted: true, replay: true, request_id: input.request_id }, 200);
});
