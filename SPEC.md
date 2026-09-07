# SPEC - learn-mcp-agent-ledger

> What this repo is for, what it deliberately does not do, and what must stay
> true for a change to be correct.

**Project 5 of 5** in the MCP series - **Live:** https://learn-mcp-agent-ledger.vercel.app

## 1. Purpose

Implement MCP **sampling** - where a server asks *your* host to run a model call -
and put a spend ceiling in front of it, so the host refuses before the bill
arrives rather than after.

The teaching claim: the dangerous request looks exactly like the safe one on the
wire. Only the price separates them.

## 2. Scope

**In scope** - MCP sampling with the stateless retry flow; a pre-call spend gate
reasoning about an estimate; a ledger recording allowed and refused draws tagged
by server; a regression suite replayed from stored traces at zero API cost.

**Explicitly out of scope**

- **Per-server budgets.** Deliberately rejected - see invariant 4.
- **Pausing a sampling request.** Structurally impossible; see invariant 3.
- **Trusting anything the request declares.** See invariant 2.

## 3. Architecture

```
server --sampling/createMessage--> host --> classifySpend(estimate)
                                              |
                                              +- under ceiling --> run, record draw
                                              +- over ceiling  --> REFUSE, $0.00
                                                                     |
                                        human sees a card afterwards, may grant
                                        a one-shot allowance the retry spends
```

## 4. Invariants

1. **The gate reasons about an estimate, before the call.** Therefore **a refusal
   costs nothing** - the property that makes it a budget rather than an audit log.
2. **Nothing the request declares is granted on request.** Not the model it names,
   not its `maxTokens` (clamped host-side), and not `requestState` - which is
   passed back verbatim and never parsed. *Data does not stay yours by having been
   yours.*
3. **The refusal is synchronous; the approval is asynchronous.** Somebody else's
   server is blocked inside a `tools/call` and will time out within a minute, so
   freezing it deadlocks rather than pauses. This is a real limitation of the
   boundary, not a shortcut.
4. **One wallet, many spenders, every draw labelled.** A server's model call is
   billed to the same run budget the agents draw from, tagged with
   `ledger_entries.server_key`. A per-server pot implies an ownership that does
   not exist and lets a server sit in budget while the run is broke.
5. **Gate on amount, not occurrence.** Destruction is a property of the verb;
   price is not. The same call is a twentieth of a cent on a small corpus and
   forty cents on a large one, so the rule has to be a number.

## 5. Measured results

| | |
|---|---|
| model calls servers requested | 13 |
| allowed | 8, **13.0 cents** actually spent |
| refused | 5, 24.2 cents estimated, **$0.00** actually spent |
| regression suite | 13 cases, 100% passing |
| cost to re-run the suite | **$0.00**, replayed from stored traces |

## 6. Known limitations

- **Estimates, not actuals.** The gate prices a call before it runs; a wildly
  mis-estimated call can exceed its own estimate.
- **The allowance is one-shot and lands on the retry**, so a server that does not
  retry never benefits.
- **The ceiling is a constant**, not a rate or a budget over time.

## 7. Related

- Post: [8 allowed at 13.0 cents. 5 refused at $0.00.](https://ketanshukla.dev/blog/eight-allowed-five-refused-at-zero-dollars)
- Previous: [`learn-mcp-agent-crew`](https://github.com/ketankshukla/learn-mcp-agent-crew)
- Course: [`mcp-five`](https://github.com/ketankshukla/mcp-five)
