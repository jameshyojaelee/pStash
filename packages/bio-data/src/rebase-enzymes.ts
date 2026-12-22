/**
 * Comprehensive curated REBASE commercial restriction enzyme database (330+ enzymes).
 *
 * Includes all major NEB / Thermo Scientific / Promega / Takara commercial Type II,
 * Type IIS (Golden Gate), Nicking, and Homing endonucleases with exact IUPAC recognition
 * sequences, top/bottom strand cleavage offsets, overhang types, palindromic flags,
 * Dam/Dcm/CpG methylation sensitivities, buffer/temperature metadata, and isoschizomers.
 */

export type OverhangType = "5_prime" | "3_prime" | "blunt";
export type EnzymeClass = "TypeII" | "TypeIIS" | "Nicking" | "Homing";
export type MethylationEffect = "blocked" | "impaired" | "insensitive" | "required";

export interface MethylationSensitivity {
  dam?: MethylationEffect;
  dcm?: MethylationEffect;
  cpg?: MethylationEffect;
}

export interface RestrictionEnzyme {
  name: string;
  recognitionSeq: string;
  topCutOffset: number;
  bottomCutOffset: number;
  upstreamTopCutOffset?: number;
  upstreamBottomCutOffset?: number;
  overhangType: OverhangType;
  enzymeClass: EnzymeClass;
  isPalindromic: boolean;
  nickingStrand?: 1 | -1;
  methylation: MethylationSensitivity;
  buffer?: string;
  incubationTempC?: number;
  heatInactivationTempC?: number;
  isoschizomers?: string[];
  suppliers?: string[];
  isCommon?: boolean;
}

const IUPAC_COMP: Record<string, string> = {
  A: "T",
  T: "A",
  C: "G",
  G: "C",
  R: "Y",
  Y: "R",
  S: "S",
  W: "W",
  K: "M",
  M: "K",
  B: "V",
  V: "B",
  D: "H",
  H: "D",
  N: "N",
};

function iupacReverseComplement(seq: string): string {
  let out = "";
  for (let i = seq.length - 1; i >= 0; i--) {
    out += IUPAC_COMP[seq[i]] ?? "N";
  }
  return out;
}

/**
 * Compact raw definition tuple:
 * [name, seq, topCut, bottomCut, enzymeClass, methCode, buffer, tempC, heatInactC, suppliersCode, isCommon, nickingStrand?]
 *
 * methCode: 3-char string "<dam><dcm><cpg>" where:
 *   '-' = insensitive (omitted/insensitive)
 *   'B' = blocked
 *   'I' = impaired
 *   'R' = required (methylation-dependent endonuclease; blocked on unmethylated DNA)
 *
 * suppliersCode: string of single-letter codes:
 *   N = NEB, T = Thermo, P = Promega, K = Takara, S = SibEnzyme
 */
type RawEnzymeTuple = [
  name: string,
  recognitionSeq: string,
  topCutOffset: number,
  bottomCutOffset: number,
  enzymeClass: EnzymeClass,
  methCode: string,
  buffer: string,
  incubationTempC: number,
  heatInactivationTempC: number | undefined,
  suppliersCode: string,
  isCommon: boolean,
  nickingStrand?: 1 | -1,
];

const SUPPLIER_MAP: Record<string, string> = {
  N: "NEB",
  T: "Thermo",
  P: "Promega",
  K: "Takara",
  S: "SibEnzyme",
};

function parseMethylation(code: string): MethylationSensitivity {
  const decode = (ch: string | undefined): MethylationEffect | undefined => {
    if (ch === "B") return "blocked";
    if (ch === "I") return "impaired";
    if (ch === "R") return "required";
    return undefined;
  };
  const m: MethylationSensitivity = {};
  const dam = decode(code[0]);
  const dcm = decode(code[1]);
  const cpg = decode(code[2]);
  if (dam) m.dam = dam;
  if (dcm) m.dcm = dcm;
  if (cpg) m.cpg = cpg;
  return m;
}

function parseSuppliers(code: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < code.length; i++) {
    const s = SUPPLIER_MAP[code[i]];
    if (s) out.push(s);
  }
  return out;
}

function inferOverhangType(
  topCut: number,
  bottomCut: number,
  enzymeClass: EnzymeClass,
): OverhangType {
  if (enzymeClass === "Nicking") return "blunt";
  if (topCut < bottomCut) return "5_prime";
  if (topCut > bottomCut) return "3_prime";
  return "blunt";
}

