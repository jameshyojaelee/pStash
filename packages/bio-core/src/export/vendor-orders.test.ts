import { describe, expect, it } from "vitest";
import { reverseComplement } from "../sequence/iupac";
import {
  VendorOrderError,
  checkTwistLimits,
  exportIdtEblocksPlateCsv,
  exportIdtGblocksCsv,
  exportIdtOligoOrder,
  exportIdtOpoolsCsv,
  exportTwistClonalManifestTsv,
  exportTwistFasta,
  exportTwistUploadCsv,
  formatTwistLimitsTsv,
  hasInlineOligoModification,
  matchInventory,
  normalizeVendorOligoSequence,
  oligoBaseLength,
  checkIdtLimits,
  formatIdtLimitsTsv,
  parseExperimentTable,
  safeCell,
  isUnsafeItemName,
  parseInventorySnapshot,
} from "./vendor-orders";

/** Deterministic pseudo-random DNA (no repeats long enough to trip limits). */
function dna(n: number, seed = 7): string {
  let x = seed;
  let s = "";
  for (let i = 0; i < n; i++) {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    s += "ACGT"[(x >> 16) & 3];
  }
  return s;
}
const entry = (name: string, sequence: string, extra = {}) => ({ name, sequence, ...extra });
const UMI_PRIMER = "/5Phos/ACGTTGCAAGCTTGGATCCAGTCANNNNNNNNTGCATGCCGGATATCGAATTCGACTGATC";

describe("oligo normalization", () => {
  it("keeps IDT modification codes and counts bases only", () => {
    expect(normalizeVendorOligoSequence(" /5Phos/acgtn*acgt ")).toBe("/5Phos/ACGTN*ACGT");
    expect(oligoBaseLength(UMI_PRIMER)).toBe(61);
    expect(hasInlineOligoModification("/5Phos/AC*GT/3Bio/")).toEqual(["/5Phos/", "*", "/3Bio/"]);
    expect(() => normalizeVendorOligoSequence("ACGT!")).toThrow(/Invalid base/);
    expect(() => normalizeVendorOligoSequence("ACGT/5Phos")).toThrow(/Malformed/);
  });
});

describe("IDT oligo exporters", () => {
  it("preserves UMI N and /5Phos/ verbatim, auto-selects scale, notes Ultramers", () => {
    const csv = exportIdtOligoOrder([entry("short", "ACGTACGTACGTACGT"), entry("umi", UMI_PRIMER), entry("long", dna(90))], "idt_bulk_csv");
    const rows = csv.trim().split("\n");
    expect(rows[0]).toBe("Name,Sequence,Scale,Purification");
    expect(rows[1]).toBe("short,ACGTACGTACGTACGT,25nm,STD");
    expect(rows[2]).toBe(`umi,${UMI_PRIMER},100nm,STD`);
    expect(rows[3]).toContain(",100nm,");
    const tsv = exportIdtOligoOrder([entry("umi", UMI_PRIMER)], "idt_bulk_tsv");
    expect(tsv.split("\n")[0]).toBe("Name\tSequence\tScale\tPurification");
    expect(tsv).toContain(`umi\t${UMI_PRIMER}\t100nm\tSTD`);
  });
  it("plate layout uses wells and the exact header", () => {
    const out = exportIdtOligoOrder([entry("a", dna(25)), entry("b", dna(25, 3))], "idt_plate").trim().split("\n");
    expect(out[0]).toBe("Plate,Well Position,Name,Sequence,Scale,Purification");
    expect(out[1].startsWith("Plate1,A1,a,")).toBe(true);
    expect(out[2].startsWith("Plate1,A2,b,")).toBe(true);
  });
  it("FAILS CLOSED on length, bad characters and duplicate names, listing every problem", () => {
    const run = () => exportIdtOligoOrder([entry("tiny", "ACG"), entry("huge", dna(201)), entry("bad", "ACGTXX"), entry("tiny", dna(30))], "idt_bulk_csv");
    expect(run).toThrow(VendorOrderError);
    try {
      run();
    } catch (e) {
      const issues = (e as VendorOrderError).issues.join("\n");
      expect(issues).toMatch(/tiny: 3 nt is below/);
      expect(issues).toMatch(/huge: 201 nt exceeds/);
      expect(issues).toMatch(/bad: Invalid base/);
      expect(issues).toMatch(/duplicate name "tiny"/);
    }
  });
});

