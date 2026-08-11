/**
 * ============================================================================
 *  app/api/resume/route.ts  —  the other side of the pause
 * ============================================================================
 *
 * A completely separate HTTP request from the one that started the run. It
 * might land on a different machine. It might arrive five minutes later, or
 * tomorrow. Nothing is alive in between — no held connection, no background
 * job, no in-memory queue.
 *
 * In project #3 the reconstruction was four lines:
 *
 *     const run = await getRun(runId);           // the whole agent, from Postgres
 *     const results = await resolve(run.pending, decisions);
 *     const messages = [...run.messages, toolResultMessage(results)];
 *     runAgentLoop({ messages, ... });           // ...and it just carries on
 *
 * In project #4 it is the same four lines, except that line two might mean
 * "restart two sub-agents, wait for them to finish their remaining work, and
 * collect their reports" — and line one might be pulling three frozen agents
 * out of a jsonb column. See `resolveApproval` in lib/crew.ts.
 *
 * ---------------------------------------------------------------------------
 *  WHAT THIS HANDLER STILL OWNS
 * ---------------------------------------------------------------------------
 *
 * Three things, all of them about the HTTP boundary rather than about agents:
 *
 *  - the 409 on a double-clicked Approve, so a gated tool cannot run twice
 *  - the audit log, written BEFORE anything runs, so that if the tool then
 *    explodes you still know who said yes
 *  - fail-closed: a decision that never arrived is a DENY, not an approve
 */

import { isDatabaseConfigured } from "@/lib/db";
import { loadResumableRun, resumeRun, stripState } from "@/lib/run-driver";
import { finishRun, recordApproval } from "@/lib/runs";

export const runtime = "nodejs";
export const maxDuration = 60;

type ResumeBody = {
  runId?: string;
  /** Map of tool_use_id -> the human's decision. */
  decisions?: Record<string, "approved" | "denied">;
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
};

export async function POST(request: Request) {
  if (!isDatabaseConfigured()) {
    return Response.json({ error: "DATABASE_URL is not set." }, { status: 500 });
  }

  let body: ResumeBody;
  try {
    body = (await request.json()) as ResumeBody;
  } catch {
    return Response.json({ error: "Body must be JSON." }, { status: 400 });
  }

  const runId = body.runId ?? "";
  if (!runId) return Response.json({ error: "runId is required." }, { status: 400 });

  const loaded = await loadResumableRun(runId);
  if ("error" in loaded) {
    return Response.json({ error: loaded.error }, { status: loaded.status });
  }
  const run = loaded.run;

  const decisions = body.decisions ?? {};

  // -------------------------------------------------------------------
  // The audit log, written before anything runs.
  //
  // `run.pending` holds every call the human was shown. On a delegated run
  // those calls came from SUB-AGENTS, and each one carries an `origin` — so the
  // approvals table records not just "somebody approved emptying jar 38" but
  // which worker asked and what it was working on. Six months later that is the
  // difference between an audit trail and a list of timestamps.
  // -------------------------------------------------------------------
  for (const call of run.pending ?? []) {
    if (!call.requiresApproval) continue;
    await recordApproval({
      runId,
      toolUseId: call.id,
      toolName: call.name,
      toolArgs: call.args,
      reason: call.origin
        ? `[sub-agent "${call.origin.task}"] ${call.origin.rationale ?? call.reason ?? ""}`.trim()
        : call.reason,
      // Fail closed: anything that isn't an explicit "approved" is a no.
      decision: decisions[call.id] === "approved" ? "approved" : "denied",
    });
  }

  const encoder = new TextEncoder();

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: unknown) => {
        controller.enqueue(encoder.encode(JSON.stringify(event) + "\n"));
      };

      try {
        for await (const event of resumeRun({
          run,
          decisions,
          options: { effort: body.effort, stream: true },
        })) {
          send(stripState(event));
        }
      } catch (error) {
        const message = (error as Error).message;
        await finishRun({ runId, status: "error", detail: message }).catch(() => {});
        send({ type: "error", message });
      } finally {
        controller.close();
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
    },
  });
}
