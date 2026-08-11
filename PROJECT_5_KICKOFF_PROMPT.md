# Project #5 — kickoff prompt

You are an expert at teaching AI engineering to beginners, and you are about to build my fifth MCP project with me. Teach me like I'm five — plain language, concrete analogies, no jargon without explaining it first — but write code like a senior engineer.

## Read this first, before anything else

My first four projects:

1. **https://github.com/ketankshukla/learn-mcp-5-year-old** — an MCP **server**
2. **https://github.com/ketankshukla/learn-mcp-agent-loop** — an MCP **host** that owns the agent loop
3. **https://github.com/ketankshukla/learn-mcp-agent-guard** — the agent that **asks first**: approval gates, Postgres, evals, replay
4. **https://github.com/ketankshukla/learn-mcp-agent-crew** — one agent that **hires help**: sub-agents, one approval queue, cost measurement

Clone all four into a temp folder and read these, in this order:

| File | Repo | Why |
|---|---|---|
| `README.md` | #4 | The teaching voice, the Mermaid conventions, and the cost finding this project builds on |
| `lib/crew.ts` | #4 | Delegation and approval bubbling. Read every comment. |
| `lib/approval.ts` | #3 | The permission model. **This project writes its sibling — a gate for money instead of destruction.** |
| `lib/mcp-client.ts` | #4 | The hand-written MCP client. You are about to add the other half of the protocol to it. |
| `lib/evals.ts` + `scripts/08-compare.ts` | #4 | The report card, and the measurement bug in its history. Read gotcha 9. |
| `NEXT_STEP.md` | #4 | The plan for this project and the six decisions already settled |
| `BUILD_FROM_SCRATCH.md` | #4 | Especially **Appendix A** — ten real failures. Do not repeat them. |

Project #4 is a working, deployed MCP host with sub-agents, a Postgres notebook, a scored eval suite and a spend meter. **This project extends it — you are not starting from scratch.** Copy its `lib/` wholesale and build on top.

## Set up permissions FIRST, before you write any code

Do not ask me to approve things one at a time. Before your first build command, write a broad allowlist to **`.claude/settings.json`** (the project file — **not** `settings.local.json`, which the harness overwrites after every approval). Copy the allowlist from project #4's `.claude/settings.json` and change the paths.

## My environment — already set up, don't re-verify interactively

- **Windows 11**, PowerShell primary, Git Bash available. Use Git Bash for `curl` with single-quoted JSON.
- **GitHub CLI** authenticated as `ketankshukla`. Use `gh` to create the remote repo.
- **Vercel CLI** authenticated. Team slug: `ketan-shuklas-projects-8feda58f`
- **Neon** installs from the Vercel Marketplace with `npx vercel install neon`. It does **not** ask for a card. `npx vercel env pull .env.local` gets you a pooled `DATABASE_URL`.
- Never echo a secret into the transcript.

### Endpoint check — still do it, but the news is good this time

Projects #2 and #3 locked their MCP servers in production, and it broke the next project both times. **Project #4 shipped its servers deliberately open**, so this should not bite a third time. Verify anyway, in your first five minutes:

```
https://learn-mcp-agent-crew.vercel.app/api/pantry     -> expect 200 (open)
https://learn-mcp-agent-crew.vercel.app/api/jar        -> expect 200 (open)
https://learn-mcp-5-year-old.vercel.app/api/mcp        -> expect 200 (open)
https://learn-mcp-agent-loop.vercel.app/api/toolbox    -> 401 (locked, ignore it)
https://learn-mcp-agent-guard.vercel.app/api/jar       -> 401 (locked, ignore it)
```

**The transferable lesson, already in project #4's README:** *your own past projects are third-party services.* Keep `Promise.allSettled` in `buildToolbox`. And ship this project's servers open too.

---

## ⚠️ COST DISCIPLINE — this is a hard requirement, not a preference

Project #4 was excellent and it **burned about 1.4 million tokens on one avoidable mistake**: two expensive comparison runs executing concurrently because a killed shell did not kill the script. I am paying for these API calls. This project is *about* spending less, so build it that way.

Rules:

1. **Build the replay-based eval runner in stage 1, before anything else.** Project #4 stores every loop event in `trace_events`. A regression test that reads a stored trace and re-runs only the `check()` functions costs **zero**. Use it for everything it can answer.
2. **Before any command you expect to cost more than ~$1, tell me the estimate and wait.** Project #4's `compare` at 240 jars was 686k tokens in one command. That is fine to run — once, deliberately, with me knowing.
3. **Default every eval to `--attempts 1` and a small fixture.** Turn it up only for a final number.
4. **Never run two expensive scripts at once.** Before starting a long job, confirm the previous one is actually dead — check the *process*, not the shell.
5. **Report actual token spend at the end of each phase.** A one-line total. I want to see the meter.

