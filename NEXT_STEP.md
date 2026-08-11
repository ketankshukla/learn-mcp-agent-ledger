# 🧭 What's the Actual Next Step?

> A planning document, written to be argued with.
>
> **Short answer: this host can now be *asked* to spend money, and it forgets everything between mornings. The thing that makes a spender safe is not a ceiling — it's a memory of what happened last time.**

---

## Part 1 — Start with a confession

Project #5 works. A server asks your host to think, a gate prices the request before anything is spent, a refusal costs nothing, and a table answers *which server cost me money and why*.

Here is the confession: **the ledger is written and never read.**

Not by the code, anyway. Every row goes in, a human can look at a page, and the next run starts from exactly the same place as the last one — with a ceiling somebody typed once, and no idea that this particular server has asked for the same expensive thing eleven times this week and been refused eleven times.

The gate is a **stateless bouncer**. It checks one number against one number. It cannot say:

- "this server has never once come in under its ceiling — why is it connected?"
- "this is the fourth identical refusal; the server isn't adapting, it's retrying"
- "yesterday this cost 0.2¢ and today the same call estimates 6¢ — what changed?"

Every one of those questions is answerable from rows we already have. Nothing reads them.

---

## Part 2 — The analogy, before the real word

You have hired a contractor who can charge to your account. Project #5 gave you two things: **a limit per job**, and **an itemised bill afterwards**.

What you do not have is the thing that actually makes you safe with a contractor, which is not the limit. It is that **you remember last month.** You remember they always come in 30% over. You remember the one who quoted small and then discovered problems. You remember which supplier they use.

An agent that re-derives everything every morning is not an employee. It is a very fast temp who has never worked here before, every day, forever.

```mermaid
flowchart TB
    subgraph NOW["💸 project #5 — a bouncer with no memory"]
        direction TB
        N1["🧰 server asks<br/><i>6.0¢</i>"] --> N2{"> 2¢ ?"}
        N2 -->|yes| N3["🛑 refuse"]
        N2 -->|no| N4["✅ allow"]
        N3 --> N5["📓 write it down"]
        N4 --> N5
        N5 --> N6["🕳️ …and never read it"]
    end

    subgraph NEXT["🧠 project #6 — a gate that has been here before"]
        direction TB
        M1["🧰 server asks<br/><i>6.0¢</i>"] --> M2["📓 what happened<br/>LAST time?"]
        M2 --> M3{"p95 of this<br/>server's history"}
        M3 -->|"in pattern"| M4["✅ allow, quietly"]
        M3 -->|"4th identical<br/>refusal"| M5["🚩 this server is<br/>not adapting"]
        M3 -->|"30x yesterday"| M6["⏸ something changed.<br/>ask a human."]
    end

    NOW --> Q{{"the rows exist.<br/>nothing reads them."}} --> NEXT

    style NOW fill:#1e293b,stroke:#64748b,color:#f8fafc
    style NEXT fill:#052e16,stroke:#4ade80,color:#dcfce7
    style Q fill:#78350f,stroke:#fbbf24,stroke-width:2px,color:#fef3c7
    style N6 fill:#450a0a,stroke:#ef4444,color:#fecaca
    style N3 fill:#7f1d1d,stroke:#ef4444,color:#fecaca
    style M6 fill:#78350f,stroke:#fbbf24,color:#fef3c7
```

The real word is **memory**, and project #4's `NEXT_STEP.md` deferred it for an honest reason — its demo was *"what changed since yesterday?"*, which meant running pantry sweeps over and over, which was exactly the expensive shape project #4 had just finished measuring.

**That objection is now gone**, and project #5 is what removed it.

---

## Part 3 — Why now, and not a project earlier

