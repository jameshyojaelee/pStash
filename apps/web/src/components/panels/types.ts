import type {
  Ab1TraceData,
  Construct,
  CustomEnzymeSet,
  CustomFeatureEntry,
  PolymeraseId,
  Primer,
  PrimerHybridizationParams,
  VerificationReport,
} from "@pstash/bio-core";

export type InspectorTab =
  | "features"
  | "enzymes"
  | "primers"
  | "verify"
  | "crispr"
  | "codon"
  | "gel"
  | "protein"
  | "history";

export type InspectorFocusRequest =
  | { kind: "feature"; id: string; mode: "view" | "edit"; seq: number }
  | { kind: "primer"; id: string; mode: "view" | "edit"; seq: number }
  | { kind: "enzyme"; name: string; position?: number; seq: number };

export interface InspectorPanelProps {
  construct: Construct;
  allConstructs?: Construct[];
  oligos?: Primer[];
  selection: { start: number; end: number; wrapsOrigin?: boolean } | null;
  theme: "dark" | "light";
  activeEnzymes: string[];
  customFeatures?: CustomFeatureEntry[];
  customEnzymeSets?: CustomEnzymeSet[];
  defaultPolymerase?: PolymeraseId;
  primerHybridization?: PrimerHybridizationParams;
  onPrimerHybridizationChange?: (next: PrimerHybridizationParams) => void;
  inspectorFocus?: InspectorFocusRequest | null;
  onClearInspectorFocus?: () => void;
  colorBlindSafe?: boolean;
  storedVerificationReport?: VerificationReport | null;
  storedTraces?: Ab1TraceData[];
  pendingContigTraces?: Ab1TraceData[];
  verifySubMode?: "verify" | "contig";
  onVerifySubModeChange?: (mode: "verify" | "contig") => void;
  onClearPendingContigTraces?: () => void;
  onExportConstruct?: (construct: Construct, format: "gb" | "fasta") => void;
  onSelectRange: (start: number, end: number) => void;
  onUpdateConstruct: (updated: Construct, summary?: string) => void;
  onSelectEnzymes: (enzymes: string[]) => void;
  onAddPrimer: (primer: Primer) => void;
  onOpenConstruct?: (id: string) => void;
  onCreateConstruct?: (construct: Construct) => void;
  onLaunchCloningWizard?: (
    tab?: "gibson" | "golden_gate" | "restriction" | "pcr_sdm" | "batch" | "gateway" | "topo_ta"
  ) => void;
  onCopyCli?: (cmd: string) => void;
  onRotateOrigin?: (newOrigin: number) => void;
}

export interface VerificationPanelProps extends Omit<InspectorPanelProps, "construct"> {
  construct: Construct | null;
}

export interface RightInspectorPanelProps extends Omit<InspectorPanelProps, "construct"> {
  construct: Construct | null;
  activeTab: InspectorTab;
  onTabChange: (tab: InspectorTab) => void;
}
