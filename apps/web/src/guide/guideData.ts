export type GuideCalloutTone = "tip" | "note" | "warning" | "security";

export interface GuideStepItem {
  title: string;
  body: string;
  code?: string;
}

export interface GuideCardItem {
  title: string;
  badge?: string;
  subtitle?: string;
  points: string[];
}

export interface GuideShortcutGroup {
  title: string;
  items: Array<{ keys: string; desc: string }>;
}

export type GuideBlock =
  | { type: "paragraph"; text: string }
  | { type: "bullets"; items: string[] }
  | { type: "steps"; items: GuideStepItem[] }
  | { type: "code"; title?: string; lang?: string; code: string }
  | { type: "callout"; tone: GuideCalloutTone; title: string; text: string }
  | { type: "table"; headers: string[]; rows: string[][] }
  | { type: "cards"; columns?: 2 | 3; items: GuideCardItem[] }
  | {
      type: "figure";
      src: string;
      lightSrc?: string;
      alt: string;
      caption: string;
    }
  | { type: "shortcuts"; groups: GuideShortcutGroup[] };

export interface GuideSection {
  id: string;
  title: string;
  blocks: GuideBlock[];
}

export interface GuideChapter {
  id: string;
  number: string;
  title: string;
  shortTitle: string;
  subtitle: string;
  readTime: string;
  badge: string;
  keywords: string[];
  sections: GuideSection[];
}

export const PSTASH_GUIDE_VERSION = "0.2.5";

