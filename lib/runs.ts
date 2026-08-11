/**
 * ============================================================================
 *  lib/runs.ts  —  reading and writing the notebook
 * ============================================================================
 *
 * Every SQL statement in the app lives here or in app/api/jar/route.ts, so
 * there is exactly one place to look when you want to know what gets stored.
 *
 * ⚠️ SERVER-SIDE ONLY.
 */

import type Anthropic from "@anthropic-ai/sdk";
import { db } from "./db";
import type { LoopEvent, PausedChild, PendingCall, TokenUsage } from "./agent-loop";

export type RunStatus = "running" | "awaiting_approval" | "done" | "error";

export type RunRow = {
  id: string;
  conversation_id: string;
  status: RunStatus;
  prompt: string;
  model: string;
  effort: string | null;
  messages: Anthropic.MessageParam[];
  pending: PendingCall[] | null;
  final_text: string | null;
  stop_reason: string | null;
  detail: string | null;
  iterations: number;
  input_tokens: number;
  output_tokens: number;
  cache_write_tokens: number;
  cache_read_tokens: number;
  // ---- project #4 ----
  parent_run_id: string | null;
  depth: number;
  task: string | null;
  /** Reports from sub-agents that finished before the pause. Keyed by tool_use id. */
  partial_results: Record<string, { text: string; isError: boolean }> | null;
  /** Sub-agents frozen mid-task, with their whole state, so they can be restarted. */
  paused_children: PausedChild[] | null;
  created_at: string;
  updated_at: string;
};

// ---------------------------------------------------------------------------
// Conversations
// ---------------------------------------------------------------------------

export async function createConversation(title?: string): Promise<string> {
  const sql = db();
  const rows = (await sql`
    insert into conversations (title) values (${title ?? null})
    returning id
  `) as { id: string }[];
  return rows[0].id;
}

export async function conversationExists(id: string): Promise<boolean> {
  const sql = db();
  const rows = (await sql`select 1 from conversations where id = ${id}`) as unknown[];
  return rows.length > 0;
}

export async function appendChatMessage(
  conversationId: string,
  role: "user" | "assistant",
  content: string,
  runId?: string,
): Promise<void> {
  const sql = db();
  await sql`
    insert into chat_messages (conversation_id, role, content, run_id)
    values (${conversationId}, ${role}, ${content}, ${runId ?? null})
  `;
  await sql`update conversations set updated_at = now() where id = ${conversationId}`;
}

// ---------------------------------------------------------------------------
// Runs
// ---------------------------------------------------------------------------

export async function createRun(args: {
  conversationId: string;
  prompt: string;
  model: string;
  effort: string;
  messages: Anthropic.MessageParam[];
}): Promise<string> {
  const sql = db();
  const rows = (await sql`
    insert into runs (conversation_id, status, prompt, model, effort, messages, depth)
    values (
      ${args.conversationId},
      'running',
      ${args.prompt},
      ${args.model},
      ${args.effort},
      ${JSON.stringify(args.messages)}::jsonb,
      0
    )
    returning id
  `) as { id: string }[];
  return rows[0].id;
}

/**
 * ---- project #5 ----
 * Record whether this run was given the `spawn_agent` tool.
 *
 * Set by lib/run-driver.ts rather than by `createRun`, because `delegate` is a
 * drive-time option and the row already exists by then — and because putting it
 * in the one drive-and-persist path means all four callers get it without any
 * of them remembering to.
 *
 * The replay eval runner needs it: scoring a delegation-only case against a
 * single-agent tape is not a failure, it is the wrong tape.
 */
export async function setRunMode(runId: string, mode: "single" | "crew"): Promise<void> {
  const sql = db();
  await sql`update runs set mode = ${mode} where id = ${runId}`;
}

export async function getRun(runId: string): Promise<RunRow | null> {
  const sql = db();
  const rows = (await sql`select * from runs where id = ${runId}`) as RunRow[];
  return rows[0] ?? null;
}

/**
 * Freeze a run mid-flight.
 *
 * This single function IS the pause. `messages` is the loop's entire state, so
 * writing it here is enough to reconstruct the agent later, in a different
 * process, on a different machine.
 */