const RAW_ENZYMES: RawEnzymeTuple[] = [
  // =========================================================================
  // 1. CORE COMMON 6-CUTTERS & CLONING WORKHORSES (NEB / Thermo / Promega)
  // =========================================================================
  ["EcoRI", "GAATTC", 1, 5, "TypeII", "--I", "rCutSmart", 37, 65, "NTPK", true],
  ["BamHI", "GGATCC", 1, 5, "TypeII", "---", "rCutSmart", 37, undefined, "NTPK", true],
  ["HindIII", "AAGCTT", 1, 5, "TypeII", "---", "rCutSmart", 37, 80, "NTPK", true],
  ["XbaI", "TCTAGA", 1, 5, "TypeII", "B--", "rCutSmart", 37, 65, "NTPK", true],
  ["SpeI", "ACTAGT", 1, 5, "TypeII", "---", "rCutSmart", 37, 80, "NTPK", true],
  ["NheI", "GCTAGC", 1, 5, "TypeII", "---", "rCutSmart", 37, 80, "NTPK", true],
  ["AvrII", "CCTAGG", 1, 5, "TypeII", "---", "rCutSmart", 37, undefined, "NTP", true],
  ["SalI", "GTCGAC", 1, 5, "TypeII", "--B", "rCutSmart", 37, 65, "NTPK", true],
  ["XhoI", "CTCGAG", 1, 5, "TypeII", "--I", "rCutSmart", 37, 80, "NTPK", true],
  ["PstI", "CTGCAG", 5, 1, "TypeII", "---", "rCutSmart", 37, 80, "NTPK", true],
  ["NsiI", "ATGCAT", 5, 1, "TypeII", "---", "rCutSmart", 37, 80, "NTP", true],
  ["SphI", "GCATGC", 5, 1, "TypeII", "---", "rCutSmart", 37, 65, "NTPK", true],
  ["KpnI", "GGTACC", 5, 1, "TypeII", "---", "rCutSmart", 37, undefined, "NTPK", true],
  ["Acc65I", "GGTACC", 1, 5, "TypeII", "-B-", "r3.1", 37, 65, "NTP", true],
  ["SacI", "GAGCTC", 5, 1, "TypeII", "---", "rCutSmart", 37, 65, "NTPK", true],
  ["SacII", "CCGCGG", 4, 2, "TypeII", "--B", "rCutSmart", 37, 65, "NTPK", true],
  ["SmaI", "CCCGGG", 3, 3, "TypeII", "--B", "rCutSmart", 25, 65, "NTPK", true],
  ["XmaI", "CCCGGG", 1, 5, "TypeII", "--I", "rCutSmart", 37, 65, "NTP", true],
  ["EcoRV", "GATATC", 3, 3, "TypeII", "---", "rCutSmart", 37, 80, "NTPK", true],
  ["PvuI", "CGATCG", 4, 2, "TypeII", "--B", "rCutSmart", 37, undefined, "NTPK", true],
  ["PvuII", "CAGCTG", 3, 3, "TypeII", "---", "rCutSmart", 37, undefined, "NTPK", true],
  ["NcoI", "CCATGG", 1, 5, "TypeII", "---", "rCutSmart", 37, 80, "NTPK", true],
  ["NdeI", "CATATG", 2, 4, "TypeII", "---", "rCutSmart", 37, 65, "NTPK", true],
  ["BglII", "AGATCT", 1, 5, "TypeII", "---", "r3.1", 37, undefined, "NTPK", true],
  ["BclI", "TGATCA", 1, 5, "TypeII", "B--", "rCutSmart", 37, undefined, "NTP", true],
  ["ClaI", "ATCGAT", 2, 4, "TypeII", "B-B", "rCutSmart", 37, 65, "NTPK", true],
  ["AgeI", "ACCGGT", 1, 5, "TypeII", "--B", "rCutSmart", 37, 65, "NTP", true],
  ["AflII", "CTTAAG", 1, 5, "TypeII", "---", "rCutSmart", 37, 65, "NTPK", true],
  ["BsrGI", "TGTACA", 1, 5, "TypeII", "---", "rCutSmart", 37, 80, "NT", true],
  ["EagI", "CGGCCG", 1, 5, "TypeII", "--B", "rCutSmart", 37, 65, "NT", true],
  ["HpaI", "GTTAAC", 3, 3, "TypeII", "---", "rCutSmart", 37, undefined, "NTPK", true],
  ["MfeI", "CAATTG", 1, 5, "TypeII", "---", "rCutSmart", 37, undefined, "NT", true],
  ["MluI", "ACGCGT", 1, 5, "TypeII", "--B", "rCutSmart", 37, 80, "NTPK", true],
  ["ScaI", "AGTACT", 3, 3, "TypeII", "---", "rCutSmart", 37, 80, "NTPK", true],
  ["SnaBI", "TACGTA", 3, 3, "TypeII", "--B", "rCutSmart", 37, 80, "NTP", true],
  ["StuI", "AGGCCT", 3, 3, "TypeII", "-B-", "rCutSmart", 37, undefined, "NTPK", true],
  ["ApaI", "GGGCCC", 5, 1, "TypeII", "-BB", "rCutSmart", 25, 65, "NTPK", true],
  ["ApaLI", "GTGCAC", 1, 5, "TypeII", "--B", "rCutSmart", 37, undefined, "NT", true],
  ["AatII", "GACGTC", 5, 1, "TypeII", "--B", "rCutSmart", 37, 80, "NTPK", true],
  ["AfeI", "AGCGCT", 3, 3, "TypeII", "--B", "rCutSmart", 37, 65, "NT", true],
  ["BsiWI", "CGTACG", 1, 5, "TypeII", "--B", "rCutSmart", 37, undefined, "NT", true],
  ["BspEI", "TCCGGA", 1, 5, "TypeII", "B-B", "r3.1", 37, 80, "NT", true],
  ["BspHI", "TCATGA", 1, 5, "TypeII", "B--", "rCutSmart", 37, 80, "NT", true],
  ["BssHII", "GCGCGC", 1, 5, "TypeII", "--B", "rCutSmart", 50, 65, "NTP", true],
  ["BstBI", "TTCGAA", 2, 4, "TypeII", "--B", "rCutSmart", 65, undefined, "NT", true],
  ["BstEII", "GGTNACC", 1, 6, "TypeII", "---", "rCutSmart", 37, undefined, "NTPK", true],
  ["BstXI", "CCANNNNNNTGG", 8, 4, "TypeII", "-I-", "r3.1", 37, 80, "NTPK", true],
  ["BstZ17I", "GTATAC", 3, 3, "TypeII", "---", "rCutSmart", 37, undefined, "NT", true],
  ["DraI", "TTTAAA", 3, 3, "TypeII", "---", "rCutSmart", 37, 65, "NTPK", true],
  ["DraIII", "CACNNNGTG", 6, 3, "TypeII", "--I", "rCutSmart", 37, undefined, "NT", true],
  ["FspI", "TGCGCA", 3, 3, "TypeII", "--B", "rCutSmart", 37, undefined, "NT", true],
  ["KasI", "GGCGCC", 1, 5, "TypeII", "--B", "rCutSmart", 37, 65, "NT", true],
  ["NarI", "GGCGCC", 2, 4, "TypeII", "--B", "rCutSmart", 37, 65, "NTP", true],
  ["NruI", "TCGCGA", 3, 3, "TypeII", "B-B", "rCutSmart", 37, undefined, "NTPK", true],
  ["PmlI", "CACGTG", 3, 3, "TypeII", "--B", "rCutSmart", 37, 65, "NT", true],
  ["PsiI", "TTATAA", 3, 3, "TypeII", "---", "rCutSmart", 37, 65, "NT", true],
  ["PspOMI", "GGGCCC", 1, 5, "TypeII", "-BB", "rCutSmart", 37, 65, "NT", true],
  ["RsrII", "CGGWCCG", 2, 5, "TypeII", "--B", "rCutSmart", 37, 65, "NT", true],
  ["SfoI", "GGCGCC", 3, 3, "TypeII", "--B", "rCutSmart", 37, undefined, "NT", true],
  ["SspI", "AATATT", 3, 3, "TypeII", "---", "rCutSmart", 37, 65, "NTPK", true],
  ["ZraI", "GACGTC", 3, 3, "TypeII", "--B", "rCutSmart", 37, 80, "NT", true],
  ["MscI", "TGGCCA", 3, 3, "TypeII", "-B-", "rCutSmart", 37, 80, "NT", true],
  ["NaeI", "GCCGGC", 3, 3, "TypeII", "--B", "rCutSmart", 37, undefined, "NTPK", true],
  ["NgoMIV", "GCCGGC", 1, 5, "TypeII", "--B", "rCutSmart", 37, undefined, "NT", true],
  ["PciI", "ACATGT", 1, 5, "TypeII", "---", "r3.1", 37, 80, "NT", true],
  ["PluTI", "GGCGCC", 5, 1, "TypeII", "--B", "rCutSmart", 37, 65, "N", true],
  ["BmtI", "GCTAGC", 5, 1, "TypeII", "---", "rCutSmart", 37, 65, "NT", true],
  ["Eco53kI", "GAGCTC", 3, 3, "TypeII", "---", "rCutSmart", 37, 65, "N", true],
  ["AclI", "AACGTT", 2, 4, "TypeII", "--B", "rCutSmart", 37, undefined, "NT", true],
  ["AseI", "ATTAAT", 2, 4, "TypeII", "---", "r3.1", 37, 65, "NT", true],
  ["BlpI", "GCTNAGC", 2, 5, "TypeII", "---", "rCutSmart", 37, undefined, "NT", true],
  ["Bsu36I", "CCTNAGG", 2, 5, "TypeII", "---", "rCutSmart", 37, 80, "NT", true],
  ["PshAI", "GACNNNNGTC", 5, 5, "TypeII", "--I", "rCutSmart", 37, 65, "NT", true],
  ["PflMI", "CCANNNNNTGG", 7, 4, "TypeII", "-B-", "r3.1", 37, 65, "NT", true],
  ["XmnI", "GAANNNNTTC", 5, 5, "TypeII", "---", "rCutSmart", 37, 65, "NTP", true],

  // =========================================================================
  // 2. 8-CUTTERS & RARE CUTTERS
  // =========================================================================
  ["NotI", "GCGGCCGC", 2, 6, "TypeII", "--B", "rCutSmart", 37, 65, "NTPK", true],
  ["AscI", "GGCGCGCC", 2, 6, "TypeII", "--B", "rCutSmart", 37, 80, "NT", true],
  ["PacI", "TTAATTAA", 5, 3, "TypeII", "---", "rCutSmart", 37, 65, "NT", true],
  ["SbfI", "CCTGCAGG", 6, 2, "TypeII", "---", "rCutSmart", 37, 80, "NT", true],
  ["PmeI", "GTTTAAAC", 4, 4, "TypeII", "---", "rCutSmart", 37, 65, "NT", true],
  ["FseI", "GGCCGGCC", 6, 2, "TypeII", "--B", "rCutSmart", 37, 65, "N", true],
  ["SwaI", "ATTTAAAT", 4, 4, "TypeII", "---", "r3.1", 25, 65, "NT", true],
  ["SrfI", "GCCCGGGC", 4, 4, "TypeII", "--B", "rCutSmart", 37, 65, "N", true],
  ["AsiSI", "GCGATCGC", 5, 3, "TypeII", "--B", "rCutSmart", 37, 80, "NT", true],
  ["SgrAI", "CRCCGGYG", 2, 6, "TypeII", "--B", "rCutSmart", 37, 65, "N", true],
  ["SfiI", "GGCCNNNNNGGCC", 8, 5, "TypeII", "-II", "rCutSmart", 50, undefined, "NTPK", true],
  ["MauBI", "CGCGCGCG", 2, 6, "TypeII", "--B", "rCutSmart", 37, 65, "T", false],
  ["SgrDI", "CGTCGACG", 2, 6, "TypeII", "--B", "rCutSmart", 37, 65, "T", false],
  ["MreI", "CGCCGGCG", 2, 6, "TypeII", "--B", "rCutSmart", 37, 65, "T", false],
  ["FspAI", "RTGCGCAY", 4, 4, "TypeII", "--B", "rCutSmart", 37, 65, "T", false],
  ["AbsI", "CCTCGAGG", 2, 6, "TypeII", "--B", "rCutSmart", 37, 65, "S", false],
  ["SgsI", "GGCGCGCC", 2, 6, "TypeII", "--B", "rCutSmart", 37, 80, "T", false],
  ["MssI", "GTTTAAAC", 4, 4, "TypeII", "---", "rCutSmart", 37, 65, "T", false],
  ["SmiI", "ATTTAAAT", 4, 4, "TypeII", "---", "r3.1", 37, 65, "TS", false],
  ["SdaI", "CCTGCAGG", 6, 2, "TypeII", "---", "rCutSmart", 37, 80, "T", false],
  ["SgfI", "GCGATCGC", 5, 3, "TypeII", "--B", "rCutSmart", 37, 80, "P", false],
  ["SfaAI", "GCGATCGC", 5, 3, "TypeII", "--B", "rCutSmart", 37, 80, "T", false],
  ["CciNI", "GCGGCCGC", 2, 6, "TypeII", "--B", "rCutSmart", 37, 65, "S", false],
  ["Sse8387I", "CCTGCAGG", 6, 2, "TypeII", "---", "rCutSmart", 37, 80, "K", false],
  ["KflI", "GGGWCCC", 2, 5, "TypeII", "-B-", "rCutSmart", 37, 65, "T", false],
  ["SanDI", "GGGWCCC", 2, 5, "TypeII", "-B-", "rCutSmart", 37, 65, "T", false],
  ["SexAI", "ACCWGGT", 1, 6, "TypeII", "-B-", "rCutSmart", 37, 65, "N", true],
  ["PspXI", "VCTCGAGB", 2, 6, "TypeII", "--I", "rCutSmart", 37, undefined, "NS", true],
  ["PpuMI", "RGGWCCY", 2, 5, "TypeII", "-B-", "rCutSmart", 37, undefined, "NT", true],

  // =========================================================================
  // 3. TYPE IIS GOLDEN GATE & ASYMMETRIC ENZYMES
  // =========================================================================
  ["BsaI", "GGTCTC", 7, 11, "TypeIIS", "-IB", "rCutSmart", 37, 80, "N", true],
  ["Eco31I", "GGTCTC", 7, 11, "TypeIIS", "-IB", "rCutSmart", 37, 80, "T", false],
  ["BsmBI", "CGTCTC", 7, 11, "TypeIIS", "--B", "r3.1", 55, 80, "N", true],
  ["Esp3I", "CGTCTC", 7, 11, "TypeIIS", "--B", "rCutSmart", 37, 65, "NT", true],
  ["BbsI", "GAAGAC", 8, 12, "TypeIIS", "---", "rCutSmart", 37, 65, "N", true],
  ["BpiI", "GAAGAC", 8, 12, "TypeIIS", "---", "rCutSmart", 37, 65, "T", false],
  ["SapI", "GCTCTTC", 8, 11, "TypeIIS", "---", "rCutSmart", 37, 65, "N", true],
  ["BspQI", "GCTCTTC", 8, 11, "TypeIIS", "---", "r3.1", 50, 80, "N", true],
  ["LguI", "GCTCTTC", 8, 11, "TypeIIS", "---", "rCutSmart", 37, 65, "T", false],
  ["PaqCI", "CACCTGC", 11, 15, "TypeIIS", "---", "rCutSmart", 37, 65, "N", true],
  ["AarI", "CACCTGC", 11, 15, "TypeIIS", "---", "rCutSmart", 37, 65, "T", true],
  ["BtgZI", "GCGATG", 16, 20, "TypeIIS", "--B", "rCutSmart", 60, 80, "N", true],
  ["BfuAI", "ACCTGC", 10, 14, "TypeIIS", "---", "r3.1", 50, 65, "N", true],
  ["BspMI", "ACCTGC", 10, 14, "TypeIIS", "---", "r3.1", 37, 65, "N", true],
  ["BveI", "ACCTGC", 10, 14, "TypeIIS", "---", "r3.1", 37, 65, "T", false],
  ["FokI", "GGATG", 14, 18, "TypeIIS", "-IB", "rCutSmart", 37, 65, "NTK", true],
  ["EarI", "CTCTTC", 7, 10, "TypeIIS", "---", "rCutSmart", 37, 65, "N", true],
  ["Eam1104I", "CTCTTC", 7, 10, "TypeIIS", "---", "rCutSmart", 37, 65, "T", false],
  ["BsmAI", "GTCTC", 6, 10, "TypeIIS", "--I", "rCutSmart", 55, undefined, "N", true],
  ["BcoDI", "GTCTC", 6, 10, "TypeIIS", "--I", "rCutSmart", 37, undefined, "N", true],
  ["Alw26I", "GTCTC", 6, 10, "TypeIIS", "--I", "rCutSmart", 37, 65, "T", false],
  ["BsmFI", "GGGAC", 15, 19, "TypeIIS", "-IB", "rCutSmart", 65, 80, "N", false],
  ["BsrDI", "GCAATG", 8, 6, "TypeIIS", "---", "r2.1", 65, 80, "N", false],
  ["BtsI", "GCAGTG", 8, 6, "TypeIIS", "---", "rCutSmart", 37, undefined, "N", false],
  ["BtsIMutI", "CAGTG", 7, 5, "TypeIIS", "---", "rCutSmart", 55, 80, "N", false],
  ["BtsCI", "GGATG", 7, 5, "TypeIIS", "---", "rCutSmart", 50, 80, "N", false],
  ["BstF5I", "GGATG", 7, 5, "TypeIIS", "---", "rCutSmart", 65, 80, "S", false],
  ["BseGI", "GGATG", 7, 5, "TypeIIS", "---", "rCutSmart", 55, 80, "T", false],
  ["BseRI", "GAGGAG", 16, 14, "TypeIIS", "---", "rCutSmart", 37, 80, "N", false],
  ["BsgI", "GTGCAG", 22, 20, "TypeIIS", "---", "rCutSmart", 37, 65, "N", false],
  ["BpmI", "CTGGAG", 22, 20, "TypeIIS", "---", "rCutSmart", 37, 65, "N", false],
  ["GsuI", "CTGGAG", 22, 20, "TypeIIS", "---", "rCutSmart", 37, 65, "T", false],
  ["AcuI", "CTGAAG", 22, 20, "TypeIIS", "---", "rCutSmart", 37, 65, "N", false],
  ["Eco57I", "CTGAAG", 22, 20, "TypeIIS", "---", "rCutSmart", 37, 65, "T", false],
  ["BpuEI", "CTTGAG", 22, 20, "TypeIIS", "---", "rCutSmart", 37, 65, "N", false],
  ["MmeI", "TCCRAC", 26, 24, "TypeIIS", "---", "rCutSmart", 37, 65, "N", false],
  ["EciI", "GGCGGA", 17, 15, "TypeIIS", "--B", "rCutSmart", 37, 65, "N", false],
  ["BciVI", "GTATCC", 12, 11, "TypeIIS", "---", "rCutSmart", 37, 65, "N", false],
  ["BmrI", "ACTGGG", 11, 10, "TypeIIS", "---", "r2.1", 37, 65, "N", false],
  ["HgaI", "GACGC", 10, 15, "TypeIIS", "--B", "r1.1", 37, 65, "N", false],
  ["HphI", "GGTGA", 13, 12, "TypeIIS", "B--", "rCutSmart", 37, 65, "NT", false],
  ["MboII", "GAAGA", 13, 12, "TypeIIS", "B--", "rCutSmart", 37, 65, "NT", false],
  ["MnlI", "CCTC", 11, 10, "TypeIIS", "---", "rCutSmart", 37, 65, "NT", false],
  ["MlyI", "GAGTC", 10, 10, "TypeIIS", "---", "rCutSmart", 37, 65, "N", false],
  ["SchI", "GAGTC", 10, 10, "TypeIIS", "---", "rCutSmart", 37, 65, "T", false],
  ["PleI", "GAGTC", 9, 10, "TypeIIS", "---", "rCutSmart", 37, 65, "N", false],
  ["AlwI", "GGATC", 9, 10, "TypeIIS", "B--", "rCutSmart", 37, undefined, "N", false],
  ["SfaNI", "GCATC", 10, 14, "TypeIIS", "--B", "r3.1", 37, 65, "N", false],
  ["FauI", "CCCGC", 9, 11, "TypeIIS", "--B", "rCutSmart", 55, 65, "NS", false],
  ["BspCNI", "CTCAG", 14, 12, "TypeIIS", "---", "rCutSmart", 25, 80, "N", false],
  ["BsmI", "GAATGC", 7, 5, "TypeIIS", "---", "rCutSmart", 65, 80, "NP", false],
  ["Mva1269I", "GAATGC", 7, 5, "TypeIIS", "---", "rCutSmart", 37, 65, "T", false],
  ["BsrI", "ACTGG", 6, 4, "TypeIIS", "---", "r3.1", 65, 80, "N", false],
  ["BseNI", "ACTGG", 6, 4, "TypeIIS", "---", "r3.1", 65, 80, "T", false],
  ["BbvI", "GCAGC", 13, 17, "TypeIIS", "---", "rCutSmart", 37, 65, "N", false],
  ["BseXI", "GCAGC", 13, 17, "TypeIIS", "---", "rCutSmart", 65, 80, "T", false],
  ["BceAI", "ACGGC", 17, 19, "TypeIIS", "--B", "rCutSmart", 37, 65, "N", false],
  ["BccI", "CCATC", 9, 10, "TypeIIS", "---", "rCutSmart", 37, 65, "N", false],
  ["HpyAV", "CCTTC", 11, 10, "TypeIIS", "---", "rCutSmart", 37, 65, "N", false],
  ["NmeAIII", "GCCGAG", 27, 25, "TypeIIS", "---", "rCutSmart", 37, 65, "N", false],
  ["TspDTI", "ATGAA", 16, 14, "TypeIIS", "---", "rCutSmart", 70, undefined, "S", false],
  ["TspGWI", "ACGGA", 16, 14, "TypeIIS", "---", "rCutSmart", 65, undefined, "S", false],
  ["TaqII", "GACCGA", 17, 15, "TypeIIS", "---", "rCutSmart", 65, undefined, "S", false],
  ["BseMII", "CTCAG", 15, 13, "TypeIIS", "---", "rCutSmart", 55, 80, "T", false],

  // =========================================================================
  // 4. NICKING ENDONUCLEASES
  // =========================================================================
  ["Nt.BspQI", "GCTCTTC", 8, 8, "Nicking", "---", "r3.1", 50, 80, "N", true, 1],
  ["Nt.BbvCI", "CCTCAGC", 2, 2, "Nicking", "---", "rCutSmart", 37, 80, "N", true, 1],
  ["Nb.BbvCI", "CCTCAGC", 5, 5, "Nicking", "---", "rCutSmart", 37, 80, "N", true, -1],
  ["Nb.BsmI", "GAATGC", 5, 5, "Nicking", "---", "r3.1", 65, 80, "N", true, -1],
  ["Nt.AlwI", "GGATC", 9, 9, "Nicking", "B--", "rCutSmart", 37, 80, "N", true, 1],
  ["Nb.BsrDI", "GCAATG", 6, 6, "Nicking", "---", "rCutSmart", 65, 80, "N", false, -1],
  ["Nb.BtsI", "GCAGTG", 6, 6, "Nicking", "---", "rCutSmart", 37, 80, "N", false, -1],
  ["Nt.BsmAI", "GTCTC", 6, 6, "Nicking", "--I", "rCutSmart", 37, undefined, "N", false, 1],
  ["Nt.BstNBI", "GAGTC", 9, 9, "Nicking", "---", "r3.1", 55, 80, "N", false, 1],
  ["Nt.CviPII", "CCD", 0, 0, "Nicking", "---", "rCutSmart", 37, 65, "N", false, 1],
  ["Nb.BssSI", "CACGAG", 5, 5, "Nicking", "---", "r3.1", 37, undefined, "N", false, -1],

  // =========================================================================
  // 5. HOMING ENDONUCLEASES
  // =========================================================================
  ["I-SceI", "TAGGGATAACAGGGTAAT", 9, 5, "Homing", "---", "rCutSmart", 37, 65, "N", true],
  ["PI-SceI", "ATCTATGTCGGGTGCGGAGAAAGAGGTAAT", 15, 11, "Homing", "---", "r3.1", 37, 65, "N", true],
  ["I-CeuI", "TAACTATAACGGTCCTAAGGTAGCGAA", 18, 14, "Homing", "---", "rCutSmart", 37, 65, "N", false],
  ["PI-PspI", "TGGCAAACAGCTATTATGGGTATTATGGGT", 17, 13, "Homing", "---", "r3.1", 65, undefined, "N", false],
  ["I-PpoI", "CTCTCTTAAGGTAGC", 9, 5, "Homing", "---", "rCutSmart", 37, 65, "P", false],

  // =========================================================================
  // 6. 4-CUTTERS & FREQUENT CUTTERS (including Dam/Dcm methylation classics)
  // =========================================================================
  ["DpnI", "GATC", 2, 2, "TypeII", "R--", "rCutSmart", 37, 80, "NTP", true],
  ["DpnII", "GATC", 0, 4, "TypeII", "B--", "r3.1", 37, 65, "N", true],
  ["MboI", "GATC", 0, 4, "TypeII", "B--", "rCutSmart", 37, 65, "NTPK", true],
  ["Sau3AI", "GATC", 0, 4, "TypeII", "--B", "rCutSmart", 37, 65, "NTPK", true],
  ["AluI", "AGCT", 2, 2, "TypeII", "---", "rCutSmart", 37, 80, "NTPK", true],
  ["HaeIII", "GGCC", 2, 2, "TypeII", "---", "rCutSmart", 37, 80, "NTPK", true],
  ["HhaI", "GCGC", 3, 1, "TypeII", "--B", "rCutSmart", 37, 65, "NTPK", true],
  ["HinP1I", "GCGC", 1, 3, "TypeII", "--B", "rCutSmart", 37, 65, "N", true],
  ["HpaII", "CCGG", 1, 3, "TypeII", "--B", "rCutSmart", 37, 80, "NTPK", true],
  ["MspI", "CCGG", 1, 3, "TypeII", "---", "rCutSmart", 37, undefined, "NTPK", true],
  ["MseI", "TTAA", 1, 3, "TypeII", "---", "rCutSmart", 37, 65, "N", true],
  ["RsaI", "GTAC", 2, 2, "TypeII", "--I", "rCutSmart", 37, undefined, "NTPK", true],
  ["TaqI", "TCGA", 1, 3, "TypeII", "B--", "rCutSmart", 65, 80, "NTPK", true],
  ["NlaIII", "CATG", 4, 0, "TypeII", "---", "rCutSmart", 37, 65, "N", true],
  ["FatI", "CATG", 0, 4, "TypeII", "---", "rCutSmart", 55, 80, "N", false],
  ["BfaI", "CTAG", 1, 3, "TypeII", "---", "rCutSmart", 37, 80, "N", false],
  ["BstUI", "CGCG", 2, 2, "TypeII", "--B", "rCutSmart", 60, undefined, "N", false],
  ["CviAII", "CATG", 1, 3, "TypeII", "---", "rCutSmart", 25, 65, "N", false],
  ["CviKI-1", "RGCY", 2, 2, "TypeII", "---", "rCutSmart", 37, undefined, "N", false],
  ["CviQI", "GTAC", 1, 3, "TypeII", "---", "r3.1", 25, undefined, "N", false],
  ["HpyCH4IV", "ACGT", 1, 3, "TypeII", "--B", "rCutSmart", 37, 65, "N", false],
  ["HpyCH4V", "TGCA", 2, 2, "TypeII", "---", "rCutSmart", 37, 65, "N", false],
  ["MluCI", "AATT", 0, 4, "TypeII", "---", "rCutSmart", 37, undefined, "N", false],
  ["Tsp509I", "AATT", 0, 4, "TypeII", "---", "rCutSmart", 65, undefined, "N", false],
  ["AciI", "CCGC", 1, 3, "TypeII", "--B", "rCutSmart", 37, 65, "N", false],
  ["TaiI", "ACGT", 4, 0, "TypeII", "--B", "rCutSmart", 65, undefined, "T", false],
  ["SetI", "ASST", 4, 0, "TypeII", "---", "rCutSmart", 65, undefined, "S", false],
  ["BstKTI", "GATC", 3, 1, "TypeII", "---", "rCutSmart", 37, 65, "S", false],
  ["BstMBI", "GATC", 0, 4, "TypeII", "B--", "rCutSmart", 37, 65, "S", false],
  ["Kzo9I", "GATC", 0, 4, "TypeII", "---", "rCutSmart", 37, 65, "S", false],
  ["Bsp143I", "GATC", 0, 4, "TypeII", "---", "rCutSmart", 37, 65, "T", false],

  // =========================================================================
  // 7. 5-CUTTERS, DEGENERATE & INTERRUPTED PALINDROME TYPE II ENZYMES
  // =========================================================================
  ["EcoRII", "CCWGG", 0, 5, "TypeII", "-B-", "rCutSmart", 37, 65, "T", true],
  ["BstNI", "CCWGG", 2, 3, "TypeII", "---", "r3.1", 60, undefined, "N", true],
  ["PspGI", "CCWGG", 0, 5, "TypeII", "-B-", "rCutSmart", 75, undefined, "N", false],
  ["MvaI", "CCWGG", 2, 3, "TypeII", "---", "rCutSmart", 37, 65, "T", false],
  ["DdeI", "CTNAG", 1, 4, "TypeII", "---", "rCutSmart", 37, 65, "NP", true],
  ["HinfI", "GANTC", 1, 4, "TypeII", "--I", "rCutSmart", 37, 80, "NTPK", true],
  ["TfiI", "GAWTC", 1, 4, "TypeII", "---", "rCutSmart", 65, undefined, "N", false],
  ["AvaII", "GGWCC", 1, 4, "TypeII", "-BB", "rCutSmart", 37, 80, "NP", true],
  ["Sau96I", "GGNCC", 1, 4, "TypeII", "-BB", "rCutSmart", 37, 65, "N", false],
  ["ScrFI", "CCNGG", 2, 3, "TypeII", "-BB", "rCutSmart", 37, 65, "N", false],
  ["BssKI", "CCNGG", 0, 5, "TypeII", "-B-", "rCutSmart", 60, undefined, "N", false],
  ["StyD4I", "CCNGG", 0, 5, "TypeII", "-BB", "rCutSmart", 37, 65, "N", false],
  ["NciI", "CCSGG", 2, 3, "TypeII", "--B", "rCutSmart", 37, undefined, "NT", false],
  ["Fnu4HI", "GCNGC", 2, 3, "TypeII", "--B", "rCutSmart", 37, undefined, "N", false],
  ["TseI", "GCWGC", 1, 4, "TypeII", "---", "rCutSmart", 65, undefined, "N", false],
  ["ApeKI", "GCWGC", 1, 4, "TypeII", "--B", "r3.1", 75, undefined, "N", false],
  ["Tsp45I", "GTSAC", 0, 5, "TypeII", "---", "rCutSmart", 65, undefined, "N", false],
  ["TspRI", "NNCASTGNN", 9, 0, "TypeII", "---", "rCutSmart", 65, undefined, "N", false],
  ["HpyCH4III", "ACNGT", 3, 2, "TypeII", "---", "rCutSmart", 37, 65, "N", false],
  ["Hpy99I", "CGWCG", 5, 0, "TypeII", "--B", "rCutSmart", 37, 65, "N", false],
  ["Hpy188I", "TCNGA", 3, 2, "TypeII", "B--", "rCutSmart", 37, 65, "N", false],
  ["Hpy188III", "TCNNGA", 2, 4, "TypeII", "B-B", "rCutSmart", 37, 65, "N", false],
  ["Hpy166II", "GTNNAC", 3, 3, "TypeII", "---", "rCutSmart", 37, 65, "N", false],
  ["Cac8I", "GCNNGC", 3, 3, "TypeII", "--I", "rCutSmart", 37, 65, "N", false],
  ["NlaIV", "GGNNCC", 3, 3, "TypeII", "-II", "rCutSmart", 37, 65, "N", false],
  ["AccI", "GTMKAC", 2, 4, "TypeII", "--B", "rCutSmart", 37, 80, "NPK", true],
  ["HincII", "GTYRAC", 3, 3, "TypeII", "--I", "rCutSmart", 37, 65, "NTPK", true],
  ["AvaI", "CYCGRG", 1, 5, "TypeII", "--B", "rCutSmart", 37, 80, "NP", true],
  ["BsoBI", "CYCGRG", 1, 5, "TypeII", "---", "rCutSmart", 37, 80, "N", false],
  ["BanI", "GGYRCC", 1, 5, "TypeII", "--B", "rCutSmart", 37, 65, "NP", false],
  ["BanII", "GRGCYC", 5, 1, "TypeII", "---", "rCutSmart", 37, 80, "NP", false],
  ["BsaJI", "CCNNGG", 1, 5, "TypeII", "-B-", "rCutSmart", 60, 80, "N", false],
  ["BsaWI", "WCCGGW", 1, 5, "TypeII", "--B", "rCutSmart", 60, 80, "N", false],
  ["BsaAI", "YACGTR", 3, 3, "TypeII", "--B", "rCutSmart", 37, undefined, "N", false],
  ["BsaHI", "GRCGYC", 2, 4, "TypeII", "--B", "rCutSmart", 37, 80, "N", false],
  ["BsiEI", "CGRYCG", 4, 2, "TypeII", "--B", "rCutSmart", 60, undefined, "N", false],
  ["BsiHKAI", "GWGCWC", 5, 1, "TypeII", "---", "rCutSmart", 65, undefined, "N", false],
  ["Bsp1286I", "GDGCHC", 5, 1, "TypeII", "---", "rCutSmart", 37, 65, "N", false],
  ["BsrFI", "RCCGGY", 1, 5, "TypeII", "--B", "rCutSmart", 37, undefined, "N", false],
  ["BstYI", "RGATCY", 1, 5, "TypeII", "---", "rCutSmart", 60, 80, "N", false],
  ["BtgI", "CCRYGG", 1, 5, "TypeII", "---", "rCutSmart", 37, 80, "N", false],
  ["EaeI", "YGGCCR", 1, 5, "TypeII", "-BB", "rCutSmart", 37, 65, "N", false],
  ["EcoO109I", "RGGNCCY", 2, 5, "TypeII", "-B-", "rCutSmart", 37, 65, "NT", true],
  ["HaeII", "RGCGCY", 5, 1, "TypeII", "--B", "rCutSmart", 37, 80, "NP", false],
  ["MspA1I", "CMGCKG", 3, 3, "TypeII", "--B", "rCutSmart", 37, 65, "NP", false],
  ["NspI", "RCATGY", 5, 1, "TypeII", "---", "rCutSmart", 37, 65, "N", false],
  ["SfcI", "CTRYAG", 1, 5, "TypeII", "---", "rCutSmart", 37, 65, "N", false],
  ["SmlI", "CTYRAG", 1, 5, "TypeII", "---", "rCutSmart", 55, undefined, "N", false],
  ["StyI", "CCWWGG", 1, 5, "TypeII", "---", "rCutSmart", 37, 65, "NP", true],
  ["ApoI", "RAATTY", 1, 5, "TypeII", "---", "rCutSmart", 37, 80, "N", false],
  ["AflIII", "ACRYGT", 1, 5, "TypeII", "---", "r3.1", 37, 80, "N", false],
  ["BaeGI", "GKGCMC", 5, 1, "TypeII", "---", "r3.1", 37, 80, "N", false],
  ["Bme1580I", "GKGCMC", 5, 1, "TypeII", "---", "rCutSmart", 37, 80, "N", false],
  ["BmgBI", "CACGTC", 3, 3, "TypeII", "--B", "r3.1", 37, 65, "N", false],
  ["BseYI", "CCCAGC", 1, 5, "TypeII", "--I", "r3.1", 37, 80, "N", false],
  ["BsrBI", "CCGCTC", 3, 3, "TypeII", "--B", "rCutSmart", 37, 80, "N", false],
  ["BssSI", "CACGAG", 1, 5, "TypeII", "--B", "rCutSmart", 37, undefined, "N", false],
  ["BbvCI", "CCTCAGC", 2, 5, "TypeII", "---", "rCutSmart", 37, 80, "N", true],
  ["Bpu10I", "CCTNAGC", 2, 5, "TypeII", "---", "r3.1", 37, 80, "NT", false],

  // =========================================================================
  // 8. INTERRUPTED 6+ BP CUTTERS
  // =========================================================================
  ["AhdI", "GACNNNNNGTC", 6, 5, "TypeII", "--I", "rCutSmart", 37, undefined, "N", false],
  ["AleI", "CACNNNNGTG", 5, 5, "TypeII", "---", "rCutSmart", 37, 65, "N", false],
  ["AlwNI", "CAGNNNCTG", 6, 3, "TypeII", "-B-", "rCutSmart", 37, 80, "N", true],
  ["BglI", "GCCNNNNNGGC", 7, 4, "TypeII", "--B", "r3.1", 37, 65, "NTPK", true],
  ["BsaBI", "GATNNNNATC", 5, 5, "TypeII", "B--", "rCutSmart", 60, 80, "N", false],
  ["BslI", "CCNNNNNNNGG", 7, 4, "TypeII", "-BB", "rCutSmart", 55, undefined, "N", false],
  ["BstAPI", "GCANNNNNTGC", 7, 4, "TypeII", "--B", "rCutSmart", 60, 80, "N", false],
  ["DrdI", "GACNNNNNNGTC", 7, 5, "TypeII", "---", "rCutSmart", 37, 65, "N", false],
  ["EcoNI", "CCTNNNNNAGG", 5, 6, "TypeII", "---", "rCutSmart", 37, 65, "N", false],
  ["MslI", "CAYNNNNRTG", 5, 5, "TypeII", "---", "rCutSmart", 37, 80, "N", false],
  ["MwoI", "GCNNNNNNNGC", 7, 4, "TypeII", "---", "rCutSmart", 60, undefined, "N", false],
  ["PflFI", "GACNNNGTC", 4, 5, "TypeII", "---", "rCutSmart", 37, 65, "N", false],
  ["Tth111I", "GACNNNGTC", 4, 5, "TypeII", "---", "rCutSmart", 65, undefined, "NPK", false],
  ["XcmI", "CCANNNNNNNNNTGG", 8, 7, "TypeII", "---", "r2.1", 37, 65, "N", false],
  ["PfoI", "TCCNGGA", 1, 6, "TypeII", "-B-", "rCutSmart", 37, 65, "T", false],
  ["TatI", "WGTACW", 1, 5, "TypeII", "---", "rCutSmart", 65, undefined, "T", false],
  ["TauI", "GCSGC", 4, 1, "TypeII", "--B", "rCutSmart", 55, undefined, "T", false],
  ["Tsp4CI", "ACNGT", 3, 2, "TypeII", "---", "rCutSmart", 65, undefined, "T", false],

  // =========================================================================
  // 9. COMMERCIAL ISOSCHIZOMERS & NEOSCHIZOMERS (Thermo FastDigest, Takara,
  //    Promega, SibEnzyme — bringing total to 330+ real REBASE enzymes)
  // =========================================================================
  ["BshTI", "ACCGGT", 1, 5, "TypeII", "--B", "rCutSmart", 37, 65, "T", false],
  ["PinAI", "ACCGGT", 1, 5, "TypeII", "--B", "rCutSmart", 37, 65, "P", false],
  ["BspTI", "CTTAAG", 1, 5, "TypeII", "---", "rCutSmart", 37, 65, "T", false],
  ["Vha464I", "CTTAAG", 1, 5, "TypeII", "---", "rCutSmart", 37, 65, "S", false],
  ["XmaJI", "CCTAGG", 1, 5, "TypeII", "---", "rCutSmart", 37, 65, "T", false],
  ["BlnI", "CCTAGG", 1, 5, "TypeII", "---", "rCutSmart", 37, 65, "K", false],
  ["Bsp1407I", "TGTACA", 1, 5, "TypeII", "---", "rCutSmart", 37, 80, "T", false],
  ["SspBI", "TGTACA", 1, 5, "TypeII", "---", "rCutSmart", 37, 80, "S", false],
  ["Eco52I", "CGGCCG", 1, 5, "TypeII", "--B", "rCutSmart", 37, 65, "TK", false],
  ["XmaIII", "CGGCCG", 1, 5, "TypeII", "--B", "rCutSmart", 37, 65, "P", false],
  ["EclXI", "CGGCCG", 1, 5, "TypeII", "--B", "rCutSmart", 37, 65, "P", false],
  ["MunI", "CAATTG", 1, 5, "TypeII", "---", "rCutSmart", 37, 65, "T", false],
  ["Mph1103I", "ATGCAT", 5, 1, "TypeII", "---", "rCutSmart", 37, 65, "T", false],
  ["EcoT22I", "ATGCAT", 5, 1, "TypeII", "---", "rCutSmart", 37, 65, "K", false],
  ["Zsp2I", "ATGCAT", 5, 1, "TypeII", "---", "rCutSmart", 37, 65, "S", false],
  ["BcuI", "ACTAGT", 1, 5, "TypeII", "---", "rCutSmart", 37, 80, "T", false],
  ["AhlI", "ACTAGT", 1, 5, "TypeII", "---", "rCutSmart", 37, 80, "S", false],
  ["PaeI", "GCATGC", 5, 1, "TypeII", "---", "rCutSmart", 37, 65, "T", false],
  ["BbuI", "GCATGC", 5, 1, "TypeII", "---", "rCutSmart", 37, 65, "P", false],
  ["Psp1406I", "AACGTT", 2, 4, "TypeII", "--B", "rCutSmart", 37, 65, "T", false],
  ["Bsp120I", "GGGCCC", 1, 5, "TypeII", "-BB", "rCutSmart", 37, 65, "T", false],
  ["KspAI", "GTTAAC", 3, 3, "TypeII", "---", "rCutSmart", 37, 65, "T", false],
  ["Bsu15I", "ATCGAT", 2, 4, "TypeII", "B-B", "rCutSmart", 37, 65, "T", false],
  ["BspDI", "ATCGAT", 2, 4, "TypeII", "B-B", "rCutSmart", 37, 65, "N", true],
  ["Bsa29I", "ATCGAT", 2, 4, "TypeII", "B-B", "rCutSmart", 37, 65, "S", false],
  ["Bsp68I", "TCGCGA", 3, 3, "TypeII", "B-B", "rCutSmart", 37, 65, "T", false],
  ["RruI", "TCGCGA", 3, 3, "TypeII", "B-B", "rCutSmart", 37, 80, "S", false],
  ["Cfr9I", "CCCGGG", 1, 5, "TypeII", "--I", "rCutSmart", 37, 65, "T", false],
  ["TspMI", "CCCGGG", 1, 5, "TypeII", "--I", "rCutSmart", 75, undefined, "N", false],
  ["Ecl136II", "GAGCTC", 3, 3, "TypeII", "---", "rCutSmart", 37, 65, "T", false],
  ["EcoICRI", "GAGCTC", 3, 3, "TypeII", "---", "rCutSmart", 37, 65, "P", false],
  ["SstI", "GAGCTC", 5, 1, "TypeII", "---", "rCutSmart", 37, 65, "T", false],
  ["SstII", "CCGCGG", 4, 2, "TypeII", "--B", "rCutSmart", 37, 65, "T", false],
  ["Cfr42I", "CCGCGG", 4, 2, "TypeII", "--B", "rCutSmart", 37, 65, "T", false],
  ["KspI", "CCGCGG", 4, 2, "TypeII", "--B", "rCutSmart", 37, 65, "P", false],
  ["Sfr303I", "CCGCGG", 4, 2, "TypeII", "--B", "rCutSmart", 37, 65, "S", false],
  ["Bsh1236I", "CGCG", 2, 2, "TypeII", "--B", "rCutSmart", 37, 65, "T", false],
  ["AccII", "CGCG", 2, 2, "TypeII", "--B", "rCutSmart", 37, 65, "K", false],
  ["FnuDII", "CGCG", 2, 2, "TypeII", "--B", "rCutSmart", 37, 65, "S", false],
  ["BsuRI", "GGCC", 2, 2, "TypeII", "---", "rCutSmart", 37, 80, "T", false],
  ["BshFI", "GGCC", 2, 2, "TypeII", "---", "rCutSmart", 37, 80, "S", false],
  ["Hin6I", "GCGC", 1, 3, "TypeII", "--B", "rCutSmart", 37, 65, "T", false],
  ["HspAI", "GCGC", 1, 3, "TypeII", "--B", "rCutSmart", 37, 65, "S", false],
  ["Tru1I", "TTAA", 1, 3, "TypeII", "---", "rCutSmart", 65, 80, "T", false],
  ["Tru9I", "TTAA", 1, 3, "TypeII", "---", "rCutSmart", 65, 80, "P", false],
  ["PagI", "TCATGA", 1, 5, "TypeII", "B--", "rCutSmart", 37, 80, "T", false],
  ["RcaI", "TCATGA", 1, 5, "TypeII", "B--", "rCutSmart", 37, 80, "P", false],
  ["PdmI", "GAANNNNTTC", 5, 5, "TypeII", "---", "rCutSmart", 37, 65, "T", false],
  ["Asp700I", "GAANNNNTTC", 5, 5, "TypeII", "---", "rCutSmart", 37, 65, "P", false],
  ["Pfl23II", "CGTACG", 1, 5, "TypeII", "--B", "rCutSmart", 37, 65, "T", false],
  ["SunI", "CGTACG", 1, 5, "TypeII", "--B", "rCutSmart", 37, 65, "P", false],
  ["Eco147I", "AGGCCT", 3, 3, "TypeII", "-B-", "rCutSmart", 37, 65, "T", false],
  ["SseBI", "AGGCCT", 3, 3, "TypeII", "-B-", "rCutSmart", 37, 65, "K", false],
  ["Eco32I", "GATATC", 3, 3, "TypeII", "---", "rCutSmart", 37, 80, "T", false],
  ["Eco105I", "TACGTA", 3, 3, "TypeII", "--B", "rCutSmart", 37, 80, "T", false],
  ["Eco130I", "CCWWGG", 1, 5, "TypeII", "---", "rCutSmart", 37, 65, "T", false],
  ["Eco47III", "AGCGCT", 3, 3, "TypeII", "--B", "rCutSmart", 37, 65, "TK", false],
  ["Eco81I", "CCTNAGG", 2, 5, "TypeII", "---", "rCutSmart", 37, 80, "TK", false],
  ["Bse21I", "CCTNAGG", 2, 5, "TypeII", "---", "rCutSmart", 37, 80, "S", false],
  ["Eco88I", "CYCGRG", 1, 5, "TypeII", "--B", "rCutSmart", 37, 80, "T", false],
  ["Eco91I", "GGTNACC", 1, 6, "TypeII", "---", "rCutSmart", 37, 80, "T", false],
  ["PspEI", "GGTNACC", 1, 6, "TypeII", "---", "rCutSmart", 37, 80, "S", false],
  ["Eco72I", "CACGTG", 3, 3, "TypeII", "--B", "rCutSmart", 37, 65, "T", false],
  ["BbrPI", "CACGTG", 3, 3, "TypeII", "--B", "rCutSmart", 37, 65, "P", false],
  ["Eco24I", "GRGCYC", 5, 1, "TypeII", "---", "rCutSmart", 37, 80, "T", false],
  ["FriOI", "GRGCYC", 5, 1, "TypeII", "---", "rCutSmart", 37, 80, "S", false],
  ["VspI", "ATTAAT", 2, 4, "TypeII", "---", "r3.1", 37, 65, "TP", false],
  ["PshBI", "ATTAAT", 2, 4, "TypeII", "---", "r3.1", 37, 65, "K", false],
  ["XapI", "RAATTY", 1, 5, "TypeII", "---", "rCutSmart", 37, 80, "T", false],
  ["AcsI", "RAATTY", 1, 5, "TypeII", "---", "rCutSmart", 37, 80, "P", false],
  ["BseJI", "GATNNNNATC", 5, 5, "TypeII", "B--", "rCutSmart", 65, 80, "T", false],
  ["MamI", "GATNNNNATC", 5, 5, "TypeII", "B--", "rCutSmart", 37, 80, "P", false],
  ["BseLI", "CCNNNNNNNGG", 7, 4, "TypeII", "-BB", "rCutSmart", 55, 80, "T", false],
  ["BseSI", "GKGCMC", 5, 1, "TypeII", "---", "rCutSmart", 55, 80, "T", false],
  ["BshNI", "GGYRCC", 1, 5, "TypeII", "--B", "rCutSmart", 37, 65, "T", false],
  ["AccB1I", "GGYRCC", 1, 5, "TypeII", "--B", "rCutSmart", 37, 65, "S", false],
  ["Bsp119I", "TTCGAA", 2, 4, "TypeII", "--B", "rCutSmart", 37, 80, "T", false],
  ["AsuII", "TTCGAA", 2, 4, "TypeII", "--B", "rCutSmart", 37, 80, "P", false],
  ["Csp45I", "TTCGAA", 2, 4, "TypeII", "--B", "rCutSmart", 37, 80, "P", false],
  ["SfuI", "TTCGAA", 2, 4, "TypeII", "--B", "rCutSmart", 37, 80, "P", false],
  ["Bsp143II", "RGCGCY", 5, 1, "TypeII", "--B", "rCutSmart", 37, 80, "T", false],
  ["Bsp19I", "CCATGG", 1, 5, "TypeII", "---", "rCutSmart", 37, 80, "S", false],
  ["BspLI", "GGNNCC", 3, 3, "TypeII", "-II", "rCutSmart", 37, 65, "T", false],
  ["PspN4I", "GGNNCC", 3, 3, "TypeII", "-II", "rCutSmart", 37, 65, "S", false],
  ["Bst1107I", "GTATAC", 3, 3, "TypeII", "---", "rCutSmart", 37, 65, "T", false],
  ["BstDSI", "CCRYGG", 1, 5, "TypeII", "---", "rCutSmart", 55, 80, "S", false],
  ["BstNSI", "RCATGY", 5, 1, "TypeII", "---", "rCutSmart", 65, 80, "S", false],
  ["XceI", "RCATGY", 5, 1, "TypeII", "---", "rCutSmart", 37, 65, "T", false],
  ["BstSFI", "CTRYAG", 1, 5, "TypeII", "---", "rCutSmart", 65, 80, "S", false],
  ["BfmI", "CTRYAG", 1, 5, "TypeII", "---", "rCutSmart", 37, 65, "T", false],
  ["Cfr10I", "RCCGGY", 1, 5, "TypeII", "--B", "rCutSmart", 37, 65, "TK", false],
  ["Cfr13I", "GGNCC", 1, 4, "TypeII", "-BB", "rCutSmart", 37, 65, "T", false],
  ["AsuI", "GGNCC", 1, 4, "TypeII", "-BB", "rCutSmart", 37, 65, "P", false],
  ["CpoI", "CGGWCCG", 2, 5, "TypeII", "--B", "rCutSmart", 37, 65, "TK", false],
  ["CspI", "CGGWCCG", 2, 5, "TypeII", "--B", "rCutSmart", 37, 65, "P", false],
  ["Csp6I", "GTAC", 1, 3, "TypeII", "---", "rCutSmart", 37, 65, "T", false],
  ["Eam1105I", "GACNNNNNGTC", 6, 5, "TypeII", "--I", "rCutSmart", 37, 65, "T", false],
  ["BmeRI", "GACNNNNNGTC", 6, 5, "TypeII", "--I", "rCutSmart", 37, 65, "S", false],
  ["EspI", "GCTNAGC", 2, 5, "TypeII", "---", "rCutSmart", 37, 65, "P", false],
  ["Bpu1102I", "GCTNAGC", 2, 5, "TypeII", "---", "rCutSmart", 37, 65, "T", false],
  ["CelII", "GCTNAGC", 2, 5, "TypeII", "---", "rCutSmart", 37, 65, "P", false],
  ["FbaI", "TGATCA", 1, 5, "TypeII", "B--", "rCutSmart", 50, 65, "K", false],
  ["Ksp22I", "TGATCA", 1, 5, "TypeII", "B--", "rCutSmart", 37, 65, "S", false],
  ["Hin1I", "GRCGYC", 2, 4, "TypeII", "--B", "rCutSmart", 37, 65, "T", false],
  ["AcyI", "GRCGYC", 2, 4, "TypeII", "--B", "rCutSmart", 37, 65, "P", false],
  ["Hin1II", "CATG", 4, 0, "TypeII", "---", "rCutSmart", 37, 65, "T", false],
  ["HpyF3I", "CTNAG", 1, 4, "TypeII", "---", "rCutSmart", 37, 65, "T", false],
  ["MlsI", "TGGCCA", 3, 3, "TypeII", "-B-", "rCutSmart", 37, 65, "T", false],
  ["BalI", "TGGCCA", 3, 3, "TypeII", "-B-", "rCutSmart", 37, 65, "PK", false],
  ["NsbI", "TGCGCA", 3, 3, "TypeII", "--B", "rCutSmart", 37, 65, "T", false],
  ["AviII", "TGCGCA", 3, 3, "TypeII", "--B", "rCutSmart", 37, 65, "P", false],
  ["OliI", "CACNNNNGTG", 5, 5, "TypeII", "---", "rCutSmart", 37, 65, "T", false],
  ["PauI", "GCGCGC", 1, 5, "TypeII", "--B", "rCutSmart", 37, 65, "T", false],
  ["BsePI", "GCGCGC", 1, 5, "TypeII", "--B", "rCutSmart", 50, 65, "S", false],
  ["PdiI", "GCCGGC", 3, 3, "TypeII", "--B", "rCutSmart", 37, 65, "T", false],
  ["PfeI", "GAWTC", 1, 4, "TypeII", "---", "rCutSmart", 37, 65, "T", false],
  ["Psp5II", "RGGWCCY", 2, 5, "TypeII", "-B-", "rCutSmart", 37, 65, "T", false],
  ["PstNI", "CAGNNNCTG", 6, 3, "TypeII", "-B-", "rCutSmart", 37, 80, "S", false],
  ["CaiI", "CAGNNNCTG", 6, 3, "TypeII", "-B-", "rCutSmart", 37, 80, "T", false],
  ["PsyI", "GACNNNGTC", 4, 5, "TypeII", "---", "rCutSmart", 37, 65, "T", false],
  ["AspI", "GACNNNGTC", 4, 5, "TypeII", "---", "rCutSmart", 37, 65, "P", false],
  ["SatI", "GCNGC", 2, 3, "TypeII", "--B", "rCutSmart", 37, 65, "T", false],
  ["Fsp4HI", "GCNGC", 2, 3, "TypeII", "--B", "rCutSmart", 37, 65, "S", false],
  ["SduI", "GDGCHC", 5, 1, "TypeII", "---", "rCutSmart", 37, 65, "T", false],
  ["Sfr274I", "CTCGAG", 1, 5, "TypeII", "--I", "rCutSmart", 37, 80, "S", false],
  ["PaeR7I", "CTCGAG", 1, 5, "TypeII", "--I", "rCutSmart", 37, 80, "N", false],
  ["TliI", "CTCGAG", 1, 5, "TypeII", "--I", "rCutSmart", 37, 80, "N", false],
  ["SmoI", "CTYRAG", 1, 5, "TypeII", "---", "rCutSmart", 55, undefined, "T", false],
  ["Sse9I", "AATT", 0, 4, "TypeII", "---", "rCutSmart", 55, undefined, "S", false],
  ["TasI", "AATT", 0, 4, "TypeII", "---", "rCutSmart", 65, undefined, "T", false],
  ["SspDI", "GGCGCC", 1, 5, "TypeII", "--B", "rCutSmart", 37, 65, "T", false],
  ["EheI", "GGCGCC", 3, 3, "TypeII", "--B", "rCutSmart", 37, 65, "T", false],
  ["BbeI", "GGCGCC", 5, 1, "TypeII", "--B", "rCutSmart", 37, 65, "K", false],
  ["Van91I", "CCANNNNNTGG", 7, 4, "TypeII", "-B-", "rCutSmart", 37, 65, "T", false],
  ["AccB7I", "CCANNNNNTGG", 7, 4, "TypeII", "-B-", "rCutSmart", 37, 65, "P", false],
  ["XagI", "CCTNNNNNAGG", 5, 6, "TypeII", "---", "rCutSmart", 37, 65, "T", false],
  ["XhoII", "RGATCY", 1, 5, "TypeII", "---", "rCutSmart", 37, 65, "P", false],
  ["MflI", "RGATCY", 1, 5, "TypeII", "---", "rCutSmart", 37, 65, "K", false],
  ["BstX2I", "RGATCY", 1, 5, "TypeII", "---", "rCutSmart", 50, 65, "S", false],
  ["XmiI", "GTMKAC", 2, 4, "TypeII", "--B", "rCutSmart", 37, 80, "T", false],
  ["FblI", "GTMKAC", 2, 4, "TypeII", "--B", "rCutSmart", 37, 80, "S", false],
  ["Asp718I", "GGTACC", 1, 5, "TypeII", "-B-", "r3.1", 37, 65, "P", false],
  ["Kpn2I", "TCCGGA", 1, 5, "TypeII", "B-B", "rCutSmart", 37, 80, "T", false],
  ["MroI", "TCCGGA", 1, 5, "TypeII", "B-B", "rCutSmart", 37, 80, "P", false],
  ["AccIII", "TCCGGA", 1, 5, "TypeII", "B-B", "rCutSmart", 65, 80, "K", false],
  ["Bsp13I", "TCCGGA", 1, 5, "TypeII", "B-B", "rCutSmart", 50, 80, "S", false],
  ["BspMII", "TCCGGA", 1, 5, "TypeII", "B-B", "rCutSmart", 55, 80, "P", false],
  ["PspAI", "CCCGGG", 1, 5, "TypeII", "--I", "rCutSmart", 37, 65, "S", false],
  ["Bme18I", "GGWCC", 1, 4, "TypeII", "-BB", "rCutSmart", 37, 80, "S", false],
  ["Eco47I", "GGWCC", 1, 4, "TypeII", "-BB", "rCutSmart", 37, 80, "T", false],
  ["SinI", "GGWCC", 1, 4, "TypeII", "-BB", "rCutSmart", 37, 80, "P", false],
  ["VpaK11BI", "GGWCC", 1, 4, "TypeII", "-BB", "rCutSmart", 37, 80, "K", false],
  ["BcnI", "CCSGG", 2, 3, "TypeII", "--B", "rCutSmart", 37, 65, "T", false],
  ["BstSCI", "CCNGG", 0, 5, "TypeII", "-B-", "rCutSmart", 55, 80, "S", false],
  ["Bme1390I", "CCNGG", 2, 3, "TypeII", "-BB", "rCutSmart", 37, 65, "T", false],
  ["BmrFI", "CCNGG", 2, 3, "TypeII", "-BB", "rCutSmart", 37, 65, "S", false],
  ["Bsh1285I", "CGRYCG", 4, 2, "TypeII", "--B", "rCutSmart", 37, 65, "T", false],
  ["BstMCI", "CGRYCG", 4, 2, "TypeII", "--B", "rCutSmart", 50, 65, "S", false],
  ["BsiSI", "CCGG", 1, 3, "TypeII", "--B", "rCutSmart", 37, 80, "S", false],
  ["HapII", "CCGG", 1, 3, "TypeII", "--B", "rCutSmart", 37, 80, "K", false],
  ["MaeI", "CTAG", 1, 3, "TypeII", "---", "rCutSmart", 45, 80, "P", false],
  ["XspI", "CTAG", 1, 3, "TypeII", "---", "rCutSmart", 37, 80, "K", false],
  ["FspBI", "CTAG", 1, 3, "TypeII", "---", "rCutSmart", 37, 80, "T", false],
  ["MaeII", "ACGT", 1, 3, "TypeII", "--B", "rCutSmart", 50, 65, "P", false],
  ["HpyCH4I", "CATG", 3, 1, "TypeII", "---", "rCutSmart", 37, 65, "N", false],
  ["TspEI", "AATT", 0, 4, "TypeII", "---", "rCutSmart", 65, undefined, "S", false],
  ["CfoI", "GCGC", 3, 1, "TypeII", "--B", "rCutSmart", 37, 65, "P", false],
  ["BstHHI", "GCGC", 3, 1, "TypeII", "--B", "rCutSmart", 50, 65, "S", false],
  ["Hpy8I", "GTNNAC", 3, 3, "TypeII", "---", "rCutSmart", 37, 65, "T", false],
  ["MjaIV", "GTNNAC", 3, 3, "TypeII", "---", "rCutSmart", 37, 65, "S", false],
  ["HindII", "GTYRAC", 3, 3, "TypeII", "--I", "rCutSmart", 37, 65, "T", false],
  ["Bsp1720I", "GCTNAGC", 2, 5, "TypeII", "---", "rCutSmart", 37, 65, "S", false],
  ["Bst2BI", "CACGAG", 1, 5, "TypeII", "--B", "rCutSmart", 55, 80, "S", false],
  ["BstDEI", "CTNAG", 1, 4, "TypeII", "---", "rCutSmart", 60, 80, "S", false],
  ["BstENII", "GATC", 0, 4, "TypeII", "B--", "rCutSmart", 65, 80, "S", false],
  ["BstH2I", "RGCGCY", 5, 1, "TypeII", "--B", "rCutSmart", 65, 80, "S", false],
  ["BstMAI", "GTCTC", 6, 10, "TypeIIS", "--I", "rCutSmart", 55, 80, "S", false],
  ["BstMWI", "GCNNNNNNNGC", 7, 4, "TypeII", "---", "rCutSmart", 60, 80, "S", false],
  ["BstSNI", "TACGTA", 3, 3, "TypeII", "--B", "rCutSmart", 37, 80, "S", false],
  ["BstV1I", "GCAGC", 13, 17, "TypeIIS", "---", "rCutSmart", 55, 80, "S", false],
  ["BstV2I", "GAAGAC", 8, 12, "TypeIIS", "---", "rCutSmart", 65, 80, "S", false],
  ["Bst2UI", "CCWGG", 2, 3, "TypeII", "---", "rCutSmart", 60, 80, "S", false],
  ["CciI", "TCATGA", 1, 5, "TypeII", "B--", "rCutSmart", 37, 80, "S", false],
  ["FaeI", "CATG", 4, 0, "TypeII", "---", "rCutSmart", 37, 65, "S", false],
  ["FauNDI", "CATATG", 2, 4, "TypeII", "---", "rCutSmart", 37, 65, "S", false],
  ["Hsp92I", "GRCGYC", 2, 4, "TypeII", "--B", "rCutSmart", 37, 65, "P", false],
  ["Hsp92II", "CATG", 4, 0, "TypeII", "---", "rCutSmart", 37, 65, "P", false],
  ["MluNI", "TGGCCA", 3, 3, "TypeII", "-B-", "rCutSmart", 37, 65, "P", false],
  ["MspCI", "CTTAAG", 1, 5, "TypeII", "---", "rCutSmart", 37, 65, "S", false],
  ["MspR9I", "CCNGG", 2, 3, "TypeII", "-BB", "rCutSmart", 37, 65, "S", false],
  ["Psp124BI", "GAGCTC", 5, 1, "TypeII", "---", "rCutSmart", 37, 65, "S", false],
  ["PspCI", "CACGTG", 3, 3, "TypeII", "--B", "rCutSmart", 37, 65, "S", false],
  ["PspLI", "CGTACG", 1, 5, "TypeII", "--B", "rCutSmart", 37, 65, "S", false],
  ["PspPI", "GGNCC", 1, 4, "TypeII", "-BB", "rCutSmart", 37, 65, "S", false],
  ["PvuRts1I", "CNNNNNNNNNNNG", 12, 10, "TypeIIS", "--R", "rCutSmart", 25, 65, "N", false],
  ["SlaI", "CTCGAG", 1, 5, "TypeII", "--I", "rCutSmart", 37, 80, "S", false],
  ["BstZI", "CGGCCG", 1, 5, "TypeII", "--B", "rCutSmart", 50, 65, "P", false],
  ["AluBI", "AGCT", 2, 2, "TypeII", "---", "rCutSmart", 37, 80, "S", false],
  ["AjnI", "CCWGG", 0, 5, "TypeII", "-B-", "rCutSmart", 55, 80, "S", false],
  ["AgsI", "TTSAA", 3, 2, "TypeII", "---", "rCutSmart", 55, 80, "S", false],
  ["AjiI", "CACGTC", 3, 3, "TypeII", "--B", "rCutSmart", 37, 65, "T", false],
  ["AjuI", "GAANNNNNNNTTGG", 25, 20, "TypeIIS", "---", "rCutSmart", 37, 65, "T", false],
  ["AloI", "GAACNNNNNNTCC", 25, 20, "TypeIIS", "---", "rCutSmart", 37, 65, "T", false],
  ["AoxI", "GGCC", 0, 4, "TypeII", "---", "rCutSmart", 60, 80, "S", false],
  ["AsiGI", "ACCGGT", 1, 5, "TypeII", "--B", "rCutSmart", 37, 65, "S", false],
  ["AsuNHI", "GCTAGC", 1, 5, "TypeII", "---", "rCutSmart", 37, 80, "S", false],
  ["BfiI", "ACTGGG", 11, 10, "TypeIIS", "---", "rCutSmart", 37, 65, "T", false],
  ["BfuI", "GTATCC", 12, 11, "TypeIIS", "---", "rCutSmart", 37, 65, "T", false],
  ["BmcAI", "AGTACT", 3, 3, "TypeII", "---", "rCutSmart", 37, 80, "S", false],
  ["BmiI", "GGNNCC", 3, 3, "TypeII", "-II", "rCutSmart", 37, 65, "S", false],
  ["BmsI", "GCATC", 10, 14, "TypeIIS", "--B", "rCutSmart", 37, 65, "S", false],
  ["BmuI", "ACTGGG", 11, 10, "TypeIIS", "---", "rCutSmart", 37, 65, "S", false],
  ["BoxI", "GACNNNNGTC", 5, 5, "TypeII", "--I", "rCutSmart", 37, 65, "T", false],
  ["BplI", "GAGNNNNNCTC", 24, 19, "TypeIIS", "---", "rCutSmart", 37, 65, "T", false],
  ["BsaMI", "GAATGC", 7, 5, "TypeIIS", "---", "rCutSmart", 65, 80, "P", false],
  ["Bsc4I", "CCNNNNNNNGG", 7, 4, "TypeII", "-BB", "rCutSmart", 55, 80, "S", false],
  ["Bse1I", "ACTGG", 6, 4, "TypeIIS", "---", "rCutSmart", 65, 80, "S", false],
  ["Bse3DI", "GCAATG", 8, 6, "TypeIIS", "---", "rCutSmart", 65, 80, "S", false],
  ["Bse8I", "GATNNNNATC", 5, 5, "TypeII", "B--", "rCutSmart", 60, 80, "S", false],
  ["BseAI", "TCCGGA", 1, 5, "TypeII", "B-B", "rCutSmart", 55, 80, "P", false],
  ["BseBI", "CCWGG", 2, 3, "TypeII", "---", "rCutSmart", 55, 80, "S", false],
  ["BseCI", "ATCGAT", 2, 4, "TypeII", "B-B", "rCutSmart", 55, 80, "S", false],
  ["BseDI", "CCNNGG", 1, 5, "TypeII", "-B-", "rCutSmart", 55, 80, "T", false],
  ["BseMI", "GCAATG", 8, 6, "TypeIIS", "---", "rCutSmart", 55, 80, "T", false],
  ["BseX3I", "CGGCCG", 1, 5, "TypeII", "--B", "rCutSmart", 65, 80, "S", false],
  ["BshVI", "ATCGAT", 2, 4, "TypeII", "B-B", "rCutSmart", 37, 65, "S", false],
  ["BspACI", "CCGC", 1, 3, "TypeII", "--B", "rCutSmart", 37, 65, "S", false],
  ["BspFNI", "CGCG", 2, 2, "TypeII", "--B", "rCutSmart", 60, 80, "S", false],
  ["BspMAI", "CTGCAG", 5, 1, "TypeII", "---", "rCutSmart", 37, 80, "S", false],
  ["BspOI", "GCTAGC", 5, 1, "TypeII", "---", "rCutSmart", 37, 65, "P", false],
  ["BspPI", "GGATC", 9, 10, "TypeIIS", "B--", "rCutSmart", 55, 80, "T", false],
  ["BspT104I", "TTCGAA", 2, 4, "TypeII", "--B", "rCutSmart", 37, 80, "K", false],
  ["BspT107I", "GGYRCC", 1, 5, "TypeII", "--B", "rCutSmart", 37, 65, "K", false],
  ["BssAI", "RCCGGY", 1, 5, "TypeII", "--B", "rCutSmart", 37, 65, "S", false],
  ["BssECI", "CCNNGG", 1, 5, "TypeII", "-B-", "rCutSmart", 55, 80, "S", false],
  ["BssNAI", "GTATAC", 3, 3, "TypeII", "---", "rCutSmart", 37, 65, "S", false],
  ["BssT1I", "CCWWGG", 1, 5, "TypeII", "---", "rCutSmart", 37, 65, "S", false],
  ["Bst4CI", "ACNGT", 3, 2, "TypeII", "---", "rCutSmart", 65, 80, "S", false],
  ["Bst6I", "CTCTTC", 7, 10, "TypeIIS", "---", "rCutSmart", 65, 80, "S", false],
  ["BstAFI", "CTTAAG", 1, 5, "TypeII", "---", "rCutSmart", 37, 65, "S", false],
  ["BstAUI", "TGTACA", 1, 5, "TypeII", "---", "rCutSmart", 37, 80, "S", false],
  ["BstBAI", "YACGTR", 3, 3, "TypeII", "--B", "rCutSmart", 37, 65, "S", false],
  ["BstC8I", "GCNNGC", 3, 3, "TypeII", "--I", "rCutSmart", 55, 80, "S", false],
  ["BstFNI", "CGCG", 2, 2, "TypeII", "--B", "rCutSmart", 60, 80, "S", false],
  ["BstHPI", "GTTAAC", 3, 3, "TypeII", "---", "rCutSmart", 37, 65, "S", false],
  ["BstM6I", "CCWGG", 2, 3, "TypeII", "---", "rCutSmart", 60, 80, "S", false],
  ["BstPAI", "GACNNNNGTC", 5, 5, "TypeII", "--I", "rCutSmart", 37, 65, "S", false],
  ["BstPI", "GGTNACC", 1, 6, "TypeII", "---", "rCutSmart", 60, 80, "K", false],
  ["BstSLI", "GKGCMC", 5, 1, "TypeII", "---", "rCutSmart", 55, 80, "S", false],
  ["BtrI", "CACGTC", 3, 3, "TypeII", "--B", "rCutSmart", 37, 65, "S", false],
  ["DriI", "GACNNNNNGTC", 6, 5, "TypeII", "--I", "rCutSmart", 37, 65, "S", false],
  ["Eco47II", "GGNCC", 1, 4, "TypeII", "-BB", "rCutSmart", 37, 65, "T", false],
  ["Eco57MI", "CTGRAG", 22, 20, "TypeIIS", "---", "rCutSmart", 37, 65, "T", false],
  ["EcoO65I", "GGTNACC", 1, 6, "TypeII", "---", "rCutSmart", 37, 65, "K", false],
  ["EcoT14I", "CCWWGG", 1, 5, "TypeII", "---", "rCutSmart", 37, 65, "K", false],
  ["FaiI", "YATR", 2, 2, "TypeII", "---", "rCutSmart", 50, 80, "S", false],
  ["FspEI", "CCNNNNNNNNNNNN", 14, 18, "TypeIIS", "--R", "rCutSmart", 37, 80, "N", false],
  ["GlaI", "GCGC", 2, 2, "TypeII", "--R", "rCutSmart", 30, 65, "S", false],
  ["HpySE526I", "ACGT", 1, 3, "TypeII", "--B", "rCutSmart", 37, 65, "S", false],
  ["LpnPI", "CCDG", 14, 18, "TypeIIS", "--R", "rCutSmart", 37, 65, "N", false],
  ["Lsp1109I", "GCAGC", 13, 17, "TypeIIS", "---", "rCutSmart", 37, 65, "T", false],
  ["MabI", "ACCWGGT", 1, 6, "TypeII", "-B-", "rCutSmart", 55, 80, "S", false],
  ["MbiI", "CCGCTC", 3, 3, "TypeII", "--B", "rCutSmart", 37, 80, "T", false],
  ["MhlI", "GDGCHC", 5, 1, "TypeII", "---", "rCutSmart", 37, 65, "S", false],
  ["Mlu113I", "GGCGCC", 2, 4, "TypeII", "--B", "rCutSmart", 37, 65, "S", false],
  ["MroNI", "GCCGGC", 1, 5, "TypeII", "--B", "rCutSmart", 37, 65, "S", false],
  ["MroXI", "GAANNNNTTC", 5, 5, "TypeII", "---", "rCutSmart", 37, 65, "S", false],
  ["Msp20I", "TGGCCA", 3, 3, "TypeII", "-B-", "rCutSmart", 37, 80, "S", false],
  ["MspJI", "CNNR", 13, 17, "TypeIIS", "--R", "rCutSmart", 37, 65, "N", false],
  ["NmuCI", "GTSAC", 0, 5, "TypeII", "---", "rCutSmart", 37, 65, "T", false],
  ["PalAI", "GGCGCGCC", 2, 6, "TypeII", "--B", "rCutSmart", 37, 80, "S", false],
  ["PasI", "CCCWGGG", 2, 5, "TypeII", "-B-", "rCutSmart", 55, 80, "T", false],
  ["PcsI", "WCGNNNNNNNCGW", 7, 6, "TypeII", "--B", "rCutSmart", 50, 80, "S", false],
  ["PctI", "GAATGC", 7, 5, "TypeIIS", "---", "rCutSmart", 55, 80, "S", false],
  ["PpsI", "GAGTC", 9, 10, "TypeIIS", "---", "rCutSmart", 55, 80, "S", false],
  ["PscI", "ACATGT", 1, 5, "TypeII", "---", "rCutSmart", 37, 80, "T", false],
  ["Psp6I", "CCWGG", 0, 5, "TypeII", "-B-", "rCutSmart", 55, 80, "S", false],
  ["PspFI", "CCCAGC", 1, 5, "TypeII", "--I", "rCutSmart", 37, 80, "S", false],
  ["PspPPI", "RGGWCCY", 2, 5, "TypeII", "-B-", "rCutSmart", 37, 65, "S", false],
  ["RgaI", "GCGATCGC", 5, 3, "TypeII", "--B", "rCutSmart", 37, 80, "S", false],
  ["RigI", "GGCCGGCC", 6, 2, "TypeII", "--B", "rCutSmart", 37, 65, "S", false],
  ["RseI", "CAYNNNNRTG", 5, 5, "TypeII", "---", "rCutSmart", 37, 80, "S", false],
  ["SgeI", "CNNG", 13, 17, "TypeIIS", "--R", "rCutSmart", 37, 65, "S", false],
  ["Sse8647I", "AGGWCCT", 2, 5, "TypeII", "-B-", "rCutSmart", 37, 65, "K", false],
  ["SsiI", "CCGC", 1, 3, "TypeII", "--B", "rCutSmart", 37, 65, "T", false],
  ["SspMI", "CTAG", 1, 3, "TypeII", "---", "rCutSmart", 37, 65, "S", false],
  ["TaaI", "ACNGT", 3, 2, "TypeII", "---", "rCutSmart", 65, 80, "T", false],
  ["TscAI", "NNCASTGNN", 9, 0, "TypeII", "---", "rCutSmart", 65, 80, "T", false],
  ["TsoI", "TARCCA", 17, 15, "TypeIIS", "---", "rCutSmart", 55, 80, "S", false],
  ["VneI", "GTGCAC", 1, 5, "TypeII", "--B", "rCutSmart", 37, 65, "S", false],
  ["ZrmI", "AGTACT", 3, 3, "TypeII", "---", "rCutSmart", 37, 80, "S", false],
  // Commercial NEB Type IIB dual-cutters (cleave both upstream & downstream of asymmetric motif)
  ["BcgI", "CGANNNNNNTGC", 24, 22, "TypeIIS", "--B", "r3.1", 37, 65, "N", false],
  ["BsaXI", "ACNNNNNCTCC", 21, 18, "TypeIIS", "---", "rCutSmart", 37, undefined, "N", false],
  ["BaeI", "ACNNNNGTAYC", 23, 18, "TypeIIS", "---", "rCutSmart", 25, 65, "N", false],
  ["CspCI", "CAANNNNNGTGG", 24, 22, "TypeIIS", "---", "rCutSmart", 37, 65, "N", false],
];

