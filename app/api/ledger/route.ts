/**
 * app/api/ledger/route.ts — reading and steering the ledger from the browser.
 *
 * GET  /api/ledger            spend by server, ceilings, recent draws, open refusals
 * POST /api/ledger            { action: "ceiling" | "grant", serverKey, cents }
 *
 * ⚠️ The POST half is what makes the demo a demo. "Set the per-server ceiling
 * to two cents and watch your host refuse" has to be a thing you can DO from
 * the page — a demonstration that needs a redeploy is a screenshot.
 */

import { NextResponse } from "next/server";
import {
  grantAllowance,
  listCeilings,
  pendingRefusals,
  recentDraws,
  setCeiling,
  spendByServer,
} from "@/lib/ledger";
import { isDatabaseConfigured } from "@/lib/db";
import { DEFAULT_CEILING_CENTS, spendRuleSummary } from "@/lib/spend-gate";
import { PRICES_CHECKED_ON, describePrices } from "@/lib/pricing";

export async function GET() {
  if (!isDatabaseConfigured()) {
    return NextResponse.json({
      configured: false,
      byServer: [],
      ceilings: [],
      draws: [],
      refusals: [],
      defaultCeilingCents: DEFAULT_CEILING_CENTS,
      rules: spendRuleSummary(),
      pricesCheckedOn: PRICES_CHECKED_ON,
      priceTable: describePrices(),
    });
  }

  const [byServer, ceilings, draws, refusals] = await Promise.all([
    spendByServer(),
    listCeilings(),
    recentDraws(20),
    pendingRefusals(5),
  ]);

  return NextResponse.json({
    configured: true,
    byServer,
    ceilings,
    draws,
    refusals,
    defaultCeilingCents: DEFAULT_CEILING_CENTS,
    rules: spendRuleSummary(),
    pricesCheckedOn: PRICES_CHECKED_ON,
    priceTable: describePrices(),
  });
}

export async function POST(request: Request) {
  if (!isDatabaseConfigured()) {
    return NextResponse.json({ error: "No database configured." }, { status: 503 });
  }

  const body = (await request.json()) as {
    action?: string;
    serverKey?: string;
    cents?: number;
  };

  const serverKey = typeof body.serverKey === "string" ? body.serverKey.trim() : "";
  const cents = Number(body.cents);

  // Validate rather than trust. This endpoint sets a SPENDING LIMIT — a NaN
  // reaching the database here would be a ceiling that compares false against
  // everything, which is a gate that silently stops gating.
  if (!serverKey) {
    return NextResponse.json({ error: "serverKey is required." }, { status: 400 });
  }
  if (!Number.isFinite(cents) || cents < 0 || cents > 500) {
    return NextResponse.json(
      { error: "cents must be a number between 0 and 500." },
      { status: 400 },
    );
  }

  if (body.action === "ceiling") {
    await setCeiling(serverKey, cents, "set from the browser");
    return NextResponse.json({ ok: true, serverKey, ceilingCents: cents });
  }

  if (body.action === "grant") {
    const id = await grantAllowance({
      serverKey,
      maxCents: cents,
      reason: "granted from the browser",
    });
    return NextResponse.json({ ok: true, grantId: id, serverKey, maxCents: cents });
  }

  return NextResponse.json({ error: 'action must be "ceiling" or "grant".' }, { status: 400 });
}

export const runtime = "nodejs";