describe("name hygiene (security review)", () => {
  it("rejects newline/control characters, FASTA header and formula-leading names in every exporter", () => {
    for (const bad of ["a\n>evil", "a\rb", "a\tb", "=cmd|' /C calc'!A0", "+SUM(1)", "-1", "@x", ">x"]) {
      expect(() => exportTwistUploadCsv([entry(bad, dna(300))], "gene_fragment"), JSON.stringify(bad)).toThrow(VendorOrderError);
      expect(() => exportTwistFasta([entry(bad, dna(300))], "gene_fragment")).toThrow(VendorOrderError);
      expect(() => exportIdtOligoOrder([entry(bad, dna(30))], "idt_bulk_tsv")).toThrow(VendorOrderError);
    }
  });
});

describe("formula injection in free-text cells", () => {
  it("quotes dangerous notes/vector/pool cells but not numbers", () => {
    expect(safeCell("=1+1")).toBe("'=1+1");
    expect(safeCell("-3.04")).toBe("-3.04");
    expect(safeCell("@SUM(A1)")).toBe("'@SUM(A1)");
    const { keyTsv } = exportIdtOpoolsCsv([entry("p1", dna(60), { notes: "=HYPERLINK(\"x\")" })], "pool");
    expect(keyTsv).toContain("\t'=HYPERLINK");
    expect(() => exportIdtOpoolsCsv([entry("p1", dna(60))], "=bad")).toThrow(/pool name/);
    const t = exportTwistClonalManifestTsv([entry("cg", dna(600), { vector: "+cmd", insertionSite: "GCTAGC" })]);
    expect(t).toContain("\t'+cmd\t");
  });
});

describe("quote-wrapped formula names in every TSV/CSV output", () => {
  it("neutralizes a quote-wrapped formula after a spreadsheet would strip the quotes", () => {
    expect(safeCell('"=1+1"')).toBe(`'"=1+1"`);
    expect(safeCell(' =1+1')).toBe(`' =1+1`);
    expect(safeCell("-3.04")).toBe("-3.04");
    expect(isUnsafeItemName('"=1+1"')).toBe(true);
    expect(isUnsafeItemName("fine_name")).toBe(false);
    const dq = '"=1+1"';
    expect(() => exportIdtOligoOrder([{ name: dq, sequence: dna(30, 3) }], "idt_bulk_tsv")).toThrow(VendorOrderError);
    expect(() => exportIdtOligoOrder([{ name: " =1+1", sequence: dna(30, 3) }], "idt_bulk_csv")).toThrow(VendorOrderError);
    const pool = exportIdtOpoolsCsv([{ name: "p", sequence: dna(60, 3), notes: dq }], "pool");
    expect(pool.keyTsv).toContain(`\t'${dq}`);
    expect(() => exportIdtOpoolsCsv([{ name: "p", sequence: "" }], "pool")).toThrow(/empty/i);
    expect(() => exportIdtOpoolsCsv([{ name: "p", sequence: dna(60, 3) }], dq)).toThrow(/pool name/i);
    const man = exportTwistClonalManifestTsv([{ name: "cg", sequence: dna(600, 3), vector: dq, insertionSite: "GCTAGC" }]);
    expect(man).toContain(`\t'${dq}\t`);
  });
});

