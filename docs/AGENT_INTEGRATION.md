# pStash AI-Agent Integration Guide

pStash is built from the ground up as an **AI-agent-native molecular biology platform**. LLMs are great at experimental design and reasoning, but unreliable at counting base coordinates, reverse-complementing long DNA strings, computing nearest-neighbor $T_m$, or checking reading frames.

pStash solves this by exposing its deterministic `@pstash/bio-core` engine through **three complementary interfaces**:

1. **First-class `pstash` CLI** (`--json`, `--sync`, `pstash install-agent`, `pstash init-agent`, `pstash git-init`) — fast, composable, zero-context-bloat shell pipelines.
2. **54-Tool `pstash-mcp` STDIO & Streamable HTTP Server** (plus 4 Resources, 3 Guided Prompts, `/health`, and OpenAPI 3.1.0 `/openapi.json`) — typed, Zod-validated Model Context Protocol tools for local agents and ChatGPT Work / Web Connectors.
3. **Live Canvas WebSocket Bridge (`ws://127.0.0.1:47821`)** — non-blocking real-time sync so constructs created or verified by an agent appear immediately in pStash Desktop.

---

## 1. Prerequisites

Build the CLI and MCP server packages once from the repository root (or install globally once published):

```bash
npm install
npm run build:mcp
npm run build:cli

# Optional: link `pstash` and `pstash-mcp` onto your PATH
npm link --workspace=@pstash/mcp-server
npm link --workspace=@pstash/cli
```

Verify both binaries respond cleanly:

```bash
pstash --version
pstash starters --json
```

> **Tip:** If you prefer not to link globally, replace `"command": "pstash"` in any config below with `"command": "node"` and prepend `"/abs/path/to/pStash/packages/cli/dist/index.js"` (or `packages/mcp-server/dist/index.js`) to `"args"`.

---

## 2. 1-Click CLI Installer (`pstash install-agent`)

Instead of hand-editing JSON or TOML config files, run `pstash install-agent` to safely register pStash across your AI coding and lab assistants:

```bash
# Configure a single agent pointing at your plasmid vault
pstash install-agent claude-code --vault ~/LabVault
pstash install-agent claude-desktop --vault ~/LabVault
pstash install-agent claude-cowork --vault ~/LabVault
pstash install-agent antigravity --vault ~/LabVault
pstash install-agent codex --vault ~/LabVault

# Print ready-to-use Streamable HTTP + HTTPS tunnel steps for ChatGPT Work/Web
pstash install-agent chatgpt --vault ~/LabVault

# Configure all local agents at once + print ChatGPT Work instructions
pstash install-agent all --vault ~/LabVault

# Preview changes safely without modifying any files
pstash install-agent all --vault ~/LabVault --dry-run --json
```

**Safety guarantees:**
- **Non-destructive merging:** Existing top-level settings and unrelated MCP servers in JSON (`mcpServers`) and Codex TOML (`[mcp_servers.*]`) are preserved untouched.
- **Automatic `.bak` backups:** Before modifying any existing config file, pStash writes a `<config-file>.bak` backup copy.
- **Idempotent:** Re-running `pstash install-agent` updates only the `pstash` entry without duplicating keys or TOML sections.

| Target | Config File / Action |
| :--- | :--- |
| `claude-code` | Merges `mcpServers.pstash` into `~/.claude.json` |
| `claude-desktop` | Merges `mcpServers.pstash` into `claude_desktop_config.json` (macOS/Windows/Linux) |
| `claude-cowork` | Merges `mcpServers.pstash` into `claude_desktop_config.json` (shared with Claude Desktop) |
| `antigravity` | Merges `mcpServers.pstash` into `~/.gemini/antigravity/mcp_config.json` |
| `codex` | Merges `[mcp_servers.pstash]` + `[mcp_servers.pstash.env]` into `~/.codex/config.toml` |
| `chatgpt` | Prints `pstash mcp --http --port 47822` + HTTPS tunnel instructions for ChatGPT Work Connectors |
| `all` | Configures all local targets above and prints ChatGPT Work setup instructions |

---

## 3. Manual & Platform-Specific Agent Setup Guides

