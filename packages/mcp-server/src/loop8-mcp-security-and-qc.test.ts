import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  STARTER_PLASMIDS,
  parseGenBank,
  parsePstash,
  parseSnapGene,
  writePstash,
} from "@pstash/bio-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPStashMcpServer, startPStashHttpMcpServer } from "./index";

function encodeU16BE(vals: readonly number[]): Uint8Array {
  const out = new Uint8Array(vals.length * 2);
  const dv = new DataView(out.buffer);
  for (let i = 0; i < vals.length; i++) dv.setUint16(i * 2, vals[i], false);
  return out;
}

function encodeI16BE(vals: readonly number[]): Uint8Array {
  const out = new Uint8Array(vals.length * 2);
  const dv = new DataView(out.buffer);
  for (let i = 0; i < vals.length; i++) dv.setInt16(i * 2, vals[i], false);
  return out;
}

function buildTestAb1(
  sequence: string,
  opts?: { mixedAt?: { pos: number; sec: "A" | "C" | "G" | "T"; ratio: number } },
): Uint8Array {
  const n = sequence.length;
  const traceLen = n * 6 + 6;
  const traces = {
    G: new Array<number>(traceLen).fill(10),
    A: new Array<number>(traceLen).fill(10),
    T: new Array<number>(traceLen).fill(10),
    C: new Array<number>(traceLen).fill(10),
  };
  const peaks: number[] = [];
  for (let i = 0; i < n; i++) {
    const p = i * 6 + 3;
    peaks.push(p);
    const b = sequence[i] as "A" | "C" | "G" | "T";
    traces[b][p] = 950;
  }
  if (opts?.mixedAt) {
    const p = peaks[opts.mixedAt.pos];
    traces[opts.mixedAt.sec][p] = Math.round(950 * opts.mixedAt.ratio);
  }
  const quals = new Uint8Array(n).fill(42);
  const enc = (s: string) => Uint8Array.from(s.split("").map((c) => c.charCodeAt(0)));
  const entries = [
    { tag: "FWO_", num: 1, elemType: 2, elemSize: 1, numElems: 4, data: enc("GATC") },
    { tag: "SMPL", num: 1, elemType: 19, elemSize: 1, numElems: 9, data: enc("qc_sample\0") },
    { tag: "PBAS", num: 2, elemType: 2, elemSize: 1, numElems: n, data: enc(sequence) },
    { tag: "PCON", num: 2, elemType: 2, elemSize: 1, numElems: n, data: quals },
    { tag: "PLOC", num: 2, elemType: 4, elemSize: 2, numElems: n, data: encodeU16BE(peaks) },
    { tag: "DATA", num: 9, elemType: 4, elemSize: 2, numElems: traceLen, data: encodeI16BE(traces.G) },
    { tag: "DATA", num: 10, elemType: 4, elemSize: 2, numElems: traceLen, data: encodeI16BE(traces.A) },
    { tag: "DATA", num: 11, elemType: 4, elemSize: 2, numElems: traceLen, data: encodeI16BE(traces.T) },
    { tag: "DATA", num: 12, elemType: 4, elemSize: 2, numElems: traceLen, data: encodeI16BE(traces.C) },
  ];

  const dirOffset = 128;
  const dirBytes = entries.length * 28;
  let dataCursor = dirOffset + dirBytes;
  const chunks: Uint8Array[] = [];
  const header = new Uint8Array(128);
  header.set([0x41, 0x42, 0x49, 0x46], 0);
  const hdv = new DataView(header.buffer);
  hdv.setInt16(4, 101, false);
  header.set([0x74, 0x64, 0x69, 0x72], 6);
  hdv.setInt32(10, 1, false);
  hdv.setInt16(14, 1023, false);
  hdv.setInt16(16, 28, false);
  hdv.setInt32(18, entries.length, false);
  hdv.setInt32(22, dirBytes, false);
  hdv.setInt32(26, dirOffset, false);

  const dirBuf = new Uint8Array(dirBytes);
  const ddv = new DataView(dirBuf.buffer);
  entries.forEach((e, idx) => {
    const off = idx * 28;
    for (let c = 0; c < 4; c++) dirBuf[off + c] = e.tag.charCodeAt(c);
    ddv.setInt32(off + 4, e.num, false);
    ddv.setInt16(off + 8, e.elemType, false);
    ddv.setInt16(off + 10, e.elemSize, false);
    ddv.setInt32(off + 12, e.numElems, false);
    ddv.setInt32(off + 16, e.data.byteLength, false);
    if (e.data.byteLength <= 4) {
      dirBuf.set(e.data, off + 20);
    } else {
      ddv.setInt32(off + 20, dataCursor, false);
      chunks.push(e.data);
      dataCursor += e.data.byteLength;
    }
  });

  const total = new Uint8Array(dataCursor);
  total.set(header, 0);
  total.set(dirBuf, dirOffset);
  let pos = dirOffset + dirBytes;
  for (const c of chunks) {
    total.set(c, pos);
    pos += c.byteLength;
  }
  return total;
}

