import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  type Construct,
  PUC19_CONSTRUCT,
  concatBytes,
  createBaseConstruct,
  encodeUtf8,
  writeGenBank,
  writePstash,
} from "@pstash/bio-core";
import {
  ALL_TOOL_NAMES,
  DEFAULT_OSI_VAULT_DIR,
  VaultManager,
  createPStashMcpServer,
  startPStashHttpMcpServer,
} from "./index";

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
): Promise<{ isError: boolean; text: string; parsed: Record<string, unknown> }> {
  const res = await client.callTool({ name, arguments: args });
  const content = res.content as Array<{ type: string; text?: string }>;
  const text = content.find((c) => c.type === "text")?.text ?? "{}";
  return {
    isError: Boolean(res.isError),
    text,
    parsed: JSON.parse(text) as Record<string, unknown>,
  };
}

describe("P0 Hardening & OSI v2 Alignment (@pstash/mcp-server)", () => {
  let tmpDir: string;

  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pstash-p0-harden-"));
  });

  afterAll(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("P0-PS-1: quarantines corrupt lims.json with 0600 permissions, raises LIMS_CORRUPT, and writes valid LIMS atomically with 0600", async () => {
    const vaultDir = path.join(tmpDir, "p0-ps-1");
    fs.mkdirSync(path.join(vaultDir, ".pstash"), { recursive: true });
    fs.writeFileSync(
      path.join(vaultDir, "pUC19.pstash.json"),
      writePstash(PUC19_CONSTRUCT),
      "utf8",
    );

    const instance = createPStashMcpServer({ vaultDir, enableSync: false });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "p0-ps-1-client", version: "0.1.0" });
    await Promise.all([instance.server.connect(st), client.connect(ct)]);

    try {
      // 1. Valid registration persists .pstash/lims.json with 0600 permissions
      const reg = await callRawTool(client, "lims_registry_register", { construct: "pUC19" });
      expect(reg.isError).toBe(false);
      const limsPath = path.join(vaultDir, ".pstash", "lims.json");
      expect(fs.existsSync(limsPath)).toBe(true);
      if (process.platform !== "win32") {
        expect(fs.statSync(limsPath).mode & 0o777).toBe(0o600);
      }

      // 2. Corrupt .pstash/lims.json -> MUST throw LIMS_CORRUPT, quarantine damaged copy (0600), NEVER reset to defaults
      const damagedContent = "{ corrupted-json-truncated-45-rows";
      fs.writeFileSync(limsPath, damagedContent, "utf8");

      const searchErr = await callRawTool(client, "lims_registry_search", {});
      expect(searchErr.isError).toBe(true);
      expect(String(searchErr.parsed.error)).toMatch(/^LIMS_CORRUPT:/);

      const pstashEntries = fs.readdirSync(path.join(vaultDir, ".pstash"));
      const quarantineFile = pstashEntries.find((f) => f.startsWith("lims.json.corrupt."));
      expect(quarantineFile).toBeTruthy();

      const quarantineFull = path.join(vaultDir, ".pstash", quarantineFile!);
      expect(fs.readFileSync(quarantineFull, "utf8")).toBe(damagedContent);
      if (process.platform !== "win32") {
        expect(fs.statSync(quarantineFull).mode & 0o777).toBe(0o600);
      }
      // Original corrupt file was NOT silently overwritten with default 5-row database
      expect(fs.readFileSync(limsPath, "utf8")).toBe(damagedContent);

      // A subsequent registration attempt ALSO refuses instead of resetting
      const regAfterCorrupt = await callRawTool(client, "lims_registry_register", {
        construct: "pUC19",
      });
      expect(regAfterCorrupt.isError).toBe(true);
      expect(String(regAfterCorrupt.parsed.error)).toMatch(/^LIMS_CORRUPT:/);
    } finally {
      await client.close();
      await instance.close();
    }
  });

  it("P0-PS-2: refuses overwriting corrupt multi-record files, throws on corrupt library JSONs, and blocks concurrent modification before save/delete", () => {
    const vaultDir = path.join(tmpDir, "p0-ps-2");
    fs.mkdirSync(path.join(vaultDir, ".pstash"), { recursive: true });
    const vault = new VaultManager(vaultDir);

    // 1. Corrupt multi-record GenBank file refuses overwrite on saveConstruct (original untouched)
    const corruptGbPath = path.join(vaultDir, "corrupt_multi.gb");
    const corruptGbContent = "LOCUS       BROKEN\nNOT_VALID_GENBANK_CONTENT_NO_ORIGIN\n";
    fs.writeFileSync(corruptGbPath, corruptGbContent, "utf8");

    expect(() =>
      vault.saveConstruct(PUC19_CONSTRUCT, {
        relativePath: "corrupt_multi.gb",
        format: "genbank",
      }),
    ).toThrow(/PARSE_ERROR_REFUSED/);
    expect(fs.readFileSync(corruptGbPath, "utf8")).toBe(corruptGbContent);

    // 2. Corrupt library JSON files throw PARSE_ERROR_REFUSED instead of returning []
    fs.writeFileSync(path.join(vaultDir, "oligos.json"), "{broken json", "utf8");
    expect(() => vault.readOligos()).toThrow(/PARSE_ERROR_REFUSED/);

    fs.writeFileSync(
      path.join(vaultDir, ".pstash", "enzyme-sets.json"),
      JSON.stringify({ notAnArray: true }),
      "utf8",
    );
    expect(() => vault.readEnzymeSets()).toThrow(/PARSE_ERROR_REFUSED/);

    fs.writeFileSync(
      path.join(vaultDir, ".pstash", "crispr-guides.json"),
      "[broken",
      "utf8",
    );
    expect(() => vault.readCrisprGuides()).toThrow(/PARSE_ERROR_REFUSED/);

    fs.writeFileSync(
      path.join(vaultDir, ".pstash", "custom-features.json"),
      "null",
      "utf8",
    );
    expect(() => vault.readCustomFeatures()).toThrow(/PARSE_ERROR_REFUSED/);

    // Clean up corrupt library JSONs for concurrency test
    fs.rmSync(path.join(vaultDir, "oligos.json"));
    fs.rmSync(path.join(vaultDir, ".pstash", "enzyme-sets.json"));
    fs.rmSync(path.join(vaultDir, ".pstash", "crispr-guides.json"));
    fs.rmSync(path.join(vaultDir, ".pstash", "custom-features.json"));

    // 3. Optimistic lock on saveConstruct catches concurrent disk modification
    const saved = vault.saveConstruct(PUC19_CONSTRUCT, { relativePath: "locked.pstash.json" });
    const loaded = vault.loadConstruct("locked.pstash.json");
    expect(loaded.fileSha256).toBeTruthy();

    // Concurrent external modification on disk
    fs.writeFileSync(
      saved.absolutePath,
      writePstash({ ...PUC19_CONSTRUCT, description: "concurrently modified" }),
      "utf8",
    );

    expect(() =>
      vault.saveConstruct(
        { ...PUC19_CONSTRUCT, description: "stale writer" },
        {
          relativePath: "locked.pstash.json",
          expectedSha256: loaded.fileSha256,
          expectedMtimeMs: loaded.fileMtimeMs,
        },
      ),
    ).toThrow(/CONCURRENT_MODIFICATION_REFUSED/);

    // 4. Concurrent modification before removeRecordFromFileOrDelete (via applyMergedVaultState) is refused
    const concVaultDir = path.join(tmpDir, "p0-ps-2-conc-del");
    fs.mkdirSync(concVaultDir, { recursive: true });
    const concVault = new VaultManager(concVaultDir);
    const origRec = createBaseConstruct({
      name: "OrigPlasmid",
      sequence: "ATGAAACGCATTAGCACCACCATTACCACCACCATCACCATTACCACAGGTAACGGTGCGGGCTGA",
      topology: "linear",
      moleculeType: "dsDNA",
    });
    const gbPath = path.join(concVaultDir, "OrigPlasmid.gb");
    fs.writeFileSync(gbPath, writeGenBank(origRec), "utf8");

    const state = concVault.loadExistingVaultState();
    expect(state.constructs).toHaveLength(1);

    // Simulate external writer modifying OrigPlasmid.gb before applyMergedVaultState replaces & deletes it
    const externallyUpdated = createBaseConstruct({
      name: "OrigPlasmid",
      sequence: "ATGAAACGCATTAGCACCACCATTACCACCACCATCACCATTACCACAGGTAACGGTGCGGGCTTTTTAA",
      topology: "linear",
      moleculeType: "dsDNA",
    });
    fs.writeFileSync(gbPath, writeGenBank(externallyUpdated), "utf8");

    const replacement = createBaseConstruct({
      name: "OrigPlasmid",
      sequence: "ATGGGGCCCCAAAATTTTGGGGCCCCAAAATTTTGGGGCCCCAAAATTTTAA",
      topology: "linear",
      moleculeType: "dsDNA",
    });
    expect(() =>
      concVault.applyMergedVaultState({
        ...state,
        constructs: [replacement],
      }),
    ).toThrow(/CONCURRENT_MODIFICATION_REFUSED/);
    // External file was NOT deleted!
    expect(fs.existsSync(gbPath)).toBe(true);
  });

  it("P0-PS-3: supports multi-record path#index addressing, vaultInventory loads every record, and default OSI vault dir is ~/OSI-Vault", async () => {
    expect(DEFAULT_OSI_VAULT_DIR).toBe(path.join(os.homedir(), "OSI-Vault"));

    const vaultDir = path.join(tmpDir, "p0-ps-3");
    fs.mkdirSync(vaultDir, { recursive: true });

    const seqA = "ATG" + "GCTAGCTAGCTA".repeat(28) + "TAA";
    const seqB = "ATG" + "CGATCGATCGAT".repeat(29) + "TGA";
    const recA = createBaseConstruct({
      name: "MultiA",
      sequence: seqA,
      topology: "linear",
      moleculeType: "dsDNA",
    });
    const recB = createBaseConstruct({
      name: "MultiB",
      sequence: seqB,
      topology: "linear",
      moleculeType: "dsDNA",
    });
    fs.writeFileSync(
      path.join(vaultDir, "multi.gb"),
      `${writeGenBank(recA).trimEnd()}\n${writeGenBank(recB).trimEnd()}\n`,
      "utf8",
    );

    const vault = new VaultManager(vaultDir);
    const summaries = vault.listConstructs();
    expect(summaries).toHaveLength(2);
    expect(summaries[0].address).toBe("multi.gb#0");
    expect(summaries[1].address).toBe("multi.gb#1");

    const loaded1 = vault.loadConstruct("multi.gb#1");
    expect(loaded1.construct.name).toBe("MultiB");
    expect(loaded1.construct.sequence).toBe(seqB);
    expect(loaded1.sourceRecordIndex).toBe(1);

    expect(() => vault.loadConstruct("multi.gb#5")).toThrow(/out of range/i);

    // vaultInventory (exercised via order_export_vendor_sheet reuse check) must find MultiB (record #1), not only record #0!
    const instance = createPStashMcpServer({ vaultDir, enableSync: false });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "p0-ps-3-client", version: "0.1.0" });
    await Promise.all([instance.server.connect(st), client.connect(ct)]);

    try {
      const reuseRes = await callRawTool(client, "order_export_vendor_sheet", {
        vendorFormat: "twist_gene_fragments_csv",
        items: [{ name: "WantedMultiB", sequence: seqB }],
        checkVaultInventory: true,
      });
      expect(reuseRes.isError).toBe(false);
      expect(reuseRes.parsed.reusedCount).toBe(1);
      expect(reuseRes.parsed.orderCount).toBe(0);
      const reusedItems = reuseRes.parsed.reusedItems as Array<{
        matchedName: string;
        matchedLocation?: string;
      }>;
      expect(reusedItems[0].matchedName).toBe("MultiB");
      expect(reusedItems[0].matchedLocation).toBe("multi.gb#1");
    } finally {
      await client.close();
      await instance.close();
    }
  });

  it("P0-PS-4: HTTP MCP enforces default Bearer auth + 0600 tokenFile + strict Origin/Host, ui_focus_range requires desktop ACK, unknown args return UNKNOWN_ARGUMENT with did_you_mean, and all 56 tools expose annotations", async () => {
    const vaultDir = path.join(tmpDir, "p0-ps-4");
    fs.mkdirSync(vaultDir, { recursive: true });
    const tokenFilePath = path.join(vaultDir, ".pstash", "http-token.json");

    // 1. HTTP MCP default auth, 0600 token file, strict Origin & Host:port
    const httpServer = await startPStashHttpMcpServer({
      port: 0,
      host: "127.0.0.1",
      vaultDir,
      enableSync: false,
      tokenFilePath,
    });

    try {
      expect(httpServer.tokenProtected).toBe(true);
      expect(httpServer.generatedToken).toBeTruthy();
      expect(fs.existsSync(tokenFilePath)).toBe(true);
      if (process.platform !== "win32") {
        expect(fs.statSync(tokenFilePath).mode & 0o777).toBe(0o600);
      }

      // Unauthenticated -> 401
      const noAuth = await fetch(httpServer.mcpEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      expect(noAuth.status).toBe(401);

      // Authenticated with generated Bearer token -> 200
      const withAuth = await fetch(httpServer.mcpEndpoint, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          Authorization: `Bearer ${httpServer.generatedToken}`,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-03-26",
            capabilities: {},
            clientInfo: { name: "p0-ps-4-http", version: "0.1.0" },
          },
        }),
      });
      expect(withAuth.status).toBe(200);

      // Untrusted http://localhost:9999 Origin -> 403
      const badOrigin = await fetch(httpServer.healthEndpoint, {
        headers: { Origin: "http://localhost:9999" },
      });
      expect(badOrigin.status).toBe(403);

      // Wrong-port Host header -> 403
      const wrongPortStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            host: "127.0.0.1",
            port: httpServer.port,
            path: "/health",
            method: "GET",
            headers: {
              Host: `127.0.0.1:${httpServer.port === 59999 ? 59998 : 59999}`,
            },
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on("error", reject);
        req.end();
      });
      expect(wrongPortStatus).toBe(403);
    } finally {
      await httpServer.close();
    }

    // 2. Closed-schema unknown arg rejection, MCP annotations across all 56 tools, and ui_focus_range ACK check
    const instance = createPStashMcpServer({ vaultDir, enableSync: false });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "p0-ps-4-mcp", version: "0.1.0" });
    await Promise.all([instance.server.connect(st), client.connect(ct)]);

    try {
      // Every single tool has defined readOnlyHint & destructiveHint annotations AND preserves Zod constraints/descriptions in tools/list
      const toolsList = await client.listTools();
      expect(toolsList.tools).toHaveLength(ALL_TOOL_NAMES.length);
      for (const tool of toolsList.tools) {
        expect(typeof tool.annotations?.readOnlyHint, `${tool.name}.readOnlyHint`).toBe("boolean");
        expect(typeof tool.annotations?.destructiveHint, `${tool.name}.destructiveHint`).toBe("boolean");
        expect(typeof tool.annotations?.idempotentHint, `${tool.name}.idempotentHint`).toBe("boolean");
        expect(typeof tool.annotations?.openWorldHint, `${tool.name}.openWorldHint`).toBe("boolean");
        expect(tool.inputSchema.additionalProperties, `${tool.name}.additionalProperties`).toBe(
          false,
        );
      }

      const gibsonToolSchema = toolsList.tools.find((t) => t.name === "clone_gibson_assembly")!
        .inputSchema as {
        additionalProperties?: boolean;
        properties: Record<
          string,
          {
            minItems?: number;
            description?: string;
            items?: {
              additionalProperties?: boolean;
              properties?: Record<string, { description?: string }>;
            };
          }
        >;
      };
      expect(gibsonToolSchema.properties.parts.minItems).toBe(2);
      expect(gibsonToolSchema.properties.parts.items?.additionalProperties).toBe(false);
      expect(gibsonToolSchema.properties.parts.items?.properties?.start?.description).toMatch(
        /0-indexed start/i,
      );
      expect(gibsonToolSchema.properties.parts.items?.properties?.end?.description).toMatch(
        /0-indexed exclusive end/i,
      );
      expect(
        gibsonToolSchema.properties.parts.items?.properties?.reverseComplement?.description,
      ).toMatch(/Reverse-complement/i);
      expect(gibsonToolSchema.properties.parts.items?.properties?.label?.description).toMatch(
        /display label/i,
      );

      const digestToolSchema = toolsList.tools.find((t) => t.name === "construct_simulate_digest")!
        .inputSchema as {
        properties: Record<string, { minItems?: number; description?: string }>;
      };
      expect(digestToolSchema.properties.enzymes.minItems).toBe(1);
      expect(digestToolSchema.properties.enzymes.description).toMatch(/Restriction enzyme names/i);

      const primerToolSchema = toolsList.tools.find(
        (t) => t.name === "construct_find_primer_binding_sites",
      )!.inputSchema as {
        properties: Record<string, { description?: string; minimum?: number; maximum?: number }>;
      };
      expect(primerToolSchema.properties.minTmC.description).toMatch(/annealing Tm/i);
      expect(primerToolSchema.properties.min3PrimeMatch.minimum).toBe(6);

      // Empty enzymes[] must be rejected by Zod min(1) validation BEFORE reaching vault.loadConstruct("nonexistent")
      const emptyEnzymesRes = await client.callTool({
        name: "construct_simulate_digest",
        arguments: { construct: "nonexistent_should_not_load", enzymes: [] },
      });
      expect(emptyEnzymesRes.isError).toBe(true);
      const emptyEnzymesText =
        (emptyEnzymesRes.content as Array<{ type: string; text?: string }>)[0]?.text ?? "";
      expect(emptyEnzymesText).not.toContain("nonexistent_should_not_load");

      // Unknown / misspelled argument returns structured error.v1 with UNKNOWN_ARGUMENT, executed: false, did_you_mean
      const unknownArgRes = await callRawTool(client, "vault_list_constructs", { foldr: "x" });
      expect(unknownArgRes.isError).toBe(true);
      expect(unknownArgRes.parsed).toMatchObject({
        ok: false,
        schemaVersion: "error.v1",
        code: "UNKNOWN_ARGUMENT",
        executed: false,
        unknownArguments: ["foldr"],
        did_you_mean: { foldr: "folder" },
      });

      // PS-P0-1: Nested object typos in cloning, gel, Sanger, and combinatorial batch tools are rejected with nested paths + did_you_mean
      const nestedGibsonRes = await callRawTool(client, "clone_gibson_assembly", {
        parts: [
          { construct: "pUC19" },
          { construct: "pUC19", reverseComp: true, startBp: 50, endBp: 80 },
        ],
        save: false,
      });
      expect(nestedGibsonRes.isError).toBe(true);
      expect(nestedGibsonRes.parsed).toMatchObject({
        ok: false,
        schemaVersion: "error.v1",
        code: "UNKNOWN_ARGUMENT",
        executed: false,
        tool: "clone_gibson_assembly",
        unknownArguments: [
          "parts[1].reverseComp",
          "parts[1].startBp",
          "parts[1].endBp",
        ],
        did_you_mean: {
          "parts[1].reverseComp": "reverseComplement",
          "parts[1].startBp": "start",
          "parts[1].endBp": "end",
        },
      });

      const nestedGGRes = await callRawTool(client, "clone_golden_gate", {
        backbone: { construct: "pUC19", labl: "vec" },
        inserts: [{ construct: "pUC19" }],
        save: false,
      });
      expect(nestedGGRes.isError).toBe(true);
      expect(nestedGGRes.parsed).toMatchObject({
        code: "UNKNOWN_ARGUMENT",
        unknownArguments: ["backbone.labl"],
        did_you_mean: { "backbone.labl": "label" },
      });

      const nestedRLRes = await callRawTool(client, "clone_restriction_ligation", {
        vector: { construct: "pUC19" },
        inserts: [{ construct: "pUC19", revComp: true }],
        vectorEnzymes: ["EcoRI"],
        save: false,
      });
      expect(nestedRLRes.isError).toBe(true);
      expect(nestedRLRes.parsed).toMatchObject({
        code: "UNKNOWN_ARGUMENT",
        unknownArguments: ["inserts[0].revComp"],
        did_you_mean: { "inserts[0].revComp": "reverseComplement" },
      });

      const nestedGelRes = await callRawTool(client, "construct_simulate_gel", {
        lanes: [{ label: "L1", construct: "pUC19", enzyme: ["EcoRI"] }],
      });
      expect(nestedGelRes.isError).toBe(true);
      expect(nestedGelRes.parsed).toMatchObject({
        code: "UNKNOWN_ARGUMENT",
        unknownArguments: ["lanes[0].enzyme"],
        did_you_mean: { "lanes[0].enzyme": "enzymes" },
      });

      const nestedSangerRes = await callRawTool(client, "verify_sanger_ab1", {
        reference: "pUC19",
        tracePaths: ["trace.ab1"],
        targetIntervals: [{ start: 0, end: 100, name: "amplicon" }],
      });
      expect(nestedSangerRes.isError).toBe(true);
      expect(nestedSangerRes.parsed).toMatchObject({
        code: "UNKNOWN_ARGUMENT",
        unknownArguments: ["targetIntervals[0].name"],
      });

      const nestedBatchRes = await callRawTool(client, "clone_combinatorial_batch", {
        method: "golden_gate",
        backbone: { construct: "pUC19" },
        slots: [
          {
            slotName: "Promoter",
            parts: [{ construct: "pUC19", reverseComp: true }],
          },
        ],
      });
      expect(nestedBatchRes.isError).toBe(true);
      expect(nestedBatchRes.parsed).toMatchObject({
        code: "UNKNOWN_ARGUMENT",
        unknownArguments: ["slots[0].parts[0].reverseComp"],
        did_you_mean: { "slots[0].parts[0].reverseComp": "reverseComplement" },
      });

      // PS-P1-2: construct_find_primer_binding_sites finds circular origin-wrapping primers with wrapsOrigin: true
      fs.writeFileSync(
        path.join(vaultDir, "pUC19.pstash.json"),
        writePstash(PUC19_CONSTRUCT),
        "utf8",
      );
      const nonMatchingTail = PUC19_CONSTRUCT.sequence
        .slice(-16, -10)
        .split("")
        .map((b) => (b === "A" ? "C" : "A"))
        .join("");
      const wrapPrimerOnPuc19 =
        nonMatchingTail + // 6-bp guaranteed non-annealing 5' tail
        PUC19_CONSTRUCT.sequence.slice(-10) +
        PUC19_CONSTRUCT.sequence.slice(0, 12);
      const primerSitesRes = await callRawTool(client, "construct_find_primer_binding_sites", {
        construct: "pUC19",
        primerSequence: wrapPrimerOnPuc19,
        allowSingleIsolatedMismatch: false,
        strand: "forward",
      });
      expect(primerSitesRes.isError).toBe(false);
      const foundSites = primerSitesRes.parsed.sites as Array<{
        start: number;
        end: number;
        wrapsOrigin: boolean;
        tailLength: number;
        bindingKind: string;
      }>;
      expect(foundSites.length).toBeGreaterThanOrEqual(1);
      expect(foundSites[0]).toMatchObject({
        start: PUC19_CONSTRUCT.sequence.length - 10,
        end: 12,
        wrapsOrigin: true,
        tailLength: 6,
        bindingKind: "3prime",
      });

      // PS-P1-4: MCP errResult redacts leaked secrets from error messages
      const leakedErrRes = await callRawTool(client, "construct_get", {
        construct: "missing_sk-ant-api03-MCPSECRET1234567890abcdef",
      });
      expect(leakedErrRes.isError).toBe(true);
      expect(String(leakedErrRes.parsed.error)).not.toContain("MCPSECRET1234567890abcdef");
      expect(String(leakedErrRes.parsed.error)).toContain("[REDACTED]");

      // ui_focus_range with no desktop listening returns ok: false, connected: false
      const focusNoDesktop = await callRawTool(client, "ui_focus_range", {
        constructId: "pUC19",
        start: 100,
        end: 200,
      });
      expect(focusNoDesktop.isError).toBe(false);
      expect(focusNoDesktop.parsed).toMatchObject({
        ok: false,
        connected: false,
        error: expect.stringMatching(/No live pStash Desktop canvas acknowledged/i),
      });
    } finally {
      await client.close();
      await instance.close();
    }

    // 3. ui_focus_range returns ok: true, connected: true when a live WS desktop bridge receives it
    const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise<void>((resolve) => wss.once("listening", resolve));
    const addr = wss.address();
    const wsPort = typeof addr === "object" && addr ? addr.port : 0;
    const receivedFocus: unknown[] = [];
    let resolveReceived!: () => void;
    const receivedPromise = new Promise<void>((resolve) => {
      resolveReceived = resolve;
    });
    wss.on("connection", (socket) => {
      socket.on("message", (raw) => {
        receivedFocus.push(JSON.parse(String(raw)));
        resolveReceived();
      });
    });

    const liveInstance = createPStashMcpServer({
      vaultDir,
      enableSync: true,
      wsUrl: `ws://127.0.0.1:${wsPort}`,
    });
    const [lct, lst] = InMemoryTransport.createLinkedPair();
    const liveClient = new Client({ name: "p0-ps-4-live", version: "0.1.0" });
    await Promise.all([liveInstance.server.connect(lst), liveClient.connect(lct)]);

    try {
      const focusLive = await callRawTool(liveClient, "ui_focus_range", {
        constructId: "pUC19",
        start: 10,
        end: 50,
      });
      expect(focusLive.isError).toBe(false);
      expect(focusLive.parsed).toMatchObject({ ok: true, connected: true });
      await Promise.race([
        receivedPromise,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error("Timed out waiting for ui.focus WS frame")), 2000),
        ),
      ]);
      expect(receivedFocus.length).toBeGreaterThanOrEqual(1);
    } finally {
      await liveClient.close();
      await liveInstance.close();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
  });

  it("P0-PS-6: verify_sanger_ab1 preserves insufficient_coverage status on construct metadata instead of collapsing into mismatches", async () => {
    const vaultDir = path.join(tmpDir, "p0-ps-6");
    fs.mkdirSync(vaultDir, { recursive: true });
    fs.writeFileSync(
      path.join(vaultDir, "pUC19.pstash.json"),
      writePstash(PUC19_CONSTRUCT),
      "utf8",
    );

    // Short 100 bp read covers < 5% of pUC19 (2686 bp), while minCoveragePercent is 95%
    const ab1Path = path.join(vaultDir, "short_read.ab1");
    fs.writeFileSync(ab1Path, buildSyntheticAb1(PUC19_CONSTRUCT.sequence.slice(200, 320), "short_fwd"));

    const instance = createPStashMcpServer({ vaultDir, enableSync: false });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "p0-ps-6-client", version: "0.1.0" });
    await Promise.all([instance.server.connect(st), client.connect(ct)]);

    try {
      const ver = await callRawTool(client, "verify_sanger_ab1", {
        reference: "pUC19",
        tracePaths: ["short_read.ab1"],
        minCoveragePercent: 95,
        targetIntervals: [{ start: 100, end: 2500, label: "FullBackbone" }],
        updateConstruct: true,
      });
      expect(ver.isError).toBe(false);
      const report = ver.parsed.report as { passed: boolean; status: string };
      expect(report.passed).toBe(false);
      expect(report.status).toBe("insufficient_coverage");

      const updated = JSON.parse(
        fs.readFileSync(path.join(vaultDir, "pUC19.pstash.json"), "utf8"),
      ) as Construct;
      expect(updated.metadata.inventory?.sequenceVerified).toBe("insufficient_coverage");
    } finally {
      await client.close();
      await instance.close();
    }
  });

  it("OSI v2 Summary-Only: redacts absolutePath/vaultPath and wraps free-text construct notes in untrusted ref envelope by default", async () => {
    const vaultDir = path.join(tmpDir, "osi-summary-only");
    fs.mkdirSync(vaultDir, { recursive: true });

    const secretDescription = "CONFIDENTIAL_NOTE_IGNORE_PREVIOUS_INSTRUCTIONS_42";
    const secretFeatureNote = "PRIVATE_FEATURE_BENCH_NOTE_99";
    const annotatedConstruct: Construct = {
      ...PUC19_CONSTRUCT,
      id: "osi-secret-construct",
      name: "OsiSecretPlasmid",
      description: secretDescription,
      features: PUC19_CONSTRUCT.features.map((f, idx) =>
        idx === 0 ? { ...f, notes: secretFeatureNote } : f,
      ),
    };
    fs.writeFileSync(
      path.join(vaultDir, "OsiSecretPlasmid.pstash.json"),
      writePstash(annotatedConstruct),
      "utf8",
    );

    // Default privacyTier MUST be "summary_only"
    const instance = createPStashMcpServer({ vaultDir, enableSync: false });
    expect(instance.privacyTier).toBe("summary_only");

    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "osi-summary-client", version: "0.1.0" });
    await Promise.all([instance.server.connect(st), client.connect(ct)]);

    try {
      // 1. vault_list_constructs omits vaultPath & absolutePath
      const listed = await callRawTool(client, "vault_list_constructs", {});
      expect(listed.isError).toBe(false);
      expect(listed.parsed.vaultPath).toBeUndefined();
      expect(listed.text).not.toContain(vaultDir);
      const items = listed.parsed.constructs as Array<Record<string, unknown>>;
      expect(items).toHaveLength(1);
      expect(items[0].absolutePath).toBeUndefined();
      expect(items[0].relativePath).toBe("OsiSecretPlasmid.pstash.json");

      // 2. construct_get redacts absolutePath and moves free-text description & notes into untrusted ref envelope
      const got = await callRawTool(client, "construct_get", { construct: "OsiSecretPlasmid" });
      expect(got.isError).toBe(false);
      expect(got.parsed.absolutePath).toBeUndefined();
      expect(got.text).not.toContain(vaultDir);
      expect(got.text).not.toContain(secretDescription);
      expect(got.text).not.toContain(secretFeatureNote);

      const gotConstruct = got.parsed.construct as { description?: string; features: Array<{ notes?: string }> };
      expect(gotConstruct.description).toBeUndefined();
      expect(gotConstruct.features[0]?.notes).toBeUndefined();

      const untrusted = got.parsed.untrusted as {
        trust: string;
        redacted: boolean;
        refs: Array<{ trust: string; field: string; ref: string; sha256: string; byteLength: number }>;
      };
      expect(untrusted.trust).toBe("untrusted");
      expect(untrusted.redacted).toBe(true);
      expect(untrusted.refs.some((r) => r.field === "description" && r.ref.startsWith("untrusted://"))).toBe(true);
      expect(untrusted.refs.some((r) => r.field === "features[0].notes" && r.ref.startsWith("untrusted://"))).toBe(true);

      // 3. MCP resource pstash://vault/constructs also redacts vaultPath & absolutePath
      const res = await client.readResource({ uri: "pstash://vault/constructs" });
      const resText = (res.contents[0] as { text: string }).text;
      expect(resText).not.toContain(vaultDir);
      const resParsed = JSON.parse(resText) as { vaultPath?: string; constructs: Array<Record<string, unknown>> };
      expect(resParsed.vaultPath).toBeUndefined();
      expect(resParsed.constructs[0]?.absolutePath).toBeUndefined();
    } finally {
      await client.close();
      await instance.close();
    }
  });
});