describe("gBlocks / eBlocks / oPools", () => {
  it("gBlocks: exact header, accepts 125..3000, rejects outside and modified", () => {
    expect(exportIdtGblocksCsv([entry("g", dna(125))]).startsWith("Name,Sequence\ng,")).toBe(true);
    expect(() => exportIdtGblocksCsv([entry("g", dna(124))])).toThrow(/outside the IDT gBlocks range/);
    expect(() => exportIdtGblocksCsv([entry("g", dna(3001))])).toThrow(/outside/);
    expect(() => exportIdtGblocksCsv([entry("g", `/5Phos/${dna(200)}`)])).toThrow(/inline modifications/);
    expect(() => exportIdtGblocksCsv([entry("g", `${dna(200)}U`)])).toThrow(/only A, C, G, T, N/);
  });
  it("eBlocks: plate csv, 300..1500", () => {
    const out = exportIdtEblocksPlateCsv([entry("e1", dna(300)), entry("e2", dna(1500, 2))]).trim().split("\n");
    expect(out[0]).toBe("Plate,Well Position,Name,Sequence");
    expect(out[2].startsWith("Plate1,A2,e2,")).toBe(true);
    expect(() => exportIdtEblocksPlateCsv([entry("e", dna(299))])).toThrow();
    expect(() => exportIdtEblocksPlateCsv([entry("e", dna(1501))])).toThrow();
  });
  it("oPools: refuses /5Phos/ with actionable text, refuses >350 nt, writes key TSV", () => {
    expect(() => exportIdtOpoolsCsv([entry("p", `/5Phos/${dna(60)}`)], "pool")).toThrow(/T4 PNK/);
    expect(() => exportIdtOpoolsCsv([entry("p", dna(351))], "pool")).toThrow(/350 nt/);
    const { csv, keyTsv } = exportIdtOpoolsCsv([entry("p1", dna(60)), entry("p2", dna(80, 5))], "myPool");
    expect(csv.split("\n")[0]).toBe("Pool name,Sequence");
    expect(csv.split("\n")[1].startsWith("myPool,")).toBe(true);
    expect(keyTsv.split("\n")[0]).toBe("Pool name\tName\tSequence\tLength\tNotes");
    expect(keyTsv).toContain("myPool\tp2\t");
  });
});

describe("Twist exporters", () => {
  it("Name,Sequence CSV + FASTA, with exact limits", () => {
    expect(exportTwistUploadCsv([entry("f", dna(300))], "gene_fragment").startsWith("Name,Sequence\nf,")).toBe(true);
    expect(exportTwistFasta([entry("f", dna(300))], "gene_fragment").startsWith(">f\n")).toBe(true);
    expect(() => exportTwistUploadCsv([entry("f", dna(299))], "gene_fragment")).toThrow(/outside the Twist gene fragment range 300..5000/);
    expect(() => exportTwistUploadCsv([entry("f", dna(5001))], "gene_fragment")).toThrow();
    expect(exportTwistUploadCsv([entry("c", dna(7000))], "clonal_gene")).toContain("c,");
    expect(() => exportTwistUploadCsv([entry("c", dna(7001))], "clonal_gene")).toThrow();
  });
  it("rejects N, modifications, empty and duplicate names", () => {
    expect(() => exportTwistUploadCsv([entry("f", `${dna(300)}N`)], "gene_fragment")).toThrow(/only A, C, G, T/);
    expect(() => exportTwistUploadCsv([entry("f", `/5Phos/${dna(300)}`)], "gene_fragment")).toThrow();
    expect(() => exportTwistUploadCsv([entry("", dna(300))], "gene_fragment")).toThrow(/empty name/);
    expect(() => exportTwistUploadCsv([entry("d", dna(300)), entry("d", dna(300, 2))], "gene_fragment")).toThrow(/duplicate/);
  });
  it("clonal manifest reports internal site check and limits status", () => {
    const seq = dna(600);
    const tsv = exportTwistClonalManifestTsv([entry("cg", seq, { vector: "pTwist", insertionSite: "GCTAGC" })]).trim().split("\n");
    expect(tsv[0]).toBe("Name\tLength\tVector\tInsertionSite\tInternalSiteCheck\tTwistLimitsStatus");
    expect(tsv[1].split("\t").slice(0, 4)).toEqual(["cg", "600", "pTwist", "GCTAGC"]);
    expect(tsv[1].split("\t")[4]).toMatch(/no_internal_site|internal_site_x/);
  });
});

