/**
 * Deterministic, zero-I/O scientific self-test suite for `@pstash/bio-core`.
 *
 * Designed to execute cleanly in both browser / Desktop UI and Node.js (<150 ms),
 * verifying 12 end-to-end algorithmic invariants across genetic codes, circular
 * restriction digests, Golden Gate domestication, Phase A/B hardening guards
 * (H3.1-H4.5), CRISPR/Cas12a/Cas13 scoring, Sanger contig assembly, whole-plasmid
 * structural verification, and SnapGene/GenBank serialization round-trips.
 */

import {
  assembleSangerContig,
  contigToConstruct,
  verifyWholePlasmid,
} from "../alignment/index";
import {
  cloneGibsonAssembly,
  cloneGoldenGate,
} from "../cloning/index";
import {
  makeSynthesizable,
  optimizeCodons,
} from "../codon/index";
import {
  computeCfdHitScore,
  computeMitHitScore,
  designCas13Guides,
  designCrisprGuides,
  screenOffTargetsInFasta,
} from "../crispr/index";
import {
  areOverhangsCompatible,
  findRestrictionSites,
  simulateDigest,
} from "../enzymes/index";
import { PUC19_CONSTRUCT } from "../fixtures/starter-plasmids";
import {
  parseGenBank,
  parseSnapGene,
  writeGenBank,
  writeSnapGene,
} from "../parsers/index";
import {
  reverseComplement,
  translateCodon,
  translateDna,
  translateFeature,
  translateSixFrames,
} from "../sequence/index";
import type { Ab1TraceData, BaseChannel } from "../types/alignment";
import type { Construct, Feature, Topology } from "../types/construct";

export interface ScientificSelfTestCheck {
  id: string;
  category: string;
  title: string;
  passed: boolean;
  expected: string;
  actual: string;
  durationMs: number;
  error?: string;
}

export interface ScientificSelfTestReport {
  passed: boolean;
  totalChecks: number;
  passedChecks: number;
  durationMs: number;
  checks: ScientificSelfTestCheck[];
}

function nowMs(): number {
  return typeof performance !== "undefined" && typeof performance.now === "function"
    ? performance.now()
    : Date.now();
}

function roundMs(ms: number): number {
  return Math.round(ms * 100) / 100;
}

function deterministicSeq(length: number, seed: number): string {
  const bases = "ACGT";
  let state = seed >>> 0;
  let out = "";
  for (let i = 0; i < length; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    out += bases[(state >>> 24) & 3];
  }
  return out;
}

function makeSelfTestConstruct(params: {
  id: string;
  name: string;
  sequence: string;
  topology: Topology;
  moleculeType?: Construct["moleculeType"];
  features?: Feature[];
  primers?: Construct["primers"];
}): Construct {
  const ts = "2026-01-01T00:00:00.000Z";
  return {
    schemaVersion: "1.0.0",
    id: params.id,
    name: params.name,
    topology: params.topology,
    moleculeType: params.moleculeType ?? "dsDNA",
    sequence: params.sequence,
    features: params.features ?? [],
    primers: params.primers ?? [],
    history: [],
    alignments: [],
    metadata: {
      createdAt: ts,
      updatedAt: ts,
      sourceFormat: "pstash",
      methylation: { dam: false, dcm: false, cpg: false },
      tags: ["self-test"],
    },
  };
}

function makeSyntheticAb1Trace(
  sequence: string,
  fileName: string,
  phred = 45,
): Ab1TraceData {
  const n = sequence.length;
  const spacing = 8;
  const totalSamples = n * spacing + spacing;
  const traces: Record<BaseChannel, number[]> = {
    A: new Array<number>(totalSamples).fill(10),
    C: new Array<number>(totalSamples).fill(10),
    G: new Array<number>(totalSamples).fill(10),
    T: new Array<number>(totalSamples).fill(10),
  };
  const peakLocations: number[] = [];
  for (let i = 0; i < n; i++) {
    const center = i * spacing + 4;
    peakLocations.push(center);
    const ch = sequence[i] as BaseChannel;
    if (ch === "A" || ch === "C" || ch === "G" || ch === "T") {
      traces[ch][center] = 1500;
    }
  }
  const qualities = new Array<number>(n).fill(phred);
  return {
    fileName,
    sampleName: fileName.replace(/\.ab1$/i, ""),
    sequence,
    qualities,
    peakLocations,
    traces,
    channelOrder: ["G", "A", "T", "C"],
    trimStart: 0,
    trimEnd: n,
    meanQuality: phred,
  };
}

