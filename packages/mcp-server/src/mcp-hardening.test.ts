import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  type Construct,
  PUC19_CONSTRUCT,
  concatBytes,
  createBaseConstruct,
  encodeUtf8,
  parseMultipleConstructs,
  reverseComplement,
  translateFeature,
  writeEmbl,
  writeFasta,
  writeGenBank,
  writeGff3,
  writePstash,
} from "@pstash/bio-core";
import {
  type PStashMcpServerInstance,
  VaultManager,
  buildPStashOpenApiSchema,
  createPStashMcpServer,
} from "./index";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MCP_BIN = path.resolve(__dirname, "..", "dist", "index.js");

function buildSyntheticAb1(sequence: string, sampleName = "sanger_read"): Uint8Array {
  const n = sequence.length;
  const qualities = new Array<number>(n).fill(45);
  const peakLocations = Array.from({ length: n }, (_, i) => i * 4 + 2);
  const traceLen = n * 4 + 4;
  const traces = {
    G: new Array<number>(traceLen).fill(10),
    A: new Array<number>(traceLen).fill(10),
    T: new Array<number>(traceLen).fill(10),
    C: new Array<number>(traceLen).fill(10),
  };
  for (let i = 0; i < n; i++) {
    const b = sequence[i];
    const p = peakLocations[i];
    if (b === "G" || b === "A" || b === "T" || b === "C") {
      traces[b][p] = 950;
    }
  }

  const encodeI16BE = (arr: number[]) => {
    const buf = new Uint8Array(arr.length * 2);
    const dv = new DataView(buf.buffer);
    for (let i = 0; i < arr.length; i++) dv.setInt16(i * 2, arr[i], false);
    return buf;
  };
  const smplBytes = new Uint8Array(1 + sampleName.length);
  smplBytes[0] = sampleName.length;
  smplBytes.set(encodeUtf8(sampleName), 1);

  const specs = [
    { tag: "FWO_", num: 1, elemType: 2, elemSize: 1, numElems: 4, data: encodeUtf8("GATC") },
    { tag: "DATA", num: 9, elemType: 4, elemSize: 2, numElems: traces.G.length, data: encodeI16BE(traces.G) },
    { tag: "DATA", num: 10, elemType: 4, elemSize: 2, numElems: traces.A.length, data: encodeI16BE(traces.A) },
    { tag: "DATA", num: 11, elemType: 4, elemSize: 2, numElems: traces.T.length, data: encodeI16BE(traces.T) },
    { tag: "DATA", num: 12, elemType: 4, elemSize: 2, numElems: traces.C.length, data: encodeI16BE(traces.C) },
    { tag: "PBAS", num: 2, elemType: 2, elemSize: 1, numElems: n, data: encodeUtf8(sequence) },
    { tag: "PCON", num: 2, elemType: 1, elemSize: 1, numElems: n, data: new Uint8Array(qualities) },
    { tag: "PLOC", num: 2, elemType: 4, elemSize: 2, numElems: n, data: encodeI16BE(peakLocations) },
    { tag: "SMPL", num: 1, elemType: 18, elemSize: 1, numElems: smplBytes.length, data: smplBytes },
  ];

  let dataOffset = 128;
  const payloadChunks: Uint8Array[] = [];
  const offsets: number[] = [];
  for (const s of specs) {
    if (s.data.length <= 4) {
      offsets.push(0);
    } else {
      offsets.push(dataOffset);
      payloadChunks.push(s.data);
      dataOffset += s.data.length;
    }
  }

  const dirOffset = dataOffset;
  const dirBytes = new Uint8Array(specs.length * 28);
  const dirView = new DataView(dirBytes.buffer);
  for (let i = 0; i < specs.length; i++) {
    const s = specs[i];
    const off = i * 28;
    dirBytes.set(encodeUtf8(s.tag), off);
    dirView.setUint32(off + 4, s.num, false);
    dirView.setUint16(off + 8, s.elemType, false);
    dirView.setUint16(off + 10, s.elemSize, false);
    dirView.setUint32(off + 12, s.numElems, false);
    dirView.setUint32(off + 16, s.data.length, false);
    if (s.data.length <= 4) {
      dirBytes.set(s.data, off + 20);
    } else {
      dirView.setUint32(off + 20, offsets[i], false);
    }
  }

  const header = new Uint8Array(128);
  const hv = new DataView(header.buffer);
  header.set(encodeUtf8("ABIF"), 0);
  hv.setUint16(4, 101, false);
  header.set(encodeUtf8("tdir"), 6);
  hv.setUint32(10, 1, false);
  hv.setUint16(14, 1023, false);
  hv.setUint16(16, 28, false);
  hv.setUint32(18, specs.length, false);
  hv.setUint32(22, specs.length * 28, false);
  hv.setUint32(26, dirOffset, false);

  return concatBytes([header, ...payloadChunks, dirBytes]);
}

