import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const read = (rel) => JSON.parse(readFileSync(fileURLToPath(new URL(rel, import.meta.url)), "utf8"));
const spec = (v) => typeof v === "string" && /^>=\s*\d+(\.\d+){0,2}(-[0-9A-Za-z.-]+)?$/.test(v.trim());
const collect = (m, pkg) => [
  ...["paseo", "app"].map((k) => [`requirements.${k}`, m.requirements?.[k]]),
  ...Object.entries(pkg.engines ?? {}).filter(([k]) => k === "paseo").map(([k, v]) => [`engines.${k}`, v]),
  ...Object.entries(pkg.peerDependencies ?? {}).filter(([k]) => k.startsWith("@getpaseo/")).map(([k, v]) => [`peerDependencies.${k}`, v]),
].filter(([, v]) => v !== undefined);

test("paseo-plugin.json declares only a lower Paseo version bound", () => {
  const ranges = collect(read("../../plugin/paseo-plugin.json"), read("../../plugin/package.json"));
  const bad = ranges.filter(([, v]) => !spec(v)).map(([k, v]) => `${k}: ${v}`);
  assert.deepEqual(bad, [], "Paseo ranges must be a single >= lower bound (see AGENTS.md)");
});
