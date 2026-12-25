import { describe, expect, it } from "vitest";
import { PUC19_CONSTRUCT, createBaseConstruct } from "@pstash/bio-core";
import { searchConstructMatches } from "./find-matches";

describe("find-matches", () => {
  it("supports single-bp goto and clamped range goto in all modes", () => {
    const single = searchConstructMatches(PUC19_CONSTRUCT, [], "1420", "dna", true, true);
    expect(single).toEqual([
      {
        start: 1419,
        end: 1420,
        wrapsOrigin: false,
        label: "bp 1420",
      },
    ]);

    const clamped = searchConstructMatches(
      PUC19_CONSTRUCT,
      [],
      "999999",
      "feature",
      true,
      true,
    );
    expect(clamped[0]).toMatchObject({
      start: PUC19_CONSTRUCT.sequence.length - 1,
      end: PUC19_CONSTRUCT.sequence.length,
    });

    const range = searchConstructMatches(
      PUC19_CONSTRUCT,
      [],
      "2500..120",
      "dna",
      true,
      true,
    );
    expect(range[0]).toMatchObject({
      start: 2499,
      end: 120,
      wrapsOrigin: true,
      label: "bp 2500..120",
    });
  });

  it("finds circular wrap-around motifs, IUPAC patterns, and RC matches", () => {
    const construct = createBaseConstruct({
      id: "circ-find",
      name: "CircFind",
      sequence: "CGTACCCCCCCCCCGGGAATT", // wraps AATT + CGTA -> AATTCGTA
      topology: "circular",
      moleculeType: "dsDNA",
    });

    const wrapHits = searchConstructMatches(construct, [], "AATTCGTA", "dna", false, true);
    expect(wrapHits).toHaveLength(1);
    expect(wrapHits[0]).toMatchObject({
      start: 17,
      end: 4,
      wrapsOrigin: true,
    });

    const iupacHits = searchConstructMatches(construct, [], "GGRRWW", "dna", true, true);
    expect(iupacHits.length).toBeGreaterThanOrEqual(1);
  });

  it("supports 1-2 mismatch DNA search while enforcing short-query and literal guards", () => {
    const construct = createBaseConstruct({
      id: "mm-find",
      name: "MmFind",
      // GAATTC exact at 4..10; GAGTTC (1 mm from GAATTC) at 16..22; reverse GACGTC (1 mm from GAATTC RC) at 28..34
      sequence: "TTTTGAATTCAAAAAAGAGTTCAAAAAAGACGTCAAAA",
      topology: "linear",
      moleculeType: "dsDNA",
    });

    const exact = searchConstructMatches(construct, [], "GAATTC", "dna", true, true, 0);
    expect(exact).toHaveLength(1);

    const oneMm = searchConstructMatches(construct, [], "GAATTC", "dna", false, true, 1);
    expect(oneMm.map((h) => h.start)).toEqual([4, 16]);
    expect(oneMm[1].label).toContain("(1 mm)");

    // Short query (<4 bp) and query <= maxMismatches return empty cleanly
    expect(searchConstructMatches(construct, [], "GAA", "dna", true, true, 1)).toEqual([]);
    expect(searchConstructMatches(construct, [], "GAAT", "dna", true, true, 3).length).toBeGreaterThan(0);
    expect(searchConstructMatches(construct, [], "GAA", "dna", true, true, 3)).toEqual([]);

    const twoMm = searchConstructMatches(construct, [], "GAGTTCAAAA", "dna", false, true, 2);
    expect(twoMm.map((h) => h.start)).toEqual([4, 16, 28]);

    // Disabling IUPAC with ambiguity letters + mismatches returns []
    expect(searchConstructMatches(construct, [], "GAAWTC", "dna", true, false, 1)).toEqual([]);
  });

  it("finds circular origin-spanning peptides in protein mode across forward and reverse frames", () => {
    // GGCGAG (GE) at bases 24..30 + ATGGTG (MV) at bases 0..6 => GEMV wrapping across origin 0!
    const pepConstruct = createBaseConstruct({
      id: "circ-pep",
      name: "CircPep",
      sequence: "ATGGTG" + "CCCCCCCCCCCCCCCCCC" + "GGCGAG",
      topology: "circular",
      moleculeType: "dsDNA",
    });

    const fwdWrap = searchConstructMatches(pepConstruct, [], "GEMV", "protein", false, false, 0);
    expect(fwdWrap).toHaveLength(1);
    expect(fwdWrap[0]).toMatchObject({
      start: 24,
      end: 6,
      wrapsOrigin: true,
      label: "Frame +1",
    });

    // Reverse-strand origin-spanning peptide: RC of GGCGAG (24..30) + ATGGTG (0..6) is CACCAT + CTCGCC => HHLA
    expect(searchConstructMatches(pepConstruct, [], "HHLA", "protein", false, false, 0)).toEqual([]);
    const revWrap = searchConstructMatches(pepConstruct, [], "HHLA", "protein", true, false, 0);
    expect(revWrap).toHaveLength(1);
    expect(revWrap[0]).toMatchObject({
      start: 24,
      end: 6,
      wrapsOrigin: true,
      label: "Frame -1",
    });

    // Linear construct with same sequence must NOT wrap origin
    const linPep = { ...pepConstruct, topology: "linear" as const };
    expect(searchConstructMatches(linPep, [], "GEMV", "protein", true, false, 0)).toEqual([]);
  });
});