export const GUIDE_CHAPTERS: GuideChapter[] = [
  {
    id: "quickstart",
    number: "01",
    title: "5-Minute Quickstart",
    shortTitle: "Quickstart",
    subtitle:
      "Launch pStash on Web or Desktop, inspect your first plasmid, edit safely, and connect a local vault folder.",
    readTime: "4 min",
    badge: "Start here",
    keywords: [
      "install",
      "macos",
      "gatekeeper",
      "xattr",
      "windows",
      "linux",
      "appimage",
      "deb",
      "web workbench",
      "starter",
      "puc19",
      "pet28a",
      "px330",
      "selection hud",
      "direct edit",
      "vault",
      "first launch",
    ],
    sections: [
      {
        id: "choose-web-or-desktop",
        title: "Web Workbench vs. Desktop App",
        blocks: [
          {
            type: "paragraph",
            text: "pStash runs the exact same TypeScript bioinformatics engine (`@pstash/bio-core`) in both your browser and the native Tauri desktop app. Your sequences stay on your machine in either mode — no account, subscription, or cloud upload is required.",
          },
          {
            type: "table",
            headers: ["Capability", "Web Workbench (Zero Install)", "Desktop App (macOS / Win / Linux)"],
            rows: [
              [
                "Circular & linear maps, cloning wizards, gels, CRISPR, verification",
                "100% local in browser (IndexedDB / local storage)",
                "100% local native app",
              ],
              [
                "Plain-file lab vault folders (`.dna`, `.gb`, `.pstash.json`)",
                "Drag-and-drop import & export",
                "Direct read/write on disk + OS file associations",
              ],
              [
                "Live AI Agent Canvas Bridge (`ws://127.0.0.1:47821`)",
                "Manual import / Bio Console",
                "Real-time live canvas sync with `pstash` CLI & `pstash-mcp`",
              ],
              [
                "Local SnapGene / ApE / Geneious auto-detection",
                "Drag-and-drop files or ZIP exports",
                "1-click read-only OS path detection",
              ],
            ],
          },
          {
            type: "callout",
            tone: "note",
            title: "macOS Gatekeeper & Linux first launch",
            text: "Open-source desktop builds are currently unsigned. After dragging `pStash.app` to `/Applications`, clear the macOS quarantine flag once if Gatekeeper warns that the app cannot be opened. On Linux, mark the `.AppImage` executable or install the `.deb` package.",
          },
          {
            type: "code",
            title: "First-launch shell commands (macOS & Linux)",
            lang: "bash",
            code: `# macOS (run once after dragging pStash.app to /Applications)
xattr -cr /Applications/pStash.app

# Linux (.AppImage)
chmod +x pStash_*.AppImage && ./pStash_*.AppImage

# Linux (.deb on Debian/Ubuntu)
sudo apt install ./pStash_*.deb`,
          },
        ],
      },
      {
        id: "anatomy-of-workbench",
        title: "Anatomy of the Workbench",
        blocks: [
          {
            type: "paragraph",
            text: "pStash ships with three starter constructs (`pET28a-eGFP`, `pUC19`, and `pX330-Cas9`) so you can test maps, digests, cloning, and verification immediately without hunting for sample files.",
          },
          {
            type: "figure",
            src: "workbench-dark.webp",
            lightSrc: "workbench-light.webp",
            alt: "pStash Split Workbench showing circular map of pET28a-eGFP, synchronized sequence viewer, vault sidebar, and features inspector",
            caption:
              "Synchronized Split View (Obsidian Dark & Lab Paper Light): Left Vault Explorer, center Circular/Linear Map + Sequence Canvas, and Right Inspector Panel.",
          },
          {
            type: "steps",
            items: [
              {
                title: "Click or drag any region on the map or sequence",
                body: "The bottom **Selection HUD** instantly reports exact 1-based coordinates, length, GC%, **Q5/Phusion/Taq** nearest-neighbor Tm, and live amino-acid translation. Use `Shift+←` / `Shift+→` to nudge endpoints by 1 bp.",
              },
              {
                title: "Switch views without losing context",
                body: "Press `⌘\\` (or `Ctrl+\\`) to toggle Split View, `Alt+Shift+1/2/3` for Map-Only / Split / Sequence-Only, and `⌘⇧N` for the full-canvas **Split ELN Notebook**.",
              },
              {
                title: "Edit safely with Locked-by-Default Direct Edit",
                body: "Constructs open read-only by default to prevent accidental keystrokes from breaking a reading frame. Press `⌘E` (`Ctrl+E`) to toggle **Direct Edit** mode, where feature-preserving copy/paste (`⌘C` / `⌘V`), paste reverse-complement (`⌘⇧V`), and CDS frameshift guardrails keep annotations intact.",
              },
              {
                title: "Jump anywhere via Command Palette & Find",
                body: "Press `⌘K` to search constructs, features, enzymes, cloning wizards, or fetch directly from Addgene/NCBI. Press `⌘F` for inline DNA/IUPAC/RevComp search (with 0–3 mismatch tolerance) or exact bp jump.",
              },
            ],
          },
        ],
      },
      {
        id: "open-your-vault",
        title: "Organizing a Plain-File Lab Vault",
        blocks: [
          {
            type: "paragraph",
            text: "In pStash Desktop, click **File → Open Vault Folder** to point pStash at any local folder (including a Git repository or synced lab drive). Every construct stays a standard plain file on disk (`.pstash.json`, `.dna`, `.gb`, `.md`) — never locked inside an opaque database.",
          },
          {
            type: "callout",
            tone: "tip",
            title: "Use Git with binary SnapGene .dna files",
            text: "Run `pstash git-init --dir ~/LabVault` once in your vault repository. `git diff` and `git log -p` will then show human-readable feature, coordinate, and sequence diffs even across binary `.dna`, `.rna`, and `.prot` commits.",
          },
        ],
      },
    ],
  },
  {
    id: "formats-migration",
    number: "02",
    title: "File Formats & Lab Migration",
    shortTitle: "Formats & Migration",
    subtitle:
      "Lossless SnapGene, GenBank, ApE, and Geneious compatibility plus 1-click migration of custom features, enzyme sets, oligos, and Benchling ELN notes.",
    readTime: "5 min",
    badge: "25+ formats",
    keywords: [
      "snapgene",
      "dna",
      "rna",
      "prot",
      "ftrs",
      "benchling",
      "ape",
      "geneious",
      "genbank",
      "gb",
      "fasta",
      "embl",
      "gff3",
      "ab1",
      "scf",
      "ztr",
      "fastq",
      "xdna",
      "vector nti",
      "sbol",
      "migrate",
      "tlv",
      "roundtrip",
      "git-init",
    ],
    sections: [
      {
        id: "format-compatibility",
        title: "25+ Supported Molecular Biology Formats",
        blocks: [
          {
            type: "paragraph",
            text: "Drag any sequence, trace, alignment, or archive straight onto the pStash window. Format detection inspects binary magic bytes and headers first — never relying on file extensions alone.",
          },
          {
            type: "cards",
            columns: 2,
            items: [
              {
                title: "Tier 1 — Lossless Read & Write",
                badge: "Round-trip safe",
                subtitle: "Collaborate freely with SnapGene, ApE & GenBank labs",
                points: [
                  "**pStash Native (`.pstash.json`)** — canonical Git-friendly JSON with features, primers, History DAG, alignments & CRISPR guides.",
                  "**SnapGene Binary (`.dna`, `.rna`, `.prot`, `.ftrs`)** — full TLV parser/writer preserving unknown blocks (`0x0B` ancestor blobs, `0x0D` enzyme visibility, `0x12` traces, `0x14` custom colors) byte-for-byte.",
                  "**GenBank & ApE (`.gb`, `.gbk`, `.ape`)** — multi-record files, origin-wrapping `join()`/`complement()`, plus `/ApEinfo_fwdcolor` & Tk/hex colors.",
                  "**FASTA, EMBL/ENA, GFF3 & CSV/TSV Tables** — oligo sheets, feature libraries, and registry inventory tables.",
                ],
              },
              {
                title: "Tier 2 — Full Read & Import",
                badge: "Traces & archives",
                subtitle: "Sequencing chromatograms, NGS & legacy lab archives",
                points: [
                  "**Sanger Traces (`.ab1`, `.abi`, `.fsa`, `.scf` v2/v3, `.ztr` v1.2)** — 4-dye peak traces, Phred quality scores, and sample metadata.",
                  "**Nanopore & Illumina Reads (`.fastq`, `.fq`, `.fastq.gz`)** — pure-TS gzip inflate with Phred+33/64 decoding.",
                  "**Archives & Legacy Tools** — Benchling Export `.zip`, Geneious Prime `.geneious`, DNA Strider / SerialCloner `.xdna`, Vector NTI `.ma4`/`.pa4`, SBOL 2/3, UniProt, GCG & Clustal `.aln`.",
                  "**Tier 3 Guided Detection** — CLC (`.clc`), Lasergene (`.sbd`), Clone Manager (`.cx5`), and MacVector (`.mv`) trigger exact export instructions.",
                ],
              },
            ],
          },
        ],
      },
      {
        id: "gui-migration-wizard",
        title: "3-Step GUI Migration Wizard",
        blocks: [
          {
            type: "paragraph",
            text: "Labs stay locked into legacy tools because of years of custom features, freezer enzyme sets, primer tables, and notebook entries. Open **Settings → Migrate Library…** (or click **Migrate from SnapGene / Benchling** in the Vault Explorer) to bring everything over in under two minutes.",
          },
          {
            type: "steps",
            items: [
              {
                title: "1. Source & Files",
                body: "Choose **Auto-Detect**, **SnapGene**, **Benchling**, **ApE**, or **Geneious Prime**. On Desktop, click **Auto-Detect Installed Paths** (read-only) or drop folders, `.zip` exports, `.ftrs`, `.ini`, and `.geneious` archives onto the dropzone.",
              },
              {
                title: "2. Dry-Run Preview & Conflict Policy",
                body: "Inspect exact counts of constructs, custom features, enzyme sets, oligos, CRISPR guides, and notes before a single file is written. Pick `skip` (idempotent), `rename` (keep both), or `overwrite`, and optionally copy the equivalent `pstash migrate` CLI command.",
              },
              {
                title: "3. Commit Migration",
                body: "Click **Commit Migration**. Imported custom features immediately power **Auto-Annotate**, enzyme sets validate against REBASE, and Benchling HTML notebook entries convert to Markdown with live `[[@PlasmidName]]` links.",
              },
            ],
          },
        ],
      },
      {
        id: "platform-migration-playbooks",
        title: "Migration Playbooks & CLI Batch Import",
        blocks: [
          {
            type: "table",
            headers: ["Legacy Tool", "What to Export / Point At", "What pStash Imports Automatically"],
            rows: [
              [
                "**SnapGene**",
                "Auto-detected `SnapGene.ini` / `.plist` + `customCommonFeatures.ftrs` + your `.dna` folders",
                "Plasmids, custom auto-annotate motifs, enzyme sets, display/methylation prefs, embedded primers",
              ],
              [
                "**Benchling**",
                "Bulk Export GenBank `.zip`, Feature Library `.csv`, Oligos/Registry/CRISPR `.csv`, Notebook HTML `.zip`",
                "Constructs, inventory metadata, feature libraries, oligos, CRISPR guides, Markdown ELN notes with `[[@Plasmid]]` links",
              ],
              [
                "**ApE**",
                "Auto-detected `Default_Features.txt`, `Default_Enzymes.txt` + `.ape` / `.gb` folders",
                "Plasmids, ApE feature libraries (handling column-order variants & Tk colors), enzyme groups",
              ],
              [
                "**Geneious Prime**",
                "Export Documents → `.geneious` archive (or `.gb` + primer `.csv`)",
                "Folder tree, sequences, colored annotations, primers with 5' extensions",
              ],
            ],
          },
          {
            type: "code",
            title: "Scriptable lab migration with pstash migrate",
            lang: "bash",
            code: `# Preview SnapGene auto-detection without writing anything
pstash migrate --from snapgene --auto-detect --dry-run

# Import SnapGene setup + collection folder and refresh open Desktop window
pstash migrate --from snapgene --auto-detect ~/Lab/SnapGeneCollection \\
  --vault ~/LabVault --extract-primers --keep-original --sync

# Import Benchling ZIPs + CSV tables idempotently (safe to re-run)
pstash migrate --from benchling ~/Downloads/benchling-sequences.zip \\
  ~/Downloads/benchling-features.csv ~/Downloads/benchling-notebook.zip \\
  --vault ~/LabVault --conflict skip --sync`,
          },
        ],
      },
    ],
  },
  {
    id: "cloning-studio",
    number: "03",
    title: "In-Silico Cloning, Primers & Gels",
    shortTitle: "Cloning & Gels",
    subtitle:
      "Design Golden Gate, Gibson/HiFi, Restriction, PCR/SDM, Combinatorial 96-well, Gateway, and TOPO assemblies with live thermodynamics and virtual gels.",
    readTime: "6 min",
    badge: "7 cloning methods",
    keywords: [
      "cloning",
      "golden gate",
      "bsai",
      "bsmbi",
      "bbsi",
      "esp3i",
      "sapi",
      "paqci",
      "domesticate",
      "domestication",
      "gibson",
      "hifi",
      "nebuilder",
      "restriction",
      "ligation",
      "rebase",
      "methylation",
      "dam",
      "dcm",
      "cpg",
      "pcr",
      "sdm",
      "mutagenesis",
      "q5",
      "phusion",
      "taq",
      "combinatorial",
      "gateway",
      "topo",
      "gel",
      "agarose",
      "ferguson",
      "history dag",
    ],
    sections: [
      {
        id: "seven-cloning-methods",
        title: "All 7 Cloning Studio Workflows",
        blocks: [
          {
            type: "paragraph",
            text: "Click **Clone** in the top Title Bar (or select a region and click **SDM** in the Selection HUD) to open the **In-Silico Cloning & Assembly Studio**. Every assembly computes tailed primers, validates junctions, records a provenance **Cloning History DAG**, and generates a reproducible CLI command + bench protocol.",
          },
          {
            type: "table",
            headers: ["Studio Tab", "Best For", "Built-In Safeguards & Outputs"],
            rows: [
              [
                "**Golden Gate**",
                "Scarless multi-part Type IIS assembly (`BsaI`, `BsmBI`, `BbsI`, `Esp3I`, `SapI`, `PaqCI`)",
                "Empirical T4 ligase overhang fidelity matrix, 1-click overhang optimization, and **silent CDS domestication** asserting 100% protein identity",
              ],
              [
                "**Gibson / HiFi**",
                "2- to 10-part seamless isothermal assembly (NEBuilder HiFi / Gibson)",
                "Overlap Tm tuning (SantaLucia + Owczarzy), junction hairpin/dimer checks, and tailed amplification primers",
              ],
              [
                "**Restriction**",
                "Classic sticky-end or blunt vector + insert cloning across **541 REBASE enzymes**",
                "Overhang compatibility check, buffer compatibility, and Dam/Dcm/CpG methylation-block warnings",
              ],
              [
                "**PCR & SDM**",
                "Amplicon simulation & codon-aware point/insertion/deletion mutagenesis (e.g. `eGFP Y66H`)",
                "NEB Q5 back-to-back exponential SDM or QuikChange overlapping primers with organism-appropriate codon selection",
              ],
              [
                "**Combinatorial Batch**",
                "Multi-slot promoter × gene × tag libraries (e.g. 4 × 4 or 96-well plates)",
                "Cartesian product generation, oligo deduplication across wells, and 96-well IDT plate (`A1`–`H12`) export",
              ],
              [
                "**Gateway**",
                "BP Clonase (`attB × attP → attL`) and LR / MultiSite LR (`attL × attR → attB`)",
                "`ccdB` counter-selection checks and automatic `attB`-tailed primer design",
              ],
              [
                "**TOPO / TA**",
                "Rapid PCR cloning (TOPO TA, Zero Blunt TOPO, Directional `5'-CACC` TOPO)",
                "Automatic forward vs. reverse orientation diagnostic digest ranking",
              ],
            ],
          },
          {
            type: "callout",
            tone: "tip",
            title: "1-Click Silent Domestication from the Bio-Linter bar",
            text: "Whenever the active construct has an internal `BsaI` or `BsmBI` site inside a CDS, pStash's **Bio-Linter** banner flags it right under the tab bar. Click **Domesticate silently** to swap a synonymous codon for your target host (`ecoli`, `human`, `mouse`, `yeast`, `cho`, `insect`) while guaranteeing identical amino-acid translation.",
          },
        ],
      },
      {
        id: "thermodynamics-primers",
        title: "Primer Design & Polymerase-Calibrated Thermodynamics",
        blocks: [
          {
            type: "paragraph",
            text: "Both the Selection HUD and the **Primers** inspector run nearest-neighbor **SantaLucia + Owczarzy** salt-corrected thermodynamics calibrated to your chosen polymerase (**NEB Q5**, **Phusion**, or **Taq** in Settings). Every primer pair is screened for GC clamp, 3' self-complementarity, hairpin ΔG, hetero-dimers, and off-target binding on circular templates.",
          },
          {
            type: "code",
            title: "Design primers, domesticate, and run Golden Gate from the CLI",
            lang: "bash",
            code: `# Silent BsaI domestication keeping 100% protein identity
pstash domesticate insert.gb -e BsaI --organism ecoli -o insert_dom.pstash.json --json

# Multi-part Golden Gate with IDT CSV + NEB bench protocol + live Desktop sync
pstash clone goldengate pUC19.dna prom.gb insert_dom.pstash.json -e BsaI \\
  -o assembled.dna --primers-csv idt_primers.csv --protocol bench.md --sync --json

# Codon-aware Q5 site-directed mutagenesis (eGFP -> eBFP Y66H)
pstash clone sdm pET28a-eGFP.dna --feature eGFP --mutation Y66H -o pET28a-eBFP.dna --json`,
          },
        ],
      },
      {
        id: "virtual-agarose-gel",
        title: "Virtual Agarose Gel & Wet-Lab Photo Overlay",
        blocks: [
          {
            type: "paragraph",
            text: "Open the **Gel** tab in the Right Inspector to run multi-lane restriction digests using a **Ferguson-plot** mobility model (`0.5%–3.0%` agarose, NEB 1 kb Plus and commercial ladders, supercoiled/nicked conformations, and SYBR Safe / EtBr / Cyan-Amber stain presets).",
          },
          {
            type: "figure",
            src: "agarose-gel.webp",
            alt: "pStash Virtual Agarose Gel panel showing multi-lane EcoRI/PvuII digest bands against a 1 kb Plus DNA ladder",
            caption:
              "Virtual Agarose Gel with clickable band inspector, SVG/PNG export, and direct PNG/JPG bench gel photo overlay.",
          },
          {
            type: "bullets",
            items: [
              "**Click any band** on the gel to highlight the exact fragment coordinates and flanking restriction sites on the plasmid map.",
              "**Overlay your real bench photo:** Click **Load PNG/JPG** in the Wet-Lab Gel Photo Overlay section to line up your real gel image directly over the predicted virtual ladder.",
              "**Export figures:** Save crisp vector **SVG** or raster **PNG** gel plates for lab notebooks and manuscripts.",
            ],
          },
        ],
      },
    ],
  },
  {
    id: "verification-crispr",
    number: "04",
    title: "Sequencing Verification, CRISPR & Bio-Studios",
    shortTitle: "Verify, CRISPR & Studios",
    subtitle:
      "Drag in Sanger .ab1 or Plasmidsaurus Nanopore runs, design DNA/RNA CRISPR guides, optimize codons, and use Wave 1 & 2 wet-lab analysis studios.",
    readTime: "6 min",
    badge: "QC & design",
    keywords: [
      "sanger",
      "ab1",
      "scf",
      "ztr",
      "chromatogram",
      "contig",
      "nanopore",
      "plasmidsaurus",
      "fastq",
      "verify",
      "variant",
      "missense",
      "frameshift",
      "crispr",
      "spcas9",
      "cas12a",
      "cas13",
      "hdr",
      "ssodn",
      "dsdna",
      "pam blocking",
      "rflp",
      "richardson",
      "base editing",
      "istop",
      "be4max",
      "ye1-be4max",
      "abe8e",
      "spg",
      "spry",
      "bystander",
      "prime editing",
      "epegrna",
      "doench",
      "off-target",
      "codon",
      "synthesis",
      "blast",
      "msa",
      "phylogeny",
      "antibody",
      "viral",
      "rna fold",
      "ice",
      "qpcr",
      "lamp",
      "ic50",
    ],
    sections: [
      {
        id: "sanger-nanopore-verification",
        title: "Sanger .ab1 & Whole-Plasmid Nanopore Verification",
        blocks: [
          {
            type: "paragraph",
            text: "Drag one or more Sanger traces (`.ab1`, `.scf`, `.ztr`) or whole-plasmid sequencing files (Plasmidsaurus consensus `.fasta` or raw Nanopore `.fastq`/`.fastq.gz`) straight onto an open plasmid. pStash automatically trims low-quality ends (Mott algorithm), handles circular rotation and reverse-complement orientation, and classifies every SNP or indel inside coding features (**silent**, **missense**, **nonsense**, or **frameshift**).",
          },
          {
            type: "figure",
            src: "verification-gel.webp",
            alt: "pStash Sanger .ab1 verification showing aligned trace, Y67H missense call in eGFP, and interactive 4-dye chromatogram peaks",
            caption:
              "Drop `.ab1` traces onto any plasmid to inspect aligned mismatches, CDS amino-acid impact (e.g. `Y67H` missense), and 4-channel chromatograms.",
          },
          {
            type: "bullets",
            items: [
              "**Interactive Chromatogram Inspector:** Click any row in the **Variant Impact Table** to jump the trace viewer and sequence canvas directly to the mismatch peak.",
              "**De Novo & Reference-Guided Sanger Contigs:** Drop overlapping forward/reverse `.ab1` reads in **Contig** sub-mode (or run `pstash contig`) to assemble a circular consensus and flag trace conflicts.",
              "**CI-Grade Verification Exit Codes:** `pstash verify expected.dna clone1_fwd.ab1 clone1_rev.ab1 --json` exits `0` on a clean pass and `1` on any mismatch, making batch colony screening effortless.",
            ],
          },
        ],
      },
      {
        id: "crispr-codon-synthesis",
        title: "CRISPR gRNAs, HDR Donors, Base Editing & Codon Optimization",
        blocks: [
          {
            type: "paragraph",
            text: "Open the **CRISPR** tab in the Right Inspector to score guides across DNA nucleases (**SpCas9**, **SaCas9**, **Cas12a**, **SpRY**, **xCas9**) and RNA-targeting Cas13 (**RfxCas13d / CasRx**, **LwaCas13a**, **PspCas13b**), design **HDR donor templates** (`ssODN` / `dsDNA`), or run **Mutation-First Base Editing & iSTOP Knockout** alongside Doench RS2 on-target scores, MIT/CFD specificity, and ready-to-order cloning oligos.",
          },
          {
            type: "figure",
            src: "crispr-designer.webp",
            alt: "pStash CRISPR gRNA Designer showing SpCas9 guide ranking, Doench RS2 score, MIT/CFD specificity, off-targets, and cloning oligos",
            caption:
              "CRISPR Designer with Doench RS2 on-target ranking, local/whole-genome off-target screening, HDR donors, base-editing purity, and 1-click cloning oligo generation.",
          },
          {
            type: "bullets",
            items: [
              "**HDR Donor Designer (`pstash crispr-hdr` / `crispr_design_hdr`):** Generates asymmetric Richardson (`36 / 91 nt`) or symmetric `ssODN` donors and `dsDNA` homology arms for substitutions, insertions, deletions, or codon-aware AA mutations (`Y66H`) — complete with automatic **silent PAM/seed blocking** mutations to prevent Cas recutting, **RFLP** diagnostic screening sites, and flanking **genotyping PCR primers**.",
              "**Mutation-First Base Editing & iSTOP KO (`pstash crispr-base-edit` / `crispr_design_base_editing`):** Ranks CBE (`BE4max`, `YE1-BE4max`), ABE (`ABE8e`), `SaCas9` (`SaBE4`, `SaABE8e`), and PAM-relaxed `SpG`/`SpRY` guides for AA mutations, DNA substitutions, or **iSTOP** premature stop-codon knockouts, displaying a per-position **bystander purity strip** and recommending HDR/Prime Editing whenever a transversion is infeasible.",
              "**Whole-Genome Off-Target Index:** Pair the CRISPR panel with pStash's Rust 2-bit packed 4-mer seed-partition index (`packages/crispr-index` + `packages/genome-api`) for fast local whole-genome off-target screening.",
              "**Codon Optimization (`Codon` tab):** Optimize any CDS for `ecoli`, `human`, `mouse`, `yeast`, `cho`, or `insect` while avoiding forbidden restriction sites (`BsaI`, `BsmBI`, `EcoRI`, etc.) and asserting 100% amino-acid identity.",
              "**Synthesis QC (`Studios → Synthesis QC`):** Screen inserts for repeats, homopolymers, extreme GC windows, and terminal hairpins (`0–100` complexity score) with vendor manufacturability verdicts and automatic sequence fixes.",
            ],
          },
        ],
      },
      {
        id: "wave1-wave2-studios",
        title: "Integrated Bioinformatics & Wet-Lab Studios",
        blocks: [
          {
            type: "paragraph",
            text: "Click **Studios** in the Title Bar to access two curated suites of local bioinformatics tools powered by `@pstash/bio-core` — every tool comes with built-in demo datasets so you can test workflows immediately.",
          },
          {
            type: "cards",
            columns: 2,
            items: [
              {
                title: "Bio-Tools Studio (Wave 1)",
                badge: "5 workspaces",
                points: [
                  "**Public DBs:** Fetch annotated sequences from **Addgene** (`#ID`), **NCBI GenBank/RefSeq**, **UniProt**, **Ensembl** (exon/intron/CDS), and **iGEM Registry**.",
                  "**BLAST:** Instant circular-aware local seed-and-extend BLAST across your entire vault (plus optional NCBI remote BLAST).",
                  "**MSA & Tree:** Multiple sequence alignment canvas and neighbor-joining/UPGMA phylogenetic tree builder.",
                  "**Synthesis QC & Bench Calculators:** Gibson/Golden Gate molar mix calculator, ng/µL ↔ nM converter, oligo resuspension, serial dilution, and vendor sheets.",
                ],
              },
              {
                title: "Wet-Lab Bio-Studio (Wave 2)",
                badge: "5 workspaces",
                points: [
                  "**Cas13 & Prime Editing:** Ranked `epegRNA` design with Tm-matched PBS, RT template, `tevopreQ1`/`mpknot` motifs, PE3 `ngRNA`, and `BsaI` oligos.",
                  "**ICE & Amplicon NGS:** Deconvolve Sanger `.ab1` editing efficiency and quantify Amplicon NGS indels/HDR.",
                  "**qPCR & LAMP:** Primer/probe assay design and 6-primer LAMP assay generation.",
                  "**3D · Antibody · Viral · RNA & Plate Assays:** Interactive 3D protein viewer, VH/VL/VHH CDR & liability audit, viral vector audit, Turner MFE RNA arc folding, Livak `2^-ΔΔCt` qPCR, 4PL IC50, and OD600 doubling-time analysis.",
                ],
              },
            ],
          },
        ],
      },
    ],
  },
  {
    id: "orders-lims-eln",
    number: "05",
    title: "Order Planner, LIMS, ELN & Export",
    shortTitle: "Orders, LIMS & ELN",
    subtitle:
      "Turn multi-construct cloning plans into deduplicated IDT/Twist upload sheets, track cryo boxes & worklists in local LIMS, write linked ELN notes, and export publication figures.",
    readTime: "5 min",
    badge: "Bench to paper",
    keywords: [
      "order planner",
      "idt",
      "twist",
      "gblocks",
      "eblocks",
      "opools",
      "have_it",
      "reuse",
      "lims",
      "freezer",
      "cryo box",
      "96-well",
      "echo",
      "opentrons",
      "hamilton",
      "tecan",
      "zebra",
      "zpl",
      "eln",
      "lab notes",
      "wikilink",
      "svg",
      "pdf",
      "notion",
      "google drive",
      "sheets",
    ],
    sections: [
      {
        id: "order-planner",
        title: "Order Planner & Deduplicated Vendor Sheets",
        blocks: [
          {
            type: "paragraph",
            text: "Open **Order Planner** from the toolbar (or via the `order_plan_experiment` MCP tool) when planning a multi-construct cloning batch (`restriction_swap`, `gibson`, `golden_gate`, `pcr_amplicon`, `sdm`, `direct_fragment`, or `clonal_gene`).",
          },
          {
            type: "bullets",
            items: [
              "**Automatic Freezer & Vault Reuse:** Every required oligo and fragment is checked against your vault constructs, oligo library, and past order sheets. Exact matches are marked `HAVE_IT` (omitted from the order) and compatible oligos are flagged `REUSE_CANDIDATE`.",
              "**Offline Vendor Limits & Upload Sheets:** Generates fail-closed **IDT** (oligo tubes/plates, gBlocks, eBlocks, oPools) and **Twist** (gene fragments, clonal genes) upload spreadsheets with Twist published complexity/length screening — **100% offline** (no vendor API calls and no orders ever placed automatically).",
              "**Bundled ZIP Packet:** Download a single ZIP archive containing vendor CSV/TSV sheets, PCR & assembly tables, expected diagnostic gel patterns, and a printable bench checklist.",
            ],
          },
        ],
      },
      {
        id: "local-lims",
        title: "Local-First LIMS Registry & Automation Worklists",
        blocks: [
          {
            type: "paragraph",
            text: "Click **LIMS** in the Title Bar to manage physical lab inventory alongside your plasmid files — backed by a local-first database with zero monthly per-seat fees.",
          },
          {
            type: "table",
            headers: ["LIMS Module", "What It Tracks / Exports"],
            rows: [
              [
                "**Sequence Registry**",
                "Plasmids (`PLM`), Oligos (`OLG`), Strains (`STR`), Cell Lines (`CLN`), and Samples (`SMP`) with **canonical circular-rotation-invariant deduplication** so the same plasmid rotated to a different origin is never registered twice.",
              ],
              [
                "**Spatial Freezer Inventory**",
                "Freezers, racks, 9×9 cryo boxes, 96/384-well plates, well coordinates, volumes, and low-stock alerts.",
              ],
              [
                "**Liquid Handler & Label Export**",
                "Beckman **Echo** CSV (2.5 nL quantized), **Opentrons OT-2 / Flex** Python API v2 scripts, **Hamilton / Tecan** CSV worklists, and **Zebra ZPL II** thermal tube barcode labels.",
              ],
            ],
          },
        ],
      },
      {
        id: "eln-publication-sync",
        title: "Split ELN Lab Notes, Publication Maps & Workspace Sync",
        blocks: [
          {
            type: "cards",
            columns: 2,
            items: [
              {
                title: "Split ELN Notebook & Publication Export",
                badge: "Local Markdown + Vector",
                points: [
                  "Press `⌘⇧N` (`Ctrl+Shift+N`) for the full-canvas **Split Notebook** view (`notes/*.md`).",
                  "Type `[[@pET28a-eGFP]]` in any note to insert a live clickable wikilink that jumps directly to that plasmid.",
                  "Use **Export** to save publication-grade **Light or Dark SVG maps**, multi-page **Vector PDF 1.4** specification packets, or lossless `.dna` / `.gb` / `.ape` / `.fasta` files.",
                ],
              },
              {
                title: "Optional Notion & Google Workspace Sync",
                badge: "Opt-in only",
                points: [
                  "Two-way sync between local vault constructs and a typed **Notion** plasmid database (`notion_sync_database`) or push/pull ELN notes with automatic DNA/primer/Addgene extraction.",
                  "Export constructs, plasmid/oligo tables, protocols, and summary decks directly to **Google Drive, Sheets, Docs, and Slides** via the Bio-AI sidebar's Integrations tab.",
                  "Completely disabled when **Strict Offline Mode** is enabled.",
                ],
              },
            ],
          },
        ],
      },
    ],
  },
  {
    id: "ai-cli-mcp",
    number: "06",
    title: "AI Agents, CLI & 56-Tool MCP Server",
    shortTitle: "AI, CLI & MCP",
    subtitle:
      "Connect Claude Code, Claude Desktop/Cowork, Codex, Antigravity, or ChatGPT Work to pStash's deterministic Bio-Compiler, 56 MCP tools, and live canvas bridge.",
    readTime: "6 min",
    badge: "56 MCP tools",
    keywords: [
      "ai",
      "copilot",
      "bio-compiler",
      "proposal",
      "bio-diff",
      "mcp",
      "cli",
      "crispr_design_hdr",
      "crispr_design_base_editing",
      "crispr-hdr",
      "crispr-base-edit",
      "claude code",
      "claude desktop",
      "cowork",
      "codex",
      "antigravity",
      "chatgpt",
      "http",
      "websocket",
      "bridge",
      "install-agent",
      "init-agent",
      "bio console",
      "repl",
      "json",
    ],
    sections: [
      {
        id: "in-app-copilot-compiler",
        title: "In-App Bio-AI Copilot & Deterministic Bio-Compiler",
        blocks: [
          {
            type: "paragraph",
            text: "LLMs are strong at experimental strategy but unreliable at counting bases, reverse-complementing long sequences, or preserving reading frames. pStash pairs every AI workflow with its deterministic **Bio-Compiler** so every edit is verified mathematically before touching your plasmid.",
          },
          {
            type: "bullets",
            items: [
              "**Bio-AI Sidebar (`⌘I`) & Inline Edit (`⌘J`):** Chat with context of your active construct and highlighted range, run natural-language **Cloning Composer** plans, or drop messy lab files into **Wet-Lab Triage**.",
              "**Reviewable Bio-Diff Proposals:** AI edits (`construct_propose_edit`) run frameshift, premature-stop, protein-identity, and forbidden Type IIS checks, then open an interactive **Bio-Diff Proposal** drawer so you accept or reject before anything is saved to disk.",
              "**Bio Console REPL (`Ctrl+\``):** PyMOL-style built-in command console right inside pStash (`inspect`, `digest`, `annotate`, `domesticate`, `mutate`, `crispr`).",
            ],
          },
        ],
      },
      {
        id: "one-click-agent-install",
        title: "1-Click External Agent Setup (Claude, Codex, Antigravity, ChatGPT)",
        blocks: [
          {
            type: "paragraph",
            text: "Instead of hand-editing JSON or TOML config files, build the CLI/MCP packages once and run `pstash install-agent`. It merges non-destructively, creates `.bak` backups before writing, and is safe to re-run.",
          },
          {
            type: "code",
            title: "Build once and wire all local AI agents",
            lang: "bash",
            code: `# 1. Build & link CLI + 56-tool MCP server from the pStash repo
npm install && npm run build:mcp && npm run build:cli
npm link --workspace=@pstash/mcp-server && npm link --workspace=@pstash/cli

# 2. Register pStash in Claude Code, Claude Desktop/Cowork, Codex & Antigravity
pstash install-agent all --vault ~/LabVault

# Optional: generate compact SKILL.md + AGENTS.md cheat-sheets in your vault
pstash init-agent --dir ~/LabVault`,
          },
          {
            type: "table",
            headers: ["Agent / Platform", "Install Command", "Transport & Config Target"],
            rows: [
              ["**Claude Code**", "`pstash install-agent claude-code --vault ~/LabVault`", "STDIO MCP → `~/.claude.json`"],
              [
                "**Claude Desktop & Cowork**",
                "`pstash install-agent claude-desktop --vault ~/LabVault`",
                "STDIO MCP → `claude_desktop_config.json`",
              ],
              ["**OpenAI Codex**", "`pstash install-agent codex --vault ~/LabVault`", "STDIO MCP → `~/.codex/config.toml`"],
              [
                "**Antigravity**",
                "`pstash install-agent antigravity --vault ~/LabVault`",
                "STDIO MCP → `~/.gemini/antigravity/mcp_config.json`",
              ],
              [
                "**ChatGPT Work / Web Connectors**",
                "`pstash mcp --http --port 47822 --vault ~/LabVault --token \"$PSTASH_MCP_TOKEN\"`",
                "Streamable HTTP (`/mcp`, `/health`, `/openapi.json`) over `cloudflared` or `ngrok` HTTPS tunnel",
              ],
            ],
          },
        ],
      },
      {
        id: "live-bridge-and-56-tools",
        title: "Live Canvas Bridge & 56-Tool MCP Map",
        blocks: [
          {
            type: "paragraph",
            text: "When pStash Desktop is open, it listens locally on `ws://127.0.0.1:47821`. Any `pstash-mcp` call or `pstash ... --sync` command streams constructs, verification reports, visual canvas callouts (`ui_add_callout`), and Bio-Diff Proposals straight onto your open map. When Desktop is closed, sync times out silently in `≤250 ms` so headless CLI/CI pipelines never block.",
          },
          {
            type: "cards",
            columns: 2,
            items: [
              {
                title: "Core Cloning & Analysis (26 tools)",
                points: [
                  "**Vault & Export (7):** list, get, create, circular edit, motif search, SVG/format export, multi-page PDF.",
                  "**Annotation, Gel & Protein (8):** auto-annotate, 6-frame ORFs, REBASE sites, digests, Ferguson gels, protein/antibody analysis.",
                  "**Cloning & Thermo (11):** Golden Gate, Gibson, Restriction, Gateway, TOPO/TA, domesticate, PCR/primers, SDM, combinatorial batch, SantaLucia Tm.",
                ],
              },
              {
                title: "QC, Orders, LIMS & Live UI (30 tools)",
                points: [
                  "**Verification, CRISPR & Migration (10):** Sanger `.ab1`, Sanger contigs, Nanopore/Plasmidsaurus, Cas9/12a/13, HDR Donor Designer (`crispr_design_hdr`), Base Editing & iSTOP (`crispr_design_base_editing`), Prime Editing, codon-opt, semantic diff, vault migrate.",
                  "**Orders & LIMS (6):** IDT/Twist vendor sheets, full experiment order planning, LIMS registry, freezer/plate locate, Echo/Opentrons/ZPL worklists.",
                  "**Live UI, Bio-Compiler, DBs & Assays (14):** active canvas context, focus/callout, Bio-Compiler diagnose/propose, cloning composer, Notion/Google sync, public DB fetch, local BLAST, synthesis screen, RNA MFE, plate assays.",
                ],
              },
            ],
          },
          {
            type: "callout",
            tone: "security",
            title: "Vault containment by default",
            text: "`pstash-mcp` restricts all file reads, exports, sequencing traces, and migrations to `--vault` by default, blocking path traversal and symlink escapes. Never expose `--http` without `--token`.",
          },
        ],
      },
    ],
  },
  {
    id: "offline-validation",
    number: "07",
    title: "Offline Privacy & Scientific Validation",
    shortTitle: "Offline & Validation",
    subtitle:
      "How Strict Offline Mode protects sensitive constructs, and how pStash verifies bioinformatics accuracy against Biopython 1.85 and 600+ automated tests.",
    readTime: "4 min",
    badge: "0 divergences",
    keywords: [
      "offline",
      "strict offline",
      "privacy",
      "security",
      "local-first",
      "biopython",
      "oracle",
      "rebase",
      "validation",
      "self-test",
      "vitest",
      "corpus",
      "invariants",
      "airgap",
      "gxp",
    ],
    sections: [
      {
        id: "strict-offline-mode",
        title: "Strict Offline Mode & Security Boundaries",
        blocks: [
          {
            type: "paragraph",
            text: "Working on pre-publication therapeutic constructs, proprietary antibodies, or regulated assays? Open **Settings → General** and enable **Strict offline mode** before opening sensitive files. Desktop and Web remember this setting independently in local storage, and an **Offline** indicator appears in the toolbar while active.",
          },
          {
            type: "table",
            headers: ["What Strict Offline Mode Blocks", "What Continues Working 100% Locally"],
            rows: [
              [
                "All new integration requests (Notion, Google Drive/Sheets/Docs, local HTTP services)",
                "Circular & linear editing, Direct Edit, Undo/Redo, and local vault read/write",
              ],
              [
                "Remote database fetches & fallbacks (Addgene, NCBI, UniProt, Ensembl, iGEM, NCBI BLAST)",
                "All 7 Cloning Studio methods, Virtual Agarose Gels, Local Vault BLAST, MSA & Phylogeny",
              ],
              [
                "Automatic update checks, OAuth sign-in, external browser links & cloud sync",
                "Sanger `.ab1`/`.scf`/`.ztr` & Nanopore verification, CRISPR local/native indexes, Order Planner & LIMS",
              ],
              [
                "Real-time collaboration & the workbench's live WebSocket bridge client",
                "SVG / Vector PDF / `.dna` / `.gb` / `.pstash.json` exports, Guide Book, and Scientific Self-Test",
              ],
            ],
          },
          {
            type: "callout",
            tone: "warning",
            title: "Application preference vs. OS-level airgapping",
            text: "Strict offline mode is an application-level preference. Native requests already dispatched before enabling it may finish, and it does not stop the desktop loopback listener, standalone CLI/MCP processes, or third-party cloud folder sync (e.g. Dropbox/Drive Desktop). Use OS firewall or network controls when you require process-level isolation.",
          },
        ],
      },
      {
        id: "scientific-validation-benchmarks",
        title: "Biopython 1.85 Oracle & In-App Self-Test",
        blocks: [
          {
            type: "paragraph",
            text: "Every cloning simulation, codon translation, restriction cut, and trace alignment in pStash is continuously tested against reference bioinformatics implementations and open vendor test files.",
          },
          {
            type: "cards",
            columns: 3,
            items: [
              {
                title: "Biopython 1.85 Oracle",
                badge: "0 divergences",
                points: [
                  "**20,250** IUPAC codon translation checks (`3,375` codons × 6 NCBI genetic tables: `1, 2, 3, 4, 5, 11`).",
                  "**541** REBASE restriction enzymes audited directly against `Bio.Restriction`.",
                  "**1,500** seeded cloning, digest, serialization, and whole-plasmid verification cases (`scripts/biopython_diff_fuzz.py`).",
                ],
              },
              {
                title: "Vendor Corpus & CI",
                badge: "600+ tests",
                points: [
                  "**19** open-licensed Biopython vendor fixtures (`.dna`, `.gb`/`.gb.bgz`, `.embl`, `.xdna`/`.xprt`, `.ab1.gz`, `.gff`, `.fastq`, `.pro.gz`).",
                  "Pure-TS binary decoders for `.ab1`, Staden `.scf` v2/v3, and `.ztr` v1.2 chromatograms.",
                  "Automated Vitest & Playwright regression suites run on every commit.",
                ],
              },
              {
                title: "Live In-App Self-Test",
                badge: "12 invariants",
                points: [
                  "Open **? → Scientific Validation & Self-Test…** inside pStash anytime.",
                  "Runs `runScientificSelfTest()` locally in milliseconds with **zero network I/O**.",
                  "Verifies reverse-complement, circular wrap-around slicing, REBASE digests, translation, Tm, and lossless SnapGene roundtrip right on your hardware.",
                ],
              },
            ],
          },
        ],
      },
    ],
  },
  {
    id: "cheatsheet",
    number: "08",
    title: "Printable 1-Page Lab Cheat Sheet & Shortcuts",
    shortTitle: "Cheat Sheet",
    subtitle:
      "Every keyboard shortcut, canvas gesture, Bio Console verb, and CLI one-liner — formatted for clean 1-click Print / Save as PDF.",
    readTime: "2 min",
    badge: "Print / PDF",
    keywords: [
      "shortcuts",
      "keyboard",
      "hotkeys",
      "cheat sheet",
      "cheatsheet",
      "print",
      "pdf",
      "gestures",
      "bio console",
      "cli",
      "quick reference",
    ],
    sections: [
      {
        id: "keyboard-shortcuts-reference",
        title: "Keyboard Shortcuts & Canvas Gestures",
        blocks: [
          {
            type: "callout",
            tone: "tip",
            title: "Save a lab PDF copy in one click",
            text: "Use the **Print / Save PDF** button in the top bar while viewing this chapter to export a crisp black-on-white Lab Paper cheat sheet for your bench binder, Slack, or Notion SOP folder. On Windows/Linux, replace `⌘` with `Ctrl`.",
          },
          {
            type: "shortcuts",
            groups: [
              {
                title: "Navigation & Search",
                items: [
                  { keys: "⌘K", desc: "Command Palette (jump, actions, NCBI/Addgene)" },
                  { keys: "⌘F", desc: "Find DNA/IUPAC/RevComp (0–3 mismatches), bp goto, Feature" },
                  { keys: "⌘N", desc: "Create new construct" },
                  { keys: "⌘S", desc: "Save active construct to vault / workspace" },
                  { keys: "Ctrl+`", desc: "Toggle Bio Console REPL & Shell PTY" },
                  { keys: "?  or  ⌘/", desc: "Show Keyboard Shortcuts modal" },
                  { keys: "Esc", desc: "Close active modal / popover or clear selection" },
                ],
              },
              {
                title: "View, Layout & Bio-AI",
                items: [
                  { keys: "⌘\\", desc: "Toggle Split View (Map + Sequence)" },
                  { keys: "Alt+Shift+1 / 2 / 3", desc: "Map-Only / Split / Sequence-Only View" },
                  { keys: "⌘⇧N  or  Alt+Shift+4", desc: "Toggle Full-Canvas Split Notebook (ELN)" },
                  { keys: "⌘B  /  ⌘⇧B", desc: "Toggle Left Vault Sidebar / Right Inspector" },
                  { keys: "⌘I  /  ⌘J", desc: "Toggle Bio-AI Copilot Sidebar / Inline AI Edit" },
                  { keys: "⌘+  /  ⌘-  /  ⌘0", desc: "Increase, decrease, or reset UI text size" },
                ],
              },
              {
                title: "Editing & Selection",
                items: [
                  { keys: "⌘E", desc: "Toggle Direct Edit mode (Locked ↔ Editing)" },
                  { keys: "⌘A", desc: "Select entire active construct" },
                  { keys: "⌘C  /  Alt+Shift+C", desc: "Copy selection / Copy RevComp (feature-preserving)" },
                  { keys: "⌘X  /  ⌘V  /  ⌘⇧V", desc: "Cut / Paste / Paste RevComp (in Direct Edit)" },
                  { keys: "Shift+Click / Shift+←/→", desc: "Extend or nudge selection 1 bp (live Tm)" },
                  { keys: "⌘Z  /  ⌘⇧Z", desc: "Undo / Redo construct edit" },
                ],
              },
              {
                title: "Canvas Gestures & ELN",
                items: [
                  { keys: "Pinch / Scroll", desc: "Zoom circular plasmid map or scroll sequence" },
                  { keys: "Shift + Drag", desc: "Pan zoomed circular map" },
                  { keys: "+  /  -  /  0", desc: "Zoom in, zoom out, or reset focused Circular Map" },
                  { keys: "Double-click Tab", desc: "Rename construct inline" },
                  { keys: "Double-click Divider", desc: "Reset Map/Sequence or Sidebar width" },
                  { keys: "[[@PlasmidName]]", desc: "Insert clickable plasmid wikilink in Lab Notes" },
                ],
              },
            ],
          },
        ],
      },
      {
        id: "cli-quick-reference",
        title: "Essential CLI & Bio Console One-Liners",
        blocks: [
          {
            type: "code",
            title: "Daily pstash CLI commands (all support --json; add --sync to refresh Desktop)",
            lang: "bash",
            code: `# Inspect, convert, annotate & virtual agarose gel
pstash inspect pET28a-eGFP.dna --json
pstash convert pUC19.dna -o pUC19_map.svg --theme light
pstash annotate insert.fasta --save --json
pstash digest pUC19.dna -e EcoRI,HindIII --gel --agarose 1.2 --json

# Clone, domesticate, design primers & CRISPR guides
pstash domesticate insert.gb -e BsaI --organism ecoli -o insert_dom.pstash.json --json
pstash clone goldengate vector.dna insert_dom.pstash.json -e BsaI -o out.dna --primers-csv idt.csv --sync
pstash clone gibson vector.dna part1.gb part2.gb -o out.pstash.json --json
pstash clone sdm pET28a-eGFP.dna --feature eGFP --mutation Y66H -o pET28a-eBFP.dna --json
pstash crispr pET28a-eGFP.dna --cas SpCas9 --feature eGFP --top 10 --json
pstash crispr-hdr pET28a-eGFP.dna --feature eGFP --mutation Y66H --format ssODN --json
pstash crispr-base-edit pET28a-eGFP.dna --mode knockout_stop --feature eGFP --clean-only --json

# Verify Sanger .ab1 / Plasmidsaurus Nanopore & diff constructs
pstash verify pET28a-eBFP.dna clone1_fwd.ab1 clone1_rev.ab1 --json
pstash contig clone1_fwd.ab1 clone1_rev.ab1 --out assembled.pstash.json --json
pstash diff pET28a-eGFP.dna pET28a-eBFP.dna --json

# Lab setup: Git .dna diffs, legacy migration & AI agents
pstash git-init --dir ~/LabVault
pstash migrate --from snapgene --auto-detect --vault ~/LabVault --sync
pstash install-agent all --vault ~/LabVault`,
          },
        ],
      },
    ],
  },
];