describe("Twist limits checker", () => {
  it("flags homopolymer, GC window, tandem and direct repeats; fails length", () => {
    const base = dna(400);
    expect(checkTwistLimits("ok", base).overall).toBe("PASS");
    expect(checkTwistLimits("short", dna(200)).lengthStatus).toBe("FAIL");
    const homo = checkTwistLimits("homo", `${base.slice(0, 150)}${"A".repeat(31)}${base.slice(150, 300)}`);
    expect(homo.longestHomopolymer).toBeGreaterThanOrEqual(31);
    expect(homo.homopolymerLe30).toBe("FLAG");
    expect(checkTwistLimits("warn", `${base.slice(0, 150)}${"A".repeat(15)}${base.slice(150)}`).homopolymerLt14).toBe("WARN");
    const at = checkTwistLimits("lowgc", "AT".repeat(160) + dna(100));
    expect(at.localGcStatus).toBe("FLAG");
    const tandem = checkTwistLimits("tandem", dna(150) + "ACGTTGCAAC".repeat(12) + dna(150, 9));
    expect(tandem.longestTandemRepeatNt).toBeGreaterThanOrEqual(120);
    expect(tandem.tandemRepeatLe100).toBe("FLAG");
    const unit = dna(250, 11);
    const direct = checkTwistLimits("direct", unit + dna(40, 13) + unit);
    expect(direct.longestDirectRepeatNt).toBeGreaterThanOrEqual(250);
    expect(direct.directRepeatLe200).toBe("FLAG");
    const stem = dna(120, 17);
    const inv = checkTwistLimits("inv", stem + dna(60, 19) + reverseComplement(stem));
    expect(inv.longestInvertedRepeatStemNt).toBeGreaterThanOrEqual(120);
    expect(inv.invertedRepeatLe100).toBe("FLAG");
  });
  it("TSV starts with the reference column names", () => {
    const header = formatTwistLimitsTsv([checkTwistLimits("x", dna(400))]).split("\n")[0].split("\t");
    expect(header.slice(0, 5)).toEqual(["name", "length", "avg_GC_pct", "min_window_GC_pct_50bp", "max_window_GC_pct_50bp"]);
    expect(header).toContain("inverted_repeat_le100");
  });
  it("skips unbounded exact repeat scans on oversized (>10 kb) sequences in Twist and IDT limit checks", () => {
    const huge = dna(12_000, 42);
    const twist = checkTwistLimits("huge_twist", huge, "gene_fragment");
    expect(twist.lengthStatus).toBe("FAIL");
    expect(twist.overall).toBe("FAIL");
    expect(twist.longestTandemRepeatNt).toBe(0);
    expect(twist.longestDirectRepeatNt).toBe(0);
    expect(twist.longestInvertedRepeatStemNt).toBe(0);
    expect(twist.tandemDescription).toMatch(/>10 kb/);

    const idt = checkIdtLimits("huge_idt", huge, "gblock");
    expect(idt.lengthStatus).toBe("FAIL");
    expect(idt.overall).toBe("FAIL");
    expect(idt.longestTandemRepeatNt).toBe(0);
    expect(idt.longestDirectRepeatNt).toBe(0);
    expect(idt.longestInvertedRepeatStemNt).toBe(0);
    expect(idt.notes.join(" ")).toMatch(/>10 kb/);
  });

});

