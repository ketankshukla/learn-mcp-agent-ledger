"use client";

/**
 * app/Ledger.tsx — the meter, and the dial.
 *
 * Two jobs, and the second one is the demo:
 *
 *   1. show WHICH SERVER spent what — the question project #4 could not answer
 *   2. let you turn a ceiling down to two cents and watch the refusal happen
 *
 * The dial is not a toy. A demo that needs a redeploy to change a number is a
 * screenshot, and the whole point of this project is that the ceiling is a
 * decision a human makes, quickly, about a server they may not trust.
 */

import { useCallback, useEffect, useState } from "react";

type ServerSpend = {
  server_key: string;
  server_label: string | null;
  allowed: number;
  refused: number;
  spent_cents: number;
  refused_cents: number;
};

type Draw = {
  id: number;
  server_key: string;
  tool_name: string | null;
  model: string;
  estimated_cents: number;
  actual_cents: number;
  decision: "allowed" | "refused";
  reason: string | null;
  created_at: string;
};

type LedgerData = {
  configured: boolean;
  byServer: ServerSpend[];
  ceilings: { server_key: string; ceiling_cents: number }[];
  draws: Draw[];
  refusals: Draw[];
  defaultCeilingCents: number;
  rules: { rule: string; value: string; why: string }[];
  pricesCheckedOn: string;
};

function cents(value: number): string {
  if (value >= 100) return `$${(value / 100).toFixed(2)}`;
  if (value >= 1) return `${value.toFixed(1)}¢`;
  return `${value.toFixed(2)}¢`;
}