### 3.1 ChatGPT Work / Web Connectors (`pstash mcp --http`)

ChatGPT Work and Web Connectors connect to remote/local MCP servers over the official **Streamable HTTP MCP** transport (`POST/GET/DELETE /mcp`), while Custom GPT Actions can import pStash's **OpenAPI 3.1.0** schema (`/openapi.json`).

1. **Start the Streamable HTTP MCP server** (use `--token` or `PSTASH_MCP_TOKEN` whenever exposing via a tunnel):

```bash
# Local-only open bind on 127.0.0.1:47822
pstash mcp --http --port 47822 --vault ~/LabVault

# Token-protected server (recommended before tunneling to ChatGPT Work/Web)
pstash mcp --http --port 47822 --vault ~/LabVault --token "$PSTASH_MCP_TOKEN"

# Equivalent direct pstash-mcp binary invocation
pstash-mcp --http --port 47822 --host 127.0.0.1 --vault ~/LabVault --token "$PSTASH_MCP_TOKEN"
```

Endpoints exposed by the HTTP server:
- `POST` / `GET` / `DELETE /mcp` — Official `@modelcontextprotocol/sdk` `StreamableHTTPServerTransport` with `Mcp-Session-Id` session management (30-min idle TTL, 64 concurrent session cap), strict localhost-only `Origin` / `Host` validation (no wildcard `*` CORS), and Bearer token authentication (`401` on unauthorized calls; auto-generated and required automatically when binding non-loopback or passing `--auth`).
- `GET /health` — Health & transport status JSON (`{ status: "ok", name: "pstash-mcp", version: "0.2.5", transport: "streamable-http", tools: 54, mcpEndpoint: "/mcp" }`).
- `GET /openapi.json` — OpenAPI 3.1.0 schema documenting pStash's cloning, inspection, digest, and verification capabilities.

2. **Expose an HTTPS URL** for ChatGPT Work / Web Connectors:

```bash
# Option A: Cloudflare Quick Tunnel (zero signup)
cloudflared tunnel --url http://127.0.0.1:47822

# Option B: ngrok
ngrok http 47822
```

3. **Register in ChatGPT**:
   - **ChatGPT Work / Web MCP Connector:** Go to **Settings → Apps & Connectors → Create** (Developer Mode), set the MCP Server URL to `https://<your-tunnel-domain>/mcp`, and supply your Bearer token if `--token` is enabled.
   - **ChatGPT Custom GPT Actions:** Import `https://<your-tunnel-domain>/openapi.json` in the GPT Action schema editor.

---

### 3.2 Claude Code

Run `pstash install-agent claude-code --vault /path/to/your/lab-vault`, or register manually via the Claude CLI:

```bash
# Register STDIO MCP server pointing at your plasmid vault
claude mcp add pstash -- pstash mcp --vault /path/to/your/lab-vault

# Also generate compact SKILL.md + AGENTS.md CLI/MCP cheat-sheets in your project
pstash init-agent --dir .
```

Or commit a project-level `.mcp.json`:

```json
{
  "mcpServers": {
    "pstash": {
      "command": "pstash",
      "args": ["mcp", "--vault", "."],
      "env": {
        "PSTASH_WS_URL": "ws://127.0.0.1:47821"
      }
    }
  }
}
```

---

### 3.3 Claude Desktop & Claude Cowork

Claude Desktop and **Claude Cowork** share the same `claude_desktop_config.json` MCP configuration.

Run the 1-click installer:

```bash
pstash install-agent claude-desktop --vault /Users/you/LabVault
# Equivalent alias for Claude Cowork:
pstash install-agent claude-cowork --vault /Users/you/LabVault
```

Or manually add `pstash` to your Claude Desktop / Cowork config file:
- **macOS:** `~/Library/Application Support/Claude/claude_desktop_config.json`
- **Windows:** `%APPDATA%\Claude\claude_desktop_config.json`
- **Linux:** `~/.config/Claude/claude_desktop_config.json`

