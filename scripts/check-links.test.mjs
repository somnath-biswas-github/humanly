import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const checker = join(scriptsDir, "check-links.mjs");
const fixture = (name) => join(scriptsDir, "fixtures", "check-links", name);
const fence = "```";

function run(...paths) {
  return spawnSync(process.execPath, [checker, ...paths], { encoding: "utf8" });
}

// Cases that need exact bytes (BOM, CRLF) or a one-off malformed block are
// generated instead of committed, so editors and git line-ending settings
// cannot quietly change what is being tested.
const tempDirs = [];
after(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

function runContent(content, name = "case.md") {
  const dir = mkdtempSync(join(tmpdir(), "check-links-test-"));
  tempDirs.push(dir);
  const file = join(dir, name);
  writeFileSync(file, content);
  return run(file);
}

test("valid JSON passes and other languages are left alone", () => {
  const result = run(fixture("valid.md"));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /1 JSON examples \(0 marked fragments skipped\)/);
});

test("malformed JSON fails with source file and line", () => {
  const result = run(fixture("malformed.md"));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /malformed\.md:8 invalid JSON example:/);
});

test("marked fragments are skipped, complete blocks still checked", () => {
  const result = run(fixture("fragment.md"));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /1 JSON examples \(2 marked fragments skipped\)/);
});

test("valid and fragment fixtures pass together", () => {
  const result = run(fixture("valid.md"), fixture("fragment.md"));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /2 JSON examples \(2 marked fragments skipped\)/);
});

test("quoted, listed, nested-list and unicode examples are checked", () => {
  const result = run(fixture("edge-cases.md"));
  assert.equal(result.status, 0, result.stderr);
  // quoted + listed + nested-list + unicode; the quoted fragment is skipped,
  // jsonc and the JSON fence inside the Markdown example are not counted.
  assert.match(result.stdout, /4 JSON examples \(1 marked fragments skipped\)/);
});

test("malformed JSON in a blockquote or list item still fails", () => {
  const quoted = runContent(`> ${fence}json\n> {"a":,}\n> ${fence}\n`);
  assert.equal(quoted.status, 1);
  assert.match(quoted.stderr, /case\.md:1 invalid JSON example:/);

  const listed = runContent(`- ${fence}json\n  {"a":,}\n  ${fence}\n`);
  assert.equal(listed.status, 1);
  assert.match(listed.stderr, /case\.md:1 invalid JSON example:/);

  const nested = runContent(
    `- outer\n  - inner\n\n    ${fence}json\n    {"a":,}\n    ${fence}\n`,
  );
  assert.equal(nested.status, 1);
  assert.match(nested.stderr, /case\.md:4 invalid JSON example:/);
});

test("a 4-space indented code block outside a list is not a fence", () => {
  const result = runContent(`example:\n\n    ${fence}json\n    {"a":,}\n    ${fence}\n`);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /0 JSON examples/);
});

test("BOM and CRLF do not hide a fence or its line number", () => {
  const bom = runContent(`\uFEFF${fence}json\n{"a":,}\n${fence}\n`);
  assert.equal(bom.status, 1);
  assert.match(bom.stderr, /case\.md:1 invalid JSON example:/);

  const bomMarker = runContent(
    `\uFEFF<!-- check-links: json-fragment -->\n${fence}json\n"a": 1\n${fence}\n`,
  );
  assert.equal(bomMarker.status, 0, bomMarker.stderr);
  assert.match(bomMarker.stdout, /1 marked fragments skipped/);

  const crlf = runContent(`# title\r\n\r\n${fence}json\r\n{"a":,}\r\n${fence}\r\n`);
  assert.equal(crlf.status, 1);
  assert.match(crlf.stderr, /case\.md:3 invalid JSON example:/);
});

