# 🔨 Build It From Scratch

> The developer walkthrough. Ten stages, every command, and a checkpoint that proves each one before you move on.
>
> **[README.md](README.md)** teaches you *what sampling is and why it needs a gate*. This teaches you *how to build it*, and what breaks while you do.

This project **extends [project #4](https://github.com/ketankshukla/learn-mcp-agent-crew)** rather than starting fresh. You copy its `lib/` wholesale and teach its hand-written MCP client the other half of the protocol. If you haven't built #4, build that first — the loop, the crew, the gate and the notebook are all load-bearing here.

---

## Table of contents

| Stage | What you end up with |
|---|---|
| [0](#stage-0--five-minutes-that-save-you-a-day) | Five minutes that save you a day |
| [1](#stage-1--scaffold-and-inherit) | Scaffold, and inherit project #4 |
| [2](#stage-2--verify-the-apis-from-the-types-on-disk) | **Verified APIs from the types on disk — the finding that changes the design** |
| [3](#stage-3--the-0-eval-runner-first) | The $0 eval runner, first |
| [4](#stage-4--the-ledger-schema) | A schema that answers "who spent what" |
| [5](#stage-5--the-read-only-half) | The read-only half: resources and prompts |
| [6](#stage-6--the-server-that-asks) | The server that asks |
| [7](#stage-7--the-spend-gate) | The spend gate |
| [8](#stage-8--wire-it-into-the-loop) | Wired into the loop, with a live meter |
| [9](#stage-9--the-ui-and-the-dial) | The UI, and the dial |
| [10](#stage-10--verify-and-ship) | Verified and shipped |
| [A](#appendix-a--the-eleven-things-that-actually-broke) | **Appendix A — the eleven things that actually broke** |
| [B](#appendix-b--debugging-playbook) | Appendix B — debugging playbook |
| [C](#appendix-c--command-reference) | Appendix C — command reference |

---

## Stage 0 — Five minutes that save you a day

Before you design anything, find out what you can actually reach.

```bash
for u in "https://learn-mcp-agent-crew.vercel.app/api/pantry" \
         "https://learn-mcp-5-year-old.vercel.app/api/mcp" \
         "https://learn-mcp-agent-guard.vercel.app/api/jar"; do
  echo -n "$u -> "
  curl -s -o /dev/null -w "%{http_code}\n" -X POST "$u" \
    -H 'Content-Type: application/json' \
    -H 'Accept: application/json, text/event-stream' \
    -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1"}}}'
done
```

**Checkpoint — and this time the news is good:**

```
https://learn-mcp-agent-crew.vercel.app/api/pantry     -> 200   open
https://learn-mcp-5-year-old.vercel.app/api/mcp        -> 200   open
https://learn-mcp-agent-guard.vercel.app/api/jar       -> 401   locked
```

Projects #2 and #3 locked their servers and it broke the next project both times. **Project #4 shipped its servers deliberately open, and that decision paid off here** — three of the servers this project wants are reachable with zero setup. Ship yours open too.

Also set up permissions before the first build command, in `.claude/settings.json` — the **project** file, not `settings.local.json`, which the harness rewrites after every approval.

---

## Stage 1 — Scaffold, and inherit

`create-next-app` refuses to scaffold into a folder containing *any* unrecognised file — and yours already has the kickoff document in it. Scaffold to a temp dir and copy in:

```bash
npx create-next-app@latest /tmp/scaffold --typescript --app --tailwind \
  --no-src-dir --use-npm --turbopack --eslint --skip-install
rm -rf /tmp/scaffold/.git
cp -r /tmp/scaffold/. ./
```

Then inherit project #4 wholesale — this is a sequel, not a rewrite:

```bash
git clone --depth 1 https://github.com/ketankshukla/learn-mcp-agent-crew.git /tmp/p4
cp -r /tmp/p4/lib /tmp/p4/scripts .
cp -r /tmp/p4/app/api app/
cp /tmp/p4/app/{Chat.tsx,Replay.tsx,page.tsx,layout.tsx,globals.css} app/
cp /tmp/p4/{tsconfig.json,eslint.config.mjs,.gitignore,.env.example,next.config.ts} .

npm install @anthropic-ai/sdk @neondatabase/serverless @modelcontextprotocol/server mcp-handler zod
npm install -D tsx
```

> ⚠️ `mcp-handler` peer-depends on **`@modelcontextprotocol/server`**, not `@modelcontextprotocol/sdk`.

**Checkpoint:** `npx tsc --noEmit` exits 0 on a clean clone.

---

## Stage 2 — Verify the APIs from the types on disk

**This is the stage that matters.** It has changed the design in all five projects, and this time it changed it most.

```bash
npm ls @anthropic-ai/sdk @modelcontextprotocol/server mcp-handler
grep -rn "createMessage\|registerResource\|registerPrompt\|elicitInput" \
  node_modules/@modelcontextprotocol/server/dist/*.d.mts | head
```

The types say sampling exists: `server.server.createMessage()`, `registerResource`, `registerPrompt`, `elicitInput`. You could stop here and start building.

**Don't, because every one of them is marked `@deprecated`**, with this beside it:

> *"the 2026-07-28 revision has no server→client request channel"*

So check the constants:

```bash
node --input-type=module -e "
import { LATEST_PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/server';
console.log(LATEST_PROTOCOL_VERSION, JSON.stringify(SUPPORTED_PROTOCOL_VERSIONS));"
```

```
2025-11-25 ["2025-11-25","2025-06-18","2025-03-26","2024-11-05","2024-10-07"]
```

No `2026-07-28` anywhere. At this point the types and the runtime disagree, and **the only way to settle it is to run it.** Write a throwaway server with one sampling tool and curl it.

**Checkpoint 1 — the naive version fails, and the SDK explains why:**

```
{"result":{"content":[{"type":"text","text":
  "Cannot request input 'think' (sampling/createMessage): the client on this
   2025-era connection did not declare the required capability (no client
   capabilities are available on this connection — per-request legacy serving
   cannot receive server-to-client requests)"}],"isError":true}}
```

That is not a bug. **A server→client push needs a connection, and a serverless function does not have one.**

**Checkpoint 2 — a second era is hiding behind a `_meta` envelope.** `SUPPORTED_PROTOCOL_VERSIONS` only covers the old `initialize` handshake. Send a per-request envelope instead and the same server switches eras:

```bash
META='"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28",
  "io.modelcontextprotocol/clientInfo":{"name":"probe","version":"1"},
  "io.modelcontextprotocol/clientCapabilities":{"sampling":{}}}'

curl -s -X POST http://localhost:3000/api/probe \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -H 'Mcp-Method: tools/call' -H 'Mcp-Name: probe_sampling' \
  -d "{\"jsonrpc\":\"2.0\",\"id\":6,\"method\":\"tools/call\",
       \"params\":{\"name\":\"probe_sampling\",\"arguments\":{},$META}}"
```

```json
{"result":{
  "resultType":"input_required",
  "inputRequests":{"think":{"method":"sampling/createMessage","params":{…}}},
  "requestState":"…"}}
```

**There it is.** Sampling is a *retry*, not a callback. Answer it by calling the same tool again with `params.inputResponses` and `params.requestState` at the **top level of params** — not inside `_meta`.

Three things this stage cost one round trip each to learn, and every one of them is a silent failure otherwise:

| Symptom | Cause |
|---|---|
| `-32020` "the request headers and body disagree" | the 2026 era needs an `Mcp-Method` header, and an `Mcp-Name` when params carry a `name` or `uri` |
| `-32021` "client capabilities do not declare the required capability" | you didn't put `sampling: {}` in the envelope. **This is why the danger is opt-in.** |
| the handler asks for the same thing forever | `acceptedContent()` is elicitation-only. Sampling needs `inputResponse(responses, key)` → `{kind:"sampling", result}` |

**Checkpoint:** the full round trip returns `"resultType":"complete"`.

---

## Stage 3 — The $0 eval runner, FIRST

Project #4's `NEXT_STEP.md` said build this before anything else. Do that — but note the trap, because it caught us.

An eval case is a prompt (costs money) and a check (a pure function). Project #4 already stores every loop event in `trace_events`, so the model's decisions are already on disk. Re-running `check()` against a stored trace costs nothing.

The one piece of real work: **a stored trace is a tree and a live stream is flat.** `lib/run-driver.ts` deliberately writes a sub-agent's events to the *child's* trace, which is what makes "expand this worker" one query. So rebuilding the live stream means walking the tree and re-wrapping every child event on the way back up. Skip that and a delegated run replays as though the workers never called a tool.

And the structural decision that makes the whole thing trustworthy: **one extraction, two callers.** [`lib/observation.ts`](lib/observation.ts) turns `LoopEvent`s into an `Observation`, and both the live suite and the replay suite use it. Let those drift and your cheap suite silently disagrees with your expensive one while both print confident percentages.

**Checkpoint — and it is *supposed* to say this on a fresh database:**

```
  NOTHING TO SCORE. No stored run matched any case's prompt.
  This is not a failure — it means the tapes don't exist yet.
```

> ⚠️ **That checkpoint is honest and it also hid a bug for a while.** See [gotcha 4](#gotcha-4--i-built-the-replay-runner-first-and-nothing-was-being-recorded).

---

## Stage 4 — The ledger schema

Three tables and one column:

```sql
alter table runs add column if not exists mode text not null default 'single';

create table if not exists ledger_entries (
  id bigserial primary key,
  run_id uuid references runs(id) on delete cascade,
  server_key text not null,          -- THE column. everything else is detail.
  tool_name text, model text not null,
  estimated_cents real not null default 0,
  actual_cents real not null default 0,
  decision text not null check (decision in ('allowed','refused')),
  reason text, round integer not null default 1,
  input_tokens integer not null default 0, output_tokens integer not null default 0,
  cache_write_tokens integer not null default 0, cache_read_tokens integer not null default 0,
  created_at timestamptz not null default now()
);

create table if not exists server_ceilings (
  server_key text primary key,
  ceiling_cents real not null default 2.0 check (ceiling_cents >= 0),
  note text, updated_at timestamptz not null default now()
);

create table if not exists spend_grants (
  id bigserial primary key, server_key text not null,
  max_cents real not null check (max_cents >= 0), reason text,
  created_at timestamptz not null default now(),
  consumed_at timestamptz, consumed_by uuid references runs(id) on delete set null
);
```

> ⚠️ `create table if not exists` does **not** add columns to an existing table. Pair every new column with `alter table ... add column if not exists` — project #4's gotcha 5, still true.

Two decisions worth defending:

- **`consumed_at timestamptz` rather than a boolean.** "Issued at 14:02, spent at 14:03" is a different story from "issued and never used," and a boolean throws that away.
- **Refusals get rows.** With `actual_cents = 0`. A ledger with no refusals in it is indistinguishable from a ledger whose gate is off.

```bash
npx vercel install neon && npx vercel env pull .env.local
npm run db:init
```

**Checkpoint:** 14 tables listed, including `ledger_entries`, `server_ceilings`, `spend_grants`.

---

## Stage 5 — The read-only half

`resources/list`, `resources/read`, `prompts/list`, `prompts/get`. All four are ordinary request/response — the same shape as `tools/call`.

One thing worth building in deliberately: a server with no resources answers **`-32601 Method not found`**, not an empty list. Catch that specific code and return `[]`, or one plain server makes your whole toolbox look broken.

```bash
npm run readonly
```

**Checkpoint — and read the era column, because it is load-bearing:**

```
  ✓ The Kitchen (asks you to think)
      era: 2026-07-28 (can ask you to think)
      2 tool(s) · 2 resource(s) · 1 prompt(s)
  ✓ Cookie Jar (project #1, forgetful)
      era: 2026-07-28 (can ask you to think)
      3 tool(s) · 1 resource(s) · 1 prompt(s)
```

A server on the legacy era **cannot** ask your host to think — not because it doesn't want to, but because the transport can't deliver the request. If sampling silently never happens, look here first.

> Surprise from this build: **project #1's live server negotiated the modern era too**, and offers a resource and a prompt nobody remembered writing. Era negotiation is a `try/catch`, not a config flag, precisely so you find that out instead of hard-coding a guess about somebody else's deployment.

---

## Stage 6 — The server that asks

[`app/api/kitchen/route.ts`](app/api/kitchen/route.ts). **Read the tool handler as two passes of the same function**, because that is what multi-round-trip means:

```ts
async ({ focus, depth }, ctx) => {
  const view = inputResponse(ctx?.mcpReq?.inputResponses, "summary");
  const answer = view.kind === "sampling" ? view.result : undefined;

  if (answer) return say(formatDigest(answer));      // PASS 2: the host answered

  return inputRequired({                              // PASS 1: ask
    requestState: await stateCodec.mint({ … }),
    inputRequests: { summary: inputRequired.createMessage({ … }) },
  });
}
```

Two details that are easy to skip and expensive to skip:

**Sign the `requestState`.** It crosses a boundary and comes back as attacker-controlled input; the SDK applies no integrity protection by default. `createRequestStateCodec({ key })` gives you `mint`/`verify`, and the `requestState.verify` hook in `ServerOptions` is what makes the signature load-bearing rather than decorative.

**Give the tool a cost dial.** `depth: "brief" | "deep"` — same tool, ~27× the price. Without it you cannot demonstrate a gate that reasons about amount, because everything the server asks for costs the same.

**Checkpoint:** `npm run sampling` returns a digest attributed to your host's model.

---

## Stage 7 — The spend gate

[`lib/spend-gate.ts`](lib/spend-gate.ts) is `lib/approval.ts`'s sibling and deliberately the same shape. Two differences carry the lesson:

**Gate on amount, not occurrence.** Cost is not a property of the verb the way destruction is.

**This gate cannot pause.** Project #3 freezes the agent and waits for a human — fine, because that agent is *yours*. Somebody else's server holding a `tools/call` open will time out; freezing it deadlocks it. So: **synchronous refusal, asynchronous approval**, landing on the retry.

Three things arriving from across the boundary get no trust — the requested model (allowlist, default to cheapest), `maxTokens` (clamped host-side), and `requestState` (echoed, never read).

```bash
npm run ledger -- --ceiling kitchen 2
npm run sampling -- --deep
```

**Checkpoint — the whole project in six lines:**

```
🛑 The Kitchen → summarise_week [claude-sonnet-5] 6.0¢ estimated — REFUSED, $0.00 spent
  tokens on the tab   : 0
  refused (not spent) : 6.0¢  ← what the ceiling saved you
```

---

## Stage 8 — Wire it into the loop

The handler is built **inside** the tool-running block of `runAgentLoop`, and that placement is not arbitrary — it needs `emit`. A server's sampling request happens *inside* a tool call, and project #4's `createEventQueue` is the only thing that can get an event out of a callback and into an async generator's `yield`. Those twenty lines earn their keep a second time, for a completely unrelated feature.

The one line that keeps project #4's seatbelt honest:

```ts
options.budget.add(usage);   // the SAME TreeBudget every agent draws from
```

**Checkpoint:** `npm run evals -- --case gate-refuses-expensive --attempts 1` passes — the gate fires through the agent loop, not just the direct script.

---

## Stage 9 — The UI, and the dial

Two decisions:

- **Two numbers, not one.** "Spent" and "refused by the ceiling" side by side. The second is what the gate is earning, and it is invisible if you only render the first.
- **The dial is real.** You can set a ceiling and grant an allowance from the page. A demo that needs a redeploy to change a number is a screenshot.

**Checkpoint:** `npm run build`, then set the kitchen's ceiling to 2¢ in the browser and watch the refusal card appear.

---

## Stage 10 — Verify and ship

```bash
npx tsc --noEmit && npx eslint . && npm run build
npm run check:docs

# every mermaid diagram, in BOTH themes, across ALL markdown
for f in README.md BUILD_FROM_SCRATCH.md NEXT_STEP.md; do
  npx -y @mermaid-js/mermaid-cli -i "$f" -o "/tmp/${f}.dark.md"  -t dark
  npx -y @mermaid-js/mermaid-cli -i "$f" -o "/tmp/${f}.light.md" -t default
done

git add -n .env.example    # check-ignore lies about negations; this doesn't
gh repo create learn-mcp-agent-ledger --public --source=. --remote=origin --push
```

Then set the secrets, redeploy, and **exercise the actual feature** on the deployed URL — a real sampling request and a real refusal. "It deployed and the page loads" is not verification.

---

## Appendix A — The eleven things that actually broke

Real failures from this build. **The last two were found by running inherited scripts that had never been run in this repo** — both had been reported as working, and both were lying.

### Gotcha 1 — The feature everyone documents does not work here

**Symptom:** `server.server.createMessage()` — the one-liner in every sampling tutorial — throws.

**Cause:** it is a server→client *push*, and a push needs a live connection. A serverless function has a request, not a connection. The SDK says so precisely: *"per-request legacy serving cannot receive server-to-client requests."*

**Fix:** the 2026-07-28 revision replaces the push with a **retry** — `inputRequired(...)`, the client fulfils it, the client calls the tool again.

**Lesson:** this is stage 2 paying for itself for the fifth consecutive project, and it is the biggest payoff yet. The `.d.ts` said `@deprecated` next to the function every tutorial recommends. **A deprecation notice on the thing you were about to build is worth more than a working example of it.**

### Gotcha 2 — `LATEST_PROTOCOL_VERSION` is not the latest protocol version

**Symptom:** `SUPPORTED_PROTOCOL_VERSIONS` doesn't contain `2026-07-28`, so you conclude the runtime can't serve it and design around the legacy path.

**Cause:** those constants describe the **`initialize`-negotiated** era only. The 2026 era is not negotiated by a handshake at all — it is triggered by a per-request `_meta` envelope, and lives in a completely separate code path.

**Fix:** send the envelope and find out.

**Lesson:** a constant named `LATEST_` answers a narrower question than its name implies. When types and constants disagree, **the wire is the tiebreaker.**

### Gotcha 3 — Two readers, two shapes, and only one of them documented where I looked

**Symptom:** the handler returned `input_required` forever. The host answered, the retry arrived, and the handler asked again — an infinite loop that costs a model call per round.

**Cause:** `acceptedContent(responses, key)` is **elicitation-only**. For sampling it returns `undefined`, which is indistinguishable from "no answer yet." The right reader is `inputResponse(responses, key)` → `{kind: "sampling", result}`.

And they aren't even the same shape: a sampling view wraps its payload in `.result`, while an elicitation view is **flattened** — `action` and `content` sit directly on it.

**Fix:** `inputResponse` for sampling; destructure elicitation directly.

**Lesson:** both cost exactly one compile error to discover, which is the cheapest way this project found anything out. **Let the compiler tell you the shape instead of guessing at it in prose.**

### Gotcha 4 — I built the replay runner first, and nothing was being recorded

**Symptom:** the $0 replay suite was built first, exactly as recommended. Then the live suite ran — 13 cases, all green — and replay reported `no stored run for this prompt` for **every single one**.

**Cause:** nothing was wrong with replay. `observeOnce` calls `runAgentLoop` **directly**, so it never went through `lib/run-driver.ts`, so it never wrote a row.

This is project #3's gotcha 4 arriving for a **third** time. #3 hit it with a script and a route handler. #4 fixed it structurally — one drive-and-persist path, four callers — and then left the eval suite as a fifth caller that quietly didn't persist, *because in project #4 nothing read those rows.*

**Fix:** thread an optional `persist` through `observeOnce`, reusing `TraceWriter` from `run-driver.ts` rather than writing a second persistence path — which would have been the same mistake a fourth time.

**Lesson, and it is the most transferable one here:**

> **A code path that skips the shared one is not a bug until something needs what the shared one produces. Then it is the whole feature, missing.**

The gap had existed since project #4 and was invisible until something depended on it.

### Gotcha 5 — Six cents for a blank page

**Symptom:** the expensive digest came back **empty**. 26,240 tokens, six cents, and a report with nothing in it — which the server dutifully wrapped in a nice header and returned as a *successful* tool result.

**Cause:** the sampling call never set `thinking`. On Sonnet 5 that does not mean "off" — adaptive thinking is **on by default**, and `max_tokens` caps thinking *and* answer together. The host's 1,000-token clamp was spent entirely on reasoning.

**Fix:** `thinking: { type: "disabled" }`, plus an explicit check that empty output is an error rather than an answer.

**Lesson:** the bug was **created by this project's own design**, which is what makes it worth keeping:

> The host clamps output to control **cost**. The model spends that same allowance on **thinking** first. A cost control silently became a thinking budget — and the server that asked has no idea either number exists.

Anything that clamps `max_tokens` on somebody else's behalf has this bug available to it.

### Gotcha 6 — The error path reported a real spend as free

**Symptom:** none, until it was read. When the empty-output check above started throwing, the `catch` recorded `actualCents: 0` — for a call that had genuinely burned 26,000 tokens.

**Cause:** `usage` is populated *before* the check throws. The catch block was written for network failures, where nothing was spent, and inherited by a failure mode where plenty was.

**Fix:** charge the tab, log the real number, and label the row a failure. `decision` says `refused`; `actual_cents` tells the truth.

**Lesson:** **a ledger that under-reports is worse than no ledger, because you would trust it.** Every `catch` around a billable call needs to ask "did this cost anything before it failed?"

### Gotcha 7 — A demo that could not demonstrate anything

**Symptom:** the gate worked, the refusal worked, and the headline demo — *"set the ceiling to two cents and watch it refuse"* — did nothing. Every request estimated at **0.22¢**, comfortably under 2¢.

**Cause:** there was only one kind of request, and it was cheap. Nothing in the system could produce a number a two-cent ceiling had an opinion about.

**Fix:** a `depth: "brief" | "deep"` dial on the tool — same tool, same server, same user question, ~27× the price.

**Lesson:** this is a *demonstration* bug, not a code bug, and it is worth catching because it makes the argument concrete. Two prices for one tool name is exactly why the gate reads the **estimate** rather than the tool name.

### Gotcha 8 — A passing suite that printed a crash after passing

**Symptom:**

```
  SCORE: 100%   (1/1 scored)
Assertion failed: !(handle->flags & UV_HANDLE_CLOSING), file src\win\async.c
```

**Cause:** `process.exit()` tears the process down while the Neon driver still holds open HTTP handles, and libuv aborts — *after* a perfectly good report.

**Fix:** `process.exitCode = …` and let the event loop drain.

**Lesson:** a green suite that ends in a native assertion will be read as a failing suite. **Exit codes are part of the output.**

### Gotcha 9 — A price table is a dated fact

**Symptom:** none yet, and that is the point.

**Cause:** `lib/pricing.ts` is the only file in the repo whose correctness *expires*. Sonnet 5 is on an introductory rate that ends 2026-08-31; hard-code the discounted number and every downstream calculation reports to two decimal places, with total confidence, and is wrong from September.

**Fix:** encode both rates and the date the intro ends, stamp `PRICES_CHECKED_ON`, and print it in the UI and the checkpoint scripts. And — the load-bearing half — **the gate reasons in standard prices while the ledger records effective ones.** A ceiling computed with a temporary discount silently loosens the day the discount ends.

**Lesson:** estimate high, bill honestly. And when a value has an expiry date, **make the expiry date part of the value.**

### Gotcha 10 — Project #4's gotcha 9 was still live in project #4's own script

**Symptom:** `npm run compare` had never been run in this repo. Run once, it reported:

```
  ANSWER QUALITY : one agent 100%   vs   crew 100%   (+0 points)
  COST           : the crew cost 2.01x what one agent cost
  → Same answer, 2.01x the price. At 60 jars delegation is pure overhead.
```

That conclusion is **wrong**, and project #4's README already says so — its corrected table calls 60 jars "a wash."

**Cause:** look at the row above the verdict. `ONE AGENT` scored **2** comparable cases; `A CREW` scored **4**. `crew-one-approval` is delegation-only, so crew mode runs an observation group single mode *cannot*. The ratio divided **one run's tokens by two runs' tokens** and called the difference a price.

This is precisely gotcha 9 from project #4. What makes it worth its own entry is that **project #4 built the fix and never wired it up.** `usageByGroup` is populated on line 185 and stored on the results object — and the verdict on line 313 reads `results[n].usage`, the raw totals, ignoring it entirely. The data structure was correct, nothing consumed it, and the README asserted the fix had landed.

**Fix:** intersect the two modes' group keys, sum only the shared ones for the ratio, and print the full spend separately and clearly labelled. Re-running turned **2.01× into 1.08×**, and the verdict from *"delegation is pure overhead"* into *"no meaningful difference at 60 jars"* — which agrees with project #4's corrected README.

**Lesson, and it is uncomfortable:** a documented fix is not a fix. The appendix entry, the code comment, and the helper data structure all existed and all described a behaviour the program did not have. **The only evidence that a fix works is the output of the fixed program**, and this one had never been produced. Writing "which turns 1.87× into 0.84×" without re-running is how a corrected bug stays shipped.

### Gotcha 11 — A checkpoint whose second half tested nothing

**Symptom:** `npm run approval` printed `PASS — the gate fired and both paths worked.` Underneath it:

```
  DENIED  —  "Empty the cookie jar completely."
  jar before: 0 cookie(s)
  The loop finished without ever pausing.
```

**Cause:** two of them, stacked.

The APPROVE half eats every cookie. The DENY half then asks the agent to empty an already-empty jar; the model sensibly just *looks*, requests nothing destructive, and the gate never fires. **The second half's precondition was consumed by the first half.**

And the banner collapsed both halves into one boolean — `fired = (await runOnce(…)) || fired` — so *either* path firing printed "both paths worked."

**Fix:** restock the jar before each half, track the two outcomes separately, and report `PASS` / `PARTIAL` / `FAIL` accordingly — plus a non-zero exit code, because a checkpoint that cannot fail is not a checkpoint.

**Lesson:** **a checkpoint whose two halves share mutable state is one checkpoint and one decoration.** Both halves here were individually correct; the ordering silently disarmed the second. And a summary line must never claim more than the run proved — which is the same failure as gotcha 10, one layer up.

---

## Appendix B — Debugging playbook

Ordered by how often each one is the answer.

```mermaid
flowchart TB
    START(["🔴 sampling isn't working"]) --> Q1{"npm run readonly<br/>— what era?"}

    Q1 -->|"legacy 2025"| F1["That server CANNOT ask.<br/>No connection to push down.<br/>Not your bug."]
    Q1 -->|"2026-07-28"| Q2{"does the tool<br/>return input_required?"}

    Q2 -->|"-32020"| F2["Missing Mcp-Method or<br/>Mcp-Name HTTP header"]
    Q2 -->|"-32021"| F3["The envelope didn't declare<br/>sampling in clientCapabilities"]
    Q2 -->|"-32022"| F4["Sent a 2025 version WITH<br/>an envelope. Pick one era."]
    Q2 -->|"yes"| Q3{"does it ask<br/>forever?"}

    Q3 -->|"loops"| F5["acceptedContent is<br/>elicitation-only.<br/>Use inputResponse()"]
    Q3 -->|"-32602 requestState"| F6["HMAC verify failed.<br/>Key changed, or state was<br/>edited in transit"]
    Q3 -->|"answers once"| Q4{"is the answer<br/>EMPTY?"}

    Q4 -->|"blank + tokens spent"| F7["max_tokens was eaten by<br/>thinking. Set thinking:<br/>disabled (gotcha 5)"]
    Q4 -->|"has text"| Q5{"does the ledger<br/>show it?"}

    Q5 -->|"no rows"| F8["noPersist, or no<br/>DATABASE_URL"]
    Q5 -->|"0¢ on a real call"| F9["The catch block is<br/>reporting a spend as<br/>free (gotcha 6)"]
    Q5 -->|"yes"| DONE(["✅ ship it"])

    style START fill:#450a0a,stroke:#ef4444,color:#fecaca
    style DONE fill:#052e16,stroke:#4ade80,color:#dcfce7
    style F1 fill:#1e293b,stroke:#64748b,color:#f8fafc
    style F2 fill:#78350f,stroke:#fbbf24,color:#fef3c7
    style F3 fill:#78350f,stroke:#fbbf24,color:#fef3c7
    style F4 fill:#78350f,stroke:#fbbf24,color:#fef3c7
    style F5 fill:#78350f,stroke:#fbbf24,color:#fef3c7
    style F6 fill:#78350f,stroke:#fbbf24,color:#fef3c7
    style F7 fill:#7f1d1d,stroke:#ef4444,color:#fecaca
    style F8 fill:#78350f,stroke:#fbbf24,color:#fef3c7
    style F9 fill:#7f1d1d,stroke:#ef4444,color:#fecaca
```

**The replay suite says "no stored run" for everything.** The thing being replayed isn't being recorded — gotcha 4. Check that whatever drives the loop also persists it.

**Every request is under the ceiling.** Your demo has one price. Give the tool a cost dial — gotcha 7.

**Production logs:**

```bash
npx vercel logs <deployment-url>
```

---

## Appendix C — Command reference

```bash
# scaffold (into a temp dir — create-next-app won't share a folder)
npx create-next-app@latest /tmp/scaffold --typescript --app --tailwind --no-src-dir --use-npm --turbopack
cp -r /tmp/scaffold/. ./

# dependencies
npm install @anthropic-ai/sdk @neondatabase/serverless @modelcontextprotocol/server mcp-handler zod
npm install -D tsx

# what did I actually get? (stage 2 — do this before writing code)
node --input-type=module -e "import {LATEST_PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS} from '@modelcontextprotocol/server'; console.log(LATEST_PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS)"
grep -rn "createMessage\|inputRequired" node_modules/@modelcontextprotocol/server/dist/*.d.mts | head

# database
npx vercel install neon && npx vercel env pull .env.local
npm run db:init

# the FREE checkpoints
npm run evals:replay     # the $0 regression suite
npm run readonly         # resources + prompts
npm run ledger           # who spent what
npm run mcp:list         # transport only

# the ones that spend
npm run sampling             # ~0.1¢ — a real model call, asked for by a server
npm run sampling -- --deep   # $0.00 — refused
npm run evals -- --all --attempts 1   # ~$0.65 — the full live suite

# THE DEMO
npm run ledger -- --ceiling kitchen 2
npm run sampling -- --deep
npm run ledger -- --grant kitchen 8
npm run sampling -- --deep

# project #3's and #4's checkpoints, unchanged
npm run agent · npm run approval · npm run crew · npm run replay · npm run compare

# talk to the kitchen by hand (note BOTH headers — stage 2)
curl -s -X POST http://localhost:3000/api/kitchen \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "Mcp-Method: tools/list" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{"_meta":{"io.modelcontextprotocol/protocolVersion":"2026-07-28","io.modelcontextprotocol/clientInfo":{"name":"curl","version":"1"},"io.modelcontextprotocol/clientCapabilities":{"sampling":{}}}}}'

# verify before pushing
npx tsc --noEmit && npx eslint . && npm run build && npm run check:docs
npx -y @mermaid-js/mermaid-cli -i README.md -o /tmp/out.md -t dark
npx -y @mermaid-js/mermaid-cli -i README.md -o /tmp/out.md -t default

# is .env.example actually committable? (check-ignore lies about negations)
git add -n .env.example

# who is holding port 3000? (and is that old script still running?)
Get-NetTCPConnection -LocalPort 3000 -State Listen        # PowerShell
lsof -ti:3000                                             # macOS / Linux

# ship
gh repo create learn-mcp-agent-ledger --public --source=. --remote=origin --push
npx vercel env add ANTHROPIC_API_KEY production
```

---

<div align="center">

**[← Back to the README](README.md)** · **[The gate itself →](lib/spend-gate.ts)** · **[What's next →](NEXT_STEP.md)**

</div>
