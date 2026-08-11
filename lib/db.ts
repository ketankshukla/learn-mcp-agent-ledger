/**
 * ============================================================================
 *  lib/db.ts  —  PHASE 1: the notebook
 * ============================================================================
 *
 * WHY THIS FILE EXISTS
 * --------------------
 * Project #1 ended with a confession. Its cookie jar was a plain variable:
 *
 *     let cookiesInJar = 12;
 *
 * That works perfectly on your laptop, where there is one process. On Vercel
 * there are many machines, each with its own copy of that variable, and they
 * fall asleep. Add 20 cookies, ask again, and a *different* machine answers
 * "12" — it never heard of the first one. Project #1 called that a sandcastle
 * and left it in deliberately, as a lesson.
 *
 * This file is the tide-proof version. Everything this app remembers — the
 * cookie jar, every conversation, every run, every step of every run, every
 * approve/deny decision, every eval score — lives here instead.
 *
 * ---------------------------------------------------------------------------
 *  WHY THE *SERVERLESS* DRIVER, AND NOT ORDINARY `pg`
 * ---------------------------------------------------------------------------
 *
 * The normal way to talk to Postgres is a connection POOL: you open, say, 10
 * TCP connections once when your server boots, and every request borrows one.
 * That's a great design — for a server that boots once and runs for months.
 *
 * A serverless function is the opposite. It boots, handles one request, and
 * may be frozen or thrown away. "Open a pool at boot" now means "open a pool
 * per request." Postgres has a hard cap on simultaneous connections (Neon's
 * free tier is ~100 via the pooler), and a spike of traffic walks straight
 * into it:
 *
 *     FATAL: sorry, too many clients already
 *
 * `@neondatabase/serverless` sidesteps the whole problem by not holding a
 * connection at all. Each query is an ordinary HTTPS request to Neon's SQL
 * endpoint. No pool, no sockets to leak, nothing to clean up — and it works
 * unchanged in a route handler, in a script, and at the edge.
 *
 * The tradeoff, and it is a real one: each query is a separate HTTP round
 * trip, so there is no interactive transaction. You cannot BEGIN, read a row,
 * think about it, and then UPDATE inside the same transaction. Two ways
 * around that, both used in this project:
 *
 *   1. `sql.transaction([...])` — send several statements as one atomic batch.
 *   2. Do the read and the write in ONE statement. See the cookie jar's
 *      `update ... set cookies = cookies - $1 ... returning cookies`, which is
 *      atomic *because* it's a single statement. Two people eating cookies at
 *      the same instant cannot lose one.
 *
 * ---------------------------------------------------------------------------
 *  ⚠️ SERVER-SIDE ONLY
 * ---------------------------------------------------------------------------
 *
 * DATABASE_URL contains a password. This module must only ever be imported
 * from a route handler or a terminal script. A database URL that reaches the
 * browser bundle is a public database.
 */

import { neon } from "@neondatabase/serverless";
import { PANTRY_JARS } from "./pantry";

/**
 * The one query function.
 *
 * Used as a tagged template:
 *
 *     const rows = await sql`select * from runs where id = ${runId}`;
 *
 * Everything you interpolate with `${...}` becomes a bound **parameter**, not
 * pasted-in text. That is not a style preference — it is the entire defence
 * against SQL injection, and it is why this file never builds a query by
 * concatenating strings. `sql` is doing the escaping for you, correctly,
 * every time.
 *
 * Created lazily inside a function rather than at module scope. If it were a
 * top-level `const`, importing this file with DATABASE_URL unset would throw
 * at import time — which on Next.js means a build failure with a stack trace
 * pointing at an import statement instead of a readable message.
 */
let cached: ReturnType<typeof neon> | null = null;

export function db() {
  if (cached) return cached;

  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error(
      "DATABASE_URL is not set. Run `npx vercel env pull .env.local` (or paste a " +
        "Neon connection string into .env.local), then RESTART the dev server — " +
        "env files are read once, at startup.",
    );
  }

  cached = neon(url);
  return cached;
}

/** True when a database is configured. Lets the UI degrade honestly instead of exploding. */
export function isDatabaseConfigured(): boolean {
  return Boolean(process.env.DATABASE_URL);
}