```json
{
  "mcpServers": {
    "pstash": {
      "command": "pstash",
      "args": ["mcp", "--vault", "/Users/you/LabVault"],
      "env": {
        "PSTASH_WS_URL": "ws://127.0.0.1:47821"
      }
    }
  }
}
```

Restart Claude Desktop / Cowork. You will see all **54 pStash tools**, **4 resources**, and **3 cloning/verification/ordering prompts** registered under the `pstash` server.

---

### 3.4 OpenAI Codex

Run `pstash install-agent codex --vault /Users/you/LabVault`, or manually add the MCP server to `~/.codex/config.toml`:

```toml
[mcp_servers.pstash]
command = "pstash"
args = ["mcp", "--vault", "."]

[mcp_servers.pstash.env]
PSTASH_WS_URL = "ws://127.0.0.1:47821"
```

Generate `AGENTS.md` in your cloning repository so Codex automatically uses `pstash ... --json` for shell tasks and `pstash-mcp` for vault operations:

```bash
pstash init-agent --dir .
```

---

### 3.5 Antigravity

Run `pstash install-agent antigravity --vault /Users/you/LabVault`, or manually add pStash to `~/.gemini/antigravity/mcp_config.json`:

```json
{
  "mcpServers": {
    "pstash": {
      "command": "pstash",
      "args": ["mcp", "--vault", "/Users/you/LabVault"],
      "env": {
        "PSTASH_WS_URL": "ws://127.0.0.1:47821"
      }
    }
  }
}
```

Generate `SKILL.md` in your workspace (or global skills folder) so Antigravity discovers the full CLI + MCP reference automatically:

```bash
pstash init-agent --dir .
```

---

## 4. First-Class `pstash` CLI Reference

All analysis, cloning, verification, migration, and setup commands support `--json` for deterministic machine-readable output (including structured `{ ok: false, error }` payloads on parse/validation errors) and `--sync` (where applicable) to push live updates into pStash Desktop. (`textconv` outputs plain text for Git diff drivers, and `mcp` runs the STDIO/HTTP server transport.)

### Core Commands

```bash
# Inspect topology, length, GC%, features, ORFs, and unique cutters
pstash inspect pET28a-eGFP.dna --json

# Lossless format conversion & publication-ready vector SVG maps
pstash convert pUC19.dna -o pUC19.gb
pstash convert pUC19.dna -o pUC19_map.svg --theme light

# Auto-annotate plasmid against pStash + migrated custom features
pstash annotate unknown_insert.fasta --save --json

# Virtual digest + Ferguson-plot ASCII agarose gel
pstash digest pUC19.dna -e EcoRI,HindIII --gel --agarose 1.2 --json

# 1-click silent domestication (100% protein identity guaranteed)
pstash domesticate insert.gb -e BsaI --organism ecoli -o insert_dom.pstash.json --json

# Golden Gate assembly w/ overhang fidelity, auto-domestication, IDT CSV & NEB protocol
pstash clone goldengate pUC19.dna prom.gb insert.gb -e BsaI \
  -o assembled.dna --primers-csv idt_primers.csv --protocol bench.md --sync --json

# Gibson / NEBuilder HiFi, Restriction/Ligation, PCR, Q5 SDM, and Combinatorial Batch
pstash clone gibson vector.dna insert1.gb insert2.gb -o product.pstash.json --json
pstash clone restriction vector.dna insert.gb -e EcoRI,HindIII -o product.dna --json
pstash clone pcr template.dna --fwd ATGGTGAGCAAGGGC --rev TTACTTGTACAGCTC -o amplicon.fa --json
pstash clone sdm pET28a-eGFP.dna --feature eGFP --mutation Y66H -o pET28a-eBFP.dna --json
pstash clone batch backbone.dna --slot prom=pT7,pTac --slot goi=gfp,rfp -o ./lib --primers-csv plate.csv --json

# Q5/Phusion/Taq primer design, SantaLucia+Owczarzy Tm/dimers, vendor order sheets
pstash primers design pET28a-eGFP.dna --feature eGFP --polymerase q5 --json
pstash primers check ATGGTGAGCAAGGGCGAG TTACTTGTACAGCTCGTCC --polymerase q5 --json
pstash primers order assembled.dna --format idt_bulk_csv --json

# Sanger .ab1 and Plasmidsaurus Nanopore verification (CI exit code: 0 = pass, 1 = mismatch)
pstash verify pET28a-eBFP.dna clone1_fwd.ab1 clone1_rev.ab1 --json
pstash verify pET28a-eBFP.dna clone1_fwd.ab1 clone1_rev.ab1 --contig --json
pstash verify pET28a-eBFP.dna plasmidsaurus_consensus.fasta --json

# Assemble overlapping Sanger .ab1 traces into a de novo circular or reference-guided contig
pstash contig clone1_fwd.ab1 clone1_rev.ab1 --out assembled_plasmid.pstash.json --json

# CRISPR SpCas9/Cas12a Doench RS2 guide design & human/E. coli codon optimization
pstash crispr pET28a-eGFP.dna --cas SpCas9 --feature eGFP --top 10 --json
pstash codon-opt eGFP.fasta --organism human --avoid BsaI,BsmBI,EcoRI -o hOpt_eGFP.fa --json

# Circular-aware semantic DNA, amino-acid, and feature diff
pstash diff pET28a-eGFP.dna pET28a-eBFP.dna --json

# Batch migrate from SnapGene, Benchling, ApE, or Geneious
pstash migrate --from snapgene --auto-detect --vault ~/LabVault --sync --json
```

