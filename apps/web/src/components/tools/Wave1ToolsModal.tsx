import React, { useEffect, useMemo, useRef, useState } from "react";
import { saveExportFile } from "../../lib/file-export";
import {
  AlertTriangle,
  ArrowRight,
  Calculator,
  Check,
  CheckCircle2,
  Copy,
  Database,
  Dna,
  Download,
  ExternalLink,
  FlaskConical,
  GitFork,
  Loader2,
  Play,
  Plus,
  Search,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Target,
  Trash2,
  X,
} from "lucide-react";
import {
  type BlastHspHit,
  type BlastProgram,
  type CloningMixInsertInput,
  type CommercialVendor,
  type DistanceModel,
  type Feature,
  type LocalBlastResult,
  type MsaFullResult,
  type PhyloTreeResult,
  type PrimerOrderEntry,
  type PublicBioDbSource,
  type PublicDbFetchResult,
  type PublicDbSearchHit,
  type TargetOrganism,
  type TreeMethod,
  alignMultipleSequences,
  buildPhylogeneticTree,
  calculateCloningMix,
  calculateOligoResuspension,
  calculateSerialDilution,
  convertNucleicAcidUnits,
  exportCommercialVendorOrder,
  fetchAddgenePlasmid,
  fetchEnsemblGene,
  fetchIgemPart,
  fetchNcbiGenBank,
  fetchUniProtEntry,
  makeSynthesizable,
  reverseComplement,
  runLocalBlast,
  screenForSynthesis,
  searchNcbiNucleotide,
  searchUniProt,
  sliceCircular,
  submitNcbiBlast,
} from "@pstash/bio-core";
import {
  MsaCanvas,
  type MsaCanvasHandle,
  type MsaColorMode,
} from "../../canvas/MsaCanvas";
import {
  PhyloTreeCanvas,
  type PhyloTreeCanvasHandle,
} from "../../canvas/PhyloTreeCanvas";
import { createIntegrationTransport } from "../../lib/ai-client";
import { useStrictOffline } from "../../lib/offline";
import { useWorkbenchStore } from "../../store/workbench-store";
import { useModalFocusTrap } from "../common";
import { ExternalLinkAnchor } from "../common/ExternalLinkAnchor";
import { mapFeatureOffsetToConstructRange } from "../panels/panelTheme";

export type Wave1ToolsTab =
  | "databases"
  | "blast"
  | "msa"
  | "synthesis"
  | "calculators";

export interface Wave1ToolsModalProps {
  isOpen: boolean;
  initialTab?: Wave1ToolsTab;
  onClose: () => void;
}

type CalcSubTab = "cloning" | "converter" | "oligo" | "dilution" | "vendor";

const TAB_CONFIG: ReadonlyArray<{
  id: Wave1ToolsTab;
  label: string;
  icon: React.FC<{ className?: string }>;
}> = [
  { id: "databases", label: "Public DBs", icon: Database },
  { id: "blast", label: "BLAST", icon: Search },
  { id: "msa", label: "MSA & Tree", icon: GitFork },
  { id: "synthesis", label: "Synthesis QC", icon: ShieldCheck },
  { id: "calculators", label: "Calculators", icon: Calculator },
];

const DB_SOURCES: ReadonlyArray<{
  id: PublicBioDbSource;
  label: string;
  placeholder: string;
  examples: string[];
  supportsSearch: boolean;
}> = [
  {
    id: "addgene",
    label: "Addgene",
    placeholder: "Plasmid ID or URL (e.g. 52961, 42230)",
    examples: ["52961", "42230", "50005"],
    supportsSearch: false,
  },
  {
    id: "ncbi",
    label: "NCBI Nucleotide",
    placeholder: "Search term or accession (e.g. NM_000546, pUC19, EGFP)",
    examples: ["NM_000546", "L09137", "pUC19"],
    supportsSearch: true,
  },
  {
    id: "uniprot",
    label: "UniProt",
    placeholder: "Protein query or accession (e.g. P42212, Cas9, TP53 human)",
    examples: ["P42212", "Q99ZW2", "P04637"],
    supportsSearch: true,
  },
  {
    id: "ensembl",
    label: "Ensembl",
    placeholder: "Gene symbol or Ensembl ID (e.g. TP53, BRCA1, ENSG00000141510)",
    examples: ["TP53", "BRCA1", "MYC"],
    supportsSearch: false,
  },
  {
    id: "igem",
    label: "iGEM Registry",
    placeholder: "BioBrick part ID (e.g. BBa_E0040, BBa_J23100)",
    examples: ["BBa_E0040", "BBa_J23100", "BBa_B0015"],
    supportsSearch: false,
  },
];

const ENSEMBL_SPECIES = [
  { id: "homo_sapiens", label: "Human (Homo sapiens)" },
  { id: "mus_musculus", label: "Mouse (Mus musculus)" },
  { id: "danio_rerio", label: "Zebrafish (Danio rerio)" },
  { id: "rattus_norvegicus", label: "Rat (Rattus norvegicus)" },
  { id: "drosophila_melanogaster", label: "Fruit fly (D. melanogaster)" },
  { id: "saccharomyces_cerevisiae", label: "Yeast (S. cerevisiae)" },
];

const FORBIDDEN_ENZYME_PRESETS = ["BsaI", "BsmBI", "BbsI", "SapI", "EcoRI", "BamHI"];

const ORGANISM_OPTIONS: ReadonlyArray<{ id: TargetOrganism; label: string }> = [
  { id: "human", label: "Human (H. sapiens)" },
  { id: "ecoli", label: "E. coli" },
  { id: "mouse", label: "Mouse (M. musculus)" },
  { id: "cho", label: "CHO (C. griseus)" },
  { id: "yeast", label: "Yeast (S. cerevisiae)" },
  { id: "insect", label: "Insect (Sf9)" },
];

function downloadTextFile(content: string, fileName: string, mimeType: string): void {
  void saveExportFile({ filename: fileName, content, mimeType });
}

function extractFeatureSequence(sequence: string, feature: Feature): string {
  if (feature.segments.length === 0) return "";
  const seqLen = sequence.length;
  const raw = feature.segments
    .map((s) => {
      const start = Math.max(0, Math.min(seqLen, s.start));
      const end = Math.max(0, Math.min(seqLen, s.end));
      return start > end ? sliceCircular(sequence, start, end) : sequence.slice(start, end);
    })
    .join("");
  return feature.strand === -1 ? reverseComplement(raw) : raw;
}

function parseInlineFasta(raw: string): Array<{ id: string; name: string; sequence: string }> {
  const entries: Array<{ id: string; name: string; sequence: string }> = [];
  let currentName = "";
  let chunks: string[] = [];
  let idx = 1;

  const flush = () => {
    const seq = chunks.join("").replace(/[^A-Za-z*]/g, "").toUpperCase();
    if (seq.length > 0) {
      const name = currentName.trim() || `Custom_${idx}`;
      entries.push({ id: `custom-${idx++}`, name, sequence: seq });
    }
    chunks = [];
  };

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith(">")) {
      flush();
      currentName = trimmed.slice(1).trim();
    } else {
      chunks.push(trimmed);
    }
  }
  flush();
  return entries;
}

function formatEValue(ev: number): string {
  if (ev === 0) return "0.0";
  if (ev < 0.001) return ev.toExponential(1);
  return ev.toFixed(3);
}