export default function Ledger() {
  const [data, setData] = useState<LedgerData | null>(null);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const [ceilingInput, setCeilingInput] = useState("2");

  const load = useCallback(async () => {
    try {
      const response = await fetch("/api/ledger");
      setData(await response.json());
    } catch {
      setNote("Could not reach /api/ledger.");
    }
  }, []);

  // The initial fetch is written out rather than calling `load()`, for two
  // reasons: the lint rule that forbids setState directly inside an effect is
  // right that it's a footgun, and a `cancelled` flag stops a slow response
  // from setting state on an unmounted component.
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const response = await fetch("/api/ledger");
        const json = (await response.json()) as LedgerData;
        if (!cancelled) setData(json);
      } catch {
        if (!cancelled) setNote("Could not reach /api/ledger.");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  async function act(action: "ceiling" | "grant", serverKey: string, value: number) {
    setBusy(true);
    setNote(null);
    try {
      const response = await fetch("/api/ledger", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action, serverKey, cents: value }),
      });
      const body = await response.json();
      if (!response.ok) {
        setNote(body.error ?? "Something went wrong.");
      } else if (action === "ceiling") {
        setNote(`Ceiling for "${serverKey}" is now ${cents(value)} per request.`);
      } else {
        setNote(`Granted "${serverKey}" a one-shot allowance of ${cents(value)}.`);
      }
      await load();
    } finally {
      setBusy(false);
    }
  }

  if (!data) {
    return (
      <div className="rounded-3xl border border-white/10 bg-white/5 p-8 text-slate-400">
        Loading the ledger…
      </div>
    );
  }

  if (!data.configured) {
    return (
      <div className="rounded-3xl border border-white/10 bg-white/5 p-8 text-slate-400">
        No <code className="font-mono text-amber-300">DATABASE_URL</code> is configured, so there is
        no ledger to read. Run <code className="font-mono text-amber-300">npm run db:init</code>.
      </div>
    );
  }

  const totalSpent = data.byServer.reduce((sum, row) => sum + row.spent_cents, 0);
  const totalRefused = data.byServer.reduce((sum, row) => sum + row.refused_cents, 0);
  const ceilingFor = (key: string) =>
    data.ceilings.find((c) => c.server_key === key)?.ceiling_cents ?? data.defaultCeilingCents;

  return (
    <div className="space-y-6">
      {/* ---- the two numbers that matter ---- */}
      <div className="grid gap-4 sm:grid-cols-2">
        <div className="rounded-3xl border border-white/10 bg-white/5 p-6">
          <div className="font-mono text-xs uppercase tracking-wider text-slate-500">
            spent on servers&apos; behalf
          </div>
          <div className="mt-2 text-4xl font-bold text-amber-300">{cents(totalSpent)}</div>
        </div>
        <div className="rounded-3xl border border-emerald-400/20 bg-emerald-400/5 p-6">
          <div className="font-mono text-xs uppercase tracking-wider text-slate-500">
            refused by the ceiling
          </div>
          <div className="mt-2 text-4xl font-bold text-emerald-300">{cents(totalRefused)}</div>
          <div className="mt-1 text-xs text-slate-500">
            what the gate saved you — and it cost nothing to save
          </div>
        </div>
      </div>

      {/* ---- per server, with the dial ---- */}
      <div className="overflow-hidden rounded-3xl border border-white/10 bg-white/5">
        <div className="border-b border-white/10 px-6 py-4 font-mono text-xs uppercase tracking-wider text-slate-400">
          spend by server
        </div>
        {data.byServer.length === 0 ? (
          <div className="px-6 py-8 text-slate-500">
            Nothing yet. Ask the agent to summarise the pantry week.
          </div>
        ) : (
          <div className="divide-y divide-white/5">
            {data.byServer.map((row) => (
              <div key={row.server_key} className="px-6 py-5">
                <div className="flex flex-wrap items-baseline justify-between gap-3">
                  <div>
                    <span className="font-mono text-sm text-amber-300">{row.server_key}</span>
                    <span className="ml-3 text-sm text-slate-500">
                      {row.allowed} allowed · {row.refused} refused
                    </span>
                  </div>
                  <div className="font-mono text-sm">
                    <span className="text-slate-300">{cents(row.spent_cents)}</span>
                    {row.refused_cents > 0 && (
                      <span className="ml-3 text-emerald-400">
                        +{cents(row.refused_cents)} refused
                      </span>
                    )}
                  </div>
                </div>
                <div className="mt-3 flex flex-wrap items-center gap-2 text-xs">
                  <span className="text-slate-500">
                    ceiling {cents(ceilingFor(row.server_key))} / request
                  </span>
                  <input
                    aria-label={`New ceiling for ${row.server_key}, in cents`}
                    className="w-20 rounded-lg border border-white/10 bg-slate-900 px-2 py-1 font-mono text-slate-200"
                    value={ceilingInput}
                    onChange={(event) => setCeilingInput(event.target.value)}
                  />
                  <button
                    disabled={busy}
                    onClick={() => void act("ceiling", row.server_key, Number(ceilingInput))}
                    className="rounded-lg border border-amber-400/30 bg-amber-400/10 px-3 py-1 font-medium text-amber-200 transition hover:bg-amber-400/20 disabled:opacity-40"
                  >
                    set ceiling (¢)
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* ---- refusals waiting on a human ---- */}
      {data.refusals.length > 0 && (
        <div className="overflow-hidden rounded-3xl border border-red-400/30 bg-red-500/5">
          <div className="border-b border-red-400/20 px-6 py-4 font-mono text-xs uppercase tracking-wider text-red-300">
            ⏸ your host said no — {data.refusals.length} awaiting you
          </div>
          <div className="divide-y divide-white/5">
            {data.refusals.map((refusal) => (
              <div key={refusal.id} className="px-6 py-5">
                <div className="text-sm text-slate-200">
                  <span className="font-mono text-amber-300">{refusal.server_key}</span> wanted{" "}
                  <span className="font-mono text-red-300">{cents(refusal.estimated_cents)}</span> on{" "}
                  <span className="font-mono">{refusal.model}</span>
                </div>
                <div className="mt-1 font-mono text-xs text-slate-500">
                  inside {refusal.tool_name}
                </div>
                {refusal.reason && (
                  <p className="mt-3 text-sm leading-relaxed text-slate-400">{refusal.reason}</p>
                )}
                <button
                  disabled={busy}
                  onClick={() =>
                    void act(
                      "grant",
                      refusal.server_key,
                      Math.ceil(refusal.estimated_cents * 1.2),
                    )
                  }
                  className="mt-4 rounded-lg border border-emerald-400/30 bg-emerald-400/10 px-4 py-2 text-sm font-medium text-emerald-200 transition hover:bg-emerald-400/20 disabled:opacity-40"
                >
                  Allow once ({cents(Math.ceil(refusal.estimated_cents * 1.2))})
                </button>
                <p className="mt-2 text-xs text-slate-600">
                  Takes effect on the agent&apos;s next attempt — the server holding the tool call
                  open could not have waited for you.
                </p>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* ---- the draws themselves ---- */}
      <div className="overflow-hidden rounded-3xl border border-white/10 bg-white/5">
        <div className="border-b border-white/10 px-6 py-4 font-mono text-xs uppercase tracking-wider text-slate-400">
          recent draws
        </div>
        <div className="max-h-80 overflow-y-auto divide-y divide-white/5">
          {data.draws.length === 0 && <div className="px-6 py-8 text-slate-500">(none)</div>}
          {data.draws.map((draw) => (
            <div key={draw.id} className="flex items-baseline gap-3 px-6 py-3 font-mono text-xs">
              <span>{draw.decision === "allowed" ? "💸" : "🛑"}</span>
              <span className="text-slate-600">
                {new Date(draw.created_at).toISOString().replace("T", " ").slice(0, 16)}
              </span>
              <span className="text-amber-300">{draw.server_key}</span>
              <span className="text-slate-500">{draw.tool_name}</span>
              <span className="text-slate-500">{draw.model}</span>
              <span
                className={`ml-auto ${draw.decision === "allowed" ? "text-slate-300" : "text-emerald-400"}`}
              >
                {draw.decision === "allowed"
                  ? cents(draw.actual_cents)
                  : `${cents(draw.estimated_cents)} refused`}
              </span>
            </div>
          ))}
        </div>
      </div>

      {note && (
        <div className="rounded-2xl border border-amber-400/30 bg-amber-400/10 px-5 py-3 text-sm text-amber-200">
          {note}
        </div>
      )}

      <p className="text-xs text-slate-600">
        Prices last checked {data.pricesCheckedOn} — see{" "}
        <code className="font-mono">lib/pricing.ts</code>. A price table is a dated fact, not a
        constant.
      </p>
    </div>
  );
}
