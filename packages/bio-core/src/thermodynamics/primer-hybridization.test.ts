import { describe, expect, it } from "vitest";
import { PET28A_EGFP_CONSTRUCT, PUC19_CONSTRUCT } from "../fixtures/starter-plasmids";
import { reverseComplement } from "../sequence/iupac";
import type { Construct, Primer } from "../types/construct";
import { scanPrimerBindings } from "./freezer-scan";
import {
  DEFAULT_PRIMER_HYBRIDIZATION_PARAMS,
  findPrimerBindingSites,
} from "./primer-hybridization";
import { calculateTm } from "./tm";

function deterministicSeq(len: number, seed: number): string {
  const bases = "ACGT";
  let s = seed >>> 0;
  let out = "";
  for (let i = 0; i < len; i++) {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    out += bases[(s >>> 24) & 3];
  }
  return out;
}

function makeConstruct(
  seq: string,
  opts: Partial<Construct> = {},
): Construct {
  return {
    schemaVersion: "1.0.0",
    id: opts.id ?? "test-hybrid",
    name: opts.name ?? "TestHybridConstruct",
    topology: opts.topology ?? "linear",
    moleculeType: opts.moleculeType ?? "dsDNA",
    sequence: seq,
    features: opts.features ?? [],
    primers: [],
    history: [],
    alignments: [],
    metadata: {
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      sourceFormat: "fasta",
      methylation: { dam: false, dcm: false, cpg: false },
      tags: [],
    },
  };
}

function makeOligo(id: string, name: string, sequence: string, notes?: string): Primer {
  return {
    id,
    name,
    sequence,
    start: 0,
    end: 0,
    strand: 1,
    ...(notes ? { notes } : {}),
  };
}

function mutateBase(base: string): string {
  switch (base.toUpperCase()) {
    case "A":
      return "C";
    case "C":
      return "A";
    case "G":
      return "T";
    default:
      return "G";
  }
}