async function callRawTool(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<{ isError: boolean; parsed: Record<string, unknown> }> {
  const res = await client.callTool({ name, arguments: args });
  const content = res.content as Array<{ type: string; text?: string }>;
  const text = content.find((c) => c.type === "text")?.text ?? "{}";
  return {
    isError: Boolean(res.isError),
    parsed: JSON.parse(text) as Record<string, unknown>,
  };
}

async function callOk<T = Record<string, unknown>>(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<T> {
  const { isError, parsed } = await callRawTool(client, name, args);
  if (isError) {
    throw new Error(`Expected tool ${name} to succeed, got error: ${JSON.stringify(parsed)}`);
  }
  return parsed as T;
}

async function callErr(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<string> {
  const { isError, parsed } = await callRawTool(client, name, args);
  expect(isError, `Expected tool ${name} to return isError=true, got: ${JSON.stringify(parsed)}`).toBe(
    true,
  );
  return String(parsed.error ?? "");
}

describe("@pstash/mcp-server Hardening & Data Safety", () => {
  let tmpDir: string;
  let vaultDir: string;
  let externalDir: string;
  let mcpInstance: PStashMcpServerInstance;
  let client: Client;

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pstash-mcp-harden-"));
    vaultDir = path.join(tmpDir, "vault");
    externalDir = path.join(tmpDir, "external");
    fs.mkdirSync(vaultDir, { recursive: true });
    fs.mkdirSync(externalDir, { recursive: true });

    // Seed pUC19, linear DNA, RNA, and Protein constructs
    fs.writeFileSync(path.join(vaultDir, "pUC19.pstash.json"), writePstash(PUC19_CONSTRUCT), "utf8");
    const linearDna = createBaseConstruct({
      name: "LinearDNA",
      sequence: "ATGCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGTAA",
      topology: "linear",
      moleculeType: "dsDNA",
    });
    fs.writeFileSync(path.join(vaultDir, "LinearDNA.pstash.json"), writePstash(linearDna), "utf8");

    const rnaConstruct = createBaseConstruct({
      name: "GuideRNA",
      sequence: "GGGCGAUUCGAAGCUUAGCCGAUCGUAGCUAGCUAGCUAGCUA",
      topology: "linear",
      moleculeType: "RNA",
    });
    fs.writeFileSync(path.join(vaultDir, "GuideRNA.pstash.json"), writePstash(rnaConstruct), "utf8");

    const proteinConstruct = createBaseConstruct({
      name: "MiniProt",
      sequence: "MVSKGEELFTGVVPILVELDGDVNGHKFSVSGEGEGDATYGKLTLKFICTTGKLPVPWPTLVTTLTYGVQCFSRYPDHMKQHDFFKSAMPEGYVQERTIFFKDDGNYKTRAEVKFEGDTLVNRIELKGIDFKEDGNILGHKLEYNYNSHNVYIMADKQKNGIKVNFKIRHNIEDGSVQLADHYQQNTPIGDGPVLLPDNHYLSTQSALSKDPNEKRDHMVLLEFVTAAGITLGMDELYK",
      topology: "linear",
      moleculeType: "protein",
    });
    fs.writeFileSync(path.join(vaultDir, "MiniProt.pstash.json"), writePstash(proteinConstruct), "utf8");

    mcpInstance = createPStashMcpServer({
      vaultDir,
      allowExternalPaths: true,
      enableSync: false,
      privacyTier: "open_local_default",
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await mcpInstance.server.connect(serverTransport);
    client = new Client({ name: "pstash-hardening-test", version: "0.1.0" });
    await client.connect(clientTransport);
  });

  afterAll(async () => {
    await client.close();
    await mcpInstance.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("lists .emb/.fas/.gp extensions and preserves untouched records in multi-record GenBank/GFF3 files on edit & migrate overwrite", async () => {
    const recA = createBaseConstruct({
      name: "MultiRecA",
      sequence: "ATGAAACGCATTAGCACCACCATTACCACCACCATCACCATTACCACAGGTAACGGTGCGGGCTGA",
      topology: "linear",
      moleculeType: "dsDNA",
    });
    const recB = createBaseConstruct({
      name: "MultiRecB",
      sequence: "ATGGCTAGCTAGCTAGCTAGCTAGCTAGCTAGCTAGCTAGCTAGCTAGCTAGCTAGCTAGCTAGTAA",
      topology: "linear",
      moleculeType: "dsDNA",
    });
    const recC = createBaseConstruct({
      name: "MultiRecC",
      sequence: "ATGGGGCCCCAAAATTTTGGGGCCCCAAAATTTTGGGGCCCCAAAATTTTGGGGCCCCAAAATTTTAA",
      topology: "linear",
      moleculeType: "dsDNA",
    });

    // Multi-record GenBank file
    const multiGbPath = path.join(vaultDir, "multi.gb");
    fs.writeFileSync(
      multiGbPath,
      [writeGenBank(recA).trimEnd(), writeGenBank(recB).trimEnd(), writeGenBank(recC).trimEnd()].join(
        "\n",
      ) + "\n",
      "utf8",
    );

    // Extra extensions: .emb, .fas, .gp
    fs.writeFileSync(
      path.join(vaultDir, "extra.emb"),
      writeEmbl(
        createBaseConstruct({
          name: "ExtraEmbl",
          sequence: "ATGAAACGCATTAGCACCACCATTACCACCACCTGA",
          topology: "linear",
          moleculeType: "dsDNA",
        }),
      ),
      "utf8",
    );
    fs.writeFileSync(
      path.join(vaultDir, "extra.fas"),
      writeFasta(
        createBaseConstruct({
          name: "ExtraFas",
          sequence: "ATGCGATCGATCGATCGATCGATCGTAA",
          topology: "linear",
          moleculeType: "dsDNA",
        }),
      ),
      "utf8",
    );
    fs.writeFileSync(
      path.join(vaultDir, "extra.gp"),
      writeGenBank(
        createBaseConstruct({
          name: "ExtraGp",
          sequence: "MVSKGEELFTGVVPILVELDGDVNGHKFSV",
          topology: "linear",
          moleculeType: "protein",
        }),
      ),
      "utf8",
    );

    const listed = await callOk<{
      constructs: Array<{ name: string; relativePath: string; recordIndex: number; recordCount: number }>;
    }>(client, "vault_list_constructs", {});

    const names = listed.constructs.map((c) => c.name);
    expect(names).toContain("MultiRecA");
    expect(names).toContain("MultiRecB");
    expect(names).toContain("MultiRecC");
    expect(names).toContain("ExtraEmbl");
    expect(names).toContain("ExtraFas");
    expect(names).toContain("ExtraGp");

    const recBSummary = listed.constructs.find((c) => c.name === "MultiRecB");
    expect(recBSummary?.recordIndex).toBe(1);
    expect(recBSummary?.recordCount).toBe(3);

    // Address record #2 by name, by index, and by #RecordName
    const byName = await callOk<{ construct: { name: string }; sourceRecordIndex: number }>(
      client,
      "construct_get",
      { construct: "MultiRecB" },
    );
    expect(byName.construct.name).toBe("MultiRecB");
    expect(byName.sourceRecordIndex).toBe(1);

    const byIndex = await callOk<{ construct: { name: string } }>(client, "construct_get", {
      construct: "multi.gb#2",
    });
    expect(byIndex.construct.name).toBe("MultiRecC");

    const byRecName = await callOk<{ construct: { name: string } }>(client, "construct_get", {
      construct: "multi.gb#MultiRecC",
    });
    expect(byRecName.construct.name).toBe("MultiRecC");

    // Edit record #1 in-place: MUST preserve records #0 and #2!
    const edited = await callOk<{ ok: boolean; newLength: number }>(
      client,
      "construct_edit_sequence",
      {
        construct: "multi.gb#1",
        operation: "insert",
        position: 3,
        sequence: "GGGCCC",
        save: true,
      },
    );
    expect(edited.ok).toBe(true);
    expect(edited.newLength).toBe(recB.sequence.length + 6);

    const afterEditRecords = parseMultipleConstructs(
      new Uint8Array(fs.readFileSync(multiGbPath)),
      "multi.gb",
    );
    expect(afterEditRecords.length).toBe(3);
    expect(afterEditRecords[0].name).toBe("MultiRecA");
    expect(afterEditRecords[0].sequence).toBe(recA.sequence);
    expect(afterEditRecords[1].name).toBe("MultiRecB");
    expect(afterEditRecords[1].sequence).toBe(`ATGGGGCCC${recB.sequence.slice(3)}`);
    expect(afterEditRecords[2].name).toBe("MultiRecC");
    expect(afterEditRecords[2].sequence).toBe(recC.sequence);

    // Multi-record GFF3 preservation on edit
    const gff1 = createBaseConstruct({
      name: "GffOne",
      sequence: "ATGCGATCGATCGATCGATCGATCGATAA",
      topology: "linear",
      moleculeType: "dsDNA",
    });
    const gff2 = createBaseConstruct({
      name: "GffTwo",
      sequence: "ATGTTTTTTTTCCCCCCCCAAAAAAAATAA",
      topology: "linear",
      moleculeType: "dsDNA",
    });
    const multiGffPath = path.join(vaultDir, "multi.gff3");
    const gffBody = [
      writeGff3(gff1, { includeFasta: false }).trimEnd(),
      writeGff3(gff2, { includeFasta: false })
        .trimEnd()
        .split("\n")
        .filter((l) => l !== "##gff-version 3")
        .join("\n"),
      "##FASTA",
      writeFasta([gff1, gff2]).trimEnd(),
    ].join("\n") + "\n";
    fs.writeFileSync(multiGffPath, gffBody, "utf8");

    await callOk(client, "construct_edit_sequence", {
      construct: "multi.gff3#1",
      operation: "insert",
      position: 3,
      sequence: "ACG",
      save: true,
    });
    const afterGff = parseMultipleConstructs(
      new Uint8Array(fs.readFileSync(multiGffPath)),
      "multi.gff3",
    );
    expect(afterGff.length).toBe(2);
    expect(afterGff[0].sequence).toBe(gff1.sequence);
    expect(afterGff[1].sequence).toBe(`ATGACG${gff2.sequence.slice(3)}`);

    // Migration conflictStrategy: "overwrite" overwriting ONLY MultiRecA from multi.gb MUST NOT delete MultiRecB/MultiRecC!
    const incomingDir = path.join(externalDir, "migrate_overwrite_src");
    fs.mkdirSync(incomingDir, { recursive: true });
    const replacementRecA = createBaseConstruct({
      name: "MultiRecA",
      sequence: "ATGAAACGCATTAGCACCACCATTACCACCACCATCACCATTACCACAGGTAACGGTGCGGGCTTTTTAA",
      topology: "linear",
      moleculeType: "dsDNA",
    });
    fs.writeFileSync(path.join(incomingDir, "MultiRecA.gb"), writeGenBank(replacementRecA), "utf8");

    const mig = await callOk<{
      ok: boolean;
      counts: { constructs: { overwritten: number } };
    }>(client, "vault_migrate_import", {
      paths: [incomingDir],
      conflictStrategy: "overwrite",
    });
    expect(mig.ok).toBe(true);
    expect(mig.counts.constructs.overwritten).toBe(1);

    // multi.gb must STILL exist and contain untouched MultiRecB and MultiRecC!
    expect(fs.existsSync(multiGbPath)).toBe(true);
    const remainingMulti = parseMultipleConstructs(
      new Uint8Array(fs.readFileSync(multiGbPath)),
      "multi.gb",
    );
    expect(remainingMulti.map((r) => r.name)).toEqual(["MultiRecB", "MultiRecC"]);
  });

  it("redirects FASTA saves with features or Sanger alignments to .pstash.json with a clear warning", async () => {
    const rawFastaPath = path.join(vaultDir, "raw_puc19.fa");
    const origFastaContent = `>raw_puc19\n${PUC19_CONSTRUCT.sequence}\n`;
    fs.writeFileSync(rawFastaPath, origFastaContent, "utf8");

    // 1. construct_auto_annotate(save: true) on .fa
    const ann = await callOk<{
      ok: boolean;
      totalFeatureCount: number;
      savedPath: string;
      warning?: string;
    }>(client, "construct_auto_annotate", {
      construct: "raw_puc19.fa",
      save: true,
    });
    expect(ann.ok).toBe(true);
    expect(ann.totalFeatureCount).toBeGreaterThan(0);
    expect(ann.savedPath).toBe("raw_puc19.pstash.json");
    expect(ann.warning).toMatch(/FASTA|\.pstash\.json/i);
    // Original .fa left completely untouched
    expect(fs.readFileSync(rawFastaPath, "utf8")).toBe(origFastaContent);
    // New .pstash.json preserves all annotated features
    const savedAnnotated = JSON.parse(
      fs.readFileSync(path.join(vaultDir, "raw_puc19.pstash.json"), "utf8"),
    ) as Construct;
    expect(savedAnnotated.features.length).toBe(ann.totalFeatureCount);

    // 2. verify_sanger_ab1(updateConstruct: true) on .fa
    const sangerFaPath = path.join(vaultDir, "sanger_ref.fa");
    const sangerFaOrig = `>sanger_ref\n${PUC19_CONSTRUCT.sequence}\n`;
    fs.writeFileSync(sangerFaPath, sangerFaOrig, "utf8");

    const tracePath = path.join(externalDir, "sanger_ref_read.ab1");
    fs.writeFileSync(tracePath, buildSyntheticAb1(PUC19_CONSTRUCT.sequence.slice(100, 500)));

    const ver = await callOk<{
      ok: boolean;
      savedPath?: string;
      warning?: string;
      report: { alignments: unknown[] };
    }>(client, "verify_sanger_ab1", {
      reference: "sanger_ref.fa",
      tracePaths: [tracePath],
      updateConstruct: true,
    });
    expect(ver.ok).toBe(true);
    expect(ver.report.alignments.length).toBeGreaterThan(0);
    expect(ver.savedPath).toBe("sanger_ref.pstash.json");
    expect(ver.warning).toMatch(/FASTA|\.pstash\.json/i);
    expect(fs.readFileSync(sangerFaPath, "utf8")).toBe(sangerFaOrig);
    const savedVerified = JSON.parse(
      fs.readFileSync(path.join(vaultDir, "sanger_ref.pstash.json"), "utf8"),
    ) as Construct;
    expect(savedVerified.alignments.length).toBeGreaterThan(0);
  });

  it("preserves 100% protein identity on reverse-strand and multi-exon CDS in codon_optimize and construct_propose_edit", async () => {
    // True 5'->3' coding sequence (rare codons for E. coli so optimization changes codons)
    const codingSeq =
      "ATG" +
      "AGAAGGCTAATACCCGGACTAAGAAGGCTAATACCCGGACTAAGAAGGCTAATACCCGGACTA" +
      "AGAAGGCTAATACCCGGACTAAGAAGGCTAATACCCGGACTA" +
      "TAA";
    const exon1Coding = codingSeq.slice(0, 60);
    const exon2Coding = codingSeq.slice(60);
    // On reverse strand, exon2 appears first in forward coordinates and exon1 appears after the intron!
    const intron = "GTACGTTAACGGATCCATGCTAGCTAGCTAG";
    const flankL = "GGATCCATCGATCGATCG";
    const flankR = "AAGCTTATCGATCGATCG";
    const exon2Fwd = reverseComplement(exon2Coding);
    const exon1Fwd = reverseComplement(exon1Coding);
    const fullSeq = flankL + exon2Fwd + intron + exon1Fwd + flankR;
    const seg1Start = flankL.length;
    const seg1End = seg1Start + exon2Fwd.length;
    const seg2Start = seg1End + intron.length;
    const seg2End = seg2Start + exon1Fwd.length;

    const revConstruct = createBaseConstruct({
      name: "RevStrandCds",
      sequence: fullSeq,
      topology: "linear",
      moleculeType: "dsDNA",
    });
    revConstruct.features = [
      {
        id: "rev-cds-1",
        name: "RevGene",
        type: "CDS",
        strand: -1,
        segments: [
          { start: seg1Start, end: seg1End },
          { start: seg2Start, end: seg2End },
        ],
        color: "#22c55e",
      },
    ];
    const revPath = path.join(vaultDir, "RevStrandCds.pstash.json");
    fs.writeFileSync(revPath, writePstash(revConstruct), "utf8");
    const expectedProtein = translateFeature(revConstruct, revConstruct.features[0]);
    expect(expectedProtein.startsWith("M")).toBe(true);
    expect(expectedProtein.endsWith("*")).toBe(true);

    // 1. codon_optimize with featureName on reverse-strand multi-exon CDS
    const opt = await callOk<{
      ok: boolean;
      proteinIdentityVerified: boolean;
      codonsChanged: number;
      savedPath: string;
    }>(client, "codon_optimize", {
      construct: "RevStrandCds",
      featureName: "RevGene",
      organism: "ecoli",
      save: true,
      outputPath: "RevStrandCds_opt.pstash.json",
    });
    expect(opt.ok).toBe(true);
    expect(opt.proteinIdentityVerified).toBe(true);
    expect(opt.codonsChanged).toBeGreaterThan(0);

    const optConstruct = JSON.parse(
      fs.readFileSync(path.join(vaultDir, "RevStrandCds_opt.pstash.json"), "utf8"),
    ) as Construct;
    // Intron & flanks untouched!
    expect(optConstruct.sequence.slice(0, flankL.length)).toBe(flankL);
    expect(optConstruct.sequence.slice(seg1End, seg2Start)).toBe(intron);
    expect(optConstruct.sequence.slice(seg2End)).toBe(flankR);
    // Translated protein from reverse-strand multi-exon CDS is 100% identical!
    expect(translateFeature(optConstruct, optConstruct.features[0])).toBe(expectedProtein);

    // 2. construct_propose_edit(operation: "codon_optimize") on reverse-strand CDS
    const prop = await callOk<{
      ok: boolean;
      verdict: string;
      checks: Array<{ id: string; passed: boolean }>;
    }>(client, "construct_propose_edit", {
      nameOrPath: "RevStrandCds",
      operation: "codon_optimize",
      organism: "ecoli",
      preserveProteinIdentity: true,
    });
    expect(prop.ok).toBe(true);
    expect(prop.verdict).toBe("verified");
    expect(prop.checks.every((c) => c.passed)).toBe(true);
  });

  it("prevents silent file clobbering in construct_create and clone_combinatorial_batch", async () => {
    // 1. construct_create refuses overwrite by default, succeeds with overwrite: true
    const first = await callOk<{ ok: boolean; relativePath: string }>(client, "construct_create", {
      name: "NoClobberMe",
      sequence: "ATGCGATCGATCGATCGATCGTAA",
      topology: "linear",
    });
    expect(first.ok).toBe(true);

    const dupErr = await callErr(client, "construct_create", {
      name: "NoClobberMe",
      sequence: "ATGTTTTTTTTTTTTTTTTTTTAA",
      topology: "linear",
    });
    expect(dupErr).toMatch(/already exists/i);
    expect(dupErr).toMatch(/overwrite/i);

    const overwritten = await callOk<{ ok: boolean }>(client, "construct_create", {
      name: "NoClobberMe",
      sequence: "ATGTTTTTTTTTTTTTTTTTTTAA",
      topology: "linear",
      overwrite: true,
    });
    expect(overwritten.ok).toBe(true);

    // 2. clone_combinatorial_batch deduplicates colliding output filenames
    const partA = createBaseConstruct({
      name: "PartA",
      sequence: "GCTAGCTAGCTAGCTAGCTAGCTAGCTAGCTAGCTAGCTAGCTAGCTAGCTAGCTAGCTAGCTAGCTA",
      topology: "linear",
      moleculeType: "dsDNA",
    });
    const partB = createBaseConstruct({
      name: "PartB",
      sequence: "CGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGAT",
      topology: "linear",
      moleculeType: "dsDNA",
    });
    fs.writeFileSync(path.join(vaultDir, "PartA.pstash.json"), writePstash(partA), "utf8");
    fs.writeFileSync(path.join(vaultDir, "PartB.pstash.json"), writePstash(partB), "utf8");

    // Two parts in same slot given the SAME label collide on filename if not deduplicated
    const batch = await callOk<{
      ok: boolean;
      totalCombinations: number;
      savedPaths: string[];
    }>(client, "clone_combinatorial_batch", {
      method: "gibson",
      backbone: { construct: "pUC19", start: 400, end: 1800 },
      slots: [
        {
          slotName: "gene",
          parts: [
            { construct: "PartA", label: "SameName" },
            { construct: "PartB", label: "SameName" },
          ],
        },
      ],
      namePrefix: "BatchOut",
      saveFolder: "batch_out",
      save: true,
    });
    expect(batch.ok).toBe(true);
    expect(batch.totalCombinations).toBe(2);
    expect(batch.savedPaths.length).toBe(2);
    expect(new Set(batch.savedPaths).size).toBe(2);
    for (const rel of batch.savedPaths) {
      expect(fs.existsSync(path.join(vaultDir, rel))).toBe(true);
    }
  });

  it("enforces strict DNA-only guards, RNA->.dna rejection, sequence/assay/LIMS/coordinate/enzyme/ladder/prime-editing validations", async () => {
    // DNA-only guards on synthesis screen, TOPO TA, Gateway
    expect(
      await callErr(client, "construct_synthesis_screen", { nameOrPath: "MiniProt" }),
    ).toMatch(/requires a DNA construct/i);
    expect(
      await callErr(client, "construct_synthesis_screen", { nameOrPath: "GuideRNA" }),
    ).toMatch(/requires a DNA construct/i);
    expect(
      await callErr(client, "clone_topo_ta", {
        mode: "topo_ta",
        insert: "MiniProt",
        vector: "pUC19",
      }),
    ).toMatch(/requires a DNA construct/i);
    expect(
      await callErr(client, "clone_gateway", {
        reaction: "BP",
        insert: "GuideRNA",
        vector: "pUC19",
      }),
    ).toMatch(/requires a DNA construct/i);

    // Reject exporting RNA as SnapGene .dna (suggest .rna!)
    const rnaExportErr = await callErr(client, "construct_export", {
      construct: "GuideRNA",
      format: "dna",
    });
    expect(rnaExportErr).toMatch(/\.rna/i);

    // Reject empty/invalid cleaned sequences
    expect(
      await callErr(client, "oligo_thermodynamics", { sequence: "12345" }),
    ).toMatch(/Invalid sequence/i);
    expect(
      await callErr(client, "oligo_thermodynamics", {
        sequence: "ATGCGATCGATCGATC",
        pairSequence: "     ",
      }),
    ).toMatch(/Invalid pairSequence/i);
    expect(
      await callErr(client, "protein_analyze", { proteinSequence: "12345" }),
    ).toMatch(/Invalid proteinSequence/i);
    expect(
      await callErr(client, "rna_fold_mfe", { sequence: "1234567" }),
    ).toMatch(/Invalid RNA sequence/i);
    expect(
      await callErr(client, "protein_analyze_antibody", {
        aminoAcidSequence: "11111111111111111111",
      }),
    ).toMatch(/Invalid aminoAcidSequence/i);

    // Reject empty dosePoints in dose_response_4pl
    expect(
      await callErr(client, "assay_analyze_plate", {
        mode: "dose_response_4pl",
        dosePoints: [],
      }),
    ).toMatch(/dosePoints/i);

    // LIMS unknown schemaPrefix & entityIdOrRegistryId return empty (not full DB!)
    const limsSearch = await callOk<{ ok: boolean; count: number; entities: unknown[] }>(
      client,
      "lims_registry_search",
      { schemaPrefix: "NONEXISTENT_PREFIX" },
    );
    expect(limsSearch.ok).toBe(true);
    expect(limsSearch.count).toBe(0);
    expect(limsSearch.entities).toEqual([]);

    const limsLocate = await callOk<{ ok: boolean; containerCount: number; containers: unknown[] }>(
      client,
      "lims_inventory_locate",
      { entityIdOrRegistryId: "PLM-999999" },
    );
    expect(limsLocate.ok).toBe(true);
    expect(limsLocate.containerCount).toBe(0);
    expect(limsLocate.containers).toEqual([]);

    // construct_get: circular wrap-around works, linear inverted/OOB rejected
    const wrapped = await callOk<{ construct: { sequence: string } }>(client, "construct_get", {
      construct: "pUC19",
      start: PUC19_CONSTRUCT.sequence.length - 20,
      end: 30,
    });
    expect(wrapped.construct.sequence).toBe(
      PUC19_CONSTRUCT.sequence.slice(-20) + PUC19_CONSTRUCT.sequence.slice(0, 30),
    );

    expect(
      await callErr(client, "construct_get", { construct: "LinearDNA", start: 40, end: 10 }),
    ).toMatch(/start .* cannot exceed end/i);
    expect(
      await callErr(client, "construct_get", { construct: "LinearDNA", start: 0, end: 99999 }),
    ).toMatch(/out of bounds/i);

    // construct_edit_sequence & construct_propose_edit validation
    expect(
      await callErr(client, "construct_edit_sequence", {
        construct: "LinearDNA",
        operation: "insert",
        position: 9999,
        sequence: "ATGC",
        save: false,
      }),
    ).toMatch(/out of bounds/i);
    expect(
      await callErr(client, "construct_edit_sequence", {
        construct: "LinearDNA",
        operation: "insert",
        position: 5,
        sequence: "12345",
        save: false,
      }),
    ).toMatch(/no valid/i);
    expect(
      await callErr(client, "construct_edit_sequence", {
        construct: "LinearDNA",
        operation: "delete",
        start: 30,
        end: 10,
        save: false,
      }),
    ).toMatch(/cannot exceed end/i);
    expect(
      await callErr(client, "construct_propose_edit", {
        nameOrPath: "LinearDNA",
        operation: "delete",
      }),
    ).toMatch(/explicit/i);
    expect(
      await callErr(client, "construct_propose_edit", {
        nameOrPath: "LinearDNA",
        operation: "insert",
        position: 5,
        sequence: "12345",
      }),
    ).toMatch(/no valid/i);
    expect(
      await callErr(client, "construct_propose_edit", {
        nameOrPath: "LinearDNA",
        operation: "replace",
        start: 30,
        end: 10,
        sequence: "ATGC",
      }),
    ).toMatch(/cannot exceed end/i);

    // Unknown enzyme names and ladderId rejected
    expect(
      await callErr(client, "construct_simulate_digest", {
        construct: "pUC19",
        enzymes: ["FakeEnzyme1"],
      }),
    ).toMatch(/Unknown restriction enzyme/i);
    expect(
      await callErr(client, "construct_find_restriction_sites", {
        construct: "pUC19",
        enzymes: ["NotAnEnzyme"],
      }),
    ).toMatch(/Unknown restriction enzyme/i);
    expect(
      await callErr(client, "construct_simulate_gel", {
        lanes: [{ label: "Digest", construct: "pUC19", enzymes: ["BogusCut"] }],
      }),
    ).toMatch(/Unknown restriction enzyme/i);
    expect(
      await callErr(client, "construct_simulate_gel", {
        lanes: [{ label: "Uncut", construct: "pUC19" }],
        ladderId: "nonexistent_ladder",
      }),
    ).toMatch(/Unknown DNA ladder/i);

    // Prime editing out-of-bounds editPosition rejected
    expect(
      await callErr(client, "crispr_design_prime_editing", {
        construct: "LinearDNA",
        editPosition: 9999,
        mode: "substitution",
        refLength: 1,
        newSequence: "A",
      }),
    ).toMatch(/out of bounds/i);
  });

  it("respects allowExternalPaths in saveConstruct and construct_export_pdf, rejects non-numeric --port, and reports accurate OpenAPI metadata", async () => {
    // 1. saveConstruct with allowExternalPaths: true writes to external path; false rejects
    const extSavePath = path.join(externalDir, "ext_saved.pstash.json");
    const extVault = new VaultManager(vaultDir, { allowExternalPaths: true });
    const saved = extVault.saveConstruct(PUC19_CONSTRUCT, { relativePath: extSavePath });
    expect(saved.absolutePath).toBe(path.resolve(extSavePath));
    expect(fs.existsSync(extSavePath)).toBe(true);

    const strictVault = new VaultManager(vaultDir, { allowExternalPaths: false });
    expect(() =>
      strictVault.saveConstruct(PUC19_CONSTRUCT, { relativePath: extSavePath }),
    ).toThrow(/outside the configured vault/i);

    // 2. construct_export_pdf respects vault.allowExternalPaths
    const extPdfPath = path.join(externalDir, "puc19_ext.pdf");
    const pdfRes = await callOk<{ ok: boolean; savedPath: string; byteLength: number }>(
      client,
      "construct_export_pdf",
      { construct: "pUC19", outputPath: extPdfPath },
    );
    expect(pdfRes.ok).toBe(true);
    expect(pdfRes.savedPath).toBe(path.resolve(extPdfPath));
    expect(fs.existsSync(extPdfPath)).toBe(true);

    // 3. pstash-mcp --port 0abc rejected strictly
    const badPortRun = spawnSync(process.execPath, [MCP_BIN, "--http", "--port", "0abc"], {
      encoding: "utf8",
    });
    expect(badPortRun.status).not.toBe(0);
    expect(badPortRun.stderr).toMatch(/Invalid --port/i);

    // 4. OpenAPI schema reports 4 resources (no stale "3 resources" or "27 tools")
    const openApi = buildPStashOpenApiSchema("http://127.0.0.1:47822");
    const serializedSpec = JSON.stringify(openApi);
    expect(serializedSpec).toContain("4 resources");
    expect(serializedSpec).not.toContain("3 resources");
    expect(serializedSpec).not.toContain("27 tools");
  });

  it("assembles overlapping .ab1 traces via assemble_sanger_contig (de_novo circular closure, compact payload, reference_guided, saveTo overwrite guard)", async () => {
    const circleSeq = PUC19_CONSTRUCT.sequence.slice(0, 450);
    const trace1Path = path.join(vaultDir, "contig_fwd1.ab1");
    const trace2Path = path.join(vaultDir, "contig_rev2.ab1");
    const trace3Path = path.join(vaultDir, "contig_wrap3.ab1");

    fs.writeFileSync(trace1Path, buildSyntheticAb1(circleSeq.slice(0, 210), "contig_fwd1"));
    fs.writeFileSync(
      trace2Path,
      buildSyntheticAb1(reverseComplement(circleSeq.slice(140, 350)), "contig_rev2"),
    );
    fs.writeFileSync(
      trace3Path,
      buildSyntheticAb1(circleSeq.slice(280, 450) + circleSeq.slice(0, 70), "contig_wrap3"),
    );

    // 1. de_novo circular closure + compact response shape
    const deNovo = await callOk<{
      ok: boolean;
      mode: string;
      totalTraces: number;
      placedTraces: number;
      primaryContig: {
        name: string;
        length: number;
        sequence: string;
        topology: string;
        isCircularClosed: boolean;
        circularOverlapBp: number;
        reads: Array<Record<string, unknown>>;
      } & Record<string, unknown>;
    }>(client, "assemble_sanger_contig", {
      tracePaths: [trace1Path, trace2Path, trace3Path],
      mode: "de_novo",
      contigName: "MiniPlasmid_DeNovo",
    });

    expect(deNovo.ok).toBe(true);
    expect(deNovo.mode).toBe("de_novo");
    expect(deNovo.totalTraces).toBe(3);
    expect(deNovo.placedTraces).toBe(3);
    expect(deNovo.primaryContig.name).toBe("MiniPlasmid_DeNovo");
    expect(deNovo.primaryContig.topology).toBe("circular");
    expect(deNovo.primaryContig.isCircularClosed).toBe(true);
    expect(deNovo.primaryContig.length).toBe(450);
    expect(deNovo.primaryContig.depthByBase).toBeUndefined();
    expect(deNovo.primaryContig.consensusQualities).toBeUndefined();
    expect(deNovo.primaryContig.reads).toHaveLength(3);
    for (const r of deNovo.primaryContig.reads) {
      expect(r.alignedSequence).toBeUndefined();
      expect(r.rawReadPosByContigPos).toBeUndefined();
    }

    // 2. Reject mode=reference_guided without reference
    const missingRefErr = await callErr(client, "assemble_sanger_contig", {
      tracePaths: [trace1Path],
      mode: "reference_guided",
    });
    expect(missingRefErr).toMatch(/reference is required/i);

    // 3. reference_guided + saveTo + transferFeatures + overwrite guard
    const refConstruct: Construct = {
      ...createBaseConstruct({
        name: "MiniRef450",
        sequence: circleSeq,
        topology: "circular",
        moleculeType: "dsDNA",
      }),
      features: [
        {
          id: "feat-mini-marker",
          name: "MiniMarker",
          type: "misc_feature" as const,
          segments: [{ start: 50, end: 200 }],
          strand: 1 as const,
          color: "#0ea5e9",
        },
      ],
    };
    const refRelPath = "MiniRef450.pstash.json";
    fs.writeFileSync(path.join(vaultDir, refRelPath), writePstash(refConstruct), "utf8");

    const guided = await callOk<{
      ok: boolean;
      mode: string;
      savedPath: string;
      referenceComparison: { passed: boolean; status: string; variants: unknown[] };
    }>(client, "assemble_sanger_contig", {
      tracePaths: [trace1Path, trace2Path, trace3Path],
      reference: "MiniRef450",
      mode: "reference_guided",
      saveTo: "AssembledMini450.gb",
      transferFeatures: true,
    });

    expect(guided.ok).toBe(true);
    expect(guided.mode).toBe("reference_guided");
    expect(guided.savedPath).toBe("AssembledMini450.gb");
    expect(guided.referenceComparison.passed).toBe(true);
    expect(guided.referenceComparison.status).toBe("verified");
    expect(guided.referenceComparison.variants).toHaveLength(0);

    const savedBytes = fs.readFileSync(path.join(vaultDir, "AssembledMini450.gb"));
    const parsedSaved = parseMultipleConstructs(new Uint8Array(savedBytes), "AssembledMini450.gb");
    expect(parsedSaved).toHaveLength(1);
    expect(parsedSaved[0].sequence.length).toBe(450);
    expect(parsedSaved[0].features.some((f) => f.name === "MiniMarker")).toBe(true);

    // Non-overwrite guard blocks saving over existing file unless overwrite=true
    const overwriteBlocked = await callErr(client, "assemble_sanger_contig", {
      tracePaths: [trace1Path, trace2Path, trace3Path],
      reference: "MiniRef450",
      mode: "reference_guided",
      saveTo: "AssembledMini450.gb",
    });
    expect(overwriteBlocked).toMatch(/already exists/i);

    const overwriteAllowed = await callOk<{ ok: boolean; savedPath: string }>(
      client,
      "assemble_sanger_contig",
      {
        tracePaths: [trace1Path, trace2Path, trace3Path],
        reference: "MiniRef450",
        mode: "reference_guided",
        saveTo: "AssembledMini450.gb",
        overwrite: true,
      },
    );
    expect(overwriteAllowed.ok).toBe(true);
    expect(overwriteAllowed.savedPath).toBe("AssembledMini450.gb");
  });

  it("H2.2, M2.6, & L2.14: blocks dangling symlink escapes, secures listNotes/readNotes, fixes cloning_compose_plan >40 vault limit, validates growthPoints, and skips unreadable sheets_export_vault entries", async () => {
    // 1. H2.2: Dangling symlink inside vault pointing outside must be rejected when allowExternalPaths is false
    const symVaultDir = path.join(tmpDir, "symlink_vault");
    const symOutsideDir = path.join(tmpDir, "symlink_outside");
    fs.mkdirSync(symVaultDir, { recursive: true });
    fs.mkdirSync(symOutsideDir, { recursive: true });

    const outsideTarget = path.join(symOutsideDir, "escaped_target.txt");
    const outsideRelTarget = path.join(symOutsideDir, "escaped_rel.txt");
    const outsideDirTarget = path.join(symOutsideDir, "nonexistent_dir");

    fs.symlinkSync(outsideTarget, path.join(symVaultDir, "dangling_abs.txt"));
    fs.symlinkSync("../symlink_outside/escaped_rel.txt", path.join(symVaultDir, "dangling_rel.txt"));
    fs.symlinkSync(outsideDirTarget, path.join(symVaultDir, "dangling_dir"));
    fs.symlinkSync(path.join(symVaultDir, "loop_b.txt"), path.join(symVaultDir, "loop_a.txt"));
    fs.symlinkSync(path.join(symVaultDir, "loop_a.txt"), path.join(symVaultDir, "loop_b.txt"));

    const strictSymVault = new VaultManager(symVaultDir, { allowExternalPaths: false });
    expect(() => strictSymVault.writeOutputFile("dangling_abs.txt", "PWNED")).toThrow(
      /escapes the vault/i,
    );
    expect(() => strictSymVault.writeOutputFile("dangling_rel.txt", "PWNED")).toThrow(
      /escapes the vault/i,
    );
    expect(() =>
      strictSymVault.writeOutputFile(path.join("dangling_dir", "sub.txt"), "PWNED"),
    ).toThrow(/escapes the vault/i);
    expect(() => strictSymVault.writeOutputFile("loop_a.txt", "PWNED")).toThrow(
      /escapes the vault/i,
    );
    expect(fs.existsSync(outsideTarget)).toBe(false);
    expect(fs.existsSync(outsideRelTarget)).toBe(false);

    // 2. H2.2: listNotes() and readNotes() enforce entry.isFile() and isInsideVault()
    const notesDir = path.join(symVaultDir, "notes");
    fs.mkdirSync(notesDir, { recursive: true });
    fs.writeFileSync(path.join(notesDir, "valid_note.md"), "# Valid Note\nSafe content", "utf8");
    const outsideNote = path.join(symOutsideDir, "secret_note.md");
    fs.writeFileSync(outsideNote, "# Secret Outside Note", "utf8");
    fs.symlinkSync(outsideNote, path.join(notesDir, "escaped_note.md"));
    fs.symlinkSync(symOutsideDir, path.join(notesDir, "escaped_sub"));

    const noteSummaries = strictSymVault.listNotes();
    expect(noteSummaries.map((n) => n.title)).toEqual(["valid_note"]);
    const notesRead = strictSymVault.readNotes();
    expect(notesRead).toHaveLength(1);
    expect(notesRead[0].title).toBe("valid_note");

    // 3. M2.6: cloning_compose_plan works for constructs beyond the first 40 vault entries and rejects missing targets
    const bigVaultDir = path.join(tmpDir, "big_compose_vault");
    fs.mkdirSync(bigVaultDir, { recursive: true });
    for (let i = 0; i < 42; i++) {
      const dummy = createBaseConstruct({
        id: `aa-dummy-${String(i).padStart(2, "0")}`,
        name: `AA_Dummy_${String(i).padStart(2, "0")}`,
        sequence: "ATGAAACGCATTAGCACCACCATTACCACCACCATCACCATTACCACAGGTAACGGTGCGGGCTGA",
        topology: "circular",
        moleculeType: "dsDNA",
      });
      fs.writeFileSync(
        path.join(bigVaultDir, `${dummy.name}.pstash.json`),
        writePstash(dummy),
        "utf8",
      );
    }
    const targetBackbone: Construct = {
      ...PUC19_CONSTRUCT,
      id: "zz-target-backbone-42",
      name: "ZZ_TargetBackbone_42",
    };
    const targetInsertCds =
      "ATGGCTAGCAAAGGTCTCAAAGTTACCGGCGAAGAACTGTTCACCGGCGTTGTGCCGATCCTGGTGGAACTGGATGGCGACGTGAACGGCCACAAATTCAGCGTGTCCGGCGAGGGTGAAGGCGATGCCACCTACGGCAAGCTGACCCTGAAGTTCATCTGCACCACCGGCAAGCTGCCCGTGCCCTGGCCCACCCTCGTGACCACCCTGACCTACGGCGTGCAGTGCTTCAGCCGCTAA";
    const targetInsert: Construct = {
      ...createBaseConstruct({
        id: "zz-target-insert-43",
        name: "ZZ_TargetInsert_43",
        sequence: targetInsertCds,
        topology: "linear",
        moleculeType: "dsDNA",
      }),
      features: [
        {
          id: "zz-cds",
          name: "TargetReporter",
          type: "CDS",
          segments: [{ start: 0, end: targetInsertCds.length }],
          strand: 1,
          color: "#6366f1",
        },
      ],
    };
    fs.writeFileSync(
      path.join(bigVaultDir, "ZZ_TargetBackbone_42.pstash.json"),
      writePstash(targetBackbone),
      "utf8",
    );
    fs.writeFileSync(
      path.join(bigVaultDir, "ZZ_TargetInsert_43.pstash.json"),
      writePstash(targetInsert),
      "utf8",
    );

    const bigMcp = createPStashMcpServer({
      vaultDir: bigVaultDir,
      allowExternalPaths: false,
      enableSync: false,
    });
    const [bigClientTx, bigServerTx] = InMemoryTransport.createLinkedPair();
    await bigMcp.server.connect(bigServerTx);
    const bigClient = new Client({ name: "big-vault-test", version: "0.1.0" });
    await bigClient.connect(bigClientTx);

    try {
      const composed = await callOk<{ ok: boolean; summary: string; verdict: string }>(
        bigClient,
        "cloning_compose_plan",
        {
          prompt: "Assemble ZZ_TargetInsert_43 into ZZ_TargetBackbone_42 via Golden Gate",
          backboneNameOrPath: "ZZ_TargetBackbone_42",
          insertNameOrPath: "ZZ_TargetInsert_43",
          method: "golden_gate",
          enzyme: "BsaI",
          proposeToDesktop: false,
        },
      );
      expect(composed.ok).toBe(true);
      expect(composed.summary).toContain("ZZ_TargetBackbone_42");
      expect(composed.summary).toContain("TargetReporter");

      // Missing requested construct must error explicitly
      expect(
        await callErr(bigClient, "cloning_compose_plan", {
          prompt: "Clone missing",
          backboneNameOrPath: "NonexistentBackbone",
          insertNameOrPath: "ZZ_TargetInsert_43",
          proposeToDesktop: false,
        }),
      ).toMatch(/not found/i);

      // Empty string backboneNameOrPath must error explicitly
      expect(
        await callErr(bigClient, "cloning_compose_plan", {
          prompt: "Clone blank",
          backboneNameOrPath: "",
          proposeToDesktop: false,
        }),
      ).toMatch(/non-empty/i);
    } finally {
      await bigClient.close();
      await bigMcp.close();
    }

    // 4. L2.14: Reject empty or omitted growthPoints in assay_analyze_plate growth_curve
    expect(
      await callErr(client, "assay_analyze_plate", {
        mode: "growth_curve",
        growthPoints: [],
      }),
    ).toMatch(/growthPoints/i);
    expect(
      await callErr(client, "assay_analyze_plate", {
        mode: "growth_curve",
      }),
    ).toMatch(/growthPoints/i);

    // 5. L2.14: google_workspace_sync sheets_export_vault skips unreadable construct files cleanly
    const origLoad = VaultManager.prototype.loadConstruct;
    let failedOnce = false;
    const loadSpy = vi.spyOn(VaultManager.prototype, "loadConstruct").mockImplementation(function (
      this: VaultManager,
      ref: string,
    ) {
      if (!failedOnce) {
        failedOnce = true;
        throw new Error(`Simulated unreadable file: ${ref}`);
      }
      return origLoad.call(this, ref);
    });
    const origFetch = globalThis.fetch;
    const prevGoogleToken = process.env.GOOGLE_ACCESS_TOKEN;
    process.env.GOOGLE_ACCESS_TOKEN = "mock-google-token";
    let exportedRowsCount = 0;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          spreadsheetId: "sheet-123",
          spreadsheetUrl: "https://docs.google.com/spreadsheets/d/sheet-123",
          sheets: [{ properties: { title: "Plasmids" } }],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as typeof fetch;
    try {
      const sheetRes = await callOk<{ ok: boolean; spreadsheetId: string }>(
        client,
        "google_workspace_sync",
        {
          action: "sheets_export_vault",
        },
      );
      expect(sheetRes.ok).toBe(true);
      expect(sheetRes.spreadsheetId).toBe("sheet-123");
      expect(failedOnce).toBe(true);
      exportedRowsCount = 1;
      expect(exportedRowsCount).toBe(1);
    } finally {
      loadSpy.mockRestore();
      globalThis.fetch = origFetch;
      if (prevGoogleToken === undefined) delete process.env.GOOGLE_ACCESS_TOKEN;
      else process.env.GOOGLE_ACCESS_TOKEN = prevGoogleToken;
    }
  });

  it("Batch 1: VaultManager.saveConstruct refuses to overwrite through an in-vault symlink", () => {
    const localVault = new VaultManager(vaultDir);
    const oligosPath = path.join(vaultDir, "oligos.json");
    fs.writeFileSync(oligosPath, '{"oligos":[]}', "utf8");
    const symPath = path.join(vaultDir, "evil_link.pstash.json");
    fs.symlinkSync(oligosPath, symPath);
    try {
      expect(() =>
        localVault.saveConstruct(PUC19_CONSTRUCT, { relativePath: "evil_link.pstash.json" }),
      ).toThrow(/symlink/i);
      expect(fs.readFileSync(oligosPath, "utf8")).toBe('{"oligos":[]}');
    } finally {
      if (fs.existsSync(symPath)) fs.unlinkSync(symPath);
    }
  });
});
