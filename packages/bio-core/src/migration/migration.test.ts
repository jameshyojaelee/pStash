import { deflateRawSync, gzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import {
  PET28A_EGFP_CONSTRUCT,
  PUC19_CONSTRUCT,
} from "../fixtures/starter-plasmids";
import {
  crc32,
  encodeUtf8,
  parseFastq,
  writeGenBank,
  writeSnapGene,
  writeSnapGeneFtrs,
} from "../parsers/index";
import {
  createEmptyVaultState,
  createZipArchive,
  detectMigrationSource,
  htmlToMarkdown,
  inflateRaw,
  KnownAppPaths,
  mergeMigrationBundle,
  migrateFromFiles,
  parseIni,
  parseXmlPlist,
  readZipEntries,
  type MigrationFileEntry,
} from "./index";

describe("Migration archive & config utilities", () => {
  it("creates and reads ZIP archives in pure TypeScript (both stored method 0 and deflated method 8 + gzipped FASTQ)", () => {
    const zip = createZipArchive([
      { path: "folder/hello.txt", data: "Hello pStash!" },
      { path: "nested/data.bin", data: new Uint8Array([1, 2, 3, 4, 255]) },
    ]);
    const entries = readZipEntries(zip);
    expect(entries).toHaveLength(2);
    expect(entries[0].path).toBe("folder/hello.txt");
    expect(new TextDecoder().decode(entries[0].data)).toBe("Hello pStash!");
    expect(Array.from(entries[1].data)).toEqual([1, 2, 3, 4, 255]);

    // Verify pure-TS RFC 1951 Inflate on real zlib dynamic Huffman deflate stream (pUC19 GenBank!)
    const gbText = writeGenBank(PUC19_CONSTRUCT);
    const gbBytes = encodeUtf8(gbText);
    const deflated = new Uint8Array(deflateRawSync(gbBytes));
    const inflated = inflateRaw(deflated);
    expect(new TextDecoder().decode(inflated)).toBe(gbText);

    // Build a real method-8 deflated ZIP entry and decode with readZipEntries
    const nameBytes = encodeUtf8("pUC19.gb");
    const checksum = crc32(gbBytes);
    const lh = new Uint8Array(30 + nameBytes.length);
    const lhv = new DataView(lh.buffer);
    lhv.setUint32(0, 0x04034b50, true);
    lhv.setUint16(4, 20, true);
    lhv.setUint16(8, 8, true); // method 8 = Deflate!
    lhv.setUint32(14, checksum, true);
    lhv.setUint32(18, deflated.length, true);
    lhv.setUint32(22, gbBytes.length, true);
    lhv.setUint16(26, nameBytes.length, true);
    lh.set(nameBytes, 30);

    const deflatedZip = new Uint8Array(lh.length + deflated.length);
    deflatedZip.set(lh, 0);
    deflatedZip.set(deflated, lh.length);
    const deflatedEntries = readZipEntries(deflatedZip);
    expect(deflatedEntries).toHaveLength(1);
    expect(new TextDecoder().decode(deflatedEntries[0].data)).toBe(gbText);

    // Verify gunzip inside parseFastq on real gzipped FASTQ
    const gzFastq = new Uint8Array(
      gzipSync(encodeUtf8("@ont_read_1\nACGTACGTACGT\n+\nIIIIIIIIIIII\n"))
    );
    const reads = parseFastq(gzFastq);
    expect(reads).toHaveLength(1);
    expect(reads[0].id).toBe("ont_read_1");
    expect(reads[0].sequence).toBe("ACGTACGTACGT");
  });

  it("parses SnapGene.ini and macOS XML .plist configuration files", () => {
    const ini = parseIni(`
[EnzymeSets]
Lab%20Freezer = EcoRI, BamHI, BsaI-HFv2, FakeEnz99

[Preferences]
PreferredSuppliers = NEB, Thermo Fisher
UniqueCuttersOnly = true
ShowDamMethylation = 1
DefaultGeneticCode = 11

[Colors]
promoter = #F59E0B
CDS = #6366F1
`);
    expect(ini["EnzymeSets"]["Lab Freezer"]).toContain("EcoRI");
    expect(ini["Preferences"]["UniqueCuttersOnly"]).toBe("true");
    expect(ini["Colors"]["promoter"]).toBe("#F59E0B");

    const plist = parseXmlPlist(`<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>DefaultEnzymeSet</key>
  <string>Lab Freezer</string>
  <key>UniqueCuttersOnly</key>
  <true/>
  <key>MinRecognitionLength</key>
  <integer>6</integer>
  <key>PreferredSuppliers</key>
  <array>
    <string>NEB</string>
    <string>Promega</string>
  </array>
</dict>
</plist>`);
    expect(plist.DefaultEnzymeSet).toBe("Lab Freezer");
    expect(plist.UniqueCuttersOnly).toBe(true);
    expect(plist.MinRecognitionLength).toBe(6);
    expect(plist.PreferredSuppliers).toEqual(["NEB", "Promega"]);

    // Prototype pollution attempts in INI and XML plist must be blocked cleanly
    const pollutedIni = parseIni(
      "[__proto__]\npollutedIni = yes\n[Safe]\n__proto__ = bad\nconstructor = bad\n%5F%5Fproto%5F%5F = encodedBad\n%5F%5Fproto%5F%5F/nested = slashBad\nvalid = ok\n"
    );
    expect((({} as Record<string, unknown>).pollutedIni)).toBeUndefined();
    expect(pollutedIni["Safe"]?.["valid"]).toBe("ok");
    expect(Object.getPrototypeOf(pollutedIni)).toBeNull();

    const pollutedPlist = parseXmlPlist(
      `<plist><dict><key>__proto__</key><dict><key>pollutedPlist</key><true/></dict><key>constructor</key><string>bad</string><key>safeKey</key><string>ok</string></dict></plist>`
    );
    expect((({} as Record<string, unknown>).pollutedPlist)).toBeUndefined();
    expect(pollutedPlist.safeKey).toBe("ok");
    expect(Object.getPrototypeOf(pollutedPlist)).toBeNull();
  });

  it("converts Benchling HTML notebook entries into clean Markdown", () => {
    const md = htmlToMarkdown(`
<html><body>
  <h1>Gibson Assembly Protocol</h1>
  <p>Amplified <strong>eGFP</strong> from <a href="https://benchling.com/seq_123">pET28a-eGFP</a> and cloned into pUC19.</p>
  <ul><li>Digest with EcoRI</li><li>Incubate 50C 15 min</li></ul>
  <table><tr><th>Part</th><th>Conc</th></tr><tr><td>Insert</td><td>50 ng/uL</td></tr></table>
</body></html>`);
    expect(md).toContain("# Gibson Assembly Protocol");
    expect(md).toContain("**eGFP**");
    expect(md).toContain("- Digest with EcoRI");
    expect(md).toContain("| Part | Conc |");
  });

  it("exposes KnownAppPaths for macOS, Windows, and Linux across SnapGene, ApE, and Geneious", () => {
    expect(KnownAppPaths.snapgene.darwin.some((p) => p.path.includes("customCommonFeatures.ftrs"))).toBe(true);
    expect(KnownAppPaths.snapgene.win32.length).toBeGreaterThan(0);
    expect(KnownAppPaths.snapgene.linux.length).toBeGreaterThan(0);
    expect(KnownAppPaths.ape.darwin.length).toBeGreaterThan(0);
    expect(KnownAppPaths.geneious.darwin.length).toBeGreaterThan(0);
  });
});

describe("SnapGene full migration", () => {
  it("migrates customCommonFeatures.ftrs, SnapGene.ini, enzyme set .txt, .dna collection, and primer CSV", () => {
    const ftrsBytes = writeSnapGeneFtrs([
      {
        name: "EF1a-short",
        type: "promoter",
        sequence: "GGCTCCGGTGCCCGTCAGTGGGCAGAGCGCACATCGCCCACAGTCCCCGAGAAGTTGGGG",
        color: "#F59E0B",
      },
      {
        name: "GS-linker",
        type: "linker",
        sequence: "GGTGGAGGCGGTTCAGGCGGAGGTGGCTCT",
        color: "#94A3B8",
      },
    ]);

    const iniText = `[EnzymeSets]
Golden Gate = BsaI-HFv2, BsmBI-v2, BbsI
[Preferences]
PreferredSuppliers = NEB, Thermo
UniqueCuttersOnly = true
ShowDamMethylation = true
ShowDcmMethylation = true
DefaultGeneticCode = 11
[Colors]
promoter = #FFAA00
`;
    const enzTxt = `# Lab NEB 6-cutters\nEcoRI\nBamHI\nHindIII\nNotI\nUnknownCustomEnz\n`;
    const primerCsv = `Name,Sequence,Tm,Notes\nSeq_F,TAATACGACTCACTATAGGG,55.0,T7 fwd\nSeq_R,GCTAGTTATTGCTCAGCGG,57.4,T7 rev\n`;

    const files: MigrationFileEntry[] = [
      { relativePath: "customCommonFeatures.ftrs", bytes: ftrsBytes },
      { relativePath: "SnapGene.ini", bytes: encodeUtf8(iniText) },
      { relativePath: "Lab_NEB_Enzymes.txt", bytes: encodeUtf8(enzTxt) },
      { relativePath: "DNA Files/Vectors/pUC19.dna", bytes: writeSnapGene(PUC19_CONSTRUCT) },
      { relativePath: "DNA Files/Expression/pET28a-eGFP.dna", bytes: writeSnapGene(PET28A_EGFP_CONSTRUCT) },
      { relativePath: "primers.csv", bytes: encodeUtf8(primerCsv) },
    ];

    expect(detectMigrationSource(files)).toBe("snapgene");
    const bundle = migrateFromFiles(files, { source: "auto", extractEmbeddedPrimers: true });

    expect(bundle.source).toBe("snapgene");
    expect(bundle.constructs).toHaveLength(2);
    expect(bundle.constructs[0].folder).toBe("Vectors");
    expect(bundle.constructs[1].folder).toBe("Expression");
    expect(bundle.customFeatures).toHaveLength(2);
    expect(bundle.customFeatures[0].name).toBe("EF1a-short");

    expect(bundle.enzymeSets).toHaveLength(2);
    const ggSet = bundle.enzymeSets.find((s) => s.name === "Golden Gate");
    expect(ggSet?.enzymes).toEqual(["BsaI", "BsmBI", "BbsI"]);

    const txtSet = bundle.enzymeSets.find((s) => s.name === "Lab NEB Enzymes");
    expect(txtSet?.enzymes).toEqual(["EcoRI", "BamHI", "HindIII", "NotI"]);
    expect(txtSet?.unresolvedEnzymes).toEqual(["UnknownCustomEnz"]);
    expect(bundle.diagnostics.some((d) => d.code === "UNRESOLVED_ENZYMES")).toBe(true);

    expect(bundle.preferences?.preferredSuppliers).toEqual(["NEB", "Thermo"]);
    expect(bundle.preferences?.uniqueCuttersOnly).toBe(true);
    expect(bundle.preferences?.showDamMethylation).toBe(true);
    expect(bundle.preferences?.defaultGeneticCode).toBe(11);
    expect(bundle.preferences?.featureTypeColors?.promoter).toBe("#FFAA00");

    // 2 from primers.csv + 2 from pUC19 + 2 from pET28a-eGFP
    expect(bundle.oligos.length).toBeGreaterThanOrEqual(6);
  });
});

describe("Benchling ZIP full migration", () => {
  it("extracts nested .gb constructs, Feature Library CSV, Oligos CSV, Registry CSV cross-join, CRISPR CSV, and HTML ELN note with [[@Construct]] wiki-links", () => {
    const featureLibCsv = `Name,Type,Match Type,Pattern,Color,Description
mScarlet3,reporter,DNA,ATGGTGAGCAAGGGCGAGGCCGTGATCAAGGAGTTCATGCGCTTCAAG,#EF4444,Bright red FP
NLS_SV40,tag,Protein,PKKKRKV,#14B8A6,Nuclear localization signal
`;
    const oligosCsv = `Name,Bases,Melting Temp,Entity ID,Box,Position,Notes
oHL001_pUC_F,GTAAAACGACGGCCAGT,56.5,OLI001,Box A,A1,Sequencing fwd
oHL002_eGFP_R,TTACTTGTACAGCTCGTCCAT,58.1,OLI002,Box A,A2,eGFP rev
`;
    const registryCsv = `Entity ID,Name,Resistance,Strain,Box Location,Sequence Verified
seq_abc123,pUC19,Ampicillin,DH5alpha,Freezer -20 B3,verified
seq_def456,pET28a-eGFP,Kanamycin,BL21(DE3),Freezer -20 B4,verified
`;
    const crisprCsv = `Name,Construct,Spacer,PAM,Strand,Position,On-Target Score,Off-Target Score
sg_eGFP_1,pET28a-eGFP,GGGCACGGGCAGCTTGCCGG,TGG,+,5200,78.5,96.2
`;
    const elnHtml = `<!DOCTYPE html>
<html><head><title>2026-01-15 eGFP Subcloning</title></head>
<body>
  <h1>2026-01-15 eGFP Subcloning</h1>
  <p>Cloned insert from pET28a-eGFP into backbone pUC19 using EcoRI/BamHI.</p>
</body></html>`;

    const benchlingZip = createZipArchive([
      { path: "CloningProject/Vectors/pUC19.gb", data: writeGenBank(PUC19_CONSTRUCT) },
      { path: "CloningProject/Expression/pET28a-eGFP.gb", data: writeGenBank(PET28A_EGFP_CONSTRUCT) },
      { path: "FeatureLibrary.csv", data: featureLibCsv },
      { path: "Oligos.csv", data: oligosCsv },
      { path: "PlasmidRegistry.csv", data: registryCsv },
      { path: "CRISPR_Guides.csv", data: crisprCsv },
      { path: "Notebook/2026-01-15_Subcloning.html", data: elnHtml },
      { path: "Notebook/gel.png", data: new Uint8Array([0x89, 0x50, 0x4e, 0x47]) },
    ]);

    const files: MigrationFileEntry[] = [
      { relativePath: "benchling-export-2026.zip", bytes: benchlingZip },
    ];

    expect(detectMigrationSource(files)).toBe("benchling");
    const bundle = migrateFromFiles(files, { source: "auto" });

    expect(bundle.source).toBe("benchling");
    expect(bundle.constructs).toHaveLength(2);
    expect(bundle.constructs[0].folder).toBe("CloningProject/Vectors");

    // Cross-joined registry metadata
    const puc = bundle.constructs.find((c) => c.construct.name === "pUC19")!.construct;
    expect(puc.metadata.inventory?.boxLocation).toBe("Freezer -20 B3");
    expect(puc.metadata.inventory?.strain).toBe("DH5alpha");
    expect(puc.metadata.inventory?.resistance).toEqual(["Ampicillin"]);

    expect(bundle.customFeatures).toHaveLength(2);
    expect(bundle.customFeatures[1].moleculeType).toBe("protein");

    expect(bundle.oligos).toHaveLength(2);
    expect(bundle.oligos[0].boxLocation).toBe("Box A A1");
    expect(bundle.oligos[0].registryId).toBe("OLI001");

    expect(bundle.crisprGuides).toHaveLength(1);
    expect(bundle.crisprGuides[0].constructName).toBe("pET28a-eGFP");
    expect(bundle.crisprGuides[0].guide.spacer).toBe("GGGCACGGGCAGCTTGCCGG");

    expect(bundle.labNotes).toHaveLength(1);
    expect(bundle.labNotes[0].markdown).toContain("[[@pET28a-eGFP]]");
    expect(bundle.labNotes[0].markdown).toContain("[[@pUC19]]");
    expect(bundle.labNotes[0].linkedConstructNames).toEqual(
      expect.arrayContaining(["pET28a-eGFP", "pUC19"])
    );
    expect(bundle.labNotes[0].attachments).toHaveLength(1);
    expect(bundle.labNotes[0].attachments[0].filename).toBe("gel.png");
  });
});

describe("ApE and Geneious migrations", () => {
  it("migrates ApE Default_Features.txt (with Tk colors), Default_Enzymes.txt, and .ape plasmids", () => {
    const apeFeatures = `# ApE Default Features
T7_Promoter\tTAATACGACTCACTATAGGG\tpromoter\tLightBlue\tpink\t0
AmpR_short\tCDS\tPaleGreen\tcyan\tATGAGTATTCAACATTTCCGTGTCGCCCTTATTCCCTTTTTT
`;
    const apeEnzymes = `[Lab 6-Cutters]
EcoRI\tG^AATTC
BamHI\tG^GATCC
HindIII\tA^AGCTT
GoldenGate\tBsaI,BsmBI,BbsI
`;
    const apePrimers = `M13F\tGTAAAACGACGGCCAGT\tStandard sequencing\n`;

    const files: MigrationFileEntry[] = [
      { relativePath: "ApE/Default_Features.txt", bytes: encodeUtf8(apeFeatures) },
      { relativePath: "ApE/Default_Enzymes.txt", bytes: encodeUtf8(apeEnzymes) },
      { relativePath: "ApE/primers.txt", bytes: encodeUtf8(apePrimers) },
      { relativePath: "Plasmids/pUC19.ape", bytes: encodeUtf8(writeGenBank(PUC19_CONSTRUCT, { apeColors: true })) },
    ];

    expect(detectMigrationSource(files)).toBe("ape");
    const bundle = migrateFromFiles(files, { source: "auto" });

    expect(bundle.source).toBe("ape");
    expect(bundle.constructs).toHaveLength(1);
    expect(bundle.customFeatures).toHaveLength(2);
    expect(bundle.customFeatures[0].color).toBe("#ADD8E6"); // LightBlue -> hex
    expect(bundle.customFeatures[1].name).toBe("AmpR_short"); // alternate column layout sniffed!
    expect(bundle.customFeatures[1].color).toBe("#98FB98"); // PaleGreen -> hex

    expect(bundle.enzymeSets).toHaveLength(2);
    expect(bundle.enzymeSets.find((e) => e.name === "Lab 6-Cutters")?.enzymes).toEqual([
      "EcoRI",
      "BamHI",
      "HindIII",
    ]);
    expect(bundle.enzymeSets.find((e) => e.name === "GoldenGate")?.enzymes).toEqual([
      "BsaI",
      "BsmBI",
      "BbsI",
    ]);
    expect(bundle.oligos).toHaveLength(1);
  });

  it("migrates Geneious .geneious archives and primer CSV tables", () => {
    const plasmidXml = `<?xml version="1.0" encoding="UTF-8"?>
<geneiousDocument>
  <name>pGen_Vector</name>
  <isCircular>true</isCircular>
  <charSequence>ATGCGATCGATCGATCGATCGATCGATCGATCGATCGATCG</charSequence>
  <sequenceAnnotations>
    <annotation>
      <name>Insert</name>
      <type>CDS</type>
      <intervals><interval><minimumIndex>1</minimumIndex><maximumIndex>30</maximumIndex><direction>leftToRight</direction></interval></intervals>
    </annotation>
  </sequenceAnnotations>
</geneiousDocument>`;
    const oligoXml = `<?xml version="1.0" encoding="UTF-8"?>
<OligoSequenceDocument>
  <name>Gen_Oligo_1</name>
  <isCircular>false</isCircular>
  <charSequence>ATGCGATCGATCGATCGATC</charSequence>
</OligoSequenceDocument>`;

    const genArchive = createZipArchive([
      { path: "Cloning/pGen_Vector.geneious", data: plasmidXml },
      { path: "Primers/Gen_Oligo_1.geneious", data: oligoXml },
    ]);
    const csvPrimers = `Name,Sequence,Tm\nGen_CSV_F,GCTAGCTAGCTAGCTAGCTA,60.2\n`;

    const files: MigrationFileEntry[] = [
      { relativePath: "Project.geneious", bytes: genArchive },
      { relativePath: "primers.csv", bytes: encodeUtf8(csvPrimers) },
    ];

    expect(detectMigrationSource(files)).toBe("geneious");
    const bundle = migrateFromFiles(files, { source: "auto" });

    expect(bundle.source).toBe("geneious");
    expect(bundle.constructs).toHaveLength(1);
    expect(bundle.constructs[0].folder).toBe("Cloning");
    expect(bundle.oligos).toHaveLength(2);
    expect(bundle.oligos.map((o) => o.name)).toEqual(
      expect.arrayContaining(["Gen_Oligo_1", "Gen_CSV_F"])
    );
  });
});

describe("Idempotent mergeMigrationBundle (skip, rename, overwrite, dryRun)", () => {
  it("handles first import, idempotent skip, rename, overwrite, and dry-run cleanly", () => {
    const bundle = migrateFromFiles(
      [
        { relativePath: "pUC19.dna", bytes: writeSnapGene(PUC19_CONSTRUCT) },
        {
          relativePath: "customCommonFeatures.ftrs",
          bytes: writeSnapGeneFtrs([
            { name: "T7", type: "promoter", sequence: "TAATACGACTCACTATAGGG" },
          ]),
        },
        { relativePath: "Lab_Enzymes.txt", bytes: encodeUtf8("EcoRI\nBamHI\n") },
        { relativePath: "primers.csv", bytes: encodeUtf8("Name,Sequence\nM13F,GTAAAACGACGGCCAGT\n") },
      ],
      { source: "snapgene" }
    );

    const empty = createEmptyVaultState();

    // Dry-run preview does not modify state
    const dry = mergeMigrationBundle(empty, bundle, "skip", { dryRun: true });
    expect(dry.summary.dryRun).toBe(true);
    expect(dry.summary.counts.constructs.imported).toBe(1);
    expect(dry.mergedState.constructs).toHaveLength(0);

    // 1. Initial apply
    const first = mergeMigrationBundle(empty, bundle, "skip");
    expect(first.summary.counts.constructs.imported).toBe(1);
    expect(first.summary.counts.customFeatures.imported).toBe(1);
    expect(first.summary.counts.enzymeSets.imported).toBe(1);
    expect(first.summary.counts.oligos.imported).toBe(1);
    expect(first.mergedState.constructs).toHaveLength(1);

    // 2. Re-apply with "skip" -> 100% idempotent (zero duplicates)
    const secondSkip = mergeMigrationBundle(first.mergedState, bundle, "skip");
    expect(secondSkip.summary.counts.constructs).toEqual({
      imported: 0,
      skipped: 1,
      renamed: 0,
      overwritten: 0,
      failed: 0,
    });
    expect(secondSkip.summary.counts.customFeatures.skipped).toBe(1);
    expect(secondSkip.summary.counts.enzymeSets.skipped).toBe(1);
    expect(secondSkip.summary.counts.oligos.skipped).toBe(1);
    expect(secondSkip.mergedState.constructs).toHaveLength(1);

    // 3. Re-apply with "rename" -> appends "(imported 2)"
    const renamed = mergeMigrationBundle(first.mergedState, bundle, "rename");
    expect(renamed.summary.counts.constructs.renamed).toBe(1);
    expect(renamed.mergedState.constructs).toHaveLength(2);
    expect(renamed.mergedState.constructs[1].name).toBe("pUC19 (imported 2)");
    expect(renamed.summary.renamedItems.some((r) => r.newName === "pUC19 (imported 2)")).toBe(true);

    // 4. Re-apply with "overwrite" -> replaces existing in-place
    const overwritten = mergeMigrationBundle(first.mergedState, bundle, "overwrite");
    expect(overwritten.summary.counts.constructs.overwritten).toBe(1);
    expect(overwritten.mergedState.constructs).toHaveLength(1);
  });
});

describe("v0.1.6 Hardening Regressions (H4.2)", () => {
  it("H4.2: handles <array><dict> and nested <dict> null-prototype objects in .plist without crashing and blocks dotted prototype pollution", () => {
    const complexPlist = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>DefaultEnzymeSet</key>
  <string>Lab Core</string>
  <key>NestedPrefs</key>
  <dict>
    <key>NestedDict</key>
    <dict>
      <key>ShowSites</key>
      <true/>
      <key>MinLen</key>
      <integer>6</integer>
    </dict>
    <key>RuleList</key>
    <array>
      <dict>
        <key>enzyme</key>
        <string>EcoRI</string>
      </dict>
      <dict>
        <key>enzyme</key>
        <string>BamHI</string>
      </dict>
    </array>
  </dict>
  <key>__proto__.pollutedFromPlist</key>
  <string>pwned</string>
  <key>Safe.__proto__</key>
  <string>pwned2</string>
  <key>constructor.pollutedCtor</key>
  <string>pwned3</string>
  <key>Preferences.prototype</key>
  <string>pwned4</string>
  <key>Preferences.UniqueCuttersOnly</key>
  <true/>
</dict>
</plist>`;

    const bundle = migrateFromFiles(
      [{ relativePath: "com.gslbiotech.SnapGene.plist", bytes: encodeUtf8(complexPlist) }],
      { source: "snapgene" }
    );

    expect(bundle.diagnostics.filter((d) => d.level === "error")).toHaveLength(0);
    expect(bundle.preferences?.defaultEnzymeSet).toBe("Lab Core");
    expect(bundle.preferences?.uniqueCuttersOnly).toBe(true);
    expect((({} as Record<string, unknown>).pollutedFromPlist)).toBeUndefined();
    expect((({} as Record<string, unknown>).pollutedCtor)).toBeUndefined();
    expect((Object.prototype as Record<string, unknown>).pollutedFromPlist).toBeUndefined();
  });

  it("Batch 2: surfaces corrupt .dna files as PARSE_ERROR diagnostics and counts.constructs.failed", () => {
    const corruptBytes = new Uint8Array([0x00, 0x01, 0x02, 0xff, 0xfe, 0x42]);
    const bundle = migrateFromFiles(
      [{ relativePath: "broken/corrupt.dna", bytes: corruptBytes }],
      { source: "snapgene" },
    );

    expect(bundle.constructs).toHaveLength(0);
    const errs = bundle.diagnostics.filter((d) => d.level === "error" && d.code === "PARSE_ERROR");
    expect(errs).toHaveLength(1);
    expect(errs[0].file).toBe("broken/corrupt.dna");

    const merged = mergeMigrationBundle(createEmptyVaultState(), bundle, "skip");
    expect(merged.summary.counts.constructs.failed).toBe(1);
  });
});
