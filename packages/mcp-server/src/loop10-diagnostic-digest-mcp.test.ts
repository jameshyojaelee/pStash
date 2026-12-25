import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { STARTER_PLASMIDS } from "@pstash/bio-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createPStashMcpServer } from "./server";

describe("Loop 10 MCP Tool: construct_recommend_diagnostic_digest", () => {
  let tmpVault: string;
  let client: Client;
  let closeServer: () => Promise<void>;

  beforeAll(async () => {
    tmpVault = fs.mkdtempSync(path.join(os.tmpdir(), "pstash-loop10-mcp-"));
    const inst = createPStashMcpServer({
      vaultDir: tmpVault,
      enableSync: false,
    });
    closeServer = () => inst.close();

    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await inst.server.connect(serverTransport);
    client = new Client({ name: "loop10-test-client", version: "1.0.0" });
    await client.connect(clientTransport);

    const puc19 = STARTER_PLASMIDS[0];
    await client.callTool({
      name: "construct_create",
      arguments: {
        name: puc19.name,
        sequence: puc19.sequence,
        topology: puc19.topology,
      },
    });
  });

  afterAll(async () => {
    await client.close();
    await closeServer();
    fs.rmSync(tmpVault, { recursive: true, force: true });
  });

  it("recommends ranked 1/2-enzyme diagnostic digests with insert orientation discrimination and enforces closed-schema argument checks", async () => {
    // pUC19 is pre-seeded in starter vault
    const res = await client.callTool({
      name: "construct_recommend_diagnostic_digest",
      arguments: {
        construct: "pUC19",
        minBands: 2,
        maxBands: 4,
        maxRecommendations: 5,
      },
    });
    expect(res.isError).toBeFalsy();
    const body = JSON.parse((res.content as Array<{ text: string }>)[0].text) as {
      ok: boolean;
      constructName: string;
      recommendations: Array<{
        rank: number;
        enzymes: string[];
        fragmentCount: number;
        score: number;
        bufferCompatibility: { compatible: boolean };
      }>;
    };
    expect(body.ok).toBe(true);
    expect(body.constructName).toBe("pUC19");
    expect(body.recommendations.length).toBeGreaterThan(0);
    expect(body.recommendations[0].rank).toBe(1);
    expect(body.recommendations[0].fragmentCount).toBeGreaterThanOrEqual(2);
    expect(body.recommendations[0].bufferCompatibility.compatible).toBe(true);

    // Orientation discrimination mode on pUC19 MCS window
    const orientRes = await client.callTool({
      name: "construct_recommend_diagnostic_digest",
      arguments: {
        construct: "pUC19",
        insertStart: 396,
        insertEnd: 455,
        maxRecommendations: 3,
      },
    });
    expect(orientRes.isError).toBeFalsy();
    const orientBody = JSON.parse((orientRes.content as Array<{ text: string }>)[0].text) as {
      comparisonMode: string;
      recommendations: Array<{ comparison?: { mode: string } }>;
    };
    expect(orientBody.comparisonMode).toBe("insert_orientation");

    // Closed-schema unknown argument rejection with didYouMean suggestion
    const typoRes = await client.callTool({
      name: "construct_recommend_diagnostic_digest",
      arguments: {
        construct: "pUC19",
        maxRecomendations: 5,
      },
    });
    expect(typoRes.isError).toBe(true);
    const errText = (typoRes.content as Array<{ text: string }>)[0].text;
    expect(errText).toMatch(/UNKNOWN_ARGUMENT|Unknown argument/i);
    expect(errText).toContain("maxRecommendations");
  });
});