describe("Primer Hybridization Engine — findPrimerBindingSites", () => {
  it("exposes SnapGene-style defaults and handles empty, short, protein, and dirty inputs cleanly", () => {
    expect(DEFAULT_PRIMER_HYBRIDIZATION_PARAMS).toEqual({
      min3PrimeMatch: 10,
      allowSingleIsolatedMismatch: true,
      minTmC: 40,
      show5PrimeBindingSites: true,
      min5PrimeMatch: 15,
    });

    const seq = deterministicSeq(300, 101);
    const linear = makeConstruct(seq, { topology: "linear" });

    // Empty construct or empty primer
    expect(findPrimerBindingSites(makeConstruct(""), "ATGGTGAGCAAGGGCGAGGA")).toEqual([]);
    expect(findPrimerBindingSites(linear, "")).toEqual([]);
    expect(findPrimerBindingSites(linear, "   \n  ")).toEqual([]);

    // Protein construct always returns []
    const protein = makeConstruct("MVSKGEELFTGVVPILVELDGDVNGHK", {
      moleculeType: "protein",
    });
    expect(findPrimerBindingSites(protein, "ATGGTGAGCAAGGGCGAGGA")).toEqual([]);

    // Primer shorter than min3PrimeMatch (default 10) and min5PrimeMatch (default 15)
    expect(findPrimerBindingSites(linear, seq.slice(50, 59))).toEqual([]);

    // Dirty pasted sequence (FASTA header, 5'/3' markers, lowercase, whitespace, RNA U)
    const target20 = seq.slice(80, 100);
    const dirtyInput = `>My_Fwd_Primer\n  5'- ${target20.toLowerCase().replace(/T/g, "u")} -3'  `;
    const hits = findPrimerBindingSites(linear, dirtyInput);
    expect(hits).toHaveLength(1);
    expect(hits[0].sequence).toBe(target20);
    expect(hits[0].annealingSequence).toBe(target20);
    expect(hits[0].start).toBe(80);
    expect(hits[0].end).toBe(100);
    expect(hits[0].strand).toBe(1);
    expect(hits[0].bindingKind).toBe("3prime");
    expect(hits[0].mismatches).toBe(0);
    expect(hits[0].mismatchOffsets).toEqual([]);
    expect(hits[0].mismatchConstructBps).toEqual([]);
  });

  it("finds exact +1 and -1 strand 3'-end binding sites, honors strand filter, and detects palindromes on both strands", () => {
    const seq = deterministicSeq(500, 202);
    const c = makeConstruct(seq, { topology: "linear" });

    const fwdSeq = seq.slice(100, 122);
    const revSeq = reverseComplement(seq.slice(300, 322), false);

    const fwdHits = findPrimerBindingSites(c, fwdSeq);
    expect(fwdHits).toHaveLength(1);
    expect(fwdHits[0]).toMatchObject({
      strand: 1,
      start: 100,
      end: 122,
      wrapsOrigin: false,
      tailLength: 0,
      threePrimeTailLength: 0,
      mismatches: 0,
      bindingKind: "3prime",
    });

    const revHits = findPrimerBindingSites(c, revSeq);
    expect(revHits).toHaveLength(1);
    expect(revHits[0]).toMatchObject({
      strand: -1,
      start: 300,
      end: 322,
      wrapsOrigin: false,
      tailLength: 0,
      threePrimeTailLength: 0,
      mismatches: 0,
      bindingKind: "3prime",
    });

    // Strand restriction
    expect(findPrimerBindingSites(c, fwdSeq, { strand: -1 })).toEqual([]);
    expect(findPrimerBindingSites(c, revSeq, { strand: 1 })).toEqual([]);
    expect(findPrimerBindingSites(c, revSeq, { strand: -1 })).toHaveLength(1);

    // Palindromic 18-bp site returns both +1 and -1 strand hits
    const exactPal = "GCTAGCGAATTCGCTAGC"; // reverseComplement === exactPal (18 bp)
    expect(reverseComplement(exactPal, false)).toBe(exactPal);
    const palSeq = deterministicSeq(100, 303) + exactPal + deterministicSeq(100, 404);
    const palHits = findPrimerBindingSites(makeConstruct(palSeq), exactPal, {
      minTmC: 30,
    });
    expect(palHits).toHaveLength(2);
    expect(palHits.map((h) => h.strand).sort()).toEqual([-1, 1]);
    expect(palHits[0].start).toBe(100);
    expect(palHits[1].start).toBe(100);
  });

  it("detects 5' non-annealing overhangs accurately without swallowing random 1-2 bp matches in the tail", () => {
    const seq = deterministicSeq(400, 505);
    const c = makeConstruct(seq, { topology: "linear" });

    // Anneals at [150, 170) on +1 strand
    const anneal = seq.slice(150, 170);
    // Construct a 15-bp 5' overhang that intentionally mismatches at 149, matches at 148 & 147 (only 2 consecutive matches < 3),
    // and mismatches before 147 so the >= 3 consecutive match bridge rule MUST NOT absorb 147-149!
    const b149 = mutateBase(seq[149]);
    const b148 = seq[148]; // accidental match #1
    const b147 = seq[147]; // accidental match #2
    const b146 = mutateBase(seq[146]);
    const tailPrefix = "ACGTACGTTGA"; // 11 bp
    const tail15 = tailPrefix + b146 + b147 + b148 + b149;
    expect(tail15.length).toBe(15);

    const tailedPrimer = tail15 + anneal;
    const hits = findPrimerBindingSites(c, tailedPrimer, {
      allowSingleIsolatedMismatch: true,
      show5PrimeBindingSites: false,
    });

    expect(hits).toHaveLength(1);
    const hit = hits[0];
    expect(hit.bindingKind).toBe("3prime");
    expect(hit.start).toBe(150);
    expect(hit.end).toBe(170);
    expect(hit.annealingSequence).toBe(anneal);
    expect(hit.tailLength).toBe(15);
    expect(hit.threePrimeTailLength).toBe(0);
    expect(hit.mismatches).toBe(0);
    expect(hit.fullTm).toBeCloseTo(calculateTm(tailedPrimer, { polymerase: "q5" }).tm, 2);
    expect(hit.annealingTm).toBeCloseTo(calculateTm(anneal, { polymerase: "q5" }).tm, 2);
    expect(hit.fullTm).toBeGreaterThan(hit.annealingTm);
  });

  it("enforces allowSingleIsolatedMismatch for seed mismatches, 3'-terminal base, upstream bridged mismatches, and consecutive mismatches", () => {
    const seq = deterministicSeq(500, 606);
    const c = makeConstruct(seq, { topology: "linear" });
    const exact22 = seq.slice(200, 222);

    // 1. Single isolated mismatch inside the 10-bp 3' seed (offset 16, NOT 3'-terminal offset 21)
    const seedMmPrimer =
      exact22.slice(0, 16) + mutateBase(exact22[16]) + exact22.slice(17);
    const allowedSeedMm = findPrimerBindingSites(c, seedMmPrimer, {
      allowSingleIsolatedMismatch: true,
      show5PrimeBindingSites: false,
    });
    expect(allowedSeedMm).toHaveLength(1);
    expect(allowedSeedMm[0].mismatches).toBe(1);
    expect(allowedSeedMm[0].mismatchOffsets).toEqual([16]);
    expect(allowedSeedMm[0].mismatchConstructBps).toEqual([216]);
    expect(allowedSeedMm[0].start).toBe(200);
    expect(allowedSeedMm[0].end).toBe(222);
    expect(allowedSeedMm[0].annealingTm).toBeLessThan(
      calculateTm(exact22, { polymerase: "q5" }).tm,
    );

    // Disabled -> rejected completely (cannot match 3' seed)
    expect(
      findPrimerBindingSites(c, seedMmPrimer, {
        allowSingleIsolatedMismatch: false,
        show5PrimeBindingSites: false,
      }),
    ).toEqual([]);

    // 2. Mismatch at the very 3'-terminal base (offset 21) -> NEVER produces a 3prime site!
    const terminalMmPrimer = exact22.slice(0, 21) + mutateBase(exact22[21]);
    const terminalNo5 = findPrimerBindingSites(c, terminalMmPrimer, {
      allowSingleIsolatedMismatch: true,
      show5PrimeBindingSites: false,
    });
    expect(terminalNo5).toEqual([]);

    // With show5PrimeBindingSites: true, it surfaces ONLY as a 5prime_only site with threePrimeTailLength: 1!
    const terminalWith5 = findPrimerBindingSites(c, terminalMmPrimer, {
      allowSingleIsolatedMismatch: true,
      show5PrimeBindingSites: true,
    });
    expect(terminalWith5).toHaveLength(1);
    expect(terminalWith5[0].bindingKind).toBe("5prime_only");
    expect(terminalWith5[0].start).toBe(200);
    expect(terminalWith5[0].end).toBe(221);
    expect(terminalWith5[0].annealingSequence).toBe(exact22.slice(0, 21));
    expect(terminalWith5[0].tailLength).toBe(0);
    expect(terminalWith5[0].threePrimeTailLength).toBe(1);
    expect(terminalWith5[0].mismatches).toBe(0);

    // 3. Isolated mismatch 5'-ward of the seed (offset 6, bridged by 6 >= 3 matching bases at offsets 0..5)
    const upstreamMmPrimer =
      exact22.slice(0, 6) + mutateBase(exact22[6]) + exact22.slice(7);
    const bridged = findPrimerBindingSites(c, upstreamMmPrimer, {
      allowSingleIsolatedMismatch: true,
      show5PrimeBindingSites: false,
    });
    expect(bridged).toHaveLength(1);
    expect(bridged[0].start).toBe(200);
    expect(bridged[0].end).toBe(222);
    expect(bridged[0].tailLength).toBe(0);
    expect(bridged[0].mismatches).toBe(1);
    expect(bridged[0].mismatchOffsets).toEqual([6]);
    expect(bridged[0].mismatchConstructBps).toEqual([206]);

    // When allowSingleIsolatedMismatch is false, stops at offset 6 -> tailLength 7, exact 15-bp annealing
    const unbridged = findPrimerBindingSites(c, upstreamMmPrimer, {
      allowSingleIsolatedMismatch: false,
      show5PrimeBindingSites: false,
    });
    expect(unbridged).toHaveLength(1);
    expect(unbridged[0].start).toBe(207);
    expect(unbridged[0].end).toBe(222);
    expect(unbridged[0].tailLength).toBe(7);
    expect(unbridged[0].mismatches).toBe(0);
    expect(unbridged[0].mismatchOffsets).toEqual([]);

    // 4. Two consecutive mismatches at offsets 6 and 7 -> NEVER bridged even when allowSingleIsolatedMismatch is true!
    const doubleMmPrimer =
      exact22.slice(0, 6) +
      mutateBase(exact22[6]) +
      mutateBase(exact22[7]) +
      exact22.slice(8);
    const doubleMmHits = findPrimerBindingSites(c, doubleMmPrimer, {
      allowSingleIsolatedMismatch: true,
      show5PrimeBindingSites: false,
    });
    expect(doubleMmHits).toHaveLength(1);
    expect(doubleMmHits[0].start).toBe(208);
    expect(doubleMmHits[0].end).toBe(222);
    expect(doubleMmHits[0].tailLength).toBe(8);
    expect(doubleMmHits[0].mismatches).toBe(0);

    // 5. Mismatch at 5'-most base of a min3PrimeMatch-length primer -> trimmed -> length < min3PrimeMatch -> rejected
    const short10 = "GCGCGCGCGC"; // 10 bp high-GC (>40°C)
    const shortConstruct = makeConstruct(
      deterministicSeq(50, 707) + short10 + deterministicSeq(50, 808),
    );
    const mmAtFirstOf10 = mutateBase(short10[0]) + short10.slice(1);
    expect(
      findPrimerBindingSites(shortConstruct, mmAtFirstOf10, {
        min3PrimeMatch: 10,
        minTmC: 0,
        allowSingleIsolatedMismatch: true,
        show5PrimeBindingSites: false,
      }),
    ).toEqual([]);
  });

  it("spends a single mismatch across the 5' seed and its extension", () => {
    const seq = deterministicSeq(30, 441);
    const primer = [...seq].map((base, i) => i === 7 || i === 22 ? mutateBase(base) : base).join("");
    const sites = findPrimerBindingSites(makeConstruct(seq), primer, {
      strand: 1, min3PrimeMatch: 31, min5PrimeMatch: 15, minTmC: 0,
    });
    expect(sites).toMatchObject([{
      bindingKind: "5prime_only", start: 0, end: 22, threePrimeTailLength: 8,
      mismatches: 1, mismatchOffsets: [7], mismatchConstructBps: [7],
    }]);
  });

  it("stops before the second separated mismatch even if both are outside the seed", () => {
    const seq = deterministicSeq(30, 442);
    const primer = [...seq].map((base, i) => i === 4 || i === 17 ? mutateBase(base) : base).join("");
    const sites = findPrimerBindingSites(makeConstruct(seq), primer, {
      strand: 1, show5PrimeBindingSites: false, min3PrimeMatch: 10, minTmC: 0,
    });
    expect(sites).toMatchObject([{
      start: 5, end: 30, tailLength: 5, mismatches: 1, mismatchOffsets: [12], mismatchConstructBps: [17],
    }]);
  });

  it("retains an exact suffix when bridging a mismatch drops Tm below the threshold", () => {
    const suffix = "GCGTCGAGCCGCGTCGAGCC";
    const primer = "AAAT" + suffix;
    const template = makeConstruct("AAAC" + suffix);
    const minTmC = 75;
    const tm = (s: string) => calculateTm(s, { polymerase: "q5" }).tm;
    expect(tm(primer) - 85 / primer.length).toBeLessThan(minTmC);
    expect(tm(suffix)).toBeGreaterThan(minTmC);
    for (const threshold of [minTmC, 0]) {
      const sites = findPrimerBindingSites(template, primer, {
        strand: 1, show5PrimeBindingSites: false, min3PrimeMatch: 15,
        allowSingleIsolatedMismatch: true, minTmC: threshold,
      });
      expect(sites).toMatchObject([{
        start: 4, end: 24, annealingSequence: suffix, annealingTm: tm(suffix), tailLength: 4, mismatches: 0,
      }]);
    }
  });

  it("retains the qualifying 5' prefix when the mismatch extension falls below minTmC", () => {
    const prefix = "GCGTCGAGCCGCGTCGAGCC";
    const sites = findPrimerBindingSites(makeConstruct(prefix + "CAAA"), prefix + "TAAAG", {
      strand: 1, min3PrimeMatch: 26, min5PrimeMatch: 15, minTmC: 75,
    });
    expect(sites).toMatchObject([{
      bindingKind: "5prime_only", start: 0, end: 20, annealingSequence: prefix, threePrimeTailLength: 5, mismatches: 0,
    }]);
  });

  it("maps mismatchOffsets and mismatchConstructBps accurately on both +1 and -1 strands across circular origins", () => {
    const seq = PUC19_CONSTRUCT.sequence;
    const len = seq.length;

    // +1 strand primer spanning origin: last 10 bp + first 12 bp = 22 bp
    const wrapFwdExact = seq.slice(len - 10) + seq.slice(0, 12);
    // Introduce 2 isolated mismatches: offset 4 (bp len-6) and offset 15 (bp 5)
    const wrapFwdMm =
      wrapFwdExact.slice(0, 4) +
      mutateBase(wrapFwdExact[4]) +
      wrapFwdExact.slice(5, 15) +
      mutateBase(wrapFwdExact[15]) +
      wrapFwdExact.slice(16);

    const fwdHits = findPrimerBindingSites(PUC19_CONSTRUCT, wrapFwdMm, {
      allowSingleIsolatedMismatch: true,
      show5PrimeBindingSites: false,
    });
    expect(fwdHits).toHaveLength(1);
    expect(fwdHits[0]).toMatchObject({
      strand: 1,
      start: len - 5,
      end: 12,
      wrapsOrigin: true,
      tailLength: 5,
      mismatches: 1,
      mismatchOffsets: [10],
      mismatchConstructBps: [5],
      bindingKind: "3prime",
    });

    // -1 strand primer spanning origin: revcomp(last 12 bp + first 10 bp)
    // Forward span is [len - 12 .. len) U [0 .. 10), length 22
    // On -1 strand: offset 0 -> bp 9, offset 9 -> bp 0, offset 10 -> bp len - 1, offset 21 -> bp len - 12
    const wrapRevExact = reverseComplement(seq.slice(len - 12) + seq.slice(0, 10), false);
    // Introduce isolated mismatches at offset 5 (bp 9 - 5 = 4) and offset 15 (bp len - 1 - 5 = len - 6)
    const wrapRevMm =
      wrapRevExact.slice(0, 5) +
      mutateBase(wrapRevExact[5]) +
      wrapRevExact.slice(6, 15) +
      mutateBase(wrapRevExact[15]) +
      wrapRevExact.slice(16);

    const revHits = findPrimerBindingSites(PUC19_CONSTRUCT, wrapRevMm, {
      allowSingleIsolatedMismatch: true,
      show5PrimeBindingSites: false,
    });
    expect(revHits).toHaveLength(1);
    expect(revHits[0]).toMatchObject({
      strand: -1,
      start: len - 12,
      end: 4,
      wrapsOrigin: true,
      tailLength: 6,
      mismatches: 1,
      mismatchOffsets: [9],
      mismatchConstructBps: [len - 6],
      bindingKind: "3prime",
    });

    // On a linear version of the same sequence, origin-wrapping primers must NOT match
    const linearPuc = { ...PUC19_CONSTRUCT, topology: "linear" as const };
    expect(
      findPrimerBindingSites(linearPuc, wrapFwdExact, {
        min3PrimeMatch: 15,
        show5PrimeBindingSites: false,
      }),
    ).toEqual([]);
  });

  it("supports secondary 5'-end-only binding sites without duplicating 3'-anchored sites and sorts 3prime before 5prime_only", () => {
    const raw = deterministicSeq(600, 909);
    const locusA = raw.slice(100, 120);
    const locusB = raw.slice(400, 420);
    // Guarantee clean boundaries at 120 and 399 so chimeric extension stops cleanly at 20 bp
    const seq =
      raw.slice(0, 120) +
      mutateBase(locusB[0]) +
      raw.slice(121, 399) +
      mutateBase(locusA[19]) +
      raw.slice(400);
    const c = makeConstruct(seq, { topology: "linear" });

    // Chimeric primer: 5' half (20 bp) matches locus A [100..120) on +1,
    // 3' half (20 bp) matches locus B [400..420) on +1.
    const chimeric = locusA + locusB;

    // With show5PrimeBindingSites: true -> finds BOTH 3prime at B and 5prime_only at A
    const bothHits = findPrimerBindingSites(c, chimeric, {
      show5PrimeBindingSites: true,
      min5PrimeMatch: 15,
    });
    expect(bothHits).toHaveLength(2);
    expect(bothHits[0]).toMatchObject({
      bindingKind: "3prime",
      strand: 1,
      start: 400,
      end: 420,
      annealingSequence: locusB,
      tailLength: 20,
      threePrimeTailLength: 0,
      mismatches: 0,
    });
    expect(bothHits[1]).toMatchObject({
      bindingKind: "5prime_only",
      strand: 1,
      start: 100,
      end: 120,
      annealingSequence: locusA,
      tailLength: 0,
      threePrimeTailLength: 20,
      mismatches: 0,
    });

    // With show5PrimeBindingSites: false -> only 3prime site returned
    const only3 = findPrimerBindingSites(c, chimeric, {
      show5PrimeBindingSites: false,
    });
    expect(only3).toHaveLength(1);
    expect(only3[0].bindingKind).toBe("3prime");

    // Raising min5PrimeMatch above 20 hides the 20-bp 5'-only match
    const strict5 = findPrimerBindingSites(c, chimeric, {
      show5PrimeBindingSites: true,
      min5PrimeMatch: 21,
    });
    expect(strict5).toHaveLength(1);
    expect(strict5[0].bindingKind).toBe("3prime");

    // A full-length primer with a mismatch near the 3' end (offset len - 3, so only 2 bases follow)
    // is ALREADY matched as a 3prime site and MUST NOT be duplicated as a 5prime_only site!
    const nearEndMm =
      locusB.slice(0, 17) + mutateBase(locusB[17]) + locusB.slice(18);
    const noDup = findPrimerBindingSites(c, nearEndMm, {
      allowSingleIsolatedMismatch: true,
      show5PrimeBindingSites: true,
      min5PrimeMatch: 15,
    });
    expect(noDup).toHaveLength(1);
    expect(noDup[0].bindingKind).toBe("3prime");
    expect(noDup[0].start).toBe(400);
    expect(noDup[0].end).toBe(420);

    // Multi-site sorting: 3prime (0 mm exact, then 1 mm) before 5prime_only (0 mm, then 1 mm)
    const locusAMm =
      locusA.slice(0, 8) + mutateBase(locusA[8]) + locusA.slice(9);
    const locusBMm =
      locusB.slice(0, 14) + mutateBase(locusB[14]) + locusB.slice(15);
    const pad = "ATATATATATATATATATAT";
    const multiSeq =
      pad +
      locusAMm + // 5prime_only (1 mm)
      pad +
      locusBMm + // 3prime (1 mm)
      pad +
      locusA + // 5prime_only (0 mm)
      pad +
      locusB + // 3prime (0 mm)
      pad;
    const sortedHits = findPrimerBindingSites(makeConstruct(multiSeq), chimeric, {
      allowSingleIsolatedMismatch: true,
      show5PrimeBindingSites: true,
      min5PrimeMatch: 15,
    });
    expect(sortedHits.map((h) => `${h.bindingKind}:${h.mismatches}`)).toEqual([
      "3prime:0",
      "3prime:1",
      "5prime_only:0",
      "5prime_only:1",
    ]);
  });

  it("handles 5'-only binding sites on -1 strand across circular origin with isolated mismatch", () => {
    const seq = PUC19_CONSTRUCT.sequence;
    const len = seq.length;

    // 5' annealing region wraps origin on -1 strand: revcomp(seq[len-10..len) + seq[0..10)) = 20 bp
    // Forward span is [len - 10 .. len) U [0 .. 10); offset 0 -> bp 9, offset 6 -> bp 3, offset 19 -> bp len - 10
    const revWrap20 = reverseComplement(seq.slice(len - 10) + seq.slice(0, 10), false);
    const revWrapMm =
      revWrap20.slice(0, 6) + mutateBase(revWrap20[6]) + revWrap20.slice(7);
    // Append a non-matching 12-bp 3' tail so it CANNOT bind at the 3' end
    const nonMatching3Tail = "TTTTTTTTTTTT";
    const primer = revWrapMm + nonMatching3Tail;

    const hits = findPrimerBindingSites(PUC19_CONSTRUCT, primer, {
      show5PrimeBindingSites: true,
      min5PrimeMatch: 15,
      allowSingleIsolatedMismatch: true,
      strand: -1,
    });

    const fiveOnly = hits.find((h) => h.bindingKind === "5prime_only");
    expect(fiveOnly).toBeDefined();
    expect(fiveOnly).toMatchObject({
      bindingKind: "5prime_only",
      strand: -1,
      start: len - 10,
      end: 10,
      wrapsOrigin: true,
      tailLength: 0,
      threePrimeTailLength: 12,
      mismatches: 1,
      mismatchOffsets: [6],
      mismatchConstructBps: [3],
    });
  });

  it("respects minTmC, polymerase profiles, IUPAC degeneracy, and parameter clamping", () => {
    const seq = deterministicSeq(400, 1111);
    const c = makeConstruct(seq, { topology: "linear" });
    const oligo18 = seq.slice(120, 138);

    const q5Tm = calculateTm(oligo18, { polymerase: "q5" }).tm;
    const basicTm = calculateTm(oligo18, { polymerase: "basic" }).tm;
    expect(q5Tm).toBeGreaterThan(basicTm + 3);

    // Passes under Q5 when minTmC is between basicTm and q5Tm, filtered out under basic
    const midThreshold = (q5Tm + basicTm) / 2;
    expect(
      findPrimerBindingSites(c, oligo18, {
        polymerase: "q5",
        minTmC: midThreshold,
      }),
    ).toHaveLength(1);
    expect(
      findPrimerBindingSites(c, oligo18, {
        polymerase: "basic",
        minTmC: midThreshold,
      }),
    ).toEqual([]);

    // Clamping: min3PrimeMatch < 6 clamps to 6 (a 5-mer never matches even if min3PrimeMatch: 2)
    expect(
      findPrimerBindingSites(c, seq.slice(120, 125), {
        min3PrimeMatch: 2,
        minTmC: -10,
        show5PrimeBindingSites: false,
      }),
    ).toEqual([]);
    const sixMerHits = findPrimerBindingSites(c, seq.slice(120, 126), {
      min3PrimeMatch: 2,
      minTmC: -10,
      show5PrimeBindingSites: false,
    });
    expect(sixMerHits.some((h) => h.start === 120 && h.annealingSequence.length === 6)).toBe(true);

    // IUPAC degenerate base (N / R / Y) matches canonical base with 0 mismatches
    const degenerate = oligo18.slice(0, 8) + "N" + oligo18.slice(9);
    const degHits = findPrimerBindingSites(c, degenerate, {
      allowSingleIsolatedMismatch: false,
    });
    expect(degHits).toHaveLength(1);
    expect(degHits[0].mismatches).toBe(0);
    expect(degHits[0].start).toBe(120);
  });

  it("integrates with scanPrimerBindings via options.hybridization while excluding 5prime_only hits from PCR amplicons", () => {
    const seq = PET28A_EGFP_CONSTRUCT.sequence;
    const egfp = PET28A_EGFP_CONSTRUCT.features.find((f) => f.name === "eGFP")!;
    const { start, end } = egfp.segments[0];

    const fwdSeq = seq.slice(start, start + 20);
    const revSeq = reverseComplement(seq.slice(end - 21, end), false);
    // A forward primer that matches 20 bp at its 5' end (start + 50..70) but has a non-matching 3' end -> 5prime_only!
    const fiveOnlyFwdSeq = seq.slice(start + 50, start + 70) + "CCCCCCCCCC";

    const oligos: Primer[] = [
      makeOligo("fwd-1", "eGFP_F", fwdSeq, "productive fwd"),
      makeOligo("rev-1", "eGFP_R", revSeq, "productive rev"),
      makeOligo("five-1", "NonExt_5Only_F", fiveOnlyFwdSeq, "5-prime only"),
    ];

    // 1. Default call (no `hybridization` option) preserves legacy behavior without `bindingKind`
    const legacy = scanPrimerBindings(PET28A_EGFP_CONSTRUCT, oligos);
    expect(legacy.hits.every((h) => h.bindingKind === undefined)).toBe(true);
    expect(legacy.amplicons).toHaveLength(1);
    expect(legacy.amplicons[0].ampliconLength).toBe(end - start);

    // 2. Hybridization-enabled call delegates to findPrimerBindingSites
    const snap = scanPrimerBindings(PET28A_EGFP_CONSTRUCT, oligos, {
      polymerase: "q5",
      hybridization: {
        min3PrimeMatch: 10,
        allowSingleIsolatedMismatch: true,
        minTmC: 40,
        show5PrimeBindingSites: true,
        min5PrimeMatch: 15,
      },
    });

    const fwdHit = snap.hits.find((h) => h.oligoId === "fwd-1");
    const revHit = snap.hits.find((h) => h.oligoId === "rev-1");
    const fiveOnlyHit = snap.hits.find((h) => h.oligoId === "five-1");

    expect(fwdHit).toMatchObject({
      bindingKind: "3prime",
      strand: 1,
      start,
      threePrimeTailLength: 0,
      notes: "productive fwd",
    });
    expect(revHit).toMatchObject({
      bindingKind: "3prime",
      strand: -1,
      end,
      threePrimeTailLength: 0,
    });
    expect(fiveOnlyHit).toMatchObject({
      bindingKind: "5prime_only",
      strand: 1,
      start: start + 50,
      end: start + 70,
      tailLength: 0,
      threePrimeTailLength: 10,
    });

    // Only the productive 3prime pair produces a PCR amplicon; 5prime_only MUST NOT produce a fake amplicon!
    expect(snap.amplicons).toHaveLength(1);
    expect(snap.amplicons[0].forward.oligoId).toBe("fwd-1");
    expect(snap.amplicons[0].reverse.oligoId).toBe("rev-1");
    expect(snap.amplicons[0].ampliconLength).toBe(end - start);
  });
});