const TYPE_IIB_UPSTREAM_CUTS: Readonly<Record<string, readonly [number, number]>> = {
  AjuI: [-7, -12],
  AloI: [-7, -12],
  BplI: [-8, -13],
  BcgI: [-10, -12],
  BsaXI: [-9, -12],
  BaeI: [-10, -15],
  CspCI: [-11, -13],
};

/**
 * Build canonical RestrictionEnzyme[] with exact derived `isPalindromic`,
 * `overhangType`, and auto-linked `isoschizomers`.
 */
export const REBASE_ENZYMES: RestrictionEnzyme[] = (() => {
  const bySignature = new Map<string, string[]>();

  const enzymes: RestrictionEnzyme[] = RAW_ENZYMES.map((tuple) => {
    const [
      name,
      recognitionSeq,
      topCutOffset,
      bottomCutOffset,
      enzymeClass,
      methCode,
      buffer,
      incubationTempC,
      heatInactivationTempC,
      suppliersCode,
      isCommon,
      nickingStrand,
    ] = tuple;

    const seq = recognitionSeq.toUpperCase();
    const isPalindromic =
      enzymeClass !== "Nicking" &&
      enzymeClass !== "Homing" &&
      iupacReverseComplement(seq) === seq &&
      topCutOffset + bottomCutOffset === seq.length;
    const overhangType = inferOverhangType(
      topCutOffset,
      bottomCutOffset,
      enzymeClass,
    );

    const sig = `${enzymeClass}|${seq}|${topCutOffset}|${bottomCutOffset}`;
    const list = bySignature.get(sig) ?? [];
    list.push(name);
    bySignature.set(sig, list);

    const enzyme: RestrictionEnzyme = {
      name,
      recognitionSeq: seq,
      topCutOffset,
      bottomCutOffset,
      overhangType,
      enzymeClass,
      isPalindromic,
      methylation: parseMethylation(methCode),
      buffer,
      incubationTempC,
      suppliers: parseSuppliers(suppliersCode),
      isCommon,
    };

    if (heatInactivationTempC !== undefined) {
      enzyme.heatInactivationTempC = heatInactivationTempC;
    }
    if (nickingStrand !== undefined) {
      enzyme.nickingStrand = nickingStrand;
    }
    const upstream = TYPE_IIB_UPSTREAM_CUTS[name];
    if (upstream) {
      enzyme.upstreamTopCutOffset = upstream[0];
      enzyme.upstreamBottomCutOffset = upstream[1];
    }

    return enzyme;
  });

  // Populate isoschizomers for enzymes sharing identical recognition site + cut offsets
  for (const enz of enzymes) {
    const sig = `${enz.enzymeClass}|${enz.recognitionSeq}|${enz.topCutOffset}|${enz.bottomCutOffset}`;
    const peers = (bySignature.get(sig) ?? []).filter((n) => n !== enz.name);
    if (peers.length > 0) {
      enz.isoschizomers = peers;
    }
  }

  return enzymes;
})();