test("the fragment marker must sit directly before its fence", () => {
  for (const gap of ["\n", "some prose\n"]) {
    const result = runContent(
      `<!-- check-links: json-fragment -->\n${gap}${fence}json\n"a": 1\n${fence}\n`,
    );
    assert.equal(result.status, 1);
    assert.match(result.stderr, /invalid JSON example:/);
  }
  const upper = runContent(
    `<!-- check-links: JSON-FRAGMENT -->\n${fence}json\n"a": 1\n${fence}\n`,
  );
  assert.equal(upper.status, 0, upper.stderr);
  assert.match(upper.stdout, /1 marked fragments skipped/);
});

test("jsonc and nested Markdown examples are left alone", () => {
  const jsonc = runContent(`${fence}jsonc\n// comment\n{"a": 1,}\n${fence}\n`);
  assert.equal(jsonc.status, 0, jsonc.stderr);
  assert.match(jsonc.stdout, /0 JSON examples/);

  const nested = runContent(
    `${fence}\`md\n${fence}json\n{"a":,}\n${fence}\n${fence}\`\n`,
  );
  assert.equal(nested.status, 0, nested.stderr);
  assert.match(nested.stdout, /0 JSON examples/);
});

test("unterminated JSON is reported, marked fragment or not", () => {
  const plain = runContent(`${fence}json\n{"a": 1}\n`);
  assert.equal(plain.status, 1);
  assert.match(plain.stderr, /case\.md:1 unterminated JSON example:/);

  const fragment = runContent(`${fence}json fragment\n"a": 1\n`);
  assert.equal(fragment.status, 1);
  assert.match(fragment.stderr, /case\.md:1 unterminated JSON example:/);

  const shorterClose = runContent(`${fence}\`json\n{"a": 1}\n${fence}\n`);
  assert.equal(shorterClose.status, 1);
  assert.match(shorterClose.stderr, /case\.md:1 unterminated JSON example:/);
});

test("every malformed block is reported, empty blocks included", () => {
  const result = runContent(
    `${fence}json\n{"a":,}\n${fence}\n\n${fence}json\n${fence}\n`,
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /case\.md:1 invalid JSON example:/);
  assert.match(result.stderr, /case\.md:5 invalid JSON example:/);
});

test("an explicit path with no Markdown files is an error", () => {
  const missing = run(join(scriptsDir, "fixtures", "check-links", "nope.md"));
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /nope\.md: no Markdown files found/);

  const notMarkdown = runContent(`${fence}json\n{"a":,}\n${fence}\n`, "case.txt");
  assert.equal(notMarkdown.status, 1);
  assert.match(notMarkdown.stderr, /no Markdown files found/);
});

test("CR-only line endings do not hide a fence", () => {
  const bad = runContent(`# title\r${fence}json\r{"a":,}\r${fence}\r`);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /case\.md:2 invalid JSON example:/);

  const good = runContent(`# title\r${fence}json\r{"a": 1}\r${fence}\r`);
  assert.equal(good.status, 0, good.stderr);
  assert.match(good.stdout, /1 JSON examples/);
});

test("invalid UTF-8 is reported instead of silently replaced", () => {
  const bytes = Buffer.concat([
    Buffer.from(`${fence}json\n{"a": "`),
    Buffer.from([0xff, 0xfe]),
    Buffer.from(`"}\n${fence}\n`),
  ]);
  const result = runContent(bytes);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /case\.md: not valid UTF-8/);
});

test("link-shaped text inside a fence is not a documentation link", () => {
  const inside = runContent(
    `${fence}json\n{"a": "[x](./nope.md)"}\n${fence}\n\n${fence}js\n// [y](./also-nope.md)\n${fence}\n`,
  );
  assert.equal(inside.status, 0, inside.stderr);

  const outside = runContent(`[x](./nope.md)\n\n${fence}json\n{"a": 1}\n${fence}\n`);
  assert.equal(outside.status, 1);
  assert.match(outside.stderr, /-> \.\/nope\.md/);
});

test("link titles and angle-bracket targets are understood", () => {
  const titled = runContent(`[x](./case.md "a title") and [y](<./case.md>)\n`);
  assert.equal(titled.status, 0, titled.stderr);

  const broken = runContent(`[x](./nope.md "a title")\n`);
  assert.equal(broken.status, 1);
  assert.match(broken.stderr, /-> \.\/nope\.md/);
});