// ---------------------------------------------------------------------------
// THE SCHEMA.
//
// Written as one idempotent script rather than a migration tool, because this
// is a teaching project and you should be able to read the entire shape of the
// app's memory in one screen. `create table if not exists` everywhere means
// running it twice is safe.
// ---------------------------------------------------------------------------

export const SCHEMA_STATEMENTS: string[] = [
  // -------------------------------------------------------------------
  // 1. THE COOKIE JAR — project #1's lie, finally fixed.
  //
  // One row. `id` is a text primary key fixed to 'default' so there is
  // exactly one jar and the row can be upserted without a race.
  // -------------------------------------------------------------------
  `create table if not exists jar_state (
     id         text primary key default 'default',
     cookies    integer not null default 12 check (cookies >= 0),
     updated_at timestamptz not null default now()
   )`,

  `insert into jar_state (id, cookies) values ('default', 12)
     on conflict (id) do nothing`,

  // Every change to the jar, forever. This is what makes `jar_history` a real
  // tool and what `smash_jar` destroys — which is precisely why smash_jar
  // needs a human's permission.
  `create table if not exists jar_events (
     id            bigserial primary key,
     action        text not null,
     count         integer,
     cookies_after integer not null,
     note          text,
     created_at    timestamptz not null default now()
   )`,

  // -------------------------------------------------------------------
  // 2. CONVERSATIONS — so a refresh doesn't wipe everything.
  // -------------------------------------------------------------------
  `create table if not exists conversations (
     id         uuid primary key default gen_random_uuid(),
     title      text,
     created_at timestamptz not null default now(),
     updated_at timestamptz not null default now()
   )`,

  // The human-readable turns: what you typed, what it answered. Distinct from
  // `runs.messages` below, which holds the model's own machine-readable
  // version of the same conversation (with tool_use / tool_result blocks).
  `create table if not exists chat_messages (
     id              bigserial primary key,
     conversation_id uuid not null references conversations(id) on delete cascade,
     role            text not null check (role in ('user','assistant')),
     content         text not null,
     run_id          uuid,
     created_at      timestamptz not null default now()
   )`,

  // -------------------------------------------------------------------
  // 3. RUNS — one trip through the agent loop, and THE RESUME MECHANISM.
  //
  // `messages` is the important column and it deserves a paragraph.
  //
  // The agent loop's entire state is its `messages` array. There is no hidden
  // memory anywhere — not in this app, not on Anthropic's side. So "pause a
  // running agent and resume it in a completely different HTTP request, maybe
  // on a different machine, five minutes later" reduces to: write that array
  // to Postgres, and read it back.
  //
  // That is the whole trick. There is no continuation, no coroutine, no
  // serialized generator. Just an array of messages in a jsonb column.
  // -------------------------------------------------------------------
  // -------------------------------------------------------------------
  //  PROJECT #4 ADDS FOUR COLUMNS TO THIS TABLE, AND THEY ARE THE PROJECT.
  //
  //  `parent_run_id`  — a run can now have a parent. That one nullable
  //                     self-reference turns a flat list of runs into a TREE,
  //                     and a tree is what an orchestrator with sub-agents
  //                     actually is. Everything else here is bookkeeping.
  //
  //  `depth`          — 0 for the orchestrator, 1 for a worker. Stored rather
  //                     than derived because replay reads rows back without
  //                     walking the tree, and a recursive CTE to answer "how
  //                     deep is this?" is a lot of SQL for one integer.
  //
  //  `task`           — the instruction the parent handed this child. This is
  //                     what makes a sub-agent's trace readable a week later:
  //                     "jars 21-40" beats "run 4f3a-...".
  //
  //  `partial_results`— the subtle one, and it exists because of a case that
  //                     took a while to see. The orchestrator spawns three
  //                     workers at once. Worker 2 hits a gated tool and the
  //                     whole tree pauses — but workers 1 and 3 HAVE ALREADY
  //                     FINISHED. Their reports cannot be thrown away (that
  //                     would re-run two agents' worth of work on every
  //                     approval) and cannot be left in memory (the HTTP
  //                     request is about to end). So they are written here,
  //                     keyed by the parent's tool_use id, and picked up on
  //                     resume. See lib/crew.ts.
  //
  //  `paused_children`— which of the parent's spawn_agent calls is waiting on
  //                     which child run. The map that lets resume find the
  //                     child it needs to restart.
  // -------------------------------------------------------------------
  `create table if not exists runs (
     id              uuid primary key default gen_random_uuid(),
     conversation_id uuid not null references conversations(id) on delete cascade,
     status          text not null check (status in ('running','awaiting_approval','done','error')),
     prompt          text not null,
     model           text not null,
     effort          text,
     -- The loop's entire state: Anthropic MessageParam[].
     messages        jsonb not null default '[]'::jsonb,
     -- Tool calls the model asked for, frozen mid-flight, waiting for a human.
     pending         jsonb,
     final_text      text,
     stop_reason     text,
     detail          text,
     iterations      integer not null default 0,
     input_tokens        integer not null default 0,
     output_tokens       integer not null default 0,
     cache_write_tokens  integer not null default 0,
     cache_read_tokens   integer not null default 0,
     -- ---- project #4 ----
     parent_run_id   uuid references runs(id) on delete cascade,
     depth           integer not null default 0,
     task            text,
     partial_results jsonb,
     paused_children jsonb,
     created_at      timestamptz not null default now(),
     updated_at      timestamptz not null default now()
   )`,

  // A fresh clone creates the table above with these columns already in it.
  // An EXISTING project #3 database does not — `create table if not exists`
  // sees a table and does nothing at all, columns included. These five lines
  // are what make `npm run db:init` an upgrade rather than a no-op that leaves
  // you debugging a missing column at runtime.
  `alter table runs add column if not exists parent_run_id uuid references runs(id) on delete cascade`,
  `alter table runs add column if not exists depth integer not null default 0`,
  `alter table runs add column if not exists task text`,
  `alter table runs add column if not exists partial_results jsonb`,
  `alter table runs add column if not exists paused_children jsonb`,

  // "Show me this orchestrator's workers" is the single most common query in
  // the new UI, and it runs on every event of every run.
  `create index if not exists runs_parent_idx on runs (parent_run_id)`,

  // -------------------------------------------------------------------
  // 4. THE TRACE — every event the loop yielded, in order.
  //
  // The loop already yields a stream of small JSON events so the UI can draw
  // itself live. Writing those same events here costs almost nothing and buys
  // replay for free: to watch last Tuesday's run again you just read these
  // rows back in `seq` order. Phase 4 is nearly a `select`.
  // -------------------------------------------------------------------
  `create table if not exists trace_events (
     id         bigserial primary key,
     run_id     uuid not null references runs(id) on delete cascade,
     seq        integer not null,
     event      jsonb not null,
     created_at timestamptz not null default now(),
     unique (run_id, seq)
   )`,

  `create index if not exists trace_events_run_seq_idx on trace_events (run_id, seq)`,

  // -------------------------------------------------------------------
  // 5. APPROVALS — the audit log. Who allowed what, and when.
  //
  // The point of an approval gate isn't only to stop the tool. It's to be able
  // to answer "who said yes to that?" afterwards.
  // -------------------------------------------------------------------
  `create table if not exists approvals (
     id          bigserial primary key,
     run_id      uuid not null references runs(id) on delete cascade,
     tool_use_id text not null,
     tool_name   text not null,
     args        jsonb,
     reason      text,
     decision    text not null check (decision in ('approved','denied')),
     decided_at  timestamptz not null default now()
   )`,

  // -------------------------------------------------------------------
  // 6. EVALS — the report card, kept over time so you can diff runs.
  // -------------------------------------------------------------------
  `create table if not exists eval_runs (
     id          uuid primary key default gen_random_uuid(),
     label       text,
     model       text not null,
     effort      text,
     attempts    integer not null,
     total       integer not null,
     passed      integer not null,
     pass_rate   real not null,
     created_at  timestamptz not null default now()
   )`,

  `create table if not exists eval_results (
     id           bigserial primary key,
     eval_run_id  uuid not null references eval_runs(id) on delete cascade,
     case_id      text not null,
     attempt      integer not null,
     passed       boolean not null,
     expectation  text not null,
     actual       jsonb,
     detail       text,
     created_at   timestamptz not null default now()
   )`,

  `create index if not exists eval_results_run_idx on eval_results (eval_run_id, case_id)`,

  // Project #4 scores the same suite twice — once with delegation off, once
  // with it on — so a stored result is meaningless without knowing which.
  `alter table eval_runs add column if not exists mode text not null default 'single'`,
  // Token cost per eval run. The whole point of project #4's headline
  // experiment is that pass rate alone is only half the answer.
  `alter table eval_runs add column if not exists input_tokens bigint not null default 0`,
  `alter table eval_runs add column if not exists output_tokens bigint not null default 0`,
  `alter table eval_runs add column if not exists cache_write_tokens bigint not null default 0`,
  `alter table eval_runs add column if not exists cache_read_tokens bigint not null default 0`,

  // -------------------------------------------------------------------
  // 7. THE PANTRY — sixty jars, because one jar is not a big enough job.
  //
  // The static description of each jar (seal, weights, notes) lives in
  // lib/pantry.ts and is deterministic, so the eval suite has an answer key.
  // What lives HERE is the part that changes: how many cookies are actually
  // in each jar right now, and whether somebody has emptied it.
  // -------------------------------------------------------------------
  `create table if not exists pantry_jars (
     id         integer primary key,
     label      text not null,
     cookies    integer not null check (cookies >= 0),
     emptied    boolean not null default false,
     updated_at timestamptz not null default now()
   )`,

  `create table if not exists pantry_events (
     id            bigserial primary key,
     jar_id        integer not null,
     action        text not null,
     cookies_after integer not null,
     -- Nullable, and usually null — and that is worth a sentence. This is an
     -- MCP SERVER. It is reached over HTTP and has no idea which agent, or
     -- which run, is on the other end of the socket; it only sees a tool call.
     -- Attribution lives on the HOST side, in the trace_events table, where
     -- each call is recorded against the run that made it. The column stays
     -- for a caller that chooses to pass one.
     run_id        uuid,
     created_at    timestamptz not null default now()
   )`,

  `create index if not exists pantry_events_jar_idx on pantry_events (jar_id, id)`,

  // ===================================================================
  //  PROJECT #5 — THE LEDGER
  // ===================================================================
  //
  //  Everything above records what OUR agents did. Everything below records
  //  what SOMEBODY ELSE'S SERVER spent, which is a different kind of fact and
  //  deserves its own table rather than a column bolted onto `runs`.
  //
  //  The question these tables exist to answer, which project #4 could not:
  //
  //      "Which server cost me money last Tuesday, and why?"
  // -------------------------------------------------------------------

  // Which run was single-agent and which was a crew. Needed by the replay eval
  // runner: a delegation-only case scored against a single-agent tape is not a
  // failure, it is the wrong tape. See lib/replay-evals.ts.
  `alter table runs add column if not exists mode text not null default 'single'`,

  // -------------------------------------------------------------------
  //  1. THE LEDGER ITSELF. One row per model call a server asked for.
  //
  //  Note that REFUSALS get a row too, with actual_cents = 0. A refusal that
  //  leaves no trace is indistinguishable from a request nobody ever made, and
  //  those are very different facts about your month — one of them means your
  //  ceiling is doing its job, the other means the feature is broken.
  // -------------------------------------------------------------------
  `create table if not exists ledger_entries (
     id              bigserial primary key,
     run_id          uuid references runs(id) on delete cascade,
     -- Which server asked. THE column. Everything else here is detail.
     server_key      text not null,
     server_label    text,
     -- The tool call the sampling request arrived inside.
     tool_name       text,
     model           text not null,
     -- What the host predicted BEFORE spending anything. The gate reads this.
     estimated_cents real not null default 0,
     -- What it actually cost. Zero on a refusal, because refusing is free.
     actual_cents    real not null default 0,
     decision        text not null check (decision in ('allowed','refused')),
     reason          text,
     input_tokens       integer not null default 0,
     output_tokens      integer not null default 0,
     cache_write_tokens integer not null default 0,
     cache_read_tokens  integer not null default 0,
     -- Which round of the multi-round-trip this was.
     round           integer not null default 1,
     created_at      timestamptz not null default now()
   )`,

  `create index if not exists ledger_server_idx on ledger_entries (server_key, created_at desc)`,
  `create index if not exists ledger_run_idx on ledger_entries (run_id)`,

  // -------------------------------------------------------------------
  //  2. THE CEILINGS. Per server, in cents, set by a human.
  //
  //  A row here is the answer to "how much is this server allowed to spend on
  //  one request without asking me?" Stored rather than hard-coded because the
  //  demo is turning one of them down to two cents and watching the host refuse
  //  — and a demo that needs a redeploy is not a demo.
  // -------------------------------------------------------------------
  `create table if not exists server_ceilings (
     server_key    text primary key,
     ceiling_cents real not null default 2.0 check (ceiling_cents >= 0),
     note          text,
     updated_at    timestamptz not null default now()
   )`,

  // -------------------------------------------------------------------
  //  3. ONE-SHOT GRANTS — the asynchronous half of the spend gate.
  //
  //  A sampling request cannot pause and wait for a human the way project #3's
  //  gate did: somebody else's server is holding a tool call open, and freezing
  //  it deadlocks it. So the refusal is SYNCHRONOUS and the approval is not —
  //  a human grants an allowance here, and it is spent by the next attempt.
  //
  //  `consumed_at` rather than a boolean so the audit trail survives: you can
  //  see that a grant was issued at 14:02 and used at 14:03, which is a
  //  different story from one that was issued and never used.
  // -------------------------------------------------------------------
  `create table if not exists spend_grants (
     id           bigserial primary key,
     server_key   text not null,
     -- The most this grant will cover, in cents.
     max_cents    real not null check (max_cents >= 0),
     reason       text,
     created_at   timestamptz not null default now(),
     consumed_at  timestamptz,
     consumed_by  uuid references runs(id) on delete set null
   )`,

  `create index if not exists spend_grants_open_idx
     on spend_grants (server_key, created_at) where consumed_at is null`,
];

