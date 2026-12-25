import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Command } from "commander";
import { DEFAULT_HTTP_MCP_PORT } from "@pstash/mcp-server";
import { ansi, printError, printJson } from "../formatters";
import { DEFAULT_CLI_WS_URL } from "../sync-client";

export const INSTALL_AGENT_TARGETS = [
  "claude-code",
  "claude-desktop",
  "claude-cowork",
  "antigravity",
  "codex",
  "chatgpt",
  "all",
] as const;

export type InstallAgentTarget = (typeof INSTALL_AGENT_TARGETS)[number];
export type ConcreteInstallTarget = Exclude<InstallAgentTarget, "all">;

export interface InstallAgentActionResult {
  target: ConcreteInstallTarget;
  mode: "json" | "toml" | "http-instructions";
  configPath?: string;
  backupPath?: string;
  existed?: boolean;
  dryRun: boolean;
  changed: boolean;
  preservedServers?: string[];
  message: string;
  instructions?: {
    startCommand: string;
    startCommandWithToken: string;
    mcpEndpoint: string;
    healthEndpoint: string;
    openApiEndpoint: string;
    tunnelCommands: string[];
    steps: string[];
  };
}

export interface InstallAgentOptions {
  vault?: string;
  configDir?: string;
  port?: number;
  dryRun?: boolean;
  json?: boolean;
}

function resolveDefaultConfigPath(target: Exclude<ConcreteInstallTarget, "chatgpt">): string {
  const home = os.homedir();
  switch (target) {
    case "claude-code":
      return path.join(home, ".claude.json");
    case "claude-desktop":
    case "claude-cowork": {
      if (process.platform === "darwin") {
        return path.join(
          home,
          "Library",
          "Application Support",
          "Claude",
          "claude_desktop_config.json",
        );
      }
      if (process.platform === "win32") {
        const appData = process.env.APPDATA ?? path.join(home, "AppData", "Roaming");
        return path.join(appData, "Claude", "claude_desktop_config.json");
      }
      return path.join(home, ".config", "Claude", "claude_desktop_config.json");
    }
    case "antigravity":
      return path.join(home, ".gemini", "antigravity", "mcp_config.json");
    case "codex":
      return path.join(home, ".codex", "config.toml");
  }
}

export function resolveAgentConfigPath(
  target: Exclude<ConcreteInstallTarget, "chatgpt">,
  configDirOverride?: string,
): string {
  if (!configDirOverride) {
    return resolveDefaultConfigPath(target);
  }
  const baseDir = path.resolve(configDirOverride);
  switch (target) {
    case "claude-code":
      return path.join(baseDir, ".claude.json");
    case "claude-desktop":
    case "claude-cowork":
      return path.join(baseDir, "claude_desktop_config.json");
    case "antigravity":
      return path.join(baseDir, "mcp_config.json");
    case "codex":
      return path.join(baseDir, "config.toml");
  }
}

function buildPStashServerEntry(vaultDir: string): {
  command: string;
  args: string[];
  env: Record<string, string>;
} {
  return {
    command: "pstash",
    args: ["mcp", "--vault", vaultDir],
    env: {
      PSTASH_WS_URL: DEFAULT_CLI_WS_URL,
    },
  };
}

/**
 * Non-destructively merge `mcpServers.pstash` into a JSON config object,
 * preserving all top-level keys and all unrelated MCP server entries.
 */
