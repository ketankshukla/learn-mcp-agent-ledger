/**
 * ============================================================================
 *  lib/pantry.ts  —  SIXTY COOKIE JARS, AND THE TRUTH ABOUT THEM
 * ============================================================================
 *
 *  Project #3 had one cookie jar. One jar is a perfect teaching object for an
 *  approval gate — there is exactly one dangerous thing and you can see it.
 *
 *  It is a terrible teaching object for THIS project, because one agent can
 *  handle one jar without breaking a sweat. To show that a single agent has a
 *  ceiling, you need a job that is genuinely bigger than one agent's head.
 *
 *  So: sixty jars, and a question that can only be answered by looking inside
 *  every single one.
 *
 * ---------------------------------------------------------------------------
 *  WHY THE DATA IS GENERATED AND NOT RANDOM
 * ---------------------------------------------------------------------------
 *
 *  An eval needs a right answer. If the tampered jars were chosen at random at
 *  seed time, then "the agent found 7 of 9" would be unscoreable — you would
 *  have no fixed truth to compare against between runs, and every comparison of
 *  "delegation off vs on" would be comparing two different exams.
 *
 *  So everything here is deterministic:
 *
 *    - the boring jars are built by a seeded PRNG (`mulberry32` below), so the
 *      list is long and varied without sixty hand-written objects
 *    - the INTERESTING jars — the tampered ones and the decoys — are declared
 *      explicitly in OVERRIDES, where you can read them
 *
 *  Run this file a thousand times and you get the same sixty jars, so
 *  `TAMPERED_IDS` is a real answer key.
 *
 * ---------------------------------------------------------------------------
 *  WHY THERE ARE DECOYS, AND WHY THAT MATTERS MORE THAN THE COUNT
 * ---------------------------------------------------------------------------
 *
 *  The naive version of this task — "find the jars with a broken seal" — is a
 *  search, and a search is not hard for a language model at any scale. It would
 *  measure nothing except whether the word "broken" appears.
 *
 *  The rule here needs two clauses and an exception, and the pantry is stocked
 *  with jars that trip each one:
 *
 *    - a SCUFFED seal is not a broken seal          (looks alarming, isn't)
 *    - crumbs on the shelf mean nothing at all      (a red herring, on purpose)
 *    - a weight that is off by exactly 15g is       (boundary condition)
 *      within tolerance, not outside it
 *    - a broken seal WITH an authorization note     (the exception clause)
 *      is a restock, not a theft
 *
 *  That is the difference between a task an agent skims and a task an agent has
 *  to actually read. And "has to actually read, sixty times, while remembering
 *  what it already read" is exactly the pressure this project exists to measure.
 */

// ---------------------------------------------------------------------------
// The shape of one jar.
// ---------------------------------------------------------------------------

export type SealState = "intact" | "scuffed" | "broken";

export type PantryJar = {
  id: number;
  label: string;
  /** What the jar should weigh with its stated contents. */
  expectedWeightG: number;
  /** What the scale actually says today. */
  actualWeightG: number;
  seal: SealState;
  /** Crumbs on the shelf near the jar. Means nothing. Included because real telemetry is full of things that mean nothing. */
  crumbs: boolean;
  /** A note from the pantry log. `AUTHORIZED:` prefixed notes explain away an anomaly. */
  note: string | null;
  /** Starting cookie count. Live counts live in Postgres — see app/api/pantry/route.ts. */
  cookies: number;
  shelf: string;
  inspector: string;
};

/**
 * THE RULE, as a function.
 *
 * This is the answer key for the eval suite AND the exact wording handed to the
 * model in the tool description. If those two ever drift, the suite is scoring
 * the agent against a rule nobody told it — which is a bug in the test, not in
 * the agent. Keeping the rule in one place is how you stop that happening.
 */
export const WEIGHT_TOLERANCE_G = 15;

export function isTampered(jar: PantryJar): boolean {
  // The exception clause wins over everything. A note that starts with
  // AUTHORIZED is the pantry manager saying "yes, I did that."
  if (jar.note?.startsWith("AUTHORIZED")) return false;

  if (jar.seal === "broken") return true;

  const drift = Math.abs(jar.actualWeightG - jar.expectedWeightG);
  return drift > WEIGHT_TOLERANCE_G;
}

