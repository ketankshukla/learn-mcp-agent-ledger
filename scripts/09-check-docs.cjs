/**
 * Link + anchor checker for the repo's markdown.
 *
 * ⚠️ CRLF FIRST. A fresh Windows clone has \r\n, and a naive \n-based regex
 * leaves a trailing \r on every heading — which silently becomes part of the
 * slug and reports dozens of false failures.
 *
 * ⚠️ GitHub's slug rule: lowercase, strip anything that isn't a letter/digit/
 * space/hyphen, then replace EACH space with a hyphen WITHOUT collapsing runs.
 * So "Part 1 — The ceiling" -> "part-1--the-ceiling" (two hyphens: the em-dash
 * is stripped but the spaces on both sides of it are not).
 */
const fs = require("fs");
const path = require("path");

const root = process.argv[2] || ".";
const files = ["README.md", "BUILD_FROM_SCRATCH.md", "NEXT_STEP.md", "PROJECT_5_KICKOFF_PROMPT.md"];

function slug(heading) {
  return heading
    .trim()
    .toLowerCase()
    .replace(/[^\w\- ]+/g, "") // drop punctuation, emoji, em-dashes
    .replace(/ /g, "-"); // EACH space -> one hyphen, runs preserved
}

let problems = 0;
const anchors = new Map();

// Pass 1 — collect every heading anchor per file.
for (const file of files) {
  const full = path.join(root, file);
  if (!fs.existsSync(full)) {
    console.log(`MISSING FILE  ${file}`);
    problems++;
    continue;
  }
  const text = fs.readFileSync(full, "utf8").replace(/\r/g, "");
  const set = new Set();
  // Ignore headings inside fenced code blocks.
  let inFence = false;
  for (const line of text.split("\n")) {
    if (/^\s*```/.test(line)) inFence = !inFence;
    if (inFence) continue;
    const m = /^(#{1,6})\s+(.*)$/.exec(line);
    if (m) set.add(slug(m[2]));
  }
  anchors.set(file, set);
}

// Pass 2 — check every link.
for (const file of files) {
  const full = path.join(root, file);
  if (!fs.existsSync(full)) continue;
  const text = fs.readFileSync(full, "utf8").replace(/\r/g, "");

  const linkRe = /\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  let m;
  while ((m = linkRe.exec(text)) !== null) {
    const label = m[1];
    const target = m[2];
    if (/^https?:|^mailto:/.test(target)) continue;

    const [filePart, hash] = target.split("#");
    const targetFile = filePart === "" ? file : filePart;

    // Relative file must exist.
    if (filePart !== "") {
      const resolved = path.join(root, filePart);
      if (!fs.existsSync(resolved)) {
        console.log(`BROKEN FILE   ${file}: [${label}](${target})`);
        problems++;
        continue;
      }
    }

    if (!hash) continue;

    const set = anchors.get(targetFile);
    if (!set) {
      console.log(`UNCHECKED     ${file}: [${label}](${target}) — not a tracked md file`);
      continue;
    }
    if (!set.has(hash)) {
      console.log(`BROKEN ANCHOR ${file}: [${label}](${target})`);
      const near = [...set].filter((a) => a.includes(hash.slice(0, 12)) || hash.includes(a.slice(0, 12)));
      if (near.length) console.log(`              did you mean: ${near.slice(0, 3).join(", ")}`);
      problems++;
    }
  }
}

// Pass 3 — TOC labels must point at the section they claim.
// A link whose label is "Five agents, one human" pointing at the seatbelts
// section is a link that resolves and still lies.
for (const file of files) {
  const full = path.join(root, file);
  if (!fs.existsSync(full)) continue;
  const text = fs.readFileSync(full, "utf8").replace(/\r/g, "");
  const headings = new Map();
  let inFence = false;
  for (const line of text.split("\n")) {
    if (/^\s*```/.test(line)) inFence = !inFence;
    if (inFence) continue;
    const m = /^(#{1,6})\s+(.*)$/.exec(line);
    if (m) headings.set(slug(m[2]), m[2]);
  }

  const rowRe = /\|\s*\[([^\]]+)\]\(#([^)]+)\)\s*\|\s*([^|]+)\|/g;
  let m;
  while ((m = rowRe.exec(text)) !== null) {
    const anchor = m[2];
    const description = m[3].trim();
    const headingText = headings.get(anchor);
    if (!headingText) continue;
    // The heading, minus its "Part N — " prefix, should share real words with
    // the row's description.
    const strip = (s) =>
      s
        .toLowerCase()
        .replace(/^(part|stage|appendix)\s+\S+\s*[—-]*\s*/i, "")
        .replace(/[^\w ]+/g, " ")
        .split(/\s+/)
        .filter((w) => w.length > 3);
    // Compare on 4-character stems, not whole words. "Verify and ship" vs
    // "Verified and shipped" is the same section described in two tenses, and
    // an exact-word check calls that a mismatch — a checker that cries wolf is
    // a checker you stop reading.
    const stem = (w) => w.slice(0, 4);
    const a = new Set(strip(headingText).map(stem));
    const b = strip(description).map(stem);
    const overlap = b.filter((w) => a.has(w)).length;
    if (b.length > 0 && overlap === 0) {
      console.log(`TOC MISMATCH  ${file}: "${description}" -> #${anchor} ("${headingText}")`);
      problems++;
    }
  }
}

console.log(
  problems === 0
    ? `\nPASS: every internal link and TOC anchor resolves, across ${files.length} files.`
    : `\nFAIL: ${problems} problem(s).`,
);
process.exit(problems === 0 ? 0 : 1);
