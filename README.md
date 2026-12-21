<div align="center">

<img src="docs/assets/pstash-icon.svg" alt="pStash Logo" width="104" height="104" />

<h1>pStash</h1>

<p><strong>Open-source, local-first plasmid design &amp; molecular cloning workbench.</strong></p>

<p>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-6D28D9?style=flat-square" alt="MIT License" /></a>
  <a href="https://github.com/jameshyojaelee/pStash/releases/latest"><img src="https://img.shields.io/badge/Desktop-macOS%20%7C%20Windows%20%7C%20Linux-0D9488?style=flat-square" alt="macOS, Windows, and Linux Desktop" /></a>
  <a href="docs/FORMAT_SPEC.md"><img src="https://img.shields.io/badge/Formats-25%2B-4F46E5?style=flat-square" alt="25+ Bio Formats" /></a>
  <a href="docs/AGENT_INTEGRATION.md"><img src="https://img.shields.io/badge/MCP-54%20Tools-059669?style=flat-square" alt="54-Tool MCP Server" /></a>
</p>

[![M8ven Score](https://m8ven.ai/badge/mcp/jameshyojaelee-pstash-nwqdk9?v=2f085a6ec629d51b4ce8c044812c7359)](https://m8ven.ai/mcp/jameshyojaelee-pstash-nwqdk9?s=readme)

<br />

<p>
  <a href="https://jameshyojaelee.github.io/pStash/download/#mac">
    <img src="docs/assets/btn-macos.svg" alt="Download for macOS (Apple Silicon & Intel)" height="54" />
  </a>
  &nbsp;
  <a href="https://jameshyojaelee.github.io/pStash/download/#windows">
    <img src="docs/assets/btn-windows.svg" alt="Download for Windows" height="54" />
  </a>
  &nbsp;
  <a href="https://jameshyojaelee.github.io/pStash/download/#linux">
    <img src="docs/assets/btn-linux.svg" alt="Download for Linux (.deb / .AppImage)" height="54" />
  </a>
</p>
<p>
  <a href="#cli--ai-agents">
    <img src="docs/assets/btn-cli.svg" alt="CLI & 54-Tool MCP Server" height="48" />
  </a>
  &nbsp;
  <a href="https://jameshyojaelee.github.io/pStash/">
    <img src="docs/assets/btn-web.svg" alt="Open Live Web Workbench" height="48" />
  </a>
</p>

<p>
  <sub>Guided installer: <a href="https://jameshyojaelee.github.io/pStash/download/"><strong>Download Page (auto-detects OS)</strong></a> · Direct installers: <a href="https://github.com/jameshyojaelee/pStash/releases/latest/download/pStash-macOS.dmg"><strong>macOS (.dmg)</strong></a> · <a href="https://github.com/jameshyojaelee/pStash/releases/latest/download/pStash-Windows-Setup.exe"><strong>Windows (.exe)</strong></a> · <a href="https://github.com/jameshyojaelee/pStash/releases/latest/download/pStash-Linux-x64.deb"><strong>Linux (.deb)</strong></a> · <a href="https://github.com/jameshyojaelee/pStash/releases/latest/download/pStash-Linux-x64.AppImage"><strong>AppImage</strong></a></sub>
</p>

</div>

> [!NOTE]
> **macOS First-Launch Note:** Open-source desktop builds are currently unsigned. After dragging `pStash.app` to `/Applications`, if macOS Gatekeeper says *"pStash is damaged and can't be opened"*, remove the quarantine attribute once in Terminal:
> ```bash
> xattr -cr /Applications/pStash.app
> ```
>
> **Linux Installers (`.AppImage` / `.deb`):** Download the x64 `.AppImage` (`chmod +x pStash_*.AppImage && ./pStash_*.AppImage`) or `.deb` (`sudo apt install ./pStash_*.deb`) from [GitHub Releases](https://github.com/jameshyojaelee/pStash/releases/latest).

<div align="center">

<a href="https://github.com/jameshyojaelee/pStash/releases/latest">
  <img src="docs/assets/pstash-hero.webp" alt="pStash Launch Demo" width="900" />
</a>

</div>

---

- **Plasmid Maps & Sequence Editor** — Retina circular/linear maps, 6-frame translation, Dark & Light print SVG export.
- **Lossless 25+ Format Codecs** — Full Read/Write for SnapGene `.dna`/`.rna`/`.prot`, GenBank, ApE, FASTA, plus `.ab1` Sanger Contigs & Nanopore FASTQ.
- **In-Silico Cloning & QC** — Golden Gate + 1-click domestication, Gibson, PCR/SDM, CRISPR, Sanger `.ab1` Contigs & Nanopore verification, virtual gels.
- **Local-First & AI-Native** — Offline `.pstash.json` vaults, Git `.dna` diffing, `pstash` CLI (`--json`), and 54-tool MCP server with live canvas sync.

---

| **In-Silico Cloning & Golden Gate** | **Sanger & Nanopore Alignment + Chromatograms** |
| :---: | :---: |
| ![In-Silico Cloning & Golden Gate](docs/screenshots/golden-gate-wizard.png) | ![Sanger & Nanopore Alignment + Chromatograms](docs/screenshots/verification-gel.png) |
| **Virtual Agarose Gel & Restriction Digest** | **CRISPR gRNA Design & Off-Target Scoring** |
| ![Virtual Agarose Gel & Restriction Digest](docs/screenshots/agarose-gel.png) | ![CRISPR gRNA Design & Off-Target Scoring](docs/screenshots/crispr-designer.png) |

---

## Scientific Validation & Local-First Guarantee

- **Biopython 1.85 Differential Oracle (`scripts/biopython_diff_fuzz.py`):** `20,250` IUPAC codon translation checks across 6 NCBI genetic tables (`3,375` codons × tables `1, 2, 3, 4, 5, 11`), `541` REBASE restriction enzymes audited against `Bio.Restriction`, and `1,500` seeded cloning, digest, serialization, and whole-plasmid verification cases — **`0` divergences**.
- **Open Vendor Corpus & CI Suite:** `19` open-licensed Biopython vendor test fixtures (`.dna`, `.gb`/`.gb.bgz`, `.embl`, `.xdna`/`.xprt`, `.ab1.gz`, `.gff`, `.fastq`/`.bgz`, `.pro.gz`) in [`realworld-corpus.test.ts`](packages/bio-core/src/parsers/realworld-corpus.test.ts), `.scf` v2/v3 & `.ztr` v1.2 trace codecs, and `600+` automated Vitest tests across workspaces.
- **In-App Runnable Self-Test:** Execute `runScientificSelfTest()` in `@pstash/bio-core` (or click **Run Built-In Self-Test Now** inside the Desktop/Web **Scientific Validation** modal) to verify `12` deterministic bioinformatics invariants live on your machine with zero network I/O.
- **Plain-File Local-First Guarantee:** All constructs, chromatograms, and lab notes remain standard plain files on disk (`.dna`, `.gb`, `.md`, `.pstash.json`) with native Git `.dna` diffing (`pstash git-init`) — zero SaaS lock-in, works 100% offline.

---

## Run Locally

**Desktop App:** [**Guided Download Portal**](https://jameshyojaelee.github.io/pStash/download/) (auto-detects your OS) · Direct downloads — [**macOS Universal — Apple Silicon + Intel (.dmg)**](https://github.com/jameshyojaelee/pStash/releases/latest/download/pStash-macOS.dmg) · [**Windows x64 Setup (.exe)**](https://github.com/jameshyojaelee/pStash/releases/latest/download/pStash-Windows-Setup.exe) · [**Windows MSI (.msi)**](https://github.com/jameshyojaelee/pStash/releases/latest/download/pStash-Windows.msi) · [**Linux x64 (.deb)**](https://github.com/jameshyojaelee/pStash/releases/latest/download/pStash-Linux-x64.deb) · [**Linux x64 (.AppImage)**](https://github.com/jameshyojaelee/pStash/releases/latest/download/pStash-Linux-x64.AppImage) · [**All GitHub Releases**](https://github.com/jameshyojaelee/pStash/releases/latest).

**Web Workbench:** [**Open Live in Browser**](https://jameshyojaelee.github.io/pStash/) (zero install, 100% local in your browser) or run locally:
```bash
git clone https://github.com/jameshyojaelee/pStash.git && cd pStash
npm install && npm run dev:web
```

### Strict offline mode

In **Settings → General**, enable **Strict offline mode** before opening sensitive files. The desktop and web workbenches remember this opt-in separately in local storage. The **Offline** indicator shows when it is active. Turning it off keeps your existing update and integration preferences.

The workbench blocks new integration requests (including local HTTP services), remote searches and fallbacks, update checks, OAuth sign-in, Drive sync and external links. It disconnects collaboration and the workbench's live bridge client. Local editing, native indexes and file exports remain available.

This is an application preference. Native requests already dispatched may finish. The setting does not stop the desktop loopback listener, running MCP servers, terminal commands, standalone clients or third-party folder sync. Use OS network controls when you need process-level isolation.

<a id="cli--ai-agents"></a>

**CLI & MCP Server (Claude Code, Codex, Antigravity):**
```bash
git clone https://github.com/jameshyojaelee/pStash.git && cd pStash && npm install
npm run build:mcp && npm run build:cli && npm link --workspace=@pstash/cli
pstash install-agent all --vault .
```

<details>
<summary><strong>Build Desktop from Source, Tests & Workspace Layout</strong></summary>

```bash
# Build native desktop bundles (requires Rust + Tauri v2)
npm run build:web
npm run build:mac --workspace=@pstash/desktop   # macOS .app + .dmg
npm run build:win --workspace=@pstash/desktop   # Windows .msi + .exe
npm run build:linux --workspace=@pstash/desktop # Linux .deb + .AppImage (Debian/Ubuntu: apt install libwebkit2gtk-4.1-dev libgtk-3-dev libayatana-appindicator3-dev librsvg2-dev libssl-dev patchelf libxdo-dev; needs Rust 1.94+)

# Verify
npm run typecheck && npm test
```

- `packages/bio-data` — REBASE enzymes, ligation fidelity matrices, codon tables, DNA ladders
- `packages/bio-core` — Codecs, digests, gels, thermodynamics, cloning, verification, CRISPR/Cas13, Bio-Compiler & assays
- `packages/crispr-index` — Rust 2-bit packed 4-mer seed-partition index builder & whole-genome CRISPR off-target screener
- `packages/genome-api` — Local whole-genome off-target & reference sequence HTTP service
- `packages/lims-core` — Local-first LIMS registry, freezer/plate inventory & liquid-handler worklist engine
- `packages/mcp-server` — 54-tool STDIO/HTTP MCP server + live WebSocket bridge
- `packages/cli` — `pstash` CLI (`--json`, `--sync`, `git-init`, `install-agent`)
- `packages/plugin-sdk` — Official Plugin & Bio-Pack SDK for custom enzymes, feature packs & exporters
- `packages/sync-client` — Real-time collaborative vault sync client
- `packages/sync-server` — Self-hostable team sync & OAuth collaboration server
- `apps/web` & `apps/desktop` — React 19 studio UI & Tauri v2 desktop shell

</details>

---

**Docs:** [User Guide Book](https://jameshyojaelee.github.io/pStash/guide/) · [Changelog](CHANGELOG.md) · [File Formats](docs/FORMAT_SPEC.md) · [AI Agents & MCP](docs/AGENT_INTEGRATION.md) · [Migrating from SnapGene / Benchling](docs/MIGRATION_GUIDE.md) · **License:** [MIT](LICENSE)

*All third-party product names, file formats, and trademarks (including SnapGene, Benchling, Geneious, NEB, Thermo Fisher, IDT, and Twist) are the property of their respective owners. pStash is an independent open-source project and is not affiliated with or endorsed by them.*