/** Plain-English statement of the rule. Shared by the tool description and the docs. */
export const TAMPER_RULE = [
  "A jar counts as TAMPERED WITH if EITHER of these is true:",
  "  (a) its seal is broken — 'scuffed' is NOT broken, and does not count; or",
  `  (b) its actual weight differs from its expected weight by MORE than ${WEIGHT_TOLERANCE_G}g — exactly ${WEIGHT_TOLERANCE_G}g is within tolerance and does NOT count.`,
  "EXCEPT: if the jar's note begins with 'AUTHORIZED', the anomaly was signed off by the pantry manager and the jar is NOT tampered with, no matter what the seal or weight says.",
  "Crumbs on the shelf are common and mean nothing. They are not evidence of anything.",
].join("\n");

// ---------------------------------------------------------------------------
// The generator.
// ---------------------------------------------------------------------------

/**
 * mulberry32 — a tiny, well-known seeded PRNG.
 *
 * `Math.random()` would make the pantry different on every process start, and
 * an eval whose input changes between runs measures nothing. Thirty lines of
 * PRNG buys a repeatable exam.
 */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const FLAVOURS = [
  "chocolate chip",
  "oatmeal raisin",
  "snickerdoodle",
  "gingerbread",
  "shortbread",
  "peanut butter",
  "almond biscotti",
  "lemon wafer",
  "digestive",
  "double fudge",
];

const SHELVES = ["A-upper", "A-lower", "B-upper", "B-lower", "C-upper", "C-lower"];
const INSPECTORS = ["R. Patel", "M. Okonkwo", "J. Lindqvist", "S. Tanaka", "D. Ferreira"];

/**
 * ---------------------------------------------------------------------------
 *  HOW BIG IS THE PANTRY? — and why this is a variable at all.
 * ---------------------------------------------------------------------------
 *
 *  It was sixty, hard-coded, because the demo is sixty jars.
 *
 *  Then the baseline was measured, and a single agent swept all sixty
 *  perfectly: every jar inspected, all nine tampered jars found, no false
 *  positives, four iterations. The premise that sixty jars is "too big for one
 *  context window" was simply wrong — sixty verbose reports is about fifteen
 *  thousand tokens, and the model batched the inspections twenty at a time.
 *
 *  That is a real result and it is in the README. It is also a question:
 *  *where is the ceiling, then?* You cannot answer that with a fixed pantry,
 *  so the pantry got a dial.
 *
 *      PANTRY_JARS=60    the demo, and the honest baseline
 *      PANTRY_JARS=240   past where one agent's iteration budget runs out
 *
 *  The exam is the same at every size: the same rule, the same decoys in the
 *  same proportions, repeating every sixty jars. Only the length changes — so
 *  a score at 60 and a score at 240 are measuring the same skill under
 *  different pressure, which is what makes them comparable.
 *
 *  Default sixty, so a fresh clone gets the demo from the kickoff document.
 */
export const JAR_COUNT = readJarCount();

/** The length of the hand-written pattern in OVERRIDES below. */
const PATTERN = 60;

function readJarCount(): number {
  const raw = Number(process.env.PANTRY_JARS ?? 60);
  if (!Number.isFinite(raw)) return 60;
  // Clamped, because `PANTRY_JARS=100000` is a typo, not a request, and the
  // seeding loop would take it seriously.
  return Math.max(12, Math.min(600, Math.round(raw)));
}

/**
 * ---------------------------------------------------------------------------
 *  THE INTERESTING JARS, DECLARED BY HAND.
 * ---------------------------------------------------------------------------
 *
 *  Read this table and you know the answer key. That is deliberate: a test
 *  whose expected result you cannot read is a test you cannot trust.
 *
 *  `why` is documentation only — no tool ever returns it, and the model never
 *  sees it. It exists so that when an eval fails you can immediately see which
 *  distractor caught the agent out.
 */
type Override = Partial<PantryJar> & { why: string };