describe("inventory input sheets", () => {
  it("reads an IDT bulk sheet, an IDT plate sheet, a Twist sheet and FASTA", () => {
    const bulk = parseInventorySnapshot("Name,Sequence,Scale,Purification\nolA,ACGTACGTACGTACGTAC,25nm,STD\n", "bulk.csv");
    expect(bulk).toMatchObject([{ name: "olA", sequence: "ACGTACGTACGTACGTAC", kind: "oligo", source: "bulk.csv" }]);
    const plate = parseInventorySnapshot("Plate,Well Position,Name,Sequence,Scale,Purification\nPlate1,B3,olB,GGGGAAAACCCCTTTTAC,25nm,STD\n", "plate.csv");
    expect(plate[0]).toMatchObject({ name: "olB", location: "Plate1 B3" });
    const frag = dna(400);
    const twist = parseInventorySnapshot(`Name,Sequence\nfrag1,${frag}\n`, "twist.csv");
    expect(twist[0]).toMatchObject({ name: "frag1", kind: "fragment" });
    const fa = parseInventorySnapshot(`>seqA some description\n${frag.slice(0, 200)}\n${frag.slice(200)}\n>seqB\nACGTACGTACGTACGTACGT\n`, "stock.fa");
    expect(fa.map((r) => r.name)).toEqual(["seqA", "seqB"]);
    expect(fa[0].sequence).toBe(frag);
  });
  it("ignores header-only and non-sequence cells", () => {
    expect(parseInventorySnapshot("Name,Sequence\n", "x.csv")).toEqual([]);
    expect(parseInventorySnapshot("Name,Sequence\nfoo,not a sequence!\n", "x.csv")).toEqual([]);
  });
});

describe("experiment table parser", () => {
  it("parses a TSV construct list with aliases, lists and vendor override", () => {
    const spec = parseExperimentTable(
      "construct_id\tstrategy\tbackbone\tinsert\tenzymes\tverify_enzymes\tvendor\tnotes\n" +
        "C1\trestriction_swap\tvecA\tinsA\tEcoRI+HindIII\tEcoRI;HindIII\tTwist\tfirst\n" +
        "C2\tPCR Amplicon\ttemplateB\t\t\t\t\t\n",
    );
    expect(spec.constructs).toHaveLength(2);
    expect(spec.constructs[0]).toMatchObject({ id: "C1", strategy: "restriction_swap", backbone: "vecA", insert: "insA", enzymes: ["EcoRI", "HindIII"], verifyEnzymes: ["EcoRI", "HindIII"], vendor: "twist_gene_fragments", notes: "first" });
    expect(spec.constructs[1].strategy).toBe("pcr_amplicon");
  });
  it("lists every problem: unknown strategy, vendor, column; duplicate and empty ids", () => {
    try {
      parseExperimentTable("name,strategy,vendor,bogus\nA,nope,acme,1\nA,gibson,idt_gblocks,2\n,gibson,,\n");
      throw new Error("should have thrown");
    } catch (e) {
      expect(e).toBeInstanceOf(VendorOrderError);
      const m = (e as VendorOrderError).issues.join("\n");
      expect(m).toMatch(/unknown column "bogus"/);
      expect(m).toMatch(/unknown strategy "nope"/);
      expect(m).toMatch(/empty construct_id/);
    }
    expect(() => parseExperimentTable("a,b\n1,2\n")).toThrow(/missing a construct_id/);
    expect(() => parseExperimentTable("name,strategy\n")).toThrow(/empty/);
  });
});

