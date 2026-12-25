#!/usr/bin/env node
/**
 * Build the lean OpenScienceInfra iOS/iPadOS Studio Module bundle for pStash.
 *
 * Outputs `apps/web/dist-ios/` containing:
 *   - `index.html` + hashed JS/CSS assets (built with `base: "./"` & `VITE_OSI_MOBILE=1`,
 *     omitting desktop-only `download/` and `guide/` marketing pages)
 *   - `icon.svg` (copied from `docs/assets/pstash-icon.svg`)
 *   - `studio.manifest.json` (OpenScienceInfra Studio Contract v1)
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const webDir = path.resolve(__dirname, "..");
const repoRoot = path.resolve(webDir, "../..");
const distIosDir = path.join(webDir, "dist-ios");
const iconSrc = path.join(repoRoot, "docs/assets/pstash-icon.svg");
const iconDest = path.join(distIosDir, "icon.svg");
const manifestDest = path.join(distIosDir, "studio.manifest.json");
const pkgPath = path.join(webDir, "package.json");

const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
const version = typeof pkg.version === "string" ? pkg.version : "0.2.4";

if (!fs.existsSync(iconSrc)) {
  throw new Error(`Missing pStash studio icon at ${iconSrc}`);
}

const npxCmd = process.platform === "win32" ? "npx.cmd" : "npx";
execFileSync(npxCmd, ["vite", "build"], {
  cwd: webDir,
  stdio: "inherit",
  env: {
    ...process.env,
    VITE_OSI_MOBILE: "1",
  },
});

// Omit desktop-only download/guide pages & static guide screenshots from lean iOS bundle
const forbiddenDirs = [
  path.join(distIosDir, "download"),
  path.join(distIosDir, "guide"),
];
for (const dir of forbiddenDirs) {
  if (fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

fs.copyFileSync(iconSrc, iconDest);

const manifest = {
  schemaVersion: 1,
  slug: "pstash",
  name: "pStash",
  version,
  discipline: "biology",
  tagline: "Molecular cloning, plasmid maps & sequencing checks",
  replaces: "SnapGene & Benchling",
  accentHex: "#a78bfa",
  icon: "icon.svg",
  entry: "index.html",
  pluginName: "pstash",
  supportedExtensions: [
    "pstash",
    "dna",
    "gb",
    "gbk",
    "ape",
    "fasta",
    "fastq",
    "ab1",
  ],
  handoffIn: ["application/vnd.pstash.construct+json"],
  handoffOut: ["image/svg+xml", "application/pdf", "text/csv"],
  minRamMb: 256,
  supportsApplePencil: true,
  requiresCamera: false,
  requiresVideoExport: false,
  odrPacks: [],
};

fs.writeFileSync(manifestDest, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

// Verification checks
const requiredFiles = [
  path.join(distIosDir, "index.html"),
  manifestDest,
  iconDest,
];
for (const file of requiredFiles) {
  if (!fs.existsSync(file)) {
    throw new Error(`iOS module verification failed: missing ${file}`);
  }
}

for (const dir of forbiddenDirs) {
  if (fs.existsSync(dir)) {
    throw new Error(
      `iOS module verification failed: desktop-only directory must be omitted (${dir})`,
    );
  }
}

console.log(
  `[build:ios-module] Verified pStash v${version} iOS studio bundle at ${distIosDir}`,
);
