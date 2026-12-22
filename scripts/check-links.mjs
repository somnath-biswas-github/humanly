// Checks internal documentation links and validates fenced ```json blocks
// in the Markdown files it scans. Invalid JSON is reported with its source
// file and the line of the opening fence, and exits nonzero.
//
// Intentional JSON fragments (incomplete examples that must not be parsed)
// are marked in one of two ways, and only the marked block is skipped:
//
//   ```json fragment
//   "status": "ok"
//   ```
//
// or with an HTML comment on the line directly before the fence:
//
//   <!-- check-links: json-fragment -->
//   ```json
//   "status": "ok"
//   ```
//
// The comment must sit directly before its fence, with nothing in between,
// and a marked fragment still needs its closing fence. Fences inside
// blockquotes and list items are checked too. Other fenced languages are
// left alone, including ```jsonc and ```json5: comments and trailing commas
// are not JSON, so parsing them would reject valid examples.
//
// With no arguments the default documentation roots are checked; explicit
// file or directory arguments check only those paths (used by the fixtures
// in scripts/fixtures/check-links/), and an explicit path with no Markdown
// files is an error rather than a silent pass.
import { access, readFile, readdir } from "node:fs/promises";
import { dirname, extname, join, relative, resolve, sep } from "node:path";

const root = resolve(import.meta.dirname, "..");
const explicitRoots = process.argv.length > 2;
const roots = explicitRoots ? process.argv.slice(2) : [
  "README.md",
  "CONTRIBUTING.md",
  "SECURITY.md",
  "CODE_OF_CONDUCT.md",
  "CHANGELOG.md",
  "docs",
  "examples",
  "sdk",
  "packages/sdk/README.md",
  "packages/cli/README.md",
  "packages/python-sdk/README.md",
];
const markdownExtensions = new Set([".md", ".mdx"]);
const failures = [];
let jsonChecked = 0;
let jsonFragmentsSkipped = 0;

async function collect(path) {
  const absolute = resolve(root, path);
  try {
    const entries = await readdir(absolute, { withFileTypes: true });
    const nested = await Promise.all(entries.map((entry) =>
      collect(relative(root, join(absolute, entry.name)))));
    return nested.flat();
  } catch {
    if (!markdownExtensions.has(extname(absolute))) return [];
    return access(absolute).then(() => [absolute], () => []);
  }
}

function candidates(file, target) {
  const withoutFragment = target.split("#")[0].split("?")[0];
  if (!withoutFragment) return [];
  const base = withoutFragment.startsWith("/")
    ? resolve(root, withoutFragment.slice(1))
    : resolve(dirname(file), withoutFragment);
  return [
    base,
    `${base}.md`,
    `${base}.mdx`,
    join(base, "README.md"),
    join(base, "index.md"),
    join(base, "index.mdx"),
  ];
}