### Git Diff Driver for Binary SnapGene `.dna` Files (`pstash git-init`)

Standard `git diff` treats SnapGene `.dna`/`.rna`/`.prot` files as opaque binary blobs. Run `pstash git-init` once inside any Git-backed plasmid vault:

```bash
pstash git-init --dir .
```

This automatically:
1. Appends `*.dna diff=snapgene`, `*.rna diff=snapgene`, and `*.prot diff=snapgene` to `.gitattributes`.
2. Sets `git config diff.snapgene.textconv "pstash textconv"` and `diff.snapgene.cachetextconv true`.

From then on, `git diff` and `git log -p` show clean, human- and agent-readable diffs of features, coordinates, topology, GC%, and sequence lines across binary `.dna` commits!

---

## 5. Complete 54-Tool `pstash-mcp` Reference

All 54 tools in [`packages/mcp-server/src/tools/register-tools.ts`](../packages/mcp-server/src/tools/register-tools.ts) accept strict Zod-validated JSON arguments and return structured JSON payloads.

### Vault & Construct Management (7 tools)
| Tool | Purpose |
| :--- | :--- |
| `vault_list_constructs` | List `.pstash.json`, `.dna`, `.gb`, `.ape`, `.fa`, `.embl`, `.gff3` constructs with folder, tag, and text filters. |
| `construct_get` | Load a construct by name, ID, or path (with optional sequence slice `[start, end)`). |
| `construct_create` | Create and save a canonical DNA/RNA/protein construct with optional auto-annotation. |
| `construct_edit_sequence` | Circular-aware feature-preserving `insert`, `delete`, `replace`, or `rotate_origin`. |
| `construct_search_motif` | IUPAC, regex, or 6-frame translated protein motif search with circular wrap-around and mismatch tolerance. |
| `construct_export` | Export to `.dna`, `.rna`, `.prot`, `.gb`, `.ape`, `.fa`, `.embl`, `.gff3`, `.pstash.json`, or Light/Dark publication `.svg`. |
| `construct_export_pdf` | Generate a multi-page vector PDF 1.4 plasmid map, feature table, and primer specification packet. |

