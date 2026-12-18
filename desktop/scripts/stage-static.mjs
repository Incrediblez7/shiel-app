#!/usr/bin/env node
// Stage ../static (shared with the web app) into desktop/dist-static, the copy
// that gets bundled into Shiel Desktop as the "static" resource.
//
// Only the bundle is trimmed; static/ itself is never modified. Excluded:
//   - legacy font formats (.ttf/.otf/.woff/.eot) when a .woff2 with the same
//     basename sits next to them (WKWebView, WebView2 and WebKitGTK all load
//     woff2, and every @font-face rule in the repo lists woff2 first)
//   - local-only files (*.local.*), source maps, OS junk (.DS_Store, Thumbs.db)
// Licenses/READMEs are kept.
//
// The sync is incremental: unchanged files keep their mtime so tauri-build's
// rerun-if-changed does not force a crate rebuild on every `tauri build`.
//
// Usage: node scripts/stage-static.mjs   (no dependencies)

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const SRC = path.resolve(here, "..", "..", "static");
const DST = path.resolve(here, "..", "dist-static");

const LEGACY_FONT = new Set([".ttf", ".otf", ".woff", ".eot"]);
const JUNK = new Set([".DS_Store", "Thumbs.db", "desktop.ini"]);

function walk(dir, rel = "") {
  const out = [];
  for (const ent of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    const r = rel ? path.join(rel, ent.name) : ent.name;
    if (ent.isDirectory()) out.push(...walk(dir, r));
    else if (ent.isFile() || ent.isSymbolicLink()) out.push(r);
  }
  return out;
}

function excluded(rel, srcSet) {
  const base = path.basename(rel);
  const ext = path.extname(rel).toLowerCase();
  if (JUNK.has(base)) return "junk";
  // local-only files (*.local.*) are personal and never bundled
  if (/\.local\.[^.]+$/.test(base)) return "local-only";
  if (ext === ".map") return "sourcemap";
  if (LEGACY_FONT.has(ext)) {
    const woff2 = rel.slice(0, -ext.length) + ".woff2";
    if (srcSet.has(woff2)) return "legacy-font";
  }
  return null;
}

if (!fs.existsSync(SRC)) {
  console.error(`stage-static: source not found: ${SRC}`);
  process.exit(1);
}

const all = walk(SRC);
const srcSet = new Set(all);
const keep = new Set();
let skippedBytes = 0;
let skipped = 0;
for (const rel of all) {
  if (excluded(rel, srcSet)) {
    skipped++;
    skippedBytes += fs.statSync(path.join(SRC, rel)).size;
  } else {
    keep.add(rel);
  }
}

let copied = 0;
let totalBytes = 0;
for (const rel of keep) {
  const s = path.join(SRC, rel);
  const d = path.join(DST, rel);
  const ss = fs.statSync(s);
  totalBytes += ss.size;
  let same = false;
  try {
    const ds = fs.statSync(d);
    // 2 s tolerance: utimes rounds sub-ms precision and FAT/exFAT store 2 s steps.
    same = ds.size === ss.size && Math.abs(ds.mtimeMs - ss.mtimeMs) < 2000;
  } catch {}
  if (same) continue;
  fs.mkdirSync(path.dirname(d), { recursive: true });
  fs.copyFileSync(s, d);
  fs.utimesSync(d, ss.atime, ss.mtime);
  copied++;
}

// Remove files that are gone from static/ or are now excluded, then empty dirs.
let removed = 0;
if (fs.existsSync(DST)) {
  for (const rel of walk(DST)) {
    if (!keep.has(rel)) {
      fs.rmSync(path.join(DST, rel), { force: true });
      removed++;
    }
  }
  const prune = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.isDirectory()) {
        const p = path.join(dir, ent.name);
        prune(p);
        if (fs.readdirSync(p).length === 0) fs.rmdirSync(p);
      }
    }
  };
  prune(DST);
} else {
  fs.mkdirSync(DST, { recursive: true });
}

const mb = (n) => (n / 1048576).toFixed(2) + " MB";
console.log(
  `stage-static: ${keep.size} files (${mb(totalBytes)}) -> ${path.relative(process.cwd(), DST) || DST}; ` +
    `${copied} copied, ${removed} removed, ${skipped} excluded (${mb(skippedBytes)})`
);
