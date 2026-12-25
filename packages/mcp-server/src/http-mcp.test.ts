import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { PUC19_CONSTRUCT } from "@pstash/bio-core";
import {
  ALL_TOOL_NAMES,
  type PStashHttpMcpServerInstance,
  MCP_SERVER_VERSION,
  startPStashHttpMcpServer,
} from "./index";

async function callJsonTool<T = Record<string, unknown>>(
  client: Client,
  name: string,
  args: Record<string, unknown>,
): Promise<T> {
  const res = await client.callTool({ name, arguments: args });
  const content = res.content as Array<{ type: string; text?: string }>;
  const text = content.find((c) => c.type === "text")?.text ?? "{}";
  const parsed = JSON.parse(text) as T;
  if (res.isError) {
    throw new Error(`Tool ${name} failed: ${text}`);
  }
  return parsed;
}

describe("@pstash/mcp-server Streamable HTTP MCP & OpenAPI", () => {
  let tmpDir: string;
  let defaultServer: PStashHttpMcpServerInstance;
  let openServer: PStashHttpMcpServerInstance;
  let protectedServer: PStashHttpMcpServerInstance;
  const authToken = "cg_test_bearer_token_98765";

  beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pstash-http-mcp-test-"));
    defaultServer = await startPStashHttpMcpServer({
      port: 0,
      host: "127.0.0.1",
      vaultDir: tmpDir,
      enableSync: false,
    });
    openServer = await startPStashHttpMcpServer({
      port: 0,
      host: "127.0.0.1",
      vaultDir: tmpDir,
      enableSync: false,
      allowNoAuth: true,
      allowedOrigins: ["http://localhost:5173", "http://127.0.0.1:5173"],
    });
    protectedServer = await startPStashHttpMcpServer({
      port: 0,
      host: "127.0.0.1",
      vaultDir: tmpDir,
      enableSync: false,
      token: authToken,
    });
  });

  afterAll(async () => {
    await defaultServer.close();
    await openServer.close();
    await protectedServer.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("enforces per-launch Bearer token auth by default on loopback and rejects arbitrary localhost Origins", async () => {
    expect(defaultServer.tokenProtected).toBe(true);
    expect(defaultServer.generatedToken).toMatch(/^cg_/);

    // Unauthenticated request rejected with 401 by default
    const unauth = await fetch(defaultServer.mcpEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(unauth.status).toBe(401);

    // Valid generated Bearer token accepted (200)
    const authed = await fetch(defaultServer.mcpEndpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${defaultServer.generatedToken}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "default-auth-test", version: "1.0.0" },
        },
      }),
    });
    expect(authed.status).toBe(200);

    // Arbitrary http://localhost:9999 browser Origin rejected with 403 by default
    const untrustedLocalOrigin = await fetch(defaultServer.healthEndpoint, {
      headers: { Origin: "http://localhost:9999" },
    });
    expect(untrustedLocalOrigin.status).toBe(403);
    expect(untrustedLocalOrigin.headers.get("access-control-allow-origin")).toBeNull();

    // Packaged Tauri app Origin is allowed by default
    const tauriOrigin = await fetch(defaultServer.healthEndpoint, {
      headers: { Origin: "tauri://localhost" },
    });
    expect(tauriOrigin.status).toBe(200);
    expect(tauriOrigin.headers.get("access-control-allow-origin")).toBe("tauri://localhost");
  });

  it("serves GET /health with transport metadata and strict allowlisted CORS headers", async () => {
    expect(openServer.port).toBeGreaterThan(0);
    const res = await fetch(openServer.healthEndpoint);
    expect(res.status).toBe(200);
    // Must NEVER emit wildcard Access-Control-Allow-Origin: *
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
    expect(res.headers.get("access-control-expose-headers")).toContain("Mcp-Session-Id");

    // Explicitly allowlisted Origin is reflected cleanly with Vary: Origin
    const localCorsRes = await fetch(openServer.healthEndpoint, {
      headers: { Origin: "http://localhost:5173" },
    });
    expect(localCorsRes.status).toBe(200);
    expect(localCorsRes.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
    expect(localCorsRes.headers.get("vary")).toContain("Origin");

    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({
      status: "ok",
      name: "pstash-mcp",
      version: MCP_SERVER_VERSION,
      transport: "streamable-http",
      tools: ALL_TOOL_NAMES.length,
      mcpEndpoint: "/mcp",
    });
  });

  it("handles OPTIONS CORS preflight for localhost and rejects cross-origin attackers with 403", async () => {
    const allowedPreflight = await fetch(openServer.mcpEndpoint, {
      method: "OPTIONS",
      headers: { Origin: "http://127.0.0.1:5173" },
    });
    expect(allowedPreflight.status).toBe(204);
    expect(allowedPreflight.headers.get("access-control-allow-origin")).toBe("http://127.0.0.1:5173");
    const allowHeaders = allowedPreflight.headers.get("access-control-allow-headers") ?? "";
    expect(allowHeaders).toContain("Content-Type");
    expect(allowHeaders).toContain("Authorization");
    expect(allowHeaders).toContain("Mcp-Session-Id");
    expect(allowedPreflight.headers.get("access-control-expose-headers")).toContain("Mcp-Session-Id");

    // Cross-origin attacker must be rejected with 403 on both OPTIONS and POST /mcp
    const evilPreflight = await fetch(openServer.mcpEndpoint, {
      method: "OPTIONS",
      headers: { Origin: "https://evil-attacker.example" },
    });
    expect(evilPreflight.status).toBe(403);
    expect(evilPreflight.headers.get("access-control-allow-origin")).toBeNull();

    const evilPost = await fetch(openServer.mcpEndpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://evil-attacker.example",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(evilPost.status).toBe(403);
    expect(evilPost.headers.get("access-control-allow-origin")).toBeNull();
  });

  it("rejects DNS rebinding Host headers with 403", async () => {
    const httpMod = await import("node:http");
    const statusCode = await new Promise<number>((resolve, reject) => {
      const req = httpMod.request(
        {
          host: "127.0.0.1",
          port: openServer.port,
          path: "/mcp",
          method: "POST",
          headers: {
            Host: `evil.attacker.example:${openServer.port}`,
            "Content-Type": "application/json",
          },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on("error", reject);
      req.end(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }));
    });
    expect(statusCode).toBe(403);
  });

  it("auto-generates Bearer token when allowNoAuth is false and enforces session caps", async () => {
    const cappedServer = await startPStashHttpMcpServer({
      port: 0,
      host: "127.0.0.1",
      vaultDir: tmpDir,
      enableSync: false,
      allowNoAuth: false,
      maxSessions: 2,
      sessionTtlMs: 5000,
    });

    try {
      expect(cappedServer.tokenProtected).toBe(true);
      expect(cappedServer.generatedToken).toBeTruthy();

      // Unauthenticated request rejected with 401
      const unauth = await fetch(cappedServer.mcpEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      expect(unauth.status).toBe(401);

      const authHeaders = {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${cappedServer.generatedToken}`,
      };

      const initPayload = JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "cap-test", version: "1.0.0" },
        },
      });

      const s1 = await fetch(cappedServer.mcpEndpoint, {
        method: "POST",
        headers: authHeaders,
        body: initPayload,
      });
      expect(s1.status).toBe(200);
      const s2 = await fetch(cappedServer.mcpEndpoint, {
        method: "POST",
        headers: authHeaders,
        body: initPayload,
      });
      expect(s2.status).toBe(200);
      expect(cappedServer.getActiveSessionCount()).toBe(2);

      // 3rd session exceeds maxSessions: 2 -> 429
      const s3 = await fetch(cappedServer.mcpEndpoint, {
        method: "POST",
        headers: authHeaders,
        body: initPayload,
      });
      expect(s3.status).toBe(429);
    } finally {
      await cappedServer.close();
    }
  });

  it("serves OpenAPI 3.1.0 schema at GET /openapi.json documenting core capabilities", async () => {
    const res = await fetch(openServer.openApiEndpoint);
    expect(res.status).toBe(200);

    const spec = (await res.json()) as {
      openapi: string;
      info: { title: string; version: string };
      paths: Record<string, unknown>;
      components: {
        securitySchemes: Record<string, unknown>;
        schemas: { PStashToolName: { enum: string[] } };
      };
      "x-pstash-tools": string[];
    };

    expect(spec.openapi).toBe("3.1.0");
    expect(spec.info.version).toBe(MCP_SERVER_VERSION);
    expect(spec.paths["/health"]).toBeDefined();
    expect(spec.paths["/mcp"]).toBeDefined();
    expect(spec.components.securitySchemes.BearerAuth).toBeDefined();
    expect(spec.components.schemas.PStashToolName.enum).toHaveLength(ALL_TOOL_NAMES.length);
    expect(spec["x-pstash-tools"]).toEqual([...ALL_TOOL_NAMES]);

    // Verify OpenAPI /mcp examples match Zod tool schemas
    const mcpPost = (spec.paths["/mcp"] as {
      post: {
        requestBody: {
          content: {
            "application/json": {
              examples: Record<string, { value: { params: { arguments: Record<string, unknown> } } }>;
            };
          };
        };
      };
    }).post;
    const examples = mcpPost.requestBody.content["application/json"].examples;
    expect(examples.inspectConstruct.value.params.arguments).toHaveProperty("construct", "pUC19");
    expect(examples.cloneGoldenGate.value.params.arguments).toHaveProperty("backbone");
    expect(examples.cloneGoldenGate.value.params.arguments).toHaveProperty("inserts");
    expect(examples.verifySanger.value.params.arguments).toHaveProperty("tracePaths");
  });

  it("connects via StreamableHTTPClientTransport, lists all 56 tools, and runs construct_create + construct_simulate_digest", async () => {
    const transport = new StreamableHTTPClientTransport(new URL(openServer.mcpEndpoint));
    const client = new Client({ name: "pstash-http-test-client", version: "0.1.0" });

    await client.connect(transport);
    expect(transport.sessionId).toBeTruthy();

    try {
      const toolsRes = await client.listTools();
      const names = toolsRes.tools.map((t) => t.name).sort();
      expect(names).toHaveLength(ALL_TOOL_NAMES.length);
      expect(names).toEqual([...ALL_TOOL_NAMES].sort());

      const created = await callJsonTool<{ ok: boolean; name: string; relativePath: string }>(
        client,
        "construct_create",
        {
          name: "HttpTestPlasmid",
          sequence: PUC19_CONSTRUCT.sequence,
          topology: "circular",
        },
      );
      expect(created.ok).toBe(true);
      expect(created.relativePath).toBe("HttpTestPlasmid.pstash.json");
      expect(fs.existsSync(path.join(tmpDir, "HttpTestPlasmid.pstash.json"))).toBe(true);

      const digest = await callJsonTool<{
        fragmentCount: number;
        fragmentSizesBp: number[];
      }>(client, "construct_simulate_digest", {
        construct: "HttpTestPlasmid",
        enzymes: ["EcoRI", "HindIII"],
      });
      expect(digest.fragmentCount).toBe(2);
      expect(digest.fragmentSizesBp[0] + digest.fragmentSizesBp[1]).toBe(
        PUC19_CONSTRUCT.sequence.length,
      );

      await transport.terminateSession();
    } finally {
      await client.close();
    }
  });

  it("enforces Bearer token auth on /mcp (401 rejected, 200 accepted)", async () => {
    // Health endpoint remains accessible without auth
    const healthRes = await fetch(protectedServer.healthEndpoint);
    expect(healthRes.status).toBe(200);

    // Missing token -> 401
    const noAuthRes = await fetch(protectedServer.mcpEndpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(noAuthRes.status).toBe(401);

    // Wrong token -> 401
    const wrongAuthRes = await fetch(protectedServer.mcpEndpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer wrong-token",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(wrongAuthRes.status).toBe(401);

    // Valid Bearer token via official StreamableHTTPClientTransport -> 200 & 27 tools
    const authedTransport = new StreamableHTTPClientTransport(
      new URL(protectedServer.mcpEndpoint),
      {
        requestInit: {
          headers: {
            Authorization: `Bearer ${authToken}`,
          },
        },
      },
    );
    const authedClient = new Client({ name: "pstash-authed-http-client", version: "0.1.0" });
    await authedClient.connect(authedTransport);

    try {
      const toolsRes = await authedClient.listTools();
      expect(toolsRes.tools).toHaveLength(ALL_TOOL_NAMES.length);
      await authedTransport.terminateSession();
    } finally {
      await authedClient.close();
    }
  });

  it("launches `pstash-mcp --http` cleanly when invoked through a symlink", async () => {
    const mcpBin = path.resolve(__dirname, "../dist/index.js");
    if (!fs.existsSync(mcpBin)) {
      throw new Error(`Built MCP binary not found at ${mcpBin}. Run npm run build:mcp first.`);
    }
    const symlinkBin = path.join(tmpDir, "pstash-mcp-symlink.mjs");
    fs.symlinkSync(mcpBin, symlinkBin);

    const child = spawn(
      process.execPath,
      [symlinkBin, "--http", "--port", "0", "--host", "127.0.0.1", "--vault", tmpDir],
      { env: { ...process.env, PSTASH_DISABLE_SYNC: "1" } },
    );

    try {
      const healthUrl = await new Promise<string>((resolve, reject) => {
        let out = "";
        const timer = setTimeout(() => reject(new Error(`Timed out waiting for symlinked MCP:\n${out}`)), 8000);
        child.stdout.on("data", (chunk) => {
          out += String(chunk);
          const m = /Health:\s+(http:\/\/127\.0\.0\.1:\d+\/health)/.exec(out);
          if (m) {
            clearTimeout(timer);
            resolve(m[1]);
          }
        });
        child.stderr.on("data", (chunk) => {
          out += String(chunk);
        });
        child.once("exit", (code) => {
          clearTimeout(timer);
          reject(new Error(`Symlinked MCP exited early with code ${code}:\n${out}`));
        });
      });

      const res = await fetch(healthUrl);
      expect(res.status).toBe(200);
    } finally {
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => child.once("exit", () => resolve()));
    }
  });

  it("M2.9: returns HTTP 413 cleanly for both Content-Length and streamed >16 MiB payloads without destroying the socket prematurely", async () => {
    const httpMod = await import("node:http");

    // 1. Oversized Content-Length rejected upfront with HTTP 413
    const clResult = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      let settled = false;
      let responseStarted = false;
      const req = httpMod.request(
        {
          host: "127.0.0.1",
          port: openServer.port,
          path: "/mcp",
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Content-Length": String(16 * 1024 * 1024 + 1024),
          },
        },
        (res) => {
          responseStarted = true;
          const chunks: Buffer[] = [];
          res.on("data", (c) => chunks.push(Buffer.from(c)));
          res.on("end", () => {
            if (!settled) {
              settled = true;
              resolve({
                status: res.statusCode ?? 0,
                body: Buffer.concat(chunks).toString("utf8"),
              });
            }
            req.destroy();
          });
        },
      );
      req.on("error", (err) => {
        const code = (err as NodeJS.ErrnoException).code;
        if (responseStarted && (code === "EPIPE" || code === "ECONNRESET")) {
          return;
        }
        if (!settled) {
          settled = true;
          reject(err);
        }
      });
      // Send a single chunk without sending 16 MiB
      req.write("{");
    });
    expect(clResult.status).toBe(413);
    expect(JSON.parse(clResult.body)).toMatchObject({
      jsonrpc: "2.0",
      error: { message: expect.stringMatching(/16 MiB/i) },
    });

    // 2. Streamed chunked payload > 16 MiB (no Content-Length) receives HTTP 413 cleanly
    const streamedResult = await new Promise<{ status: number; body: string }>(
      (resolve, reject) => {
        let settled = false;
        let responseStarted = false;
        let receivedStatus = 0;
        const bodyChunks: Buffer[] = [];
        const req = httpMod.request(
          {
            host: "127.0.0.1",
            port: openServer.port,
            path: "/mcp",
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Transfer-Encoding": "chunked",
            },
          },
          (res) => {
            responseStarted = true;
            receivedStatus = res.statusCode ?? 0;
            res.on("data", (c) => bodyChunks.push(Buffer.from(c)));
            res.on("error", (err) => {
              const code = (err as NodeJS.ErrnoException).code;
              if (
                receivedStatus === 413 &&
                bodyChunks.length > 0 &&
                (code === "ECONNRESET" || code === "EPIPE")
              ) {
                if (!settled) {
                  settled = true;
                  resolve({
                    status: receivedStatus,
                    body: Buffer.concat(bodyChunks).toString("utf8"),
                  });
                }
                return;
              }
              if (!settled) {
                settled = true;
                reject(err);
              }
            });
            res.on("end", () => {
              if (!settled) {
                settled = true;
                resolve({
                  status: receivedStatus,
                  body: Buffer.concat(bodyChunks).toString("utf8"),
                });
              }
              req.destroy();
            });
          },
        );
        req.on("error", (err) => {
          const code = (err as NodeJS.ErrnoException).code;
          if (responseStarted && (code === "EPIPE" || code === "ECONNRESET")) {
            return;
          }
          if (!settled) {
            settled = true;
            reject(err);
          }
        });
        const chunk = Buffer.alloc(256 * 1024, "a");
        const totalChunks = 68; // 17 MiB > 16 MiB limit
        let sent = 0;
        const pushNext = () => {
          if (settled || responseStarted || req.destroyed) {
            return;
          }
          if (sent >= totalChunks) {
            if (!req.writableEnded) {
              req.end();
            }
            return;
          }
          sent += 1;
          const canContinue = req.write(chunk);
          if (canContinue) {
            setImmediate(pushNext);
          } else {
            req.once("drain", pushNext);
          }
        };
        pushNext();
      },
    );
    expect(streamedResult.status).toBe(413);
    expect(JSON.parse(streamedResult.body)).toMatchObject({
      jsonrpc: "2.0",
      error: { message: expect.stringMatching(/16 MiB/i) },
    });
  });
});