### Annotation, Digests, Gels & Protein Analysis (8 tools)
| Tool | Purpose |
| :--- | :--- |
| `construct_auto_annotate` | Auto-annotate against built-in common plasmid features plus migrated custom vault features. |
| `construct_find_orfs` | Circular-aware 6-frame ORF finder with configurable start codons and NCBI translation tables (1–33). |
| `construct_find_restriction_sites` | REBASE cut-site search with Dam/Dcm/CpG methylation blocking and unique-cutter filters. |
| `construct_simulate_digest` | Multi-enzyme in-silico digest returning fragment coordinates, overhang sequences, and GC%. |
| `construct_simulate_gel` | Multi-lane Ferguson-plot agarose gel simulation (0.5–3.0% agarose, commercial ladders, supercoiled/nicked DNA). |
| `protein_analyze` | Molecular weight (kDa), isoelectric point (pI), extinction coefficient ($\varepsilon_{280}$), GRAVY hydropathy, and instability index. |
| `protein_analyze_digest` | Kyte-Doolittle hydropathy, TM helices, Chou-Fasman secondary structure, pH 2–12 titration curve, and virtual SDS-PAGE protease digest. |
| `protein_analyze_antibody` | VH/VL/VHH FR1–4 & CDR1–3 boundary calling and chemical developability liability screening (deamidation, oxidation, glycosylation, unpaired Cys). |

### Cloning, Assembly & Thermodynamics (11 tools)
| Tool | Purpose |
| :--- | :--- |
| `clone_restriction_ligation` | Directional or single-enzyme restriction cloning with compatible overhang validation & history DAG. |
| `clone_gibson_assembly` | Multi-part seamless Gibson / NEBuilder HiFi assembly with overlap $T_m$ optimization and tailed primers. |
| `clone_golden_gate` | Multi-part Type IIS Golden Gate (`BsaI`/`BsmBI`/`BbsI`/`Esp3I`/`SapI`/`PaqCI`) with overhang ligation fidelity scoring & auto-domestication. |
| `clone_gateway` | Gateway BP Clonase (`attB`×`attP`→`attL`) and LR / MultiSite LR Clonase (`attL`×`attR`→`attB`) simulation with `ccdB` check & `attB` primers. |
| `clone_topo_ta` | TOPO TA, Zero Blunt TOPO, Directional TOPO (`5'-CACC`), and TA ligation with diagnostic digest ranking. |
| `sequence_domesticate` | Codon-aware silent elimination of internal restriction sites with 100% protein identity assertion. |
| `pcr_design_primers` | Q5/Phusion/Taq calibrated primer design with GC clamp, hairpin, and dimer screening. |
| `pcr_amplify` | Circular-aware in-silico PCR simulator supporting non-annealing 5' tails. |
| `mutagenesis_design` | Codon-aware SDM (e.g., `Y66H` on `eGFP`) using NEB Q5 back-to-back or QuikChange strategies. |
| `clone_combinatorial_batch` | Cartesian multi-slot library assembly (e.g., 4×4 constructs) with 96-well IDT plate layout (`A1`–`H12`). |
| `oligo_thermodynamics` | Nearest-neighbor SantaLucia + Owczarzy $T_m$, pair $T_a$, self-hairpin $\Delta G$, and hetero-dimer check. |

### Vendor Order Sheets & Experiment Planning (2 tools)
| Tool | Purpose |
| :--- | :--- |
| `order_export_vendor_sheet` | Build a deterministic, fail-closed IDT (oligo tube/plate, gBlocks, eBlocks, oPools) or Twist (gene fragments, clonal genes) upload sheet from an item list. Items already in the vault or in supplied inventory sheets are marked `HAVE_IT` and left out; Twist published limits are screened. Offline: no vendor network call is made and no order is submitted; output stays inside the vault. |
| `order_plan_experiment` | Plan a mixed batch (`restriction_swap`, `gibson`, `golden_gate`, `pcr_amplicon`, `sdm`, `direct_fragment`, `clonal_gene`) from a structured list or a CSV/TSV construct table: primer-pair Tm/Ta/hairpin/dimer QC, deduplicated oligos and fragments, reuse of vault items, freezer oligos and past order sheets (`HAVE_IT`, `REUSE_CANDIDATE`), vendor upload sheets, PCR and cloning tables, expected digest gel, and a bench checklist. With `outputDir`, each run is published atomically as a new `run-<time>-<id>` subdirectory. |

