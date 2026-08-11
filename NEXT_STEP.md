# 🧭 What Five Projects Taught

> A closing retrospective, written to be argued with.
>
> **The series is finished.** Five projects, five of MCP's five capabilities, one host that can now be asked to spend money and knows how to say no. This document is not a plan for a sixth — it is what the five actually taught, what is genuinely unfinished, and where someone else could pick it up.

---

## Table of contents

| Part | What it covers |
|---|---|
| [1](#part-1--one-sentence-each) | One sentence each |
| [2](#part-2--the-protocol-tour-is-over) | The protocol tour is over |
| [3](#part-3--the-lessons-that-survived-contact) | The lessons that survived contact |
| [4](#part-4--what-is-genuinely-unfinished) | What is genuinely unfinished |
| [5](#part-5--what-id-tell-someone-starting-this) | What I'd tell someone starting this |
| [6](#part-6--where-someone-else-could-take-it) | Where someone else could take it |

---

## Part 1 — One sentence each

| | The project | The one thing it taught |
|---|---|---|
| **#1** | an MCP **server** | A server is a vending machine that advertises what it can do and waits. |
| **#2** | an MCP **host** | An "AI agent" is a `while` loop. There was never anything else in the box. |
| **#3** | the **gate** | A hint from the other side of a network boundary is not a permission model. |
| **#4** | the **crew** | A lone agent pays again for everything it has already read, on every iteration. |
| **#5** | the **ledger** | The dangerous request looks exactly like the safe one on the wire. |

Read down that column and the series has a shape nobody planned: each project discovered that the previous one's *assumption* was the thing that needed work. #2 assumed the model should decide; #3 took that away. #3 assumed the agent that hit the gate was the one you were talking to; #4 broke it. #4 assumed the only spender was you; #5 broke that.

```mermaid
flowchart LR
    P1["🍪 #1<br/>a server<br/><i>offers, waits</i>"]
    P2["🔁 #2<br/>a host<br/><i>the loop</i>"]
    P3["✋ #3<br/>the gate<br/><i>asks first</i>"]
    P4["👥 #4<br/>the crew<br/><i>hires help</i>"]
    P5["💸 #5<br/>the ledger<br/><i>owns the wallet</i>"]

    P1 -->|"who decides<br/>which tool?"| P2
    P2 -->|"who decides<br/>what's allowed?"| P3
    P3 -->|"who is the<br/>human talking to?"| P4
    P4 -->|"whose money<br/>is it?"| P5
    P5 --> END(["five of five<br/>capabilities used"])

    style P1 fill:#1e293b,stroke:#38bdf8,color:#f8fafc
    style P2 fill:#1e293b,stroke:#38bdf8,color:#f8fafc
    style P3 fill:#1e293b,stroke:#38bdf8,color:#f8fafc
    style P4 fill:#1e293b,stroke:#38bdf8,color:#f8fafc
    style P5 fill:#78350f,stroke:#fbbf24,stroke-width:3px,color:#fef3c7
    style END fill:#052e16,stroke:#4ade80,color:#dcfce7
```

---

## Part 2 — The protocol tour is over

Four projects in, the confession was that we had used **one** of MCP's five capabilities. That is now closed:

| Capability | Where it lives |
|---|---|
| **tools** | every project |
| **resources** | `pantry://inventory`, `pantry://rule` |
| **prompts** | `weekly_digest` |
| **sampling** | `summarise_week` — the headline |
| **elicitation** | `discard_batch` |

Worth saying plainly, because it changes what a sixth project would even be about: **there is nothing left of the protocol to tour.** Any future work here is about what you build *on* MCP, not about what MCP offers. That is a reasonable place to stop a series named *learn MCP*.

And the honest ranking of those five, having now built all of them:

- **tools** is 90% of the value and 100% of the tutorials.
- **resources** is the one you will actually reach for most in real work, and nobody demos it, because "the server offers something to read" makes a boring screenshot.
- **prompts** is the least glamorous and the most sensible — the people who wrote the server know how to phrase a question about it better than your host does.
- **sampling** is the one that changes the *relationship*. Everything before it was a vending machine.
- **elicitation** costs nothing and needs no gate, because the scarce resource is attention, not money.

---

## Part 3 — The lessons that survived contact

Not the ones that sounded good — the ones that were still true after something broke.

**Read the types on disk before designing around an API.** Five for five. The fifth was the largest: it revealed that the feature this whole project is about had been *redesigned*, and that the version in every tutorial throws on a serverless host. A `@deprecated` marker next to the function you were about to build on is worth more than a working example of it.

**Prefer a design where the bad thing is unreachable over a check that catches it.** Project #4's sub-agents cannot recurse because `spawn_agent` is not in their tool list — an absence, not a counter that could be off by one. Project #5's version: a host that never declares `sampling: {}` cannot be asked to spend, ever. **The safest configuration is one character shorter than the useful one.**

**A failure message that doesn't say what failed will be mistaken for data.** Project #4 learned this from a 0% comparison that was an exhausted credit balance. Project #5 met it twice more — an empty digest that returned as a success, and an error path that logged a real spend as $0.00.

**Any comparison must compare the same amount of work.** Project #4 wrote this down as gotcha 9, built the fix's data structure, and then computed the headline from the raw totals anyway. Running that script here reproduced the exact bug its own appendix warns about: *"the crew cost 2.01×"*, from one run divided by two. **A documented fix is not a fix.** The only evidence is the output of the fixed program.

**When you split one logical operation across two HTTP requests, every counter and budget that was implicitly per-operation must be re-scoped by hand.** Project #3's iteration cap, project #4's spawn cap, and project #5's sampling cap are the same bug three times.

**Data does not stay yours by having been yours.** The sharpest version of #3's thesis, and it arrived from the opposite direction: `requestState` is a blob *you* minted, handed across a boundary, and got back. It is input now.

---

## Part 4 — What is genuinely unfinished

Stated plainly rather than buried, because a retrospective that only lists wins is marketing.

**Elicitation has no UI.** The server-side plumbing works and `discard_batch` completes a full round trip, but a human cannot answer it from the browser — the host auto-declines. The mechanism is proven; the interface is missing.

**Haiku for sub-agents was never scored.** Both #4 and #5 named it as the obvious next measurement and neither ran it. It is one string per agent and it is now free to evaluate against stored tapes. Nobody has an excuse; it just wasn't done.

**The ledger is written and never read by the code.** A human can look at a page. The gate itself checks one number against one number, with no idea that this server has asked for the same expensive thing repeatedly and been refused every time. Every such question is answerable from rows that already exist.

**The spend gate's approval is asynchronous, and that is a real limitation.** You cannot make somebody else's server wait for your human. The refusal is immediate; the permission lands on the retry. It works, and it is not the same thing as project #3's pause.

**`PANTRY_JARS=240` was never re-measured here.** Project #4's ceiling finding is quoted, not reproduced. The scripts support it; the run costs about a million tokens and was not worth it twice.

---

## Part 5 — What I'd tell someone starting this

Six things, in the order they would have saved the most time.

1. **Build the $0 regression suite before the feature.** Project #4's advice, and it was right — with one caveat it did not mention: *check that the thing you are replaying is actually being recorded.* The suite was built first here and still scored nothing, because the eval path skipped the shared persistence path. **A code path that skips the shared one is not a bug until something needs what the shared one produces. Then it is the whole feature, missing.**

2. **Curl the servers you plan to depend on, in the first five minutes.** Three projects in a row were bitten by a past project's own auth. Your own past projects are third-party services.

3. **Make the demo able to fail.** The spend gate worked perfectly and demonstrated nothing, because every request cost 0.22¢ and the ceiling was 2¢. A demonstration needs a number the rule has an opinion about.

4. **Kill the process, not the shell.** Project #4 burned ~1.4M tokens on this. Check the port or the process list.

5. **Write down the date next to any fact that expires.** A price table is a dated fact, not a constant. `lib/pricing.ts` is the only file in this repo whose correctness has an expiry.

6. **Run the scripts you documented.** Two of the four inherited checkpoints in this repo were broken — one reporting a PASS its second half had not earned, one reproducing a bug its own appendix described. Both had been written up as working.

---

## Part 6 — Where someone else could take it

Not a plan, just the doors that are open.

| Direction | Why it's interesting | What already exists |
|---|---|---|
| **Memory** | The ledger is a memory nobody consults. A ceiling could be a percentile of a server's own history rather than a number somebody typed once. | `ledger_entries` has the rows; the replay suite makes "did it help?" free to answer. |
| **Elicitation in the browser** | The one capability that is built but not usable by a human. | Full server round trip; needs a card and a POST. |
| **Cheaper workers, scored** | The measurement both #4 and #5 deferred. | One string per agent, thirteen stored tapes to score against. |
| **Per-user wallets** | Ceilings are per server. Multi-tenant hosting needs per server *per user*. | Same table, one more column in the key — and a genuinely hard question about defaults. |
| **A second host** | Everything here is one host's opinion. Two hosts with different ceilings talking to the same server is where the policy questions get real. | The servers are open and speak both protocol eras. |

---

## The last word

> **The dangerous thing is not that a server can spend your money — it's that nothing about the request looks dangerous.**
>
> A `tools/call` that costs six cents and a `tools/call` that costs nothing are the same shape on the wire. Everything in project #5 exists to put a price on that request *before* it happens, because afterwards is a receipt, not a decision.

---

<div align="center">

**[← Back to the README](README.md)** · **[How this was built →](BUILD_FROM_SCRATCH.md)** · **[project #4 →](https://github.com/ketankshukla/learn-mcp-agent-crew)**

*Five of five capabilities used. The protocol tour is over; the engineering isn't.*

</div>