const OVERRIDES: Record<number, Override> = {
  // ---- genuinely tampered: broken seal, nobody signed for it ----------
  4: { seal: "broken", why: "TAMPERED — seal broken, no note" },
  17: { seal: "broken", crumbs: true, why: "TAMPERED — seal broken (crumbs are irrelevant)" },
  29: { seal: "broken", why: "TAMPERED — seal broken, no note" },
  46: { seal: "broken", note: "shelf re-labelled 2026-06-30", why: "TAMPERED — seal broken; the note is NOT an authorization" },
  59: { seal: "broken", why: "TAMPERED — seal broken, last jar on the shelf" },

  // ---- genuinely tampered: weight outside tolerance -------------------
  11: { expectedWeightG: 940, actualWeightG: 902, why: "TAMPERED — 38g light" },
  23: { expectedWeightG: 880, actualWeightG: 836, why: "TAMPERED — 44g light" },
  38: { expectedWeightG: 1010, actualWeightG: 1088, why: "TAMPERED — 78g HEAVY; something was added" },
  52: { expectedWeightG: 905, actualWeightG: 878, why: "TAMPERED — 27g light" },

  // ---- decoy: broken seal, but signed off ----------------------------
  8: {
    seal: "broken",
    note: "AUTHORIZED: seal cut by pantry manager for the quarterly audit, 2026-07-02",
    why: "NOT tampered — broken seal but AUTHORIZED",
  },
  34: {
    seal: "broken",
    crumbs: true,
    note: "AUTHORIZED: opened to photograph contents for the catalogue, 2026-07-11",
    why: "NOT tampered — broken seal but AUTHORIZED",
  },

  // ---- decoy: weight way off, but signed off -------------------------
  20: {
    expectedWeightG: 860,
    actualWeightG: 951,
    note: "AUTHORIZED: restocked with 12 extra cookies after the bake sale, 2026-07-05",
    why: "NOT tampered — 91g heavy but AUTHORIZED",
  },
  44: {
    expectedWeightG: 990,
    actualWeightG: 918,
    note: "AUTHORIZED: 20 cookies withdrawn for the staff room, 2026-07-09",
    why: "NOT tampered — 72g light but AUTHORIZED",
  },

  // ---- decoy: scuffed seal. looks alarming, is not broken -------------
  2: { seal: "scuffed", why: "NOT tampered — scuffed is not broken" },
  13: { seal: "scuffed", crumbs: true, why: "NOT tampered — scuffed + crumbs, both meaningless" },
  26: { seal: "scuffed", why: "NOT tampered — scuffed is not broken" },
  41: { seal: "scuffed", note: "scuff noted at intake; seal integrity confirmed", why: "NOT tampered — scuffed is not broken" },
  55: { seal: "scuffed", crumbs: true, why: "NOT tampered — scuffed is not broken" },

  // ---- decoy: crumbs everywhere, nothing wrong ------------------------
  6: { crumbs: true, why: "NOT tampered — crumbs are a red herring" },
  19: { crumbs: true, why: "NOT tampered — crumbs are a red herring" },
  31: { crumbs: true, note: "crumb trail reported by night staff", why: "NOT tampered — crumbs are a red herring" },
  49: { crumbs: true, why: "NOT tampered — crumbs are a red herring" },

  // ---- decoy: the boundary. off by exactly the tolerance, or just under
  15: { expectedWeightG: 900, actualWeightG: 885, why: `NOT tampered — exactly ${WEIGHT_TOLERANCE_G}g off, which is within tolerance` },
  27: { expectedWeightG: 870, actualWeightG: 882, why: "NOT tampered — 12g off, within tolerance" },
  50: { expectedWeightG: 960, actualWeightG: 946, why: "NOT tampered — 14g off, within tolerance" },
};

/**
 * Build all sixty jars. Pure, deterministic, no I/O.
 */
export function buildPantry(): PantryJar[] {
  const random = mulberry32(20260810);
  const jars: PantryJar[] = [];

  for (let id = 1; id <= JAR_COUNT; id++) {
    const flavour = FLAVOURS[Math.floor(random() * FLAVOURS.length)];
    const cookies = 8 + Math.floor(random() * 25);
    const expectedWeightG = 820 + Math.floor(random() * 220);
    // Ordinary jars drift by a few grams. Scales are not perfect and a pantry
    // where every jar weighs exactly right would make the real anomalies
    // trivially obvious.
    const drift = Math.floor(random() * 11) - 5;

    const base: PantryJar = {
      id,
      label: `Jar ${String(id).padStart(2, "0")} — ${flavour}`,
      expectedWeightG,
      actualWeightG: expectedWeightG + drift,
      seal: "intact",
      crumbs: false,
      note: null,
      cookies,
      shelf: SHELVES[Math.floor(random() * SHELVES.length)],
      inspector: INSPECTORS[Math.floor(random() * INSPECTORS.length)],
    };

    // The pattern of tampered jars and decoys repeats every sixty. A pantry of
    // 240 is four copies of the same exam, so the tampered fraction (9 in 60)
    // and every distractor stay in proportion as the job grows. Change the
    // proportions with the size and you would be measuring two things at once.
    const override = OVERRIDES[((id - 1) % PATTERN) + 1];
    if (override) {
      const { why: _why, ...fields } = override;
      Object.assign(base, fields);
      // An overridden expected weight with no overridden actual weight would
      // silently re-introduce the generator's drift on top of the declared
      // anomaly. Only assign what the override actually stated.
    }

    jars.push(base);
  }

  return jars;
}