export const Wave1ToolsModal: React.FC<Wave1ToolsModalProps> = ({
  isOpen,
  initialTab = "databases",
  onClose,
}) => {
  const offline = useStrictOffline();
  const theme = useWorkbenchStore((s) => s.theme);
  const fontPreset = useWorkbenchStore((s) => s.fontPreset);
  const constructs = useWorkbenchStore((s) => s.constructs);
  const activeConstructId = useWorkbenchStore((s) => s.activeConstructId);
  const selection = useWorkbenchStore((s) => s.selection);
  const oligos = useWorkbenchStore((s) => s.oligos);

  const addConstruct = useWorkbenchStore((s) => s.addConstruct);
  const selectConstruct = useWorkbenchStore((s) => s.selectConstruct);
  const selectRange = useWorkbenchStore((s) => s.selectRange);
  const proposeBioEdit = useWorkbenchStore((s) => s.proposeBioEdit);
  const copyToClipboard = useWorkbenchStore((s) => s.copyToClipboard);
  const addToast = useWorkbenchStore((s) => s.addToast);

  const dialogRef = useRef<HTMLDivElement>(null);
  useModalFocusTrap(isOpen, dialogRef, onClose);

  const activeConstruct = useMemo(
    () => constructs.find((c) => c.id === activeConstructId) ?? constructs[0] ?? null,
    [constructs, activeConstructId],
  );

  const [activeTab, setActiveTab] = useState<Wave1ToolsTab>(initialTab);
  useEffect(() => {
    if (isOpen) {
      setActiveTab(initialTab);
    }
  }, [isOpen, initialTab]);

  // ── 1. Public DBs state ───────────────────────────────────────────────
  const [dbSource, setDbSource] = useState<PublicBioDbSource>("addgene");
  const [dbQuery, setDbQuery] = useState("");
  const [ensemblSpecies, setEnsemblSpecies] = useState("homo_sapiens");
  const [dbLoading, setDbLoading] = useState(false);
  const [dbImportingId, setDbImportingId] = useState<string | null>(null);
  const [dbError, setDbError] = useState<string | null>(null);
  const [dbHits, setDbHits] = useState<PublicDbSearchHit[]>([]);
  const [lastDbImport, setLastDbImport] = useState<PublicDbFetchResult | null>(null);

  // ── 2. BLAST state ────────────────────────────────────────────────────
  const [blastQuery, setBlastQuery] = useState("");
  const [blastProgram, setBlastProgram] = useState<BlastProgram>("blastn");
  const [blastMaxEValue, setBlastMaxEValue] = useState(10);
  const [blastMinIdentity, setBlastMinIdentity] = useState(50);
  const [blastExcludeSelf, setBlastExcludeSelf] = useState(false);
  const [blastResult, setBlastResult] = useState<LocalBlastResult | null>(null);
  const [selectedHitIdx, setSelectedHitIdx] = useState<number>(0);
  const [ncbiBlastLoading, setNcbiBlastLoading] = useState(false);
  const [ncbiBlastJob, setNcbiBlastJob] = useState<{
    rid: string;
    rtoeSeconds: number;
    statusUrl: string;
  } | null>(null);
  const [ncbiBlastError, setNcbiBlastError] = useState<string | null>(null);

  // Pre-fill BLAST query from active selection or first CDS when opening modal
  useEffect(() => {
    if (!isOpen || !activeConstruct) return;
    if (selection && selection.start !== selection.end) {
      const seq = selection.wrapsOrigin
        ? sliceCircular(activeConstruct.sequence, selection.start, selection.end)
        : activeConstruct.sequence.slice(selection.start, selection.end);
      if (seq.length >= 11) {
        setBlastQuery(seq);
        setBlastProgram(activeConstruct.moleculeType === "protein" ? "blastp" : "blastn");
        return;
      }
    }
    if (!blastQuery) {
      const cds = activeConstruct.features.find(
        (f) => (f.type === "CDS" || f.type === "reporter") && f.segments.length > 0,
      );
      const fallback = cds
        ? extractFeatureSequence(activeConstruct.sequence, cds).slice(0, 450)
        : activeConstruct.sequence.slice(0, 300);
      if (fallback) {
        setBlastQuery(fallback);
        setBlastProgram(activeConstruct.moleculeType === "protein" ? "blastp" : "blastn");
      }
    }
  }, [isOpen, activeConstruct, selection]);

  // ── 3. MSA & Tree state ───────────────────────────────────────────────
  const [msaSourceMode, setMsaSourceMode] = useState<"cds" | "constructs" | "custom">("cds");
  const [selectedMsaIds, setSelectedMsaIds] = useState<string[]>([]);
  const [customMsaFasta, setCustomMsaFasta] = useState(
    ">eGFP_WT\nATGGTGAGCAAGGGCGAGGAGCTGTTCACCGGGGTGGTGCCCATCCTGGTCGAGCTGGACGGCGACGTAAACGGCCACAAGTTCAGCGTGTCCGGCGAGGGCGAGGGCGATGCCACCTACGGCAAGCTGACCCTGAAGTTCATCTGCACCACCGGCAAGCTGCCCGTGCCCTGGCCCACCCTCGTGACCACCCTGACCTATGGCGTGCAGTGCTTC\n>eGFP_Y66H\nATGGTGAGCAAGGGCGAGGAGCTGTTCACCGGGGTGGTGCCCATCCTGGTCGAGCTGGACGGCGACGTAAACGGCCACAAGTTCAGCGTGTCCGGCGAGGGCGAGGGCGATGCCACCTACGGCAAGCTGACCCTGAAGTTCATCTGCACCACCGGCAAGCTGCCCGTGCCCTGGCCCACCCTCGTGACCACCCTGACCCATGGCGTGCAGTGCTTC\n>mCherry_like\nATGGTGAGCAAGGGCGAGGAGGATAACATGGCCATCATCAAGGAGTTCATGCGCTTCAAGGTGCACATGGAGGGCTCCGTGAACGGCCACGAGTTCGAGATCGAGGGCGAGGGCGAGGGCCGCCCCTACGAGGGCACCCAGACCGCCAAGCTGAAGGTGACCAAGGGTGGCCCCCTGCCCTTCGCCTGGGACATCCTGTCCCCTCAGTTCATGTAC",
  );
  const [msaTrimLong, setMsaTrimLong] = useState(true);
  const [msaAlphabet, setMsaAlphabet] = useState<"auto" | "dna" | "rna" | "protein">("auto");
  const [msaColorMode, setMsaColorMode] = useState<MsaColorMode>("nucleotide");
  const [treeMethod, setTreeMethod] = useState<TreeMethod>("neighbor_joining");
  const [distanceModel, setDistanceModel] = useState<DistanceModel>("jukes_cantor");
  const [cladogram, setCladogram] = useState(false);
  const [msaResult, setMsaResult] = useState<MsaFullResult | null>(null);
  const [msaError, setMsaError] = useState<string | null>(null);

  const msaCanvasRef = useRef<MsaCanvasHandle | null>(null);
  const phyloCanvasRef = useRef<PhyloTreeCanvasHandle | null>(null);

  const msaCandidates = useMemo(() => {
    if (msaSourceMode === "constructs") {
      return constructs.map((c) => ({
        id: `construct:${c.id}`,
        name: c.name,
        length: c.sequence.length,
        meta: `${c.sequence.length.toLocaleString()} ${c.moleculeType === "protein" ? "aa" : "bp"}`,
        sequence: c.sequence,
      }));
    }
    const items: Array<{
      id: string;
      name: string;
      length: number;
      meta: string;
      sequence: string;
    }> = [];
    for (const c of constructs) {
      if (c.moleculeType === "protein") {
        items.push({
          id: `prot:${c.id}`,
          name: `${c.name} (protein)`,
          length: c.sequence.length,
          meta: `${c.sequence.length.toLocaleString()} aa`,
          sequence: c.sequence,
        });
        continue;
      }
      for (const f of c.features) {
        if ((f.type === "CDS" || f.type === "reporter") && f.segments.length > 0) {
          const seq = extractFeatureSequence(c.sequence, f);
          if (seq.length >= 30) {
            items.push({
              id: `feat:${c.id}:${f.id}`,
              name: `${f.name} (${c.name})`,
              length: seq.length,
              meta: `${seq.length.toLocaleString()} bp · ${f.strand === -1 ? "−" : "+"}`,
              sequence: seq,
            });
          }
        }
      }
    }
    return items;
  }, [constructs, msaSourceMode]);

  useEffect(() => {
    if (msaSourceMode === "custom") return;
    setSelectedMsaIds((prev) => {
      const valid = prev.filter((id) => msaCandidates.some((c) => c.id === id));
      if (valid.length >= 2) return valid;
      return msaCandidates.slice(0, Math.min(4, msaCandidates.length)).map((c) => c.id);
    });
  }, [msaCandidates, msaSourceMode]);

  const phyloTree: PhyloTreeResult | null = useMemo(() => {
    if (!msaResult || msaResult.sequences.length < 2) return null;
    return buildPhylogeneticTree(msaResult.sequences, {
      method: treeMethod,
      model: distanceModel,
    });
  }, [msaResult, treeMethod, distanceModel]);

  // ── 4. Synthesis QC state ─────────────────────────────────────────────
  const activeCdsFeatures = useMemo(() => {
    if (!activeConstruct || activeConstruct.moleculeType === "protein") return [];
    return activeConstruct.features.filter(
      (f) => (f.type === "CDS" || f.type === "reporter") && f.segments.length > 0,
    );
  }, [activeConstruct]);

  const [synthTargetId, setSynthTargetId] = useState<string>("__first_cds__");
  const [synthForbidden, setSynthForbidden] = useState<string[]>(["BsaI", "BsmBI", "BbsI"]);
  const [synthOrganism, setSynthOrganism] = useState<TargetOrganism>("human");
  const [synthFixError, setSynthFixError] = useState<string | null>(null);

  const resolvedSynthFeature: Feature | null = useMemo(() => {
    if (!activeConstruct) return null;
    if (synthTargetId === "__whole__") return null;
    if (synthTargetId === "__first_cds__") return activeCdsFeatures[0] ?? null;
    return activeCdsFeatures.find((f) => f.id === synthTargetId) ?? activeCdsFeatures[0] ?? null;
  }, [activeConstruct, synthTargetId, activeCdsFeatures]);

  const synthesisReport = useMemo(() => {
    if (!activeConstruct || activeConstruct.moleculeType === "protein") return null;
    const seq = resolvedSynthFeature
      ? extractFeatureSequence(activeConstruct.sequence, resolvedSynthFeature)
      : activeConstruct.sequence;
    return screenForSynthesis(seq, { forbiddenEnzymes: synthForbidden });
  }, [activeConstruct, resolvedSynthFeature, synthForbidden]);

  // ── 5. Calculators state ──────────────────────────────────────────────
  const [calcTab, setCalcTab] = useState<CalcSubTab>("cloning");

  // 5a. Cloning Mix
  const [cloneMethod, setCloneMethod] = useState<"gibson" | "golden_gate" | "ligation">("gibson");
  const [vectorName, setVectorName] = useState("Vector");
  const [vectorLengthBp, setVectorLengthBp] = useState(5000);
  const [vectorMassNg, setVectorMassNg] = useState(50);
  const [vectorConcNgUl, setVectorConcNgUl] = useState(50);
  const [cloneRxnVol, setCloneRxnVol] = useState(20);
  const [cloneRxnCount, setCloneRxnCount] = useState(1);
  const [cloneOverage, setCloneOverage] = useState(true);
  const [cloneInserts, setCloneInserts] = useState<CloningMixInsertInput[]>([
    { name: "Insert_1", lengthBp: 750, concentrationNgUl: 25, molarRatio: 2 },
  ]);

  // 5b. Unit Converter
  const [convMolecule, setConvMolecule] = useState<"dsDNA" | "ssDNA" | "RNA">("dsDNA");
  const [convLengthNt, setConvLengthNt] = useState(5000);
  const [convUnit, setConvUnit] = useState<"ng_per_ul" | "nM">("ng_per_ul");
  const [convValue, setConvValue] = useState(100);

  // 5c. Oligo Resuspension
  const [oligoYieldNmol, setOligoYieldNmol] = useState(25);
  const [oligoStockUm, setOligoStockUm] = useState(100);
  const [oligoWorkingUm, setOligoWorkingUm] = useState(10);
  const [oligoWorkingVolUl, setOligoWorkingVolUl] = useState(100);

  // 5d. Serial Dilution
  const [dilStartConc, setDilStartConc] = useState(100);
  const [dilUnitLabel, setDilUnitLabel] = useState("µM");
  const [dilFactor, setDilFactor] = useState(3);
  const [dilSteps, setDilSteps] = useState(8);
  const [dilFinalVol, setDilFinalVol] = useState(100);

  // 5e. Vendor Order
  const [vendor, setVendor] = useState<CommercialVendor>("idt");
  const [vendorScale, setVendorScale] = useState<PrimerOrderEntry["scale"]>("25nm");
  const [vendorPurif, setVendorPurif] = useState<PrimerOrderEntry["purification"]>("STD");
  const [excludedOligoKeys, setExcludedOligoKeys] = useState<Set<string>>(new Set());

  // Pre-populate calculator defaults from active construct when modal opens or construct switches
  useEffect(() => {
    if (!isOpen || !activeConstruct) return;
    setVectorName(activeConstruct.name);
    if (activeConstruct.sequence.length > 0) {
      setVectorLengthBp(activeConstruct.sequence.length);
      setConvLengthNt(activeConstruct.sequence.length);
      if (activeConstruct.moleculeType === "RNA") setConvMolecule("RNA");
      else if (activeConstruct.moleculeType === "ssDNA") setConvMolecule("ssDNA");
      else setConvMolecule("dsDNA");
    }
  }, [isOpen, activeConstruct]);

  const cloningMixResult = useMemo(
    () =>
      calculateCloningMix({
        method: cloneMethod,
        vectorName: vectorName || "Vector",
        vectorLengthBp: Math.max(1, vectorLengthBp),
        vectorMassNg: Math.max(0.1, vectorMassNg),
        vectorConcentrationNgUl: Math.max(0.1, vectorConcNgUl),
        inserts: cloneInserts,
        totalReactionVolumeUl: Math.max(5, cloneRxnVol),
        reactionCount: Math.max(1, cloneRxnCount),
        includeTenPercentOverage: cloneOverage,
      }),
    [
      cloneMethod,
      vectorName,
      vectorLengthBp,
      vectorMassNg,
      vectorConcNgUl,
      cloneInserts,
      cloneRxnVol,
      cloneRxnCount,
      cloneOverage,
    ],
  );

  const unitConversionResult = useMemo(
    () =>
      convertNucleicAcidUnits({
        molecule: convMolecule,
        lengthNt: Math.max(1, convLengthNt),
        value: Math.max(0, convValue),
        unit: convUnit,
      }),
    [convMolecule, convLengthNt, convValue, convUnit],
  );

  const oligoResuspResult = useMemo(
    () =>
      calculateOligoResuspension(
        Math.max(0, oligoYieldNmol),
        Math.max(0.1, oligoStockUm),
        Math.max(0.1, oligoWorkingUm),
        Math.max(1, oligoWorkingVolUl),
      ),
    [oligoYieldNmol, oligoStockUm, oligoWorkingUm, oligoWorkingVolUl],
  );

  const serialDilutionRows = useMemo(
    () =>
      calculateSerialDilution({
        startConcentration: Math.max(0, dilStartConc),
        dilutionFactor: Math.max(1.1, dilFactor),
        steps: Math.max(2, Math.min(24, dilSteps)),
        finalVolumePerStepUl: Math.max(1, dilFinalVol),
      }),
    [dilStartConc, dilFactor, dilSteps, dilFinalVol],
  );

  const vaultOligoPool = useMemo(() => {
    const map = new Map<string, PrimerOrderEntry & { key: string }>();
    const combined = [...oligos, ...(activeConstruct?.primers ?? [])];
    for (const p of combined) {
      const seq = p.sequence.toUpperCase().replace(/[^ACGTURYKMSWBDHVN]/g, "");
      if (!seq) continue;
      const key = `${p.name}::${seq}`;
      if (map.has(key)) continue;
      map.set(key, {
        key,
        name: p.name,
        sequence: seq,
        length: seq.length,
        scale: vendorScale,
        purification: vendorPurif,
        tm: p.tm,
        gcPercent: p.gcPercent,
        notes: p.notes,
      });
    }
    return Array.from(map.values());
  }, [oligos, activeConstruct, vendorScale, vendorPurif]);

  const activeVendorEntries = useMemo(
    () => vaultOligoPool.filter((o) => !excludedOligoKeys.has(o.key)),
    [vaultOligoPool, excludedOligoKeys],
  );

  const vendorExportResult = useMemo(
    () => exportCommercialVendorOrder(activeVendorEntries, vendor),
    [activeVendorEntries, vendor],
  );

  if (!isOpen) return null;

  const isDark = theme === "dark";
  const currentDbMeta = DB_SOURCES.find((d) => d.id === dbSource) ?? DB_SOURCES[0];

  // ── Action Handlers ───────────────────────────────────────────────────
  const handleDbSearchOrFetch = async (overrideQuery?: string) => {
    const q = (overrideQuery ?? dbQuery).trim();
    if (!q) return;
    setDbError(null);
    setDbLoading(true);
    const transport = createIntegrationTransport();
    try {
      if (dbSource === "ncbi") {
        const hits = await searchNcbiNucleotide(q, 12, transport);
        setDbHits(hits);
        if (hits.length === 0) {
          setDbError(`No NCBI Nucleotide records found for "${q}". Try Direct Fetch if you have an exact accession.`);
        }
      } else if (dbSource === "uniprot") {
        const hits = await searchUniProt(q, 12, transport);
        setDbHits(hits);
        if (hits.length === 0) {
          setDbError(`No UniProt entries found for "${q}".`);
        }
      } else if (dbSource === "addgene") {
        const res = await fetchAddgenePlasmid(q, transport);
        addConstruct(res.construct, true);
        setLastDbImport(res);
        addToast({
          kind: "success",
          title: `Imported ${res.construct.name}`,
          description: `${res.accession} (${res.construct.sequence.length.toLocaleString()} bp)`,
        });
      } else if (dbSource === "ensembl") {
        const res = await fetchEnsemblGene(q, ensemblSpecies, transport);
        addConstruct(res.construct, true);
        setLastDbImport(res);
        addToast({
          kind: "success",
          title: `Imported ${res.construct.name}`,
          description: `${res.accession} (${res.construct.features.length} exon/intron/CDS features)`,
        });
      } else if (dbSource === "igem") {
        const res = await fetchIgemPart(q, transport);
        addConstruct(res.construct, true);
        setLastDbImport(res);
        addToast({
          kind: "success",
          title: `Imported ${res.construct.name}`,
          description: `iGEM ${res.accession} (${res.construct.sequence.length.toLocaleString()} bp)`,
        });
      }
    } catch (err) {
      setDbError(err instanceof Error ? err.message : String(err));
    } finally {
      setDbLoading(false);
    }
  };

  const handleImportSearchHit = async (hit: PublicDbSearchHit) => {
    setDbError(null);
    setDbImportingId(hit.id);
    const transport = createIntegrationTransport();
    try {
      const res =
        hit.source === "ncbi"
          ? await fetchNcbiGenBank(hit.id, transport)
          : await fetchUniProtEntry(hit.id, transport);
      addConstruct(res.construct, true);
      setLastDbImport(res);
      addToast({
        kind: "success",
        title: `Imported ${res.construct.name}`,
        description: `${res.source.toUpperCase()} ${res.accession} (${res.construct.sequence.length.toLocaleString()} ${res.construct.moleculeType === "protein" ? "aa" : "bp"})`,
      });
    } catch (err) {
      setDbError(err instanceof Error ? err.message : String(err));
    } finally {
      setDbImportingId(null);
    }
  };

  const handleDirectFetchAccession = async () => {
    const q = dbQuery.trim();
    if (!q || (dbSource !== "ncbi" && dbSource !== "uniprot")) return;
    setDbError(null);
    setDbImportingId(q);
    const transport = createIntegrationTransport();
    try {
      const res =
        dbSource === "ncbi"
          ? await fetchNcbiGenBank(q, transport)
          : await fetchUniProtEntry(q, transport);
      addConstruct(res.construct, true);
      setLastDbImport(res);
      addToast({
        kind: "success",
        title: `Imported ${res.construct.name}`,
        description: `${res.source.toUpperCase()} ${res.accession}`,
      });
    } catch (err) {
      setDbError(err instanceof Error ? err.message : String(err));
    } finally {
      setDbImportingId(null);
    }
  };

  const handleRunLocalBlast = () => {
    const clean = blastQuery.trim();
    if (!clean) return;
    const res = runLocalBlast(clean, constructs, {
      program: blastProgram,
      maxEValue: blastMaxEValue,
      minIdentityPercent: blastMinIdentity,
      excludeConstructId: blastExcludeSelf ? activeConstruct?.id : undefined,
    });
    setBlastResult(res);
    setSelectedHitIdx(0);
  };

  const handleSubmitNcbiBlast = async () => {
    const clean = blastQuery.trim();
    if (!clean) return;
    setNcbiBlastError(null);
    setNcbiBlastLoading(true);
    try {
      const job = await submitNcbiBlast(
        clean,
        { program: blastProgram },
        createIntegrationTransport(),
      );
      setNcbiBlastJob(job);
      addToast({
        kind: "success",
        title: "Submitted to NCBI Remote BLAST",
        description: `RID: ${job.rid} (est. ~${job.rtoeSeconds}s)`,
      });
    } catch (err) {
      setNcbiBlastError(err instanceof Error ? err.message : String(err));
    } finally {
      setNcbiBlastLoading(false);
    }
  };

  const handleFocusBlastHit = (hit: BlastHspHit) => {
    selectConstruct(hit.subjectId);
    const wraps = hit.subjectEnd < hit.subjectStart;
    selectRange(hit.subjectStart, hit.subjectEnd, wraps, true);
    onClose();
  };

  const handleRunMsa = () => {
    setMsaError(null);
    const maxLen = msaTrimLong ? 2500 : 12000;
    const inputs =
      msaSourceMode === "custom"
        ? parseInlineFasta(customMsaFasta)
        : msaCandidates
            .filter((c) => selectedMsaIds.includes(c.id))
            .map((c) => ({
              id: c.id,
              name: c.name,
              sequence: c.sequence.slice(0, maxLen),
            }));

    if (inputs.length < 2) {
      setMsaError("Select or paste at least 2 sequences to run Multiple Sequence Alignment.");
      return;
    }

    try {
      const result = alignMultipleSequences(inputs, { alphabet: msaAlphabet });
      setMsaResult(result);
    } catch (err) {
      setMsaError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleFocusSynthesisIssue = (start: number, end: number) => {
    if (!activeConstruct) return;
    if (resolvedSynthFeature && resolvedSynthFeature.segments.length > 0) {
      const mapped = mapFeatureOffsetToConstructRange(
        resolvedSynthFeature,
        start,
        end,
        activeConstruct.sequence.length,
        activeConstruct.topology,
      );
      selectRange(mapped.start, mapped.end, mapped.wrapsOrigin, true);
      onClose();
      return;
    }
    selectRange(start, Math.max(start + 1, end), false, true);
    onClose();
  };

  const handleFixSynthesisSilently = () => {
    if (!activeConstruct) return;
    setSynthFixError(null);
    try {
      const opt = makeSynthesizable(activeConstruct, {
        featureId: resolvedSynthFeature?.id,
        organism: synthOrganism,
        forbiddenEnzymes: synthForbidden,
      });
      proposeBioEdit(opt.proposal, true);
      addToast({
        kind: "success",
        title: "Silent Synthesis Optimization Ready",
        description: `Manufacturability score ${opt.beforeReport.manufacturabilityScore} → ${opt.afterReport.manufacturabilityScore}/100 (100% protein identity)`,
      });
      onClose();
    } catch (err) {
      setSynthFixError(err instanceof Error ? err.message : String(err));
    }
  };

  const selectedHit = blastResult?.hits[selectedHitIdx] ?? null;

  // Shared surface tokens matching BioProposalDrawer
  const panelBg = isDark
    ? "border-slate-800 bg-slate-900/50"
    : "border-slate-200 bg-slate-50";
  const inputClass = `h-8 px-2.5 rounded-md border text-xs outline-none focus:ring-1 focus:ring-indigo-500 ${
    isDark
      ? "bg-slate-950 border-slate-700 text-slate-100 placeholder:text-slate-500"
      : "bg-white border-slate-300 text-slate-900 placeholder:text-slate-400"
  }`;
  const subtleBtnClass = `h-7 px-2.5 rounded-md border text-[11px] font-medium inline-flex items-center gap-1.5 cursor-pointer transition-colors ${
    isDark
      ? "border-slate-700 bg-slate-900 hover:bg-slate-800 text-slate-200"
      : "border-slate-300 bg-white hover:bg-slate-100 text-slate-800"
  }`;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/55 backdrop-blur-[2px] p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label="Bioinformatics & Bench Tools"
        tabIndex={-1}
        className={`w-full max-w-5xl h-[86vh] rounded-xl border shadow-2xl flex flex-col overflow-hidden ${
          isDark
            ? "bg-[#11151E] border-slate-700/80 text-slate-100"
            : "bg-white border-slate-200 text-slate-900"
        }`}
      >
        {/* Header */}
        <div
          className={`px-4 py-3 border-b flex items-center justify-between gap-3 ${
            isDark ? "border-slate-800 bg-[#0D1118]" : "border-slate-200 bg-slate-50"
          }`}
        >
          <div className="flex items-center gap-2.5 min-w-0">
            <FlaskConical className="w-4 h-4 text-indigo-400 shrink-0" />
            <div className="min-w-0">
              <div className="font-semibold text-sm truncate">
                Molecular Bio & Bench Tools
              </div>
              <div
                className={`text-[11px] truncate ${
                  isDark ? "text-slate-400" : "text-slate-600"
                }`}
              >
                {activeConstruct
                  ? `Active: ${activeConstruct.name} (${activeConstruct.sequence.length.toLocaleString()} ${activeConstruct.moleculeType === "protein" ? "aa" : "bp"} ${activeConstruct.topology})`
                  : "No active construct selected"}
              </div>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-md hover:bg-slate-500/20 cursor-pointer"
            aria-label="Close Bioinformatics Tools"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Top Tab Navigation */}
        <div
          role="tablist"
          aria-label="Bioinformatics Tool Tabs"
          className={`px-4 pt-2 border-b flex items-center gap-1 overflow-x-auto ${
            isDark ? "border-slate-800 bg-[#0D1118]" : "border-slate-200 bg-slate-50"
          }`}
        >
          {TAB_CONFIG.map((tab) => {
            const Icon = tab.icon;
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setActiveTab(tab.id)}
                className={`px-3 py-2 text-xs font-medium inline-flex items-center gap-1.5 border-b-2 transition-colors whitespace-nowrap cursor-pointer ${
                  active
                    ? isDark
                      ? "border-indigo-400 text-indigo-300 bg-indigo-500/10 rounded-t-md"
                      : "border-indigo-600 text-indigo-700 bg-indigo-50/70 rounded-t-md"
                    : isDark
                      ? "border-transparent text-slate-400 hover:text-slate-200"
                      : "border-transparent text-slate-600 hover:text-slate-900"
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                {tab.label}
              </button>
            );
          })}
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-4 text-xs space-y-4">
          {/* ═══════════════════════════════════════════════════════════════ */}
          {/* TAB 1: PUBLIC DBs                                               */}
          {/* ═══════════════════════════════════════════════════════════════ */}
          {activeTab === "databases" && (
            <div className="space-y-4">
              {/* Source Pills */}
              <div className="flex flex-wrap items-center gap-1.5">
                {DB_SOURCES.map((src) => {
                  const selected = dbSource === src.id;
                  return (
                    <button
                      key={src.id}
                      type="button"
                      onClick={() => {
                        setDbSource(src.id);
                        setDbHits([]);
                        setDbError(null);
                      }}
                      className={`px-3 py-1.5 rounded-full text-xs font-medium border cursor-pointer transition-colors ${
                        selected
                          ? "bg-indigo-600 border-indigo-500 text-white shadow-sm"
                          : isDark
                            ? "border-slate-700 bg-slate-900 text-slate-300 hover:bg-slate-800"
                            : "border-slate-300 bg-white text-slate-700 hover:bg-slate-100"
                      }`}
                    >
                      {src.label}
                    </button>
                  );
                })}
              </div>

              {/* Search / Fetch Bar */}
              <div className={`p-3 rounded-lg border space-y-2.5 ${panelBg}`}>
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="text"
                    value={dbQuery}
                    onChange={(e) => setDbQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") void handleDbSearchOrFetch();
                    }}
                    placeholder={currentDbMeta.placeholder}
                    className={`${inputClass} flex-1 min-w-[220px]`}
                  />

                  {dbSource === "ensembl" && (
                    <select
                      value={ensemblSpecies}
                      onChange={(e) => setEnsemblSpecies(e.target.value)}
                      className={inputClass}
                      aria-label="Ensembl Species"
                    >
                      {ENSEMBL_SPECIES.map((sp) => (
                        <option key={sp.id} value={sp.id}>
                          {sp.label}
                        </option>
                      ))}
                    </select>
                  )}

                  <button
                    type="button"
                    disabled={offline || dbLoading || !dbQuery.trim()}
                    onClick={() => void handleDbSearchOrFetch()}
                    className="h-8 px-3.5 rounded-md bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    {dbLoading ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : currentDbMeta.supportsSearch ? (
                      <Search className="w-3.5 h-3.5" />
                    ) : (
                      <Download className="w-3.5 h-3.5" />
                    )}
                    {currentDbMeta.supportsSearch ? "Search" : "Fetch & Import"}
                  </button>

                  {currentDbMeta.supportsSearch && (
                    <button
                      type="button"
                      disabled={offline || dbLoading || dbImportingId !== null || !dbQuery.trim()}
                      onClick={() => void handleDirectFetchAccession()}
                      className={subtleBtnClass}
                      title="Fetch exact accession directly without searching"
                    >
                      {dbImportingId === dbQuery.trim() ? (
                        <Loader2 className="w-3 h-3 animate-spin" />
                      ) : (
                        <Download className="w-3 h-3" />
                      )}
                      Direct Import
                    </button>
                  )}
                </div>

                {/* Example chips */}
                <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                  <span className="opacity-60">Examples:</span>
                  {currentDbMeta.examples.map((ex) => (
                    <button
                      key={ex}
                      type="button"
                      onClick={() => {
                        setDbQuery(ex);
                        void handleDbSearchOrFetch(ex);
                      }}
                      className={`px-2 py-0.5 rounded font-mono border cursor-pointer ${
                        isDark
                          ? "border-slate-700 bg-slate-950 text-indigo-300 hover:border-indigo-500"
                          : "border-slate-300 bg-white text-indigo-700 hover:border-indigo-400"
                      }`}
                    >
                      {ex}
                    </button>
                  ))}
                </div>
              </div>

              {dbError && (
                <div
                  className={`p-3 rounded-lg border flex items-start gap-2 ${
                    isDark
                      ? "border-rose-500/35 bg-rose-500/10 text-rose-200"
                      : "border-rose-300 bg-rose-50 text-rose-800"
                  }`}
                >
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-rose-500" />
                  <span>{dbError}</span>
                </div>
              )}

              {/* Last imported success card */}
              {lastDbImport && (
                <div
                  className={`p-3 rounded-lg border flex flex-wrap items-center justify-between gap-3 ${
                    isDark
                      ? "border-emerald-500/35 bg-emerald-500/10"
                      : "border-emerald-300 bg-emerald-50"
                  }`}
                >
                  <div className="flex items-start gap-2 min-w-0">
                    <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0 mt-0.5" />
                    <div className="min-w-0">
                      <div className="font-semibold">
                        Imported &amp; Opened: {lastDbImport.construct.name}
                      </div>
                      <div className="text-[11px] opacity-80">
                        {lastDbImport.source.toUpperCase()} · {lastDbImport.accession} ·{" "}
                        {lastDbImport.construct.sequence.length.toLocaleString()}{" "}
                        {lastDbImport.construct.moleculeType === "protein" ? "aa" : "bp"} ·{" "}
                        {lastDbImport.construct.features.length} features
                      </div>
                      {(lastDbImport.alphaFoldId ||
                        (lastDbImport.pdbIds && lastDbImport.pdbIds.length > 0)) && (
                        <div className="mt-1.5 flex flex-wrap gap-1.5">
                          {lastDbImport.alphaFoldId && (
                            <ExternalLinkAnchor
                              href={`https://alphafold.ebi.ac.uk/entry/${encodeURIComponent(lastDbImport.alphaFoldId)}`}
                              target="_blank"
                              rel="noreferrer"
                              className="px-2 py-0.5 rounded text-[10px] font-mono bg-indigo-500/20 text-indigo-300 border border-indigo-500/30 inline-flex items-center gap-1 hover:underline"
                            >
                              AlphaFold: {lastDbImport.alphaFoldId}
                              <ExternalLink className="w-2.5 h-2.5" />
                            </ExternalLinkAnchor>
                          )}
                          {lastDbImport.pdbIds?.slice(0, 4).map((pdb) => (
                            <ExternalLinkAnchor
                              key={pdb}
                              href={`https://www.rcsb.org/structure/${encodeURIComponent(pdb)}`}
                              target="_blank"
                              rel="noreferrer"
                              className="px-2 py-0.5 rounded text-[10px] font-mono bg-sky-500/20 text-sky-300 border border-sky-500/30 inline-flex items-center gap-1 hover:underline"
                            >
                              PDB: {pdb}
                              <ExternalLink className="w-2.5 h-2.5" />
                            </ExternalLinkAnchor>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <ExternalLinkAnchor
                      href={lastDbImport.externalUrl}
                      target="_blank"
                      rel="noreferrer"
                      className={subtleBtnClass}
                    >
                      Source
                      <ExternalLink className="w-3 h-3" />
                    </ExternalLinkAnchor>
                    <button
                      type="button"
                      onClick={onClose}
                      className="h-7 px-3 rounded-md bg-emerald-600 hover:bg-emerald-500 text-white text-[11px] font-semibold cursor-pointer"
                    >
                      View Construct
                    </button>
                  </div>
                </div>
              )}

              {/* Search Hit List (NCBI / UniProt) */}
              {dbHits.length > 0 && (
                <div className="space-y-1.5">
                  <div className="text-[11px] font-semibold uppercase tracking-wider opacity-70">
                    Search Results ({dbHits.length})
                  </div>
                  <div className="space-y-1.5">
                    {dbHits.map((hit) => {
                      const importing = dbImportingId === hit.id;
                      return (
                        <div
                          key={`${hit.source}-${hit.id}`}
                          className={`p-2.5 rounded-lg border flex items-center justify-between gap-3 ${panelBg}`}
                        >
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2 flex-wrap">
                              <span className="font-mono font-semibold text-indigo-400">
                                {hit.id}
                              </span>
                              {hit.length !== undefined && (
                                <span className="px-1.5 py-0.5 rounded text-[10px] font-mono bg-slate-500/15">
                                  {hit.length.toLocaleString()}{" "}
                                  {hit.moleculeType === "protein" ? "aa" : "bp"}
                                </span>
                              )}
                              {hit.organism && (
                                <span className="text-[11px] italic opacity-75 truncate">
                                  {hit.organism}
                                </span>
                              )}
                            </div>
                            <div className="mt-0.5 font-medium truncate">{hit.title}</div>
                            {hit.pdbIds && hit.pdbIds.length > 0 && (
                              <div className="mt-1 flex flex-wrap gap-1">
                                {hit.pdbIds.slice(0, 4).map((p) => (
                                  <span
                                    key={p}
                                    className="px-1.5 py-0.5 rounded text-[10px] font-mono bg-sky-500/15 text-sky-400"
                                  >
                                    PDB:{p}
                                  </span>
                                ))}
                              </div>
                            )}
                          </div>
                          <div className="flex items-center gap-1.5 shrink-0">
                            <ExternalLinkAnchor
                              href={hit.url}
                              target="_blank"
                              rel="noreferrer"
                              className="p-1.5 rounded hover:bg-slate-500/20 opacity-75 hover:opacity-100"
                              aria-label={`Open ${hit.id} externally`}
                            >
                              <ExternalLink className="w-3.5 h-3.5" />
                            </ExternalLinkAnchor>
                            <button
                              type="button"
                              disabled={offline || importing}
                              onClick={() => void handleImportSearchHit(hit)}
                              className="h-7 px-2.5 rounded-md bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer"
                            >
                              {importing ? (
                                <Loader2 className="w-3 h-3 animate-spin" />
                              ) : (
                                <Download className="w-3 h-3" />
                              )}
                              Import
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* ═══════════════════════════════════════════════════════════════ */}
          {/* TAB 2: BLAST                                                    */}
          {/* ═══════════════════════════════════════════════════════════════ */}
          {activeTab === "blast" && (
            <div className="space-y-4">
              <div className={`p-3 rounded-lg border space-y-2.5 ${panelBg}`}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="font-semibold">Query Sequence</span>
                    <span className="text-[11px] opacity-65 font-mono">
                      {blastQuery.replace(/[^A-Za-z*]/g, "").length.toLocaleString()} residues
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    {activeConstruct && selection && selection.start !== selection.end && (
                      <button
                        type="button"
                        onClick={() => {
                          const seq = selection.wrapsOrigin
                            ? sliceCircular(
                                activeConstruct.sequence,
                                selection.start,
                                selection.end,
                              )
                            : activeConstruct.sequence.slice(selection.start, selection.end);
                          setBlastQuery(seq);
                        }}
                        className={subtleBtnClass}
                      >
                        Load Selection
                      </button>
                    )}
                    {activeConstruct && activeCdsFeatures[0] && (
                      <button
                        type="button"
                        onClick={() =>
                          setBlastQuery(
                            extractFeatureSequence(
                              activeConstruct.sequence,
                              activeCdsFeatures[0],
                            ),
                          )
                        }
                        className={subtleBtnClass}
                      >
                        Load {activeCdsFeatures[0].name}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setBlastQuery("")}
                      className={subtleBtnClass}
                    >
                      Clear
                    </button>
                  </div>
                </div>

                <textarea
                  rows={4}
                  value={blastQuery}
                  onChange={(e) => setBlastQuery(e.target.value)}
                  placeholder="Paste DNA or protein sequence to BLAST against your entire Vault or NCBI..."
                  className={`w-full p-2.5 rounded-md border font-mono text-[11px] outline-none focus:ring-1 focus:ring-indigo-500 ${
                    isDark
                      ? "bg-slate-950 border-slate-700 text-slate-100"
                      : "bg-white border-slate-300 text-slate-900"
                  }`}
                />

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <select
                      value={blastProgram}
                      onChange={(e) => setBlastProgram(e.target.value as BlastProgram)}
                      className={inputClass}
                      aria-label="BLAST Program"
                    >
                      <option value="blastn">blastn (DNA vs DNA)</option>
                      <option value="blastp">blastp (Protein vs Protein)</option>
                      <option value="blastx">blastx (6-frame DNA vs Protein)</option>
                    </select>

                    <select
                      value={String(blastMaxEValue)}
                      onChange={(e) => setBlastMaxEValue(Number(e.target.value))}
                      className={inputClass}
                      aria-label="Max E-value"
                    >
                      <option value="10">E-value ≤ 10</option>
                      <option value="0.01">E-value ≤ 1e-2</option>
                      <option value="0.00001">E-value ≤ 1e-5</option>
                    </select>

                    <select
                      value={String(blastMinIdentity)}
                      onChange={(e) => setBlastMinIdentity(Number(e.target.value))}
                      className={inputClass}
                      aria-label="Minimum Identity"
                    >
                      <option value="50">Min ID ≥ 50%</option>
                      <option value="70">Min ID ≥ 70%</option>
                      <option value="90">Min ID ≥ 90%</option>
                    </select>

                    <label className="inline-flex items-center gap-1.5 text-[11px] cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={blastExcludeSelf}
                        onChange={(e) => setBlastExcludeSelf(e.target.checked)}
                      />
                      Exclude active construct
                    </label>
                  </div>

                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={offline || ncbiBlastLoading || !blastQuery.trim()}
                      onClick={() => void handleSubmitNcbiBlast()}
                      className={subtleBtnClass}
                    >
                      {ncbiBlastLoading ? (
                        <Loader2 className="w-3 h-3 animate-spin" />
                      ) : (
                        <ExternalLink className="w-3 h-3" />
                      )}
                      Submit to NCBI BLAST
                    </button>

                    <button
                      type="button"
                      disabled={!blastQuery.trim()}
                      onClick={handleRunLocalBlast}
                      className="h-8 px-3.5 rounded-md bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                    >
                      <Play className="w-3.5 h-3.5" />
                      Run Local Vault BLAST
                    </button>
                  </div>
                </div>
              </div>

              {ncbiBlastError && (
                <div
                  className={`p-2.5 rounded-lg border text-rose-400 ${
                    isDark ? "border-rose-500/35 bg-rose-500/10" : "border-rose-300 bg-rose-50 text-rose-700"
                  }`}
                >
                  {ncbiBlastError}
                </div>
              )}

              {ncbiBlastJob && (
                <div
                  className={`p-3 rounded-lg border flex flex-wrap items-center justify-between gap-2 ${
                    isDark
                      ? "border-sky-500/35 bg-sky-500/10 text-sky-200"
                      : "border-sky-300 bg-sky-50 text-sky-900"
                  }`}
                >
                  <div>
                    <span className="font-semibold">NCBI Remote BLAST Submitted · </span>
                    <span className="font-mono">RID {ncbiBlastJob.rid}</span> (est.{" "}
                    {ncbiBlastJob.rtoeSeconds}s)
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void copyToClipboard(ncbiBlastJob.rid, "NCBI BLAST RID")}
                      className={subtleBtnClass}
                    >
                      <Copy className="w-3 h-3" />
                      Copy RID
                    </button>
                    <ExternalLinkAnchor
                      href={ncbiBlastJob.statusUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="h-7 px-2.5 rounded-md bg-sky-600 hover:bg-sky-500 text-white text-[11px] font-semibold inline-flex items-center gap-1"
                    >
                      Open Results
                      <ExternalLink className="w-3 h-3" />
                    </ExternalLinkAnchor>
                  </div>
                </div>
              )}

              {blastResult && (
                <div className="space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                    <div className="font-semibold uppercase tracking-wider opacity-70">
                      Local Vault Hits ({blastResult.hits.length})
                    </div>
                    <div className="opacity-70 font-mono">
                      {blastResult.program} · {blastResult.subjectsScanned} subjects (
                      {blastResult.databaseSize.toLocaleString()} nt/aa) ·{" "}
                      {blastResult.elapsedMs} ms
                    </div>
                  </div>

                  {blastResult.hits.length === 0 ? (
                    <div className={`p-4 rounded-lg border text-center opacity-75 ${panelBg}`}>
                      No significant local alignments met E-value ≤ {blastMaxEValue} and % identity
                      ≥ {blastMinIdentity}%.
                    </div>
                  ) : (
                    <>
                      <div
                        className={`rounded-lg border overflow-hidden ${
                          isDark ? "border-slate-800" : "border-slate-200"
                        }`}
                      >
                        <table className="w-full text-left border-collapse">
                          <thead
                            className={`text-[10px] uppercase tracking-wider ${
                              isDark
                                ? "bg-slate-900/90 text-slate-400"
                                : "bg-slate-100 text-slate-600"
                            }`}
                          >
                            <tr>
                              <th className="px-3 py-2">Subject Construct</th>
                              <th className="px-2 py-2">Strand</th>
                              <th className="px-2 py-2">Subject Span</th>
                              <th className="px-2 py-2 text-right">% Identity</th>
                              <th className="px-2 py-2 text-right">Cov %</th>
                              <th className="px-2 py-2 text-right">Bit Score</th>
                              <th className="px-2 py-2 text-right">E-value</th>
                              <th className="px-3 py-2 text-right">Action</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-800/40 font-mono text-[11px]">
                            {blastResult.hits.map((hit, idx) => {
                              const isSel = idx === selectedHitIdx;
                              return (
                                <tr
                                  key={`${hit.subjectId}-${hit.subjectStart}-${hit.strand}-${idx}`}
                                  onClick={() => setSelectedHitIdx(idx)}
                                  className={`cursor-pointer transition-colors ${
                                    isSel
                                      ? isDark
                                        ? "bg-indigo-500/15"
                                        : "bg-indigo-50"
                                      : isDark
                                        ? "hover:bg-slate-800/50"
                                        : "hover:bg-slate-50"
                                  }`}
                                >
                                  <td className="px-3 py-2 font-sans font-medium">
                                    {hit.subjectName}
                                  </td>
                                  <td className="px-2 py-2">
                                    {hit.frame
                                      ? `f${hit.frame > 0 ? `+${hit.frame}` : hit.frame}`
                                      : hit.strand === 1
                                        ? "+"
                                        : "−"}
                                  </td>
                                  <td className="px-2 py-2">
                                    {hit.subjectStart + 1}..{hit.subjectEnd}
                                  </td>
                                  <td className="px-2 py-2 text-right font-semibold text-emerald-400">
                                    {hit.identityPercent.toFixed(1)}%
                                  </td>
                                  <td className="px-2 py-2 text-right">
                                    {hit.queryCoveragePercent.toFixed(1)}%
                                  </td>
                                  <td className="px-2 py-2 text-right">{hit.bitScore.toFixed(1)}</td>
                                  <td className="px-2 py-2 text-right">
                                    {formatEValue(hit.eValue)}
                                  </td>
                                  <td className="px-3 py-2 text-right font-sans">
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        handleFocusBlastHit(hit);
                                      }}
                                      className="inline-flex items-center gap-1 text-indigo-400 hover:underline font-medium cursor-pointer"
                                    >
                                      <Target className="w-3 h-3" />
                                      Focus
                                    </button>
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>

                      {/* Alignment Preview */}
                      {selectedHit && (
                        <div className={`p-3 rounded-lg border space-y-1.5 ${panelBg}`}>
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="font-semibold">
                              Alignment Preview: {selectedHit.subjectName} (
                              {selectedHit.matches}/{selectedHit.alignmentLength} matches ·{" "}
                              {selectedHit.mismatches} mismatches · {selectedHit.gaps} gaps)
                            </div>
                            <button
                              type="button"
                              onClick={() => handleFocusBlastHit(selectedHit)}
                              className="h-7 px-2.5 rounded-md bg-indigo-600 hover:bg-indigo-500 text-white text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer"
                            >
                              <Target className="w-3 h-3" />
                              Focus Subject Construct
                            </button>
                          </div>
                          <div
                            className={`p-2.5 rounded border overflow-x-auto font-mono text-[11px] leading-snug whitespace-pre ${
                              isDark
                                ? "bg-slate-950 border-slate-800 text-slate-200"
                                : "bg-white border-slate-200 text-slate-900"
                            }`}
                          >
                            {`Query   ${String(selectedHit.queryStart + 1).padStart(6, " ")}  ${selectedHit.alignedQuery.slice(0, 120)}${selectedHit.alignedQuery.length > 120 ? "…" : ""}\n`}
                            {`                ${selectedHit.matchLine.slice(0, 120)}\n`}
                            {`Subject ${String(selectedHit.subjectStart + 1).padStart(6, " ")}  ${selectedHit.alignedSubject.slice(0, 120)}${selectedHit.alignedSubject.length > 120 ? "…" : ""}`}
                          </div>
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}
            </div>
          )}

          {/* ═══════════════════════════════════════════════════════════════ */}
          {/* TAB 3: MSA & PHYLOGENETIC TREE                                  */}
          {/* ═══════════════════════════════════════════════════════════════ */}
          {activeTab === "msa" && (
            <div className="space-y-4">
              {/* Sequence Picker + Alignment Options */}
              <div className={`p-3 rounded-lg border space-y-3 ${panelBg}`}>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    {(
                      [
                        { id: "cds", label: "Vault CDS / Proteins" },
                        { id: "constructs", label: "Full Constructs" },
                        { id: "custom", label: "Custom FASTA" },
                      ] as const
                    ).map((m) => (
                      <button
                        key={m.id}
                        type="button"
                        onClick={() => setMsaSourceMode(m.id)}
                        className={`px-2.5 py-1 rounded text-[11px] font-medium border cursor-pointer ${
                          msaSourceMode === m.id
                            ? "bg-indigo-600 border-indigo-500 text-white"
                            : isDark
                              ? "border-slate-700 bg-slate-900 text-slate-300"
                              : "border-slate-300 bg-white text-slate-700"
                        }`}
                      >
                        {m.label}
                      </button>
                    ))}
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <select
                      value={msaAlphabet}
                      onChange={(e) =>
                        setMsaAlphabet(e.target.value as "auto" | "dna" | "rna" | "protein")
                      }
                      className={inputClass}
                      aria-label="MSA Alphabet"
                    >
                      <option value="auto">Auto Alphabet</option>
                      <option value="dna">DNA</option>
                      <option value="rna">RNA</option>
                      <option value="protein">Protein (BLOSUM62)</option>
                    </select>

                    <select
                      value={treeMethod}
                      onChange={(e) => setTreeMethod(e.target.value as TreeMethod)}
                      className={inputClass}
                      aria-label="Tree Reconstruction Method"
                    >
                      <option value="neighbor_joining">Neighbor-Joining (NJ)</option>
                      <option value="upgma">UPGMA</option>
                    </select>

                    <select
                      value={distanceModel}
                      onChange={(e) => setDistanceModel(e.target.value as DistanceModel)}
                      className={inputClass}
                      aria-label="Evolutionary Distance Model"
                    >
                      <option value="jukes_cantor">Jukes-Cantor (JC69)</option>
                      <option value="kimura_2p">Kimura 2-Parameter (K2P)</option>
                      <option value="p_distance">p-distance</option>
                      <option value="poisson">Poisson (Protein)</option>
                    </select>
                  </div>
                </div>

                {msaSourceMode === "custom" ? (
                  <textarea
                    rows={5}
                    value={customMsaFasta}
                    onChange={(e) => setCustomMsaFasta(e.target.value)}
                    placeholder="Paste 2+ sequences in FASTA format..."
                    className={`w-full p-2.5 rounded-md border font-mono text-[11px] outline-none focus:ring-1 focus:ring-indigo-500 ${
                      isDark
                        ? "bg-slate-950 border-slate-700 text-slate-100"
                        : "bg-white border-slate-300 text-slate-900"
                    }`}
                  />
                ) : (
                  <div className="space-y-2">
                    <div className="max-h-32 overflow-y-auto grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-1.5">
                      {msaCandidates.map((cand) => {
                        const checked = selectedMsaIds.includes(cand.id);
                        return (
                          <label
                            key={cand.id}
                            className={`flex items-center justify-between gap-2 px-2.5 py-1.5 rounded border cursor-pointer select-none ${
                              checked
                                ? isDark
                                  ? "border-indigo-500/60 bg-indigo-500/15"
                                  : "border-indigo-400 bg-indigo-50"
                                : isDark
                                  ? "border-slate-800 bg-slate-950/60"
                                  : "border-slate-200 bg-white"
                            }`}
                          >
                            <div className="flex items-center gap-2 min-w-0">
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() =>
                                  setSelectedMsaIds((prev) =>
                                    prev.includes(cand.id)
                                      ? prev.filter((id) => id !== cand.id)
                                      : [...prev, cand.id],
                                  )
                                }
                              />
                              <span className="truncate font-medium">{cand.name}</span>
                            </div>
                            <span className="text-[10px] font-mono opacity-65 shrink-0">
                              {cand.meta}
                            </span>
                          </label>
                        );
                      })}
                      {msaCandidates.length === 0 && (
                        <div className="col-span-full opacity-70 py-2">
                          No sequences available in this category. Try switching to Full Constructs
                          or Custom FASTA.
                        </div>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <label className="inline-flex items-center gap-1.5 text-[11px] opacity-80 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={msaTrimLong}
                          onChange={(e) => setMsaTrimLong(e.target.checked)}
                        />
                        Cap sequences at 2,500 bp for responsive interactive alignment
                      </label>
                      <button
                        type="button"
                        onClick={handleRunMsa}
                        className="h-8 px-3.5 rounded-md bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                      >
                        <Play className="w-3.5 h-3.5" />
                        Run MSA &amp; Build Tree ({selectedMsaIds.length})
                      </button>
                    </div>
                  </div>
                )}

                {msaSourceMode === "custom" && (
                  <div className="flex justify-end">
                    <button
                      type="button"
                      onClick={handleRunMsa}
                      className="h-8 px-3.5 rounded-md bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                    >
                      <Play className="w-3.5 h-3.5" />
                      Run MSA &amp; Build Tree
                    </button>
                  </div>
                )}
              </div>

              {msaError && (
                <div
                  className={`p-2.5 rounded-lg border text-rose-400 ${
                    isDark ? "border-rose-500/35 bg-rose-500/10" : "border-rose-300 bg-rose-50 text-rose-700"
                  }`}
                >
                  {msaError}
                </div>
              )}

              {msaResult && (
                <div className="space-y-4">
                  {/* MSA Canvas Section */}
                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="font-semibold">
                          Multiple Sequence Alignment ({msaResult.sequences.length} seqs ·{" "}
                          {msaResult.alignmentLength.toLocaleString()} cols)
                        </span>
                        <div className="flex items-center gap-1">
                          {(
                            [
                              { id: "nucleotide", label: "Nucleotide" },
                              { id: "clustal", label: "ClustalX" },
                              { id: "diff_ref", label: "Diff vs Ref" },
                            ] as const
                          ).map((cm) => (
                            <button
                              key={cm.id}
                              type="button"
                              onClick={() => setMsaColorMode(cm.id)}
                              className={`px-2 py-0.5 rounded text-[11px] font-medium border cursor-pointer ${
                                msaColorMode === cm.id
                                  ? "bg-indigo-600 border-indigo-500 text-white"
                                  : isDark
                                    ? "border-slate-700 text-slate-300"
                                    : "border-slate-300 text-slate-700"
                              }`}
                            >
                              {cm.label}
                            </button>
                          ))}
                        </div>
                      </div>

                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => msaCanvasRef.current?.downloadSvg()}
                          className={subtleBtnClass}
                        >
                          <Download className="w-3 h-3" />
                          SVG
                        </button>
                        <button
                          type="button"
                          onClick={() => msaCanvasRef.current?.downloadClustal()}
                          className={subtleBtnClass}
                        >
                          <Download className="w-3 h-3" />
                          Clustal .aln
                        </button>
                        <button
                          type="button"
                          onClick={() => msaCanvasRef.current?.downloadAlignedFasta()}
                          className={subtleBtnClass}
                        >
                          <Download className="w-3 h-3" />
                          Aligned .fasta
                        </button>
                      </div>
                    </div>

                    <MsaCanvas
                      ref={msaCanvasRef}
                      msa={msaResult}
                      theme={theme}
                      colorMode={msaColorMode}
                      fontPreset={fontPreset}
                      height={Math.min(340, Math.max(190, msaResult.sequences.length * 24 + 110))}
                    />
                  </div>

                  {/* Phylogenetic Tree Section */}
                  {phyloTree && (
                    <div className="space-y-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span className="font-semibold">Phylogenetic Tree</span>
                          <div className="flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => setCladogram(false)}
                              className={`px-2 py-0.5 rounded text-[11px] font-medium border cursor-pointer ${
                                !cladogram
                                  ? "bg-indigo-600 border-indigo-500 text-white"
                                  : isDark
                                    ? "border-slate-700 text-slate-300"
                                    : "border-slate-300 text-slate-700"
                              }`}
                            >
                              Phylogram
                            </button>
                            <button
                              type="button"
                              onClick={() => setCladogram(true)}
                              className={`px-2 py-0.5 rounded text-[11px] font-medium border cursor-pointer ${
                                cladogram
                                  ? "bg-indigo-600 border-indigo-500 text-white"
                                  : isDark
                                    ? "border-slate-700 text-slate-300"
                                    : "border-slate-300 text-slate-700"
                              }`}
                            >
                              Cladogram
                            </button>
                          </div>
                        </div>

                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => phyloCanvasRef.current?.downloadSvg()}
                            className={subtleBtnClass}
                          >
                            <Download className="w-3 h-3" />
                            Tree SVG
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              void copyToClipboard(phyloTree.newick, "Newick (.nwk) tree")
                            }
                            className={subtleBtnClass}
                          >
                            <Copy className="w-3 h-3" />
                            Copy Newick
                          </button>
                          <button
                            type="button"
                            onClick={() => phyloCanvasRef.current?.downloadNewick()}
                            className={subtleBtnClass}
                          >
                            <Download className="w-3 h-3" />
                            .nwk
                          </button>
                        </div>
                      </div>

                      <PhyloTreeCanvas
                        ref={phyloCanvasRef}
                        tree={phyloTree}
                        theme={theme}
                        cladogram={cladogram}
                        fontPreset={fontPreset}
                        height={240}
                      />

                      <div
                        className={`p-2 rounded border font-mono text-[10px] break-all ${
                          isDark
                            ? "border-slate-800 bg-slate-950 text-slate-400"
                            : "border-slate-200 bg-slate-50 text-slate-600"
                        }`}
                      >
                        <span className="font-semibold text-indigo-400 mr-1.5">Newick:</span>
                        {phyloTree.newick}
                      </div>
                    </div>
                  )}

                  {/* Pairwise Identity Matrix */}
                  {msaResult.identityMatrix.length > 0 && (
                    <div className="space-y-1.5">
                      <div className="font-semibold">Pairwise Identity Matrix (%)</div>
                      <div
                        className={`rounded-lg border overflow-x-auto ${
                          isDark ? "border-slate-800" : "border-slate-200"
                        }`}
                      >
                        <table className="w-full text-left border-collapse font-mono text-[11px]">
                          <thead>
                            <tr className={isDark ? "bg-slate-900" : "bg-slate-100"}>
                              <th className="px-2.5 py-1.5 font-sans">Sequence</th>
                              {msaResult.sequences.map((s, idx) => (
                                <th key={s.id} className="px-2 py-1.5 text-center">
                                  #{idx + 1}
                                </th>
                              ))}
                            </tr>
                          </thead>
                          <tbody>
                            {msaResult.sequences.map((rowSeq, r) => (
                              <tr
                                key={rowSeq.id}
                                className={
                                  isDark ? "border-t border-slate-800/60" : "border-t border-slate-200"
                                }
                              >
                                <td className="px-2.5 py-1.5 font-sans font-medium whitespace-nowrap">
                                  #{r + 1} {rowSeq.name}
                                </td>
                                {msaResult.identityMatrix[r].map((val, c) => {
                                  const cellBg =
                                    r === c
                                      ? isDark
                                        ? "bg-slate-800/70 text-slate-400"
                                        : "bg-slate-100 text-slate-500"
                                      : val >= 90
                                        ? isDark
                                          ? "bg-emerald-500/20 text-emerald-300"
                                          : "bg-emerald-100 text-emerald-800"
                                        : val >= 70
                                          ? isDark
                                            ? "bg-indigo-500/20 text-indigo-300"
                                            : "bg-indigo-100 text-indigo-800"
                                          : isDark
                                            ? "bg-amber-500/15 text-amber-300"
                                            : "bg-amber-50 text-amber-800";
                                  return (
                                    <td
                                      key={`${r}-${c}`}
                                      className={`px-2 py-1.5 text-center ${cellBg}`}
                                    >
                                      {val.toFixed(1)}
                                    </td>
                                  );
                                })}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* ═══════════════════════════════════════════════════════════════ */}
          {/* TAB 4: SYNTHESIS QC                                             */}
          {/* ═══════════════════════════════════════════════════════════════ */}
          {activeTab === "synthesis" && (
            <div className="space-y-4">
              {!activeConstruct || activeConstruct.moleculeType === "protein" ? (
                <div className={`p-6 rounded-lg border text-center opacity-75 ${panelBg}`}>
                  Open a DNA construct to run Twist / IDT / GenScript gene synthesis manufacturability
                  screening.
                </div>
              ) : (
                <>
                  {/* Controls */}
                  <div className={`p-3 rounded-lg border space-y-2.5 ${panelBg}`}>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <label className="text-[11px] font-medium opacity-75">Target:</label>
                        <select
                          value={
                            resolvedSynthFeature
                              ? resolvedSynthFeature.id
                              : "__whole__"
                          }
                          onChange={(e) => setSynthTargetId(e.target.value)}
                          className={inputClass}
                          aria-label="Synthesis Screening Target"
                        >
                          {activeCdsFeatures.map((f) => (
                            <option key={f.id} value={f.id}>
                              CDS: {f.name} ({extractFeatureSequence(activeConstruct.sequence, f).length.toLocaleString()} bp)
                            </option>
                          ))}
                          <option value="__whole__">
                            Entire Construct ({activeConstruct.sequence.length.toLocaleString()} bp)
                          </option>
                        </select>

                        <label className="text-[11px] font-medium opacity-75 ml-2">
                          Codon Host:
                        </label>
                        <select
                          value={synthOrganism}
                          onChange={(e) => setSynthOrganism(e.target.value as TargetOrganism)}
                          className={inputClass}
                          aria-label="Target Codon Host Organism"
                        >
                          {ORGANISM_OPTIONS.map((org) => (
                            <option key={org.id} value={org.id}>
                              {org.label}
                            </option>
                          ))}
                        </select>
                      </div>

                      <button
                        type="button"
                        disabled={activeCdsFeatures.length === 0}
                        onClick={handleFixSynthesisSilently}
                        className="h-8 px-3.5 rounded-md bg-emerald-600 hover:bg-emerald-500 disabled:opacity-40 text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer shadow-sm"
                        title={
                          activeCdsFeatures.length === 0
                            ? "Requires a CDS or reporter feature on the construct"
                            : "Silently re-optimize codons while guaranteeing 100% protein identity"
                        }
                      >
                        <Sparkles className="w-3.5 h-3.5" />
                        Fix Synthesis Traps Silently
                      </button>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                      <span className="opacity-70">Forbidden Sites:</span>
                      {FORBIDDEN_ENZYME_PRESETS.map((enz) => {
                        const active = synthForbidden.includes(enz);
                        return (
                          <button
                            key={enz}
                            type="button"
                            onClick={() =>
                              setSynthForbidden((prev) =>
                                prev.includes(enz)
                                  ? prev.filter((e) => e !== enz)
                                  : [...prev, enz],
                              )
                            }
                            className={`px-2 py-0.5 rounded font-mono border cursor-pointer ${
                              active
                                ? "bg-indigo-600 border-indigo-500 text-white"
                                : isDark
                                  ? "border-slate-700 bg-slate-950 text-slate-400"
                                  : "border-slate-300 bg-white text-slate-600"
                            }`}
                          >
                            {enz}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {synthFixError && (
                    <div
                      className={`p-2.5 rounded-lg border text-rose-400 ${
                        isDark ? "border-rose-500/35 bg-rose-500/10" : "border-rose-300 bg-rose-50 text-rose-700"
                      }`}
                    >
                      {synthFixError}
                    </div>
                  )}

                  {synthesisReport && (
                    <>
                      {/* Score Gauge + Vendor Verdicts */}
                      <div className="grid grid-cols-1 md:grid-cols-4 gap-3">
                        {/* Radial Complexity Gauge */}
                        <div
                          className={`p-3 rounded-lg border flex flex-col items-center justify-center ${panelBg}`}
                        >
                          <div className="relative w-28 h-28 flex items-center justify-center">
                            <svg viewBox="0 0 100 100" className="w-full h-full -rotate-90">
                              <circle
                                cx="50"
                                cy="50"
                                r="40"
                                fill="none"
                                stroke={isDark ? "#1E293B" : "#E2E8F0"}
                                strokeWidth="9"
                              />
                              <circle
                                cx="50"
                                cy="50"
                                r="40"
                                fill="none"
                                stroke={
                                  synthesisReport.tier === "standard"
                                    ? "#10B981"
                                    : synthesisReport.tier === "complex"
                                      ? "#F59E0B"
                                      : "#F43F5E"
                                }
                                strokeWidth="9"
                                strokeLinecap="round"
                                strokeDasharray={`${2 * Math.PI * 40}`}
                                strokeDashoffset={`${
                                  2 *
                                  Math.PI *
                                  40 *
                                  (1 - synthesisReport.manufacturabilityScore / 100)
                                }`}
                              />
                            </svg>
                            <div className="absolute inset-0 flex flex-col items-center justify-center">
                              <span className="text-2xl font-bold font-mono leading-none">
                                {synthesisReport.manufacturabilityScore}
                              </span>
                              <span className="text-[10px] uppercase tracking-wider opacity-65 mt-0.5">
                                / 100
                              </span>
                            </div>
                          </div>
                          <span
                            className={`mt-1 px-2.5 py-0.5 rounded-full text-[10px] font-semibold uppercase tracking-wider ${
                              synthesisReport.tier === "standard"
                                ? "bg-emerald-500/15 text-emerald-400 border border-emerald-500/30"
                                : synthesisReport.tier === "complex"
                                  ? "bg-amber-500/15 text-amber-400 border border-amber-500/30"
                                  : "bg-rose-500/15 text-rose-400 border border-rose-500/30"
                            }`}
                          >
                            {synthesisReport.tier}
                          </span>
                          <div className="mt-1.5 text-[11px] font-mono opacity-75">
                            {synthesisReport.sequenceLength.toLocaleString()} bp · GC{" "}
                            {synthesisReport.globalGcPercent.toFixed(1)}%
                          </div>
                        </div>

                        {/* Vendor Cards */}
                        <div className="md:col-span-3 grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                          {(
                            [
                              {
                                vendor: "Twist Bioscience",
                                note: synthesisReport.vendorNotes.twist,
                              },
                              {
                                vendor: "IDT gBlocks / eBlocks",
                                note: synthesisReport.vendorNotes.idt,
                              },
                              {
                                vendor: "GenScript",
                                note: synthesisReport.vendorNotes.genscript,
                              },
                            ] as const
                          ).map((v) => {
                            const pass = synthesisReport.tier === "standard";
                            const warn = synthesisReport.tier === "complex";
                            return (
                              <div
                                key={v.vendor}
                                className={`p-3 rounded-lg border flex flex-col justify-between gap-2 ${
                                  pass
                                    ? isDark
                                      ? "border-emerald-500/25 bg-emerald-500/5"
                                      : "border-emerald-200 bg-emerald-50/50"
                                    : warn
                                      ? isDark
                                        ? "border-amber-500/30 bg-amber-500/5"
                                        : "border-amber-200 bg-amber-50/60"
                                      : isDark
                                        ? "border-rose-500/35 bg-rose-500/10"
                                        : "border-rose-200 bg-rose-50"
                                }`}
                              >
                                <div className="flex items-center justify-between gap-1">
                                  <span className="font-semibold">{v.vendor}</span>
                                  {pass ? (
                                    <ShieldCheck className="w-4 h-4 text-emerald-500 shrink-0" />
                                  ) : warn ? (
                                    <AlertTriangle className="w-4 h-4 text-amber-500 shrink-0" />
                                  ) : (
                                    <ShieldAlert className="w-4 h-4 text-rose-500 shrink-0" />
                                  )}
                                </div>
                                <p className="text-[11px] leading-relaxed opacity-85">{v.note}</p>
                              </div>
                            );
                          })}
                        </div>
                      </div>

                      {/* Issue List */}
                      <div className="space-y-1.5">
                        <div className="font-semibold text-[11px] uppercase tracking-wider opacity-70">
                          Detected Synthesis Traps ({synthesisReport.issues.length})
                        </div>
                        {synthesisReport.issues.length === 0 ? (
                          <div
                            className={`p-4 rounded-lg border flex items-center gap-2 ${
                              isDark
                                ? "border-emerald-500/25 bg-emerald-500/5 text-emerald-300"
                                : "border-emerald-200 bg-emerald-50 text-emerald-800"
                            }`}
                          >
                            <CheckCircle2 className="w-4 h-4 text-emerald-500 shrink-0" />
                            No repeats, homopolymers, extreme GC windows, terminal hairpins, or
                            forbidden Type IIS sites detected. Ready for standard gene synthesis!
                          </div>
                        ) : (
                          <div className="space-y-1.5">
                            {synthesisReport.issues.map((iss) => (
                              <div
                                key={iss.id}
                                className={`p-2.5 rounded-lg border flex items-center justify-between gap-3 ${
                                  iss.severity === "error"
                                    ? isDark
                                      ? "border-rose-500/35 bg-rose-500/10"
                                      : "border-rose-200 bg-rose-50"
                                    : isDark
                                      ? "border-amber-500/30 bg-amber-500/5"
                                      : "border-amber-200 bg-amber-50/60"
                                }`}
                              >
                                <div className="flex items-start gap-2 min-w-0">
                                  {iss.severity === "error" ? (
                                    <ShieldAlert className="w-4 h-4 text-rose-500 shrink-0 mt-0.5" />
                                  ) : (
                                    <AlertTriangle className="w-4 h-4 text-amber-500 shrink-0 mt-0.5" />
                                  )}
                                  <div className="min-w-0">
                                    <div className="flex items-center gap-2 flex-wrap">
                                      <span className="font-semibold">{iss.title}</span>
                                      <span className="font-mono text-[10px] opacity-70">
                                        bp {iss.start + 1}..{iss.end}
                                      </span>
                                      <span className="px-1.5 py-0.5 rounded text-[10px] font-mono bg-black/15">
                                        −{iss.penalty} pts
                                      </span>
                                    </div>
                                    <div className="text-[11px] opacity-80 mt-0.5">
                                      {iss.details}
                                    </div>
                                  </div>
                                </div>
                                <button
                                  type="button"
                                  onClick={() => handleFocusSynthesisIssue(iss.start, iss.end)}
                                  className="shrink-0 inline-flex items-center gap-1 text-[11px] font-medium text-indigo-400 hover:underline cursor-pointer"
                                >
                                  <Target className="w-3 h-3" />
                                  Focus
                                </button>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    </>
                  )}
                </>
              )}
            </div>
          )}

          {/* ═══════════════════════════════════════════════════════════════ */}
          {/* TAB 5: BENCH CALCULATORS & VENDOR ORDERS                        */}
          {/* ═══════════════════════════════════════════════════════════════ */}
          {activeTab === "calculators" && (
            <div className="space-y-4">
              {/* Sub-tab Pills */}
              <div className="flex flex-wrap items-center gap-1.5">
                {(
                  [
                    { id: "cloning", label: "Cloning Mix" },
                    { id: "converter", label: "ng/µL ↔ nM" },
                    { id: "oligo", label: "Oligo Resuspension" },
                    { id: "dilution", label: "Serial Dilution" },
                    { id: "vendor", label: "Vendor Order Export" },
                  ] as const
                ).map((st) => (
                  <button
                    key={st.id}
                    type="button"
                    onClick={() => setCalcTab(st.id)}
                    className={`px-3 py-1.5 rounded-full text-xs font-medium border cursor-pointer transition-colors ${
                      calcTab === st.id
                        ? "bg-indigo-600 border-indigo-500 text-white shadow-sm"
                        : isDark
                          ? "border-slate-700 bg-slate-900 text-slate-300 hover:bg-slate-800"
                          : "border-slate-300 bg-white text-slate-700 hover:bg-slate-100"
                    }`}
                  >
                    {st.label}
                  </button>
                ))}
              </div>

              {/* 5a. Cloning Mix */}
              {calcTab === "cloning" && (
                <div className="space-y-3">
                  <div className={`p-3 rounded-lg border space-y-3 ${panelBg}`}>
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
                      <div>
                        <label className="block text-[10px] uppercase opacity-70 mb-1">
                          Method
                        </label>
                        <select
                          value={cloneMethod}
                          onChange={(e) =>
                            setCloneMethod(
                              e.target.value as "gibson" | "golden_gate" | "ligation",
                            )
                          }
                          className={`${inputClass} w-full`}
                        >
                          <option value="gibson">Gibson / NEBuilder HiFi</option>
                          <option value="golden_gate">Golden Gate (Type IIS)</option>
                          <option value="ligation">T4 Restriction Ligation</option>
                        </select>
                      </div>
                      <div>
                        <label className="block text-[10px] uppercase opacity-70 mb-1">
                          Vector Name
                        </label>
                        <input
                          type="text"
                          value={vectorName}
                          onChange={(e) => setVectorName(e.target.value)}
                          className={`${inputClass} w-full`}
                        />
                      </div>
                      <div>
                        <label className="block text-[10px] uppercase opacity-70 mb-1">
                          Vector Length (bp)
                        </label>
                        <input
                          type="number"
                          min={50}
                          value={vectorLengthBp}
                          onChange={(e) => setVectorLengthBp(Number(e.target.value))}
                          className={`${inputClass} w-full font-mono`}
                        />
                      </div>
                      <div>
                        <label className="block text-[10px] uppercase opacity-70 mb-1">
                          Vector Mass (ng)
                        </label>
                        <input
                          type="number"
                          min={1}
                          value={vectorMassNg}
                          onChange={(e) => setVectorMassNg(Number(e.target.value))}
                          className={`${inputClass} w-full font-mono`}
                        />
                      </div>
                      <div>
                        <label className="block text-[10px] uppercase opacity-70 mb-1">
                          Vector Conc (ng/µL)
                        </label>
                        <input
                          type="number"
                          min={0.5}
                          step={0.5}
                          value={vectorConcNgUl}
                          onChange={(e) => setVectorConcNgUl(Number(e.target.value))}
                          className={`${inputClass} w-full font-mono`}
                        />
                      </div>
                      <div>
                        <label className="block text-[10px] uppercase opacity-70 mb-1">
                          Total Vol / Rxn (µL)
                        </label>
                        <input
                          type="number"
                          min={5}
                          value={cloneRxnVol}
                          onChange={(e) => setCloneRxnVol(Number(e.target.value))}
                          className={`${inputClass} w-full font-mono`}
                        />
                      </div>
                      <div>
                        <label className="block text-[10px] uppercase opacity-70 mb-1">
                          Reactions (n)
                        </label>
                        <input
                          type="number"
                          min={1}
                          max={96}
                          value={cloneRxnCount}
                          onChange={(e) => setCloneRxnCount(Number(e.target.value))}
                          className={`${inputClass} w-full font-mono`}
                        />
                      </div>
                      <div className="flex items-end pb-1">
                        <label className="inline-flex items-center gap-1.5 text-[11px] cursor-pointer">
                          <input
                            type="checkbox"
                            checked={cloneOverage}
                            onChange={(e) => setCloneOverage(e.target.checked)}
                          />
                          +10% pipetting overage
                        </label>
                      </div>
                    </div>

                    {/* Inserts list */}
                    <div className="space-y-1.5">
                      <div className="flex items-center justify-between">
                        <span className="text-[11px] font-semibold uppercase tracking-wider opacity-70">
                          Inserts ({cloneInserts.length})
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            setCloneInserts((prev) => [
                              ...prev,
                              {
                                name: `Insert_${prev.length + 1}`,
                                lengthBp: 800,
                                concentrationNgUl: 25,
                                molarRatio: cloneMethod === "ligation" ? 3 : 2,
                              },
                            ])
                          }
                          className={subtleBtnClass}
                        >
                          <Plus className="w-3 h-3" />
                          Add Insert
                        </button>
                      </div>
                      {cloneInserts.map((ins, idx) => (
                        <div
                          key={idx}
                          className="grid grid-cols-12 gap-2 items-center"
                        >
                          <input
                            type="text"
                            value={ins.name}
                            onChange={(e) =>
                              setCloneInserts((prev) =>
                                prev.map((it, i) =>
                                  i === idx ? { ...it, name: e.target.value } : it,
                                ),
                              )
                            }
                            placeholder="Insert name"
                            className={`${inputClass} col-span-4`}
                          />
                          <input
                            type="number"
                            min={20}
                            value={ins.lengthBp}
                            onChange={(e) =>
                              setCloneInserts((prev) =>
                                prev.map((it, i) =>
                                  i === idx ? { ...it, lengthBp: Number(e.target.value) } : it,
                                ),
                              )
                            }
                            title="Insert length (bp)"
                            className={`${inputClass} col-span-3 font-mono`}
                          />
                          <input
                            type="number"
                            min={0.5}
                            step={0.5}
                            value={ins.concentrationNgUl}
                            onChange={(e) =>
                              setCloneInserts((prev) =>
                                prev.map((it, i) =>
                                  i === idx
                                    ? { ...it, concentrationNgUl: Number(e.target.value) }
                                    : it,
                                ),
                              )
                            }
                            title="Insert concentration (ng/µL)"
                            className={`${inputClass} col-span-2 font-mono`}
                          />
                          <input
                            type="number"
                            min={0.5}
                            step={0.5}
                            value={ins.molarRatio}
                            onChange={(e) =>
                              setCloneInserts((prev) =>
                                prev.map((it, i) =>
                                  i === idx ? { ...it, molarRatio: Number(e.target.value) } : it,
                                ),
                              )
                            }
                            title="Molar ratio (insert : vector)"
                            className={`${inputClass} col-span-2 font-mono`}
                          />
                          <button
                            type="button"
                            onClick={() =>
                              setCloneInserts((prev) => prev.filter((_, i) => i !== idx))
                            }
                            className="col-span-1 p-1.5 rounded hover:bg-rose-500/20 text-rose-400 flex justify-center cursor-pointer"
                            aria-label={`Remove ${ins.name}`}
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      ))}
                      <div className="grid grid-cols-12 gap-2 text-[10px] opacity-60 px-1">
                        <span className="col-span-4">Name</span>
                        <span className="col-span-3">Length (bp)</span>
                        <span className="col-span-2">Conc (ng/µL)</span>
                        <span className="col-span-2">Ratio (:1)</span>
                      </div>
                    </div>
                  </div>

                  {cloningMixResult.warnings.length > 0 && (
                    <div
                      className={`p-2.5 rounded-lg border space-y-1 ${
                        isDark
                          ? "border-amber-500/35 bg-amber-500/10 text-amber-200"
                          : "border-amber-300 bg-amber-50 text-amber-900"
                      }`}
                    >
                      {cloningMixResult.warnings.map((w, i) => (
                        <div key={i} className="flex items-start gap-1.5 text-[11px]">
                          <AlertTriangle className="w-3.5 h-3.5 text-amber-500 shrink-0 mt-0.5" />
                          <span>{w}</span>
                        </div>
                      ))}
                    </div>
                  )}

                  {/* Output Recipe Table */}
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between">
                      <span className="font-semibold">
                        Pipetting Recipe · Total DNA {cloningMixResult.totalDnaPmol} pmol (×
                        {cloningMixResult.scaleFactor} scale)
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          const tsv = [
                            "Reagent\tMass (ng)\tpmol\tVol/Rxn (µL)\tMaster Mix (µL)",
                            ...cloningMixResult.lines.map(
                              (l) =>
                                `${l.reagent}\t${l.requiredMassNg ?? ""}\t${l.pmol ?? ""}\t${l.volumePerRxnUl}\t${l.totalMasterMixUl}`,
                            ),
                          ].join("\n");
                          void copyToClipboard(tsv, "Cloning Mix Recipe");
                        }}
                        className={subtleBtnClass}
                      >
                        <Copy className="w-3 h-3" />
                        Copy Recipe
                      </button>
                    </div>
                    <div
                      className={`rounded-lg border overflow-hidden ${
                        isDark ? "border-slate-800" : "border-slate-200"
                      }`}
                    >
                      <table className="w-full text-left border-collapse">
                        <thead
                          className={`text-[10px] uppercase tracking-wider ${
                            isDark
                              ? "bg-slate-900 text-slate-400"
                              : "bg-slate-100 text-slate-600"
                          }`}
                        >
                          <tr>
                            <th className="px-3 py-2">Reagent</th>
                            <th className="px-2 py-2 text-right">Mass (ng)</th>
                            <th className="px-2 py-2 text-right">pmol</th>
                            <th className="px-2 py-2 text-right">1× Rxn (µL)</th>
                            <th className="px-3 py-2 text-right">
                              Master Mix (×{cloningMixResult.scaleFactor})
                            </th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-800/40 font-mono text-[11px]">
                          {cloningMixResult.lines.map((line, i) => (
                            <tr key={i}>
                              <td className="px-3 py-2 font-sans font-medium">
                                {line.reagent}
                                {line.warning && (
                                  <div className="text-[10px] text-amber-400">{line.warning}</div>
                                )}
                              </td>
                              <td className="px-2 py-2 text-right">
                                {line.requiredMassNg !== undefined
                                  ? line.requiredMassNg.toFixed(2)
                                  : "—"}
                              </td>
                              <td className="px-2 py-2 text-right">
                                {line.pmol !== undefined ? line.pmol.toFixed(4) : "—"}
                              </td>
                              <td className="px-2 py-2 text-right font-semibold text-emerald-400">
                                {line.volumePerRxnUl.toFixed(2)} µL
                              </td>
                              <td className="px-3 py-2 text-right font-semibold text-indigo-400">
                                {line.totalMasterMixUl.toFixed(2)} µL
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </div>
              )}

              {/* 5b. Nucleic Acid Unit Converter */}
              {calcTab === "converter" && (
                <div className="space-y-3">
                  <div className={`p-3 rounded-lg border grid grid-cols-2 sm:grid-cols-4 gap-3 ${panelBg}`}>
                    <div>
                      <label className="block text-[10px] uppercase opacity-70 mb-1">
                        Molecule Type
                      </label>
                      <select
                        value={convMolecule}
                        onChange={(e) =>
                          setConvMolecule(e.target.value as "dsDNA" | "ssDNA" | "RNA")
                        }
                        className={`${inputClass} w-full`}
                      >
                        <option value="dsDNA">dsDNA</option>
                        <option value="ssDNA">ssDNA</option>
                        <option value="RNA">RNA</option>
                      </select>
                    </div>
                    <div>
                      <label className="block text-[10px] uppercase opacity-70 mb-1">
                        Length ({convMolecule === "dsDNA" ? "bp" : "nt"})
                      </label>
                      <div className="flex items-center gap-1">
                        <input
                          type="number"
                          min={1}
                          value={convLengthNt}
                          onChange={(e) => setConvLengthNt(Number(e.target.value))}
                          className={`${inputClass} w-full font-mono`}
                        />
                      </div>
                    </div>
                    <div>
                      <label className="block text-[10px] uppercase opacity-70 mb-1">
                        Input Unit
                      </label>
                      <select
                        value={convUnit}
                        onChange={(e) =>
                          setConvUnit(e.target.value as "ng_per_ul" | "nM")
                        }
                        className={`${inputClass} w-full`}
                      >
                        <option value="ng_per_ul">ng/µL → nM</option>
                        <option value="nM">nM → ng/µL</option>
                      </select>
                    </div>
                    <div>
                      <label className="block text-[10px] uppercase opacity-70 mb-1">
                        Value ({convUnit === "ng_per_ul" ? "ng/µL" : "nM"})
                      </label>
                      <input
                        type="number"
                        min={0}
                        step="any"
                        value={convValue}
                        onChange={(e) => setConvValue(Number(e.target.value))}
                        className={`${inputClass} w-full font-mono`}
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5">
                    {[
                      {
                        label: "Mass Conc.",
                        value: `${unitConversionResult.ngPerUl.toLocaleString()} ng/µL`,
                        accent: "text-emerald-400",
                      },
                      {
                        label: "Molarity",
                        value: `${unitConversionResult.nM.toLocaleString()} nM`,
                        accent: "text-indigo-400",
                      },
                      {
                        label: "pmol / µL",
                        value: `${unitConversionResult.pmolPerUl}`,
                        accent: "text-sky-400",
                      },
                      {
                        label: "Copies / µL",
                        value: unitConversionResult.copiesPerUl.toExponential(2),
                        accent: "text-amber-400",
                      },
                      {
                        label: "Molecular Weight",
                        value: `${(unitConversionResult.molecularWeightDa / 1000).toFixed(1)} kDa`,
                        accent: "",
                      },
                    ].map((card) => (
                      <div key={card.label} className={`p-3 rounded-lg border ${panelBg}`}>
                        <div className="text-[10px] uppercase tracking-wider opacity-65">
                          {card.label}
                        </div>
                        <div className={`mt-1 text-sm font-bold font-mono ${card.accent}`}>
                          {card.value}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* 5c. Oligo Resuspension */}
              {calcTab === "oligo" && (
                <div className="space-y-3">
                  <div className={`p-3 rounded-lg border grid grid-cols-2 sm:grid-cols-4 gap-3 ${panelBg}`}>
                    <div>
                      <label className="block text-[10px] uppercase opacity-70 mb-1">
                        Tube Yield (nmol)
                      </label>
                      <input
                        type="number"
                        min={0}
                        step={0.1}
                        value={oligoYieldNmol}
                        onChange={(e) => setOligoYieldNmol(Number(e.target.value))}
                        className={`${inputClass} w-full font-mono`}
                      />
                    </div>
                    <div>
                      <label className="block text-[10px] uppercase opacity-70 mb-1">
                        Master Stock (µM)
                      </label>
                      <input
                        type="number"
                        min={1}
                        value={oligoStockUm}
                        onChange={(e) => setOligoStockUm(Number(e.target.value))}
                        className={`${inputClass} w-full font-mono`}
                      />
                    </div>
                    <div>
                      <label className="block text-[10px] uppercase opacity-70 mb-1">
                        Working Aliquot (µM)
                      </label>
                      <input
                        type="number"
                        min={0.5}
                        value={oligoWorkingUm}
                        onChange={(e) => setOligoWorkingUm(Number(e.target.value))}
                        className={`${inputClass} w-full font-mono`}
                      />
                    </div>
                    <div>
                      <label className="block text-[10px] uppercase opacity-70 mb-1">
                        Working Vol (µL)
                      </label>
                      <input
                        type="number"
                        min={10}
                        value={oligoWorkingVolUl}
                        onChange={(e) => setOligoWorkingVolUl(Number(e.target.value))}
                        className={`${inputClass} w-full font-mono`}
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div
                      className={`p-4 rounded-lg border ${
                        isDark
                          ? "border-emerald-500/30 bg-emerald-500/5"
                          : "border-emerald-200 bg-emerald-50/70"
                      }`}
                    >
                      <div className="text-[11px] uppercase tracking-wider opacity-70">
                        Step 1 · Master Stock ({oligoResuspResult.targetStockUm} µM)
                      </div>
                      <div className="mt-1.5 text-2xl font-bold font-mono text-emerald-400">
                        Add {oligoResuspResult.bufferToAddUl.toFixed(1)} µL TE / H₂O
                      </div>
                      <div className="mt-1 text-[11px] opacity-80">
                        Resuspend {oligoResuspResult.yieldNmol} nmol lyophilized oligo, vortex, and
                        spin down.
                      </div>
                    </div>

                    <div
                      className={`p-4 rounded-lg border ${
                        isDark
                          ? "border-indigo-500/30 bg-indigo-500/5"
                          : "border-indigo-200 bg-indigo-50/70"
                      }`}
                    >
                      <div className="text-[11px] uppercase tracking-wider opacity-70">
                        Step 2 · Working Aliquot ({oligoResuspResult.workingStockUm} µM)
                      </div>
                      <div className="mt-1.5 text-lg font-bold font-mono text-indigo-400 flex items-center gap-2">
                        <span>{oligoResuspResult.workingStockTransferUl.toFixed(1)} µL stock</span>
                        <ArrowRight className="w-4 h-4 opacity-60" />
                        <span>+ {oligoResuspResult.workingWaterUl.toFixed(1)} µL H₂O</span>
                      </div>
                      <div className="mt-1 text-[11px] opacity-80">
                        Total {oligoWorkingVolUl} µL ready-to-use PCR primer working aliquot.
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {/* 5d. Serial Dilution */}
              {calcTab === "dilution" && (
                <div className="space-y-3">
                  <div className={`p-3 rounded-lg border grid grid-cols-2 sm:grid-cols-5 gap-2.5 ${panelBg}`}>
                    <div>
                      <label className="block text-[10px] uppercase opacity-70 mb-1">
                        Top Conc.
                      </label>
                      <input
                        type="number"
                        min={0}
                        step="any"
                        value={dilStartConc}
                        onChange={(e) => setDilStartConc(Number(e.target.value))}
                        className={`${inputClass} w-full font-mono`}
                      />
                    </div>
                    <div>
                      <label className="block text-[10px] uppercase opacity-70 mb-1">
                        Unit
                      </label>
                      <input
                        type="text"
                        value={dilUnitLabel}
                        onChange={(e) => setDilUnitLabel(e.target.value)}
                        className={`${inputClass} w-full`}
                      />
                    </div>
                    <div>
                      <label className="block text-[10px] uppercase opacity-70 mb-1">
                        Dilution Factor (1:X)
                      </label>
                      <input
                        type="number"
                        min={1.1}
                        step={0.5}
                        value={dilFactor}
                        onChange={(e) => setDilFactor(Number(e.target.value))}
                        className={`${inputClass} w-full font-mono`}
                      />
                    </div>
                    <div>
                      <label className="block text-[10px] uppercase opacity-70 mb-1">
                        Steps (2–24)
                      </label>
                      <input
                        type="number"
                        min={2}
                        max={24}
                        value={dilSteps}
                        onChange={(e) => setDilSteps(Number(e.target.value))}
                        className={`${inputClass} w-full font-mono`}
                      />
                    </div>
                    <div>
                      <label className="block text-[10px] uppercase opacity-70 mb-1">
                        Final Vol / Step (µL)
                      </label>
                      <input
                        type="number"
                        min={1}
                        value={dilFinalVol}
                        onChange={(e) => setDilFinalVol(Number(e.target.value))}
                        className={`${inputClass} w-full font-mono`}
                      />
                    </div>
                  </div>

                  <div className="flex justify-end">
                    <button
                      type="button"
                      onClick={() => {
                        const tsv = [
                          `Step\tLabel\tConc (${dilUnitLabel})\tTransfer (µL)\tDiluent (µL)\tFinal Vol (µL)`,
                          ...serialDilutionRows.map(
                            (r) =>
                              `${r.step}\t${r.label}\t${r.concentration}\t${r.transferFromPrevUl}\t${r.diluentUl}\t${r.finalVolumeUl}`,
                          ),
                        ].join("\n");
                        void copyToClipboard(tsv, "Serial Dilution Plan");
                      }}
                      className={subtleBtnClass}
                    >
                      <Copy className="w-3 h-3" />
                      Copy TSV
                    </button>
                  </div>

                  <div
                    className={`rounded-lg border overflow-hidden ${
                      isDark ? "border-slate-800" : "border-slate-200"
                    }`}
                  >
                    <table className="w-full text-left border-collapse font-mono text-[11px]">
                      <thead
                        className={`text-[10px] uppercase tracking-wider ${
                          isDark
                            ? "bg-slate-900 text-slate-400"
                            : "bg-slate-100 text-slate-600"
                        }`}
                      >
                        <tr>
                          <th className="px-3 py-2">Step</th>
                          <th className="px-2 py-2 font-sans">Tube / Well</th>
                          <th className="px-2 py-2 text-right">Conc ({dilUnitLabel})</th>
                          <th className="px-2 py-2 text-right">Transfer Prev (µL)</th>
                          <th className="px-2 py-2 text-right">Diluent (µL)</th>
                          <th className="px-3 py-2 text-right">Final Vol (µL)</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-800/40">
                        {serialDilutionRows.map((row) => (
                          <tr key={row.step}>
                            <td className="px-3 py-1.5 opacity-70">{row.step}</td>
                            <td className="px-2 py-1.5 font-sans font-medium">{row.label}</td>
                            <td className="px-2 py-1.5 text-right font-semibold text-indigo-400">
                              {row.concentration}
                            </td>
                            <td className="px-2 py-1.5 text-right text-emerald-400">
                              {row.step === 1 ? "Top Stock" : `${row.transferFromPrevUl.toFixed(1)} µL`}
                            </td>
                            <td className="px-2 py-1.5 text-right">
                              {row.step === 1 ? "—" : `${row.diluentUl.toFixed(1)} µL`}
                            </td>
                            <td className="px-3 py-1.5 text-right">
                              {row.finalVolumeUl.toFixed(1)} µL
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {/* 5e. Commercial Vendor Order Export */}
              {calcTab === "vendor" && (
                <div className="space-y-3">
                  <div className={`p-3 rounded-lg border flex flex-wrap items-center justify-between gap-2 ${panelBg}`}>
                    <div className="flex flex-wrap items-center gap-2">
                      <select
                        value={vendor}
                        onChange={(e) => setVendor(e.target.value as CommercialVendor)}
                        className={inputClass}
                        aria-label="Commercial Vendor"
                      >
                        <option value="idt">IDT (Bulk CSV)</option>
                        <option value="twist">Twist Bioscience (CSV)</option>
                        <option value="genscript">GenScript (CSV)</option>
                        <option value="azenta">Azenta / GENEWIZ (TSV)</option>
                        <option value="eurofins">Eurofins Genomics (TSV)</option>
                      </select>

                      <select
                        value={vendorScale}
                        onChange={(e) =>
                          setVendorScale(e.target.value as PrimerOrderEntry["scale"])
                        }
                        className={inputClass}
                        aria-label="Synthesis Scale"
                      >
                        <option value="25nm">25 nmol</option>
                        <option value="100nm">100 nmol</option>
                        <option value="250nm">250 nmol</option>
                        <option value="1um">1 µmol</option>
                      </select>

                      <select
                        value={vendorPurif}
                        onChange={(e) =>
                          setVendorPurif(e.target.value as PrimerOrderEntry["purification"])
                        }
                        className={inputClass}
                        aria-label="Purification Grade"
                      >
                        <option value="STD">Standard Desalt</option>
                        <option value="PAGE">PAGE</option>
                        <option value="HPLC">HPLC</option>
                      </select>
                    </div>

                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        disabled={activeVendorEntries.length === 0}
                        onClick={() =>
                          void copyToClipboard(
                            vendorExportResult.content,
                            `${vendor.toUpperCase()} Order Sheet`,
                          )
                        }
                        className={subtleBtnClass}
                      >
                        <Copy className="w-3 h-3" />
                        Copy Sheet
                      </button>
                      <button
                        type="button"
                        disabled={activeVendorEntries.length === 0}
                        onClick={() =>
                          downloadTextFile(
                            vendorExportResult.content,
                            vendorExportResult.fileName,
                            vendorExportResult.mimeType,
                          )
                        }
                        className="h-7 px-3 rounded-md bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer"
                      >
                        <Download className="w-3 h-3" />
                        Download {vendorExportResult.fileName}
                      </button>
                    </div>
                  </div>

                  {/* Select Vault Oligos */}
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="font-semibold uppercase tracking-wider opacity-70">
                        Vault Oligos ({activeVendorEntries.length}/{vaultOligoPool.length} selected)
                      </span>
                      {vaultOligoPool.length > 0 && (
                        <button
                          type="button"
                          onClick={() =>
                            setExcludedOligoKeys(
                              excludedOligoKeys.size > 0
                                ? new Set()
                                : new Set(vaultOligoPool.map((o) => o.key)),
                            )
                          }
                          className="text-indigo-400 hover:underline cursor-pointer"
                        >
                          {excludedOligoKeys.size > 0 ? "Select All" : "Deselect All"}
                        </button>
                      )}
                    </div>

                    {vaultOligoPool.length === 0 ? (
                      <div className={`p-4 rounded-lg border text-center opacity-75 ${panelBg}`}>
                        No oligos in your Vault Freezer or active construct yet.
                      </div>
                    ) : (
                      <div className="max-h-40 overflow-y-auto space-y-1">
                        {vaultOligoPool.map((o) => {
                          const included = !excludedOligoKeys.has(o.key);
                          return (
                            <label
                              key={o.key}
                              className={`flex items-center justify-between gap-3 px-2.5 py-1.5 rounded border cursor-pointer ${panelBg}`}
                            >
                              <div className="flex items-center gap-2 min-w-0">
                                <input
                                  type="checkbox"
                                  checked={included}
                                  onChange={() =>
                                    setExcludedOligoKeys((prev) => {
                                      const next = new Set(prev);
                                      if (next.has(o.key)) next.delete(o.key);
                                      else next.add(o.key);
                                      return next;
                                    })
                                  }
                                />
                                <span className="font-medium shrink-0">{o.name}</span>
                                <span className="font-mono text-[11px] opacity-75 truncate">
                                  {o.sequence}
                                </span>
                              </div>
                              <span className="font-mono text-[10px] opacity-65 shrink-0">
                                {o.length} nt
                              </span>
                            </label>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  {/* Live Export Preview */}
                  {activeVendorEntries.length > 0 && (
                    <div className="space-y-1">
                      <div className="text-[11px] font-semibold uppercase tracking-wider opacity-70">
                        Preview ({vendorExportResult.fileName})
                      </div>
                      <pre
                        className={`p-3 rounded-lg border font-mono text-[11px] overflow-x-auto max-h-44 ${
                          isDark
                            ? "bg-slate-950 border-slate-800 text-slate-200"
                            : "bg-slate-50 border-slate-200 text-slate-900"
                        }`}
                      >
                        {vendorExportResult.content}
                      </pre>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div
          className={`px-4 py-2.5 border-t flex items-center justify-between text-[11px] ${
            isDark
              ? "border-slate-800 bg-[#0D1118] text-slate-400"
              : "border-slate-200 bg-slate-50 text-slate-600"
          }`}
        >
          <div className="flex items-center gap-1.5">
            <Dna className="w-3.5 h-3.5 text-indigo-400" />
            <span>pStash Bioinformatics Studio · Offline-first + Tauri CORS-free proxy</span>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="h-7 px-3 rounded-md bg-slate-700/60 hover:bg-slate-700 text-slate-100 text-xs font-medium inline-flex items-center gap-1 cursor-pointer"
          >
            <Check className="w-3.5 h-3.5" />
            Done
          </button>
        </div>
      </div>
    </div>
  );
};
