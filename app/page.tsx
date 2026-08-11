/**
 * app/page.tsx — the lesson page.
 *
 * Stays a SERVER component (no "use client") and imports <Chat />, <Ledger />
 * and <Replay /> as interactive islands — the same pattern projects #1–#4 use.
 *
 * Design deliberately matches its siblings: slate-950, amber accent,
 * rounded-3xl cards on white/10 borders, alternating section backgrounds.
 * Five projects, one look.
 */

import Chat from "./Chat";
import Replay from "./Replay";
import Ledger from "./Ledger";
import { MAX_CONCURRENT, MAX_SPAWNS } from "@/lib/crew";
import { MAX_ITERATIONS, MAX_TREE_TOKENS } from "@/lib/agent-loop";
import {
  DEFAULT_CEILING_CENTS,
  MAX_SAMPLINGS_PER_RUN,
  MAX_SAMPLING_OUTPUT_TOKENS,
} from "@/lib/spend-gate";
import { JAR_COUNT } from "@/lib/pantry";

const CAPABILITIES = [
  {
    emoji: "🧰",
    name: "tools",
    what: "the server DOES something",
    used: "all five projects",
    live: true,
  },
  {
    emoji: "📄",
    name: "resources",
    what: "the server offers something to READ",
    used: "new in #5",
    live: true,
  },
  {
    emoji: "📝",
    name: "prompts",
    what: "the server offers a RECIPE for asking",
    used: "new in #5",
    live: true,
  },
  {
    emoji: "💸",
    name: "sampling",
    what: "the server asks YOUR HOST to run a model call",
    used: "new in #5 — the headline",
    live: true,
  },
  {
    emoji: "🙋",
    name: "elicitation",
    what: "the server asks YOUR USER a question",
    used: "new in #5",
    live: true,
  },
];

const SEATBELTS = [
  {
    emoji: "🔁",
    name: `${MAX_ITERATIONS} iterations`,
    from: "#2",
    body: "Per agent. One agent spinning is a bill, not a hang.",
  },
  {
    emoji: "👥",
    name: `${MAX_CONCURRENT} at once`,
    from: "#4",
    body: "A rate limit on sub-agents. The model may ask for more; they queue.",
  },
  {
    emoji: "🎫",
    name: `${MAX_SPAWNS} per run`,
    from: "#4",
    body: "A quantity limit. Concurrency without a total is sixty workers, three at a time.",
  },
  {
    emoji: "🏦",
    name: `${(MAX_TREE_TOKENS / 1000).toFixed(0)}k tokens`,
    from: "#4",
    body: "One wallet for the whole tree. A server's model call now draws from this same pot — which is the only reason the number still means what it says.",
  },
  {
    emoji: "🚫",
    name: "no recursion",
    from: "#4",
    body: "Sub-agents never receive spawn_agent. An absence, not a counter that could be off by one.",
  },
  {
    emoji: "💰",
    name: `${DEFAULT_CEILING_CENTS}¢ per server`,
    from: "NEW in #5",
    body: "A spend ceiling, per server, on the ESTIMATED cost of a model call it asked for. Cheap calls flow; expensive ones stop before a token is spent.",
    fresh: true,
  },
  {
    emoji: "✂️",
    name: `${MAX_SAMPLING_OUTPUT_TOKENS}-token clamp`,
    from: "NEW in #5",
    body: "A server may request any maxTokens it likes. It gets this or less.",
    fresh: true,
  },
  {
    emoji: "🔢",
    name: `${MAX_SAMPLINGS_PER_RUN} requests`,
    from: "NEW in #5",
    body: "A per-call ceiling with no total is a machine for making a thousand cheap calls.",
    fresh: true,
  },
];