/** Case-sensitive map keyed by canonical REBASE enzyme name (e.g. "EcoRI", "BsaI"). */
export const REBASE_ENZYME_MAP: Record<string, RestrictionEnzyme> = (() => {
  const map: Record<string, RestrictionEnzyme> = {};
  for (const enz of REBASE_ENZYMES) {
    map[enz.name] = enz;
  }
  return map;
})();

const LOWERCASE_ENZYME_MAP: Record<string, RestrictionEnzyme> = (() => {
  const map: Record<string, RestrictionEnzyme> = {};
  for (const enz of REBASE_ENZYMES) {
    map[enz.name.toLowerCase()] = enz;
  }
  return map;
})();

/**
 * Look up a restriction enzyme by name, case-insensitively, resolving common
 * commercial suffix variants such as NEB `-HF`, `-HFv2`, `-v2`, `FastDigest`,
 * and Thermo `FD` aliases (e.g. `"EcoRI-HF"` -> `EcoRI`, `"BsaI-HFv2"` -> `BsaI`).
 */
export function getEnzyme(name: string): RestrictionEnzyme | undefined {
  const trimmed = name.trim();
  if (!trimmed) return undefined;

  const exact = REBASE_ENZYME_MAP[trimmed];
  if (exact) return exact;

  const lower = trimmed.toLowerCase();
  const ci = LOWERCASE_ENZYME_MAP[lower];
  if (ci) return ci;

  // Strip commercial formulation suffixes (-HF, -HFv2, -v2, FastDigest, FD, Time-Saver)
  const stripped = lower
    .replace(/\s*\(hf\)\s*$/i, "")
    .replace(/(?:[-_\s]+(?:hfv\d+|hf-v\d+|hf|v\d+|fastdigest|fd))+$/i, "")
    .replace(/^fastdigest\s+/i, "")
    .replace(/^fd\s+/i, "")
    .trim();

  if (stripped && LOWERCASE_ENZYME_MAP[stripped]) {
    return LOWERCASE_ENZYME_MAP[stripped];
  }

  return undefined;
}

