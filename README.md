<div align="center">

<img src="docs/assets/pstash-icon.svg" alt="pStash Logo" width="96" height="96" />

<h1>pStash</h1>

<p><strong>Open-source, local-first plasmid design &amp; molecular cloning workbench.</strong></p>

<p>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-6D28D9?style=flat-square" alt="MIT License" /></a>
  <a href="https://github.com/jameshyojaelee/pStash/releases/latest"><img src="https://img.shields.io/badge/Desktop-macOS%20%7C%20Windows%20%7C%20Linux-0D9488?style=flat-square" alt="macOS, Windows, and Linux Desktop" /></a>
  <a href="docs/FORMAT_SPEC.md"><img src="https://img.shields.io/badge/Formats-25%2B-4F46E5?style=flat-square" alt="25+ Bio Formats" /></a>
  <a href="docs/AGENT_INTEGRATION.md"><img src="https://img.shields.io/badge/MCP-56%20Tools-059669?style=flat-square" alt="56-Tool MCP Server" /></a>
</p>

[![M8ven Score](https://m8ven.ai/badge/mcp/jameshyojaelee-pstash-nwqdk9?v=2f085a6ec629d51b4ce8c044812c7359)](https://m8ven.ai/mcp/jameshyojaelee-pstash-nwqdk9?s=readme)

<p>
  <a href="https://jameshyojaelee.github.io/pStash/download/#mac"><img src="docs/assets/btn-macos.svg" alt="Download for macOS" height="50" /></a>
  &nbsp;
  <a href="https://jameshyojaelee.github.io/pStash/download/#windows"><img src="docs/assets/btn-windows.svg" alt="Download for Windows" height="50" /></a>
  &nbsp;
  <a href="https://jameshyojaelee.github.io/pStash/download/#linux"><img src="docs/assets/btn-linux.svg" alt="Download for Linux" height="50" /></a>
</p>
<p>
  <a href="https://jameshyojaelee.github.io/pStash/"><img src="docs/assets/btn-web.svg" alt="Open Live Web Workbench" height="44" /></a>
  &nbsp;
  <a href="#cli--ai-agents"><img src="docs/assets/btn-cli.svg" alt="CLI & 56-Tool MCP Server" height="44" /></a>
</p>

<p>
  <sub>
    <a href="https://jameshyojaelee.github.io/pStash/guide/"><strong>User Guide Book</strong></a> ·
    <a href="https://jameshyojaelee.github.io/pStash/download/"><strong>Download Portal</strong></a> ·
    Direct: <a href="https://github.com/jameshyojaelee/pStash/releases/latest/download/pStash-macOS.dmg">macOS (.dmg)</a> ·
    <a href="https://github.com/jameshyojaelee/pStash/releases/latest/download/pStash-Windows-Setup.exe">Windows (.exe)</a> ·
    <a href="https://github.com/jameshyojaelee/pStash/releases/latest/download/pStash-Linux-x64.deb">Linux (.deb)</a> ·
    <a href="https://github.com/jameshyojaelee/pStash/releases/latest/download/pStash-Linux-x64.AppImage">AppImage</a>
  </sub>
</p>

</div>

> [!NOTE]
> **macOS first launch:** Desktop builds are unsigned. After dragging `pStash.app` to `/Applications`, clear quarantine once if Gatekeeper warns: `xattr -cr /Applications/pStash.app`.

<div align="center">

<a href="https://openscienceinfra.com/pstash/demos">
  <img src="docs/assets/pstash-hero.webp" alt="pStash Launch Demo" width="100%" />
</a>
<br />
<sub><strong>34 s Walkthrough</strong> · <a href="https://openscienceinfra.com/pstash/demos"><strong>Watch in 1600p HD</strong></a> · <a href="https://openscienceinfra.com/pstash"><strong>Website</strong></a> · Part of <a href="https://openscienceinfra.com"><strong>Open Science Infra</strong></a></sub>

</div>

---

## Key Capabilities

- **Maps, Sequence & Double-Click Editing** — Circular/linear plasmid maps, 6-frame translation, publication SVG/PNG export, and double-click any feature, primer, or cut site to edit in the side panel.
- **Primers & Hybridization Engine** — SantaLucia/Owczarzy Tm, configurable 3'-end / isolated-mismatch / 5'-only hybridization parameters, automatic 5' overhang detection, inline editing, and base-by-base sequence rendering with elevated mismatches & overhangs.
- **CRISPR KO, HDR Donor & Base Editing** — Doench RS2 gRNA design, ssODN/dsDNA HDR donors with Richardson asymmetric arms + silent PAM/seed blocking + RFLP/PCR screening, and mutation-first CBE/ABE + iSTOP knockout design with bystander purity strips.
- **In-Silico Cloning & Verification** — Golden Gate + 1-click silent domestication, Gibson, PCR/SDM, virtual agarose gels, and Sanger `.ab1` contig + Nanopore verification.
- **Lossless Codecs, Local-First & AI-Native** — Read/write 25+ formats (SnapGene `.dna`/`.rna`/`.prot`, GenBank, ApE, FASTA, `.ab1`, FASTQ), offline `.pstash.json` vaults, Git `.dna` diffing, `pstash` CLI (`--json`), and a **56-tool MCP server**.

---

## Feature Tour

| **Primers: Auto-Overhangs, Elevated Mismatches & Hybridization** | **CRISPR HDR Donor Designer (ssODN/dsDNA + Silent PAM Block)** |
| :---: | :---: |
| ![Primer hybridization controls and sequence view with elevated 5' overhang and mismatch](docs/screenshots/feature-primers-hybridization.png) | ![CRISPR HDR Donor Designer with Richardson asymmetric ssODN anatomy and genotyping PCR](docs/screenshots/feature-crispr-hdr.png) |
| **Mutation-First Base Editing (CBE/ABE & iSTOP KO)** | **Circular Plasmid Map & Virtual Agarose Gel** |
| ![Mutation-First Base Editing view with protospacer editing window strip](docs/screenshots/feature-crispr-base-edit.png) | ![Circular plasmid map alongside virtual SYBR Safe agarose gel digest](docs/screenshots/feature-digest-gel.png) |

---

## Quick Start

**Browser (zero install, 100% local):** [jameshyojaelee.github.io/pStash](https://jameshyojaelee.github.io/pStash/) · **User Guide:** [jameshyojaelee.github.io/pStash/guide](https://jameshyojaelee.github.io/pStash/guide/)

<a id="cli--ai-agents"></a>

**CLI & 56-Tool MCP Server (Claude Code, Codex, Antigravity):**
```bash
git clone https://github.com/jameshyojaelee/pStash.git && cd pStash && npm install
npm run build:mcp && npm run build:cli && npm link --workspace=@pstash/cli
pstash install-agent all --vault .
```

**Run Web Locally:**
```bash
npm install && npm run dev:web
```

<details>
<summary><strong>Scientific Validation, Strict Offline Mode & Building from Source</strong></summary>

### Scientific Validation
- **Biopython 1.85 Differential Oracle (`scripts/biopython_diff_fuzz.py`):** 20,250 IUPAC codon translation checks across 6 NCBI genetic tables, 541 REBASE restriction enzymes against `Bio.Restriction`, and 1,500 cloning/digest/verification fuzz cases — **0 divergences**.
- **Test Suite & Self-Test:** 19 open-licensed vendor corpus fixtures (`.dna`, `.gb`, `.embl`, `.xdna`, `.ab1`, `.gff`, `.fastq`), 790+ automated Vitest tests, and an offline runnable self-test inside the **Scientific Validation** modal.

### Strict Offline Mode
Enable **Settings → General → Strict offline mode** to block outbound remote searches, update checks, OAuth/Drive sync, and external links while keeping local editing, native indexes, and file exports working. (This is an app-level preference and does not stop local CLI/MCP processes.)

### Build Desktop from Source & Workspace Layout
```bash
npm run build:web
npm run build:mac --workspace=@pstash/desktop   # macOS .app + .dmg
npm run build:win --workspace=@pstash/desktop   # Windows .msi + .exe
npm run build:linux --workspace=@pstash/desktop # Linux .deb + .AppImage
npm run typecheck && npm test
```

- `packages/bio-core` / `packages/bio-data` — Codecs, thermodynamics, cloning, HDR/Base Editing, REBASE & codon tables
- `packages/cli` / `packages/mcp-server` — `pstash` CLI (`--json`, `git-init`, `install-agent`) & 56-tool STDIO/HTTP MCP server
- `packages/crispr-index` / `packages/genome-api` — Rust whole-genome off-target indexer & local reference service
- `packages/lims-core` / `packages/plugin-sdk` / `packages/sync-*` — Local-first LIMS, plugin SDK, optional vault sync
- `apps/web` / `apps/desktop` — React 19 workbench & Tauri v2 desktop app

</details>

---

**Docs:** [User Guide Book](https://jameshyojaelee.github.io/pStash/guide/) · [Changelog](CHANGELOG.md) · [File Formats](docs/FORMAT_SPEC.md) · [AI Agents & MCP](docs/AGENT_INTEGRATION.md) · [Migrating from SnapGene / Benchling](docs/MIGRATION_GUIDE.md) · **License:** [MIT](LICENSE)

*Third-party product names, file formats, and trademarks (SnapGene, Benchling, Geneious, NEB, Thermo Fisher, IDT, Twist) belong to their respective owners. pStash is an independent open-source project.*
