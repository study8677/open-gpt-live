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

function* links(markdown) {
  let fence;
  let inComment = false;
  for (const [index, raw] of markdown.split(/\r?\n/).entries()) {
    const marker = raw.match(/^ {0,3}(`{3,}|~{3,})/)?.[1];
    if (fence) {
      if (marker?.startsWith(fence) && raw.trim() === marker) fence = undefined;
      continue;
    }
    if (marker && !inComment) {
      fence = marker;
      continue;
    }
    let line = raw;
    if (inComment) {
      const end = line.indexOf("-->");
      if (end === -1) continue;
      line = line.slice(end + 3);
      inComment = false;
    }
    // Scan from left to right so comment markers in inline code and fence
    // markers in comments cannot change the state of subsequent lines.
    line = line.replace(/(`+).*?\1|<!--.*?(?:-->|$)/g, (ignored) => {
      if (!ignored.startsWith("<!--")) return "";
      inComment = !ignored.endsWith("-->");
      return " ";
    });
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