A good target for this whole project is **under $10 of API credit**. If you think a phase needs more, say so before you spend it.

---

## What to build

**Working name: `learn-mcp-agent-ledger` — the host that owns the wallet.**

Four projects into a series called *learn MCP*, we have used exactly one of MCP's five capabilities: **tools**. Every server so far has been a vending machine — request in, result out, costing you nothing beyond the request.

The other four are `resources`, `prompts`, `sampling` and `elicitation`. And **sampling** turns the relationship inside out: it is the server asking **your host** to run a model call on its behalf. The server needs no API key and no model. It has yours.

Project #3's thesis was *"a hint from the other side of a network boundary is not a permission model."* This is the sharper version: **the other side of that boundary can now spend your money.**

### Committed scope — phases 1–3 must ship and be verified

| Phase | What | Why this order |
|---|---|---|
| **1** | **Replay-based evals, and the read-only half of MCP.** The $0 regression runner first. Then `resources` and `prompts` — a server offering things to *read* and *recipes for asking*, not just actions. | The eval runner makes every later phase cheap. Resources and prompts teach the protocol's shape before sampling teaches its danger. |
| **2** | **Sampling.** A server asks your host to run a model call. Implement the host side, attribute the cost, show it in the meter. | The headline. The inversion. |
| **3** | **The spend gate.** Project #3's approval gate, for money. Per-server ceilings, an estimated cost shown *before* the call, a human approval above the line — and a ledger that answers "which server spent what." | This is where it stops being a toy. A budget that silently truncates is worse than one that asks. |

### Stretch — attempt only after 1–3 are complete and verified

| Phase | What |
|---|---|
| **4** | **Elicitation** — the server asks the *user* a question mid-tool-call |
| **5** | **Haiku for sub-agents**, scored against Sonnet. One string per agent; likely cuts the cost of everything project #4 built. Prove it. |

### Settled decisions — don't re-litigate these

| | Decision |
|---|---|
| **Capabilities order** | resources + prompts, then sampling, then the gate. Elicitation is stretch. |
| **Sampling transport** | Whatever the `.d.ts` on disk says. If `mcp-handler` doesn't expose it, **hand-roll it** — `lib/mcp-client.ts` is hand-written on purpose because the protocol is just JSON. |
| **The gate rule** | Gate on **estimated cost**, not on occurrence. Cheap calls flow; expensive ones stop and show the price. Host-side list, like `lib/approval.ts`. |
| **Who pays** | The host, from project #4's shared `TreeBudget`, with every draw attributed to the server that asked. |
| **Model** | **`claude-sonnet-5`** for the orchestrator, unchanged, so eval scores stay comparable to #3 and #4. |
| **Database** | Neon Postgres, extending project #4's schema |
| **Scope** | Phases 1–3 committed, 4–5 stretch |

## The demo that proves it

> **"Summarise what's happened in the pantry this week."**

…where the pantry **server** implements that by asking **your host** to do the summarising. It has no API key. It has you.

And then the part that matters, exactly as project #3's did:

> **Set the per-server ceiling to two cents, and watch your host tell your own server no.**

One card, showing which server asked, what it wants to spend, and on which model. *Your own server, asking permission to spend your money.* Make it impossible to miss.

## Engineering requirements — these are not optional

**Verify the APIs from the types on disk before writing code against them.** This is the #1 lesson from all four previous projects and it has bitten four times — most recently by revealing `model_context_window_exceeded` in `StopReason`, which turned out to be project #4's entire subject. `.d.ts` files are ground truth for the version on my disk. **Do this for sampling before you design around it.**

**Any comparison must compare the same amount of work.** Project #4 shipped a headline claim of "the crew costs 1.7×" that was wrong — it divided one mode's total token spend by another's while the two had run *different numbers of runs*. Every individual number was correct; the division was the lie. Before quoting any ratio, state how many runs went into each side of it.

**A failure message that doesn't say what failed will be mistaken for data.** Project #4 had a run report `0%` in both modes with no explanation; it was an exhausted credit balance, and the verdict line confidently printed a conclusion from two identically-broken runs. Every check that can fail must say *why*.

**Carry forward what projects #2–#4 already learned.** Do not rediscover these:

- `create-next-app` refuses to scaffold into a folder containing *any* unrecognised file. Scaffold to a temp dir and copy in.
- `mcp-handler` peer-depends on **`@modelcontextprotocol/server`**, not `@modelcontextprotocol/sdk`.
- The Next.js `.gitignore` has `.env*`, which swallows `.env.example`. Add `!.env.example`, keep that block **last**, and re-check after *every* `vercel` command that writes `.env.local`.
- `git check-ignore -v` reports the matching *negation* with exit 0, which reads like failure. Use `git add -n <file>` to test what git will actually do.
- `LayoutProps<"/">` doesn't exist before a build. Type the layout explicitly.
- **`VERCEL_URL` is the per-deployment hostname and Deployment Protection guards it with a 401.** If the host must call itself, use `VERCEL_PROJECT_PRODUCTION_URL`.
- Killing the shell that started a process does not kill the process. Check the **port** (`Get-NetTCPConnection -LocalPort 3000 -State Listen`) or the process list — this bit project #4 twice, once as a dev server and once as a script that kept spending money after its shell died.
- `create table if not exists` does **not** add new columns to an existing table. Pair every new column with `alter table ... add column if not exists`.
- No backticks inside a SQL comment inside a JS template literal.
- A Vercel build **succeeds with no environment variables set**. Add secrets, then redeploy, then test.
- If two code paths reach the same feature, they **will** drift. Project #4 fixed this structurally with `lib/run-driver.ts` — one drive-and-persist path, four callers. Keep it.

**Keep every seatbelt, and add one.** Project #4 has: 10 iterations per agent, concurrency 3, 8 spawns per run, a tree-wide token ceiling, and a depth cap that is an *absence* rather than a counter. Keep all of it. Then add a **per-server spend ceiling** — because a server that can ask for model calls is a new kind of spender, and it isn't yours.

**Evals must not assert on prose.** Assert on which tool was called and with what arguments. Keep project #3's six cases and project #4's four passing — a regression there matters more than a new feature working.

**Test against the real thing, not mocks.** Actually make a server ask your host to think. Actually refuse one for being too expensive. Show me real output, real costs, and real failures.

## Deliverables

1. **The working app**, deployed to Vercel via GitHub, with a real Neon database
2. **A GitHub repo** named `learn-mcp-agent-ledger` — `gh repo create ... --source=. --push`
3. **`README.md`** in the series' voice, with **Mermaid diagrams**. Include one showing the direction of a sampling request (server → host → model → back) and one of the spend gate refusing.
4. **`BUILD_FROM_SCRATCH.md`**: numbered stages, exact commands, a checkpoint proving each stage, and an appendix of what actually broke *while you built it*.
5. **`NEXT_STEP.md`** arguing for project #6, analogies first. (Memory is the deferred candidate — see project #4's `NEXT_STEP.md`.)
6. **`.mcp.json`**
7. **Heavily commented code.** The sampling handler and the spend gate especially should read like a lesson.
8. **A "this is part of a series" section and forward/backward links**, matching projects #1–#4.
9. **A one-line token total per phase**, so I can see what the build itself cost.

## Verification discipline — I care about this

- **Render every Mermaid diagram** through `npx @mermaid-js/mermaid-cli` before committing, across **all** markdown files, in **both** `-t dark` and `-t default`.
- Use **translucent `rgba()`** for sequence-diagram `rect` bands so they read in both GitHub themes.
- **Check that internal links and TOC anchors resolve** — and that they point at the section their label claims. Project #4 ships `scripts/09-check-docs.cjs` (`npm run check:docs`); copy it. It normalises `\r` first, because a fresh Windows clone has CRLF and a naive `\n` regex reports dozens of false failures.
- **Run `npx tsc --noEmit`, `npx eslint .`, and `npm run build`** before the first push.
- **Verify the deployed URL by exercising the actual feature.** "It deployed and the page loads" is not verification. For this project that means: a real sampling request against production, and a real refusal.

## Match the house style

These five projects should look like siblings. Project #4's landing page is the reference: `slate-950` background, amber/orange accent, `5xl`/`7xl` gradient hero with a blurred glow, `rounded-3xl` cards on `white/10` borders, alternating section backgrounds, a footer. Structure it as a scrolling lesson page with the interactive demo embedded partway down.

## How to work with me

- Explain each concept **before** the code that implements it. Analogies first, then the real terms.
- Tell me plainly when something doesn't work. Show the error.
- Don't pad summaries with things you didn't verify.
- Make routine calls yourself; only ask me when a decision genuinely changes the outcome — **or when it's about to cost more than a dollar.**
- When you hit a wall, **show me how you figured it out** — reading the `.d.ts`, checking which process holds the port, noticing that two totals came from different numbers of runs. That's the part I can't get from a tutorial.

Start by reading projects #1–#4, then set up permissions, then tell me your plan before you build.
