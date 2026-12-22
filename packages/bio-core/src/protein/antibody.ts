/**
 * Antibody / Nanobody (VHH) Annotation & Developability Liability Suite (`@pstash/bio-core`).
 *
 * - Identifies VH / VL (κ/λ) / VHH nanobody conserved framework anchors (Cys23, Trp41, Cys104, Trp/Phe118)
 * - Calls IMGT & Kabat FR1–4 and CDR1–3 region boundaries
 * - Scans for clinical developability liabilities inside CDRs & frameworks:
 *   - Asparagine deamidation (`NG`, `NS`, `NT`, `NH`)
 *   - Aspartate isomerization (`DG`, `DS`, `DT`)
 *   - Methionine / Tryptophan oxidation (`M`, `W` in CDRs)
 *   - N-linked glycosylation (`N[^P][ST]`)
 *   - Unpaired cysteines outside canonical Cys23/Cys104 disulfide bridge
 *   - Hydrophobic aggregation patch index
 */

export type AntibodyChainType = "VH" | "VL" | "VHH" | "unknown";

export interface AntibodyRegion {
  name: "FR1" | "CDR1" | "FR2" | "CDR2" | "FR3" | "CDR3" | "FR4";
  /** 0-indexed inclusive start amino acid position. */
  start: number;
  /** 0-indexed exclusive end amino acid position. */
  end: number;
  sequence: string;
}

export type LiabilityKind =
  | "deamidation"
  | "isomerization"
  | "oxidation"
  | "n_glycosylation"
  | "unpaired_cys"
  | "hydrophobic_patch";

export interface AntibodyLiability {
  id: string;
  kind: LiabilityKind;
  severity: "high" | "medium" | "low";
  region: AntibodyRegion["name"] | "other";
  /** 1-indexed amino acid residue coordinate. */
  residueStart1: number;
  motif: string;
  message: string;
  remediationHint: string;
}

export interface AntibodyAnalysisResult {
  isAntibodyLike: boolean;
  chainType: AntibodyChainType;
  numberingScheme: "IMGT";
  sequenceLengthAa: number;
  regions: AntibodyRegion[];
  liabilities: AntibodyLiability[];
  developabilityScore: number;
  summary: string;
}

const HYDROPHOBIC_SET = new Set(["I", "L", "V", "F", "W", "Y", "M"]);

/**
 * Annotate VH/VL/VHH antibody domains (IMGT regions) and scan clinical developability liabilities.
 */