describe("inventory reuse-before-order", () => {
  const primersTsv =
    "pair_n\tfwd_name\tfwd_seq\trev_name\trev_seq\n" +
    `1\tPair1_F\t${UMI_PRIMER.replace("/5Phos/", "")}\tPair1_R\tCCGGATATCGTTAACGGTACCTGCAGAGCTCGAGCATGCTTAA\n`;

  it("parses paired primer rows and CSV with quoted cells", () => {
    const recs = parseInventorySnapshot(primersTsv, "primers.tsv");
    expect(recs.map((r) => r.name)).toEqual(["Pair1_F", "Pair1_R"]);
    const csv = parseInventorySnapshot('Name,Sequence,Location\n"Odd, name",ACGTACGTACGTAC,Box 3\n', "freezer");
    expect(csv).toHaveLength(1);
    expect(csv[0]).toMatchObject({ name: "Odd, name", location: "Box 3", source: "freezer" });
  });

  it("de-duplicates in batch (incl. reverse complement and circular rotation) and keeps every usedIn", () => {
    const frag = dna(400);
    const plasmid = dna(500, 4);
    const items = matchInventory(
      [
        { name: "f1", sequence: frag, kind: "fragment", usedIn: ["C1"] },
        { name: "f1_rc", sequence: reverseComplement(frag), kind: "fragment", usedIn: ["C2"] },
        { name: "p1", sequence: plasmid, kind: "construct", topology: "circular", usedIn: ["C3"] },
        { name: "p1_rot", sequence: plasmid.slice(120) + plasmid.slice(0, 120), kind: "construct", topology: "circular", usedIn: ["C4"] },
        { name: "o1", sequence: "ACGTACGTACGTACGTAC", kind: "oligo", usedIn: ["C1"] },
        { name: "o1_rc", sequence: reverseComplement("ACGTACGTACGTACGTAC"), kind: "oligo", usedIn: ["C5"] },
      ],
      [],
    );
    expect(items).toHaveLength(4); // oligo and its reverse complement are different physical oligos
    const f = items.find((i) => i.name === "f1")!;
    expect(f.aliases).toEqual(["f1_rc"]);
    expect(f.usedIn).toEqual(["C1", "C2"]);
    expect(items.find((i) => i.name === "p1")!.usedIn).toEqual(["C3", "C4"]);
  });

  it("canonicalizes large circular constructs in O(N) across rotation and strand", () => {
    const bigPlasmid = `${dna(12_345, 31)}GCTAGCATGCAT${dna(12_643, 37)}`;
    const rotated = bigPlasmid.slice(7_777) + bigPlasmid.slice(0, 7_777);
    const rcRotated = reverseComplement(bigPlasmid.slice(19_000) + bigPlasmid.slice(0, 19_000));
    const items = matchInventory(
      [
        { name: "big_a", sequence: bigPlasmid, kind: "construct", topology: "circular", usedIn: ["C1"] },
        { name: "big_b", sequence: rotated, kind: "construct", topology: "circular", usedIn: ["C2"] },
        { name: "big_c", sequence: rcRotated, kind: "construct", topology: "circular", usedIn: ["C3"] },
      ],
      [],
    );
    expect(items).toHaveLength(1);
    expect(items[0].usedIn).toEqual(["C1", "C2", "C3"]);
  });

  it("marks HAVE_IT with source/location/mode and leaves the rest as ORDER", () => {
    const inv = parseInventorySnapshot(primersTsv, "primers.tsv");
    const frag = dna(350);
    const plasmid = dna(450, 6);
    const items = matchInventory(
      [
        { name: "rt", sequence: UMI_PRIMER.replace("/5Phos/", ""), kind: "oligo", usedIn: ["C1"] },
        { name: "fwd_with_mod", sequence: `/5Phos/${UMI_PRIMER.replace("/5Phos/", "")}`, kind: "oligo", usedIn: ["C1"] },
        { name: "frag", sequence: reverseComplement(frag), kind: "fragment", usedIn: ["C2"] },
        { name: "plasmid", sequence: plasmid.slice(77) + plasmid.slice(0, 77), kind: "construct", topology: "circular", usedIn: ["C3"] },
        { name: "new", sequence: dna(40, 99), kind: "oligo", usedIn: ["C4"] },
      ],
      [
        ...inv,
        { id: "vault:frag", name: "frag-in-vault", sequence: frag, kind: "fragment", source: "vault" },
        { id: "vault:plasmid", name: "plasmid-in-vault", sequence: plasmid, kind: "construct", source: "vault", topology: "circular" },
      ],
    );
    const by = Object.fromEntries(items.map((i) => [i.name, i]));
    expect(by.rt).toMatchObject({ status: "HAVE_IT", matchedSource: "primers.tsv", matchMode: "exact", matchedName: "Pair1_F" });
    expect(by.fwd_with_mod.status).toBe("ORDER"); // a phosphorylated oligo is not the unphosphorylated one on the shelf
    expect(by.frag).toMatchObject({ status: "HAVE_IT", matchMode: "reverse_complement", matchedSource: "vault" });
    expect(by.plasmid).toMatchObject({ status: "HAVE_IT", matchMode: "circular_rotation" });
    expect(by.new.status).toBe("ORDER");
  });
});

