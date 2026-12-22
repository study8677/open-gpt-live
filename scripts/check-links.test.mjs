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