### Verification, CRISPR, Codon Optimization, Diff & Migration (8 tools)
| Tool | Purpose |
| :--- | :--- |
| `verify_sanger_ab1` | Mott quality trimming + circular auto-oriented alignment + CDS variant impact classification (silent/missense/nonsense/frameshift). |
| `assemble_sanger_contig` | De novo OLC or reference-guided Sanger `.ab1/.scf/.ztr` contig assembly with circular closure, conflict detection, reference verification, and optional feature transfer/save. |
| `verify_whole_plasmid` | Plasmidsaurus rotated/RC consensus FASTA and raw Nanopore FASTQ pileup verification with depth stats. |
| `crispr_design_guides` | DNA-targeting (SpCas9, SaCas9, Cas12a, SpRY, xCas9) & RNA-targeting Cas13 (`RfxCas13d`/CasRx, `LwaCas13a`, `PspCas13b`) guide ranking, base-editing windows, cloning oligos, and IVT crRNA. |
| `crispr_design_prime_editing` | Ranked Prime Editing pegRNAs with $T_m$-matched PBS, RT template, optional `tevopreQ1`/`mpknot` epegRNA motif, PE3 ngRNA, and `BsaI` cloning oligos. |
| `codon_optimize` | Multi-organism (`ecoli`, `human`, `mouse`, `yeast`, `cho`, `insect`) optimization avoiding forbidden sites with 100% protein identity. |
| `construct_diff` | Circular-origin-aligned DNA, CDS amino acid, feature, and primer semantic diff. |
| `vault_migrate_import` | Batch import legacy SnapGene, Benchling, ApE, or Geneious files/ZIPs into the active vault. |

### LIMS Registry, Spatial Inventory & Lab Automation (4 tools)
| Tool | Purpose |
| :--- | :--- |
| `lims_registry_search` | Search registered plasmids (`PLM`), oligos (`OLG`), strains (`STR`), cell lines (`CLN`), and samples (`SMP`) in the local-first LIMS database. |
| `lims_registry_register` | Register a vault construct into pStash LIMS with canonical circular-rotation-invariant sequence deduplication. |
| `lims_inventory_locate` | Query freezers, racks, 9×9 cryo boxes, 96/384-well plates, sample containers, and low-stock volume alerts. |
| `lims_export_worklist` | Export Beckman Echo CSV (2.5 nL quantized), Opentrons OT-2/Flex Python API v2 scripts, Hamilton/Tecan CSV, or Zebra ZPL II thermal barcode labels. |

### Live UI Bridge, Bio-Compiler & Workspace Integrations (9 tools)
| Tool | Purpose |
| :--- | :--- |
| `ui_get_active_context` | Query the running pStash Desktop canvas for active construct, highlighted nt/AA range, overlapping features, diagnostics, and pending Bio-Proposals. |
| `ui_focus_range` | Navigate the live pStash Desktop canvas to a construct and 0-indexed nucleotide range, switching view mode or inspector tab. |
| `ui_add_callout` | Place an interactive visual callout pin on the live pStash Desktop canvas highlighting a nucleotide range with explanation and severity. |
| `construct_diagnose` | Deterministic Bio-Compiler diagnostics: CDS frameshifts, premature stop codons, internal Type IIS sites, GC traps, unannotated constructs, and exact circular duplicates. |
| `construct_propose_edit` | Verify a sequence edit via the deterministic Bio-Compiler and send a reviewable Bio-Diff Proposal to pStash Desktop instead of overwriting disk silently. |
| `cloning_compose_plan` | End-to-end natural-language cloning plan (Golden Gate, Gibson, Restriction, TOPO) with tag fusion, domestication, freezer oligo deduplication, diagnostic gel, and Bio-Compiler checks. |
| `notion_sync` | Push constructs or ELN Markdown notes to Notion pages/databases, search shared targets, or pull Notion lab notes with automatic DNA/primer/Addgene extraction. |
| `notion_sync_database` | Two-way sync between local vault constructs and a typed Notion plasmid database (dry-run diff, conflict policies, schema provisioning). |
| `google_workspace_sync` | Upload/list constructs in Google Drive, create/append Plasmid & Oligo Google Sheets, create/pull Google Docs protocols, or generate Google Slides summary decks. |