const fencePattern = /^([ ]*)(`{3,}|~{3,})[ \t]*(.*)$/;
const fragmentComment = /^([ ]*)<!--\s*check-links:\s*json-fragment\s*-->[ \t]*$/i;
const listItemPattern = /^([ ]*)([-*+]|\d{1,9}[.)])([ \t]+)(.*)$/;

function displayPath(file) {
  const rel = relative(root, file);
  return rel === ".." || rel.startsWith(`..${sep}`) ? file : rel;
}

// Fences quoted in the docs are still examples, so strip blockquote markers
// ("> ", "> > ") before looking for a fence. A list marker is stripped only
// when the item itself opens with a fence or the fragment marker, as in
// "- ```json".
function stripBlockquote(line) {
  let rest = line;
  let match;
  while ((match = rest.match(/^ {0,3}>[ \t]?/))) rest = rest.slice(match[0].length);
  return rest;
}

function stripContainers(line) {
  const rest = stripBlockquote(line);
  const item = rest.match(listItemPattern);
  return item && /^(`{3,}|~{3,}|<!--)/.test(item[4]) ? item[4] : rest;
}

// Validates fenced JSON blocks and returns the content with every fenced
// block blanked out, so link-shaped text inside a code example (for
// instance a JSON string) is not mistaken for a documentation link.
function validateJsonBlocks(file, content) {
  // A BOM would otherwise hide a fence or marker on the first line, and
  // CR-only line endings are still line endings.
  const lines = content.replace(/^\uFEFF/, "").split(/\r\n|\r|\n/);
  const masked = [...lines];
  let fence = null;
  // Content indent of the current list item, so a fence indented under a
  // (nested) list item is recognised while a 4-space indented code block
  // outside any list is not mistaken for a fence.
  let listContentIndent = null;
  const inList = (indent) => listContentIndent !== null
    && indent >= listContentIndent && indent <= listContentIndent + 3;
  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index];
    if (fence) {
      masked[index] = "";
      const line = fence.inBlockquote ? stripBlockquote(raw) : raw;
      const match = line.match(fencePattern);
      const isClosing = match
        && match[1].length <= Math.max(3, fence.indent)
        && match[2][0] === fence.marker
        && match[2].length >= fence.length
        && match[3].trim() === "";
      if (!isClosing) {
        fence.body.push(line);
        continue;
      }
      if (fence.isJson) {
        if (fence.markedFragment) {
          jsonFragmentsSkipped += 1;
        } else {
          jsonChecked += 1;
          try {
            JSON.parse(fence.body.join("\n"));
          } catch (error) {
            failures.push(
              `${displayPath(file)}:${fence.startLine} invalid JSON example: ${error.message}`,
            );
          }
        }
      }
      fence = null;
      continue;
    }
    const match = stripContainers(raw).match(fencePattern);
    if (match && (match[1].length <= 3 || inList(match[1].length))) {
      const info = match[3].trim().split(/\s+/).filter(Boolean);
      const language = (info[0] ?? "").toLowerCase();
      const marker = index > 0
        ? stripContainers(lines[index - 1]).match(fragmentComment)
        : null;
      const markedFragment = info.slice(1).some((token) => token.toLowerCase() === "fragment")
        || (marker !== null && (marker[1].length <= 3 || inList(marker[1].length)));
      masked[index] = "";
      fence = {
        marker: match[2][0],
        length: match[2].length,
        indent: match[1].length,
        inBlockquote: stripBlockquote(raw) !== raw,
        startLine: index + 1,
        isJson: language === "json",
        markedFragment,
        body: [],
      };
      continue;
    }
    const item = stripBlockquote(raw).match(listItemPattern);
    if (item) {
      const spaces = item[3].length > 4 ? 1 : item[3].length;
      listContentIndent = item[1].length + item[2].length + spaces;
    } else if (raw.trim() && listContentIndent !== null
      && stripBlockquote(raw).match(/^([ ]*)/)[1].length < listContentIndent) {
      listContentIndent = null;
    }
  }
  if (fence?.isJson) {
    failures.push(
      `${displayPath(file)}:${fence.startLine} unterminated JSON example: missing closing fence`,
    );
  }
  return masked.join("\n");
}

const collected = await Promise.all(roots.map(collect));
if (explicitRoots) {
  roots.forEach((path, index) => {
    if (!collected[index].length) failures.push(`${path}: no Markdown files found`);
  });
}
const files = collected.flat();
for (const file of files) {
  let content;
  try {
    // Lossy decoding would replace invalid bytes with U+FFFD and could let
    // a mangled example parse as if it were fine.
    content = new TextDecoder("utf-8", { fatal: true }).decode(await readFile(file));
  } catch {
    failures.push(`${displayPath(file)}: not valid UTF-8`);
    continue;
  }
  const linkContent = validateJsonBlocks(file, content);
  // Targets may be angle-bracketed and may carry a title: [x](<a b.md> "t").
  const links = [...linkContent.matchAll(/!?\[[^\]]*]\(\s*(<[^>]+>|[^\s)]+)(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g)]
    .map((match) => match[1].replace(/^<|>$/g, ""));
  for (const target of links) {
    if (/^(https?:|mailto:|#)/.test(target)) continue;
    const possible = candidates(file, target);
    if (!possible.length) continue;
    const exists = await Promise.any(possible.map(async (candidate) => {
      await readFile(candidate);
      return true;
    })).catch(() => false);
    if (!exists) failures.push(`${displayPath(file)} -> ${target}`);
  }
}

if (failures.length) {
  console.error("Documentation check failures:");
  for (const failure of failures) console.error(`- ${failure}`);
  process.exit(1);
}

console.log(
  `Checked internal links and ${jsonChecked} JSON examples `
  + `(${jsonFragmentsSkipped} marked fragments skipped) `
  + `in ${files.length} documentation files.`,
);
