import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
  createGenomeApiServer,
  resolveOfftargetBinary,
  type GenomeApiServerInstance,
} from "./server";

const activeServers: GenomeApiServerInstance[] = [];
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    if (srv) await srv.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("@pstash/genome-api HTTP microservice", () => {
  const spacer = "GAGTCCGAGCAGAAGAAGAA";
  const fasta = [
    ">chr1",
    `${"C".repeat(20)}${spacer}AGG${"T".repeat(20)}AAGTCCGAGCAGAAGAAGAATGG${"T".repeat(20)}`,
    ">chr2",
    `${"C".repeat(20)}ATGTCCGAGCAGAAGAAGAACGG${"T".repeat(20)}`,
  ].join("\n");
  const gtf = 'chr2\tRefSeq\tCDS\t21\t40\t.\t+\t0\tgene_id "ENSG2"; gene_name "TP53";\n';

  it("serves /health, CORS headers, and /v1/genomes for FASTA files", async () => {
    const genomesDir = makeTempDir("pstash-genomes-");
    fs.writeFileSync(path.join(genomesDir, "sacCer3.fa"), fasta);
    fs.writeFileSync(path.join(genomesDir, "sacCer3.gtf"), gtf);

    const srv = await createGenomeApiServer({
      port: 0,
      genomesDir,
      binaryPath: null,
    });
    activeServers.push(srv);

    // Must not emit wildcard Access-Control-Allow-Origin: *
    const optNoOrigin = await fetch(`${srv.url}/v1/offtargets`, { method: "OPTIONS" });
    expect(optNoOrigin.status).toBe(204);
    expect(optNoOrigin.headers.get("access-control-allow-origin")).toBeNull();

    // Loopback and Tauri origins are reflected cleanly
    const optLocal = await fetch(`${srv.url}/v1/offtargets`, {
      method: "OPTIONS",
      headers: { Origin: "http://localhost:5173" },
    });
    expect(optLocal.status).toBe(204);
    expect(optLocal.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");

    const optTauri = await fetch(`${srv.url}/v1/offtargets`, {
      method: "OPTIONS",
      headers: { Origin: "tauri://localhost" },
    });
    expect(optTauri.status).toBe(204);
    expect(optTauri.headers.get("access-control-allow-origin")).toBe("tauri://localhost");

    // Cross-origin attacker rejected with 403
    const optEvil = await fetch(`${srv.url}/v1/offtargets`, {
      method: "OPTIONS",
      headers: { Origin: "https://evil.example" },
    });
    expect(optEvil.status).toBe(403);
    expect(optEvil.headers.get("access-control-allow-origin")).toBeNull();

    const health = await fetch(`${srv.url}/health`);
    expect(health.status).toBe(200);
    const healthJson = (await health.json()) as {
      ok: boolean;
      genomesCount: number;
      backend: string;
      genomesDir?: string;
    };
    expect(healthJson.ok).toBe(true);
    expect(healthJson.genomesCount).toBe(1);
    expect(healthJson.backend).toBe("fasta_fallback");
    expect(healthJson.genomesDir).toBeUndefined();

    const genomesRes = await fetch(`${srv.url}/v1/genomes`);
    const genomesJson = (await genomesRes.json()) as {
      genomes: Array<{ id: string; source: string; path?: string }>;
    };
    expect(genomesJson.genomes).toHaveLength(1);
    expect(genomesJson.genomes[0].id).toBe("sacCer3");
    expect(genomesJson.genomes[0].source).toBe("fasta");
    expect(genomesJson.genomes[0].path).toBeUndefined();

    const qRes = await fetch(`${srv.url}/v1/offtargets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        genomeId: "sacCer3",
        guides: [{ id: "g1", spacer }],
      }),
    });
    expect(qRes.status).toBe(200);
    const qJson = (await qRes.json()) as {
      ok: boolean;
      reports: Array<{
        totalOffTargets: number;
        exonicOffTargets: number;
        hits: Array<{ regionClass: string; gene: string | null }>;
      }>;
    };
    expect(qJson.ok).toBe(true);
    expect(qJson.reports[0].totalOffTargets).toBe(2);
    expect(qJson.reports[0].exonicOffTargets).toBe(1);
    expect(qJson.reports[0].hits[0].regionClass).toBe("CDS");
    expect(qJson.reports[0].hits[0].gene).toBe("TP53");
  });

  it("enforces request body size limits and input validation", async () => {
    const genomesDir = makeTempDir("pstash-genomes-limit-");
    const srv = await createGenomeApiServer({
      port: 0,
      genomesDir,
      binaryPath: null,
      maxBodyBytes: 256,
    });
    activeServers.push(srv);

    const tooBig = await fetch(`${srv.url}/v1/offtargets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        genomeId: "hg38",
        guides: [{ spacer }],
        fastaText: "A".repeat(400),
      }),
    });
    expect(tooBig.status).toBe(413);

    const badReq = await fetch(`${srv.url}/v1/offtargets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ genomeId: "hg38", guides: [] }),
    });
    expect(badReq.status).toBe(400);

    // Invalid spacers (too short, non-ACGTU, flag-like injection) rejected with 400
    for (const badSpacer of ["--help", "ACGT", "GAGTCCGAGCAGAAGAAGAA;rm", "A".repeat(40)]) {
      const badSpacerRes = await fetch(`${srv.url}/v1/offtargets`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ genomeId: "hg38", guides: [{ spacer: badSpacer }] }),
      });
      expect(badSpacerRes.status).toBe(400);
    }

    const missingGenome = await fetch(`${srv.url}/v1/offtargets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ genomeId: "nonexistent", guides: [{ spacer }] }),
    });
    expect(missingGenome.status).toBe(404);
    const missingJson = (await missingGenome.json()) as { error: string };
    expect(missingJson.error).not.toContain(genomesDir);
  });

  it("delegates to pstash-offtarget binary when .pvgenome index is present", async () => {
    const bin = resolveOfftargetBinary();
    const genomesDir = makeTempDir("pstash-genomes-bin-");
    const tmpFasta = path.join(genomesDir, "_src.fa");
    const tmpGtf = path.join(genomesDir, "_src.gtf");
    const outIdx = path.join(genomesDir, "synth_bin.pvgenome");

    fs.writeFileSync(tmpFasta, fasta);
    fs.writeFileSync(tmpGtf, gtf);

    if (!bin) {
      // Ensure binary exists if running in fresh environment with Cargo installed
      const here = path.dirname(fileURLToPath(import.meta.url));
      const crateDir = path.resolve(here, "../../crispr-index");
      try {
        execFileSync("cargo", ["build", "--bin", "pstash-offtarget"], {
          cwd: crateDir,
          stdio: "ignore",
        });
      } catch {
        return;
      }
    }
    const resolvedBin = resolveOfftargetBinary();
    if (!resolvedBin) return;

    execFileSync(resolvedBin!, [
      "build",
      "--fasta",
      tmpFasta,
      "--gtf",
      tmpGtf,
      "--out",
      outIdx,
      "--genome-id",
      "synth_bin",
    ]);
    fs.unlinkSync(tmpFasta);
    fs.unlinkSync(tmpGtf);

    const srv = await createGenomeApiServer({
      port: 0,
      genomesDir,
      binaryPath: resolvedBin,
    });
    activeServers.push(srv);

    const res = await fetch(`${srv.url}/v1/offtargets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        genomeId: "synth_bin",
        guides: [{ id: "g1", spacer }],
      }),
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      ok: boolean;
      reports: Array<{
        source: string;
        totalOffTargets: number;
        exonicOffTargets: number;
        hits: Array<{ regionClass: string; gene: string | null }>;
      }>;
    };
    expect(json.ok).toBe(true);
    expect(json.reports[0].source).toBe("binary");
    expect(json.reports[0].totalOffTargets).toBe(2);
    expect(json.reports[0].exonicOffTargets).toBe(1);
    expect(json.reports[0].hits[0].regionClass).toBe("CDS");
    expect(json.reports[0].hits[0].gene).toBe("TP53");
  }, 120_000);

  it("enforces Host DNS-rebinding checks, optional Bearer auth, and rate limits", async () => {
    const genomesDir = makeTempDir("pstash-genomes-auth-");
    const srv = await createGenomeApiServer({
      port: 0,
      genomesDir,
      binaryPath: null,
      token: "secret-genome-token",
      rateLimitPerMinute: 2,
    });
    activeServers.push(srv);

    const noAuth = await fetch(`${srv.url}/v1/genomes`);
    expect(noAuth.status).toBe(401);

    const withAuth = await fetch(`${srv.url}/v1/genomes`, {
      headers: { Authorization: "Bearer secret-genome-token" },
    });
    expect(withAuth.status).toBe(200);

    // Rate limit (max 2 POSTs per minute)
    const body = JSON.stringify({
      genomeId: "inline",
      fastaText: fasta,
      guides: [{ id: "g1", spacer }],
    });
    const r1 = await fetch(`${srv.url}/v1/offtargets`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer secret-genome-token",
      },
      body,
    });
    const r2 = await fetch(`${srv.url}/v1/offtargets`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer secret-genome-token",
      },
      body,
    });
    const r3 = await fetch(`${srv.url}/v1/offtargets`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer secret-genome-token",
      },
      body,
    });
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(r3.status).toBe(429);
  });

  it("M2.10 & L2.13: rejects non-integer bounds with 400, redacts 500 paths, validates casEnzyme against .pvgenome (with FASTA fallback), and brackets IPv6 hosts", async () => {
    const genomesDir = makeTempDir("pstash-genomes-m210-");

    // Helper to build a minimal valid PVGENOM1 header for SpCas9 (enzymeId = 0)
    const buildPvgenomeHeader = (genomeId: string, enzymeId = 0): Buffer => {
      const gidBuf = Buffer.from(genomeId, "utf8");
      const buf = Buffer.alloc(36 + gidBuf.length);
      buf.write("PVGENOM1", 0, "ascii");
      buf.writeUInt32LE(1, 8); // version = 1
      buf.writeUInt8(enzymeId, 12); // 0 = SpCas9
      buf.writeUInt32LE(1, 16); // numChroms
      buf.writeBigUInt64LE(10n, 24); // numSites
      buf.writeUInt32LE(gidBuf.length, 32);
      gidBuf.copy(buf, 36);
      return buf;
    };

    // Write a binary-only SpCas9 .pvgenome AND a fake failing binary executable
    const failingBin = path.join(genomesDir, "fake-fail-bin.sh");
    fs.writeFileSync(failingBin, "#!/bin/sh\necho 'boom /secret/path' >&2\nexit 2\n", {
      mode: 0o755,
    });
    fs.writeFileSync(
      path.join(genomesDir, "spcas9_only.pvgenome"),
      buildPvgenomeHeader("spcas9_only", 0),
    );
    // Write another SpCas9 .pvgenome paired with a FASTA fallback
    fs.writeFileSync(
      path.join(genomesDir, "spcas9_with_fa.pvgenome"),
      buildPvgenomeHeader("spcas9_with_fa", 0),
    );
    const cas12aSpacer = "GAGTCCGAGCAGAAGAAGAAGTG"; // 23-nt Cas12a spacer
    const cas12aFasta = `>chr1\n${"C".repeat(15)}TTTA${cas12aSpacer}${"G".repeat(15)}TTTC${"A"}${cas12aSpacer.slice(1)}${"G".repeat(15)}\n`;
    fs.writeFileSync(path.join(genomesDir, "spcas9_with_fa.fa"), cas12aFasta, "utf8");

    const srv = await createGenomeApiServer({
      port: 0,
      genomesDir,
      binaryPath: failingBin,
    });
    activeServers.push(srv);

    // 1. Non-integer / out-of-range maxMismatches and maxHits rejected with HTTP 400
    for (const badParams of [
      { maxMismatches: 1.5 },
      { maxMismatches: -1 },
      { maxMismatches: 5 },
      { maxHits: 2.5 },
      { maxHits: 0 },
      { maxHits: 2001 },
    ]) {
      const badRes = await fetch(`${srv.url}/v1/offtargets`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          genomeId: "inline",
          fastaText: fasta,
          guides: [{ spacer }],
          ...badParams,
        }),
      });
      expect(badRes.status).toBe(400);
    }

    // 2. Failing binary returns 500 with internal binaryPath & genomesDir redacted
    const failRes = await fetch(`${srv.url}/v1/offtargets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        genomeId: "spcas9_only",
        casEnzyme: "SpCas9",
        guides: [{ spacer }],
      }),
    });
    expect(failRes.status).toBe(500);
    const failJson = (await failRes.json()) as { ok: boolean; error: string };
    expect(failJson.ok).toBe(false);
    expect(failJson.error).not.toContain(failingBin);
    expect(failJson.error).not.toContain(genomesDir);
    expect(failJson.error).not.toContain(".pvgenome");

    // 3. Mismatched casEnzyme against .pvgenome without FASTA returns HTTP 400
    const mismatchRes = await fetch(`${srv.url}/v1/offtargets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        genomeId: "spcas9_only",
        casEnzyme: "Cas12a",
        guides: [{ spacer }],
      }),
    });
    expect(mismatchRes.status).toBe(400);
    const mismatchJson = (await mismatchRes.json()) as { ok: boolean; error: string };
    expect(mismatchJson.error).toMatch(/SpCas9/i);

    // 4. Mismatched casEnzyme against .pvgenome WITH FASTA falls back to FASTA (200)
    const fallbackRes = await fetch(`${srv.url}/v1/offtargets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        genomeId: "spcas9_with_fa",
        casEnzyme: "Cas12a",
        guides: [{ spacer: cas12aSpacer }],
      }),
    });
    expect(fallbackRes.status).toBe(200);
    const fallbackJson = (await fallbackRes.json()) as {
      ok: boolean;
      reports: Array<{ source: string; totalOffTargets: number }>;
    };
    expect(fallbackJson.ok).toBe(true);
    expect(fallbackJson.reports[0].source).toBe("genome_api");
    expect(fallbackJson.reports[0].totalOffTargets).toBeGreaterThanOrEqual(1);

    // 5. L2.13: Raw IPv6 host (::1) is bracketed in srv.url and allowed in Host header
    try {
      const ipv6Srv = await createGenomeApiServer({
        host: "::1",
        port: 0,
        genomesDir,
        binaryPath: null,
      });
      activeServers.push(ipv6Srv);
      expect(ipv6Srv.url).toBe(`http://[::1]:${ipv6Srv.port}`);
      const ipv6Health = await fetch(`${ipv6Srv.url}/health`, {
        headers: { Host: `[::1]:${ipv6Srv.port}` },
      });
      expect(ipv6Health.status).toBe(200);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EADDRNOTSUPP" && code !== "EACCES") {
        throw err;
      }
    }
  });

  it("Batch 1: validates casEnzyme enum (rejects toString/constructor/unknown with 400) and returns 400 for non-20bp spacer against binary index", async () => {
    const genomesDir = makeTempDir("pstash-genomes-b1-");
    // Build minimal synthetic .pvgenome header (v1, SpCas9, spacerLen=20)
    const hdr = Buffer.alloc(48);
    hdr.write("PVGENOM1", 0, "ascii");
    hdr.writeUInt32LE(1, 8);
    hdr.writeUInt8(0, 12); // SpCas9
    hdr.writeUInt8(20, 13); // spacerLen=20
    hdr.writeUInt32LE(1, 16);
    hdr.writeBigUInt64LE(1n, 24);
    const gid = Buffer.from("mock_bin", "utf8");
    hdr.writeUInt32LE(gid.length, 32);
    gid.copy(hdr, 36);
    fs.writeFileSync(path.join(genomesDir, "mock_bin.pvgenome"), hdr);

    const srv = await createGenomeApiServer({
      port: 0,
      genomesDir,
      binaryPath: "/usr/bin/true",
    });
    activeServers.push(srv);

    for (const badEnzyme of ["toString", "constructor", "UnknownCas99"]) {
      const res = await fetch(`${srv.url}/v1/offtargets`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          genomeId: "inline",
          fastaText: fasta,
          casEnzyme: badEnzyme,
          guides: [{ id: "g1", spacer }],
        }),
      });
      expect(res.status).toBe(400);
    }

    // 18-bp spacer against 20-bp binary index returns 400 (not 500)
    const shortSpacerRes = await fetch(`${srv.url}/v1/offtargets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        genomeId: "mock_bin",
        guides: [{ id: "g1", spacer: "ACGTACGTACGTACGTAC" }],
      }),
    });
    expect(shortSpacerRes.status).toBe(400);
    const shortJson = (await shortSpacerRes.json()) as { error: string };
    expect(shortJson.error).toMatch(/20-nt/i);
  });

  it("Loop 8 (P2-PS2-2): sets headersTimeout/requestTimeout, rejects duplicate Origin headers (403), and aborts oversized 413 bodies", async () => {
    const genomesDir = makeTempDir("pstash-genomes-l8-");
    const srv = await createGenomeApiServer({
      port: 0,
      genomesDir,
      maxBodyBytes: 256,
    });
    activeServers.push(srv);

    expect(srv.server.headersTimeout).toBe(10_000);
    expect(srv.server.requestTimeout).toBe(60_000);

    // Oversized body (>256 bytes) -> 413
    const hugeRes = await fetch(`${srv.url}/v1/offtargets`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        genomeId: "inline",
        fastaText: `>chr1\n${"ACGT".repeat(200)}`,
        guides: [{ id: "g1", spacer }],
      }),
    });
    expect(hugeRes.status).toBe(413);

    // Duplicate Origin header -> 403
    const httpMod = await import("node:http");
    const dupOriginStatus = await new Promise<number>((resolve, reject) => {
      const req = httpMod.request(
        {
          host: "127.0.0.1",
          port: srv.port,
          path: "/health",
          method: "GET",
          headers: [
            ["Host", `127.0.0.1:${srv.port}`],
            ["Origin", "http://127.0.0.1:5173"],
            ["Origin", "https://evil.example.com"],
          ] as unknown as import("node:http").OutgoingHttpHeaders,
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode ?? 0));
        },
      );
      req.on("error", reject);
      req.end();
    });
    expect(dupOriginStatus).toBe(403);
  });
});