export default function Home() {
  return (
    <main className="min-h-screen bg-slate-950 text-slate-100">
      {/* ---------------------------- HERO ---------------------------- */}
      <section className="relative overflow-hidden border-b border-white/5">
        <div className="pointer-events-none absolute -top-40 left-1/2 h-96 w-[46rem] -translate-x-1/2 rounded-full bg-amber-500/20 blur-3xl" />
        <div className="relative mx-auto max-w-5xl px-6 py-24 text-center">
          <div className="mb-6 inline-flex items-center gap-2 rounded-full border border-white/10 bg-white/5 px-4 py-1.5 font-mono text-xs text-amber-300">
            💸 mcp-agent-ledger · project #5
          </div>
          <h1 className="text-balance text-5xl font-bold leading-tight sm:text-7xl">
            The host that
            <br />
            <span className="bg-gradient-to-r from-amber-300 to-orange-400 bg-clip-text text-transparent">
              owns the wallet
            </span>
          </h1>
          <p className="mx-auto mt-8 max-w-2xl text-pretty text-xl leading-relaxed text-slate-400">
            Five projects into a series named after the protocol, every server has been a{" "}
            <strong className="text-slate-200">vending machine</strong>: request in, result out,
            costing you nothing beyond the request.
          </p>
          <p className="mx-auto mt-5 max-w-2xl text-pretty text-xl leading-relaxed text-slate-400">
            <strong className="text-amber-300">Sampling</strong> turns that inside out. The server
            asks <em>your</em> host to run a model call. It has no API key and no model — it has
            yours.
          </p>
          <div className="mx-auto mt-10 max-w-2xl rounded-2xl border border-red-400/30 bg-red-500/10 px-6 py-4 text-lg text-red-200">
            Project #3 said <em>a hint from across a network boundary is not a permission model.</em>
            <br />
            This is the sharper version: <strong>that boundary can now spend your money.</strong>
          </div>
        </div>
      </section>

      {/* ----------------------- THE FIVE CAPABILITIES ---------------- */}
      <section className="border-b border-white/5 px-6 py-20">
        <div className="mx-auto max-w-5xl">
          <h2 className="text-3xl font-bold sm:text-4xl">
            MCP has five capabilities.{" "}
            <span className="text-amber-300">We had used one.</span>
          </h2>
          <p className="mt-4 max-w-3xl text-lg text-slate-400">
            Projects #1 to #4 used <code className="font-mono text-amber-300">tools</code> and
            nothing else. Three of the remaining four are the same shape as the one you know — you
            ask, the server answers. The fourth reverses the arrow.
          </p>

          <div className="mt-10 overflow-hidden rounded-3xl border border-white/10">
            {CAPABILITIES.map((capability, index) => (
              <div
                key={capability.name}
                className={`flex flex-wrap items-baseline gap-x-4 gap-y-1 px-6 py-5 ${
                  index % 2 === 0 ? "bg-white/5" : "bg-transparent"
                } ${capability.name === "sampling" ? "border-y border-amber-400/30 bg-amber-400/10" : ""}`}
              >
                <span className="text-2xl">{capability.emoji}</span>
                <span className="w-28 font-mono text-sm text-amber-300">{capability.name}</span>
                <span className="flex-1 text-slate-300">{capability.what}</span>
                <span className="font-mono text-xs text-slate-500">{capability.used}</span>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* ------------------------ THE INVERSION ----------------------- */}
      <section className="border-b border-white/5 bg-white/[0.02] px-6 py-20">
        <div className="mx-auto max-w-5xl">
          <h2 className="text-3xl font-bold sm:text-4xl">
            The contractor with <span className="text-amber-300">your account number</span>
          </h2>
          <p className="mt-4 max-w-3xl text-lg text-slate-400">
            Every supplier so far has been a vending machine in the hallway. You put coins in, you
            get flour. Sampling is a contractor who can phone your supplier and charge it to your
            account. They may be doing excellent work — the money leaving the account is still
            yours, and the decision to spend it was theirs.
          </p>

          <div className="mt-10 grid gap-4 md:grid-cols-2">
            <div className="rounded-3xl border border-white/10 bg-white/5 p-7">
              <div className="font-mono text-xs uppercase tracking-wider text-slate-500">
                projects #1–#4
              </div>
              <div className="mt-3 text-xl font-semibold">🪙 a vending machine</div>
              <pre className="mt-4 overflow-x-auto font-mono text-xs leading-relaxed text-slate-400">
{`host  ──tools/call──▶  server
host  ◀───result─────  server

you pay for YOUR model calls only`}
              </pre>
            </div>
            <div className="rounded-3xl border border-amber-400/30 bg-amber-400/5 p-7">
              <div className="font-mono text-xs uppercase tracking-wider text-amber-400/70">
                project #5
              </div>
              <div className="mt-3 text-xl font-semibold text-amber-200">💳 on your account</div>
              <pre className="mt-4 overflow-x-auto font-mono text-xs leading-relaxed text-amber-100/70">
{`host  ──tools/call──────────▶  server
host  ◀──"input_required:      server
          run this model
          call for me"

      ▼ your key. your bill.
    model

host  ──tools/call + answer──▶  server
host  ◀───result──────────────  server`}
              </pre>
            </div>
          </div>

          <div className="mt-8 rounded-3xl border border-white/10 bg-white/5 p-7">
            <h3 className="text-lg font-semibold text-slate-100">
              ⚠️ It is a retry, not a callback — and that surprised us
            </h3>
            <p className="mt-3 leading-relaxed text-slate-400">
              Every tutorial describes sampling as the server pushing a request down the open
              connection. That is the 2025 protocol, and it{" "}
              <strong className="text-slate-200">cannot work on a serverless host</strong> — there
              is no connection to push down. The 2026-07-28 revision removed the server→client
              channel entirely and replaced it with a retry: the server says{" "}
              <code className="font-mono text-amber-300">input_required</code>, your host does the
              work, and your host calls the tool again with the answer attached. We found that by
              probing a live server, not by remembering it.
            </p>
          </div>
        </div>
      </section>

      {/* ------------------------- THE DEMO --------------------------- */}
      <section className="border-b border-white/5 px-6 py-20">
        <div className="mx-auto max-w-5xl">
          <h2 className="text-3xl font-bold sm:text-4xl">Watch it happen</h2>
          <p className="mt-4 max-w-3xl text-lg text-slate-400">
            Ask for a pantry digest. The kitchen server reads the event log itself — then asks your
            host to write the summary, because it has no model of its own. Ask for a{" "}
            <strong className="text-slate-200">deep</strong> one and it wants a bigger model and
            every jar&apos;s full report, which is about thirty times the price.
          </p>
          <div className="mt-8">
            <Chat />
          </div>
        </div>
      </section>

      {/* ------------------------- THE LEDGER ------------------------- */}
      <section className="border-b border-white/5 bg-white/[0.02] px-6 py-20">
        <div className="mx-auto max-w-5xl">
          <h2 className="text-3xl font-bold sm:text-4xl">
            Which server <span className="text-amber-300">cost you money</span>, and why
          </h2>
          <p className="mt-4 max-w-3xl text-lg text-slate-400">
            Project #4&apos;s meter could tell you a run cost 83,000 tokens. It could not tell you
            that some of them were spent by somebody else. Turn a ceiling down to two cents and ask
            for the deep digest — your own host will tell your own server no, and the refusal costs
            nothing, because it happens before the model is ever contacted.
          </p>
          <div className="mt-8">
            <Ledger />
          </div>
        </div>
      </section>

      {/* ------------------------ THE SEATBELTS ----------------------- */}
      <section className="border-b border-white/5 px-6 py-20">
        <div className="mx-auto max-w-5xl">
          <h2 className="text-3xl font-bold sm:text-4xl">
            Eight seatbelts, <span className="text-amber-300">three of them new</span>
          </h2>
          <p className="mt-4 max-w-3xl text-lg text-slate-400">
            Every limit projects #2–#4 built is still here. A server that can ask for model calls is
            a new kind of spender — and it is not yours — so it gets three of its own.
          </p>
          <div className="mt-10 grid gap-4 sm:grid-cols-2">
            {SEATBELTS.map((seatbelt) => (
              <div
                key={seatbelt.name}
                className={`rounded-3xl border p-6 ${
                  seatbelt.fresh
                    ? "border-amber-400/30 bg-amber-400/5"
                    : "border-white/10 bg-white/5"
                }`}
              >
                <div className="flex items-baseline gap-3">
                  <span className="text-2xl">{seatbelt.emoji}</span>
                  <span className="font-mono text-sm text-amber-300">{seatbelt.name}</span>
                  <span className="ml-auto font-mono text-xs text-slate-600">{seatbelt.from}</span>
                </div>
                <p className="mt-3 text-sm leading-relaxed text-slate-400">{seatbelt.body}</p>
              </div>
            ))}
          </div>
        </div>
      </section>

      {/* --------------------------- REPLAY --------------------------- */}
      <section className="border-b border-white/5 bg-white/[0.02] px-6 py-20">
        <div className="mx-auto max-w-5xl">
          <h2 className="text-3xl font-bold sm:text-4xl">Rewind any run</h2>
          <p className="mt-4 max-w-3xl text-lg text-slate-400">
            Every event is written to Postgres as it happens — which bought something bigger than a
            replay UI. A stored trace contains everything an eval&apos;s{" "}
            <code className="font-mono text-amber-300">check()</code> reads, so the regression suite
            re-scores {JAR_COUNT}-jar sweeps for <strong className="text-slate-200">$0.00</strong>.
            Run the model once; score it fifty times.
          </p>
          <div className="mt-8">
            <Replay />
          </div>
        </div>
      </section>

      {/* --------------------------- SERIES --------------------------- */}
      <section className="px-6 py-20">
        <div className="mx-auto max-w-5xl">
          <h2 className="text-3xl font-bold sm:text-4xl">This is part of a series</h2>
          <div className="mt-8 grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
            {[
              { n: "#1", name: "5-year-old", what: "an MCP server", href: "https://github.com/ketankshukla/learn-mcp-5-year-old" },
              { n: "#2", name: "agent-loop", what: "an MCP host", href: "https://github.com/ketankshukla/learn-mcp-agent-loop" },
              { n: "#3", name: "agent-guard", what: "the gate", href: "https://github.com/ketankshukla/learn-mcp-agent-guard" },
              { n: "#4", name: "agent-crew", what: "sub-agents", href: "https://github.com/ketankshukla/learn-mcp-agent-crew" },
              { n: "#5", name: "agent-ledger", what: "the wallet", href: "#", here: true },
            ].map((project) => (
              <a
                key={project.n}
                href={project.href}
                className={`rounded-3xl border p-5 transition ${
                  project.here
                    ? "border-amber-400/40 bg-amber-400/10"
                    : "border-white/10 bg-white/5 hover:border-white/20"
                }`}
              >
                <div className="font-mono text-xs text-slate-500">{project.n}</div>
                <div className="mt-1 font-mono text-sm text-amber-300">{project.name}</div>
                <div className="mt-2 text-sm text-slate-400">{project.what}</div>
                {project.here && (
                  <div className="mt-2 font-mono text-xs text-amber-400">you are here</div>
                )}
              </a>
            ))}
          </div>
        </div>
      </section>

      {/* --------------------------- FOOTER --------------------------- */}
      <footer className="border-t border-white/5 px-6 py-12 text-center">
        <p className="font-mono text-sm text-slate-500">
          Data does not stay yours by having been yours.
        </p>
        <p className="mt-4 text-xs text-slate-600">
          learn-mcp-agent-ledger · the fifth of five · built with Next.js, Neon and{" "}
          <code className="font-mono">claude-sonnet-5</code>
        </p>
      </footer>
    </main>
  );
}