export function mergeJsonMcpConfig(
  existingRaw: string | null,
  vaultDir: string,
): { mergedJson: string; preservedServers: string[] } {
  let root: Record<string, unknown> = {};
  if (existingRaw !== null && existingRaw.trim().length > 0) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(existingRaw);
    } catch (err) {
      throw new Error(
        `Existing config file is not valid JSON: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("Existing JSON config root must be a JSON object.");
    }
    root = { ...(parsed as Record<string, unknown>) };
  }

  const existingServersRaw = root.mcpServers;
  let mcpServers: Record<string, unknown> = {};
  if (existingServersRaw !== undefined) {
    if (
      !existingServersRaw ||
      typeof existingServersRaw !== "object" ||
      Array.isArray(existingServersRaw)
    ) {
      throw new Error('Existing JSON config has a non-object "mcpServers" property.');
    }
    mcpServers = { ...(existingServersRaw as Record<string, unknown>) };
  }

  const preservedServers = Object.keys(mcpServers).filter((k) => k !== "pstash");
  mcpServers.pstash = buildPStashServerEntry(vaultDir);
  root.mcpServers = mcpServers;

  return {
    mergedJson: `${JSON.stringify(root, null, 2)}\n`,
    preservedServers,
  };
}

function normalizeTomlSectionHeader(header: string): string {
  return header
    .trim()
    .split(".")
    .map((part) => part.trim().replace(/^["']|["']$/g, ""))
    .join(".");
}

function isPStashTomlSection(normalizedHeader: string): boolean {
  return (
    normalizedHeader === "mcp_servers.pstash" ||
    normalizedHeader.startsWith("mcp_servers.pstash.")
  );
}

function countTomlDelimiterDelta(line: string): number {
  let delta = 0;
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inDouble) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === "#") break;
    if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === "{" || ch === "[") {
      delta++;
    } else if (ch === "}" || ch === "]") {
      delta--;
    }
  }
  return delta;
}

/**
 * Non-destructively merge `[mcp_servers.pstash]` and
 * `[mcp_servers.pstash.env]` into a Codex TOML config file while preserving
 * all comments, top-level settings, and unrelated `[mcp_servers.*]` sections.
 * Also removes any inline `pstash = { ... }` or dotted `pstash.* = ...`
 * definitions under `[mcp_servers]` so duplicate-key TOML is never produced.
 */
export function mergeCodexTomlConfig(
  existingRaw: string | null,
  vaultDir: string,
): { mergedToml: string; preservedServers: string[] } {
  const normalizedExisting = (existingRaw ?? "").replace(/\r\n/g, "\n");
  const lines = normalizedExisting.length > 0 ? normalizedExisting.split("\n") : [];

  const keptLines: string[] = [];
  const preservedSet = new Set<string>();
  let currentTable = "";
  let skippingSection = false;
  let skippingInlineDepth = 0;

  const sectionHeaderRegex = /^\s*\[\[?([^\]]+?)\]\]?\s*(?:#.*)?$/;
  const pstashInlineKeyRegex = /^\s*(?:pstash|"pstash"|'pstash')\s*(?:=|\.)/;
  const anyServerKeyRegex = /^\s*(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\s*(?:=|\.)/;

  for (const line of lines) {
    if (skippingInlineDepth > 0) {
      skippingInlineDepth = Math.max(0, skippingInlineDepth + countTomlDelimiterDelta(line));
      continue;
    }

    const match = sectionHeaderRegex.exec(line);
    if (match) {
      const normalized = normalizeTomlSectionHeader(match[1]);
      currentTable = normalized;
      if (isPStashTomlSection(normalized)) {
        skippingSection = true;
        continue;
      }
      skippingSection = false;
      if (normalized.startsWith("mcp_servers.")) {
        const parts = normalized.split(".");
        if (parts[1] && parts[1] !== "pstash") {
          preservedSet.add(parts[1]);
        }
      }
      keptLines.push(line);
      continue;
    }

    if (skippingSection) {
      continue;
    }

    if (currentTable === "mcp_servers") {
      if (pstashInlineKeyRegex.test(line)) {
        const delta = countTomlDelimiterDelta(line);
        if (delta > 0) {
          skippingInlineDepth = delta;
        }
        continue;
      }
      const keyMatch = anyServerKeyRegex.exec(line);
      if (keyMatch) {
        const serverKey = keyMatch[1] ?? keyMatch[2] ?? keyMatch[3];
        if (serverKey && serverKey !== "pstash") {
          preservedSet.add(serverKey);
        }
      }
    }

    keptLines.push(line);
  }

  // Trim trailing empty lines so appended section spacing is clean & deterministic
  while (keptLines.length > 0 && keptLines[keptLines.length - 1].trim() === "") {
    keptLines.pop();
  }

  const entry = buildPStashServerEntry(vaultDir);
  const tomlBlock = [
    "[mcp_servers.pstash]",
    `command = ${JSON.stringify(entry.command)}`,
    `args = [${entry.args.map((a) => JSON.stringify(a)).join(", ")}]`,
    "",
    "[mcp_servers.pstash.env]",
    `PSTASH_WS_URL = ${JSON.stringify(entry.env.PSTASH_WS_URL)}`,
  ].join("\n");

  const prefix = keptLines.length > 0 ? `${keptLines.join("\n")}\n\n` : "";
  return {
    mergedToml: `${prefix}${tomlBlock}\n`,
    preservedServers: [...preservedSet],
  };
}

function buildChatGptInstructions(
  vaultDir: string,
  port: number,
  dryRun: boolean,
): InstallAgentActionResult {
  const baseUrl = `http://127.0.0.1:${port}`;
  const startCommand = `pstash mcp --http --port ${port} --vault ${JSON.stringify(vaultDir)}`;
  const startCommandWithToken = `pstash mcp --http --port ${port} --vault ${JSON.stringify(vaultDir)} --token <your-secret-token>`;
  const tunnelCommands = [
    `cloudflared tunnel --url ${baseUrl}`,
    `ngrok http ${port}`,
  ];

  return {
    target: "chatgpt",
    mode: "http-instructions",
    dryRun,
    changed: false,
    message:
      "ChatGPT Work / Web Connectors connect over Streamable HTTP MCP. Start the local HTTP server and expose it over HTTPS.",
    instructions: {
      startCommand,
      startCommandWithToken,
      mcpEndpoint: `${baseUrl}/mcp`,
      healthEndpoint: `${baseUrl}/health`,
      openApiEndpoint: `${baseUrl}/openapi.json`,
      tunnelCommands,
      steps: [
        `1. Start pStash HTTP MCP server (use --token when tunneling): ${startCommandWithToken}`,
        `2. Open an HTTPS tunnel in a second terminal: ${tunnelCommands[0]}  (or: ${tunnelCommands[1]})`,
        `3. In ChatGPT (Settings -> Apps & Connectors -> Create / Developer Mode), set MCP Server URL to <https-tunnel-url>/mcp and add Bearer token auth if configured.`,
        `4. For ChatGPT Custom GPT Actions, import the OpenAPI 3.1.0 schema from <https-tunnel-url>/openapi.json.`,
      ],
    },
  };
}

function assertNoSymlinkTargetOrConfigDirs(
  configPath: string,
  configDirOverride: string | undefined,
): fs.Stats | null {
  const baseRoot = configDirOverride ? path.resolve(configDirOverride) : os.homedir();
  if (configDirOverride) {
    try {
      const rootStat = fs.lstatSync(baseRoot);
      if (rootStat.isSymbolicLink()) {
        throw new Error(
          `Refusing to write agent config inside symlinked directory: ${baseRoot}`,
        );
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        throw err;
      }
    }
  }

  const parentDir = path.dirname(configPath);
  const relParent = path.relative(baseRoot, parentDir);
  if (!relParent.startsWith("..") && !path.isAbsolute(relParent) && relParent.length > 0) {
    let cursor = baseRoot;
    for (const part of relParent.split(path.sep).filter(Boolean)) {
      cursor = path.join(cursor, part);
      try {
        const dirStat = fs.lstatSync(cursor);
        if (dirStat.isSymbolicLink()) {
          throw new Error(
            `Refusing to write agent config through symlinked parent directory: ${cursor}`,
          );
        }
        if (!dirStat.isDirectory()) {
          throw new Error(
            `Refusing to write agent config: parent path is not a directory: ${cursor}`,
          );
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          throw err;
        }
      }
    }
  }

  try {
    const st = fs.lstatSync(configPath);
    if (st.isSymbolicLink()) {
      throw new Error(
        `Refusing to read or overwrite symlinked agent config file: ${configPath}`,
      );
    }
    if (!st.isFile()) {
      throw new Error(
        `Refusing to overwrite non-regular file at agent config path: ${configPath}`,
      );
    }
    return st;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw err;
  }
}

function ensurePrivateParentDirs(
  configPath: string,
  configDirOverride: string | undefined,
): void {
  const parentDir = path.dirname(configPath);
  const baseRoot = configDirOverride ? path.resolve(configDirOverride) : os.homedir();

  if (configDirOverride && !fs.existsSync(baseRoot)) {
    fs.mkdirSync(baseRoot, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") {
      fs.chmodSync(baseRoot, 0o700);
    }
  }

  const relParent = path.relative(baseRoot, parentDir);
  if (!relParent.startsWith("..") && !path.isAbsolute(relParent)) {
    let cursor = baseRoot;
    for (const part of relParent.split(path.sep).filter(Boolean)) {
      cursor = path.join(cursor, part);
      try {
        const st = fs.lstatSync(cursor);
        if (st.isSymbolicLink()) {
          throw new Error(
            `Refusing to create agent config inside symlinked parent directory: ${cursor}`,
          );
        }
        if (!st.isDirectory()) {
          throw new Error(`Agent config parent path is not a directory: ${cursor}`);
        }
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") {
          fs.mkdirSync(cursor, { mode: 0o700 });
          if (process.platform !== "win32") {
            fs.chmodSync(cursor, 0o700);
          }
        } else {
          throw err;
        }
      }
    }
  } else if (!fs.existsSync(parentDir)) {
    fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") {
      fs.chmodSync(parentDir, 0o700);
    }
  }
}