/**
 * Create every table. Safe to run repeatedly.
 *
 * Note `sql.query(text)` rather than the tagged template: these statements are
 * literal constants defined above, not user input, and the tagged template
 * form is for interpolating *values*, not whole statements.
 */
export async function initSchema(): Promise<void> {
  const sql = db();
  for (const statement of SCHEMA_STATEMENTS) {
    await sql.query(statement);
  }
  await seedPantry();
}

/**
 * Put the sixty jars in the database.
 *
 * `on conflict (id) do update` on the label but NOT on the cookie count, so
 * re-running `npm run db:init` fixes a renamed jar without silently refilling
 * one an agent legitimately emptied. Idempotent, but not amnesiac.
 */
export async function seedPantry(): Promise<void> {
  const sql = db();
  for (const jar of PANTRY_JARS) {
    await sql`
      insert into pantry_jars (id, label, cookies)
      values (${jar.id}, ${jar.label}, ${jar.cookies})
      on conflict (id) do update set label = excluded.label
    `;
  }
  // The pantry can be resized with PANTRY_JARS (see lib/pantry.ts). Shrinking
  // it must actually shrink it: leaving the old rows behind would mean
  // `list_jars` advertising jars that lib/pantry.ts has never heard of, and
  // `inspect_jar` refusing to describe them. A confusing half-hour.
  await sql`delete from pantry_jars where id > ${PANTRY_JARS.length}`;
}

/**
 * Put every jar back the way lib/pantry.ts says it should be.
 *
 * The eval suite calls this before and after it runs. An eval suite that
 * corrupts the state it measures gives you different scores depending on what
 * you ran last, which is worse than no suite — you would be diffing the
 * leftovers of the previous run against the leftovers of the one before it.
 */
export async function resetPantry(): Promise<void> {
  const sql = db();
  for (const jar of PANTRY_JARS) {
    await sql`
      update pantry_jars
         set cookies = ${jar.cookies}, emptied = false, updated_at = now()
       where id = ${jar.id}
    `;
  }
}