export async function pauseRunForApproval(args: {
  runId: string;
  messages: Anthropic.MessageParam[];
  pending: PendingCall[];
  iterations: number;
  usage: TokenUsage;
  /**
   * ---- project #4 ----
   * Reports from sub-agents that finished BEFORE this pause, and the ones that
   * are frozen in the middle of it.
   *
   * These two fields are what make a pause survivable in a tree rather than
   * just in a single agent. Without `partial`, saying yes re-runs finished
   * workers; without `children`, there is nothing to say yes *to* — the
   * stopped worker's mind would be gone the moment the HTTP request ended.
   */
  partial?: Record<string, { text: string; isError: boolean }> | null;
  children?: PausedChild[] | null;
}): Promise<void> {
  const sql = db();
  await sql`
    update runs set
      status             = 'awaiting_approval',
      messages           = ${JSON.stringify(args.messages)}::jsonb,
      pending            = ${JSON.stringify(args.pending)}::jsonb,
      partial_results    = ${args.partial ? JSON.stringify(args.partial) : null}::jsonb,
      paused_children    = ${args.children ? JSON.stringify(args.children) : null}::jsonb,
      iterations         = ${args.iterations},
      input_tokens       = input_tokens + ${args.usage.inputTokens},
      output_tokens      = output_tokens + ${args.usage.outputTokens},
      cache_write_tokens = cache_write_tokens + ${args.usage.cacheWriteTokens},
      cache_read_tokens  = cache_read_tokens + ${args.usage.cacheReadTokens},
      updated_at         = now()
    where id = ${args.runId}
  `;
}

// ---------------------------------------------------------------------------
//  PROJECT #4 — sub-agent runs.
// ---------------------------------------------------------------------------

/**
 * Give a sub-agent a row of its own.
 *
 * Note that the id is supplied by the CALLER rather than generated by Postgres.
 * lib/crew.ts mints the child's run id the instant it decides to hire one, and
 * every event that child emits is stamped with it — long before any of this
 * reaches a database. Letting the database choose the id instead would mean a
 * window where events exist for a run that has no row, which is exactly the
 * window a serverless function likes to die in.
 */
export async function createSubRun(args: {
  runId: string;
  conversationId: string;
  parentRunId: string;
  depth: number;
  task: string;
  model: string;
  effort: string;
}): Promise<void> {
  const sql = db();
  await sql`
    insert into runs (id, conversation_id, parent_run_id, depth, task, status, prompt, model, effort)
    values (
      ${args.runId}, ${args.conversationId}, ${args.parentRunId}, ${args.depth},
      ${args.task}, 'running', ${args.task}, ${args.model}, ${args.effort}
    )
    on conflict (id) do nothing
  `;
}

/** A sub-agent finished. Its report is its `final_text`, exactly like any other run. */
export async function finishSubRun(args: {
  runId: string;
  report: string;
  stopReason: string;
  iterations: number;
  usage: TokenUsage;
}): Promise<void> {
  const sql = db();
  await sql`
    update runs set
      status             = 'done',
      final_text         = ${args.report},
      stop_reason        = ${args.stopReason},
      iterations         = greatest(iterations, ${args.iterations}),
      input_tokens       = ${args.usage.inputTokens},
      output_tokens      = ${args.usage.outputTokens},
      cache_write_tokens = ${args.usage.cacheWriteTokens},
      cache_read_tokens  = ${args.usage.cacheReadTokens},
      updated_at         = now()
    where id = ${args.runId}
  `;
}

/** Mark a sub-agent as waiting on the human at the top of the tree. */
export async function pauseSubRun(args: {
  runId: string;
  messages: Anthropic.MessageParam[];
  pending: PendingCall[];
  iterations: number;
  usage: TokenUsage;
}): Promise<void> {
  const sql = db();
  await sql`
    update runs set
      status             = 'awaiting_approval',
      messages           = ${JSON.stringify(args.messages)}::jsonb,
      pending            = ${JSON.stringify(args.pending)}::jsonb,
      iterations         = ${args.iterations},
      input_tokens       = ${args.usage.inputTokens},
      output_tokens      = ${args.usage.outputTokens},
      cache_write_tokens = ${args.usage.cacheWriteTokens},
      cache_read_tokens  = ${args.usage.cacheReadTokens},
      updated_at         = now()
    where id = ${args.runId}
  `;
}