function runCheck(
  id: string,
  category: string,
  title: string,
  expected: string,
  fn: () => { passed: boolean; actual: string },
): ScientificSelfTestCheck {
  const t0 = nowMs();
  try {
    const { passed, actual } = fn();
    return {
      id,
      category,
      title,
      passed,
      expected,
      actual,
      durationMs: roundMs(nowMs() - t0),
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return {
      id,
      category,
      title,
      passed: false,
      expected,
      actual: `Error: ${message}`,
      durationMs: roundMs(nowMs() - t0),
      error: message,
    };
  }
}

/**
 * Run all 12 deterministic scientific validation self-tests in memory.
 */
export function runScientificSelfTest(): ScientificSelfTestReport {
  const suiteStart = nowMs();
  const checks: ScientificSelfTestCheck[] = [];

  // 1. NCBI Translation Table 1 & Table 4 + IUPAC Ambiguity (B, Z, J)
  checks.push(
    runCheck(
      "translation-tables-iupac",
      "Genetic Code",
      "NCBI Tables 1 & 4 + IUPAC Ambiguity (B, Z, J)",
      "T1:ATG=M, T1:AUG=M, T1:TGA=*, T4:TGA=W, IUPAC-T4=BZJJW, IUPAC-T1=BZJJ*",
      () => {
        const t1Atg = translateCodon("ATG", 1);
        const t1Aug = translateCodon("AUG", 1);
        const t1Tga = translateCodon("TGA", 1);
        const t4Tga = translateCodon("TGA", 4);
        const iupacT4 = translateDna("RAYSARMTCWTATGA", { table: 4 });
        const iupacT1 = translateDna("RAYSARMTCWTATGA", { table: 1 });
        const passed =
          t1Atg === "M" &&
          t1Aug === "M" &&
          t1Tga === "*" &&
          t4Tga === "W" &&
          iupacT4 === "BZJJW" &&
          iupacT1 === "BZJJ*";
        return {
          passed,
          actual: `T1:ATG=${t1Atg}, T1:AUG=${t1Aug}, T1:TGA=${t1Tga}, T4:TGA=${t4Tga}, IUPAC-T4=${iupacT4}, IUPAC-T1=${iupacT1}`,
        };
      },
    ),
  );

  // 2. Reverse-strand (-1) modular frame & origin-wrapping CDS translation
  checks.push(
    runCheck(
      "reverse-strand-wrap-translation",
      "Sequence & Frame",
      "Reverse-Strand (-1) Modular Frame & Origin-Wrapping CDS",
      "unann(-1)=[2..29) ATG/MASEFLKP*, frame-1=MASEFLKP*, wrap(-1)=MASEFLKP*",
      () => {
        const cds27 = "ATGGCTAGCGAGTTCCTGAAGCCCTAA"; // MASEFLKP*
        const rev27 = reverseComplement(cds27, false);
        const seq29 = `CA${rev27}`; // n=29 (n % 3 === 2)
        const unann = makeSelfTestConstruct({
          id: "st-unann-29",
          name: "Unann29",
          topology: "linear",
          sequence: seq29,
        });
        const unannOpt = optimizeCodons(unann, {
          organism: "ecoli",
          cdsStrand: -1,
          seed: 19,
        });
        const six = translateSixFrames(seq29);
        const frameMinus1 = six.byFrame[-1];

        const mid73 = "ACGTACGTACGTACGTACGTACGTACGTACGTACGTACGTACGTACGTACGTACGTACGTACGTACGTACGTA";
        const circSeq100 = rev27.slice(15) + mid73 + rev27.slice(0, 15);
        const wrapFeat: Feature = {
          id: "st-wrap-rev",
          name: "WrapRevCDS",
          type: "CDS",
          strand: -1,
          segments: [{ start: 85, end: 12 }],
          color: "#EF4444",
        };
        const circConstruct = makeSelfTestConstruct({
          id: "st-circ-rev",
          name: "CircRev",
          topology: "circular",
          sequence: circSeq100,
          features: [wrapFeat],
        });
        const wrapProt = translateFeature(circConstruct, wrapFeat);

        const optSeq = unannOpt.updatedConstruct?.sequence ?? "";
        const passed =
          unannOpt.proteinIdentityVerified &&
          unannOpt.originalSequence === cds27 &&
          unannOpt.optimizedSequence.slice(0, 3) === "ATG" &&
          optSeq.slice(0, 2) === "CA" &&
          frameMinus1 === "MASEFLKP*" &&
          wrapProt === "MASEFLKP*";
        return {
          passed,
          actual: `unann(-1)=[2..29) ${unannOpt.optimizedSequence.slice(0, 3)}/${unannOpt.proteinSequence}, frame-1=${frameMinus1}, wrap(-1)=${wrapProt}`,
        };
      },
    ),
  );

  // 3. Circular origin-wrapping restriction digest preserving fragment sums & overhang polarities
  checks.push(
    runCheck(
      "circular-origin-digest",
      "Restriction Digest",
      "Circular Origin-Wrapping Digest & Overhang Polarity",
      "2 frags, sum=240bp, wrap=true, 3'-TGCA / 5'-AATT, compatible=true/false",
      () => {
        // Construct 240 bp circular sequence using safe ACGT repeats (free of GAATTC/CTGCAG),
        // then splice PstI (CTGCAG) at [100..106) and EcoRI (GAATTC) across origin [238..4).
        const base240 = "ACGT".repeat(60);
        const chars = base240.split("");
        const psti = "CTGCAG";
        for (let i = 0; i < 6; i++) chars[100 + i] = psti[i];
        chars[238] = "G";
        chars[239] = "A";
        chars[0] = "A";
        chars[1] = "T";
        chars[2] = "T";
        chars[3] = "C";
        const circDigest = makeSelfTestConstruct({
          id: "st-digest-240",
          name: "Digest240",
          topology: "circular",
          sequence: chars.join(""),
        });
        const frags = simulateDigest(circDigest, ["EcoRI", "PstI"], {
          respectMethylation: false,
        });
        const sumLen = frags.reduce((acc, f) => acc + f.length, 0);
        const f0 = frags[0];
        const f1 = frags[1];
        const compatEco = f0 && f1 ? areOverhangsCompatible(f0.rightEnd, f1.leftEnd) : false;
        const incompatCross = f0 ? areOverhangsCompatible(f0.rightEnd, f0.leftEnd) : true;
        const passed =
          frags.length === 2 &&
          sumLen === 240 &&
          f0.length === 134 &&
          f1.length === 106 &&
          f1.wrapsOrigin === true &&
          f0.leftEnd.type === "3_prime" &&
          f0.leftEnd.sequence === "TGCA" &&
          f0.rightEnd.type === "5_prime" &&
          f0.rightEnd.sequence === "AATT" &&
          compatEco === true &&
          incompatCross === false;
        return {
          passed,
          actual: `${frags.length} frags, sum=${sumLen}bp, wrap=${String(f1?.wrapsOrigin)}, ${f0?.leftEnd.type === "3_prime" ? "3'" : f0?.leftEnd.type}-${f0?.leftEnd.sequence} / ${f0?.rightEnd.type === "5_prime" ? "5'" : f0?.rightEnd.type}-${f0?.rightEnd.sequence}, compatible=${compatEco}/${incompatCross}`,
        };
      },
    ),
  );

  // 4. Golden Gate cloning + silent Type IIS domestication preserving reading frame across junctions
  checks.push(
    runCheck(
      "golden-gate-domestication",
      "Golden Gate Cloning",
      "Golden Gate + Silent Type IIS Domestication Across Junctions",
      "circular, 0 BsaI sites, protein=MASEGLKKPFGQIDLKW*, fidelity>0",
      () => {
        const bb = makeSelfTestConstruct({
          id: "st-gg-bb",
          name: "Backbone",
          topology: "linear",
          sequence: "CTAGCTAGCATGCATGCATG".repeat(4), // 80 bp, zero BsaI
        });
        // 54-bp CDS containing internal BsaI (GGTCTC) at [12..18)
        const cdsSeq = "ATGGCTAGCGAAGGTCTCAAGAAACCTTTTGGTCAGATCGATCTGAAGTGGTAA";
        const ins = makeSelfTestConstruct({
          id: "st-gg-ins",
          name: "InsertCDS",
          topology: "linear",
          sequence: cdsSeq,
          features: [
            {
              id: "st-gg-cds",
              name: "TargetCDS",
              type: "CDS",
              strand: 1,
              segments: [{ start: 0, end: cdsSeq.length }],
              color: "#10B981",
            },
          ],
        });
        const expectedProt = translateFeature(ins, ins.features[0]);
        const res = cloneGoldenGate({
          backbone: { construct: bb, label: "BB" },
          inserts: [{ construct: ins, label: "Insert" }],
          enzyme: "BsaI",
          autoDomesticate: true,
          organism: "ecoli",
        });
        const remainingBsaI = findRestrictionSites(res.construct, {
          enzymeNames: ["BsaI"],
        }).length;
        const assembledCds = res.construct.features.find((f) => f.name === "TargetCDS");
        const actualProt = assembledCds
          ? translateFeature(res.construct, assembledCds)
          : "MISSING";
        const domVerified = Boolean(
          res.domesticationResults?.[0]?.proteinIdentityVerified &&
            res.domesticationResults?.[0]?.sitesRemaining === 0,
        );
        const passed =
          res.construct.topology === "circular" &&
          remainingBsaI === 0 &&
          domVerified &&
          res.goldenGateReport.overallFidelity > 0 &&
          actualProt === expectedProt;
        return {
          passed,
          actual: `${res.construct.topology}, ${remainingBsaI} BsaI sites, protein=${actualProt}, fidelity=${res.goldenGateReport.overallFidelity.toFixed(3)}`,
        };
      },
    ),
  );

  // 5. Origin-wrapping circular cloning feature remapping (5'->3' order intact — Phase A H3.1)
  checks.push(
    runCheck(
      "origin-wrap-feature-remapping",
      "Cloning Remapping (H3.1)",
      "Origin-Wrapping Circular Cloning Feature Remapping (5'->3')",
      "GoldenGate=MASEFLKPLAS*, Gibson=MASEFLKPLAS*",
      () => {
        const cdsTail = "ATGGCTAGCGAATTTCTG"; // MASEFL
        const cdsHead = "AAACCTCTGGCCTCCTAA"; // KPLAS*
        const mid120 = "CGATCGATCGATCGATCGAT".repeat(6);
        const parentSeq = cdsHead + mid120 + cdsTail; // 156 bp
        const parent = makeSelfTestConstruct({
          id: "st-h31-parent",
          name: "WrapParent",
          topology: "circular",
          sequence: parentSeq,
          features: [
            {
              id: "st-wrap-cds",
              name: "WrapCDS",
              type: "CDS",
              strand: 1,
              segments: [{ start: 138, end: 18 }],
              color: "#10B981",
            },
          ],
        });
        const bb = makeSelfTestConstruct({
          id: "st-h31-bb",
          name: "WrapBB",
          topology: "linear",
          sequence: "CTAGCTAGCATGCATGCATG".repeat(4), // 80 bp
        });
        const gg = cloneGoldenGate({
          backbone: { construct: bb, label: "BB" },
          inserts: [{ construct: parent, label: "WrapPart" }],
          enzyme: "BsaI",
          autoDomesticate: false,
        });
        const gib = cloneGibsonAssembly({
          parts: [
            { construct: parent, start: 120, end: 36, label: "WrapPart" },
            { construct: bb, label: "BB" },
          ],
          outputTopology: "circular",
        });
        const ggFeat = gg.construct.features.find((f) => f.name === "WrapCDS");
        const gibFeat = gib.construct.features.find((f) => f.name === "WrapCDS");
        const ggProt = ggFeat ? translateFeature(gg.construct, ggFeat) : "MISSING";
        const gibProt = gibFeat ? translateFeature(gib.construct, gibFeat) : "MISSING";
        const passed = ggProt === "MASEFLKPLAS*" && gibProt === "MASEFLKPLAS*";
        return {
          passed,
          actual: `GoldenGate=${ggProt}, Gibson=${gibProt}`,
        };
      },
    ),
  );

  // 6. Multi-exon -1 strand codon optimization + RNA U/T preservation (H3.2, H3.6)
  checks.push(
    runCheck(
      "multi-exon-rev-rna-codon-opt",
      "Codon Optimization (H3.2/H3.6)",
      "Multi-Exon -1 Codon Optimization & RNA U/T Preservation",
      "rev2exon=MGLKP* (0 BsaI, intron intact), rna=U-only (MASEFLKP*)",
      () => {
        const revCoding = "ATGGGTCTCAAACCCTAA"; // MGLKP* with BsaI GGTCTC
        const fwdJoined = reverseComplement(revCoding, false);
        const seg0 = fwdJoined.slice(0, 7); // 7 bp (% 3 !== 0)
        const seg1 = fwdJoined.slice(7); // 11 bp
        const intron = "ATCGATCGATCGATCGATCGATCG"; // 24 bp
        const revSeq = `CCCC${seg0}${intron}${seg1}TTTT`;
        const seg0Start = 4;
        const seg0End = seg0Start + seg0.length;
        const seg1Start = seg0End + intron.length;
        const seg1End = seg1Start + seg1.length;

        const revConstruct = makeSelfTestConstruct({
          id: "st-h32-rev",
          name: "MultiExonRev",
          topology: "linear",
          sequence: revSeq,
          features: [
            {
              id: "st-multi-rev",
              name: "MultiRev",
              type: "CDS",
              strand: -1,
              segments: [
                { start: seg0Start, end: seg0End },
                { start: seg1Start, end: seg1End },
              ],
              color: "#EF4444",
            },
          ],
        });
        const revOpt = makeSynthesizable(revConstruct, {
          featureId: "st-multi-rev",
          organism: "human",
        });
        const revBsaI = findRestrictionSites(revOpt.proposal.afterConstruct, {
          enzymeNames: ["BsaI"],
        }).length;
        const intronPreserved =
          revOpt.proposal.afterConstruct.sequence.slice(seg0End, seg1Start) === intron;
        const revProt = translateFeature(
          revOpt.proposal.afterConstruct,
          revConstruct.features[0],
        );

        const rnaSeq = "GGAAAUGGCCAGCGAGUUCCUGAAGCCCUGAAAAA";
        const rnaConstruct = makeSelfTestConstruct({
          id: "st-h36-rna",
          name: "TestRNA",
          topology: "linear",
          moleculeType: "RNA",
          sequence: rnaSeq,
          features: [
            {
              id: "st-rna-cds",
              name: "RnaCDS",
              type: "CDS",
              strand: 1,
              segments: [{ start: 4, end: rnaSeq.length - 4 }],
              color: "#3B82F6",
            },
          ],
        });
        const rnaOpt = optimizeCodons(rnaConstruct, {
          organism: "human",
          seed: 42,
        });
        const rnaOutSeq = rnaOpt.updatedConstruct?.sequence ?? "";
        const rnaNoT = !rnaOutSeq.includes("T") && rnaOutSeq.includes("U");
        const rnaProt = rnaOpt.updatedConstruct
          ? translateFeature(rnaOpt.updatedConstruct, rnaConstruct.features[0])
          : "MISSING";

        const passed =
          revBsaI === 0 &&
          intronPreserved &&
          revProt === "MGLKP*" &&
          revOpt.proposal.verification.verdict === "verified" &&
          rnaOpt.proteinIdentityVerified &&
          rnaOpt.updatedConstruct?.moleculeType === "RNA" &&
          rnaNoT &&
          rnaProt === "MASEFLKP*";
        return {
          passed,
          actual: `rev2exon=${revProt} (${revBsaI} BsaI, intron=${intronPreserved}), rna=${rnaNoT ? "U-only" : "has-T"} (${rnaProt})`,
        };
      },
    ),
  );

  // 7. Cas9 Doench RS2 + MIT/CFD scoring & Cas12a 5'-PAM bulge off-target detection (H3.3)
  checks.push(
    runCheck(
      "crispr-cas9-cas12a-bulge",
      "CRISPR Scoring & Off-Target (H3.3)",
      "Cas9 Doench RS2 + MIT/CFD & Cas12a 5'-PAM Bulge Detection",
      "SpCas9 guides>0, seed<distal MIT/CFD, Cas12a bulges=3 (rna+dna+revDna cfd=0.25)",
      () => {
        const cas9Res = designCrisprGuides(PUC19_CONSTRUCT, {
          casEnzyme: "SpCas9",
          targetFeatureName: "lacZ-alpha",
          maxGuides: 5,
        });
        const topGuide = cas9Res.guides[0];
        const sp20 = "GAGTCCGAGCAGAAGAAGAA";
        const mitSeed = computeMitHitScore([18], 20, "canonical");
        const mitDistal = computeMitHitScore([1], 20, "canonical");
        const cfdSeed = computeCfdHitScore(
          sp20,
          `${sp20.slice(0, 18)}T${sp20.slice(19)}`,
          "AGG",
          "SpCas9",
        );
        const cfdDistal = computeCfdHitScore(
          sp20,
          `${sp20[0]}T${sp20.slice(2)}`,
          "AGG",
          "SpCas9",
        );

        const cas12aGuide = "GCTAGCTAGGCAATCGTACGATC";
        const rnaBulgeTarget = `${cas12aGuide.slice(0, 6)}${cas12aGuide.slice(7)}T`;
        const dnaBulgeTarget = `${cas12aGuide.slice(0, 6)}A${cas12aGuide.slice(6, 22)}`;
        const revDnaProto = `${cas12aGuide.slice(0, 2)}A${cas12aGuide.slice(2, 22)}`;
        const revDnaGenomic = `${reverseComplement(revDnaProto, false)}${reverseComplement("TTTA", false)}`;
        const fasta = [
          ">chr_rna",
          `${"C".repeat(15)}TTTA${rnaBulgeTarget}${"G".repeat(15)}`,
          ">chr_dna",
          `${"C".repeat(15)}TTTC${dnaBulgeTarget}${"G".repeat(15)}`,
          ">chr_rev_dna",
          `${"G".repeat(15)}${revDnaGenomic}${"C".repeat(15)}`,
        ].join("\n");
        const [bulgeRep] = screenOffTargetsInFasta(
          fasta,
          [{ id: "g12a", spacer: cas12aGuide, casEnzyme: "Cas12a" }],
          { casEnzyme: "Cas12a", maxMismatches: 2, allowBulge: true },
        );
        const rnaHit = bulgeRep.hits.find((h) => h.chromosome === "chr_rna");
        const dnaHit = bulgeRep.hits.find((h) => h.chromosome === "chr_dna");
        const revHit = bulgeRep.hits.find((h) => h.chromosome === "chr_rev_dna");

        const passed =
          cas9Res.guides.length > 0 &&
          topGuide.onTargetScore > 0 &&
          topGuide.onTargetScore <= 100 &&
          mitSeed < mitDistal &&
          cfdSeed < cfdDistal &&
          bulgeRep.totalOffTargets === 3 &&
          rnaHit?.bulgeType === "rna" &&
          rnaHit.bulgePosition === 6 &&
          Math.abs(rnaHit.cfdScore - 0.25) < 1e-4 &&
          dnaHit?.bulgeType === "dna" &&
          dnaHit.bulgePosition === 6 &&
          Math.abs(dnaHit.cfdScore - 0.25) < 1e-4 &&
          revHit?.strand === -1 &&
          revHit.bulgeType === "dna" &&
          revHit.bulgePosition === 2 &&
          Math.abs(revHit.cfdScore - 0.25) < 1e-4;
        return {
          passed,
          actual: `SpCas9=${cas9Res.guides.length} (RS2=${topGuide?.onTargetScore ?? 0}), MIT=${mitSeed.toFixed(3)}<${mitDistal.toFixed(3)}, CFD=${cfdSeed.toFixed(3)}<${cfdDistal.toFixed(3)}, Cas12a bulges=${bulgeRep.totalOffTargets}`,
        };
      },
    ),
  );

  // 8. Cas13 (RfxCas13d) -1 strand antisense crRNA polarity & pXR003 cloning overhang match (H3.5)
  checks.push(
    runCheck(
      "cas13-antisense-pxr003",
      "Cas13 RNA-Targeting (H3.5)",
      "RfxCas13d -1 Strand Antisense Polarity & pXR003 Overhangs",
      "strand=-1, antisense crRNA=RC(mRNA), pXR003 overhangs=AAAC/AAAA",
      () => {
        const senseCoding50 = "ATGGCTAGCGAGTTCCTGAAGCCCTAGATCTACCGATTCAAGGCTGGTAA";
        const revWrap50 = reverseComplement(senseCoding50, false);
        const circSeq = `${revWrap50.slice(29)}ACGTACGTACGTACGTACGTACGTACGTAC${revWrap50.slice(0, 29)}`;
        const circWrap = makeSelfTestConstruct({
          id: "st-cas13-wrap",
          name: "Cas13WrapRev",
          topology: "circular",
          sequence: circSeq,
          features: [
            {
              id: "st-f-wrap-rev",
              name: "WrapRev",
              type: "CDS",
              strand: -1,
              segments: [{ start: 51, end: 21 }],
              color: "#EF4444",
            },
          ],
        });
        const res = designCas13Guides(circWrap, {
          casEnzyme: "RfxCas13d",
          targetStart: 51,
          targetEnd: 21,
          maxGuides: 10,
        });
        const g = res.guides[0];
        const senseRna = senseCoding50.replace(/T/g, "U");
        const expectedCrRna = g ? reverseComplement(g.cas13.targetMrna, true) : "";
        const expectedFwdOligo = g ? `AAAC${g.spacer}` : "";
        const expectedRevOligo = g ? `AAAA${reverseComplement(g.spacer, false)}` : "";
        const passed =
          res.guides.length > 0 &&
          res.guides.every((item) => item.strand === -1) &&
          senseRna.includes(g.cas13.targetMrna) &&
          g.cas13.guideRnaSpacer === expectedCrRna &&
          g.cloningOligos?.forward === expectedFwdOligo &&
          g.cloningOligos?.reverse === expectedRevOligo;
        return {
          passed,
          actual: `guides=${res.guides.length}, strand=${g?.strand ?? 0}, antisenseMatch=${g?.cas13.guideRnaSpacer === expectedCrRna}, pXR003=${g?.cloningOligos?.forward.slice(0, 4)}/${g?.cloningOligos?.reverse.slice(0, 4)}`,
        };
      },
    ),
  );

  // 9. Circular Sanger contig assembly (assembleSangerContig + contigToConstruct) closing bp N->1 (H4.5)
  checks.push(
    runCheck(
      "circular-sanger-contig",
      "Sanger Contig Assembly (H4.5)",
      "Circular Sanger Contig Closing bp N->1 & Wrap Dedup",
      "closed=true, len=320bp, cov=100%, 0 ref variants, 100%-wrap dedup=1 var",
      () => {
        const ref320 = deterministicSeq(320, 4590);
        const refConstruct = makeSelfTestConstruct({
          id: "st-contig-ref",
          name: "Ref320",
          topology: "circular",
          sequence: ref320,
        });
        const traceSpecs = [
          { seq: ref320.slice(0, 130), rev: false, name: "f1.ab1" },
          { seq: ref320.slice(80, 210), rev: true, name: "r1.ab1" },
          { seq: ref320.slice(165, 295), rev: false, name: "f2.ab1" },
          {
            seq: ref320.slice(240) + ref320.slice(0, 85),
            rev: true,
            name: "r_origin.ab1",
          },
        ];
        const traces = traceSpecs.map((s) =>
          makeSyntheticAb1Trace(
            s.rev ? reverseComplement(s.seq, false) : s.seq,
            s.name,
            46,
          ),
        );
        const report = assembleSangerContig(traces, {
          mode: "de_novo",
          circular: true,
          contigName: "SelfTestCirc",
        });
        const contig = report.primaryContig;
        const closedMatchesRef = Boolean(
          contig &&
            contig.isCircularClosed &&
            contig.sequence.length === 320 &&
            (contig.sequence + contig.sequence).includes(ref320),
        );
        const constructed = contig
          ? contigToConstruct(contig, { reference: refConstruct })
          : null;
        const allClean = Boolean(
          constructed &&
            constructed.alignments.length === 4 &&
            constructed.alignments.every((a) => a.passed && a.variants.length === 0),
        );

        // H4.5 100%-covering origin-wrapping read variant deduplication check
        const seq52 = deterministicSeq(52, 4501);
        const altBase = seq52[5] === "A" ? "G" : "A";
        const mut52 = seq52.slice(0, 5) + altBase + seq52.slice(6);
        const ref52 = makeSelfTestConstruct({
          id: "st-mini52",
          name: "Mini52",
          topology: "circular",
          sequence: seq52,
        });
        const wtWrap = makeSyntheticAb1Trace(
          seq52.slice(25) + seq52.slice(0, 25),
          "wt_wrap.ab1",
          45,
        );
        const mutWrap = makeSyntheticAb1Trace(
          mut52.slice(25) + mut52.slice(0, 25),
          "mut_wrap.ab1",
          20,
        );
        const wrapRep = assembleSangerContig([wtWrap, mutWrap], {
          mode: "reference_guided",
          reference: ref52,
        });
        const wrapConstruct = wrapRep.primaryContig
          ? contigToConstruct(wrapRep.primaryContig)
          : null;
        const mutAln = wrapConstruct?.alignments.find((a) => a.readName === "mut_wrap");

        const passed =
          Boolean(contig) &&
          contig!.topology === "circular" &&
          contig!.isCircularClosed &&
          contig!.coveredPercent === 100 &&
          closedMatchesRef &&
          allClean &&
          wrapRep.primaryContig?.reads[1]?.wrapsOrigin === false &&
          mutAln?.variants.length === 1 &&
          mutAln.variants[0].refPos === 5;
        return {
          passed,
          actual: `closed=${String(contig?.isCircularClosed)}, len=${contig?.sequence.length ?? 0}bp, cov=${contig?.coveredPercent ?? 0}%, clean=${allClean}, wrapVars=${mutAln?.variants.length ?? -1}`,
        };
      },
    ),
  );

  // 10. Whole-plasmid verification detecting a large structural deletion (>25%) (H4.3)
  checks.push(
    runCheck(
      "whole-plasmid-large-deletion",
      "Whole-Plasmid Verification (H4.3)",
      "Whole-Plasmid Verification Detecting >25% Structural Deletion",
      "passed=false, status=mismatches, cov=100%, 1 deletion (130bp / 32.5%)",
      () => {
        const refSeq = deterministicSeq(400, 3030);
        const delSeq = refSeq.slice(0, 180) + refSeq.slice(310); // 130 bp deleted (32.5%)
        const rotatedRcDel = reverseComplement(
          delSeq.slice(60) + delSeq.slice(0, 60),
          false,
        );
        const circ400 = makeSelfTestConstruct({
          id: "st-h43-400",
          name: "Circ400",
          topology: "circular",
          sequence: refSeq,
        });
        const report = verifyWholePlasmid(
          circ400,
          [{ id: "del-130bp", sequence: rotatedRcDel }],
          { verificationMode: "consensus" },
        );
        const v0 = report.variants[0];
        const passed =
          report.passed === false &&
          report.status === "mismatches" &&
          report.coveragePercent === 100 &&
          report.variants.length === 1 &&
          v0?.type === "deletion" &&
          v0.refBase.length === 130;
        return {
          passed,
          actual: `passed=${report.passed}, status=${report.status}, cov=${report.coveragePercent}%, vars=${report.variants.length} (${v0?.type ?? "none"} ${v0?.refBase.length ?? 0}bp)`,
        };
      },
    ),
  );

  // 11. SnapGene .dna binary serialize -> parse round-trip
  checks.push(
    runCheck(
      "snapgene-binary-roundtrip",
      "Binary Codec",
      "SnapGene .dna Binary Serialize -> Parse Round-Trip",
      "SnapGene magic, circular, 2,686bp seq, 8 features, 2 primers preserved",
      () => {
        const bytes = writeSnapGene(PUC19_CONSTRUCT);
        const hasMagic =
          bytes[0] === 0x09 &&
          String.fromCharCode(...bytes.slice(5, 13)) === "SnapGene";
        const parsed = parseSnapGene(bytes, "pUC19-selftest.dna");
        const parsedAmpR = parsed.features.find((f) => f.name === "AmpR");
        const origAmpR = PUC19_CONSTRUCT.features.find((f) => f.name === "AmpR");
        const primersMatch =
          parsed.primers.length === PUC19_CONSTRUCT.primers.length &&
          parsed.primers.every((p, idx) => {
            const o = PUC19_CONSTRUCT.primers[idx];
            return (
              p.name === o.name &&
              p.start === o.start &&
              p.end === o.end &&
              p.strand === o.strand
            );
          });
        const passed =
          hasMagic &&
          parsed.topology === "circular" &&
          parsed.sequence === PUC19_CONSTRUCT.sequence &&
          parsed.features.length === PUC19_CONSTRUCT.features.length &&
          Boolean(parsedAmpR && origAmpR) &&
          translateFeature(parsed, parsedAmpR!) ===
            translateFeature(PUC19_CONSTRUCT, origAmpR!) &&
          primersMatch;
        return {
          passed,
          actual: `magic=${hasMagic}, ${parsed.topology}, ${parsed.sequence.length}bp, ${parsed.features.length} feats, ${parsed.primers.length} primers`,
        };
      },
    ),
  );

  // 12. GenBank .gb serialize -> parse round-trip preserving origin-wrapping join(...) and qualifiers
  checks.push(
    runCheck(
      "genbank-roundtrip",
      "Flat-File Codec",
      "GenBank .gb Serialize -> Parse Round-Trip (Origin-Wrap join)",
      "join(253..270,1..18) preserved, protein=MASEFLKPLAS*, qualifiers intact",
      () => {
        const cdsTail = "ATGGCTAGCGAATTTCTG"; // MASEFL (18 bp)
        const cdsHead = "AAACCTCTGGCCTCCTAA"; // KPLAS* (18 bp)
        const seq270 = cdsHead + deterministicSeq(234, 8810) + cdsTail;
        const wrapFeat: Feature = {
          id: "st-gb-wrap",
          name: "WrapGene",
          type: "CDS",
          strand: 1,
          segments: [{ start: 252, end: 18 }],
          color: "#10B981",
          notes: "Origin-spanning CDS round-trip check",
          qualifiers: {
            gene: ["wrapA"],
            product: ["Origin Wrap Test Protein"],
          },
        };
        const orig = makeSelfTestConstruct({
          id: "st-gb-270",
          name: "WrapGB270",
          topology: "circular",
          sequence: seq270,
          features: [wrapFeat],
        });
        const gbText = writeGenBank(orig);
        const hasJoin = gbText.includes("join(253..270,1..18)");
        const parsed = parseGenBank(gbText, "wrap-selftest.gb");
        const parsedFeat = parsed.features.find((f) => f.name === "WrapGene");
        const prot = parsedFeat ? translateFeature(parsed, parsedFeat) : "MISSING";
        const geneMatch = parsedFeat?.qualifiers?.gene?.[0] === "wrapA";
        const productMatch =
          parsedFeat?.qualifiers?.product?.[0] === "Origin Wrap Test Protein";
        const notesMatch =
          parsedFeat?.notes === "Origin-spanning CDS round-trip check";
        const passed =
          hasJoin &&
          parsed.topology === "circular" &&
          parsed.sequence === orig.sequence &&
          prot === "MASEFLKPLAS*" &&
          geneMatch &&
          productMatch &&
          notesMatch;
        return {
          passed,
          actual: `join=${hasJoin}, ${parsed.topology}, protein=${prot}, qualifiers=${geneMatch && productMatch && notesMatch}`,
        };
      },
    ),
  );

  const passedChecks = checks.filter((c) => c.passed).length;
  return {
    passed: passedChecks === checks.length,
    totalChecks: checks.length,
    passedChecks,
    durationMs: roundMs(nowMs() - suiteStart),
    checks,
  };
}
