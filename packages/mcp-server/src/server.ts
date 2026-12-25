/**
 * Factory and STDIO runner for the pStash MCP Server.
 *
 * Designed so tests can connect in-memory via `InMemoryTransport` while
 * production agents (Claude Code/Desktop, Codex, Antigravity, Cursor) connect
 * over `StdioServerTransport`.
 */

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerVaultPrompts } from "./prompts";
import { registerVaultResources } from "./resources";
import { SyncBridge } from "./sync-bridge";
import { ALL_TOOL_NAMES, registerAllTools } from "./tools/register-tools";
import { VaultManager } from "./vault-io";

export const MCP_SERVER_VERSION = "0.2.5" as const;

export type PStashPrivacyTier = "open_local_default" | "summary_only" | "strict_offline";

export function resolvePrivacyTier(explicit?: PStashPrivacyTier): PStashPrivacyTier {
  if (explicit) return explicit;
  const envVal = process.env.PSTASH_PRIVACY_TIER?.trim().toLowerCase();
  if (envVal === "open_local_default" || envVal === "summary_only" || envVal === "strict_offline") {
    return envVal;
  }
  return "summary_only";
}

export interface PStashMcpServerOptions {
  vaultDir?: string;
  allowExternalPaths?: boolean;
  wsUrl?: string;
  enableSync?: boolean;
  syncConnectTimeoutMs?: number;
  privacyTier?: PStashPrivacyTier;
  name?: string;
  version?: string;
}

export interface PStashMcpServerInstance {
  server: McpServer;
  vault: VaultManager;
  sync: SyncBridge;
  privacyTier: PStashPrivacyTier;
  toolNames: readonly string[];
  close: () => Promise<void>;
}

/**
 * Create a fully wired pStash `McpServer` instance with all 56 tools,
 * vault resources, and cloning/verification prompts registered.
 */
export function createPStashMcpServer(
  options: PStashMcpServerOptions = {},
): PStashMcpServerInstance {
  const privacyTier = resolvePrivacyTier(options.privacyTier);
  const vault = new VaultManager(options.vaultDir, {
    allowExternalPaths: options.allowExternalPaths,
  });
  const sync = new SyncBridge({
    wsUrl: options.wsUrl,
    source: "mcp",
    enabled: options.enableSync,
    connectTimeoutMs: options.syncConnectTimeoutMs,
  });

  const server = new McpServer({
    name: options.name ?? "pstash-mcp",
    version: options.version ?? MCP_SERVER_VERSION,
  });

  registerAllTools(server, vault, sync, { privacyTier });
  registerVaultResources(server, vault, sync, { privacyTier });
  registerVaultPrompts(server);

  return {
    server,
    vault,
    sync,
    privacyTier,
    toolNames: ALL_TOOL_NAMES,
    close: async () => {
      await server.close();
    },
  };
}

/**
 * Launch the pStash MCP server attached to `StdioServerTransport`.
 */
export async function runMcpStdioServer(
  options: PStashMcpServerOptions = {},
): Promise<PStashMcpServerInstance> {
  const instance = createPStashMcpServer(options);
  const transport = new StdioServerTransport();
  await instance.server.connect(transport);
  return instance;
}