describe("checkIdtLimits (offline published-guideline check)", () => {
  const balanced = (n: number, seed: number) => dna(n, seed);
  it("passes an ordinary gBlock and labels the check as offline", () => {
    const r = checkIdtLimits("g1", balanced(400, 3), "gblock");
    expect(r.basis).toBe("offline_published_guidelines");
    expect(r.length).toBe(400);
    expect(r.lengthStatus).toBe("PASS");
    expect(["PASS", "FLAG"]).toContain(r.overall);
    expect(formatIdtLimitsTsv([r]).split("\n")[0].split("\t")).toContain("basis");
  });
  it("applies the published length ranges per kind", () => {
    expect(checkIdtLimits("a", balanced(124, 1), "gblock").lengthStatus).toBe("FAIL");
    expect(checkIdtLimits("a", balanced(125, 1), "gblock").lengthStatus).toBe("PASS");
    expect(checkIdtLimits("a", balanced(999, 1), "gblock_hifi").lengthStatus).toBe("FAIL");
    expect(checkIdtLimits("a", balanced(1000, 1), "gblock_hifi").lengthStatus).toBe("PASS");
    expect(checkIdtLimits("a", balanced(299, 1), "eblock").lengthStatus).toBe("FAIL");
    expect(checkIdtLimits("a", balanced(1501, 1), "eblock").lengthStatus).toBe("FAIL");
    expect(checkIdtLimits("a", balanced(351, 1), "opool").overall).toBe("FAIL");
    expect(checkIdtLimits("a", balanced(350, 1), "opool").overall).not.toBe("FAIL");
    expect(checkIdtLimits("a", balanced(201, 1), "oligo").lengthStatus).toBe("FAIL");
  });
  it("classes oligos as standard or Ultramer and reports Tm and dimer dG", () => {
    expect(checkIdtLimits("o", balanced(60, 2), "oligo").oligoClass).toBe("standard");
    const u = checkIdtLimits("o", balanced(61, 2), "oligo");
    expect(u.oligoClass).toBe("ultramer");
    expect(typeof u.tmC).toBe("number");
    expect(typeof u.selfDimerDg).toBe("number");
  });
  it("fails oPools with inline modifications, notes them on oligos, rejects them in blocks", () => {
    const m = `/5Phos/${balanced(40, 4)}`;
    expect(checkIdtLimits("p", m, "opool").overall).toBe("FAIL");
    expect(checkIdtLimits("p", m, "opool").notes.join(" ")).toMatch(/T4 PNK/);
    const o = checkIdtLimits("p", m, "oligo");
    expect(o.overall).not.toBe("FAIL");
    expect(o.inlineModifications).toEqual(["/5Phos/"]);
    expect(checkIdtLimits("p", `${m}${balanced(200, 5)}`, "gblock").overall).toBe("FAIL");
  });
  it("flags GC and homopolymer guidelines", () => {
    const at = checkIdtLimits("h", `${balanced(200, 6)}AAAAAAAAAA${balanced(200, 7)}`, "gblock");
    expect(at.longestAtHomopolymer).toBeGreaterThanOrEqual(10);
    expect(at.atHomopolymerStatus).toBe("FLAG");
    expect(at.overall).toBe("FLAG");
    const gc = checkIdtLimits("h", `${balanced(200, 6)}GGGGGG${balanced(200, 7)}`, "gblock");
    expect(gc.gcHomopolymerStatus).toBe("FLAG");
    const highGc = checkIdtLimits("h", "GC".repeat(150), "gblock");
    expect(highGc.avgGcStatus).toBe("FLAG");
    expect(checkIdtLimits("h", `${balanced(200, 6)}CAAAAAAAAAC${balanced(200, 7)}`, "gblock").atHomopolymerStatus).toBe("PASS");
  });
  it("refuses unreadable input and unknown kinds", () => {
    expect(() => checkIdtLimits("x", "not dna!", "gblock")).toThrow(VendorOrderError);
    expect(() => checkIdtLimits("x", balanced(200, 1), "bogus" as never)).toThrow(/unknown kind/);
    expect(checkIdtLimits("x", `${balanced(100, 1)}${"N".repeat(40)}${balanced(100, 2)}`, "gblock").overall).toBe("FAIL");
  });
});