export function analyzeAntibody(rawAaSeq: string): AntibodyAnalysisResult {
  // Strip FASTA header lines (`>...`), truncate at the first stop codon (`*`), and retain standard AAs
  const withoutHeaders = rawAaSeq
    .split(/\r?\n/)
    .filter((line) => !line.trimStart().startsWith(">"))
    .join("");
  const upToStop = withoutHeaders.split("*")[0] ?? "";
  const seq = upToStop
    .toUpperCase()
    .replace(/[^ACDEFGHIKLMNPQRSTVWY]/g, "");
  const n = seq.length;

  if (n < 85) {
    return {
      isAntibodyLike: false,
      chainType: "unknown",
      numberingScheme: "IMGT",
      sequenceLengthAa: n,
      regions: [],
      liabilities: [],
      developabilityScore: 0,
      summary: "Sequence shorter than minimal Ig variable domain (~95–130 aa).",
    };
  }

  // Score candidate (Cys23, Trp41) pairs across [12..46] (supports truncated VL like PGT122 at pos 14
  // and signal-peptide leader + VH sequences up to ~45 aa before Cys23), avoiding false `WI` hits in CDR1.
  let cys23 = -1;
  let trp41 = -1;
  let bestAnchorScore = -1;

  for (let c = 12; c <= Math.min(46, n - 60); c++) {
    if (seq[c] !== "C") continue;
    const cContextBonus =
      (c >= 18 && c <= 26 ? 2 : 0) +
      (c >= 2 && /[STAVLIG]/.test(seq[c - 1]) ? 1 : 0);

    for (let w = c + 10; w <= Math.min(c + 22, n - 45); w++) {
      if (seq[w] !== "W") continue;
      const next1 = seq[w + 1] ?? "";
      const next2 = seq[w + 2] ?? "";
      const next3 = seq[w + 3] ?? "";
      if (!/[VFYIL]/.test(next1)) continue;

      let score = cContextBonus + 2;
      // Canonical FR2 W41-V/Y/F/I-R/Q-Q/K/A motif strongly outranks stray `WI` inside CDR1
      if (/[RQKH]/.test(next2)) score += 4;
      if (/[QKARH]/.test(next3)) score += 3;
      if (next1 === "V" && next2 === "R" && next3 === "Q") score += 4; // VH WVRQ
      if (next1 === "Y" && next2 === "Q" && next3 === "Q") score += 4; // VL WYQQ
      if ((next1 === "F" || next1 === "Y") && next2 === "R" && next3 === "Q") score += 4; // VHH WFRQ/WYRQ
      const dist = w - c;
      if (dist >= 12 && dist <= 18) score += 2;
      // Check conserved FR2 PG/KP motif around w+6..w+9
      const fr2Mid = seq.slice(w + 4, Math.min(n, w + 12));
      if (/PG|KP|GQ|GK/.test(fr2Mid)) score += 3;

      if (score > bestAnchorScore) {
        bestAnchorScore = score;
        cys23 = c;
        trp41 = w;
      }
    }
  }

  // Locate conserved Cys104 relative to trp41 (canonical distance trp41+42..trp41+72; supports YYC/YFC/YHC/YAC/YLC)
  let cys104 = -1;
  if (trp41 !== -1) {
    const searchStart = Math.max(trp41 + 38, 65);
    const searchEnd = Math.min(n - 8, trp41 + 78);
    if (searchEnd > searchStart) {
      const slice = seq.slice(searchStart, searchEnd);
      const strictMatch = slice.match(/[YF][YFHC]C/);
      const relaxedMatch = strictMatch ?? slice.match(/[YFH][YFHACVLIT]C/);
      if (relaxedMatch && relaxedMatch.index !== undefined) {
        cys104 = searchStart + relaxedMatch.index + 2;
      }
    }
  }

  // Locate conserved J-region WGxG (heavy/VHH) or FGxG (light); supports long VHH CDR3 up to 40 aa
  // and disambiguates VL chains that happen to contain `WGxG` inside CDR3 followed by `FGxG`.
  let wgxgPos = -1;
  let chainType: AntibodyChainType = "unknown";
  if (cys104 !== -1) {
    const tail = seq.slice(cys104 + 3, Math.min(n, cys104 + 46));
    const heavyJ = tail.match(/WG[A-Z]G/);
    const lightJ = tail.match(/FG[A-Z]G/);
    const fr2Slice = trp41 !== -1 ? seq.slice(trp41, Math.min(n, trp41 + 15)) : "";
    const looksLikeLightFr2 = /^W[YF]QQ/.test(fr2Slice);

    if (lightJ && lightJ.index !== undefined && (!heavyJ || looksLikeLightFr2 || (heavyJ.index !== undefined && lightJ.index > heavyJ.index && lightJ.index - heavyJ.index <= 10))) {
      wgxgPos = cys104 + 3 + lightJ.index;
      chainType = "VL";
    } else if (heavyJ && heavyJ.index !== undefined) {
      wgxgPos = cys104 + 3 + heavyJ.index;
      // Distinguish camelid / humanized VHH nanobody via IMGT FR2 hallmark tetrad relative to W41:
      // pos 42 (+1): F/Y (VH: V/I), pos 49 (+8): E/Q (or humanized G), pos 50 (+9): R (VH: L), pos 52 (+11): G/L/F/A/S (VH: W)
      const hasVhhMotif = /W[FY]RQ[A-Z]PGK[EQG][RC][EAGQ][GLFSA]/.test(fr2Slice);
      let vhhHallmarks = 0;
      if (fr2Slice.length >= 12) {
        if (fr2Slice[1] === "F" || fr2Slice[1] === "Y") vhhHallmarks++;
        if (fr2Slice[8] === "E" || fr2Slice[8] === "Q") vhhHallmarks++;
        if (fr2Slice[9] === "R") vhhHallmarks++;
        if (fr2Slice[11] !== "W" && /[GLFSAV]/.test(fr2Slice[11])) vhhHallmarks++;
      }
      const vhhMarkers =
        hasVhhMotif ||
        (vhhHallmarks >= 2 &&
          (fr2Slice[1] === "F" || fr2Slice[1] === "Y" || fr2Slice[9] === "R"));
      chainType = vhhMarkers ? "VHH" : "VH";
    }
  }

  const isAntibodyLike = cys23 !== -1 && trp41 !== -1 && cys104 !== -1 && wgxgPos !== -1;
  const regions: AntibodyRegion[] = [];
  let vDomainStart = 0;
  let vDomainEnd = n;

  if (isAntibodyLike) {
    vDomainStart = Math.max(0, cys23 - 22);
    const cdr1Start = cys23 + 4;
    const cdr1End = Math.max(cdr1Start + 3, trp41 - 2);
    const fr2End = Math.min(cys104 - 28, trp41 + 15);
    const cdr2Start = fr2End;
    // IMGT VL (κ/λ) CDR2 is canonically 3 aa (positions 56-58);
    // IMGT VH/VHH FR3 spans 38 aa (pos 66..103 before C104, with canonical RFTIS/RVTIS/KATLT at ~cys104-29),
    // yielding exact 7-10 aa IMGT CDR2 boundaries instead of a hardcoded +9 offset.
    let cdr2End: number;
    if (chainType === "VL") {
      cdr2End = Math.min(cys104 - 20, cdr2Start + 3);
    } else {
      // Detect conserved FR3 anchor `R[FVIL][TS][IMLV][ST]` / `K[AVF]TLT` (starts 8 aa into FR3 = IMGT pos 75)
      const fr3SearchStart = Math.max(cdr2Start + 6, cys104 - 40);
      const fr3SearchEnd = Math.min(cys104 - 18, cdr2Start + 26);
      const fr3Zone = fr3SearchEnd > fr3SearchStart ? seq.slice(fr3SearchStart, fr3SearchEnd) : "";
      const fr3Anchor = fr3Zone.match(/[RK][FVIYLAT][TSL][IMLV][STAG]/);
      if (fr3Anchor && fr3Anchor.index !== undefined) {
        const anchorPos = fr3SearchStart + fr3Anchor.index;
        // IMGT FR3 begins 8 aa upstream of RFTIS (pos 75 -> pos 67/66 -> ~cys104-37/38)
        const inferredEnd = anchorPos - 8;
        cdr2End = Math.max(cdr2Start + 7, Math.min(cdr2Start + 10, inferredEnd));
      } else {
        // Canonical IMGT FR3 length is 38 aa (pos 66..103 -> cys104 - 38; 37 for 1-aa shorter FR3)
        cdr2End = Math.max(cdr2Start + 7, Math.min(cdr2Start + 10, cys104 - 38));
      }
    }
    const cdr3Start = cys104 + 1;
    const cdr3End = wgxgPos;
    const fr4End = Math.min(n, wgxgPos + 11);
    vDomainEnd = fr4End;

    const pushReg = (name: AntibodyRegion["name"], start: number, end: number) => {
      const s = Math.max(0, Math.min(n, start));
      const e = Math.max(s, Math.min(n, end));
      regions.push({ name, start: s, end: e, sequence: seq.slice(s, e) });
    };

    pushReg("FR1", vDomainStart, cdr1Start);
    pushReg("CDR1", cdr1Start, cdr1End);
    pushReg("FR2", cdr1End, cdr2Start);
    pushReg("CDR2", cdr2Start, cdr2End);
    pushReg("FR3", cdr2End, cdr3Start);
    pushReg("CDR3", cdr3Start, cdr3End);
    pushReg("FR4", cdr3End, fr4End);
  }

  const regionAt = (pos: number): AntibodyRegion["name"] | "other" => {
    for (const r of regions) {
      if (pos >= r.start && pos < r.end) return r.name;
    }
    return "other";
  };

  // Liability scanning
  const liabilities: AntibodyLiability[] = [];
  const inCdr = (reg: AntibodyRegion["name"] | "other") =>
    reg === "CDR1" || reg === "CDR2" || reg === "CDR3";

  // 1. N-linked glycosylation (N-X-S/T, X != P)
  for (let i = 0; i <= n - 3; i++) {
    if (seq[i] === "N" && seq[i + 1] !== "P" && (seq[i + 2] === "S" || seq[i + 2] === "T")) {
      const reg = regionAt(i);
      liabilities.push({
        id: `ab-ngly-${i}`,
        kind: "n_glycosylation",
        severity: inCdr(reg) ? "high" : "medium",
        region: reg,
        residueStart1: i + 1,
        motif: seq.slice(i, i + 3),
        message: `Canonical N-glycosylation sequon (${seq.slice(i, i + 3)}) in ${reg} at aa ${i + 1}.`,
        remediationHint: `Mutate N${i + 1}Q or ${seq[i + 2]}${i + 3}A to prevent heterogeneous Fab glycosylation.`,
      });
    }
  }

  // 2. Asn deamidation (NG, NS, NT, NH) & Asp isomerization (DG, DS, DT)
  for (let i = 0; i <= n - 2; i++) {
    const pair = seq.slice(i, i + 2);
    const reg = regionAt(i);
    if (pair === "NG" || pair === "NS" || pair === "NT" || pair === "NH") {
      if (!inCdr(reg) && pair !== "NG") continue;
      liabilities.push({
        id: `ab-deam-${i}`,
        kind: "deamidation",
        severity: pair === "NG" && inCdr(reg) ? "high" : "medium",
        region: reg,
        residueStart1: i + 1,
        motif: pair,
        message: `Asn deamidation motif (${pair}) in ${reg} at aa ${i + 1}.`,
        remediationHint: `Consider N${i + 1}Q or ${pair[1]}${i + 2}A substitution to improve shelf stability.`,
      });
    } else if (pair === "DG" || pair === "DS" || pair === "DT") {
      if (!inCdr(reg) && pair !== "DG") continue;
      liabilities.push({
        id: `ab-isom-${i}`,
        kind: "isomerization",
        severity: pair === "DG" && inCdr(reg) ? "high" : "medium",
        region: reg,
        residueStart1: i + 1,
        motif: pair,
        message: `Asp isomerization hotspot (${pair}) in ${reg} at aa ${i + 1}.`,
        remediationHint: `Consider D${i + 1}E or ${pair[1]}${i + 2}A to reduce isoAsp formation.`,
      });
    }
  }

  // 3. CDR Met/Trp oxidation & unpaired cysteines (restricted to variable domain [vDomainStart, vDomainEnd)
  // so canonical constant-domain CH1/CH2/CH3/CL/hinge disulfides in full IgG/Fab/scFv chains are not flagged)
  const extraCysPositions: number[] = [];
  if (isAntibodyLike) {
    for (let i = vDomainStart; i < vDomainEnd; i++) {
      if (seq[i] === "C" && i !== cys23 && i !== cys104) {
        extraCysPositions.push(i);
      }
    }
  }
  const hasNonAdjacentPair =
    extraCysPositions.length >= 2 &&
    extraCysPositions.every((pos, idx) => idx === 0 || pos - extraCysPositions[idx - 1] >= 4);
  const hasPairedVhhDisulfide =
    chainType === "VHH" &&
    extraCysPositions.length > 0 &&
    extraCysPositions.length % 2 === 0 &&
    hasNonAdjacentPair;

  const scanStart = isAntibodyLike ? vDomainStart : 0;
  const scanEnd = isAntibodyLike ? vDomainEnd : n;

  for (let i = scanStart; i < scanEnd; i++) {
    const reg = regionAt(i);
    if ((seq[i] === "M" || seq[i] === "W") && inCdr(reg)) {
      liabilities.push({
        id: `ab-ox-${i}`,
        kind: "oxidation",
        severity: seq[i] === "M" ? "medium" : "low",
        region: reg,
        residueStart1: i + 1,
        motif: seq[i],
        message: `Solvent-exposed ${seq[i] === "M" ? "Met" : "Trp"} oxidation risk in ${reg} at aa ${i + 1}.`,
        remediationHint: seq[i] === "M" ? `Consider M${i + 1}L/I conservative swap.` : "Verify burial in 3D structure.",
      });
    }
    if (
      seq[i] === "C" &&
      i !== cys23 &&
      i !== cys104 &&
      isAntibodyLike &&
      !hasPairedVhhDisulfide
    ) {
      liabilities.push({
        id: `ab-cys-${i}`,
        kind: "unpaired_cys",
        severity: "high",
        region: reg,
        residueStart1: i + 1,
        motif: "C",
        message: `Non-canonical cysteine at aa ${i + 1} (${reg}) risks disulfide scrambling/aggregation.`,
        remediationHint: `Mutate C${i + 1}S/A unless paired in an engineered CDR disulfide.`,
      });
    }
  }

  // 4. Hydrophobic aggregation patch (>= 4 consecutive hydrophobic residues in CDR)
  for (const r of regions.filter((x) => inCdr(x.name))) {
    let run = 0;
    for (let k = 0; k < r.sequence.length; k++) {
      if (HYDROPHOBIC_SET.has(r.sequence[k])) {
        run++;
        if (run === 4) {
          const absPos = r.start + k - 3;
          liabilities.push({
            id: `ab-hyd-${absPos}`,
            kind: "hydrophobic_patch",
            severity: "medium",
            region: r.name,
            residueStart1: absPos + 1,
            motif: seq.slice(absPos, absPos + 4),
            message: `Hydrophobic patch (${seq.slice(absPos, absPos + 4)}) in ${r.name} increases viscosity/polyreactivity.`,
            remediationHint: "Introduce polar residue if affinity permits.",
          });
        }
      } else {
        run = 0;
      }
    }
  }

  const penalty = liabilities.reduce(
    (acc, l) => acc + (l.severity === "high" ? 18 : l.severity === "medium" ? 8 : 3),
    0,
  );
  const developabilityScore = Math.max(0, Math.min(100, 100 - penalty));

  const cdr3 = regions.find((r) => r.name === "CDR3");
  return {
    isAntibodyLike,
    chainType,
    numberingScheme: "IMGT",
    sequenceLengthAa: n,
    regions,
    liabilities,
    developabilityScore,
    summary: isAntibodyLike
      ? `${chainType} domain (${n} aa, CDR3 ${cdr3?.sequence.length ?? 0} aa: ${cdr3?.sequence ?? "—"}) · Developability ${developabilityScore}/100 (${liabilities.length} liability flag${liabilities.length === 1 ? "" : "s"}).`
      : `Non-canonical / non-Ig variable domain (${n} aa) · Scanned ${liabilities.length} motif liabilities.`,
  };
}
