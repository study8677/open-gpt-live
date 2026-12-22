import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(import.meta.url);
const repository = resolve(dirname(script), "..");

// Cover root documentation and community files, including new nested guides.
function* documents(root, dir = root) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory() && (dir !== root || [".github", "docs"].includes(entry.name))) {
      yield* documents(root, path);
    } else if (entry.isFile() && /\.md$/i.test(entry.name)) {
      yield path;
    }
  }
}

const fenceMarker = /^ {0,3}(`{3,}|~{3,})/;
const heading = /^ {0,3}#{1,6}(?:[ \t]|$)/;
const newItem = /^ {0,3}(?:[-+*]|1[.)])[ \t]+/;
const numberedItem = /^ {0,3}\d{1,9}[.)][ \t]+/;
const divider = /^ {0,3}(?:=+|-+|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,}|(?:-[ \t]*){3,})[ \t]*$/;

// Unlike an inline <span>, an HTML block can interrupt a Markdown paragraph.
const blockTags = new Set((
  "address article aside base basefont blockquote body caption center col colgroup dd details dialog dir div dl dt " +
  "fieldset figcaption figure footer form frame frameset h1 h2 h3 h4 h5 h6 head header hgroup hr html iframe legend " +
  "li link main menu menuitem nav noframes ol optgroup option p param pre script search section style summary table " +
  "tbody td textarea tfoot th thead title tr track ul"
).split(" "));
function startsHtmlBlock(line) {
  const tag = line.match(/^ {0,3}<\/?([a-z][a-z\d-]*)(?=[ \t/>]|$)/i)?.[1];
  return /^ {0,3}<(?:!--|\?|![A-Z]|!\[CDATA\[)/.test(line) || blockTags.has(tag?.toLowerCase());
}

function blockContext(line) {
  const prefix = line.match(/^(?: {0,3}>[ \t]?)+/)?.[0] ?? "";
  return { depth: prefix.replaceAll(/[^>]/g, "").length, content: line.slice(prefix.length) };
}

// A backtick run is literal unless an equal-length run closes it. Look ahead
// in this paragraph rather than letting an unmatched opener hide later links.
function codeSpanEnd(lines, start, offset, ticks) {
  const opening = blockContext(lines[start]);
  const singleLine = heading.test(opening.content);
  const inNumberedItem = numberedItem.test(opening.content);
  for (let index = start; index < lines.length; index++) {
    const raw = lines[index];
    if (index !== start) {
      const { depth, content } = blockContext(raw);
      if (singleLine || depth > opening.depth || !content.trim() || fenceMarker.test(content) ||
        heading.test(content) || newItem.test(content) || divider.test(content) || startsHtmlBlock(content) ||
        (inNumberedItem && numberedItem.test(content))) break;
    }
    const runs = /`+/g;
    runs.lastIndex = index === start ? offset : 0;
    let run;
    while ((run = runs.exec(raw))) {
      if (run[0] === ticks) return { index, offset: runs.lastIndex };
    }
  }
}

function* links(markdown) {
  const lines = markdown.split(/\r?\n/);
  let fence;
  let inComment = false;
  let spanEnd;
  for (const [index, raw] of lines.entries()) {
    const marker = raw.match(fenceMarker)?.[1];
    if (fence) {
      if (marker?.startsWith(fence) && raw.trim() === marker) fence = undefined;
      continue;
    }
    if (marker && !inComment) {
      fence = marker;
      continue;
    }
    if (spanEnd && index < spanEnd.index) continue;
    let offset = spanEnd?.offset ?? 0;
    spanEnd = undefined;
    let line = "";
    const tokens = /\\[\\`]|`+|<!--/g;
    while (offset < raw.length) {
      if (inComment) {
        const end = raw.indexOf("-->", offset);
        if (end === -1) break;
        offset = end + 3;
        inComment = false;
      }
      tokens.lastIndex = offset;
      const token = tokens.exec(raw);
      if (!token) {
        line += raw.slice(offset);
        break;
      }
      line += raw.slice(offset, token.index);
      offset = tokens.lastIndex;
      if (token[0].startsWith("\\")) {
        line += token[0];
        continue;
      }
      if (token[0] === "<!--") {
        inComment = true;
        line += " ";
        continue;
      }
      const end = codeSpanEnd(lines, index, offset, token[0]);
      if (!end) {
        line += token[0];
        continue;
      }
      line += " ";
      if (end.index !== index) {
        spanEnd = end;
        break;
      }
      offset = end.offset;
    }
    // Inline Markdown links/images, reference definitions and HTML links/images.
    for (const match of line.matchAll(/(?:\]\(\s*|^\s*\[[^\]]+\]:\s*)(?:<([^>]+)>|((?:[^\s()]|\([^()]*\))+))|<(?:a|img)\b[^>]*?\b(?:href|src)=["']([^"']+)["']/gi)) {
      yield { line: index + 1, target: match[1] ?? match[2] ?? match[3] };
    }
  }
}

export function checkLinks(root = repository) {
  const errors = [];
  for (const file of documents(root)) {
    for (const { line, target } of links(readFileSync(file, "utf8"))) {
      if (/^(?:[a-z][a-z\d+.-]*:|\/\/|#|\?)/i.test(target)) continue;
      const context = `${relative(root, file)}:${line} → ${target}`;
      let path;
      try {
        path = decodeURIComponent(target.split(/[?#]/)[0]);
      } catch {
        errors.push(`${context} (invalid URL encoding)`);
        continue;
      }
      const destination = path.startsWith("/")
        ? resolve(root, "." + path)
        : resolve(dirname(file), path);
      const local = relative(root, destination);
      if (local === ".." || local.startsWith(".." + sep) || !existsSync(destination)) {
        errors.push(`${context} (missing local target)`);
      }
    }
  }
  return errors;
}

if (process.argv[1] && resolve(process.argv[1]) === script) {
  const errors = checkLinks();
  if (errors.length) {
    console.error(errors.join("\n"));
    process.exitCode = 1;
  } else {
    console.log("Local Markdown links and images passed.");
  }
}