describe("generic paired-primer columns and table aliases", () => {
  it("reads paired primer sheets by header pattern (role token + name/sequence columns)", () => {
    const tsv =
      "pair\tnew_name_rt\trt_primer_5to3\tnew_name_fwd\tfwd_primer_5to3\tnotes\n" +
      "1\tPairA_RT\tACGTACGTACGTACGTACGTAA\tPairA_F\tTTGGCCAATTGGCCAATTGGCC\tx\n";
    const recs = parseInventorySnapshot(tsv, "pairs.tsv");
    expect(recs.map((r) => [r.name, r.sequence])).toEqual([
      ["PairA_RT", "ACGTACGTACGTACGTACGTAA"],
      ["PairA_F", "TTGGCCAATTGGCCAATTGGCC"],
    ]);
    const csv = "Forward Name,Forward Primer Sequence,Reverse Name,Reverse Primer Sequence\nF1,ACGTTGCAACGTTGCAACGT,R1,TTGCAATTGCAATTGCAAGG\n";
    expect(parseInventorySnapshot(csv, "p.csv").map((r) => r.name)).toEqual(["F1", "R1"]);
    // a plain notes column that merely mentions a role word is not a sequence column
    expect(parseInventorySnapshot("name,sequence,reverse_notes\nx,ACGTACGTACGTACGTACGT,hello\n", "n.csv")).toHaveLength(1);
  });
  it("accepts vendor-format aliases, insert_name and an insert range in the construct table", () => {
    const spec = parseExperimentTable(
      "construct_id,strategy,backbone,insert,insert_name,vendor\n" +
        "A,direct_fragment,,ACGT,mine,twist_gene_fragments_csv\nB,gibson,v,x,,idt_gblocks_csv\nC,pcr_amplicon,v,500-1100,,idt_bulk_csv\nD,clonal_gene,,ACGT,,twist_clonal_genes_csv\n",
    );
    expect(spec.constructs.map((c) => c.vendor)).toEqual(["twist_gene_fragments", "idt_gblocks", "idt_oligos", "twist_clonal_genes"]);
    expect(spec.constructs[0].insertName).toBe("mine");
    expect(spec.constructs[2].insert).toBe("500-1100");
    expect(parseExperimentTable("name,strategy,vendor\nZ,gibson,idt_eblocks_plate\nY,gibson,idt_opools_csv\n").constructs.map((c) => c.vendor)).toEqual(["idt_eblocks", "idt_opools"]);
  });
});
