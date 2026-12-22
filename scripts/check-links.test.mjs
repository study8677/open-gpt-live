import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { checkLinks } from "./check-links.mjs";

const fixtures = [];
function fixture(files) {
  const root = mkdtempSync(join(tmpdir(), "open-gpt-live-links-"));
  fixtures.push(root);
  mkdirSync(join(root, "docs", "nested"), { recursive: true });
  mkdirSync(join(root, ".github"));
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(root, name), content);
  }
  return root;
}

afterEach(() => {
  for (const dir of fixtures.splice(0)) rmSync(dir, { recursive: true, force: true });
});

test("checks local destinations and ignores anchors, external URLs and code examples", () => {
  const root = fixture({
    "README.md": [
      "[doc](docs/nested/test.md#x) [overview](#overview) [dir](docs/)",
      "[web](https://example.invalid) [mail](mailto:x@example.com)",
      "![image](docs/a%20b.png) <img src='docs/a b.png'>",
      "`[example](missing)`",
      "~~~md", "![example](missing)", "~~~"
    ].join("\n"),
    "docs/nested/test.md": "[home](/README.md) [image](<../a b.png>)",
    "docs/a b.png": ""
  });
  expect(checkLinks(root)).toEqual([]);
});

test("reports the source line and target for missing files and images", () => {
  const root = fixture({
    "README.zh-CN.md": "Heading\n[missing](docs/readme.md)",
    "TODO.md": "![image](image.png)",
    ".github/template.md": '<a href="../unknown">missing</a>',
    "docs/nested/page.md": "[guide]: broken.md\n<img src='broken.png'>"
  });
  const errors = checkLinks(root).map((line) => line.replaceAll("\\", "/")).sort();
  expect(errors).toEqual([
    ".github/template.md:1 → ../unknown (missing local target)",
    "README.zh-CN.md:2 → docs/readme.md (missing local target)",
    "TODO.md:1 → image.png (missing local target)",
    "docs/nested/page.md:1 → broken.md (missing local target)",
    "docs/nested/page.md:2 → broken.png (missing local target)"
  ]);
});

test("ignores single-line and multiline comments without hiding visible destinations", () => {
  const root = fixture({
    "README.md": [
      "[before](before.md) <!-- [hidden](hidden.md) --> [after](after.md)",
      "<!-- [hidden](hidden-again.md)",
      "[ref]: hidden-reference.md",
      "<img src='hidden.png'>",
      "~~~md",
      "--> ![visible](visible.png)",
      "<!-- [hidden](first.md) --> <!-- [hidden](second.md) --> [ref]: visible-reference.md",
      "[last](last.md)",
      "<!-- [hidden](unfinished.md)"
    ].join("\n")
  });
  expect(checkLinks(root)).toEqual([
    "README.md:1 → before.md (missing local target)",
    "README.md:1 → after.md (missing local target)",
    "README.md:6 → visible.png (missing local target)",
    "README.md:7 → visible-reference.md (missing local target)",
    "README.md:8 → last.md (missing local target)"
  ]);
});

test("comment markers in inline and fenced code do not hide subsequent links", () => {
  const root = fixture({
    "README.md": [
      "`<!-- [hidden](inline.md)` [visible](first.md)",
      "~~~md",
      "<!-- [hidden](fenced.md)",
      "~~~",
      "![visible](second.png)",
      "[ref]: third.md",
      "<!-- ` --> [visible](fourth.md) `"
    ].join("\n")
  });
  expect(checkLinks(root)).toEqual([
    "README.md:1 → first.md (missing local target)",
    "README.md:5 → second.png (missing local target)",
    "README.md:6 → third.md (missing local target)",
    "README.md:7 → fourth.md (missing local target)"
  ]);
});

test("ignores multiline code spans and reports visible links on their source lines", () => {
  const root = fixture({
    "README.md": [
      "[before](before.md) ``example",
      "[fake](missing.md) ` <!--",
      "end`` [after](after.md)",
      "",
      "`unmatched [same line](same.md)",
      "[next line](next.md)",
      "",
      "<!-- ` --> [visible](visible.md)",
      "~~~md", "`[fenced](fenced.md)", "~~~"
    ].join("\r\n")
  });
  expect(checkLinks(root)).toEqual([
    "README.md:1 → before.md (missing local target)",
    "README.md:3 → after.md (missing local target)",
    "README.md:5 → same.md (missing local target)",
    "README.md:6 → next.md (missing local target)",
    "README.md:8 → visible.md (missing local target)"
  ]);
});

test("unmatched delimiters do not jump to a different block", () => {
  const root = fixture({
    "README.md": [
      "## Heading with a literal `",
      "[visible](after-heading.md) `",
      "",
      "Text ending in a literal `",
      "- [item](list.md) `",
      "",
      "A ` before a fence",
      "~~~", "`[sample](not-a-link.md)", "~~~",
      "[outside](after-fence.md) `",
      "[not a link]`code`(not-a-link.md)",
      "",
      "An escaped \\` [visible](after-escape.md)",
      "An unpaired `",
      "***",
      "[visible](after-break.md) `",
      "> Another ` [visible](in-quote.md)",
      "",
      "> A `quoted example",
      "> [fake](not-a-link.md)",
      "> ends here` [visible](after-quote.md)",
      "",
      "1. A literal ` [first](first-item.md)",
      "2. Next item ` [second](second-item.md)",
      "",
      "A literal ` [visible](before-html.md)",
      "<section>", "sample `", "</section>"
    ].join("\n")
  });
  expect(checkLinks(root)).toEqual([
    "README.md:2 → after-heading.md (missing local target)",
    "README.md:5 → list.md (missing local target)",
    "README.md:11 → after-fence.md (missing local target)",
    "README.md:14 → after-escape.md (missing local target)",
    "README.md:17 → after-break.md (missing local target)",
    "README.md:18 → in-quote.md (missing local target)",
    "README.md:22 → after-quote.md (missing local target)",
    "README.md:24 → first-item.md (missing local target)",
    "README.md:25 → second-item.md (missing local target)",
    "README.md:27 → before-html.md (missing local target)"
  ]);
});
