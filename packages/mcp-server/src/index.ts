#!/usr/bin/env node
/**
 * @pstash/mcp-server
 * Deterministic MCP server for AI agents (Claude, Codex, Antigravity, Cursor).
 * Exposes 56 Zod-validated bioinformatics & vault tools, resources, and prompts.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BIO_CORE_VERSION, STARTER_PLASMIDS } from "@pstash/bio-core";
import {
  DEFAULT_HTTP_MCP_HOST,
  DEFAULT_HTTP_MCP_PORT,
  startPStashHttpMcpServer,
} from "./http-server";
import {
  MCP_SERVER_VERSION,
  createPStashMcpServer,
  runMcpStdioServer,
} from "./server";
import { ALL_TOOL_NAMES } from "./tools/register-tools";

export {
  MCP_SERVER_VERSION,
  createPStashMcpServer,
  resolvePrivacyTier,
  runMcpStdioServer,
  type PStashMcpServerInstance,
  type PStashMcpServerOptions,
  type PStashPrivacyTier,
} from "./server";
export {
  DEFAULT_HTTP_MAX_SESSIONS,
  DEFAULT_HTTP_MCP_HOST,
  DEFAULT_HTTP_MCP_PORT,
  DEFAULT_HTTP_SESSION_TTL_MS,
  buildPStashOpenApiSchema,
  startPStashHttpMcpServer,
  type PStashHttpMcpServerInstance,
  type PStashHttpMcpServerOptions,
} from "./http-server";
export {
  SyncBridge,
  DEFAULT_WS_URL,
  type ExtendedSyncEvent,
  type MigrationCompletedSyncEvent,
  type SyncBridgeOptions,
} from "./sync-bridge";
export {
  DEFAULT_OSI_VAULT_DIR,
  VaultManager,
  atomicWriteFileSync,
  sanitizeFilename,
  sanitizeRelativeSubpath,
  extensionForFormat,
  formatFromFilename,
  type VaultConstructSummary,
  type VaultManagerOptions,
  type VaultNoteSummary,
} from "./vault-io";
export { ALL_TOOL_NAMES, registerAllTools, type PStashToolName } from "./tools/register-tools";
export { registerVaultResources } from "./resources";
export { registerVaultPrompts } from "./prompts";

export function getServerInfo(): {
  name: string;
  version: string;
  bioCoreVersion: string;
  starterCount: number;
  toolCount: number;
} {
  return {
    name: "pstash-mcp",
    version: MCP_SERVER_VERSION,
    bioCoreVersion: BIO_CORE_VERSION,
    starterCount: STARTER_PLASMIDS.length,
    toolCount: ALL_TOOL_NAMES.length,
  };
}

interface McpCliFlags {
  http: boolean;
  port?: number;
  host?: string;
  token?: string;
  tokenFilePath?: string;
  requireAuth: boolean;
  allowNoAuth?: boolean;
  allowExternalPaths: boolean;
  allowedOrigins: string[];
  vaultDir?: string;
  wsUrl?: string;
  privacyTier?: "open_local_default" | "summary_only" | "strict_offline";
}

function parsePortValue(raw: string): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid --port value "${raw}". Expected an integer between 0 and 65535.`);
  }
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new Error(`Invalid --port value "${raw}". Expected an integer between 0 and 65535.`);
  }
  return parsed;
}

function parseCliFlags(argv: string[]): McpCliFlags {
  let http = false;
  let port: number | undefined;
  let host: string | undefined;
  let token: string | undefined;
  let tokenFilePath: string | undefined;
  let requireAuth = false;
  let allowNoAuth: boolean | undefined;
  let allowExternalPaths = false;
  const allowedOrigins: string[] = [];
  let vaultDir: string | undefined;
  let wsUrl: string | undefined;
  let privacyTier: "open_local_default" | "summary_only" | "strict_offline" | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--http") {
      http = true;
    } else if (arg === "--auth") {
      requireAuth = true;
    } else if (arg === "--allow-no-auth") {
      allowNoAuth = true;
    } else if (arg === "--allow-external-paths") {
      allowExternalPaths = true;
    } else if (arg === "--allowed-origin" && argv[i + 1]) {
      allowedOrigins.push(argv[++i]);
    } else if (arg.startsWith("--allowed-origin=")) {
      allowedOrigins.push(arg.slice("--allowed-origin=".length));
    } else if (arg === "--port") {
      const next = argv[++i];
      if (next === undefined) {
        throw new Error("Missing value for --port. Expected an integer between 0 and 65535.");
      }
      port = parsePortValue(next);
    } else if (arg.startsWith("--port=")) {
      port = parsePortValue(arg.slice("--port=".length));
    } else if (arg === "--host" && argv[i + 1]) {
      host = argv[++i];
    } else if (arg.startsWith("--host=")) {
      host = arg.slice("--host=".length);
    } else if (arg === "--token" && argv[i + 1]) {
      token = argv[++i];
    } else if (arg.startsWith("--token=")) {
      token = arg.slice("--token=".length);
    } else if (arg === "--token-file" && argv[i + 1]) {
      tokenFilePath = argv[++i];
    } else if (arg.startsWith("--token-file=")) {
      tokenFilePath = arg.slice("--token-file=".length);
    } else if (arg === "--privacy-tier" && argv[i + 1]) {
      const val = argv[++i].trim().toLowerCase();
      if (val === "open_local_default" || val === "summary_only" || val === "strict_offline") {
        privacyTier = val;
      } else {
        throw new Error(`Invalid --privacy-tier "${val}". Expected open_local_default, summary_only, or strict_offline.`);
      }
    } else if (arg.startsWith("--privacy-tier=")) {
      const val = arg.slice("--privacy-tier=".length).trim().toLowerCase();
      if (val === "open_local_default" || val === "summary_only" || val === "strict_offline") {
        privacyTier = val;
      } else {
        throw new Error(`Invalid --privacy-tier "${val}". Expected open_local_default, summary_only, or strict_offline.`);
      }
    } else if (arg === "--vault" && argv[i + 1]) {
      vaultDir = argv[++i];
    } else if (arg.startsWith("--vault=")) {
      vaultDir = arg.slice("--vault=".length);
    } else if (arg === "--ws-url" && argv[i + 1]) {
      wsUrl = argv[++i];
    } else if (arg.startsWith("--ws-url=")) {
      wsUrl = arg.slice("--ws-url=".length);
    }
  }
  return {
    http,
    port,
    host,
    token,
    tokenFilePath,
    requireAuth,
    allowNoAuth,
    allowExternalPaths,
    allowedOrigins,
    vaultDir,
    wsUrl,
    privacyTier,
  };
}

function canonicalizeEntryPath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function isDirectEntrypoint(): boolean {
  if (!process.argv[1]) return false;
  try {
    const thisFile = canonicalizeEntryPath(fileURLToPath(import.meta.url));
    const entryFile = canonicalizeEntryPath(process.argv[1]);
    return thisFile === entryFile;
  } catch {
    return false;
  }
}

if (isDirectEntrypoint()) {
  try {
    const flags = parseCliFlags(process.argv.slice(2));
    if (flags.http) {
      startPStashHttpMcpServer({
        port: flags.port ?? DEFAULT_HTTP_MCP_PORT,
        host: flags.host ?? DEFAULT_HTTP_MCP_HOST,
        token: flags.token,
        tokenFilePath: flags.tokenFilePath,
        requireAuth: flags.requireAuth,
        allowNoAuth: flags.allowNoAuth,
        allowExternalPaths: flags.allowExternalPaths,
        allowedOrigins: flags.allowedOrigins,
        vaultDir: flags.vaultDir,
        wsUrl: flags.wsUrl,
        privacyTier: flags.privacyTier,
      })
        .then((instance) => {
          const authLine = instance.generatedToken
            ? `Bearer token enabled (generated: ${instance.generatedToken})`
            : instance.tokenProtected
              ? "Bearer token enabled"
              : "Open (local bind)";
          process.stdout.write(
            `[pstash-mcp] Streamable HTTP MCP server listening on ${instance.mcpEndpoint}\n` +
              `  Health:  ${instance.healthEndpoint}\n` +
              `  OpenAPI: ${instance.openApiEndpoint}\n` +
              `  Auth:    ${authLine}\n`,
          );
          const shutdown = () => {
            void instance.close().finally(() => process.exit(0));
          };
          process.once("SIGINT", shutdown);
          process.once("SIGTERM", shutdown);
        })
        .catch((err) => {
          process.stderr.write(
            `[pstash-mcp] fatal error: ${err instanceof Error ? err.message : String(err)}\n`,
          );
          process.exit(1);
        });
    } else {
      runMcpStdioServer({
        vaultDir: flags.vaultDir,
        allowExternalPaths: flags.allowExternalPaths,
        wsUrl: flags.wsUrl,
        privacyTier: flags.privacyTier,
      }).catch((err) => {
        process.stderr.write(
          `[pstash-mcp] fatal error: ${err instanceof Error ? err.message : String(err)}\n`,
        );
        process.exit(1);
      });
    }
  } catch (err) {
    process.stderr.write(
      `[pstash-mcp] fatal error: ${err instanceof Error ? err.message : String(err)}\n`,
    );
    process.exit(1);
  }
}
