import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import {
  type Construct,
  type HttpTransport,
  PET28A_EGFP_CONSTRUCT,
  PUC19_CONSTRUCT,
  concatBytes,
  createBaseConstruct,
  createZipArchive,
  encodeUtf8,
  parseMultipleConstructs,
  reverseComplement,
  translateFeature,
  writePstash,
  writeGenBank,
  writeSnapGene,
} from "@pstash/bio-core";
import { runCli, runNotionSync } from "./index";

const CLI_BIN = path.resolve(__dirname, "../dist/index.js");

function runCliCmd(
  args: string[],
  envOverrides: Record<string, string> = {},
): { status: number; stdout: string; stderr: string } {
  const res = spawnSync(process.execPath, [CLI_BIN, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      NO_COLOR: "1",
      PSTASH_DISABLE_SYNC: "1",
      ...envOverrides,
    },
  });
  return {
    status: res.status ?? 1,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

function runCliAsync(
  args: string[],
  envOverrides: Record<string, string> = {},
): Promise<{ status: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI_BIN, ...args], {
      env: {
        ...process.env,
        NO_COLOR: "1",
        PSTASH_DISABLE_SYNC: "1",
        ...envOverrides,
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => {
      stdout += String(d);
    });
    child.stderr.on("data", (d) => {
      stderr += String(d);
    });
    child.on("close", (code) => {
      resolve({ status: code ?? 1, stdout, stderr });
    });
  });
}

function runCliJson<T = Record<string, unknown>>(
  args: string[],
  expectedStatus = 0,
  envOverrides: Record<string, string> = {},
): T {
  const res = runCliCmd(args, envOverrides);
  expect(res.status, `CLI stderr: ${res.stderr}\nstdout: ${res.stdout}`).toBe(expectedStatus);
  // Strict --json check: stdout MUST parse cleanly with zero stray non-JSON text
  return JSON.parse(res.stdout) as T;
}