### Public Bio-DBs, Local BLAST, Synthesis, RNA Folding & Plate Assays (5 tools)
| Tool | Purpose |
| :--- | :--- |
| `db_fetch_public_sequence` | Fetch annotated sequences from Addgene (`#ID`), NCBI GenBank/RefSeq, UniProt, Ensembl (exon/intron/CDS), or iGEM Registry into the vault. |
| `sequence_blast_local` | Fast circular-aware local seed-and-extend BLAST across all vault constructs with bit-scores, E-values, % identity, and gapped HSP alignments. |
| `construct_synthesis_screen` | Manufacturability screening (repeats, homopolymers, extreme GC windows, terminal hairpins, forbidden Type IIS sites) with 0–100 complexity score and vendor verdicts. |
| `rna_fold_mfe` | Turner nearest-neighbor minimum free energy (MFE) RNA secondary structure, dot-bracket notation, and base pairs for sgRNAs, pegRNAs, shRNAs, riboswitches, or 5'-UTRs. |
| `assay_analyze_plate` | Parse 96/384-well plate matrices and run deterministic Livak $2^{-\Delta\Delta C_t}$ qPCR, 4-Parameter Logistic $\text{IC}_{50}/\text{EC}_{50}$ regression, or $\text{OD}_{600}$ doubling-time analysis. |

### MCP Resources (4) & Prompts (3)
- **Resources:**
  - `pstash://vault/constructs` — Live JSON index of all constructs in the vault.
  - `pstash://vault/oligos` — Saved vault oligo/primer library.
  - `pstash://vault/preferences` — Active vault preferences, custom feature count, and enzyme sets.
  - `pstash://ui/active-context` — Real-time snapshot of the open pStash Desktop canvas (active construct, highlighted nt/AA range, overlapping features, diagnostics summary, and pending Bio-Proposals).
- **Prompts:**
  - `design_golden_gate_cloning` — Guided Golden Gate + domestication + digest-verification workflow.
  - `verify_sequencing_run` — Guided Sanger `.ab1` or Nanopore verification + plain-English reporting workflow.
  - `design_experiment_and_orders` — Plan a multi-construct experiment and its IDT/Twist upload files with every number computed by a tool, vault and freezer reuse, and an offline limits check.

---

## 6. Live Canvas WebSocket Bridge (`ws://127.0.0.1:47821`)

When pStash Desktop is open, it runs a local-only WebSocket server on `ws://127.0.0.1:47821`. Both `pstash-mcp` and `pstash ... --sync` emit non-blocking JSON sync events so scientists can watch AI-designed plasmids appear live on the circular plasmid map:

| Event Type | Trigger |
| :--- | :--- |
| `construct.created` | `construct_create`, `clone_*`, `mutagenesis_design`, `sequence_domesticate` |
| `construct.updated` | `construct_edit_sequence`, `construct_auto_annotate`, `codon_optimize` |
| `construct.opened` | `pstash open <file>` (focuses/opens the file in Desktop) |
| `verification.completed` | `verify_sanger_ab1`, `verify_whole_plasmid`, `assemble_sanger_contig`, `pstash verify --sync`, `pstash contig --sync` |
| `migration.completed` | `vault_migrate_import`, `pstash migrate --sync` |

### Vault Containment & Environment Variables
- **Strict vault containment (default):** By default, `pstash-mcp` restricts all reads, exports, traces, sequencing reads, and migrations to `--vault` (blocking path traversal and symlink escapes). Pass `--allow-external-paths` only if you explicitly want MCP tools to access files outside the vault.
- `PSTASH_VAULT`: Default vault directory for `pstash-mcp` and `pstash install-agent` when `--vault` is omitted.
- `PSTASH_MCP_TOKEN`: Bearer token for Streamable HTTP MCP (`pstash mcp --http` / `pstash-mcp --http`).
- `PSTASH_WS_URL`: Override desktop bridge address (default: `ws://127.0.0.1:47821`).
- `PSTASH_DISABLE_SYNC=1`: Disable WebSocket emission completely (e.g., in headless CI pipelines).

> **Zero-Overhead Guarantee:** If pStash Desktop is closed, WebSocket connection attempts time out in ≤250 ms and fail silently—CLI and MCP tool calls never block or throw errors.