export interface GuideSearchHit {
  chapterId: string;
  chapterNumber: string;
  chapterTitle: string;
  sectionId: string;
  sectionTitle: string;
  snippet: string;
  score: number;
}

function extractBlockPlainText(block: GuideBlock): string {
  switch (block.type) {
    case "paragraph":
      return block.text;
    case "bullets":
      return block.items.join(" ");
    case "steps":
      return block.items
        .map((s) => `${s.title} ${s.body} ${s.code ?? ""}`)
        .join(" ");
    case "code":
      return `${block.title ?? ""} ${block.code}`;
    case "callout":
      return `${block.title} ${block.text}`;
    case "table":
      return [block.headers.join(" "), ...block.rows.map((r) => r.join(" "))].join(" ");
    case "cards":
      return block.items
        .map((c) => `${c.title} ${c.badge ?? ""} ${c.subtitle ?? ""} ${c.points.join(" ")}`)
        .join(" ");
    case "figure":
      return `${block.alt} ${block.caption}`;
    case "shortcuts":
      return block.groups
        .map((g) => `${g.title} ${g.items.map((i) => `${i.keys} ${i.desc}`).join(" ")}`)
        .join(" ");
  }
}

function stripInlineMarkdown(text: string): string {
  return text.replace(/`([^`]+)`/g, "$1").replace(/\*\*([^*]+)\*\*/g, "$1");
}

function makeSnippet(plainText: string, tokens: string[]): string {
  const clean = stripInlineMarkdown(plainText).replace(/\s+/g, " ").trim();
  if (!clean) return "";
  const lower = clean.toLowerCase();
  let matchIdx = -1;
  for (const tok of tokens) {
    const idx = lower.indexOf(tok);
    if (idx !== -1 && (matchIdx === -1 || idx < matchIdx)) {
      matchIdx = idx;
    }
  }
  if (matchIdx === -1) {
    return clean.length > 130 ? `${clean.slice(0, 127)}…` : clean;
  }
  const start = Math.max(0, matchIdx - 38);
  const end = Math.min(clean.length, matchIdx + 95);
  const prefix = start > 0 ? "…" : "";
  const suffix = end < clean.length ? "…" : "";
  return `${prefix}${clean.slice(start, end)}${suffix}`;
}

export function searchGuide(rawQuery: string): GuideSearchHit[] {
  const normalized = rawQuery.trim().toLowerCase();
  if (!normalized) return [];
  const tokens = normalized.split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [];

  const hits: GuideSearchHit[] = [];

  for (const chapter of GUIDE_CHAPTERS) {
    const chapterMeta = `${chapter.title} ${chapter.shortTitle} ${chapter.subtitle} ${chapter.keywords.join(" ")}`.toLowerCase();

    for (const section of chapter.sections) {
      const sectionBody = section.blocks.map(extractBlockPlainText).join(" ");
      const sectionLower = `${section.title} ${sectionBody}`.toLowerCase();
      const combined = `${chapterMeta} ${sectionLower}`;

      if (!tokens.every((t) => combined.includes(t))) continue;

      let score = 0;
      const titleLower = section.title.toLowerCase();
      const chapTitleLower = chapter.title.toLowerCase();
      for (const tok of tokens) {
        if (titleLower.includes(tok)) score += 12;
        if (chapTitleLower.includes(tok)) score += 8;
        if (chapter.keywords.some((kw) => kw.toLowerCase().includes(tok))) score += 6;
        if (sectionLower.includes(tok)) score += 3;
      }

      hits.push({
        chapterId: chapter.id,
        chapterNumber: chapter.number,
        chapterTitle: chapter.shortTitle,
        sectionId: section.id,
        sectionTitle: section.title,
        snippet: makeSnippet(sectionBody || chapter.subtitle, tokens),
        score,
      });
    }
  }

  return hits.sort((a, b) => b.score - a.score).slice(0, 18);
}

export function getGuideChapter(id: string | null | undefined): GuideChapter {
  if (!id) return GUIDE_CHAPTERS[0];
  return (
    GUIDE_CHAPTERS.find((c) => c.id === id) ??
    GUIDE_CHAPTERS.find((c) => c.sections.some((s) => s.id === id)) ??
    GUIDE_CHAPTERS[0]
  );
}