describe("@pstash/cli E2E", () => {
  let tmpDir: string;
  let puc19Path: string;
  let egfpPath: string;
  let insertBsaIPath: string;

  beforeAll(() => {
    if (!fs.existsSync(CLI_BIN)) {
      throw new Error(`Built CLI binary not found at ${CLI_BIN}. Run npm run build:cli first.`);
    }
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pstash-cli-test-"));
    puc19Path = path.join(tmpDir, "pUC19.pstash.json");
    egfpPath = path.join(tmpDir, "pET28a-eGFP.dna");
    insertBsaIPath = path.join(tmpDir, "InsertWithBsaI.pstash.json");

    fs.writeFileSync(puc19Path, writePstash(PUC19_CONSTRUCT), "utf8");
    fs.writeFileSync(egfpPath, writeSnapGene(PET28A_EGFP_CONSTRUCT, { format: "dna" }));

    const cds =
      "ATGGCTAGCAAAGGTCTCAAAGTTACCGGCGAAGAACTGTTCACCGGCGTTGTGCCGATCCTGGTGGAACTGGATGGCGACGTGAACGGCCACAAATTCAGCGTGTCCGGCGAGGGTGAAGGCGATGCCACCTACGGCAAGCTGACCCTGAAGTTCATCTGCACCACCGGCAAGCTGCCCGTGCCCTGGCCCACCCTCGTGACCACCCTGACCTACGGCGTGCAGTGCTTCAGCCGCTAA";
    fs.writeFileSync(
      insertBsaIPath,
      writePstash({
        ...PUC19_CONSTRUCT,
        id: "insert-bsai",
        name: "InsertWithBsaI",
        topology: "linear",
        sequence: cds,
        features: [
          {
            id: "cds-1",
            name: "ReporterCDS",
            type: "CDS",
            segments: [{ start: 0, end: cds.length }],
            strand: 1,
            color: "#6366F1",
          },
        ],
        primers: [],
        history: [],
        alignments: [],
      }),
      "utf8",
    );
  });

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("inspects constructs in both human and strict --json modes", () => {
    const json = runCliJson<{
      ok: boolean;
      name: string;
      length: number;
      topology: string;
      uniqueCutterCount: number;
    }>(["inspect", puc19Path, "--json"]);
    expect(json.ok).toBe(true);
    expect(json.name).toBe("pUC19");
    expect(json.length).toBe(2686);
    expect(json.topology).toBe("circular");
    expect(json.uniqueCutterCount).toBeGreaterThan(20);

    const human = runCliCmd(["inspect", puc19Path]);
    expect(human.status).toBe(0);
    expect(human.stdout).toContain("pUC19");
    expect(human.stdout).toContain("2,686 bp");
  });

  it("converts .pstash.json <-> .dna <-> .gb <-> .svg losslessly", () => {
    const dnaOut = path.join(tmpDir, "pUC19_out.dna");
    const gbOut = path.join(tmpDir, "pUC19_out.gb");
    const svgOut = path.join(tmpDir, "pUC19_map.svg");

    const r1 = runCliJson<{ ok: boolean; format: string; length: number }>([
      "convert",
      puc19Path,
      "-o",
      dnaOut,
      "--json",
    ]);
    expect(r1.format).toBe("dna");
    expect(r1.length).toBe(2686);

    const r2 = runCliJson<{ ok: boolean; format: string; length: number }>([
      "convert",
      dnaOut,
      "-o",
      gbOut,
      "--json",
    ]);
    expect(r2.format).toBe("genbank");
    expect(r2.length).toBe(2686);

    const r3 = runCliJson<{ ok: boolean; format: string; sizeBytes: number }>([
      "convert",
      gbOut,
      "-o",
      svgOut,
      "--theme",
      "dark",
      "--json",
    ]);
    expect(r3.format).toBe("svg");
    expect(fs.readFileSync(svgOut, "utf8")).toContain("<svg");
  });

  it("simulates digest with ASCII agarose gel and --json output", () => {
    const json = runCliJson<{
      ok: boolean;
      fragmentCount: number;
      fragmentSizesBp: number[];
      gel: { lanes: unknown[] };
    }>(["digest", puc19Path, "-e", "EcoRI,HindIII", "--gel", "--agarose", "1.0", "--json"]);
    expect(json.ok).toBe(true);
    expect(json.fragmentCount).toBe(2);
    expect(json.fragmentSizesBp[0] + json.fragmentSizesBp[1]).toBe(2686);
    expect(json.gel.lanes).toHaveLength(3);

    const ascii = runCliCmd(["digest", puc19Path, "-e", "EcoRI,HindIII", "--gel"]);
    expect(ascii.status).toBe(0);
    expect(ascii.stdout).toContain("Virtual Agarose Gel");
    expect(ascii.stdout).toContain("Wells");
  });

  it("domesticates BsaI silently and clones via Golden Gate, SDM Y66H, and diffs binary .dna files", () => {
    const domOut = path.join(tmpDir, "InsertDom.pstash.json");
    const dom = runCliJson<{
      ok: boolean;
      sitesRemoved: number;
      sitesRemaining: number;
      proteinIdentityPreserved: boolean;
    }>(["domesticate", insertBsaIPath, "-e", "BsaI", "--organism", "ecoli", "-o", domOut, "--json"]);
    expect(dom.ok).toBe(true);
    expect(dom.sitesRemoved).toBe(1);
    expect(dom.sitesRemaining).toBe(0);
    expect(dom.proteinIdentityPreserved).toBe(true);

    const ggOut = path.join(tmpDir, "GG_product.pstash.json");
    const ggCsv = path.join(tmpDir, "GG_primers.csv");
    const ggProto = path.join(tmpDir, "GG_protocol.md");
    const gg = runCliJson<{
      ok: boolean;
      length: number;
      goldenGateReport: { overallFidelity: number };
    }>([
      "clone",
      "goldengate",
      `${puc19Path}:400-2200`,
      insertBsaIPath,
      "-e",
      "BsaI",
      "-o",
      ggOut,
      "--primers-csv",
      ggCsv,
      "--protocol",
      ggProto,
      "--json",
    ]);
    expect(gg.ok).toBe(true);
    expect(gg.length).toBeGreaterThan(1900);
    expect(gg.goldenGateReport.overallFidelity).toBeGreaterThan(0.8);
    expect(fs.existsSync(ggCsv)).toBe(true);
    expect(fs.existsSync(ggProto)).toBe(true);

    // SDM Y66H on pET28a-eGFP.dna -> save as .dna and run semantic binary diff!
    const bfpDna = path.join(tmpDir, "pET28a-eBFP.dna");
    const sdm = runCliJson<{
      ok: boolean;
      codonChange: { refAa: string; altAa: string };
    }>([
      "clone",
      "sdm",
      egfpPath,
      "--feature",
      "eGFP",
      "--mutation",
      "Y66H",
      "-o",
      bfpDna,
      "--json",
    ]);
    expect(sdm.ok).toBe(true);
    expect(sdm.codonChange.refAa).toBe("Y");
    expect(sdm.codonChange.altAa).toBe("H");

    const diff = runCliJson<{
      ok: boolean;
      identicalSequence: boolean;
      aminoAcidDiffs: Array<{ refAa: string; altAa: string }>;
    }>(["diff", egfpPath, bfpDna, "--json"]);
    expect(diff.ok).toBe(true);
    expect(diff.identicalSequence).toBe(false);
    expect(diff.aminoAcidDiffs.some((d) => d.refAa === "Y" && d.altAa === "H")).toBe(true);
  });

  it("verifies whole-plasmid consensus with exit code 0 for exact match and exit code 1 for mutations", () => {
    const exactFa = path.join(tmpDir, "exact_consensus.fa");
    const rotated = PUC19_CONSTRUCT.sequence.slice(300) + PUC19_CONSTRUCT.sequence.slice(0, 300);
    fs.writeFileSync(exactFa, `>exact\n${rotated}\n`, "utf8");

    const passRes = runCliJson<{ ok: boolean; passed: boolean; coveragePercent: number }>(
      ["verify", puc19Path, exactFa, "--fastq", "--json"],
      0,
    );
    expect(passRes.ok).toBe(true);
    expect(passRes.passed).toBe(true);
    expect(passRes.coveragePercent).toBeGreaterThanOrEqual(99);

    // Introduce point mutation in AmpR coding region -> expect exit code 1!
    const mutatedSeq =
      PUC19_CONSTRUCT.sequence.slice(0, 1900) +
      (PUC19_CONSTRUCT.sequence[1900] === "A" ? "G" : "A") +
      PUC19_CONSTRUCT.sequence.slice(1901);
    const mutFa = path.join(tmpDir, "mutated_consensus.fa");
    fs.writeFileSync(mutFa, `>mutated\n${mutatedSeq}\n`, "utf8");

    const failRes = runCliJson<{ ok: boolean; passed: boolean; variants: unknown[] }>(
      ["verify", puc19Path, mutFa, "--fastq", "--json"],
      1,
    );
    expect(failRes.ok).toBe(false);
    expect(failRes.passed).toBe(false);
    expect(failRes.variants.length).toBeGreaterThan(0);
  });

  it("runs crispr, codon-opt, primers, migrate (dry-run + apply + idempotent), init-agent, git-init, and live WS open", async () => {
    const crispr = runCliJson<{ ok: boolean; guides: Array<{ spacer: string }> }>([
      "crispr",
      egfpPath,
      "--cas",
      "SpCas9",
      "--feature",
      "eGFP",
      "--top",
      "5",
      "--json",
    ]);
    expect(crispr.ok).toBe(true);
    expect(crispr.guides.length).toBeGreaterThan(0);
    expect(crispr.guides.length).toBeLessThanOrEqual(5);

    const opt = runCliJson<{
      ok: boolean;
      proteinIdentityVerified: boolean;
      remainingForbiddenSites: unknown[];
    }>([
      "codon-opt",
      insertBsaIPath,
      "--feature",
      "ReporterCDS",
      "--organism",
      "human",
      "--avoid",
      "BsaI,BsmBI",
      "--seed",
      "7",
      "--json",
    ]);
    expect(opt.ok).toBe(true);
    expect(opt.proteinIdentityVerified).toBe(true);
    expect(opt.remainingForbiddenSites).toHaveLength(0);

    const primerCheck = runCliJson<{ ok: boolean; tm: { tm: number } }>([
      "primers",
      "check",
      "GTAAAACGACGGCCAGTGAATT",
      "--polymerase",
      "q5",
      "--json",
    ]);
    expect(primerCheck.ok).toBe(true);
    expect(primerCheck.tm.tm).toBeGreaterThan(50);

    // Benchling ZIP migration (dry-run, apply, idempotent second run)
    const migrateVault = path.join(tmpDir, "migrated_vault");
    const zipBytes = createZipArchive([
      {
        path: "Vectors/pUC19_Benchling.gb",
        data: encodeUtf8(writeGenBank({ ...PUC19_CONSTRUCT, name: "pUC19_Benchling" })),
      },
      {
        path: "Oligos.csv",
        data: encodeUtf8("Name,Bases,Notes\nSeqF,TGTAAAACGACGGCCAGT,Fwd\n"),
      },
    ]);
    const zipPath = path.join(tmpDir, "benchling.zip");
    fs.writeFileSync(zipPath, zipBytes);

    const dry = runCliJson<{
      ok: boolean;
      dryRun: boolean;
      counts: { constructs: { imported: number } };
    }>(["migrate", "--from", "benchling", zipPath, "--vault", migrateVault, "--dry-run", "--json"]);
    expect(dry.ok).toBe(true);
    expect(dry.dryRun).toBe(true);
    expect(dry.counts.constructs.imported).toBe(1);
    expect(fs.existsSync(migrateVault)).toBe(false);

    const applied = runCliJson<{
      ok: boolean;
      counts: { constructs: { imported: number }; oligos: { imported: number } };
    }>(["migrate", "--from", "benchling", zipPath, "--vault", migrateVault, "--json"]);
    expect(applied.ok).toBe(true);
    expect(applied.counts.constructs.imported).toBe(1);
    expect(applied.counts.oligos.imported).toBe(1);

    const second = runCliJson<{
      ok: boolean;
      counts: { constructs: { imported: number; skipped: number } };
    }>([
      "migrate",
      "--from",
      "benchling",
      zipPath,
      "--vault",
      migrateVault,
      "--conflict",
      "skip",
      "--json",
    ]);
    expect(second.ok).toBe(true);
    expect(second.counts.constructs.imported).toBe(0);
    expect(second.counts.constructs.skipped).toBe(1);

    // init-agent & git-init
    const agentDir = path.join(tmpDir, "agent_docs");
    const initAgent = runCliJson<{ ok: boolean; files: string[]; toolCount: number }>([
      "init-agent",
      "--dir",
      agentDir,
      "--json",
    ]);
    expect(initAgent.ok).toBe(true);
    expect(initAgent.toolCount).toBeGreaterThanOrEqual(35);
    expect(fs.existsSync(path.join(agentDir, "SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(agentDir, "AGENTS.md"))).toBe(true);

    const gitInit = runCliJson<{ ok: boolean; gitattributesPath: string }>([
      "git-init",
      "--dir",
      agentDir,
      "--json",
    ]);
    expect(gitInit.ok).toBe(true);
    expect(fs.readFileSync(gitInit.gitattributesPath, "utf8")).toContain("*.dna diff=snapgene");

    // Live WebSocket `pstash open` verification (use async spawn so test event loop services WS)
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((resolve) => wss.once("listening", resolve));
    const addr = wss.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const received: Array<{ type: string }> = [];
    wss.on("connection", (ws) => {
      ws.on("message", (raw) => {
        received.push(JSON.parse(raw.toString("utf8")) as { type: string });
      });
    });

    const openRaw = await runCliAsync(
      ["open", puc19Path, "--ws-url", `ws://127.0.0.1:${port}`, "--json"],
      { PSTASH_DISABLE_SYNC: "0" },
    );
    expect(openRaw.status).toBe(0);
    const openRes = JSON.parse(openRaw.stdout) as { ok: boolean; delivered: boolean };
    expect(openRes.ok).toBe(true);
    expect(openRes.delivered).toBe(true);
    expect(received.some((m) => m.type === "construct.opened")).toBe(true);

    await new Promise<void>((resolve) => wss.close(() => resolve()));

    // Additional coverage: annotate, textconv, clone gibson, primers design
    const ann = runCliJson<{ ok: boolean; totalFeatureCount: number }>([
      "annotate",
      puc19Path,
      "--replace-existing",
      "--json",
    ]);
    expect(ann.ok).toBe(true);
    expect(ann.totalFeatureCount).toBeGreaterThan(0);

    const tc = runCliCmd(["textconv", egfpPath]);
    expect(tc.status).toBe(0);
    expect(tc.stdout).toContain("Name: pET28a-eGFP");

    const gibson = runCliJson<{ ok: boolean; length: number }>([
      "clone",
      "gibson",
      `${puc19Path}:0-1500`,
      insertBsaIPath,
      "--json",
    ]);
    expect(gibson.ok).toBe(true);
    expect(gibson.length).toBe(1500 + 240);

    const pdesign = runCliJson<{ ok: boolean; pairCount: number }>([
      "primers",
      "design",
      puc19Path,
      "--start",
      "400",
      "--end",
      "900",
      "--polymerase",
      "q5",
      "--json",
    ]);
    expect(pdesign.ok).toBe(true);
    expect(pdesign.pairCount).toBeGreaterThan(0);
  });

  it("executes properly when invoked through a symlink (npm link / npm i -g regression)", () => {
    const symlinkBin = path.join(tmpDir, "pstash-symlink.mjs");
    fs.symlinkSync(CLI_BIN, symlinkBin);

    const res = spawnSync(process.execPath, [symlinkBin, "starters", "--json"], {
      encoding: "utf8",
      env: { ...process.env, NO_COLOR: "1", PSTASH_DISABLE_SYNC: "1" },
    });
    expect(res.status, `stderr: ${res.stderr}`).toBe(0);
    const parsed = JSON.parse(res.stdout) as { ok: boolean; starters: unknown[] };
    expect(parsed.ok).toBe(true);
    expect(parsed.starters.length).toBeGreaterThan(0);
  });

  it("emits valid JSON { ok: false, error } on Commander parse errors when --json is passed", () => {
    const missingOpt = runCliCmd(["convert", "pUC19", "--json"]);
    expect(missingOpt.status).not.toBe(0);
    const parsedMissing = JSON.parse(missingOpt.stdout) as { ok: boolean; error: string };
    expect(parsedMissing.ok).toBe(false);
    expect(parsedMissing.error).toMatch(/output/i);

    const unknownOpt = runCliCmd(["inspect", "pUC19", "--definitely-unknown-flag", "--json"]);
    expect(unknownOpt.status).not.toBe(0);
    const parsedUnknown = JSON.parse(unknownOpt.stdout) as { ok: boolean; error: string };
    expect(parsedUnknown.ok).toBe(false);
    expect(parsedUnknown.error).toMatch(/unknown option/i);
  });

  it("rejects protein constructs in DNA-only commands and blocks invalid numbers/enzymes/enums", () => {
    const protPath = path.join(tmpDir, "egfp.prot");
    fs.writeFileSync(
      protPath,
      writeSnapGene(
        {
          ...PUC19_CONSTRUCT,
          id: "cli-prot-egfp",
          name: "EGFP_Prot",
          topology: "linear",
          moleculeType: "protein",
          sequence: "MVSKGEELFTGVVPILVELDGDVNGHKFSVSGEGEGDATYGKLTLKFICTTGKLPVPWPTLVTTLTYGVQCFSRYPDHMKQHDFFKSAMPEGYVQERTIFFKDDGNYKTRAEVKFEGDTLVNRIELKGIDFKEDGNILGHKLEYNYNSHNVYIMADKQKNGIKVNFKIRHNIEDGSVQLADHYQQNTPIGDGPVLLPDNHYLSTQSALSKDPNEKRDHMVLLEFVTAAGITLGMDELYK",
          features: [],
          primers: [],
          history: [],
          alignments: [],
        },
        { format: "prot" },
      ),
    );

    // Protein rejected across DNA-only commands
    for (const args of [
      ["digest", protPath, "-e", "EcoRI", "--json"],
      ["primers", "design", protPath, "--json"],
      ["domesticate", protPath, "-e", "BsaI", "--json"],
      ["crispr", protPath, "--json"],
      ["codon-opt", protPath, "--organism", "ecoli", "--json"],
      ["convert", protPath, "-o", path.join(tmpDir, "bad.dna"), "--json"],
    ]) {
      const parsed = runCliJson<{ ok: boolean; error: string }>(args, 1);
      expect(parsed.ok).toBe(false);
      expect(parsed.error.length).toBeGreaterThan(0);
    }

    // NaN SDM position rejected cleanly
    const badSdm = runCliJson<{ ok: boolean; error: string }>(
      ["clone", "sdm", "pUC19", "--position", "abc", "--seq", "AAA", "--json"],
      1,
    );
    expect(badSdm.ok).toBe(false);
    expect(badSdm.error).toMatch(/--position/i);

    // Unknown enzyme & negative agarose rejected in digest
    const unknownEnz = runCliJson<{ ok: boolean; error: string }>(
      ["digest", "pUC19", "-e", "EcoR1", "--json"],
      1,
    );
    expect(unknownEnz.ok).toBe(false);
    expect(unknownEnz.error).toMatch(/Unknown restriction enzyme/i);

    const negAgarose = runCliJson<{ ok: boolean; error: string }>(
      ["digest", "pUC19", "-e", "EcoRI", "--agarose", "-5", "--json"],
      1,
    );
    expect(negAgarose.ok).toBe(false);

    // Invalid primer sequence / polymerase / order format rejected
    const badPrimer = runCliJson<{ ok: boolean; error: string }>(
      ["primers", "check", "12345", "--polymerase", "bogus", "--json"],
      1,
    );
    expect(badPrimer.ok).toBe(false);

    const badOrderFmt = runCliJson<{ ok: boolean; error: string }>(
      ["primers", "order", "pUC19", "--format", "bogus", "--json"],
      1,
    );
    expect(badOrderFmt.ok).toBe(false);

    // Virtual starter plasmid rejected for --save without -o and for open
    const starterSave = runCliJson<{ ok: boolean; error: string }>(
      ["annotate", "pUC19", "--save", "--json"],
      1,
    );
    expect(starterSave.ok).toBe(false);
    expect(starterSave.error).toMatch(/virtual starter/i);

    const starterOpen = runCliJson<{ ok: boolean; error: string }>(["open", "pUC19", "--json"], 1);
    expect(starterOpen.ok).toBe(false);
    expect(starterOpen.error).toMatch(/virtual starter/i);

    // Mutually exclusive --ab1 and --fastq rejected
    const bothFlags = runCliJson<{ ok: boolean; error: string }>(
      ["verify", "pUC19", puc19Path, "--ab1", "--fastq", "--json"],
      1,
    );
    expect(bothFlags.ok).toBe(false);
  });

  it("loads .pstash/custom-features.json in `pstash annotate` and prints --help examples", () => {
    const customVault = path.join(tmpDir, "custom_feat_vault");
    fs.mkdirSync(path.join(customVault, ".pstash"), { recursive: true });
    const motif = "ATGAAACGCATTAGCACCACCATTACCACCACCATCACCATTACCACAGGTAACGGTGCGGGCTGA";
    fs.writeFileSync(
      path.join(customVault, ".pstash", "custom-features.json"),
      JSON.stringify([
        {
          id: "cf-1",
          name: "LabCustomTag",
          type: "misc_feature",
          sequence: motif,
          strand: 1,
          color: "#FF00AA",
        },
      ]),
      "utf8",
    );
    const targetFasta = path.join(customVault, "unannotated.fa");
    fs.writeFileSync(targetFasta, `>CustomTest\nAAAAA${motif}TTTTT\n`, "utf8");

    const ann = runCliJson<{
      ok: boolean;
      newFeatures: Array<{ name: string }>;
    }>(["annotate", targetFasta, "--vault", customVault, "--json"]);
    expect(ann.ok).toBe(true);
    expect(ann.newFeatures.some((f) => f.name === "LabCustomTag")).toBe(true);

    // Verify usage examples in --help
    const help = runCliCmd(["--help"]);
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("Examples:");
    expect(help.stdout).toContain("pUC19:400-2200:rc");
  });

  it("preserves untouched multi-record entries across convert, annotate --save, codon-opt, and domesticate; redirects FASTA annotate --save to .pstash.json", () => {
    const rec0 = createBaseConstruct({
      name: "MultiZero",
      sequence:
        "ATGAAACGCATTAGCACCACCATTGGTCTCACCACCATCACCATTACCACAGGTAACGGTGCGGGCTGA",
      topology: "linear",
      moleculeType: "dsDNA",
    });
    rec0.features = [
      {
        id: "cds-0",
        name: "ZeroCds",
        type: "CDS",
        strand: 1,
        segments: [{ start: 0, end: 69 }],
        color: "#22c55e",
      },
    ];
    const rec1 = createBaseConstruct({
      name: "MultiOne",
      sequence:
        "ATGAGAAGGCTAATACCCGGACTAAGAAGGCTAATACCCGGACTAAGAAGGCTAATACCCGGACTATAA",
      topology: "linear",
      moleculeType: "dsDNA",
    });
    rec1.features = [
      {
        id: "cds-1",
        name: "OneCds",
        type: "CDS",
        strand: 1,
        segments: [{ start: 0, end: 69 }],
        color: "#3b82f6",
      },
    ];

    const multiGb = path.join(tmpDir, "cli_multi.gb");
    fs.writeFileSync(
      multiGb,
      `${writeGenBank(rec0).trimEnd()}\n${writeGenBank(rec1).trimEnd()}\n`,
      "utf8",
    );

    // 1. convert multi.gb -o out.fasta converts ALL records
    const outFa = path.join(tmpDir, "cli_multi_out.fasta");
    const convAll = runCliJson<{ ok: boolean; recordCount: number }>([
      "convert",
      multiGb,
      "-o",
      outFa,
      "--json",
    ]);
    expect(convAll.ok).toBe(true);
    expect(convAll.recordCount).toBe(2);
    const parsedOutFa = parseMultipleConstructs(new Uint8Array(fs.readFileSync(outFa)), "cli_multi_out.fasta");
    expect(parsedOutFa.map((r) => r.name)).toEqual(["MultiZero", "MultiOne"]);

    // Converting multi-record into single-record .dna refuses silent truncation
    const convTrunc = runCliJson<{ ok: boolean; error: string }>(
      ["convert", multiGb, "-o", path.join(tmpDir, "bad_multi.dna"), "--json"],
      1,
    );
    expect(convTrunc.ok).toBe(false);
    expect(convTrunc.error).toMatch(/single-record format/i);

    // 2. domesticate record #0 in-place into multi.gb preserves untouched record #1
    const dom = runCliJson<{ ok: boolean; sitesRemoved: number }>([
      "domesticate",
      `${multiGb}#0`,
      "-e",
      "BsaI",
      "-o",
      multiGb,
      "--json",
    ]);
    expect(dom.ok).toBe(true);
    expect(dom.sitesRemoved).toBeGreaterThanOrEqual(1);
    const afterDom = parseMultipleConstructs(new Uint8Array(fs.readFileSync(multiGb)), "cli_multi.gb");
    expect(afterDom.length).toBe(2);
    expect(afterDom[1].name).toBe("MultiOne");
    expect(afterDom[1].sequence).toBe(rec1.sequence);

    // 3. codon-opt record #1 in-place into multi.gb preserves record #0
    const opt = runCliJson<{ ok: boolean; proteinIdentityVerified: boolean }>([
      "codon-opt",
      `${multiGb}#1`,
      "--organism",
      "ecoli",
      "--feature",
      "OneCds",
      "-o",
      multiGb,
      "--json",
    ]);
    expect(opt.ok).toBe(true);
    expect(opt.proteinIdentityVerified).toBe(true);
    const afterOpt = parseMultipleConstructs(new Uint8Array(fs.readFileSync(multiGb)), "cli_multi.gb");
    expect(afterOpt.length).toBe(2);
    expect(afterOpt[0].sequence).toBe(afterDom[0].sequence);
    expect(afterOpt[1].name).toBe("MultiOne");

    // 4. pstash annotate foo.fa --save writes foo.pstash.json and leaves foo.fa untouched
    const rawFa = path.join(tmpDir, "annotate_me.fa");
    const rawFaContent = `>annotate_me\n${PUC19_CONSTRUCT.sequence}\n`;
    fs.writeFileSync(rawFa, rawFaContent, "utf8");
    const annSave = runCliJson<{
      ok: boolean;
      totalFeatureCount: number;
      savedPath: string;
      warning?: string;
    }>(["annotate", rawFa, "--save", "--json"]);
    expect(annSave.ok).toBe(true);
    expect(annSave.totalFeatureCount).toBeGreaterThan(0);
    expect(annSave.savedPath).toBe(path.join(tmpDir, "annotate_me.pstash.json"));
    expect(annSave.warning).toMatch(/FASTA/i);
    expect(fs.readFileSync(rawFa, "utf8")).toBe(rawFaContent);
    const savedAnn = JSON.parse(fs.readFileSync(annSave.savedPath, "utf8")) as Construct;
    expect(savedAnn.features.length).toBe(annSave.totalFeatureCount);
  });

  it("handles reverse-strand codon-opt, batch filename dedup, RNA->.dna rejection, ladder validation, primers --start, parsePartSpec :rc:range, verify --mode, and strict --port", () => {
    // 1. Reverse-strand CDS codon-opt preserves 100% protein identity
    const codingSeq =
      "ATGAGAAGGCTAATACCCGGACTAAGAAGGCTAATACCCGGACTAAGAAGGCTAATACCCGGACTATAA";
    const flank = "GGATCCATCGATCG";
    const revCds = createBaseConstruct({
      name: "CliRevCds",
      sequence: flank + reverseComplement(codingSeq) + flank,
      topology: "linear",
      moleculeType: "dsDNA",
    });
    revCds.features = [
      {
        id: "rev-1",
        name: "RevORF",
        type: "CDS",
        strand: -1,
        segments: [{ start: flank.length, end: flank.length + codingSeq.length }],
        color: "#22c55e",
      },
    ];
    const revIn = path.join(tmpDir, "cli_rev.pstash.json");
    const revOut = path.join(tmpDir, "cli_rev_opt.pstash.json");
    fs.writeFileSync(revIn, writePstash(revCds), "utf8");
    const expectedAa = translateFeature(revCds, revCds.features[0]);

    const revOpt = runCliJson<{ ok: boolean; proteinIdentityVerified: boolean; codonsChanged: number }>([
      "codon-opt",
      revIn,
      "--feature",
      "RevORF",
      "--organism",
      "ecoli",
      "-o",
      revOut,
      "--json",
    ]);
    expect(revOpt.ok).toBe(true);
    expect(revOpt.proteinIdentityVerified).toBe(true);
    expect(revOpt.codonsChanged).toBeGreaterThan(0);
    const revAfter = JSON.parse(fs.readFileSync(revOut, "utf8")) as Construct;
    expect(translateFeature(revAfter, revAfter.features[0])).toBe(expectedAa);

    // 2. CLI clone batch deduplicates colliding filenames
    const p1 = path.join(tmpDir, "dup_p1.pstash.json");
    const p2 = path.join(tmpDir, "dup_p2.pstash.json");
    fs.writeFileSync(
      p1,
      writePstash(
        createBaseConstruct({
          name: "SamePart",
          sequence: "GCTAGCTAGCTAGCTAGCTAGCTAGCTAGCTAGCTAGCTAGCTAGCTAGCTAGCTAGCTAGCTAGCTA",
          topology: "linear",
          moleculeType: "dsDNA",
        }),
      ),
      "utf8",
    );
    fs.writeFileSync(
      p2,
      writePstash(
        createBaseConstruct({
          name: "SamePart",
          sequence: "CGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGATCGAT",
          topology: "linear",
          moleculeType: "dsDNA",
        }),
      ),
      "utf8",
    );
    const batchDir = path.join(tmpDir, "cli_batch_dedup");
    const batch = runCliJson<{ ok: boolean; totalCombinations: number; writtenFiles: string[] }>([
      "clone",
      "batch",
      `${puc19Path}:400-1800`,
      "--method",
      "gibson",
      "--slot",
      `gene=${p1},${p2}`,
      "-o",
      batchDir,
      "--json",
    ]);
    expect(batch.ok).toBe(true);
    expect(batch.totalCombinations).toBe(2);
    expect(new Set(batch.writtenFiles).size).toBe(2);
    for (const f of batch.writtenFiles) {
      expect(fs.existsSync(f)).toBe(true);
    }

    // 3. Reject exporting RNA as SnapGene .dna (suggest .rna)
    const rnaPath = path.join(tmpDir, "test_guide.pstash.json");
    fs.writeFileSync(
      rnaPath,
      writePstash(
        createBaseConstruct({
          name: "TestGuideRNA",
          sequence: "GGGCGAUUCGAAGCUUAGCCGAUCGUAGCUAGCUAGCUAGCUA",
          topology: "linear",
          moleculeType: "RNA",
        }),
      ),
      "utf8",
    );
    const rnaToDna = runCliJson<{ ok: boolean; error: string }>(
      ["convert", rnaPath, "-o", path.join(tmpDir, "bad_rna.dna"), "--json"],
      1,
    );
    expect(rnaToDna.ok).toBe(false);
    expect(rnaToDna.error).toMatch(/\.rna/i);

    // 4. Reject unknown --ladder in digest
    const badLadder = runCliJson<{ ok: boolean; error: string }>(
      ["digest", "pUC19", "-e", "EcoRI", "--gel", "--ladder", "bogus_ladder", "--json"],
      1,
    );
    expect(badLadder.ok).toBe(false);
    expect(badLadder.error).toMatch(/--ladder/i);

    // 5. primers design --start <n> without --end keeps start and defaults end = min(len, start + 500)
    const startOnly = runCliJson<{ ok: boolean; targetStart: number; targetEnd: number }>([
      "primers",
      "design",
      puc19Path,
      "--start",
      "600",
      "--json",
    ]);
    expect(startOnly.ok).toBe(true);
    expect(startOnly.targetStart).toBe(600);
    expect(startOnly.targetEnd).toBe(1100);

    // 6. parsePartSpec accepts both file:start-end:rc AND file:rc:start-end
    const gib1 = runCliJson<{ ok: boolean; length: number }>([
      "clone",
      "gibson",
      `${puc19Path}:0-1500`,
      `${insertBsaIPath}:0-180:rc`,
      "--json",
    ]);
    const gib2 = runCliJson<{ ok: boolean; length: number }>([
      "clone",
      "gibson",
      `${puc19Path}:0-1500`,
      `${insertBsaIPath}:rc:0-180`,
      "--json",
    ]);
    expect(gib1.ok).toBe(true);
    expect(gib2.ok).toBe(true);
    expect(gib1.length).toBe(1680);
    expect(gib2.length).toBe(1680);

    // 7. verify supports --mode consensus|read_pile|auto and rejects invalid --mode
    const consensusFa = path.join(tmpDir, "mode_consensus.fasta");
    fs.writeFileSync(consensusFa, `>consensus\n${PUC19_CONSTRUCT.sequence}\n`, "utf8");
    const verMode = runCliJson<{ ok: boolean; passed: boolean }>([
      "verify",
      puc19Path,
      consensusFa,
      "--mode",
      "consensus",
      "--json",
    ]);
    expect(verMode.ok).toBe(true);
    expect(verMode.passed).toBe(true);

    const badMode = runCliJson<{ ok: boolean; error: string }>(
      ["verify", puc19Path, consensusFa, "--mode", "invalid_mode", "--json"],
      1,
    );
    expect(badMode.ok).toBe(false);
    expect(badMode.error).toMatch(/--mode/i);

    // 8. pstash mcp --http --port 0abc rejected strictly
    const badMcpPort = runCliCmd(["mcp", "--http", "--port", "0abc"]);
    expect(badMcpPort.status).not.toBe(0);
    expect(badMcpPort.stderr).toMatch(/Invalid --port/i);
  });

  it("assembles overlapping Sanger .ab1 traces via `pstash contig` and `pstash verify --contig`", () => {
    const buildAb1 = (sequence: string, sampleName = "sanger_read"): Uint8Array => {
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
      hv.setUint32(26, dataOffset, false);
      return concatBytes([header, ...payloadChunks, dirBytes]);
    };

    const circleSeq = PUC19_CONSTRUCT.sequence.slice(0, 450);
    const ab1A = path.join(tmpDir, "c_fwd1.ab1");
    const ab1B = path.join(tmpDir, "c_rev2.ab1");
    const ab1C = path.join(tmpDir, "c_wrap3.ab1");
    fs.writeFileSync(ab1A, buildAb1(circleSeq.slice(0, 210), "c_fwd1"));
    fs.writeFileSync(ab1B, buildAb1(reverseComplement(circleSeq.slice(140, 350)), "c_rev2"));
    fs.writeFileSync(ab1C, buildAb1(circleSeq.slice(280, 450) + circleSeq.slice(0, 70), "c_wrap3"));

    // 1. De novo circular closure + --out GenBank
    const deNovoOut = path.join(tmpDir, "contig_denovo.gb");
    const deNovoRes = runCliJson<{
      ok: boolean;
      mode: string;
      placedTraces: number;
      primaryContig: { sequence: string; topology: string; isCircularClosed: boolean };
      outputPath: string;
    }>(["contig", ab1A, ab1B, ab1C, "--mode", "de_novo", "--name", "CliContig450", "-o", deNovoOut, "--json"]);
    expect(deNovoRes.ok).toBe(true);
    expect(deNovoRes.mode).toBe("de_novo");
    expect(deNovoRes.placedTraces).toBe(3);
    expect(deNovoRes.primaryContig.topology).toBe("circular");
    expect(deNovoRes.primaryContig.isCircularClosed).toBe(true);
    expect(deNovoRes.primaryContig.sequence).toHaveLength(450);
    expect(fs.existsSync(deNovoOut)).toBe(true);

    // 2. Small circular plasmid >1x self-wrap folding (single read spanning 260 bp of 180-bp circle)
    const miniCircle = PUC19_CONSTRUCT.sequence.slice(100, 280);
    const wrapReadPath = path.join(tmpDir, "mini_wrap.ab1");
    fs.writeFileSync(wrapReadPath, buildAb1(miniCircle + miniCircle.slice(0, 80), "mini_wrap"));
    const wrapRes = runCliJson<{
      ok: boolean;
      placedTraces: number;
      primaryContig: { sequence: string; topology: string; isCircularClosed: boolean };
    }>(["contig", wrapReadPath, "--mode", "de_novo", "--json"]);
    expect(wrapRes.ok).toBe(true);
    expect(wrapRes.placedTraces).toBe(1);
    expect(wrapRes.primaryContig.isCircularClosed).toBe(true);
    expect(wrapRes.primaryContig.sequence).toHaveLength(180);

    // 3. Reference-guided + --transfer-features + pstash verify --contig
    const refConstruct: Construct = {
      ...createBaseConstruct({
        name: "CliRef450",
        sequence: circleSeq,
        topology: "circular",
        moleculeType: "dsDNA",
      }),
      features: [
        {
          id: "cli-feat-1",
          name: "CliMarker",
          type: "misc_feature",
          segments: [{ start: 40, end: 190 }],
          strand: 1,
          color: "#10b981",
        },
      ],
    };
    const refGbPath = path.join(tmpDir, "cli_ref450.gb");
    fs.writeFileSync(refGbPath, writeGenBank(refConstruct), "utf8");

    const guidedOut = path.join(tmpDir, "contig_guided.gb");
    const guidedRes = runCliJson<{
      ok: boolean;
      mode: string;
      referenceComparison: { passed: boolean; status: string; variants: unknown[] };
    }>([
      "contig",
      ab1A,
      ab1B,
      ab1C,
      "--reference",
      refGbPath,
      "--mode",
      "reference_guided",
      "--transfer-features",
      "-o",
      guidedOut,
      "--json",
    ]);
    expect(guidedRes.ok).toBe(true);
    expect(guidedRes.mode).toBe("reference_guided");
    expect(guidedRes.referenceComparison.passed).toBe(true);
    expect(guidedRes.referenceComparison.status).toBe("verified");
    expect(guidedRes.referenceComparison.variants).toHaveLength(0);
    const guidedParsed = parseMultipleConstructs(new Uint8Array(fs.readFileSync(guidedOut)), "contig_guided.gb");
    expect(guidedParsed[0].features.some((f) => f.name === "CliMarker")).toBe(true);

    // 4. pstash verify <ref> <traces...> --contig --json
    const verifyContigRes = runCliJson<{
      ok: boolean;
      mode: string;
      passed: boolean;
      status: string;
      variants: unknown[];
    }>(["verify", refGbPath, ab1A, ab1B, ab1C, "--contig", "--json"]);
    expect(verifyContigRes.ok).toBe(true);
    expect(verifyContigRes.mode).toBe("sanger_contig");
    expect(verifyContigRes.passed).toBe(true);
    expect(verifyContigRes.status).toBe("verified");
    expect(verifyContigRes.variants).toHaveLength(0);

    // 5. Reference mismatch -> non-zero exit code (1)
    const flipped = circleSeq[25] === "A" ? "T" : "A";
    const mutSeq = circleSeq.slice(0, 25) + flipped + circleSeq.slice(26);
    const mutGbPath = path.join(tmpDir, "cli_ref450_mut.gb");
    fs.writeFileSync(
      mutGbPath,
      writeGenBank(
        createBaseConstruct({
          name: "CliRefMut450",
          sequence: mutSeq,
          topology: "circular",
          moleculeType: "dsDNA",
        }),
      ),
      "utf8",
    );
    const mismatchProc = runCliCmd([
      "contig",
      ab1A,
      ab1B,
      ab1C,
      "--reference",
      mutGbPath,
      "--mode",
      "reference_guided",
      "--json",
    ]);
    expect(mismatchProc.status).toBe(1);
    const mismatchJson = JSON.parse(mismatchProc.stdout) as {
      ok: boolean;
      referenceComparison: { passed: boolean; status: string; variants: unknown[] };
    };
    expect(mismatchJson.ok).toBe(false);
    expect(mismatchJson.referenceComparison.passed).toBe(false);
    expect(mismatchJson.referenceComparison.status).toBe("mismatches");
    expect(mismatchJson.referenceComparison.variants.length).toBeGreaterThanOrEqual(1);
  });

  it("L2.14: preserves rawEntries & deduplicates colliding filenames in migrate --keep-original, and enforces strict --port in install-agent", () => {
    // 1. migrate --keep-original preserves raw .plist bytes (even bplist00) and deduplicates colliding filenames
    const dirA = path.join(tmpDir, "mig_dir_a");
    const dirB = path.join(tmpDir, "mig_dir_b");
    const origVault = path.join(tmpDir, "mig_keep_orig_vault");
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });

    const seqA = writeGenBank({ ...PUC19_CONSTRUCT, id: "dup-a", name: "DupA" });
    const seqB = writeGenBank({ ...PET28A_EGFP_CONSTRUCT, id: "dup-b", name: "DupB" });
    const fileA = path.join(dirA, "shared_vector.gb");
    const fileB = path.join(dirB, "shared_vector.gb");
    fs.writeFileSync(fileA, seqA, "utf8");
    fs.writeFileSync(fileB, seqB, "utf8");

    // Also include a binary-prefixed .plist file (on macOS plutil converts it for parsing, while originals/ must retain raw bplist00 bytes)
    const rawPlistBytes = Buffer.from("bplist00_synthetic_raw_bytes", "utf8");
    const plistFile = path.join(dirA, "com.snapgene.prefs.plist");
    fs.writeFileSync(plistFile, rawPlistBytes);

    const migRes = runCliJson<{
      ok: boolean;
      counts: { constructs: { imported: number } };
    }>([
      "migrate",
      "--from",
      "snapgene",
      fileA,
      fileB,
      plistFile,
      "--vault",
      origVault,
      "--keep-original",
      "--json",
    ]);
    expect(migRes.counts.constructs.imported).toBe(2);

    const origDir = path.join(origVault, "originals");
    expect(fs.existsSync(path.join(origDir, "shared_vector.gb"))).toBe(true);
    expect(fs.existsSync(path.join(origDir, "shared_vector-1.gb"))).toBe(true);
    expect(fs.readFileSync(path.join(origDir, "shared_vector.gb"), "utf8")).toBe(seqA);
    expect(fs.readFileSync(path.join(origDir, "shared_vector-1.gb"), "utf8")).toBe(seqB);
    expect(
      fs.readFileSync(path.join(origDir, "com.snapgene.prefs.plist")).equals(rawPlistBytes),
    ).toBe(true);

    // 2. install-agent rejects non-numeric --port suffixes like 47822abc and 0abc
    for (const badPort of ["47822abc", "0abc", "3.14", "0", "70000", ""]) {
      const badPortRes = runCliCmd([
        "install-agent",
        "claude-code",
        "--config-dir",
        path.join(tmpDir, "agent_cfg"),
        "--port",
        badPort,
        "--dry-run",
        "--json",
      ]);
      expect(badPortRes.status).toBe(1);
      const parsedErr = JSON.parse(badPortRes.stdout) as { ok: boolean; error: string };
      expect(parsedErr.ok).toBe(false);
      expect(parsedErr.error).toMatch(/Invalid --port/i);
    }
  });

  it("validates `pstash notion-sync` CLI flags and runs 2-way vault <-> Notion DB sync via runNotionSync", async () => {
    const helpRes = runCliCmd(["notion-sync", "--help"]);
    expect(helpRes.status).toBe(0);
    expect(helpRes.stdout).toContain("--db");
    expect(helpRes.stdout).toContain("--direction");
    expect(helpRes.stdout).toContain("--dry-run");

    const missingDb = runCliCmd(["notion-sync", "--json"]);
    expect(missingDb.status).not.toBe(0);
    expect(JSON.parse(missingDb.stdout).ok).toBe(false);

    const badDir = runCliJson<{ ok: boolean; error: string }>(
      ["notion-sync", "--db", "db-123", "--direction", "sideways", "--json"],
      2,
    );
    expect(badDir.ok).toBe(false);
    expect(badDir.error).toMatch(/--direction/i);

    const missingEnv = runCliJson<{ ok: boolean; error: string }>(
      ["notion-sync", "--db", "db-123", "--env", "PSTASH_MISSING_NOTION_TOK", "--json"],
      1,
    );
    expect(missingEnv.ok).toBe(false);
    expect(missingEnv.error).toMatch(/PSTASH_MISSING_NOTION_TOK/);

    // End-to-end runNotionSync with temp vault + mocked HttpTransport + env var token
    const notionVault = path.join(tmpDir, "notion_sync_vault");
    fs.mkdirSync(notionVault, { recursive: true });
    fs.writeFileSync(
      path.join(notionVault, "pUC19.pstash.json"),
      writePstash(PUC19_CONSTRUCT),
      "utf8",
    );

    const dbId = "99999999-8888-7777-6666-555555555555";
    const schemaProps: Record<string, unknown> = { Name: { type: "title", title: {} } };
    const createdPages: string[] = [];

    const transport: HttpTransport = async (req) => {
      const cleanPath = req.url.replace("https://api.notion.com/v1", "").split("?")[0];
      if (cleanPath === `/databases/${dbId}` && req.method === "GET") {
        return {
          status: 200,
          ok: true,
          text: JSON.stringify({
            id: dbId,
            title: [{ plain_text: "CLI Registry" }],
            properties: schemaProps,
          }),
        };
      }
      if (cleanPath === `/databases/${dbId}` && req.method === "PATCH") {
        const patch = JSON.parse(req.body ?? "{}") as { properties: Record<string, Record<string, unknown>> };
        for (const [k, v] of Object.entries(patch.properties)) {
          schemaProps[k] = { type: Object.keys(v)[0], ...v };
        }
        return { status: 200, ok: true, text: JSON.stringify({ id: dbId, properties: schemaProps }) };
      }
      if (cleanPath === `/databases/${dbId}/query` && req.method === "POST") {
        return {
          status: 200,
          ok: true,
          text: JSON.stringify({
            has_more: false,
            results: [
              {
                id: "cli-remote-row",
                url: "https://notion.so/cliremote",
                last_edited_time: "2026-12-17T12:00:00.000Z",
                properties: {
                  Name: { type: "title", title: [{ plain_text: "pCliRemote" }] },
                  "pStash ID": { type: "rich_text", rich_text: [{ plain_text: "cli-remote-1" }] },
                  Topology: { type: "select", select: { name: "circular" } },
                },
              },
            ],
          }),
        };
      }
      if (cleanPath === "/blocks/cli-remote-row/children" && req.method === "GET") {
        return {
          status: 200,
          ok: true,
          text: JSON.stringify({
            has_more: false,
            results: [
              {
                type: "code",
                code: {
                  language: "plain text",
                  rich_text: [{ plain_text: "ATGCGATCGATCGATCGATCGATC" }],
                },
              },
            ],
          }),
        };
      }
      if (cleanPath === "/pages" && req.method === "POST") {
        const body = JSON.parse(req.body ?? "{}") as {
          properties: { Name?: { title?: Array<{ text?: { content?: string } }> } };
        };
        const title = body.properties.Name?.title?.[0]?.text?.content ?? "";
        createdPages.push(title);
        return {
          status: 200,
          ok: true,
          text: JSON.stringify({ id: `cli-page-${createdPages.length}`, url: "https://notion.so/p" }),
        };
      }
      return { status: 200, ok: true, text: "{}" };
    };

    const prevToken = process.env.PSTASH_NOTION_TOKEN;
    process.env.PSTASH_NOTION_TOKEN = "ntn_cli_env_token";
    try {
      const dry = await runNotionSync({
        db: dbId,
        envVar: "PSTASH_NOTION_TOKEN",
        vault: notionVault,
        direction: "both",
        dryRun: true,
        transport,
      });
      expect(dry.ok).toBe(true);
      expect(dry.dryRun).toBe(true);
      expect(dry.created).toBe(1);
      expect(dry.pulled).toBe(1);
      expect(createdPages).toHaveLength(0);
      expect(fs.existsSync(path.join(notionVault, "pCliRemote.pstash.json"))).toBe(false);

      const applied = await runNotionSync({
        db: dbId,
        envVar: "PSTASH_NOTION_TOKEN",
        vault: notionVault,
        direction: "both",
        dryRun: false,
        transport,
      });
      expect(applied.ok).toBe(true);
      expect(applied.dryRun).toBe(false);
      expect(applied.created).toBe(1);
      expect(applied.pulled).toBe(1);
      expect(createdPages).toEqual(["pUC19"]);
      expect(applied.savedPaths).toEqual(["pCliRemote.pstash.json"]);
      expect(fs.existsSync(path.join(notionVault, "pCliRemote.pstash.json"))).toBe(true);
    } finally {
      if (prevToken === undefined) {
        delete process.env.PSTASH_NOTION_TOKEN;
      } else {
        process.env.PSTASH_NOTION_TOKEN = prevToken;
      }
    }
  });

  it("pstash order: plan (table + slices + reuse of a past sheet + save constructs), export, check-twist, check-idt, import", () => {
    const dna = (n: number, seed: number) => {
      let x = seed;
      let out = "";
      for (let i = 0; i < n; i++) {
        x = (x * 1103515245 + 12345) & 0x7fffffff;
        out += "ACGT"[(x >> 16) & 3];
      }
      return out;
    };
    const dir = path.join(tmpDir, "order");
    const vault = path.join(dir, "vault");
    fs.mkdirSync(vault, { recursive: true });
    const insert = `GAATTC${dna(330, 21)}AAGCTT`;
    const frag = dna(420, 41);
    const table = path.join(dir, "constructs.tsv");
    fs.writeFileSync(
      table,
      [
        "construct_id\tstrategy\tbackbone\tinsert\tenzymes\tverify_enzymes\tfwd_primer\trev_primer",
        `A1\trestriction_swap\tpUC19\t${insert}\tEcoRI+HindIII\tEcoRI;HindIII\t\t`,
        `A2\tpcr_amplicon\tpUC19\t\t\t\t${PUC19_CONSTRUCT.sequence.slice(1000, 1025)}\t${reverseComplement(PUC19_CONSTRUCT.sequence.slice(1500, 1525))}`,
        `A3\tgibson\tpUC19:1-2000\tpET28a-eGFP:1500-2300:rc\t\t\t\t`,
        `A4\tdirect_fragment\t\t${frag}\t\t\t\t`,
      ].join("\n") + "\n",
    );
    const out1 = path.join(dir, "out1");
    const plan = runCliJson<{
      ok: boolean;
      constructs: Array<{ constructId: string; qcStatus: string; productBp: number }>;
      files: string[];
      outDir: string;
      orderBlocks: Array<{ bucket: string; ordered: number }>;
      savedConstructs: Array<{ id: string; path: string }>;
    }>(["order", "plan", table, "--out", out1, "--vault", vault, "--save-constructs", "--json"]);
    const run1 = plan.outDir;
    expect(path.dirname(run1)).toBe(out1);
    expect(path.basename(run1)).toMatch(/^run-\d{8}T\d{6}Z-[0-9a-f]{8}$/);
    expect(plan.ok).toBe(true);
    for (const c of plan.constructs) expect(c.qcStatus, c.constructId).toMatch(/^(OK|WARN)/);
    expect(plan.constructs[1].productBp).toBe(525);
    for (const f of ["idt_oligos.csv", "twist_gene_fragments.csv", "pcr_reactions.tsv", "cloning_summary.tsv", "expected_gel.svg", "order_summary.md", "order_ledger.json"]) {
      expect(plan.files).toContain(f);
      expect(fs.existsSync(path.join(run1, f)), f).toBe(true);
    }
    const ledger = JSON.parse(fs.readFileSync(path.join(run1, "order_ledger.json"), "utf8")) as { input: { sha256: string }; emitted: Array<{ file: string; sha256: string }> };
    expect(ledger.input.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(ledger.emitted.length).toBeGreaterThan(5);
    expect(plan.savedConstructs.length).toBe(4);
    for (const s of plan.savedConstructs) expect(fs.existsSync(s.path)).toBe(true);

    // the sheets just produced count as owned: nothing is ordered twice
    const out2 = path.join(dir, "out2");
    const again = runCliJson<{ ok: boolean; orderBlocks: Array<{ ordered: number }>; files: string[] }>([
      "order", "plan", table, "--out", out2,
      "--inventory", path.join(run1, "idt_oligos.csv"), "--inventory", path.join(run1, "twist_gene_fragments.csv"), "--json",
    ]);
    expect(again.orderBlocks.every((b) => b.ordered === 0)).toBe(true);
    expect(again.files.some((f) => /^(idt_|twist_)/.test(f))).toBe(false);

    // flag combinations and bad input
    expect(runCliCmd(["order", "plan", table, "--out", path.join(dir, "o3"), "--save-constructs", "--json"]).stdout).toMatch(/needs --vault/);
    expect(runCliCmd(["order", "plan", table, "--out", path.join(dir, "o3"), "--sync", "--json"]).stdout).toMatch(/--save-constructs/);
    const badTable = path.join(dir, "bad.tsv");
    fs.writeFileSync(badTable, "name\tstrategy\nX\tnope\n");
    const bad = runCliCmd(["order", "plan", badTable, "--out", path.join(dir, "o4"), "--json"]);
    expect(bad.status).toBe(1);
    expect(bad.stdout).toMatch(/unknown strategy/);

    // export: fail closed, reuse, injection
    const items = path.join(dir, "items.csv");
    fs.writeFileSync(items, `Name,Sequence\nf1,${frag}\nf2,${dna(100, 3)}\n`);
    const short = runCliCmd(["order", "export", items, "--format", "twist_gene_fragments_csv", "--json"]);
    expect(short.status).toBe(1);
    expect(short.stdout).toMatch(/outside the Twist gene fragment range/);
    fs.writeFileSync(items, `Name,Sequence\nf1,${frag}\n`);
    const exp = runCliJson<{ ok: boolean; ordered: string[]; written: string[] }>(["order", "export", items, "--format", "twist_gene_fragments_csv", "--out", path.join(dir, "tw.csv"), "--json"]);
    expect(exp.ordered).toEqual(["f1"]);
    expect(fs.readFileSync(path.join(dir, "tw.csv"), "utf8")).toBe(`Name,Sequence\nf1,${frag}\n`);
    const owned = runCliJson<{ ordered: string[]; reused: Array<{ name: string }> }>(["order", "export", items, "--format", "twist_gene_fragments_csv", "--inventory", path.join(dir, "tw.csv"), "--json"]);
    expect(owned.ordered).toEqual([]);
    expect(owned.reused[0].name).toBe("f1");
    fs.writeFileSync(items, `Name,Sequence\n=cmd|calc,${dna(30, 2)}\n`);
    expect(runCliCmd(["order", "export", items, "--format", "idt_bulk_csv", "--json"]).status).toBe(1);

    // check-twist / check-idt
    const fa = path.join(dir, "blocks.fasta");
    fs.writeFileSync(fa, `>ok_block\n${dna(400, 9)}\n>short_block\n${dna(100, 9)}\n>homopolymer\n${dna(200, 6)}AAAAAAAAAAAA${dna(200, 7)}\n`);
    // a FAIL result exits 1 so scripts can gate on it; the JSON is still printed
    const twRun = runCliCmd(["order", "check-twist", fa, "--json", "--out", path.join(dir, "tw_limits.tsv")]);
    expect(twRun.status).toBe(1);
    const tw = JSON.parse(twRun.stdout) as { ok: boolean; counts: { fail: number }; reports: Array<{ name: string; overall: string }> };
    expect(tw.counts.fail).toBeGreaterThanOrEqual(1);
    expect(tw.ok).toBe(false); // ok matches the non-zero exit code
    expect(tw.reports.find((r) => r.name === "short_block")!.overall).toBe("FAIL");
    expect(fs.readFileSync(path.join(dir, "tw_limits.tsv"), "utf8").split("\n")[0]).toContain("avg_GC_pct");
    const idt = JSON.parse(runCliCmd(["order", "check-idt", fa, "--kind", "gblock", "--json"]).stdout) as { basis: string; reports: Array<{ name: string; overall: string; atHomopolymerStatus: string }> };
    expect(idt.basis).toBe("offline_published_guidelines");
    expect((idt as unknown as { ok: boolean }).ok).toBe(false);
    expect(idt.reports.find((r) => r.name === "short_block")!.overall).toBe("FAIL");
    expect(idt.reports.find((r) => r.name === "homopolymer")!.atHomopolymerStatus).toBe("FLAG");
    const goodFa = path.join(dir, "good.fasta");
    fs.writeFileSync(goodFa, `>g\n${dna(400, 9)}\n`);
    const good = runCliCmd(["order", "check-idt", goodFa, "--kind", "gblock", "--json"]);
    expect(JSON.parse(good.stdout).ok).toBe(good.status === 0);
    expect(runCliCmd(["order", "check-idt", fa, "--kind", "bogus", "--json"]).status).toBe(1);
    const human = runCliCmd(["order", "check-idt", fa, "--kind", "gblock"]);
    expect(human.stdout).toMatch(/not the live IDT Complexity Score/);

    // import: oligos and fragments go into the vault once
    const sheet = path.join(dir, "past_order.csv");
    fs.writeFileSync(sheet, `Name,Sequence\nolA,${dna(24, 11)}\nolB,${dna(30, 12)}\nfragX,${dna(400, 13)}\n`);
    const dry = runCliJson<{ addedOligos: string[]; addedConstructs: string[] }>(["order", "import", sheet, "--vault", vault, "--dry-run", "--json"]);
    expect(dry.addedOligos).toEqual(["olA", "olB"]);
    expect(fs.existsSync(path.join(vault, "oligos.json"))).toBe(false);
    const imp = runCliJson<{ addedOligos: string[]; addedConstructs: string[]; skippedExisting: unknown[] }>(["order", "import", sheet, "--vault", vault, "--json"]);
    expect(imp.addedOligos).toEqual(["olA", "olB"]);
    expect(imp.addedConstructs).toEqual(["fragX"]);
    const oligos = JSON.parse(fs.readFileSync(path.join(vault, "oligos.json"), "utf8")) as Array<{ name: string }>;
    expect(oligos.map((o) => o.name)).toEqual(["olA", "olB"]);
    const second = runCliJson<{ addedOligos: string[]; addedConstructs: string[]; skippedExisting: unknown[] }>(["order", "import", sheet, "--vault", vault, "--json"]);
    expect(second.addedOligos).toEqual([]);
    expect(second.addedConstructs).toEqual([]);
    expect(second.skippedExisting).toHaveLength(3);
    // a paired primer sheet imports, counts as inventory and can be checked
    const paired = path.join(dir, "paired.tsv");
    fs.writeFileSync(paired, `new_name_rt\trt_primer_5to3\tnew_name_fwd\tfwd_primer_5to3\nPR_RT\t${dna(28, 31)}\tPR_F\t${dna(26, 32)}\n`);
    const pairImp = runCliJson<{ addedOligos: string[] }>(["order", "import", paired, "--vault", vault, "--json"]);
    expect(pairImp.addedOligos).toEqual(["PR_RT", "PR_F"]);
    const pairChk = JSON.parse(runCliCmd(["order", "check-idt", paired, "--kind", "oligo", "--json"]).stdout) as { reports: Array<{ name: string; oligoClass: string }> };
    expect(pairChk.reports.map((r) => r.name)).toEqual(["PR_RT", "PR_F"]);
    expect(pairChk.reports[0].oligoClass).toBe("standard");
    // names a spreadsheet would read as a formula are skipped with a warning, not imported
    const evil = path.join(dir, "evil.csv");
    fs.writeFileSync(evil, `Name,Sequence\n=cmd|calc,${dna(24, 61)}\n"=1+1",${dna(24, 62)}\nsafe_one,${dna(24, 63)}\n`);
    const evilImp = runCliJson<{ addedOligos: string[]; warnings: string[] }>(["order", "import", evil, "--vault", vault, "--json"]);
    expect(evilImp.addedOligos).toEqual(["safe_one"]);
    expect(evilImp.warnings.filter((w) => /formula character/.test(w))).toHaveLength(2);
    // imported oligos are now owned for a later plan
    const withVault = runCliJson<{ reusedItems: Array<{ status: string; name: string }> }>([
      "order", "plan", path.join(dir, "constructs.tsv"), "--out", path.join(dir, "o5"), "--vault", vault, "--json",
    ]);
    expect(withVault.reusedItems.some((r) => r.status === "HAVE_IT" && r.name === "A4")).toBe(true);
  });

  it("pstash order plan publishes each run as its own atomic directory (no stale sheets, no partial runs)", async () => {
    const dna = (n: number, seed: number) => {
      let x = seed;
      let out = "";
      for (let i = 0; i < n; i++) {
        x = (x * 1103515245 + 12345) & 0x7fffffff;
        out += "ACGT"[(x >> 16) & 3];
      }
      return out;
    };
    const { publishOrderRunDirectory } = await import("./commands/order");
    const dir = path.join(tmpDir, "order-atomic");
    const base = path.join(dir, "base");
    fs.mkdirSync(base, { recursive: true });
    fs.writeFileSync(path.join(base, "user-notes.txt"), "keep me");
    const spec = path.join(dir, "spec.tsv");
    fs.writeFileSync(
      spec,
      `construct_id\tstrategy\tbackbone\tinsert\tfwd_primer\trev_primer\nF1\tdirect_fragment\t\t${dna(400, 5)}\t\t\nP1\tpcr_amplicon\tpUC19\t\t${PUC19_CONSTRUCT.sequence.slice(1000, 1025)}\t${reverseComplement(PUC19_CONSTRUCT.sequence.slice(1500, 1525))}\n`,
    );
    const r1 = runCliJson<{ outDir: string; files: string[] }>(["order", "plan", spec, "--out", base, "--json"]);
    // second run: everything from run 1 is now owned, so far fewer files are emitted
    const r2 = runCliJson<{ outDir: string; files: string[] }>([
      "order", "plan", spec, "--out", base, "--inventory", path.join(r1.outDir, "idt_oligos.csv"), "--inventory", path.join(r1.outDir, "twist_gene_fragments.csv"), "--json",
    ]);
    expect(r1.outDir).not.toBe(r2.outDir);
    expect(r1.files).toContain("twist_gene_fragments.csv");
    expect(r2.files).not.toContain("twist_gene_fragments.csv");
    expect(r2.files).not.toContain("idt_oligos.csv");
    expect(fs.readdirSync(r2.outDir).sort()).toEqual([...r2.files].sort());
    expect(fs.existsSync(path.join(r1.outDir, "twist_gene_fragments.csv"))).toBe(true);
    expect(fs.readFileSync(path.join(base, "user-notes.txt"), "utf8")).toBe("keep me");
    expect(fs.readdirSync(base).filter((n) => n.startsWith(".pstash-order-stage-"))).toEqual([]);

    // an interrupted run publishes nothing and touches nothing else
    const before = fs.readdirSync(base).sort();
    const r1Files = fs.readdirSync(r1.outDir).sort();
    let calls = 0;
    expect(() =>
      publishOrderRunDirectory(base, { "a.csv": "1", "b.csv": "2", "c.csv": "3" }, {
        onBeforeWriteFile: () => {
          if (++calls === 2) throw new Error("simulated interruption");
        },
      }),
    ).toThrow(/simulated interruption/);
    expect(fs.readdirSync(base).sort()).toEqual(before);
    expect(fs.readdirSync(r1.outDir).sort()).toEqual(r1Files);
    expect(fs.readFileSync(path.join(base, "user-notes.txt"), "utf8")).toBe("keep me");

    // unsafe names and symlinked or non-directory bases are refused
    for (const bad of ["../x", "a/b", "", "a\\b", "x\0y"]) {
      expect(() => publishOrderRunDirectory(base, { [bad]: "x" })).toThrow(/Unsafe output file name/);
    }
    const link = path.join(dir, "linked");
    fs.symlinkSync(base, link);
    expect(() => publishOrderRunDirectory(link, { "a.csv": "1" })).toThrow(/symlink/);
    expect(() => publishOrderRunDirectory(path.join(base, "user-notes.txt"), { "a.csv": "1" })).toThrow(/not a directory/);
    expect(runCliCmd(["order", "plan", spec, "--out", link, "--json"]).status).toBe(1);
  });

  it("Batch 2: supports stdin (-), order -o short flag, domesticate multi-enzyme JSON, and corrupt .dna diagnostics", () => {
    // 1. stdin (`-`) via inspect
    const fastaInput = ">StdinPlasmid\nATGCATGCATGCATGCATGCATGCATGCATGC\n";
    const stdinRes = spawnSync(process.execPath, [CLI_BIN, "inspect", "-", "--json"], {
      input: fastaInput,
      encoding: "utf8",
      env: { ...process.env, NO_COLOR: "1", PSTASH_DISABLE_SYNC: "1" },
    });
    expect(stdinRes.status, stdinRes.stderr).toBe(0);
    const stdinJson = JSON.parse(stdinRes.stdout) as { ok: boolean; name: string; length: number };
    expect(stdinJson.ok).toBe(true);
    expect(stdinJson.name).toBe("StdinPlasmid");
    expect(stdinJson.length).toBe(32);

    // 2. order export `-o` short flag
    const batchDir = fs.mkdtempSync(path.join(tmpDir, "batch2-"));
    const primersCsv = path.join(batchDir, "primers.csv");
    const outCsv = path.join(batchDir, "out_idt.csv");
    fs.writeFileSync(primersCsv, "Name,Sequence\np1,ATGCATGCATGCATGCATGC\n", "utf8");
    const orderJson = runCliJson<{ ok: boolean; written: string[] }>([
      "order",
      "export",
      primersCsv,
      "--format",
      "idt_bulk_csv",
      "-o",
      outCsv,
      "--json",
    ]);
    expect(orderJson.ok).toBe(true);
    expect(fs.existsSync(outCsv)).toBe(true);

    // 3. domesticate multi-enzyme `--json` reports all enzymes
    const domJson = runCliJson<{ ok: boolean; enzyme: string; enzymes: string[] }>([
      "domesticate",
      insertBsaIPath,
      "-e",
      "BsaI,BsmBI",
      "--json",
    ]);
    expect(domJson.ok).toBe(true);
    expect(domJson.enzymes).toEqual(["BsaI", "BsmBI"]);

    // 4. migrate corrupt .dna surfaces failed >= 1 and diagnostic
    const corruptSrc = path.join(batchDir, "snapgene-corrupt");
    fs.mkdirSync(corruptSrc, { recursive: true });
    fs.writeFileSync(path.join(corruptSrc, "bad.dna"), Buffer.from([0x00, 0x01, 0x02, 0xff]));
    const migVault = path.join(batchDir, "mig-vault");
    const migJson = runCliJson<{
      ok: boolean;
      counts: { constructs: { imported: number; failed: number } };
      diagnostics: Array<{ level: string; code: string; file?: string }>;
    }>(["migrate", "--from", "snapgene", corruptSrc, "--vault", migVault, "--dry-run", "--json"], 1);
    expect(migJson.ok).toBe(false);
    expect(migJson.counts.constructs.failed).toBeGreaterThanOrEqual(1);
    expect(migJson.diagnostics.some((d) => d.level === "error" && d.code === "PARSE_ERROR")).toBe(true);
  });

  it("Batch 2 P2: inspect fails non-zero on truncated .gb and non-IUPAC .fa; convert preserves RNA moleculeType across FASTA and GFF3", async () => {
    const p2Dir = fs.mkdtempSync(path.join(tmpDir, "batch2-p2-"));
    const truncatedGb = path.join(p2Dir, "truncated.gb");
    const nonIupacFa = path.join(p2Dir, "non_iupac.fa");
    const rnaGb = path.join(p2Dir, "sars_rna.gb");
    const rnaFa = path.join(p2Dir, "sars_rna.fasta");
    const rnaGff = path.join(p2Dir, "sars_rna.gff3");

    fs.writeFileSync(truncatedGb, "LOCUS       BROKEN 50 bp DNA linear SYN 01-JAN-2026\nFEATURES\n", "utf8");
    fs.writeFileSync(nonIupacFa, ">BadSeq\nACGT12345$$$@@@\n", "utf8");
    fs.writeFileSync(
      rnaGb,
      [
        "LOCUS       SARS_MINI                24 bp ss-RNA     linear   VRL 01-JAN-2026",
        "DEFINITION  Synthetic viral RNA using GenBank T alphabet.",
        "FEATURES             Location/Qualifiers",
        "     CDS             1..24",
        '                     /gene="orf1"',
        "ORIGIN",
        "        1 atgcatgcat gcatgcatgc atga",
        "//",
      ].join("\n"),
      "utf8",
    );

    const runInProc = async (args: string[]): Promise<{ exitCode: number; out: string }> => {
      const chunks: string[] = [];
      const origStdoutWrite = process.stdout.write.bind(process.stdout);
      const origLog = console.log;
      const origErr = console.error;
      const prevCode = process.exitCode;
      process.exitCode = 0;
      process.stdout.write = ((chunk: string | Uint8Array) => {
        chunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
        return true;
      }) as typeof process.stdout.write;
      console.log = (...a: unknown[]) => chunks.push(`${a.map(String).join(" ")}\n`);
      console.error = (...a: unknown[]) => chunks.push(`${a.map(String).join(" ")}\n`);
      try {
        await runCli(["node", "pstash", ...args]);
        return { exitCode: Number(process.exitCode ?? 0), out: chunks.join("") };
      } finally {
        process.stdout.write = origStdoutWrite;
        console.log = origLog;
        console.error = origErr;
        process.exitCode = prevCode;
      }
    };

    const truncRes = await runInProc(["inspect", truncatedGb, "--json"]);
    expect(truncRes.exitCode).toBe(1);
    expect(JSON.parse(truncRes.out).ok).toBe(false);

    const badFaRes = await runInProc(["inspect", nonIupacFa, "--json"]);
    expect(badFaRes.exitCode).toBe(1);
    expect(JSON.parse(badFaRes.out).ok).toBe(false);

    // Convert RNA GenBank -> FASTA & GFF3 and re-inspect: moleculeType stays "RNA"
    const convFa = await runInProc(["convert", rnaGb, "-o", rnaFa, "--json"]);
    expect(convFa.exitCode).toBe(0);
    expect(JSON.parse(convFa.out).moleculeType).toBe("RNA");
    const inspFa = await runInProc(["inspect", rnaFa, "--json"]);
    expect(inspFa.exitCode).toBe(0);
    expect(JSON.parse(inspFa.out).moleculeType).toBe("RNA");

    const convGff = await runInProc(["convert", rnaGb, "-o", rnaGff, "--json"]);
    expect(convGff.exitCode).toBe(0);
    const inspGff = await runInProc(["inspect", rnaGff, "--json"]);
    expect(inspGff.exitCode).toBe(0);
    expect(JSON.parse(inspGff.out).moleculeType).toBe("RNA");
  });

  it("runs crispr-hdr and crispr-base-edit in strict --json and human modes", () => {
    const hdrJson = runCliJson<{
      ok: boolean;
      editMode: string;
      donorFormat: string;
      designs: Array<{ donorSequence: string; donorLength: number; cutToEditDistance: number }>;
    }>([
      "crispr-hdr",
      egfpPath,
      "--feature",
      "eGFP",
      "--mutation",
      "Y66H",
      "--format",
      "ssODN",
      "--top",
      "3",
      "--json",
    ]);
    expect(hdrJson.ok).toBe(true);
    expect(hdrJson.editMode).toBe("substitution");
    expect(hdrJson.donorFormat).toBe("ssODN");
    expect(hdrJson.designs.length).toBeGreaterThan(0);
    expect(hdrJson.designs[0].donorSequence.length).toBeGreaterThan(80);

    const hdrHuman = runCliCmd([
      "crispr-hdr",
      egfpPath,
      "--feature",
      "eGFP",
      "--mutation",
      "Y66H",
      "--top",
      "2",
    ]);
    expect(hdrHuman.status, hdrHuman.stderr).toBe(0);
    expect(hdrHuman.stdout).toContain("CRISPR HDR Donors");

    const baseJson = runCliJson<{
      ok: boolean;
      mode: string;
      feasible: boolean;
      candidates: Array<{ editorId: string; guide: { spacer: string } }>;
    }>([
      "crispr-base-edit",
      egfpPath,
      "--mode",
      "knockout_stop",
      "--feature",
      "eGFP",
      "--top",
      "5",
      "--json",
    ]);
    expect(baseJson.ok).toBe(true);
    expect(baseJson.mode).toBe("knockout_stop");
    expect(baseJson.feasible).toBe(true);
    expect(baseJson.candidates.length).toBeGreaterThan(0);

    const baseHuman = runCliCmd([
      "crispr-base-edit",
      egfpPath,
      "--mode",
      "knockout_stop",
      "--feature",
      "eGFP",
      "--top",
      "3",
    ]);
    expect(baseHuman.status, baseHuman.stderr).toBe(0);
    expect(baseHuman.stdout).toContain("CRISPR Base Editing");

    // Validation errors fail non-zero with strict JSON
    const badHdrPos = runCliJson<{ ok: boolean; error: string }>(
      ["crispr-hdr", egfpPath, "--pos", "999999", "--seq", "G", "--json"],
      1,
    );
    expect(badHdrPos.ok).toBe(false);
    expect(badHdrPos.error).toMatch(/out of bounds/i);

    const badBaseAlt = runCliJson<{ ok: boolean; error: string }>(
      [
        "crispr-base-edit",
        egfpPath,
        "--mode",
        "dna_substitution",
        "--pos",
        "10",
        "--alt",
        "Z",
        "--json",
      ],
      1,
    );
    expect(badBaseAlt.ok).toBe(false);
    expect(badBaseAlt.error).toMatch(/--alt/i);
  });
});
