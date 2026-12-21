import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  ArrowLeftRight,
  ArrowRight,
  BookOpen,
  Compass,
  Copy,
  Dna,
  Download,
  FileSpreadsheet,
  FileUp,
  FlaskConical,
  GitMerge,
  Globe,
  Keyboard,
  Layers,
  Loader2,
  Moon,
  Plus,
  RefreshCw,
  RotateCw,
  Scissors,
  Search,
  Settings,
  Sparkles,
  Sun,
  Terminal,
  X,
} from "lucide-react";
import {
  type Construct,
  type CutSite,
  parseMultipleConstructs,
  searchWorkspace,
} from "@pstash/bio-core";
import { isStrictOffline, OFFLINE_MESSAGE } from "../../lib/offline";
import { useWorkbenchStore } from "../../store/workbench-store";
import { createIntegrationTransport } from "../../lib/ai-client";
import { runAutoAnnotateAsync } from "../../workers/useBioWorker";
import { formatShortcut, useModalFocusTrap } from "../common";

export interface CommandPaletteProps {
  activeConstruct: Construct | null;
  cutSites: CutSite[];
}

interface PaletteItem {
  id: string;
  group:
    | "Jump"
    | "Vault Search"
    | "Constructs"
    | "Features"
    | "Cut Sites"
    | "Actions"
    | "Fetch Online";
  title: string;
  subtitle?: string;
  shortcut?: string;
  icon: React.ReactNode;
  keywords: string;
  onSelect: () => void | Promise<void>;
}

function fuzzyMatch(query: string, text: string): number {
  if (!query) return 1;
  const q = query.toLowerCase().trim();
  const t = text.toLowerCase();
  if (t.includes(q)) return 100 - t.indexOf(q);
  let qi = 0;
  let score = 0;
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) {
      qi++;
      score += 2;
    }
  }
  return qi === q.length ? score : 0;
}