/**
 * How many sub-agents this run has hired, ever.
 *
 * Used to re-scope the spawn cap across a resume. Counted here rather than
 * inferred from the pause, because a pause only knows about the batch it
 * froze — see the note at the call site in lib/run-driver.ts.
 */
export async function countSubRuns(parentRunId: string): Promise<number> {
  const sql = db();
  const rows = (await sql`
    select count(*)::int as n from runs where parent_run_id = ${parentRunId}
  `) as { n: number }[];
  return rows[0]?.n ?? 0;
}

/** Every sub-agent hired by one run, oldest first. The tree, one level down. */
export async function listSubRuns(parentRunId: string) {
  const sql = db();
  return (await sql`
    select id, task, depth, status, stop_reason, final_text, iterations,
           input_tokens, output_tokens, cache_write_tokens, cache_read_tokens,
           created_at,
           (select count(*)::int from trace_events t where t.run_id = r.id) as event_count
      from runs r
     where parent_run_id = ${parentRunId}
     order by created_at asc
  `) as {
    id: string;
    task: string | null;
    depth: number;
    status: RunStatus;
    stop_reason: string | null;
    final_text: string | null;
    iterations: number;
    input_tokens: number;
    output_tokens: number;
    cache_write_tokens: number;
    cache_read_tokens: number;
    created_at: string;
    event_count: number;
  }[];
}

export async function finishRun(args: {
  runId: string;
  status: "done" | "error";
  messages?: Anthropic.MessageParam[];
  finalText?: string;
  stopReason?: string;
  detail?: string;
  iterations?: number;
  usage?: TokenUsage;
}): Promise<void> {
  const sql = db();
  const usage = args.usage ?? {
    inputTokens: 0,
    outputTokens: 0,
    cacheWriteTokens: 0,
    cacheReadTokens: 0,
  };
  await sql`
    update runs set
      status             = ${args.status},
      messages           = coalesce(${args.messages ? JSON.stringify(args.messages) : null}::jsonb, messages),
      pending            = null,
      final_text         = ${args.finalText ?? null},
      stop_reason        = ${args.stopReason ?? null},
      detail             = ${args.detail ?? null},
      iterations         = greatest(iterations, ${args.iterations ?? 0}),
      input_tokens       = input_tokens + ${usage.inputTokens},
      output_tokens      = output_tokens + ${usage.outputTokens},
      cache_write_tokens = cache_write_tokens + ${usage.cacheWriteTokens},
      cache_read_tokens  = cache_read_tokens + ${usage.cacheReadTokens},
      updated_at         = now()
    where id = ${args.runId}
  `;
}

// ---------------------------------------------------------------------------
// The trace
// ---------------------------------------------------------------------------

/**
 * Append one loop event to the run's permanent trace.
 *
 * `seq` is supplied by the caller and increments across the WHOLE run,
 * including across resumes — so replay reads events back in the order they
 * actually happened, not in the order of two separate HTTP requests.
 *
 * `approval_required` and `done` events carry the entire `messages` array.
 * Storing that in every trace row would duplicate the conversation once per
 * event, so it is stripped here — `runs.messages` already holds it.
 */
export async function recordEvent(
  runId: string,
  seq: number,
  event: LoopEvent,
): Promise<void> {
  const sql = db();
  const slim = { ...event } as Record<string, unknown>;
  delete slim.messages;
  await sql`
    insert into trace_events (run_id, seq, event)
    values (${runId}, ${seq}, ${JSON.stringify(slim)}::jsonb)
    on conflict (run_id, seq) do nothing
  `;
}