describe("Loop 8 MCP Security (P0-PS2-1, P2-PS2-2) & chromatogram_qc Tool", () => {
  let tmpDir: string;
  let vaultDir: string;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pstash-loop8-mcp-"));
    vaultDir = path.join(tmpDir, "vault");
    fs.mkdirSync(vaultDir, { recursive: true });

    const puc19 = STARTER_PLASMIDS[0];
    const secretConstruct = {
      ...puc19,
      id: "secret-clinical-1",
      name: "SecretClinicalPlasmid",
      description: "PATIENT_MRN_998877_CONFIDENTIAL_NOTE",
      features: puc19.features.map((f, idx) =>
        idx === 0
          ? {
              ...f,
              notes: "PROMPT_INJECTION_OR_PHI_SECRET_42",
              qualifiers: {
                ...(f.qualifiers ?? {}),
                note: ["QUALIFIER_PHI_SECRET_99"],
                gene: ["bla"],
              },
            }
          : f,
      ),
      primers: [
        {
          id: "prm-sec-1",
          name: "M13_Fwd",
          sequence: "GTAAAACGACGGCCAGT",
          start: 379,
          end: 396,
          strand: 1 as const,
          color: "#14B8A6",
          notes: "PRIMER_SECRET_NOTE_77",
        },
      ],
      metadata: {
        ...puc19.metadata,
        customFields: { internal_audit: "CUSTOM_FIELD_SECRET_55" },
      },
    };
    fs.writeFileSync(
      path.join(vaultDir, "SecretClinicalPlasmid.pstash.json"),
      writePstash(secretConstruct),
      "utf8",
    );

    const traceSeq = puc19.sequence.slice(100, 240);
    fs.writeFileSync(
      path.join(vaultDir, "clean_read.ab1"),
      buildTestAb1(traceSeq),
    );
    fs.writeFileSync(
      path.join(vaultDir, "mixed_read.ab1"),
      buildTestAb1(traceSeq, { mixedAt: { pos: 25, sec: "A", ratio: 0.6 } }),
    );
  });

  afterAll(() => {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("P0-PS2-1: default privacyTier 'summary_only' redacts description/notes from inline construct_export across pstash, genbank, and snapgene .dna while blocking cloud sync & raw token args", async () => {
    const mcp = createPStashMcpServer({ vaultDir });
    expect(mcp.privacyTier).toBe("summary_only");

    const [cTrans, sTrans] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "loop8-sec-client", version: "0.1.0" });
    await Promise.all([mcp.server.connect(sTrans), client.connect(cTrans)]);

    try {
      const secrets = [
        "PATIENT_MRN_998877_CONFIDENTIAL_NOTE",
        "PROMPT_INJECTION_OR_PHI_SECRET_42",
        "QUALIFIER_PHI_SECRET_99",
        "PRIMER_SECRET_NOTE_77",
        "CUSTOM_FIELD_SECRET_55",
      ];

      // 1. Inline pstash JSON export under summary_only
      const expPstashRes = await client.callTool({
        name: "construct_export",
        arguments: { construct: "SecretClinicalPlasmid", format: "pstash" },
      });
      const expPstashTxt = (expPstashRes.content as Array<{ text: string }>)[0].text;
      for (const s of secrets) {
        expect(expPstashTxt).not.toContain(s);
      }
      const parsedPstash = JSON.parse(expPstashTxt) as {
        ok: boolean;
        summaryOnlyRedacted: boolean;
        content: string;
      };
      expect(parsedPstash.ok).toBe(true);
      expect(parsedPstash.summaryOnlyRedacted).toBe(true);
      expect(parsePstash(parsedPstash.content).sequence).toBe(STARTER_PLASMIDS[0].sequence);

      // 2. Inline GenBank export under summary_only
      const expGbRes = await client.callTool({
        name: "construct_export",
        arguments: { construct: "SecretClinicalPlasmid", format: "genbank" },
      });
      const expGbTxt = (expGbRes.content as Array<{ text: string }>)[0].text;
      for (const s of secrets) {
        expect(expGbTxt).not.toContain(s);
      }
      const parsedGb = JSON.parse(expGbTxt) as { content: string };
      expect(parseGenBank(parsedGb.content).features.length).toBeGreaterThan(0);

      // 3. Inline SnapGene .dna binary export under summary_only
      const expDnaRes = await client.callTool({
        name: "construct_export",
        arguments: { construct: "SecretClinicalPlasmid", format: "dna" },
      });
      const parsedDnaJson = JSON.parse(
        (expDnaRes.content as Array<{ text: string }>)[0].text,
      ) as { contentBase64: string };
      const dnaBytes = Uint8Array.from(Buffer.from(parsedDnaJson.contentBase64, "base64"));
      const roundTripDna = parseSnapGene(dnaBytes, "SecretClinicalPlasmid.dna");
      expect(roundTripDna.description).toBeUndefined();
      expect(roundTripDna.features[0].notes).toBeUndefined();
      expect(roundTripDna.primers[0].notes).toBeUndefined();

      // 4. On-disk vault write via outputPath preserves full notes on disk while withholding inline content
      const diskRes = await client.callTool({
        name: "construct_export",
        arguments: {
          construct: "SecretClinicalPlasmid",
          format: "pstash",
          outputPath: "exports/full_backup.pstash.json",
        },
      });
      const diskTxt = (diskRes.content as Array<{ text: string }>)[0].text;
      for (const s of secrets) {
        expect(diskTxt).not.toContain(s);
      }
      const diskSaved = fs.readFileSync(
        path.join(vaultDir, "exports/full_backup.pstash.json"),
        "utf8",
      );
      expect(diskSaved).toContain("PATIENT_MRN_998877_CONFIDENTIAL_NOTE");

      // 5. Cloud-egress tools blocked under summary_only
      for (const [toolName, validArgs] of [
        ["notion_sync", { action: "search", query: "plasmid" }],
        ["google_workspace_sync", { action: "drive_list" }],
        ["notion_sync_database", { databaseId: "11111111-1111-1111-1111-111111111111" }],
      ] as const) {
        const res = await client.callTool({ name: toolName, arguments: validArgs });
        expect(res.isError).toBe(true);
        const errBody = (res.content as Array<{ text: string }>)[0].text;
        expect(errBody).toContain("SUMMARY_ONLY_CLOUD_EGRESS_BLOCKED");
      }

      // 6. Raw token / accessToken arguments rejected by closed schema (UNKNOWN_ARGUMENT)
      const rawTokNotion = await client.callTool({
        name: "notion_sync",
        arguments: { action: "search", token: "ntn_SHOULD_NOT_BE_ACCEPTED_123456789" },
      });
      expect(rawTokNotion.isError).toBe(true);
      expect((rawTokNotion.content as Array<{ text: string }>)[0].text).toContain(
        "UNKNOWN_ARGUMENT",
      );

      const rawTokGoogle = await client.callTool({
        name: "google_workspace_sync",
        arguments: { action: "drive_list", accessToken: "ya29.SHOULD_NOT_BE_ACCEPTED_12345" },
      });
      expect(rawTokGoogle.isError).toBe(true);
      expect((rawTokGoogle.content as Array<{ text: string }>)[0].text).toContain(
        "UNKNOWN_ARGUMENT",
      );
    } finally {
      await client.close();
      await mcp.close();
    }
  });

  it("Loop 8 Feature: chromatogram_qc inspects .ab1 traces with Mott HQ metrics, SNR, IUPAC mixed bases, and strict unknown-arg rejection", async () => {
    const mcp = createPStashMcpServer({ vaultDir });
    const [cTrans, sTrans] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "loop8-qc-client", version: "0.1.0" });
    await Promise.all([mcp.server.connect(sTrans), client.connect(cTrans)]);

    try {
      const qcRes = await client.callTool({
        name: "chromatogram_qc",
        arguments: {
          tracePaths: ["clean_read.ab1", "mixed_read.ab1"],
          secondaryRatioThreshold: 0.3,
        },
      });
      expect(qcRes.isError).toBeFalsy();
      const parsed = JSON.parse((qcRes.content as Array<{ text: string }>)[0].text) as {
        ok: boolean;
        count: number;
        summary: {
          passCount: number;
          warnCount: number;
          failCount: number;
          tracesWithMixedBases: number;
        };
        reports: Array<{
          fileName: string;
          qcStatus: string;
          hqStart: number;
          hqEnd: number;
          trimmedLength: number;
          q30Fraction: number;
          snr: { medianSnr: number };
          mixedBases: { hqCount: number };
          iupacSequence: string;
        }>;
      };

      expect(parsed.ok).toBe(true);
      expect(parsed.count).toBe(2);
      expect(parsed.summary.passCount).toBe(1);
      expect(parsed.summary.warnCount).toBe(1);
      expect(parsed.summary.tracesWithMixedBases).toBe(1);
      expect(parsed.reports[0].fileName).toBe("clean_read.ab1");
      expect(parsed.reports[0].qcStatus).toBe("pass");
      expect(parsed.reports[0].q30Fraction).toBe(1);
      expect(parsed.reports[0].snr.medianSnr).toBeGreaterThan(50);
      expect(parsed.reports[1].qcStatus).toBe("warn");
      expect(parsed.reports[1].mixedBases.hqCount).toBeGreaterThanOrEqual(1);

      // Unknown argument rejected cleanly
      const badArg = await client.callTool({
        name: "chromatogram_qc",
        arguments: {
          tracePaths: ["clean_read.ab1"],
          bogusFlag: true,
        },
      });
      expect(badArg.isError).toBe(true);
      expect((badArg.content as Array<{ text: string }>)[0].text).toContain("UNKNOWN_ARGUMENT");
    } finally {
      await client.close();
      await mcp.close();
    }
  });

  it("P2-PS2-2: HTTP MCP enforces headersTimeout/requestTimeout, Content-Type: application/json (415), and rejects duplicate Origin headers (403)", async () => {
    const httpMcp = await startPStashHttpMcpServer({
      vaultDir,
      host: "127.0.0.1",
      port: 0,
      token: "test-loop8-token",
    });

    try {
      expect(httpMcp.server.headersTimeout).toBe(10_000);
      expect(httpMcp.server.requestTimeout).toBe(30_000);

      // 1. Wrong Content-Type -> 415 Unsupported Media Type
      const wrongCt = await fetch(`${httpMcp.url}/mcp`, {
        method: "POST",
        headers: {
          Authorization: "Bearer test-loop8-token",
          "Content-Type": "text/plain",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      });
      expect(wrongCt.status).toBe(415);

      // 2. Duplicate Origin headers via raw http.request -> 403 Forbidden
      const dupOriginStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            host: "127.0.0.1",
            port: httpMcp.port,
            path: "/health",
            method: "GET",
            headers: [
              ["Host", `127.0.0.1:${httpMcp.port}`],
              ["Origin", "http://127.0.0.1:5173"],
              ["Origin", "https://evil.example.com"],
            ] as unknown as http.OutgoingHttpHeaders,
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
    } finally {
      await httpMcp.close();
    }
  });
});