function writeExclusiveTimestampedBackup0600(
  configPath: string,
  existingRaw: string,
): string {
  const ts = Date.now();
  for (let attempt = 0; attempt < 10_000; attempt++) {
    const candidate =
      attempt === 0
        ? `${configPath}.bak.${ts}`
        : `${configPath}.bak.${ts}.${attempt}`;
    let fd: number | undefined;
    try {
      fd = fs.openSync(candidate, "wx", 0o600);
      fs.writeFileSync(fd, existingRaw, "utf8");
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = undefined;
      if (process.platform !== "win32") {
        fs.chmodSync(candidate, 0o600);
      }
      return candidate;
    } catch (err) {
      if (fd !== undefined) {
        try {
          fs.closeSync(fd);
        } catch {
          // ignore close error
        }
      }
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        continue;
      }
      throw err;
    }
  }
  throw new Error(`Failed to allocate unique backup path for ${configPath}`);
}

function writeConfigFileAtomic0600(
  configPath: string,
  nextContent: string,
  configDirOverride: string | undefined,
): void {
  const parentDir = path.dirname(configPath);
  const nonce = crypto.randomBytes(6).toString("hex");
  const tmpPath = path.join(
    parentDir,
    `.${path.basename(configPath)}.pstash-tmp-${process.pid}-${Date.now()}-${nonce}`,
  );
  let fd: number | undefined;
  try {
    fd = fs.openSync(tmpPath, "wx", 0o600);
    fs.writeFileSync(fd, nextContent, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    if (process.platform !== "win32") {
      fs.chmodSync(tmpPath, 0o600);
    }
    // Re-verify target is not a symlink immediately before atomic rename
    assertNoSymlinkTargetOrConfigDirs(configPath, configDirOverride);
    fs.renameSync(tmpPath, configPath);
    if (process.platform !== "win32") {
      fs.chmodSync(configPath, 0o600);
    }
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

function installSingleTarget(
  target: ConcreteInstallTarget,
  vaultDir: string,
  configDirOverride: string | undefined,
  port: number,
  dryRun: boolean,
): InstallAgentActionResult {
  if (target === "chatgpt") {
    return buildChatGptInstructions(vaultDir, port, dryRun);
  }

  const configPath = resolveAgentConfigPath(target, configDirOverride);
  const existingStat = assertNoSymlinkTargetOrConfigDirs(configPath, configDirOverride);
  const existed = existingStat !== null;
  const existingRaw = existed ? fs.readFileSync(configPath, "utf8") : null;

  const isToml = target === "codex";
  const merged = isToml
    ? mergeCodexTomlConfig(existingRaw, vaultDir)
    : mergeJsonMcpConfig(existingRaw, vaultDir);

  const nextContent = "mergedToml" in merged ? merged.mergedToml : merged.mergedJson;
  const changed = existingRaw !== nextContent;

  let backupPath: string | undefined;
  if (!dryRun) {
    ensurePrivateParentDirs(configPath, configDirOverride);
    if (existed && existingRaw !== null) {
      backupPath = writeExclusiveTimestampedBackup0600(configPath, existingRaw);
    }
    writeConfigFileAtomic0600(configPath, nextContent, configDirOverride);
  } else if (existed) {
    backupPath = `${configPath}.bak.${Date.now()}`;
  }

  const actionVerb = dryRun
    ? "Would update"
    : existed
      ? "Updated"
      : "Created";
  const label =
    target === "claude-desktop"
      ? "Claude Desktop / Cowork"
      : target === "claude-cowork"
        ? "Claude Cowork (Claude Desktop config)"
        : target;

  return {
    target,
    mode: isToml ? "toml" : "json",
    configPath,
    backupPath: existed ? backupPath : undefined,
    existed,
    dryRun,
    changed,
    preservedServers: merged.preservedServers,
    message: `${actionVerb} ${label} config at ${configPath}`,
  };
}

export function runInstallAgent(
  target: InstallAgentTarget,
  options: InstallAgentOptions = {},
): {
  ok: true;
  target: InstallAgentTarget;
  vaultDir: string;
  dryRun: boolean;
  results: InstallAgentActionResult[];
} {
  const vaultDir = path.resolve(options.vault ?? process.env.PSTASH_VAULT ?? ".");
  const port = options.port ?? DEFAULT_HTTP_MCP_PORT;
  const dryRun = Boolean(options.dryRun);

  const targetsToRun: ConcreteInstallTarget[] =
    target === "all"
      ? ["claude-code", "claude-desktop", "antigravity", "codex", "chatgpt"]
      : [target];

  const results = targetsToRun.map((t) =>
    installSingleTarget(t, vaultDir, options.configDir, port, dryRun),
  );

  return {
    ok: true,
    target,
    vaultDir,
    dryRun,
    results,
  };
}

export function registerInstallAgentCommand(program: Command): void {
  program
    .command("install-agent <target>")
    .description(
      `Non-destructively install pStash MCP config for an AI agent (${INSTALL_AGENT_TARGETS.join(" | ")})`,
    )
    .option("--vault <dir>", "Default plasmid vault directory (defaults to PSTASH_VAULT or cwd)")
    .option("--config-dir <dir>", "Override base config directory (useful for testing)")
    .option(
      "--port <port>",
      `HTTP MCP port for ChatGPT instructions (default: ${DEFAULT_HTTP_MCP_PORT})`,
      String(DEFAULT_HTTP_MCP_PORT),
    )
    .option("--dry-run", "Preview changes without writing files or backups")
    .option("--json", "Output strict JSON")
    .addHelpText(
      "after",
      [
        "",
        "Examples:",
        "  $ pstash install-agent claude-code --vault ~/LabVault",
        "  $ pstash install-agent codex --vault ~/LabVault --dry-run --json",
        "  $ pstash install-agent all --vault ~/LabVault",
      ].join("\n"),
    )
    .action(
      (
        rawTarget: string,
        opts: {
          vault?: string;
          configDir?: string;
          port?: string;
          dryRun?: boolean;
          json?: boolean;
        },
      ) => {
        try {
          if (!INSTALL_AGENT_TARGETS.includes(rawTarget as InstallAgentTarget)) {
            throw new Error(
              `Unknown target "${rawTarget}". Valid targets: ${INSTALL_AGENT_TARGETS.join(", ")}.`,
            );
          }

          let port = DEFAULT_HTTP_MCP_PORT;
          if (opts.port !== undefined) {
            const trimmedPort = opts.port.trim();
            if (!/^\d+$/.test(trimmedPort)) {
              throw new Error(`Invalid --port "${opts.port}". Expected an integer between 1 and 65535.`);
            }
            port = Number(trimmedPort);
            if (!Number.isInteger(port) || port < 1 || port > 65535) {
              throw new Error(`Invalid --port "${opts.port}". Expected an integer between 1 and 65535.`);
            }
          }

          const payload = runInstallAgent(rawTarget as InstallAgentTarget, {
            vault: opts.vault,
            configDir: opts.configDir,
            port,
            dryRun: opts.dryRun,
            json: opts.json,
          });

          if (opts.json) {
            printJson(payload);
            return;
          }

          const headerVerb = payload.dryRun ? "Dry-run preview for" : "Installed";
          console.log(
            `${ansi.boldGreen(headerVerb)} pStash MCP (${payload.target}) -> vault: ${payload.vaultDir}`,
          );
          for (const res of payload.results) {
            if (res.mode === "http-instructions" && res.instructions) {
              console.log(`\n${ansi.boldCyan("ChatGPT Work / Web Connectors (Streamable HTTP MCP)")}`);
              console.log(`  Start server: ${res.instructions.startCommand}`);
              console.log(`  With token:   ${res.instructions.startCommandWithToken}`);
              console.log(`  MCP endpoint: ${res.instructions.mcpEndpoint}`);
              console.log(`  OpenAPI 3.1:  ${res.instructions.openApiEndpoint}`);
              console.log(`  HTTPS tunnel: ${res.instructions.tunnelCommands.join("  OR  ")}`);
              for (const step of res.instructions.steps) {
                console.log(`  ${step}`);
              }
            } else {
              console.log(`  • [${res.target}] ${res.message}`);
              if (res.backupPath) {
                console.log(
                  `    Backup: ${res.dryRun ? `(would create) ${res.backupPath}` : res.backupPath}`,
                );
              }
              if (res.preservedServers && res.preservedServers.length > 0) {
                console.log(
                  `    Preserved existing MCP servers: ${res.preservedServers.join(", ")}`,
                );
              }
            }
          }
        } catch (err) {
          printError(err instanceof Error ? err.message : String(err), opts.json);
          process.exitCode = 1;
        }
      },
    );
}
