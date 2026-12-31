import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { test } from "vitest";
import { resolveProjectEnvFile } from "./environment.js";

const root = resolve("test workspace");
const gateway = join(root, "apps", "gateway");
const rootEnv = join(root, ".env");

test("explicit environment file wins over workspace discovery", () => {
  const explicit = join(root, "explicit", "project.env");
  const result = resolveProjectEnvFile(
    { OPEN_GPT_LIVE_ENV_FILE: explicit, INIT_CWD: root },
    gateway,
    () => true
  );
  assert.equal(result, explicit);
});

test("pnpm INIT_CWD takes precedence over the gateway .env", () => {
  const existing = new Set([rootEnv, join(gateway, ".env")]);
  const result = resolveProjectEnvFile(
    { INIT_CWD: root },
    gateway,
    (path) => existing.has(path)
  );
  assert.equal(result, rootEnv);
});

test("direct workspace execution falls back to two levels above", () => {
  const result = resolveProjectEnvFile({}, gateway, (path) => path === rootEnv);
  assert.equal(result, rootEnv);
});