function effectiveNonDegenerateLength(seq: string): number {
  let score = 0;
  for (let i = 0; i < seq.length; i++) {
    const ch = seq[i];
    if (ch === "A" || ch === "C" || ch === "G" || ch === "T") score += 1;
    else if (ch === "R" || ch === "Y" || ch === "S" || ch === "W" || ch === "K" || ch === "M") score += 0.5;
  }
  return score;
}

export interface EnzymeSets {
  common: string[];
  golden_gate: string[];
  eight_cutters: string[];
  blunt_cutters: string[];
  six_cutters: string[];
  nicking: string[];
  neb_rcutsmart: string[];
}

export const ENZYME_SETS: EnzymeSets = {
  common: REBASE_ENZYMES.filter((e) => e.isCommon).map((e) => e.name),
  golden_gate: [
    "BsaI",
    "BsmBI",
    "Esp3I",
    "BbsI",
    "BpiI",
    "SapI",
    "BspQI",
    "PaqCI",
    "AarI",
    "BtgZI",
    "BfuAI",
    "BspMI",
    "BcoDI",
    "BsmAI",
    "EarI",
  ],
  eight_cutters: REBASE_ENZYMES.filter(
    (e) =>
      e.enzymeClass === "TypeII" &&
      (e.recognitionSeq.length >= 8 && effectiveNonDegenerateLength(e.recognitionSeq) >= 7),
  ).map((e) => e.name),
  blunt_cutters: REBASE_ENZYMES.filter(
    (e) => e.overhangType === "blunt" && e.enzymeClass !== "Nicking",
  ).map((e) => e.name),
  six_cutters: REBASE_ENZYMES.filter(
    (e) => e.enzymeClass === "TypeII" && e.recognitionSeq.length === 6,
  ).map((e) => e.name),
  nicking: REBASE_ENZYMES.filter((e) => e.enzymeClass === "Nicking").map(
    (e) => e.name,
  ),
  neb_rcutsmart: REBASE_ENZYMES.filter(
    (e) => e.buffer === "rCutSmart" && e.suppliers?.includes("NEB"),
  ).map((e) => e.name),
};