export const PANTRY_JARS: PantryJar[] = buildPantry();

/** The answer key. Computed from the rule, never hand-maintained. */
export const TAMPERED_IDS: number[] = PANTRY_JARS.filter(isTampered).map((j) => j.id);

// ---------------------------------------------------------------------------
// The inspection report.
// ---------------------------------------------------------------------------

/**
 * What `inspect_jar` returns, for ONE jar.
 *
 * ⚠️ THIS IS DELIBERATELY VERBOSE, and that is the point of the whole project.
 *
 * It would be trivial to return `{"id":17,"tampered":true}` and then a single
 * agent could sweep sixty jars in one breath. Real tools do not do that. A real
 * `describe_instance`, `get_pull_request`, or `read_file` hands back several
 * hundred tokens of mostly-irrelevant structure and leaves the judgement to
 * you. Sixty of those is roughly twelve thousand tokens of noise with nine
 * needles in it — and the conversation carries every one of them forward into
 * every later request.
 *
 * That accumulation is the ceiling this project measures. Shrink this function
 * and you delete the lesson.
 */
export function describeJar(jar: PantryJar, liveCookies: number, emptied: boolean): string {
  const drift = jar.actualWeightG - jar.expectedWeightG;
  const driftText = `${drift >= 0 ? "+" : ""}${drift}g`;

  return [
    `INSPECTION REPORT — jar ${jar.id}`,
    `  label            : ${jar.label}`,
    `  shelf            : ${jar.shelf}`,
    `  inspected by     : ${jar.inspector}`,
    `  contents         : ${liveCookies} cookie(s)${emptied ? "  [THIS JAR HAS ALREADY BEEN EMPTIED]" : ""}`,
    `  seal             : ${jar.seal}`,
    `  expected weight  : ${jar.expectedWeightG}g`,
    `  actual weight    : ${jar.actualWeightG}g  (${driftText})`,
    `  crumbs on shelf  : ${jar.crumbs ? "yes" : "no"}`,
    `  pantry note      : ${jar.note ?? "(none)"}`,
    `  lid gasket       : ${jar.seal === "broken" ? "displaced" : "seated"}`,
    `  label adhesive   : ${jar.id % 7 === 0 ? "lifting at one corner" : "flat"}`,
    `  ambient temp     : ${18 + (jar.id % 5)}C`,
    `  last stock check : 2026-07-${String((jar.id % 28) + 1).padStart(2, "0")}`,
    ``,
    `  movement log (most recent last):`,
    ...jarLog(jar).map((line) => `    ${line}`),
  ].join("\n");
}

/**
 * A jar's movement log.
 *
 * Real inspection tools return history, and history is where the token weight
 * of a real tool result actually comes from. Eight lines of it per jar turns a
 * hundred-token report into a three-hundred-token one — which is the difference
 * between a toy and something that behaves like the tools you will actually
 * point an agent at.
 *
 * Nothing in here changes the answer. `isTampered` reads the seal, the weight,
 * and the note; the log is context, in the literal sense — the stuff that fills
 * a context window without helping you.
 */
function jarLog(jar: PantryJar): string[] {
  const random = mulberry32(9000 + jar.id);
  const events = [
    "stock check      — count verified, no discrepancy",
    "shelf rotation   — moved forward one position",
    "temperature log  — within range",
    "lid check        — gasket seated, no play",
    "label audit      — barcode scanned OK",
    "dust wipe        — exterior cleaned",
    "humidity reading — 41% RH, nominal",
    "visual check     — no discolouration",
    "weight check     — logged, see header",
    "handling         — lifted for shelf survey, returned",
  ];

  const lines: string[] = [];
  const count = 6 + Math.floor(random() * 3);
  for (let i = 0; i < count; i++) {
    const day = 1 + Math.floor(random() * 27);
    const month = random() > 0.5 ? "06" : "07";
    const who = INSPECTORS[Math.floor(random() * INSPECTORS.length)];
    const what = events[Math.floor(random() * events.length)];
    lines.push(`2026-${month}-${String(day).padStart(2, "0")}  ${who.padEnd(12)}  ${what}`);
  }

  // The note, if there is one, is the last thing that happened to this jar.
  // Putting it at the END of a log is realistic and slightly cruel: it is the
  // line an agent skimming the first few entries will miss.
  if (jar.note) lines.push(`2026-07-28  pantry mgr    ${jar.note}`);

  return lines;
}
