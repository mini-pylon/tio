#!/usr/bin/env node
import fs from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distDir = path.join(rootDir, "dist");

/**
 * Rewrites relative `.ts` ESM import/export specifiers to `.js`
 * without mutating unrelated string literals.
 */
function rewriteRelativeTsSpecifiers(code) {
  return code
    .replace(
      /(\b(?:import|export)\s+(?:[^'"]*?\s+from\s+)?)(["'])(\.\.?\/[^"']+?)\.ts\2/g,
      "$1$2$3.js$2",
    )
    .replace(
      /(\bimport\s*\(\s*)(["'])(\.\.?\/[^"']+?)\.ts\2(\s*\))/g,
      "$1$2$3.js$2$4",
    );
}

function compileTsFile(srcPath, outPath, makeExecutable = false) {
  const raw = fs.readFileSync(srcPath, "utf8");
  let shebang = "";
  let body = raw;
  if (raw.startsWith("#!")) {
    const nl = raw.indexOf("\n");
    if (nl !== -1) {
      shebang = raw.slice(0, nl + 1);
      body = raw.slice(nl + 1);
    }
  }
  const stripped = stripTypeScriptTypes(body, { mode: "strip" });
  const rewritten = rewriteRelativeTsSpecifiers(stripped);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, `${shebang}${rewritten}`, "utf8");
  if (makeExecutable) {
    fs.chmodSync(outPath, 0o755);
  }
}

function walk(dir, onFile) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walk(full, onFile);
    } else if (entry.isFile()) {
      onFile(full);
    }
  }
}

fs.rmSync(distDir, { recursive: true, force: true });

let compiledCount = 0;
let copiedCount = 0;

const EXCLUDED_BUILD_FILES = new Set([
  "bin/doc-review.ts",
  "bin/diff-bench.ts",
  "src/bench/doc-app.ts",
  "src/bench/diff-app.ts",
]);

// Compile bin/*.ts -> dist/bin/*.js (executable)
walk(path.join(rootDir, "bin"), (srcPath) => {
  if (!srcPath.endsWith(".ts")) return;
  const relTs = path.relative(rootDir, srcPath).split(path.sep).join("/");
  if (EXCLUDED_BUILD_FILES.has(relTs)) return;
  const rel = relTs.replace(/\.ts$/, ".js");
  compileTsFile(srcPath, path.join(distDir, rel), true);
  compiledCount++;
});

// Compile src/**/*.ts (excluding src/test/ and legacy standalone apps) -> dist/src/**/*.js
// and copy sibling runtime JSON assets (e.g. banner-patches.json, spinner-patches.json)
const testDir = path.join(rootDir, "src", "test") + path.sep;
walk(path.join(rootDir, "src"), (srcPath) => {
  if (srcPath.startsWith(testDir)) return;
  const relRaw = path.relative(rootDir, srcPath).split(path.sep).join("/");
  if (EXCLUDED_BUILD_FILES.has(relRaw)) return;
  if (srcPath.endsWith(".ts")) {
    const rel = relRaw.replace(/\.ts$/, ".js");
    compileTsFile(srcPath, path.join(distDir, rel), false);
    compiledCount++;
  } else if (srcPath.endsWith(".json")) {
    const outPath = path.join(distDir, relRaw);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.copyFileSync(srcPath, outPath);
    copiedCount++;
  }
});

console.log(
  `Built ${compiledCount} JS modules and copied ${copiedCount} assets to dist/.`,
);