export async function nextSeq(runId: string): Promise<number> {
  const sql = db();
  const rows = (await sql`
    select coalesce(max(seq), -1) + 1 as next from trace_events where run_id = ${runId}
  `) as { next: number }[];
  return rows[0].next;
}

export async function getTrace(
  runId: string,
): Promise<{ seq: number; event: LoopEvent }[]> {
  const sql = db();
  const rows = (await sql`
    select seq, event from trace_events where run_id = ${runId} order by seq asc
  `) as { seq: number; event: LoopEvent }[];
  return rows;
}

// ---------------------------------------------------------------------------
// Approvals — the audit log
// ---------------------------------------------------------------------------

export async function recordApproval(args: {
  runId: string;
  toolUseId: string;
  toolName: string;
  toolArgs: unknown;
  reason?: string;
  decision: "approved" | "denied";
}): Promise<void> {
  const sql = db();
  await sql`
    insert into approvals (run_id, tool_use_id, tool_name, args, reason, decision)
    values (
      ${args.runId},
      ${args.toolUseId},
      ${args.toolName},
      ${JSON.stringify(args.toolArgs ?? null)}::jsonb,
      ${args.reason ?? null},
      ${args.decision}
    )
  `;
}

export async function listApprovals(runId: string) {
  const sql = db();
  return (await sql`
    select tool_use_id, tool_name, args, reason, decision, decided_at
      from approvals where run_id = ${runId} order by id asc
  `) as {
    tool_use_id: string;
    tool_name: string;
    args: unknown;
    reason: string | null;
    decision: "approved" | "denied";
    decided_at: string;
  }[];
}

// ---------------------------------------------------------------------------
// Reading history back — conversations, runs, replay
// ---------------------------------------------------------------------------

/**
 * The most recent TOP-LEVEL runs.
 *
 * `where r.parent_run_id is null` is the whole project #4 change here, and it
 * is worth a sentence. Once one run can hire eight others, a naive "latest 25
 * runs" list is three orchestrators and twenty-two workers with no indication
 * of which belongs to whom — the replay picker fills up with sub-agents and the
 * actual conversations scroll off the bottom.
 *
 * Workers are reached by expanding their parent. See `listSubRuns`.
 */
export async function listRuns(limit = 25) {
  const sql = db();
  return (await sql`
    select r.id, r.conversation_id, r.status, r.prompt, r.stop_reason,
           r.iterations, r.final_text, r.created_at,
           (select count(*)::int from approvals a where a.run_id = r.id) as approval_count,
           (select count(*)::int from trace_events t where t.run_id = r.id) as event_count,
           (select count(*)::int from runs c where c.parent_run_id = r.id) as sub_agent_count,
           (select coalesce(sum(c.input_tokens + c.output_tokens + c.cache_write_tokens + c.cache_read_tokens), 0)::int
              from runs c where c.parent_run_id = r.id) as sub_agent_tokens,
           (r.input_tokens + r.output_tokens + r.cache_write_tokens + r.cache_read_tokens) as own_tokens
      from runs r
     where r.parent_run_id is null
     order by r.created_at desc
     limit ${limit}
  `) as {
    id: string;
    conversation_id: string;
    status: RunStatus;
    prompt: string;
    stop_reason: string | null;
    iterations: number;
    final_text: string | null;
    created_at: string;
    approval_count: number;
    event_count: number;
    sub_agent_count: number;
    sub_agent_tokens: number;
    own_tokens: number;
  }[];
}

export async function getConversationHistory(
  conversationId: string,
): Promise<{ role: "user" | "assistant"; content: string }[]> {
  const sql = db();
  return (await sql`
    select role, content from chat_messages
     where conversation_id = ${conversationId}
     order by id asc
  `) as { role: "user" | "assistant"; content: string }[];
}

export async function getJarState(): Promise<{ cookies: number; events: number }> {
  const sql = db();
  const jar = (await sql`select cookies from jar_state where id = 'default'`) as {
    cookies: number;
  }[];
  const ev = (await sql`select count(*)::int as n from jar_events`) as { n: number }[];
  return { cookies: jar[0]?.cookies ?? 0, events: ev[0]?.n ?? 0 };
}