function parseExternalTarget(rawInput: string): {
  kind: "addgene" | "ncbi";
  id: string;
} | null {
  const trimmed = rawInput.trim().replace(/^fetch\s+/i, "").trim();
  if (!trimmed) return null;

  // Match Addgene URLs: https://www.addgene.org/42230/ or addgene.org/browse/sequence_vdb/42230/
  const addgeneUrlMatch = trimmed.match(
    /addgene\.org\/(?:browse\/sequence_vdb\/)?(\d{4,7})/i,
  );
  if (addgeneUrlMatch) {
    return { kind: "addgene", id: addgeneUrlMatch[1] };
  }

  // Match Addgene shorthand: addgene:42230, addgene#42230, 42230
  const addgeneIdMatch = trimmed.match(/^(?:addgene[:#\s]*)?(\d{4,7})$/i);
  if (addgeneIdMatch) {
    return { kind: "addgene", id: addgeneIdMatch[1] };
  }

  // Match NCBI URL or accession (e.g. L09137.2, NM_000546.6, NC_000913.3)
  const ncbiUrlMatch = trimmed.match(
    /ncbi\.nlm\.nih\.gov\/nuccore\/([A-Z]{1,4}_?\d{4,}(?:\.\d+)?)/i,
  );
  if (ncbiUrlMatch) {
    return { kind: "ncbi", id: ncbiUrlMatch[1] };
  }

  const ncbiMatch = trimmed.match(/^(?:ncbi[:\s]*)?([A-Z]{1,4}_?\d{4,}(?:\.\d+)?)$/i);
  if (ncbiMatch) {
    return { kind: "ncbi", id: ncbiMatch[1] };
  }

  return null;
}

export const CommandPalette: React.FC<CommandPaletteProps> = ({
  activeConstruct,
  cutSites,
}) => {
  const isOpen = useWorkbenchStore((s) => s.commandPaletteOpen);
  const setOpen = useWorkbenchStore((s) => s.setCommandPaletteOpen);
  const theme = useWorkbenchStore((s) => s.theme);
  const constructs = useWorkbenchStore((s) => s.constructs);
  const constructRevisions = useWorkbenchStore((s) => s.constructRevisions);
  const customFeatures = useWorkbenchStore((s) => s.customFeatures);
  const selection = useWorkbenchStore((s) => s.selection);
  const publicationMode = useWorkbenchStore((s) => s.publicationMode);

  const selectConstruct = useWorkbenchStore((s) => s.selectConstruct);
  const selectRange = useWorkbenchStore((s) => s.selectRange);
  const setSelectedFeatureId = useWorkbenchStore((s) => s.setSelectedFeatureId);
  const requestScrollToBp = useWorkbenchStore((s) => s.requestScrollToBp);
  const updateConstructIfRevision = useWorkbenchStore(
    (s) => s.updateConstructIfRevision,
  );
  const addConstruct = useWorkbenchStore((s) => s.addConstruct);
  const duplicateConstruct = useWorkbenchStore((s) => s.duplicateConstruct);
  const toggleTopology = useWorkbenchStore((s) => s.toggleTopology);
  const exportConstruct = useWorkbenchStore((s) => s.exportConstruct);
  const openWizard = useWorkbenchStore((s) => s.openWizard);
  const toggleTheme = useWorkbenchStore((s) => s.toggleTheme);
  const togglePublicationMode = useWorkbenchStore((s) => s.togglePublicationMode);
  const rotateActiveOrigin = useWorkbenchStore((s) => s.rotateActiveOrigin);
  const flipActiveConstruct = useWorkbenchStore((s) => s.flipActiveConstruct);
  const setTerminalOpen = useWorkbenchStore((s) => s.setTerminalOpen);
  const setSettingsOpen = useWorkbenchStore((s) => s.setSettingsOpen);
  const setMigrationWizardOpen = useWorkbenchStore((s) => s.setMigrationWizardOpen);
  const setFindBarOpen = useWorkbenchStore((s) => s.setFindBarOpen);
  const setNewConstructOpen = useWorkbenchStore((s) => s.setNewConstructOpen);
  const setShortcutsOpen = useWorkbenchStore((s) => s.setShortcutsOpen);
  const setQuickStartOpen = useWorkbenchStore((s) => s.setQuickStartOpen);
  const openGuide = useWorkbenchStore((s) => s.openGuide);
  const openWave1Tools = useWorkbenchStore((s) => s.openWave1Tools);
  const openWave2Studio = useWorkbenchStore((s) => s.openWave2Studio);
  const setCampaignBoardOpen = useWorkbenchStore((s) => s.setCampaignBoardOpen);
  const setOrderPlannerOpen = useWorkbenchStore((s) => s.setOrderPlannerOpen);
  const setCollabModalOpen = useWorkbenchStore((s) => s.setCollabModalOpen);
  const addToast = useWorkbenchStore((s) => s.addToast);

  const [query, setQuery] = useState("");
  const [selectedIdx, setSelectedIdx] = useState(0);
  const [fetchingOnline, setFetchingOnline] = useState(false);

  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const listboxId = useId();

  const isDark = theme === "dark";

  useModalFocusTrap(isOpen, dialogRef, () => setOpen(false), {
    initialFocusRef: inputRef,
  });

  useEffect(() => {
    if (isOpen) {
      setQuery("");
      setSelectedIdx(0);
    }
  }, [isOpen]);

  const handleFetchExternal = async (rawInput: string) => {
    if (isStrictOffline()) {
      addToast({ kind: "info", title: OFFLINE_MESSAGE });
      return;
    }
    const parsedTarget = parseExternalTarget(rawInput);
    const trimmed = rawInput.trim().replace(/^fetch\s+/i, "").trim();
    if (!trimmed) return;

    setFetchingOnline(true);
    try {
      let url = "";
      let filename = `${trimmed}.gb`;
      let label = trimmed;

      if (parsedTarget?.kind === "addgene") {
        label = `Addgene #${parsedTarget.id}`;
        filename = `addgene_${parsedTarget.id}.gb`;
        url = `https://www.addgene.org/browse/sequence_vdb/${parsedTarget.id}/?format=gb`;
      } else {
        const acc = parsedTarget?.id ?? trimmed;
        label = `NCBI ${acc}`;
        filename = `${acc}.gb`;
        url = `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi?db=nuccore&id=${encodeURIComponent(acc)}&rettype=gbwithparts&retmode=text`;
      }

      const transport = createIntegrationTransport();
      const res = await transport({
        url,
        method: "GET",
        headers: { Accept: "text/plain, */*" },
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status} fetching ${label}`);
      }
      const text = res.text;
      const parsed = parseMultipleConstructs(text, filename);
      if (parsed.length === 0) {
        throw new Error(`No sequence records returned for ${label}`);
      }
      addConstruct(parsed[0], true);
      addToast({
        kind: "success",
        title: `Fetched ${parsed[0].name}`,
        description: `${parsed[0].sequence.length.toLocaleString()} bp from ${label}`,
      });
      setOpen(false);
    } catch (err) {
      const targetHint =
        parsedTarget?.kind === "addgene"
          ? `addgene:${parsedTarget.id}`
          : (parsedTarget?.id ?? trimmed);
      addToast({
        kind: "warning",
        title: "Remote fetch blocked by browser CORS or network",
        description:
          err instanceof Error
            ? `${err.message}. Web browsers block cross-origin Addgene requests — use pStash Desktop, run \`pstash fetch ${targetHint}\`, or drag a downloaded .gb/.dna file.`
            : "Browser CORS or offline network blocked fetch. Drag a local .gb/.dna file into pStash.",
      });
    } finally {
      setFetchingOnline(false);
    }
  };

  const items = useMemo<PaletteItem[]>(() => {
    // Skip expensive indexing when closed (also guards startup rendering)
    if (!isOpen) return [];

    const list: PaletteItem[] = [];
    const trimmed = query.trim();

    // 1. Dynamic coordinate jump: `goto 1420`, `1420`, `1200..1850`, `1200-1850`
    if (activeConstruct && trimmed) {
      const rangeMatch = trimmed.match(/^(?:goto\s+)?(\d+)\s*(?:\.\.|-|:)\s*(\d+)$/i);
      const singleMatch = trimmed.match(/^(?:goto\s+)?(\d+)$/i);

      if (rangeMatch) {
        const s = Math.max(1, Number(rangeMatch[1]));
        const e = Math.min(activeConstruct.sequence.length, Number(rangeMatch[2]));
        list.push({
          id: "jump-range",
          group: "Jump",
          title: `Select range ${s.toLocaleString()}..${e.toLocaleString()} bp`,
          subtitle: `${activeConstruct.name} (${Math.abs(e - s + 1).toLocaleString()} bp)`,
          icon: <Compass className={`w-4 h-4 ${isDark ? "text-cyan-400" : "text-cyan-700"}`} />,
          keywords: trimmed,
          onSelect: () => {
            selectRange(s - 1, e, s > e, true);
            setOpen(false);
          },
        });
      } else if (singleMatch && singleMatch[1].length <= 7) {
        const bp = Math.min(
          activeConstruct.sequence.length,
          Math.max(1, Number(singleMatch[1])),
        );
        list.push({
          id: "jump-bp",
          group: "Jump",
          title: `Go to coordinate bp ${bp.toLocaleString()}`,
          subtitle: activeConstruct.name,
          icon: <Compass className={`w-4 h-4 ${isDark ? "text-cyan-400" : "text-cyan-700"}`} />,
          keywords: trimmed,
          onSelect: () => {
            requestScrollToBp(bp - 1);
            selectRange(
              bp - 1,
              Math.min(activeConstruct.sequence.length, bp),
              false,
              true,
            );
            setOpen(false);
          },
        });
      }
    }

    // 2. Dynamic NCBI / Addgene Fetch suggestion (supports Addgene URLs!)
    if (trimmed.length >= 4) {
      const parsedTarget = parseExternalTarget(trimmed);
      if (parsedTarget || trimmed.toLowerCase().startsWith("fetch ")) {
        const displayLabel =
          parsedTarget?.kind === "addgene"
            ? `Addgene #${parsedTarget.id}`
            : parsedTarget?.kind === "ncbi"
              ? `NCBI ${parsedTarget.id}`
              : trimmed.replace(/^fetch\s+/i, "").trim();
        list.push({
          id: "fetch-online",
          group: "Fetch Online",
          title: `Fetch ${displayLabel} from NCBI Entrez / Addgene`,
          subtitle:
            parsedTarget?.kind === "addgene"
              ? "Downloads GenBank sequence (in web browsers CORS may require Desktop/CLI)"
              : "Downloads GenBank sequence directly into vault",
          icon: <Globe className={`w-4 h-4 ${isDark ? "text-emerald-400" : "text-emerald-700"}`} />,
          keywords: trimmed,
          onSelect: () => handleFetchExternal(trimmed),
        });
      }
    }

    // 3. Quick Actions
    const actions: PaletteItem[] = [
      {
        id: "action-new-construct",
        group: "Actions",
        title: "New Construct (Paste DNA / FASTA)…",
        subtitle: "Create circular or linear plasmid with live bp/GC preview",
        icon: <Plus className={`w-4 h-4 ${isDark ? "text-indigo-400" : "text-indigo-700"}`} />,
        keywords: "new construct create paste dna fasta plasmid",
        onSelect: () => {
          setOpen(false);
          setNewConstructOpen(true);
        },
      },
      ...(activeConstruct
        ? [
            {
              id: "action-find-sequence",
              group: "Actions" as const,
              title: "Find in Active Construct (DNA / Protein / Feature)",
              subtitle: `Search ${activeConstruct.name} with RevComp & IUPAC`,
              shortcut: formatShortcut("F", { mod: true }),
              icon: <Search className={`w-4 h-4 ${isDark ? "text-cyan-400" : "text-cyan-700"}`} />,
              keywords: "find search motif dna peptide sequence feature enzyme",
              onSelect: () => {
                setOpen(false);
                setFindBarOpen(true);
              },
            },
            {
              id: "action-duplicate",
              group: "Actions" as const,
              title: `Duplicate ${activeConstruct.name}`,
              subtitle: "Create an editable copy before experimenting with mutations",
              icon: <Copy className={`w-4 h-4 ${isDark ? "text-indigo-400" : "text-indigo-700"}`} />,
              keywords: "duplicate clone copy construct plasmid",
              onSelect: () => {
                duplicateConstruct(activeConstruct.id);
                setOpen(false);
              },
            },
            {
              id: "action-toggle-topology",
              group: "Actions" as const,
              title:
                activeConstruct.topology === "circular"
                  ? `Linearize ${activeConstruct.name}`
                  : `Circularize ${activeConstruct.name}`,
              subtitle: `Convert topology from ${activeConstruct.topology} to ${
                activeConstruct.topology === "circular" ? "linear" : "circular"
              }`,
              icon: <RefreshCw className={`w-4 h-4 ${isDark ? "text-cyan-400" : "text-cyan-700"}`} />,
              keywords: "topology circular linear convert circularize linearize",
              onSelect: () => {
                toggleTopology(activeConstruct.id);
                setOpen(false);
              },
            },
          ]
        : []),
      ...(activeConstruct && activeConstruct.topology === "circular" && selection
        ? [
            {
              id: "action-set-origin",
              group: "Actions" as const,
              title: `Set Origin to Selection Start (bp ${(selection.start + 1).toLocaleString()})`,
              subtitle: `Rotate ${activeConstruct.name} so bp 1 begins at current selection`,
              icon: <RotateCw className={`w-4 h-4 ${isDark ? "text-cyan-400" : "text-cyan-700"}`} />,
              keywords: "set origin rotate circular bp 1 start zero",
              onSelect: () => {
                rotateActiveOrigin(selection.start);
                setOpen(false);
              },
            },
          ]
        : []),
      ...(activeConstruct
        ? [
            {
              id: "action-flip-construct",
              group: "Actions" as const,
              title: "Flip / Reverse-Complement Active Construct",
              subtitle: `Invert ${activeConstruct.name} 5'↔3' and remap all features & primers`,
              icon: <ArrowLeftRight className={`w-4 h-4 ${isDark ? "text-indigo-400" : "text-indigo-700"}`} />,
              keywords: "flip reverse complement invert construct strand rc",
              onSelect: () => {
                flipActiveConstruct();
                setOpen(false);
              },
            },
          ]
        : []),
      {
        id: "action-pub-mode",
        group: "Actions",
        title: publicationMode ? "Exit Publication Mode" : "Toggle Publication Mode",
        subtitle: "Print-white manuscript layout with ≤10 unique cutters & SVG/PNG export",
        icon: <BookOpen className={`w-4 h-4 ${isDark ? "text-emerald-400" : "text-emerald-700"}`} />,
        keywords: "publication mode pub figure manuscript print white svg png",
        onSelect: () => {
          togglePublicationMode();
          setOpen(false);
        },
      },
      {
        id: "action-annotate",
        group: "Actions",
        title: "Auto-Annotate Active Construct",
        subtitle: "Match against Common Features + custom user library",
        icon: <Sparkles className={`w-4 h-4 ${isDark ? "text-amber-400" : "text-amber-700"}`} />,
        keywords: "auto annotate features detect promoters cds",
        onSelect: async () => {
          if (!activeConstruct) return;
          const targetId = activeConstruct.id;
          const expectedRev = constructRevisions[targetId] ?? 1;
          setOpen(false);
          try {
            const result = await runAutoAnnotateAsync(activeConstruct, customFeatures);
            if (result.newFeatures.length > 0) {
              const committed = updateConstructIfRevision(
                result.construct,
                expectedRev,
                `Auto-annotate (+${result.newFeatures.length})`,
              );
              if (committed) {
                addToast({
                  kind: "success",
                  title: `Auto-annotated +${result.newFeatures.length} features`,
                  description: result.newFeatures.map((f) => f.name).slice(0, 4).join(", "),
                });
              }
            } else {
              addToast({
                kind: "info",
                title: "No additional canonical features found",
              });
            }
          } catch (err) {
            addToast({
              kind: "error",
              title: "Auto-annotate failed",
              description: err instanceof Error ? err.message : String(err),
            });
          }
        },
      },
      {
        id: "action-gibson",
        group: "Actions",
        title: "Gibson / HiFi Assembly Wizard",
        subtitle: "Seamless multi-fragment overhang primer design",
        icon: <GitMerge className={`w-4 h-4 ${isDark ? "text-indigo-400" : "text-indigo-700"}`} />,
        keywords: "gibson hifi seamless assembly clone wizard",
        onSelect: () => {
          openWizard("gibson");
          setOpen(false);
        },
      },
      {
        id: "action-goldengate",
        group: "Actions",
        title: "Golden Gate Wizard",
        subtitle: "Type IIS BsaI/BsmBI/BbsI assembly + 1-click domestication",
        icon: <Layers className={`w-4 h-4 ${isDark ? "text-cyan-400" : "text-cyan-700"}`} />,
        keywords: "golden gate bsai bsmbi bbsi ligation fidelity domesticate clone wizard",
        onSelect: () => {
          openWizard("golden_gate");
          setOpen(false);
        },
      },
      {
        id: "action-restriction",
        group: "Actions",
        title: "Restriction Digest & Ligation Wizard",
        subtitle: "Classic directional sticky-end cloning",
        icon: <Scissors className={`w-4 h-4 ${isDark ? "text-emerald-400" : "text-emerald-700"}`} />,
        keywords: "restriction digest ligation sticky ends clone wizard",
        onSelect: () => {
          openWizard("restriction");
          setOpen(false);
        },
      },
      {
        id: "action-pcr-sdm",
        group: "Actions",
        title: "PCR / Site-Directed Mutagenesis (SDM)",
        subtitle: "Q5/Phusion primers & codon-aware AA mutagenesis (e.g. Y66H)",
        icon: <FlaskConical className={`w-4 h-4 ${isDark ? "text-amber-400" : "text-amber-700"}`} />,
        keywords: "pcr sdm mutagenesis mutate primers q5 quikchange",
        onSelect: () => {
          openWizard("pcr_sdm", "sdm");
          setOpen(false);
        },
      },
      {
        id: "action-batch",
        group: "Actions",
        title: "Batch Combinatorial Library Wizard",
        subtitle: "Generate 96-well plate libraries with deduplicated primers",
        icon: <Layers className={`w-4 h-4 ${isDark ? "text-purple-400" : "text-purple-700"}`} />,
        keywords: "batch combinatorial library 96 well plate",
        onSelect: () => {
          openWizard("batch");
          setOpen(false);
        },
      },
      {
        id: "action-public-dbs",
        group: "Actions",
        title: "Import from Public Bio-Databases",
        subtitle: "Addgene · NCBI GenBank · UniProt · Ensembl Exons · iGEM",
        icon: <Globe className={`w-4 h-4 ${isDark ? "text-sky-400" : "text-sky-700"}`} />,
        keywords: "addgene ncbi uniprot ensembl igem database import fetch gene",
        onSelect: () => {
          openWave1Tools("databases");
          setOpen(false);
        },
      },
      {
        id: "action-blast",
        group: "Actions",
        title: "Local Vault & NCBI BLAST",
        subtitle: "blastn / blastp / blastx homology search across vault",
        icon: <Search className={`w-4 h-4 ${isDark ? "text-cyan-400" : "text-cyan-700"}`} />,
        keywords: "blast blastn blastp homology search align vault ncbi",
        onSelect: () => {
          openWave1Tools("blast");
          setOpen(false);
        },
      },
      {
        id: "action-msa-phylo",
        group: "Actions",
        title: "MSA & Phylogenetic Tree Studio",
        subtitle: "Align multiple constructs + Neighbor-Joining / UPGMA Newick tree",
        icon: <GitMerge className={`w-4 h-4 ${isDark ? "text-emerald-400" : "text-emerald-700"}`} />,
        keywords: "msa multiple sequence alignment phylogeny tree clustal newick nj upgma",
        onSelect: () => {
          openWave1Tools("msa");
          setOpen(false);
        },
      },
      {
        id: "action-synthesis-calc",
        group: "Actions",
        title: "Synthesis Pre-Flight & Bench Calculators",
        subtitle: "Twist/IDT screener + silent fix · Gibson/GG mix · ng/uL↔nM · Oligo TE",
        icon: <FlaskConical className={`w-4 h-4 ${isDark ? "text-amber-400" : "text-amber-700"}`} />,
        keywords: "synthesis twist idt genscript calculator molar ratio resuspension dilution",
        onSelect: () => {
          openWave1Tools("synthesis");
          setOpen(false);
        },
      },
      {
        id: "action-cas13-prime",
        group: "Actions",
        title: "Cas13 RNA-Targeting & Prime Editing Studio",
        subtitle: "RfxCas13d (CasRx) · LwaCas13a · PspCas13b · pegRNA/epegRNA + PE3",
        icon: <Sparkles className={`w-4 h-4 ${isDark ? "text-indigo-400" : "text-indigo-700"}`} />,
        keywords: "cas13 casrx rfxcas13d lwacas13a pspcas13b rna prime editing pegrna epegrna",
        onSelect: () => {
          openWave2Studio("editing");
          setOpen(false);
        },
      },
      {
        id: "action-ice-ngs",
        group: "Actions",
        title: "Sanger ICE Deconvolution & Amplicon NGS Editing",
        subtitle: "Quantify % Indel, % Knockout, % HDR & base-editing frequencies",
        icon: <FlaskConical className={`w-4 h-4 ${isDark ? "text-rose-400" : "text-rose-700"}`} />,
        keywords: "ice tide crispresso sanger ngs amplicon indel knockout hdr editing",
        onSelect: () => {
          openWave2Studio("quant");
          setOpen(false);
        },
      },
      {
        id: "action-qpcr-lamp",
        group: "Actions",
        title: "qPCR TaqMan & 6-Primer LAMP Designer",
        subtitle: "Hydrolysis probes (+9°C Tm, exon junctions) & isothermal LAMP",
        icon: <Dna className={`w-4 h-4 ${isDark ? "text-teal-400" : "text-teal-700"}`} />,
        keywords: "qpcr taqman probe lamp isothermal primer exon junction",
        onSelect: () => {
          openWave2Studio("qpcr");
          setOpen(false);
        },
      },
      {
        id: "action-3d-biologics",
        group: "Actions",
        title: "3D Structure · Antibody IMGT · Viral QC · RNA Folding",
        subtitle: "AlphaFold/PDB 3D viewer, CDR liabilities, AAV/Lenti cap, MFE RNA arcs",
        icon: <Sparkles className={`w-4 h-4 ${isDark ? "text-violet-400" : "text-violet-700"}`} />,
        keywords: "3d structure alphafold pdb antibody imgt cdr viral aav lentivirus rna fold mfe ivt",
        onSelect: () => {
          openWave2Studio("structure");
          setOpen(false);
        },
      },
      {
        id: "action-assays",
        group: "Actions",
        title: "Assay Studio (Plate · qPCR ΔΔCt · 4PL IC50 · OD600)",
        subtitle: "96/384-well heatmaps, fold-change, dose-response & microbial growth",
        icon: <BookOpen className={`w-4 h-4 ${isDark ? "text-emerald-400" : "text-emerald-700"}`} />,
        keywords: "assay plate reader qpcr ddct ic50 ec50 4pl growth curve od600 prism",
        onSelect: () => {
          openWave2Studio("assays");
          setOpen(false);
        },
      },
      {
        id: "action-campaign",
        group: "Actions",
        title: "Cloning Campaign Kanban Board",
        subtitle: "Track constructs Designed → Verified → -80°C Stocked · Notion/Sheets sync",
        icon: <Layers className={`w-4 h-4 ${isDark ? "text-indigo-400" : "text-indigo-700"}`} />,
        keywords: "campaign kanban board sprint tracking notion sheets",
        onSelect: () => {
          setCampaignBoardOpen(true);
          setOpen(false);
        },
      },
      {
        id: "action-order-planner",
        group: "Actions",
        title: "Order Planner (IDT / Twist)",
        subtitle: "Offline oligo, fragment & experiment order sheets with freezer/vault dedup",
        icon: <FileSpreadsheet className={`w-4 h-4 ${isDark ? "text-cyan-400" : "text-cyan-700"}`} />,
        keywords: "order planner idt twist oligo gblock fragment synthesis export",
        onSelect: () => {
          setOrderPlannerOpen(true);
          setOpen(false);
        },
      },
      {
        id: "action-collab",
        group: "Actions",
        title: "Multiplayer Sync Room & Pinned Sequence Comments",
        subtitle: "Live teammate cursors, @mentions & sequence review threads",
        icon: <Globe className={`w-4 h-4 ${isDark ? "text-sky-400" : "text-sky-700"}`} />,
        keywords: "multiplayer collab sync comments mentions presence room",
        onSelect: () => {
          setCollabModalOpen(true);
          setOpen(false);
        },
      },
      {
        id: "action-export-dna",
        group: "Actions",
        title: "Export SnapGene .dna",
        subtitle: activeConstruct ? `${activeConstruct.name}.dna` : "No construct open",
        icon: <Download className={`w-4 h-4 ${isDark ? "text-cyan-400" : "text-cyan-700"}`} />,
        keywords: "export snapgene dna binary download",
        onSelect: () => {
          if (activeConstruct) exportConstruct(activeConstruct, "dna");
          setOpen(false);
        },
      },
      {
        id: "action-export-gb",
        group: "Actions",
        title: "Export GenBank .gb",
        subtitle: activeConstruct ? `${activeConstruct.name}.gb` : "No construct open",
        icon: <Download className={`w-4 h-4 ${isDark ? "text-slate-400" : "text-slate-600"}`} />,
        keywords: "export genbank gb gbk download",
        onSelect: () => {
          if (activeConstruct) exportConstruct(activeConstruct, "gb");
          setOpen(false);
        },
      },
      {
        id: "action-export-svg",
        group: "Actions",
        title: "Export Publication Vector SVG",
        subtitle: activeConstruct ? `${activeConstruct.name}.svg` : "No construct open",
        icon: <Download className={`w-4 h-4 ${isDark ? "text-indigo-400" : "text-indigo-700"}`} />,
        keywords: "export publication svg vector figure map",
        onSelect: () => {
          if (activeConstruct) exportConstruct(activeConstruct, "svg");
          setOpen(false);
        },
      },
      {
        id: "action-migrate",
        group: "Actions",
        title: "Migrate from SnapGene / Benchling / ApE / Geneious",
        subtitle: "Import plasmids, custom features, enzyme sets, oligos & ELN notes",
        icon: <FileUp className={`w-4 h-4 ${isDark ? "text-emerald-400" : "text-emerald-700"}`} />,
        keywords: "migrate import snapgene benchling ape geneious ftrs zip",
        onSelect: () => {
          setMigrationWizardOpen(true);
          setOpen(false);
        },
      },
      {
        id: "action-theme",
        group: "Actions",
        title: `Switch to ${isDark ? "Light" : "Dark"} Mode`,
        subtitle: isDark ? "Crisp laboratory paper theme" : "Obsidian slate pro theme",
        icon: isDark ? (
          <Sun className="w-4 h-4 text-amber-400" />
        ) : (
          <Moon className="w-4 h-4 text-indigo-700" />
        ),
        keywords: "toggle theme dark light mode appearance",
        onSelect: () => {
          toggleTheme();
          setOpen(false);
        },
      },
      {
        id: "action-terminal",
        group: "Actions",
        title: "Open Bio Console & Shell",
        subtitle: "PyMOL-style Bio REPL & CLI terminal",
        shortcut: formatShortcut("`", { ctrl: true }),
        icon: <Terminal className={`w-4 h-4 ${isDark ? "text-cyan-400" : "text-cyan-700"}`} />,
        keywords: "open bio console repl terminal shell pty cli",
        onSelect: () => {
          setTerminalOpen(true);
          setOpen(false);
        },
      },
      {
        id: "action-guide-book",
        group: "Actions",
        title: "Open pStash User Guide Book (Offline Handbook)",
        subtitle: "8-chapter searchable guide: cloning, verification, CRISPR, LIMS, MCP & PDF cheat sheet",
        icon: <BookOpen className={`w-4 h-4 ${isDark ? "text-violet-400" : "text-violet-700"}`} />,
        keywords: "guide book handbook manual docs documentation tutorial help pdf cheat sheet",
        onSelect: () => {
          setOpen(false);
          openGuide();
        },
      },
      {
        id: "action-shortcuts",
        group: "Actions",
        title: "Keyboard Shortcuts & Gestures Cheat Sheet",
        subtitle: "Navigation, layout, editing & canvas shortcuts",
        shortcut: "?",
        icon: <Keyboard className={`w-4 h-4 ${isDark ? "text-indigo-400" : "text-indigo-700"}`} />,
        keywords: "keyboard shortcuts hotkeys keys help gestures",
        onSelect: () => {
          setOpen(false);
          setShortcutsOpen(true);
        },
      },
      {
        id: "action-quickstart",
        group: "Actions",
        title: "Open Quick-Start Tour (4 Steps)",
        subtitle: "Interactive walkthrough of pStash workflows",
        icon: <Sparkles className={`w-4 h-4 ${isDark ? "text-cyan-400" : "text-cyan-700"}`} />,
        keywords: "quick start tour onboarding guide welcome help",
        onSelect: () => {
          setOpen(false);
          setQuickStartOpen(true);
        },
      },
      {
        id: "action-settings",
        group: "Actions",
        title: "Settings & AI Agent Setup (Claude / Codex / Antigravity)",
        subtitle: "Polymerase defaults, color-blind palette, custom libraries & MCP",
        icon: <Settings className={`w-4 h-4 ${isDark ? "text-slate-400" : "text-slate-600"}`} />,
        keywords: "settings preferences cli mcp claude codex antigravity colorblind",
        onSelect: () => {
          setSettingsOpen(true);
          setOpen(false);
        },
      },
    ];
    list.push(...actions);

    // 4. Constructs in Vault
    for (const c of constructs) {
      list.push({
        id: `construct-${c.id}`,
        group: "Constructs",
        title: c.name,
        subtitle: `${c.sequence.length.toLocaleString()} bp · ${c.topology} · ${c.features.length} features`,
        icon: <Dna className={`w-4 h-4 ${isDark ? "text-indigo-400" : "text-indigo-700"}`} />,
        keywords: `${c.name} ${c.metadata.tags.join(" ")} ${c.description ?? ""}`,
        onSelect: () => {
          selectConstruct(c.id);
          setOpen(false);
        },
      });
    }

    // 5. Features on Active Construct (defensive check on `segments`)
    if (activeConstruct && Array.isArray(activeConstruct.features)) {
      for (const feat of activeConstruct.features) {
        if (!feat || !Array.isArray(feat.segments) || feat.segments.length === 0) {
          continue;
        }
        const seg = feat.segments[0];
        const endSeg = feat.segments[feat.segments.length - 1];
        if (!seg || !endSeg) continue;
        list.push({
          id: `feat-${feat.id}`,
          group: "Features",
          title: feat.name,
          subtitle: `${feat.type} · ${(seg.start + 1).toLocaleString()}..${endSeg.end.toLocaleString()} bp`,
          icon: (
            <span
              className="w-3 h-3 rounded-full shrink-0"
              style={{ backgroundColor: feat.color || "#6366F1" }}
            />
          ),
          keywords: `${feat.name} ${feat.type} ${feat.notes ?? ""}`,
          onSelect: () => {
            setSelectedFeatureId(feat.id);
            selectRange(seg.start, endSeg.end, seg.start > endSeg.end, true);
            setOpen(false);
          },
        });
      }

      // 6. Restriction Cut Sites: FILTER BEFORE SLICE so enzymes past index 60 are never hidden!
      const matchingCutSites = trimmed
        ? cutSites.filter(
            (site) =>
              fuzzyMatch(
                trimmed,
                `${site.enzymeName} ${site.recognitionSeq} enzyme cut`,
              ) > 0,
          )
        : cutSites;

      for (const site of matchingCutSites.slice(0, 60)) {
        list.push({
          id: `cut-${site.enzymeName}-${site.topCut}`,
          group: "Cut Sites",
          title: `${site.enzymeName} (${site.recognitionSeq})`,
          subtitle: `Cut at bp ${(site.topCut + 1).toLocaleString()}${
            site.totalCutsForEnzyme === 1
              ? " · Unique"
              : ` · ${site.totalCutsForEnzyme ?? "?"} cuts`
          }${site.methylationBlocked ? " · Methylation Blocked *" : ""}`,
          icon: <Scissors className={`w-3.5 h-3.5 ${isDark ? "text-cyan-400" : "text-cyan-700"}`} />,
          keywords: `${site.enzymeName} ${site.recognitionSeq} enzyme cut`,
          onSelect: () => {
            selectRange(
              site.recognitionStart,
              site.recognitionEnd,
              site.recognitionStart > site.recognitionEnd,
              true,
            );
            setOpen(false);
          },
        });
      }
    }

    if (!trimmed) {
      return list.filter(
        (i) => i.group === "Actions" || i.group === "Constructs" || i.group === "Jump",
      );
    }

    // 7. Workspace-Wide Search across ALL Vault constructs
    const vaultHits: PaletteItem[] = [];
    if (trimmed.length >= 2) {
      const wsHits = searchWorkspace(constructs, trimmed, 16);
      for (let i = 0; i < wsHits.length; i++) {
        const hit = wsHits[i];
        if (hit.kind === "construct") continue;
        if (hit.kind === "feature" && hit.constructId === activeConstruct?.id) continue;

        vaultHits.push({
          id: `vault-${hit.kind}-${hit.constructId}-${hit.start}-${hit.end}-${i}`,
          group: "Vault Search",
          title:
            hit.kind === "sequence"
              ? `${hit.constructName} — ${hit.title}`
              : `${hit.title} (${hit.constructName})`,
          subtitle: hit.subtitle,
          icon:
            hit.kind === "sequence" ? (
              <Dna className={`w-4 h-4 ${isDark ? "text-cyan-400" : "text-cyan-700"}`} />
            ) : (
              <span
                className="w-3 h-3 rounded-full shrink-0"
                style={{ backgroundColor: hit.color || "#6366F1" }}
              />
            ),
          keywords: `${hit.title} ${hit.subtitle} ${hit.constructName} ${trimmed}`,
          onSelect: () => {
            selectConstruct(hit.constructId);
            if (hit.end > hit.start || hit.wrapsOrigin) {
              selectRange(hit.start, hit.end, hit.wrapsOrigin, true);
            }
            setOpen(false);
          },
        });
      }
    }

    const scoredStandard = list
      .map((item) => ({
        item,
        score: Math.max(
          fuzzyMatch(trimmed, item.title) * 1.4,
          fuzzyMatch(trimmed, `${item.title} ${item.keywords}`),
        ),
      }))
      .filter(
        (x) =>
          x.score > 0 || x.item.group === "Jump" || x.item.group === "Fetch Online",
      )
      .sort((a, b) => {
        if (a.item.group === "Jump" && b.item.group !== "Jump") return -1;
        if (b.item.group === "Jump" && a.item.group !== "Jump") return 1;
        if (a.item.group === "Fetch Online" && b.item.group !== "Fetch Online")
          return -1;
        if (b.item.group === "Fetch Online" && a.item.group !== "Fetch Online")
          return 1;
        return b.score - a.score;
      })
      .map((x) => x.item);

    return [...vaultHits, ...scoredStandard].slice(0, 32);
  }, [
    isOpen,
    query,
    activeConstruct,
    constructs,
    constructRevisions,
    cutSites,
    customFeatures,
    selection,
    publicationMode,
    isDark,
    selectConstruct,
    selectRange,
    setSelectedFeatureId,
    requestScrollToBp,
    updateConstructIfRevision,
    duplicateConstruct,
    toggleTopology,
    exportConstruct,
    openWizard,
    toggleTheme,
    togglePublicationMode,
    rotateActiveOrigin,
    flipActiveConstruct,
    setTerminalOpen,
    setSettingsOpen,
    setMigrationWizardOpen,
    setFindBarOpen,
    setNewConstructOpen,
    setShortcutsOpen,
    setQuickStartOpen,
    openGuide,
    setCampaignBoardOpen,
    setOrderPlannerOpen,
    setCollabModalOpen,
    addToast,
    setOpen,
  ]);

  useEffect(() => {
    setSelectedIdx(0);
  }, [query]);

  // Smoothly scroll highlighted option into view when navigating with arrow keys
  useEffect(() => {
    if (!isOpen) return;
    const el = itemRefs.current[selectedIdx];
    if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "nearest" });
    }
  }, [selectedIdx, isOpen]);

  if (!isOpen) return null;

  const activeDescendantId = items[selectedIdx]
    ? `${listboxId}-opt-${selectedIdx}`
    : undefined;

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setSelectedIdx((i) => Math.min(Math.max(0, items.length - 1), i + 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setSelectedIdx((i) => Math.max(0, i - 1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      const target = items[selectedIdx];
      if (target) void target.onSelect();
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center pt-[12vh] px-4 bg-black/55 backdrop-blur-xs cg-backdrop-in"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) setOpen(false);
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Command Palette"
        tabIndex={-1}
        className={`w-full max-w-xl rounded-2xl border shadow-2xl overflow-hidden cg-modal-in ${
          isDark
            ? "bg-[#12151E]/95 border-white/[0.12] text-slate-100"
            : "bg-white/98 border-slate-200 text-slate-900"
        }`}
      >
        {/* Search Input */}
        <div
          className={`flex items-center gap-2.5 px-4 h-12 border-b ${
            isDark ? "border-white/[0.08]" : "border-slate-200"
          }`}
        >
          {fetchingOnline ? (
            <Loader2
              aria-busy="true"
              className={`w-4 h-4 animate-spin shrink-0 ${
                isDark ? "text-cyan-400" : "text-cyan-700"
              }`}
            />
          ) : (
            <Search
              className={`w-4 h-4 shrink-0 ${
                isDark ? "text-slate-400" : "text-slate-500"
              }`}
            />
          )}
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded={true}
            aria-controls={listboxId}
            aria-activedescendant={activeDescendantId}
            aria-label="Search commands, constructs, features, DNA motifs, or NCBI / Addgene ID"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleKeyDown}
            placeholder="Search commands, vault constructs, ≥8 bp DNA, goto 1420, or Addgene/NCBI URL…"
            className={`flex-1 bg-transparent text-sm ${
              isDark
                ? "text-slate-100 placeholder:text-slate-400"
                : "text-slate-900 placeholder:text-slate-500"
            }`}
          />
          {fetchingOnline && (
            <span className={`text-[11px] shrink-0 ${isDark ? "text-cyan-300" : "text-cyan-700"}`}>
              Fetching…
            </span>
          )}
          {query && (
            <button
              type="button"
              aria-label="Clear search query"
              onClick={() => setQuery("")}
              className={`p-1 rounded cursor-pointer ${
                isDark
                  ? "text-slate-400 hover:text-slate-100"
                  : "text-slate-500 hover:text-slate-900"
              }`}
            >
              <X className="w-3.5 h-3.5" />
            </button>
          )}
          <kbd
            className={`px-1.5 py-0.5 rounded text-[11px] font-mono ${
              isDark
                ? "bg-white/[0.07] text-slate-300"
                : "bg-slate-100 text-slate-600"
            }`}
          >
            ESC
          </kbd>
        </div>

        {/* Results */}
        <div
          id={listboxId}
          role="listbox"
          aria-label="Command results"
          className="max-h-[54vh] overflow-y-auto py-1.5"
        >
          {items.length === 0 ? (
            <div
              className={`py-10 text-center text-xs ${
                isDark ? "text-slate-400" : "text-slate-600"
              }`}
            >
              No matching commands, features, or constructs.
              <div className="mt-1 text-[11px]">
                Tip: Try <code className="font-mono">goto 1420</code>,{" "}
                <code className="font-mono">EcoRI</code>,{" "}
                <code className="font-mono">addgene:42230</code>, or{" "}
                <code className="font-mono">L09137.2</code>.
              </div>
            </div>
          ) : (
            items.map((item, idx) => {
              const prevGroup = idx > 0 ? items[idx - 1].group : null;
              const showHeader = item.group !== prevGroup;
              const isSelected = idx === selectedIdx;

              return (
                <React.Fragment key={item.id}>
                  {showHeader && (
                    <div
                      className={`px-4 pt-2 pb-1 text-[11px] font-semibold uppercase tracking-wider ${
                        isDark ? "text-slate-400" : "text-slate-600"
                      }`}
                    >
                      {item.group}
                    </div>
                  )}
                  <button
                    ref={(el) => {
                      itemRefs.current[idx] = el;
                    }}
                    id={`${listboxId}-opt-${idx}`}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    onMouseEnter={() => setSelectedIdx(idx)}
                    onClick={() => void item.onSelect()}
                    className={`w-full px-4 py-2 flex items-center gap-3 text-left transition-colors cursor-pointer ${
                      isSelected
                        ? isDark
                          ? "bg-indigo-500/25 text-slate-50"
                          : "bg-indigo-50 text-indigo-950"
                        : isDark
                          ? "text-slate-200 hover:bg-white/[0.04]"
                          : "text-slate-800 hover:bg-slate-50"
                    }`}
                  >
                    <div className="w-5 h-5 flex items-center justify-center shrink-0">
                      {item.icon}
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="text-xs font-medium truncate">
                        {item.title}
                      </div>
                      {item.subtitle && (
                        <div
                          className={`text-[11px] truncate ${
                            isSelected
                              ? isDark
                                ? "text-slate-300"
                                : "text-indigo-800"
                              : isDark
                                ? "text-slate-400"
                                : "text-slate-600"
                          }`}
                        >
                          {item.subtitle}
                        </div>
                      )}
                    </div>
                    {item.shortcut && (
                      <kbd
                        className={`px-1.5 py-0.5 rounded text-[11px] font-mono shrink-0 ${
                          isDark
                            ? "bg-white/[0.08] text-slate-300"
                            : "bg-slate-100 text-slate-700"
                        }`}
                      >
                        {item.shortcut}
                      </kbd>
                    )}
                    {isSelected && (
                      <ArrowRight
                        className={`w-3.5 h-3.5 shrink-0 ${
                          isDark ? "text-indigo-300" : "text-indigo-700"
                        }`}
                      />
                    )}
                  </button>
                </React.Fragment>
              );
            })
          )}
        </div>

        {/* Footer Hints */}
        <div
          className={`px-4 py-2 border-t flex items-center justify-between text-[11px] ${
            isDark
              ? "bg-[#0B0D12]/60 border-white/[0.07] text-slate-400"
              : "bg-slate-50 border-slate-200 text-slate-600"
          }`}
        >
          <div className="flex items-center gap-3">
            <span>↑↓ Navigate</span>
            <span>↵ Run</span>
            <span className="hidden sm:inline">
              Fetch: <code className="font-mono">L09137.2</code> or{" "}
              <code className="font-mono">addgene:42230</code>
            </span>
          </div>
          <span className="cg-mono-num">{constructs.length} constructs</span>
        </div>
      </div>
    </div>
  );
};
