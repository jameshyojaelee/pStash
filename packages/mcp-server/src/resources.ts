/**
 * MCP Resources exposing pStash vault constructs, oligo library, and preferences.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { PStashPrivacyTier } from "./server";
import type { SyncBridge } from "./sync-bridge";
import type { VaultManager } from "./vault-io";

export function registerVaultResources(
  server: McpServer,
  vault: VaultManager,
  sync?: SyncBridge,
  options?: { privacyTier?: PStashPrivacyTier },
): void {
  const privacyTier: PStashPrivacyTier = options?.privacyTier ?? "summary_only";
  const isSummaryOnly = privacyTier === "summary_only" || privacyTier === "strict_offline";

  server.registerResource(
    "vault-constructs",
    "pstash://vault/constructs",
    {
      title: "Vault Constructs Index",
      description:
        "JSON index of all DNA, RNA, and protein constructs in the active pStash vault.",
      mimeType: "application/json",
    },
    async (uri) => {
      const rawConstructs = vault.listConstructs();
      const constructs = isSummaryOnly
        ? rawConstructs.map(({ absolutePath: _abs, ...rest }) => rest)
        : rawConstructs;
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(
              {
                ...(isSummaryOnly ? { privacyTier } : { vaultPath: vault.rootDir }),
                count: constructs.length,
                constructs,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.registerResource(
    "vault-oligos",
    "pstash://vault/oligos",
    {
      title: "Vault Oligo Library",
      description: "JSON library of saved cloning and sequencing primers/oligos in the vault.",
      mimeType: "application/json",
    },
    async (uri) => {
      const oligos = vault.readOligos();
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(
              {
                ...(isSummaryOnly ? { privacyTier } : { vaultPath: vault.rootDir }),
                count: oligos.length,
                oligos,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.registerResource(
    "vault-preferences",
    "pstash://vault/preferences",
    {
      title: "Vault Preferences & Custom Libraries",
      description:
        "Active pStash vault preferences, custom feature count, and custom enzyme sets.",
      mimeType: "application/json",
    },
    async (uri) => {
      const preferences = vault.readPreferences() ?? {};
      const customFeatures = vault.readCustomFeatures();
      const enzymeSets = vault.readEnzymeSets();
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(
              {
                ...(isSummaryOnly ? { privacyTier } : { vaultPath: vault.rootDir }),
                preferences,
                customFeatureCount: customFeatures.length,
                enzymeSets,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.registerResource(
    "ui-active-context",
    "pstash://ui/active-context",
    {
      title: "Live Workbench Active Context",
      description:
        "Real-time snapshot of the open pStash Desktop canvas: active construct, selected nucleotide/AA range, overlapping features, diagnostics counts, and pending Bio-Proposals.",
      mimeType: "application/json",
    },
    async (uri) => {
      const snapshot = sync ? await sync.requestUiContext(700) : null;
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: JSON.stringify(
              snapshot
                ? { connected: true, ...snapshot }
                : {
                    connected: false,
                    message:
                      "pStash Desktop bridge is not connected; inspect constructs via pstash://vault/constructs.",
                  },
              null,
              2,
            ),
          },
        ],
      };
    },
  );
}
