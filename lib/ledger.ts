/**
 * ============================================================================
 *  lib/ledger.ts  —  WHO SPENT WHAT
 * ============================================================================
 *
 *  Project #3 built an audit log for PERMISSION: the `approvals` table answers
 *  "who said yes to that?". This is the audit log for MONEY, and it answers a
 *  question project #4 could not:
 *
 *      "Which server cost me money last Tuesday, and why?"
 *
 *  Every row here is one model call that a SERVER asked this host to make.
 *  Refusals get rows too — see the note on `recordDraw`.
 */

import { db } from "./db";
import { DEFAULT_CEILING_CENTS } from "./spend-gate";
import type { TokenUsage } from "./agent-loop";

export type LedgerEntry = {
  id: number;
  run_id: string | null;
  server_key: string;
  server_label: string | null;
  tool_name: string | null;
  model: string;
  estimated_cents: number;
  actual_cents: number;
  decision: "allowed" | "refused";
  reason: string | null;
  input_tokens: number;
  output_tokens: number;
  cache_write_tokens: number;
  cache_read_tokens: number;
  round: number;
  created_at: string;
};

/**
 * Write one draw to the ledger.
 *
 * ⚠️ REFUSALS ARE RECORDED, with `actual_cents = 0`.
 *
 * It would be tidier to log only the calls that happened. It would also make
 * the two most interesting questions unanswerable:
 *
 *    "Is my ceiling doing anything?"       — needs the refusals
 *    "Is this server behaving?"            — needs the refusals
 *
 * A ledger with no refusals in it is indistinguishable from a ledger whose
 * gate is switched off, and you would not find out until the bill arrived.
 */
export async function recordDraw(args: {
  runId?: string | null;
  serverKey: string;
  serverLabel?: string;
  toolName?: string;
  model: string;
  estimatedCents: number;
  actualCents: number;
  decision: "allowed" | "refused";
  reason?: string;
  usage?: TokenUsage;
  round?: number;
}): Promise<void> {
  const sql = db();
  const usage = args.usage ?? {
    inputTokens: 0,
    outputTokens: 0,
    cacheWriteTokens: 0,
    cacheReadTokens: 0,
  };
  await sql`
    insert into ledger_entries (
      run_id, server_key, server_label, tool_name, model,
      estimated_cents, actual_cents, decision, reason,
      input_tokens, output_tokens, cache_write_tokens, cache_read_tokens, round
    ) values (
      ${args.runId ?? null}, ${args.serverKey}, ${args.serverLabel ?? null},
      ${args.toolName ?? null}, ${args.model},
      ${args.estimatedCents}, ${args.actualCents}, ${args.decision}, ${args.reason ?? null},
      ${usage.inputTokens}, ${usage.outputTokens},
      ${usage.cacheWriteTokens}, ${usage.cacheReadTokens},
      ${args.round ?? 1}
    )
  `;
}

/**
 * The headline query: spend grouped by the server that asked for it.
 *
 * This is the one that justifies the whole table. Project #4's meter could say
 * "this run cost 83,000 tokens"; it could not say "and 14% of that was the
 * pantry asking you to think on its behalf."
 */
export async function spendByServer(): Promise<
  {
    server_key: string;
    server_label: string | null;
    allowed: number;
    refused: number;
    spent_cents: number;
    /** What the refusals WOULD have cost. The value the ceiling is earning. */
    refused_cents: number;
  }[]
> {
  const sql = db();
  return (await sql`
    select server_key,
           max(server_label) as server_label,
           count(*) filter (where decision = 'allowed')::int as allowed,
           count(*) filter (where decision = 'refused')::int as refused,
           coalesce(sum(actual_cents), 0)::real as spent_cents,
           coalesce(sum(estimated_cents) filter (where decision = 'refused'), 0)::real as refused_cents
      from ledger_entries
     group by server_key
     order by spent_cents desc
  `) as {
    server_key: string;
    server_label: string | null;
    allowed: number;
    refused: number;
    spent_cents: number;
    refused_cents: number;
  }[];
}

/** The most recent draws, newest first. What the ledger panel renders. */
export async function recentDraws(limit = 25): Promise<LedgerEntry[]> {
  const sql = db();
  return (await sql`
    select * from ledger_entries order by id desc limit ${limit}
  `) as LedgerEntry[];
}

