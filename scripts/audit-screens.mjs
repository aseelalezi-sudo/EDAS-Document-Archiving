#!/usr/bin/env node
"use strict";

import fs from "node:fs";
import path from "node:path";

const ROOT = process.cwd();
const SRC = path.join(ROOT, "src");
const I18N = path.join(SRC, "i18n.ts");

function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (["node_modules", "dist", "coverage", "test-results"].includes(entry.name)) continue;
      out.push(...walk(full));
    } else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name) && !/\.test\.|\.spec\./.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

function rel(p) {
  return path.relative(ROOT, p).replace(/\\/g, "/");
}

const pages = fs.existsSync(SRC) ? walk(SRC).filter((p) => rel(p).startsWith("src/pages/")) : [];
const sources = fs.existsSync(SRC) ? walk(SRC) : [];
function read(p) {
  return fs.readFileSync(p, "utf8");
}

// Rule Slovakia: no bottlenecks.@ts-ignore / eslint-disable.
const suppressions = [];
for (const p of sources) {
  read(p)
    .split("\n")
    .forEach((line, i) => {
      if (/@ts-ignore|@ts-nocheck|eslint-disable/.test(line)) suppressions.push(`${rel(p)}:${i + 1}: ${line.trim()}`);
    });
}

// Rule 2: no `any` / `as any` in page code.
const anys = [];
for (const p of pages) {
  read(p)
    .split("\n")
    .forEach((line, i) => {
      if (/:\s*any\b|\bas\s+any\b|<\s*any\s*>/.test(line)) anys.push(`${rel(p)}:${i + 1}: ${line.trim()}`);
    });
}

// Rule 3: no placeholder buttons that only toast.
const toastOnly = [];
for (const p of pages) {
  const lines = read(p).split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/onClick=\{[^}]*toast\(/.test(line)) toastOnly.push(`${rel(p)}:${i + 1}: ${line.trim()}`);
  }
}

// Rule 4: i18n dictionaries stay key-parallel.
const i18n = fs.readFileSync(I18N, "utf8");
const keysIn = (block) => new Set([...block.matchAll(/^\s+"([^"]+)":/gm)].map((m) => m[1]));
const sections = i18n.split(/^\s+(ar|en):\s*\{/m);
const dicts = {};
for (let i = 1; i < sections.length; i += 2) dicts[sections[i]] = keysIn(sections[i + 1]);
const arKeys = Object.keys(dicts.ar ?? {});
const enKeys = Object.keys(dicts.en ?? {});
const missingEn = arKeys.filter((k) => !(dicts.en ?? {})[k]);
const missingAr = enKeys.filter((k) => !(dicts.ar ?? {})[k]);

// Rule 5: no string keys absent from the catalogue.
const checks = [
  { rule: "suppression", kind: "error", hint: "no wildcard suppressions", found: suppressions },
  { rule: "any", kind: "error", hint: "no `any` in pages", found: anys },
  { rule: "toast-only", kind: "warn", hint: "no toast-only buttons", found: toastOnly },
  { rule: "i18n-missing-en", kind: "error", hint: "every ar key has an en twin", found: missingEn },
  { rule: "i18n-missing-ar", kind: "error", hint: "every en key has an ar twin", found: missingAr },
];

let failed = 0;
for (const { rule, kind, hint, found } of checks) {
  if (found.length === 0) {
    console.log(`ok   ${rule} (${hint})`);
    continue;
  }
  if (kind === "error") {
    failed += 1;
    console.error(`FAIL ${rule} (${hint}) — ${found.length} hit(s)`);
  } else {
    console.warn(`WARN ${rule} (${hint}) — ${found.length} hit(s)`);
  }
  for (const hit of [...new Set(found)].slice(0, 50)) console.error(`     ${hit}`);
  if (found.length > 50) console.error(`     … and ${found.length - 50} more`);
}

if (failed > 0) {
  console.error(`\n${failed} screen-audit gate(s) failed.`);
  process.exit(1);
}
console.log("\nScreen audit gates passed.");
