# Changelog

All notable changes to **pStash** are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [0.2.1] - 2026-12-17

### Added

- **Guided Auto-OS Download Portal & Live GitHub Pages Web Workbench (`.github/workflows/pages.yml`, `apps/web/download/`, `apps/web/src/download/`):** Published the browser-ready pStash Web Workbench (`https://jameshyojaelee.github.io/pStash/`) and an auto-OS-detecting download portal (`https://jameshyojaelee.github.io/pStash/download/` for macOS, Windows, and Linux) styled in bundled IBM Plex Sans/Mono, plus versionless release asset aliases (`pStash-macOS.dmg`, `pStash-Windows-Setup.exe`, `pStash-Windows.msi`, `pStash-Linux-x64.deb`, `pStash-Linux-x64.AppImage`).
- **Offline IDT/Twist DNA Order Planner (`order.ts`, `OrderModal.tsx`, CLI `pstash order`, MCP `plan_order` / `export_order_sheet`, PR #6):** Added offline oligo/gene-fragment/clonal-gene synthesis planning across IDT and Twist rules with DOM/TSV/CSV order-sheet export, lifting the MCP tool suite to `54` tools.
- **Opt-In Strict Offline Mode (`workbench-store.ts`, `GeneralSettingsTab.tsx`, PR #8):** Added a persisted **Strict offline mode** toggle in **Settings → General** (with an active **Offline** status pill) blocking remote fetches, integration requests, update checks, and live collaboration/bridge connections while preserving offline editing, local indexes, and file exports.
- **Map ↔ Sequence Drag-Selection Sync & Per-Construct Scroll Memory (`sequence-scroll-memory.ts`, `SequenceCanvas.tsx`, `SplitWorkbench.tsx`, `SelectionHud.tsx`, Issue #9):** Drag-selecting or resizing ranges on the Circular or Linear map now scrolls Sequence view cleanly in Split view and focuses the selected locus when switching **Map → Sequence**; switching **Sequence → Map → Sequence** without a new selection restores each construct's last visible top base position across pane-width and track changes.

### Fixed

- **Ubuntu 22.04 LTS (`glibc 2.35`) AppImage Build & Linux WebKitGTK Guard (`release.yml`, `ci.yml`, `main.rs`, `AppImage/appimage.github.io#13860`):** Pinned Linux CI and AppImage bundling from `ubuntu-latest` (`glibc 2.43`) to `ubuntu-22.04` (`glibc 2.35`) with an automated `objdump` symbol-ceiling check and added a `WEBKIT_DISABLE_DMABUF_RENDERER=1` fallback on Linux NVIDIA drivers and headless `/dev/dri`-free environments.
- **Homebrew Cask SHA-256 Pinning (`packaging/homebrew/pstash.rb`, PR #7):** Pinned verified universal macOS `.dmg` SHA-256 checksums for reproducible Homebrew Cask installs.

---

## [0.2.0] - 2026-12-17

### Added

- **Custom `pstash://` Deep Links & Zero-Backend Interactive `#embed=` Viewer (`deep_link.rs`, `deep-link.ts`, `ReadOnlyEmbedViewer.tsx`):** Added OS-level `pstash://` URI scheme registration (`tauri-plugin-deep-link`) with strict read-only navigation validation (`pstash://open?construct=...&view=...&feature=...&range=...&tab=...&entity=...&note=...`), launch/runtime dispatch in `App.tsx`, Export menu deep-link & `#embed=<v1.token>` copy actions in `TitleBar.tsx`, and a standalone client-side read-only plasmid viewer (`ReadOnlyEmbedViewer`) for `#embed=` URL hashes.
- **Notion Plasmid Map Uploads & Two-Way Registry Database Sync (`integrations.rs`, `notion.ts`, `snapshot-png.ts`, `IntegrationsSettingsTab.tsx`, CLI `pstash notion-sync`, MCP #52 `notion_sync_database`):** Extended the hardened desktop proxy with bounded binary `body_base64` uploads (16 MiB cap); implemented Notion `/v1/file_uploads` + multipart `/send` image uploads rasterizing crisp 2x plasmid map PNGs onto Notion pages; prepended clickable `pstash://open?...` callouts, verification badges, and cloning lineage chains in Notion pushes; and added two-way Notion Database schema inspection/sync (`push | pull | both` + `--dry-run` diff preview + conflict policies) across Settings UI, CLI, and MCP (`52` tools).
- **Full-Canvas Split ELN, Live Bio-Embeds, Vault `notes/*.md` & 1-Click Wizard Logging (`SplitNotebookView.tsx`, `LiveBioEmbedBlock.tsx`, `ReactionTableBlock.tsx`, `eln-templates.ts`, `workbench-store.ts`):** Added first-class `notebook` View Mode (`TitleBar` toggle & `Cmd/Ctrl+Shift+N`), resizable Markdown ELN + synced Live Construct Studio, plain Markdown persistence (`<vault>/notes/*.md` with YAML frontmatter + `<vault>/notes/assets/` raster bench gel photos), 5 dated cloning/QC/CRISPR/daily ELN templates, `/` slash commands, `[[@...]]` construct & LIMS autocomplete, interactive live embeds (`![[map:...]]`, `![[verify:...]]`, `![[gel:...|bench=...]]`, `![[oligos:...]]`, and stoichiometry `![[reaction:...]]` tables), and 1-click **Log to Today's Note** across cloning wizards, `VerificationPanel`, and `CrisprPanel`.
- **Runnable Scientific Validation & Trust Surface (`self-test.ts`, `ScientificValidationModal.tsx`, `QuickStartModal.tsx`, `README.md`):** Added deterministic `<150 ms` `runScientificSelfTest()` (12 scientific invariants spanning genetic codes, origin-wrapping restriction/cloning/CRISPR/Cas13/Sanger verification, and `.dna`/`.gb` roundtrips), accessible from **Help → Scientific Validation & Self-Test…**, Quick-Start Tour, and `README.md`.

---

## [0.1.6] - 2026-12-17

### Fixed & Hardened

- **Desktop Installers, Vault Containment & Loopback Bridge:** Blocked `vault_write_file` and Drive exports from displacing or overwriting the vault root, subdirectories, or symlinks (`fs_vault.rs`, `integrations.rs`); packaged standalone `.mjs` CLI and MCP Server bundles inside Desktop release installers and resolved them cleanly across macOS, Windows, and Linux (`agent_setup.rs`, `tauri.conf.json`, `build:desktop-resources`); added `~/.pstash/ws-bridge.json` (`0600`) runtime discovery so CLI/MCP `SyncBridge` authenticate unconditionally with `mcp_bridge.rs`; fixed `plugins.shell.open` URL regex in `tauri.conf.json`.
- **Sync Server/Client, Compliance, Genome API, MCP & CLI:** Added unhandled WebSocket `'error'` handlers to prevent `sync-server` crashes on oversized/malformed frames; serialized e-signature transitions behind per-document mutexes and enforced read-only immutability once records enter `in_review` or `witnessed`; fixed `presenceDocs` cleanup and tuple keys across `sync-server`; preserved 3-way merged DNA sequences and RGA block order in `PstashSyncClient` plus subprotocol/reconnect hygiene; fixed `VaultManager` dangling-symlink escapes; enforced `HTTP 413` body limits in HTTP MCP; fixed `cloning_compose_plan` >40 construct lookup, `genome-api` integer/Cas-enzyme/IPv6 checks, `docker-compose.yml` secrets, and CLI/SDK validation edge cases.
- **Cloning, CRISPR/Cas13, Codon Optimization & Verification Accuracy:** Preserved biological 5'->3' order when remapping origin-wrapping features in cloning (`utils.ts`); upgraded `makeSynthesizable` for multi-exon CDS extraction/splicing, preserved `T/U` in RNA constructs, and fixed `-1` strand unannotated frame anchoring; added 5'-PAM bulge support for `Cas12a`, fixed repetitive HDR flank truncation & `winStart` insertions in `amplicon-ngs`, enabled circular origin-wrapping `-1` targets in `designCas13Guides`, swapped genomic Cas13 PFS strand slicing, and restored positive Turner loop penalties in `foldRnaMfe`; fixed `pairwise` `>25%` deletion escalation and `contigToConstruct` indel/100%-wrap deduplication.
- **LIMS, Migration, Exporters & Canvases:** Made `transferVolume` atomic with finite positive volume checks and `"discarded"` guards; enforced signed/archived ELN locks before table mutations; hardened SnapGene `.plist` null-prototype formatting & dotted-key prototype pollution guards; added formula-injection escaping in liquid-handler & primer CSV/TSV exporters; rendered caret (`start === end`) features as radial ticks in `exportCircularMapSvg`; fixed origin-wrapping feature/primer clipping in `CircularMapCanvas`, `-1` wrapping codon frames in `SequenceCanvas`, Google OAuth auto-refresh across Copilot/Proposal/Campaign views, and `undo()`/`redo()` verification state restoration.

---

## [0.1.5] - 2026-12-17

### Security & Hardening

- **Desktop & Tauri IPC Hardening:** Migrated remaining `window.__TAURI__` calls in `@pstash/web` to bundled `@tauri-apps/api` and disabled `withGlobalTauri` (`false`), scoped shell URL opening, capped concurrent `pty_spawn` sessions (`8`) with OS shell allowlisting and `$HOME`/`ApprovedVaultScope` cwd restrictions, enforced `ApprovedReadScope`/`ApprovedVaultScope` validation on genome index FASTA/GTF inputs in `crispr_build_genome_index`, restricted `agent_setup.rs` release binary lookup to bundle/executable directories, and tightened `mcp_bridge.rs` WebSocket origin checks plus per-session `auth_token` authentication.
- **Sync, Compliance, Local Services & Client Storage:** Replaced the static step-up TOTP stub with RFC 6238 time-based verification (`timingSafeEqual` + replay protection), removed hardcoded `"pstash-tsa-key"` and dev JWT fallback secrets, added `Sec-WebSocket-Protocol` authentication, `Host` validation, 4 MB payload limits, and room caps on `sync-server`, added DNS-rebinding `Host` checks plus optional Bearer/concurrency/rate limits on `genome-api`, eliminated prototype pollution in `.ini`/XML `.plist` migration parsers (`Object.create(null)` + forbidden key filtering), and stopped persisting Google OAuth `accessToken`/`refreshToken` to `localStorage`.

### Changed

- **Scientific Labels & Trademark Notices:** Clarified parametric/heuristic model documentation (`CFD_MISMATCH_WEIGHTS`, Doench 2016-inspired scoring), marked `sync-server` compliance helpers as experimental / not independently 21 CFR Part 11 validated, updated workspace summaries (`README.md`, `@pstash/plugin-sdk`), and aligned third-party trademark disclaimers across `README.md` and `docs/MIGRATION_GUIDE.md`.

---

## [0.1.4] - 2026-12-17

### Added

- **Linux Desktop Support & Installers (PR #3 by `@codyslater`):** Added Linux desktop bundling (`.deb` and `.AppImage`) in `.github/workflows/release.yml` with `NO_STRIP=true` Ubuntu 24.04 AppImage hardening, Linux desktop Cargo checks in CI, and a Linux download button (`docs/assets/btn-linux.svg`) + install instructions in `README.md`.
- **In-App GitHub Release Update Notifier:** Added lightweight desktop/web release update checking (`updater.rs` + `update-checker.ts`), silent daily desktop startup checks, a top-bar `Update v...` pill with OS-matched installer download & Skip controls, **Check for Updates…** in the Help menu, and an **App Updates** card in Settings → General.
- **LIMS Bio-Registry Wikilinks in Sidebar Mini-ELN (Issue #1):** Extended `LabNotesPanel` `[[@...]]` autocomplete and live badges to resolve LIMS Registry entities (`STR-*`, `OLG-*`, `PLM-*`, `CLN-*`, `PRT-*`, `ABY-*`, `SMP-*`) alongside Vault constructs and open directly to that entity in `LimsWorkspaceModal`.

### Fixed & Hardened

- **INSDC Feature-Key, Qualifier-Key & Header Sanitization (Issue #5 by `@codyslater`):** Validated and sanitized `_gb_key`, `_gb_segment_strands`, `_gff_phases`, qualifier keys, and single-line headers (`ACCESSION`/`VERSION`/`ID`/`AC`) across `utils.ts`, `genbank.ts`, `embl.ts`, `gff3.ts`, `snapgene.ts`, `legacy-formats.ts`, and `pstash.ts` with regression coverage in `codecs-hardening.test.ts`.
- **Atomic Multi-Platform GitHub Releases:** Reworked `.github/workflows/release.yml` so macOS, Windows, and Linux jobs upload artifacts first and `publish-release` publishes the GitHub Release only once all 3 platforms succeed.

---

## [0.1.3] - 2026-12-17

### Added

- **Benchling-Style Sanger `.ab1` Contig Assembly (Circular & Small-Model Specialist):**
  - Added `assembleSangerContig` & `contigToConstruct` in `@pstash/bio-core` supporting both **Reference-Guided** and ***De Novo* Overlap-Layout-Consensus (OLC)** assembly across `.ab1`, `.abi`, `.fsa`, `.scf`, and `.ztr` traces.
  - Explicitly solves circular and small-plasmid (< 1–2 kb) assembly edge cases: deduplicates `>1×` wrapped reads in reference-guided mode, detects & folds single-read self-overlap periods (`>1.5×` read length on tiny circles instead of building tandem dimers), closes head-to-tail circular unitigs across bp 1 (`Circular · Closed`), votes overlapping forward/reverse reads by Phred quality weights (`∑ Q`), calls IUPAC heterozygous mixed-peak & strand conflicts with raw trace coordinates, preserves uncovered spans as explicit `gaps`, and compares assembled contigs against a plasmid model to catch large deletions/insertions/inversions with full CDS variant classification.
  - Added **Verify → Make Contig** UI (`ContigAssemblyView.tsx` + `VerificationPanel.tsx`) with interactive coverage & read-tiling bar, clickable conflict/variant navigator synced to **stacked vertically aligned `ChromatogramCanvas` tracks** (`+1` Fwd and auto-flipped `-1` Rev), **Demo Circular Contig** generator, **Open Contig as Construct**, and `.gb`/`.fasta` export.
  - Added full stack parity: `pstash contig` CLI, `pstash verify --contig`, and MCP tool **#51 `assemble_sanger_contig`**.
- **Biopython 1.85 Differential Oracle & Wild Bio-File Regression Suites:**
  - Added `scripts/biopython_diff_fuzz.py` (`20,250` IUPAC codon checks across 6 translation tables + `541` REBASE enzymes vs `Bio.Restriction` + `1,500` seeded oracle cases -> `0` divergences), `packages/bio-core/src/differential-fuzz.test.ts` (CI property fuzzing), and `packages/bio-core/src/parsers/realworld-corpus.test.ts` backed by 19 open-licensed Biopython vendor test fixtures (`<200 KB`).

### Fixed & Hardened

- **Biopython Oracle & Core Bio Engine Fixes:** Added missing NCBI Genetic Code **Table 4** (`TGA → W`) + IUPAC `B`/`Z`/`J` amino acid codes; fixed `verifyWholePlasmid` low-depth pocket bypass where `1–4×` clonal mutant pockets inside `≥5×` piles could false-verify; fixed `cloneGoldenGate`/`domesticateSequence` missing near-end Type IIS sites before PCR primer clamp addition; wrapped circular `deleteRange`/`replaceRange` CRISPR `cutPosition` into `[0, seqLen)`; eliminated spurious `0`-bp digest fragments on shared `topCut` and terminal `bottomCut` overhangs; corrected `RruI` (`TCGCGA`), `SgeI` m5C flag, and Type IIB dual-cutter offsets.
- **Wild Vendor File Codecs & Compression:** Enabled `.gb.gz`/`.gb.bgz`/`.fasta.gz`/`.embl.gz`/`.gff3.gz` auto-detection & multi-member gzip dispatch; fixed unjoined circular origin-wrapping GenBank/EMBL locations (`242..45`); fixed `.xdna`/`.xprt` binary feature & `"R,G,B,"` color parsing; fixed SnapGene `findNextTag` quote-aware XML scanning, `<BindingSite meltingTemperature>`, and `<!--...-->` HTML comment/markup stripping; added classic Mac `\r` line ending & Windows-1252/Latin-1 decoding across parsers; fixed ABI `DATA` `uint16`/`int32` tags, `PBAS1` priority, `gunzip` CRC-32/ISIZE/trailing-bytes validation, ZIP EOCD comment-collision guards, GFF3 `phase`/region qualifiers/`+` exon sorting, EMBL 4-space `FT` / pre-2019 UniProt coords, GenBank `one-of`/valueless qualifiers, and FASTQ quality ASCII validation.
- **Web GUI, Store & Retina Canvases:** Fixed Desktop OS Finder/CLI file-open crash (`entry.bytesBase64` vs `base64`); wired `Open Vault Folder...` (`fs_vault`) with multi-record `.gb`/`.fasta`/`.gff3`/`.embl` splice-save preservation; fixed `editActiveSequence` & `SelectionHud` origin-wrapping circular delete/replace; fixed mixed-peak Sanger drop status misclassification & trace deduplication; guarded `WetLabStudioModal` against live-typing FASTQ crashes; fixed `BioDiagnosticsBar` codon-optimize deleting origin-wrapping CDSs; hardened `ChromatogramCanvas` (`-1` circular wrap & negative `int16` scaling), `LinearMapCanvas` (wrapping brush & `<=40 bp` zoom), `SequenceCanvas` (`-1` strand `len % 3` frames & wrapping cut sites/primers), `CircularMapCanvas` (O(N log N) sweep-line lane packing & culled enzyme hit targets), and `ProteinCanvas` (tooltip coordinates).
- **Notion, Google Workspace & Desktop Rust/Tauri:** Removed silent `richText` (1,990 char) and `tableBlock` (40 row) Notion truncation; added dynamic Notion database `title` property discovery, `429`/`5xx` retries, and partial-page URL error reporting; added Google OAuth PKCE `refreshToken`/`expiresAt` session storage + `401` refresh, binary Drive downloads (`bytesBase64`), UTF-8 multipart encoding, and Sheets formula-injection protection; synced `SUPPORTED_OPEN_EXTS` & `tauri.conf.json` extensions; hardened Rust SSRF redirect checks, `[::1]` loopback support, `PtyManager` `Drop`/process-group cleanup, `HttpMcpManager` port/PID guards, `fs_vault` read/scan bounds, and `crispr_offtarget` `(genome_id, cas_enzyme)` keyed caches.

---

## [0.1.2] - 2026-12-17

### Fixed & Hardened

- **Sequence Verification & Alignment Hardening:** Fixed Nanopore/Plasmidsaurus read-pile consensus verification so low-depth mutated piles (e.g., 4x depth with 100% SNV across all reads) and low-coverage dips can never false-verify as `VERIFIED · 100% identity`; added adaptive callable depth and coverage guards, homopolymer/all-`N` deletion calling, honest mean-read-identity reporting, Sanger severe mixed-peak and indel-onset rejection, `>1x` circular read wrap and large linear indel alignment, cross-codon `3n` chimeric variant classification, and IUPAC/RNA MSA normalization.
- **Multi-Record File Safety & Codec Roundtrip Fidelity:** Added full multi-record preservation and in-place record splicing across `.gb`, `.fasta`, `.gff3`, and `.embl` in both CLI and MCP (`VaultManager`) so editing record #1 never deletes untouched records #2..N; fixed GenBank/EMBL metadata preservation (`REFERENCE`, `COMMENT`, `KEYWORDS`, `SOURCE`, `ORGANISM`, `VERSION`, `primer_bind`, and multiline `/note` indentation), GFF3 qualifiers and `-1` strand exon order, FASTQ Phred+33 Q31–Q93 detection, ABIF/ZTR binary decoding, and SnapGene `.dna` feature edit precedence, comments, and HistoryTree fidelity.
- **Sequence Math, Enzymes, Annotation & Diff:** Fixed `cds-impact` clean in-frame deletion false-nonsense calls, linear inverted-range safety (`RangeError`), circular wrap coordinate clamping, `alignments`/`crisprGuides` coordinate remapping, circular wrapping ORFs and origin-crossing auto-annotation, asymmetric enzyme palindrome detection and `-1` strand ligation scars, and circular/reverse-complement construct diffing.
- **Cloning, Primers, Codon Optimization & CRISPR:** Fixed TOPO-TA overhang polarity (`T[insert]A`), Gateway inverted entry clones and frame-0 `attB` checks, uncut circular insert rejection in restriction-ligation, inverse PCR circular overlap and diverging linear primer rejection, tandem Type IIS Golden Gate domestication and non-standard genetic code codon optimization, Gibson/In-Fusion/CPEC overlap $T_m$ enforcement, and Cas12a/SaCas9/Cas13 vector and circular-wrap fixes.
- **MCP & CLI Validation & Hardening:** Added `#RecordName`/`#index` multi-record addressing, FASTA annotation/verification `.pstash.json` sidecar redirection with warning, `-1` strand edit and codon-optimization fixes, overwrite guards, strict coordinate/sequence/enzyme/port validation, and +123 new regression tests (508 total Vitest + 30 Rust tests).

---

## [0.1.1] - 2026-12-16

### Added

- **Next-Gen Bioinformatics Studios:**
  - **Public Bio-DBs & Local BLAST:** One-click sequence import from Addgene (`#ID`), NCBI GenBank/RefSeq, UniProt, Ensembl (exon/intron/CDS), and iGEM Registry, plus fast circular-aware local seed-and-extend BLAST across the active vault.
  - **MSA & Phylogenetics:** Multiple sequence alignment, consensus/conservation tracks, and phylogenetic tree inspection.
  - **Synthesis Screening & Wet-Lab Calculators:** 0–100 manufacturability complexity scoring (repeats, homopolymers, extreme GC windows, terminal hairpins, forbidden Type IIS sites) with vendor verdicts and wet-lab dilution/molarity calculators.
  - **Prime Editing, ICE, NGS & qPCR:** Ranked Prime Editing pegRNA / epegRNA (`tevopreQ1`/`mpknot`) & PE3 ngRNA design with `BsaI` cloning oligos, Sanger ICE indel deconvolution, NGS amplicon editing quantification, and qPCR primer/probe design.
  - **3D Structure, Antibody, Viral & RNA Folding:** AlphaFold/3D structure inspection, VH/VL/VHH FR1–4 & CDR1–3 antibody developability liability screening, viral vector packaging checks, and Turner nearest-neighbor RNA minimum free energy (MFE) folding.
  - **Plate Assay Analytics:** 96/384-well plate matrix parsing with Livak $2^{-\Delta\Delta C_t}$ qPCR, 4-Parameter Logistic $\text{IC}_{50}/\text{EC}_{50}$ regression, and $\text{OD}_{600}$ microbial doubling-time analysis.
  - **Collaboration, Campaigns & Plugin SDK (`@pstash/plugin-sdk`):** OAuth PKCE team sync (`@pstash/sync-client`, `@pstash/sync-server`), cloning campaign tracking, and official Plugin / Bio-Pack SDK.
- **Cas13 RNA-Targeting CRISPR:** Added RNA-targeting Cas13 nucleases (`RfxCas13d`/CasRx, `LwaCas13a`, `PspCas13b`) with PFS scoring, secondary-structure accessibility, cloning duplex oligos, and IVT crRNA generation.
- **Live GGGenome Whole-Genome Off-Target Screening:** Integrated live GGGenome whole-genome off-target screening, local Rust FM-index (`packages/crispr-index`, `@pstash/genome-api`) index picker, and clear fallback UX when offline.
- **AI Bio-Compiler, Copilot & Cloning Composer:** Deterministic Bio-Compiler diagnostics (frameshifts, premature stops, internal Type IIS sites, GC traps, exact circular duplicates), reviewable Bio-Diff Proposals (`construct_propose_edit`), natural-language end-to-end Cloning Composer (`cloning_compose_plan`), and Wet-Lab Triage.
- **Notion & Google Workspace Integrations:** Bidirectional Notion lab notebook sync (`notion_sync` with automatic DNA/primer/Addgene extraction) and Google Drive / Sheets / Docs / Slides automation (`google_workspace_sync`).
- **50-Tool MCP Server & Live UI Resource:** Expanded `pstash-mcp` from 27/35 tools to **50 typed Zod-validated tools** and **4 resources** (adding `pstash://ui/active-context` plus live canvas focus/callout tools `ui_get_active_context`, `ui_focus_range`, `ui_add_callout`).
- **macOS Pro Typography Scale:** Upgraded default macOS desktop typography scale with persisted UI Text Size settings and `Cmd`/`Ctrl` + `+` / `-` / `0` keyboard shortcuts.

### Changed

- **Universal macOS Release & Distribution Polish:** Synchronized direct download URLs, GitHub release workflows, and Homebrew Cask (`packaging/homebrew/pstash.rb`) to ship real Universal macOS (`pStash_0.1.1_universal.dmg`, Apple Silicon + Intel) alongside Windows x64 Setup (`.exe`) and MSI (`.msi`), with clear unsigned Gatekeeper first-launch instructions (`xattr -cr /Applications/pStash.app`).
- **Documentation & CLI Accuracy:** Updated `README.md`, `docs/AGENT_INTEGRATION.md`, SVG badges, and `pstash` CLI help/agent templates to reflect all 50 MCP tools, 4 resources, full workspace layout, and all 3 bundled starters (`pUC19`, `pET28a-eGFP`, `pX330-Cas9`).

### Security & Scientific Hardening

- Hardened release pipeline (`includeUpdaterJson: false` until updater signing is configured; `--clobber` re-upload of stapled macOS DMGs when Apple notary credentials are present).
- Marked `@pstash/plugin-sdk` as `"private": true`, fixed `@pstash/sync-server` `main` entrypoint (`./dist/server.js`), and added repository/homepage/bugs metadata across all workspace manifests.
- Added security and deterministic scientific validation hardening across desktop, cloning, CRISPR, and MCP/sync workflows.

---

## [0.1.0] - 2026-12-16

### Added

- **Plasmid Maps & Sequence Editor:** Retina circular and linear plasmid maps, 6-frame translation, and publication-grade Dark/Light SVG & PDF vector export.
- **Lossless 25+ Format Codecs (`@pstash/bio-core`):** Read/Write support for SnapGene `.dna`/`.rna`/`.prot`, GenBank, ApE, FASTA, EMBL, GFF3, canonical `.pstash.json`, plus `.ab1` chromatograms and Nanopore FASTQ.
- **In-Silico Cloning & Verification:** Type IIS Golden Gate with overhang ligation fidelity scoring & 1-click silent domestication, Gibson / NEBuilder HiFi, Gateway BP/LR, TOPO TA, restriction/ligation, PCR, Q5/QuikChange SDM, combinatorial batch libraries, Sanger `.ab1` and Plasmidsaurus Nanopore verification, and Ferguson-plot virtual agarose gels.
- **CRISPR Guide Design & Codon Optimization:** SpCas9, SaCas9, Cas12a, SpRY, and xCas9 Doench Rule Set 2 scoring, base-editing windows, and multi-organism codon optimization.
- **Local-First LIMS & AI-Native Tooling:** Offline vault architecture, Git binary `.dna` diff driver (`pstash git-init`), `pstash` CLI (`--json`, `--sync`, `install-agent`), STDIO & Streamable HTTP MCP server with live Desktop WebSocket sync, and native Tauri v2 Desktop app.