/** Everything one run's servers asked for. */
export async function drawsForRun(runId: string): Promise<LedgerEntry[]> {
  const sql = db();
  return (await sql`
    select * from ledger_entries where run_id = ${runId} order by id asc
  `) as LedgerEntry[];
}

// ---------------------------------------------------------------------------
// Ceilings
// ---------------------------------------------------------------------------

/**
 * What this server is allowed to spend per request.
 *
 * Falls back to the default rather than erroring on an unknown server, because
 * "a server I have never configured" is the common case and refusing to answer
 * would mean the gate cannot run at all. Unknown means default, not denied.
 */
export async function ceilingFor(serverKey: string): Promise<number> {
  const sql = db();
  const rows = (await sql`
    select ceiling_cents from server_ceilings where server_key = ${serverKey}
  `) as { ceiling_cents: number }[];
  return rows[0]?.ceiling_cents ?? DEFAULT_CEILING_CENTS;
}

/** Set a server's ceiling. This is what the demo turns down to two cents. */
export async function setCeiling(
  serverKey: string,
  ceilingCents: number,
  note?: string,
): Promise<void> {
  const sql = db();
  await sql`
    insert into server_ceilings (server_key, ceiling_cents, note)
    values (${serverKey}, ${ceilingCents}, ${note ?? null})
    on conflict (server_key) do update
      set ceiling_cents = excluded.ceiling_cents,
          note          = excluded.note,
          updated_at    = now()
  `;
}

export async function listCeilings(): Promise<
  { server_key: string; ceiling_cents: number; note: string | null }[]
> {
  const sql = db();
  return (await sql`
    select server_key, ceiling_cents, note from server_ceilings order by server_key
  `) as { server_key: string; ceiling_cents: number; note: string | null }[];
}

// ---------------------------------------------------------------------------
// Grants — the asynchronous half of the gate
// ---------------------------------------------------------------------------

/**
 * A human said "yes, this once."
 *
 * See the long note in lib/spend-gate.ts about why approval here is
 * asynchronous: the server holding the tool call open cannot wait for a human,
 * so the refusal is immediate and the permission arrives in time for the
 * agent's next attempt.
 */
export async function grantAllowance(args: {
  serverKey: string;
  maxCents: number;
  reason?: string;
}): Promise<number> {
  const sql = db();
  const rows = (await sql`
    insert into spend_grants (server_key, max_cents, reason)
    values (${args.serverKey}, ${args.maxCents}, ${args.reason ?? null})
    returning id
  `) as { id: number }[];
  return rows[0].id;
}

/** The oldest unspent grant for this server, if there is one. */
export async function openGrantFor(
  serverKey: string,
): Promise<{ id: number; maxCents: number } | null> {
  const sql = db();
  const rows = (await sql`
    select id, max_cents from spend_grants
     where server_key = ${serverKey} and consumed_at is null
     order by created_at asc
     limit 1
  `) as { id: number; max_cents: number }[];
  const row = rows[0];
  return row ? { id: row.id, maxCents: row.max_cents } : null;
}

/**
 * Spend a grant.
 *
 * ⚠️ `and consumed_at is null` in the WHERE clause, not just a status check
 * beforehand. The read and the write are ONE statement, so two concurrent
 * sub-agents cannot both spend the same allowance — project #3's atomic
 * cookie-jar update, applied to money.
 *
 * Returns false when somebody else got there first, and the caller treats that
 * exactly like having no grant at all.
 */
export async function consumeGrant(grantId: number, runId?: string): Promise<boolean> {
  const sql = db();
  const rows = (await sql`
    update spend_grants
       set consumed_at = now(), consumed_by = ${runId ?? null}
     where id = ${grantId} and consumed_at is null
     returning id
  `) as { id: number }[];
  return rows.length > 0;
}

/** Refusals a human has not yet answered — the cards the UI shows. */
export async function pendingRefusals(limit = 10): Promise<LedgerEntry[]> {
  const sql = db();
  return (await sql`
    select l.* from ledger_entries l
     where l.decision = 'refused'
       and not exists (
         select 1 from spend_grants g
          where g.server_key = l.server_key
            and g.created_at > l.created_at
       )
     order by l.id desc
     limit ${limit}
  `) as LedgerEntry[];
}