| You built | Why memory needs it |
|---|---|
| 📓 **The notebook** (#3) | Rows to remember. Memory is a `select`, not a new subsystem. |
| 👥 **The tree** (#4) | "What did we learn?" has to survive being asked by five agents at once. |
| 💸 **The ledger** (#5) | The first thing worth remembering that is *not* about your own agent. A ledger is a memory nobody consults. |
| 🆓 **Replay evals** (#5) | **The blocker, removed.** "Does remembering make it better?" is a hundred scored runs. At project #4 prices that was the reason to defer. It now costs $0. |

That last row is the argument. Project #4 deferred memory because measuring it was unaffordable. Project #5 built the thing that makes measuring it free, and then didn't use it for anything ambitious.

---

## Part 4 — What's actually hard about it

| The hard bit | Why it bites | What to do about it |
|---|---|---|
| **Memory is a retrieval problem wearing a storage costume** | Writing facts down is a `create table`. The hard part is surfacing the *three* relevant ones out of nine hundred, into a context window, at the right moment. Get it wrong and you have re-invented "paste everything," which is project #4's ceiling. | Start with the narrowest useful memory — per-server spend history — where the query is `where server_key = $1` and there is no retrieval question at all. Earn the general case. |
| **A memory of a mistake is a permanent mistake** | An agent that learned "jar 17 is always tampered" from one bad sweep will believe it forever, confidently, and you will not know why it's wrong. | Every memory carries its provenance — the run id that produced it. And memories must be *deletable by the human*, which means they need to be legible to the human. |
| **Remembering is a prompt-injection surface** | A tool result gets written to memory, and now a server can put text into every future conversation. **That is strictly worse than project #5's problem**, because it persists. | The lesson is already written: `requestState` taught it. Data does not stay yours by having been yours. Memories from tool output must be quarantined from memories the host wrote. |
| **Proving it works** | "The agent seems smarter" is not a measurement. | The replay suite. Same tapes, memory on and off — and the honest possibility that it makes no difference, which project #4's compare script was built to be able to report. |

---

## Part 5 — The demo that would prove it

Project #1: *"roll me three d20s."* #2: *"roll 3d20, then put that many cookies in the jar."* #3: *"empty the jar"* — and watching it stop. #4: *"here are 240 jars"* — and watching it hire help. #5: *"summarise the pantry week"* — and watching your host refuse to pay for it.

Project #6's:

> **"Is this normal?"**

Asked about a sampling request. And the host answers from its own ledger: *"No. This server has asked for a deep digest eleven times this week, been refused eleven times, and never once adjusted what it asked for. It costs you nothing, but it is not going to stop."*

Then the part that matters, exactly as #3's and #5's did:

> **Watch the ceiling set itself.** Not a number a human typed once — a number derived from what this server has actually done, with the human approving the *policy* rather than each request.

That picture — *a gate that has been here before* — is what project #6 is aiming at.

---

## Part 6 — What I deliberately did NOT pick

**A prettier approval UI.** The refusal card works. Approving from Slack is plumbing, not a lesson — same conclusion project #4 reached, and for the same reason.

**More capabilities.** There aren't any. Five of five are now used. That is worth saying plainly: the *protocol* tour is finished, and any future project is about what you build on it rather than what it offers.

**Deeper agent trees.** Still mostly more of the same, still one new idea (a real depth counter) for a lot of work.

**Multi-tenant wallets.** Genuinely useful, genuinely not a lesson — it is the same table with a second column in the primary key. Worth doing in a product, not worth a project.

---

## Part 7 — Decisions I'd settle before starting

| Question | Suggested answer | Why |
|---|---|---|
| **What kind of memory** | Start with **spend memory** — per-server history read by the gate. Then episodic ("what happened in this pantry before"). | The first has no retrieval problem, so you learn the write/provenance/deletion half in isolation. |
| **Where it lives** | Postgres, extending this schema. `ledger_entries` is already a memory; give it readers. | A vector database is a retrieval answer to a question you have not yet earned. |
| **How the gate uses it** | A ceiling becomes a **percentile of this server's own history**, with a human-set hard cap on top. | Keeps the human deciding policy, not requests. Keeps the hard cap for the case where history is a lie. |
| **Injection boundary** | Memories written from **tool output** are tagged and never enter the system prompt. Host-authored memories may. | Project #5's `requestState` lesson, applied before it bites rather than after. |
| **Proving it** | Replay suite, memory on vs off, same tapes. **State how many runs went into each side before quoting a ratio.** | Project #4's gotcha 9. The number that survives review is the one whose denominators match. |
| **Model** | `claude-sonnet-5` for the orchestrator, unchanged — **and finally score Haiku for sub-agents**, which #4 and #5 both deferred | Change one variable at a time. This is the cheapest it will ever be to measure. |

---

## Part 8 — One thing worth doing before any of that

It takes an afternoon:

**Make the replay suite run on every commit.**

It costs nothing, it scores thirteen cases in seconds, and right now it is a command somebody has to remember to type. A regression net you have to remember is a regression net that catches things a week late.

> **The lesson project #5 actually taught, in one line:**
> **The dangerous thing is not that a server can spend your money — it's that nothing about the request looks dangerous.** A `tools/call` that costs six cents and a `tools/call` that costs nothing are the same shape on the wire. Everything in this project exists to put a price on that request *before* it happens, because afterwards is a receipt, not a decision.

---

## Part 9 — Decisions, settled

| Question | Decision | Why |
|---|---|---|
| **What** | **Memory** — starting with the ledger the gate already writes and never reads | The gap is visible in this repo, and the thing that used to make it unaffordable to measure is now free. |
| **Repo name** | **`learn-mcp-agent-memory`** | The series reads *server → loop → guard → crew → ledger → memory*. |
| **Scope** | Spend memory, then episodic memory, then the self-setting ceiling. Injection quarantine is committed, not stretch. | The third one is the demo; the first two are what make it honest. |
| **Cost discipline** | Replay-first, always. Live runs only for questions replay genuinely cannot answer. | Project #5 spent about **$1.40** total, and the single most expensive mistake was re-running a suite whose tapes weren't being saved. |
| **Done when** | All 13 existing cases still pass, the gate consults history, a memory can be deleted by a human, and tool-output memories provably cannot reach the system prompt | Three of those four are free to check. |

> ⚠️ **The one thing to verify at build time, not now:** whether the memory tool in the Anthropic SDK on your disk is a fit, or whether this wants to be plain Postgres. **Read the `.d.ts` before designing around it.** That instruction has now paid off five times out of five, and the fifth was the largest: it revealed that the feature this entire project is about had been redesigned, and that the version in every tutorial throws.

---

<div align="center">

**[← Back to the README](README.md)** · **[How this was built →](BUILD_FROM_SCRATCH.md)** · **[project #4 →](https://github.com/ketankshukla/learn-mcp-agent-crew)**

*Five of five capabilities used. The protocol tour is over; the engineering isn't.*

</div>
