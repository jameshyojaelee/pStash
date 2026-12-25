import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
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
    case "antigravity": {
      const primaryAg = path.join(home, ".gemini", "antigravity", "mcp_config.json");
      const unifiedGemini = path.join(home, ".gemini", "config", "mcp_config.json");
      if (!fs.existsSync(primaryAg) && fs.existsSync(unifiedGemini)) {
        return unifiedGemini;
      }
      return primaryAg;
    }
    case "codex": {
      const codexHome = process.env.CODEX_HOME?.trim();
      const baseCodexDir = codexHome ? path.resolve(codexHome) : path.join(home, ".codex");
      return path.join(baseCodexDir, "config.toml");
    }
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

const MAX_AGENT_CONFIG_BYTES = 4 * 1024 * 1024; // 4 MiB bounded config read

function resolveInstalledPstashBinary(): string | null {
  const home = os.homedir();
  const exeNames =
    process.platform === "win32" ? ["pstash.cmd", "pstash.exe", "pstash"] : ["pstash"];
  const candidates: string[] = [];
  if (process.platform === "win32") {
    candidates.push(path.join(home, ".local", "bin", "pstash.cmd"));
  } else {
    candidates.push(path.join(home, ".local", "bin", "pstash"), "/usr/local/bin/pstash");
  }
  const pathDirs = (process.env.PATH ?? "").split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    for (const exe of exeNames) {
      candidates.push(path.join(dir, exe));
    }
  }
  for (const c of candidates) {
    try {
      const st = fs.statSync(c);
      if (st.isFile()) {
        if (process.platform === "win32" || (st.mode & 0o111) !== 0) {
          return path.resolve(c);
        }
      }
    } catch {
      // ignore inaccessible candidate
    }
  }
  return null;
}

function resolvePStashMcpLaunchCommand(vaultDir: string): {
  command: string;
  args: string[];
} {
  const installedBin = resolveInstalledPstashBinary();
  if (installedBin) {
    return {
      command: installedBin,
      args: ["mcp", "--vault", vaultDir],
    };
  }

  const nodeExec = path.resolve(process.execPath);
  const scriptCandidates: string[] = [];
  if (process.env.PSTASH_CLI_PATH?.trim()) {
    scriptCandidates.push(path.resolve(process.env.PSTASH_CLI_PATH.trim()));
  }
  if (process.argv[1]) {
    scriptCandidates.push(path.resolve(process.argv[1]));
  }
  const currentDir = typeof __dirname === "string" ? __dirname : path.dirname(fileURLToPath(import.meta.url));
  scriptCandidates.push(path.resolve(currentDir, "../index.js"));

  for (const script of scriptCandidates) {
    try {
      if (
        fs.existsSync(script) &&
        fs.statSync(script).isFile() &&
        /\.(m?js|cjs)$/i.test(script) &&
        !script.includes("vitest")
      ) {
        return {
          command: nodeExec,
          args: [script, "mcp", "--vault", vaultDir],
        };
      }
    } catch {
      // ignore
    }
  }

  return {
    command: "pstash",
    args: ["mcp", "--vault", vaultDir],
  };
}

function buildPStashServerEntry(vaultDir: string): {
  command: string;
  args: string[];
  env: Record<string, string>;
} {
  const resolved = resolvePStashMcpLaunchCommand(vaultDir);
  return {
    command: resolved.command,
    args: resolved.args,
    env: {
      PSTASH_WS_URL: DEFAULT_CLI_WS_URL,
    },
  };
}

/**
 * Strip JSONC `//` line comments, `/* ... *\/` block comments, and trailing commas
 * before `}` or `]` outside double-quoted JSON strings (supporting VS Code / Cursor / Windsurf).
 */
export function stripJsoncCommentsAndTrailingCommas(raw: string): string {
  const noComments: string[] = [];
  let inString = false;
  let escaped = false;
  let i = 0;

  while (i < raw.length) {
    const ch = raw[i];
    if (inString) {
      noComments.push(ch);
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i++;
      continue;
    }

    if (ch === '"') {
      inString = true;
      noComments.push(ch);
      i++;
      continue;
    }

    if (ch === "/" && i + 1 < raw.length && raw[i + 1] === "/") {
      i += 2;
      while (i < raw.length && raw[i] !== "\n" && raw[i] !== "\r") {
        i++;
      }
      continue;
    }

    if (ch === "/" && i + 1 < raw.length && raw[i + 1] === "*") {
      const endBlock = raw.indexOf("*/", i + 2);
      if (endBlock < 0) {
        throw new Error("Unterminated /* ... */ block comment in JSONC config file.");
      }
      // Preserve line count for clearer syntax error messages
      for (let k = i; k < endBlock + 2; k++) {
        if (raw[k] === "\n" || raw[k] === "\r") noComments.push(raw[k]);
      }
      i = endBlock + 2;
      continue;
    }

    noComments.push(ch);
    i++;
  }

  const stripped = noComments.join("");
  const out: string[] = [];
  inString = false;
  escaped = false;

  for (let j = 0; j < stripped.length; j++) {
    const ch = stripped[j];
    if (inString) {
      out.push(ch);
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out.push(ch);
      continue;
    }
    if (ch === ",") {
      let look = j + 1;
      while (look < stripped.length && /\s/.test(stripped[look])) {
        look++;
      }
      if (look < stripped.length && (stripped[look] === "}" || stripped[look] === "]")) {
        continue;
      }
    }
    out.push(ch);
  }
  return out.join("");
}

/**
 * Non-destructively merge `mcpServers.pstash` into a JSON/JSONC config object,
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
      const cleanedJson = stripJsoncCommentsAndTrailingCommas(existingRaw);
      parsed = JSON.parse(cleanedJson);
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
  const prevPstash = mcpServers.pstash;
  const freshEntry = buildPStashServerEntry(vaultDir);
  if (prevPstash && typeof prevPstash === "object" && !Array.isArray(prevPstash)) {
    const prevObj = prevPstash as Record<string, unknown>;
    const prevEnv =
      prevObj.env && typeof prevObj.env === "object" && !Array.isArray(prevObj.env)
        ? (prevObj.env as Record<string, string>)
        : {};
    mcpServers.pstash = {
      ...prevObj,
      command: freshEntry.command,
      args: freshEntry.args,
      env: { ...prevEnv, ...freshEntry.env },
    };
  } else {
    mcpServers.pstash = freshEntry;
  }
  root.mcpServers = mcpServers;

  return {
    mergedJson: `${JSON.stringify(root, null, 2)}\n`,
    preservedServers,
  };
}

/**
 * Split a TOML dotted key or table header into unquoted path segments while respecting
 * quoted keys containing dots (e.g. `["mcp_servers.pstash"]` -> `["mcp_servers.pstash"]`,
 * whereas `[ mcp_servers . "pstash" ]` -> `["mcp_servers", "pstash"]`).
 */
export function splitTomlDottedPath(rawPath: string): string[] | null {
  const s = rawPath.trim();
  if (!s) return null;
  const segments: string[] = [];
  let i = 0;

  while (i < s.length) {
    while (i < s.length && (s[i] === " " || s[i] === "\t")) i++;
    if (i >= s.length) return null;

    if (s[i] === '"' || s[i] === "'") {
      const quote = s[i++];
      let val = "";
      let closed = false;
      while (i < s.length) {
        const ch = s[i++];
        if (quote === '"' && ch === "\\") {
          if (i >= s.length) return null;
          val += s[i++];
          continue;
        }
        if (ch === quote) {
          closed = true;
          break;
        }
        val += ch;
      }
      if (!closed) return null;
      segments.push(val);
    } else {
      const start = i;
      while (i < s.length && /[A-Za-z0-9_-]/.test(s[i])) i++;
      if (i === start) return null;
      segments.push(s.slice(start, i));
    }

    while (i < s.length && (s[i] === " " || s[i] === "\t")) i++;
    if (i < s.length) {
      if (s[i] !== ".") return null;
      i++;
      if (i >= s.length) return null;
    }
  }

  return segments.length > 0 ? segments : null;
}

function isPStashTomlPath(segments: readonly string[] | null): boolean {
  return (
    segments !== null &&
    segments.length >= 2 &&
    segments[0] === "mcp_servers" &&
    segments[1] === "pstash"
  );
}

interface TomlScanState {
  inMlBasic: boolean;
  inMlLiteral: boolean;
  bracketDepth: number;
  braceDepth: number;
}

/**
 * Scan one physical line of TOML v1.0 updating multiline string (`"""` / `'''`, including
 * 4- and 5-quote closing sequences) and `[` / `{` nesting state, and returning any
 * top-level comment-stripped slice when the line starts outside multiline strings and delimiters.
 * Throws on unclosed single-line strings or mismatched delimiters.
 */
function scanTomlPhysicalLine(
  line: string,
  state: TomlScanState,
  lineNumber: number,
): { startedAtTopLevel: boolean; topLevelCode: string } {
  const startedAtTopLevel =
    !state.inMlBasic &&
    !state.inMlLiteral &&
    state.bracketDepth === 0 &&
    state.braceDepth === 0;
  let inBasic = false;
  let inLiteral = false;
  let escaped = false;
  let commentIdx = -1;
  let i = 0;

  while (i < line.length) {
    if (state.inMlBasic) {
      if (escaped) {
        escaped = false;
        i++;
        continue;
      }
      if (line[i] === "\\") {
        escaped = true;
        i++;
        continue;
      }
      if (line.startsWith('"""', i)) {
        let qCount = 3;
        while (qCount < 5 && i + qCount < line.length && line[i + qCount] === '"') {
          qCount++;
        }
        state.inMlBasic = false;
        i += qCount;
        continue;
      }
      i++;
      continue;
    }

    if (state.inMlLiteral) {
      if (line.startsWith("'''", i)) {
        let qCount = 3;
        while (qCount < 5 && i + qCount < line.length && line[i + qCount] === "'") {
          qCount++;
        }
        state.inMlLiteral = false;
        i += qCount;
        continue;
      }
      i++;
      continue;
    }

    if (inBasic) {
      if (escaped) {
        escaped = false;
      } else if (line[i] === "\\") {
        escaped = true;
      } else if (line[i] === '"') {
        inBasic = false;
      }
      i++;
      continue;
    }

    if (inLiteral) {
      if (line[i] === "'") {
        inLiteral = false;
      }
      i++;
      continue;
    }

    if (line[i] === "#") {
      if (commentIdx < 0) commentIdx = i;
      break;
    }

    if (line.startsWith('"""', i)) {
      state.inMlBasic = true;
      i += 3;
      continue;
    }
    if (line.startsWith("'''", i)) {
      state.inMlLiteral = true;
      i += 3;
      continue;
    }
    if (line[i] === '"') {
      inBasic = true;
      i++;
      continue;
    }
    if (line[i] === "'") {
      inLiteral = true;
      i++;
      continue;
    }
    if (line[i] === "[") {
      state.bracketDepth++;
    } else if (line[i] === "]") {
      state.bracketDepth--;
      if (state.bracketDepth < 0) {
        throw new Error(`Invalid TOML syntax at line ${lineNumber}: unexpected closing ']'`);
      }
    } else if (line[i] === "{") {
      state.braceDepth++;
    } else if (line[i] === "}") {
      state.braceDepth--;
      if (state.braceDepth < 0) {
        throw new Error(`Invalid TOML syntax at line ${lineNumber}: unexpected closing '}'`);
      }
    }
    i++;
  }

  if (inBasic || inLiteral) {
    throw new Error(`Invalid TOML syntax at line ${lineNumber}: unclosed single-line string`);
  }

  const topLevelCode = startedAtTopLevel
    ? (commentIdx >= 0 ? line.slice(0, commentIdx) : line).trim()
    : "";
  return { startedAtTopLevel, topLevelCode };
}

function parseTomlHeaderSegments(topLevelCode: string): string[] | null {
  if (!topLevelCode.startsWith("[") || !topLevelCode.endsWith("]")) return null;
  const isArrayTable =
    topLevelCode.startsWith("[[") &&
    topLevelCode.endsWith("]]") &&
    topLevelCode.length >= 4;
  const inner = isArrayTable
    ? topLevelCode.slice(2, -2).trim()
    : topLevelCode.slice(1, -1).trim();
  return splitTomlDottedPath(inner);
}

function parseTopLevelAssignmentKey(topLevelCode: string): {
  keySegments: string[];
  rhs: string;
} | null {
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  for (let i = 0; i < topLevelCode.length; i++) {
    const ch = topLevelCode[i];
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === "=") {
      const lhs = topLevelCode.slice(0, i).trim();
      const segs = splitTomlDottedPath(lhs);
      if (!segs) return null;
      return { keySegments: segs, rhs: topLevelCode.slice(i + 1).trim() };
    } else if (ch === "[" || ch === "{") {
      return null;
    }
  }
  return null;
}

function splitInlineTableEntries(braceBody: string): string[] {
  const entries: string[] = [];
  let inDouble = false;
  let inSingle = false;
  let escaped = false;
  let depth = 0;
  let start = 0;

  for (let i = 0; i < braceBody.length; i++) {
    const ch = braceBody[i];
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inDouble = false;
      continue;
    }
    if (inSingle) {
      if (ch === "'") inSingle = false;
      continue;
    }
    if (ch === '"') inDouble = true;
    else if (ch === "'") inSingle = true;
    else if (ch === "{" || ch === "[") depth++;
    else if (ch === "}" || ch === "]") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      const part = braceBody.slice(start, i).trim();
      if (part) entries.push(part);
      start = i + 1;
    }
  }
  const tail = braceBody.slice(start).trim();
  if (tail) entries.push(tail);
  return entries;
}

/**
 * Non-destructively merge `[mcp_servers.pstash]` and
 * `[mcp_servers.pstash.env]` into a Codex TOML config file while preserving
 * all comments, multiline strings (`"""`/`'''`), quoted dotted keys (`["mcp_servers.pstash"]`),
 * top-level settings, and unrelated `[mcp_servers.*]` / inline `mcp_servers = { ... }` entries.
 */
export function mergeCodexTomlConfig(
  existingRaw: string | null,
  vaultDir: string,
): { mergedToml: string; preservedServers: string[] } {
  if (vaultDir.includes("\0") || vaultDir.includes("\r") || vaultDir.includes("\n")) {
    throw new Error("Vault path must not contain control characters.");
  }
  const normalizedExisting = (existingRaw ?? "").replace(/\r\n/g, "\n");
  const lines = normalizedExisting.length > 0 ? normalizedExisting.split("\n") : [];

  const keptLines: string[] = [];
  const expandedMcpServersLines: string[] = [];
  const preservedSet = new Set<string>();
  let currentTableSegments: string[] = [];
  let skippingSection = false;
  let skippingStatement = false;
  let collectingRootInlineMcp: string[] | null = null;

  const state: TomlScanState = {
    inMlBasic: false,
    inMlLiteral: false,
    bracketDepth: 0,
    braceDepth: 0,
  };

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    const { startedAtTopLevel, topLevelCode } = scanTomlPhysicalLine(line, state, idx + 1);
    const endedAtTopLevel =
      !state.inMlBasic &&
      !state.inMlLiteral &&
      state.bracketDepth === 0 &&
      state.braceDepth === 0;

    if (collectingRootInlineMcp !== null) {
      collectingRootInlineMcp.push(line);
      if (endedAtTopLevel) {
        const joined = collectingRootInlineMcp.join(" ");
        collectingRootInlineMcp = null;
        const parsed = parseTopLevelAssignmentKey(joined);
        if (parsed && parsed.rhs.startsWith("{") && parsed.rhs.endsWith("}")) {
          const inner = parsed.rhs.slice(1, -1).trim();
          for (const entryStr of splitInlineTableEntries(inner)) {
            const kv = parseTopLevelAssignmentKey(entryStr);
            if (!kv) continue;
            if (kv.keySegments[0] === "pstash") continue;
            preservedSet.add(kv.keySegments[0]);
            expandedMcpServersLines.push(entryStr);
          }
        }
      }
      continue;
    }

    if (!startedAtTopLevel) {
      if (skippingStatement) {
        if (endedAtTopLevel) skippingStatement = false;
        continue;
      }
      if (!skippingSection) {
        keptLines.push(line);
      }
      continue;
    }

    const headerSegs = endedAtTopLevel ? parseTomlHeaderSegments(topLevelCode) : null;
    if (headerSegs) {
      currentTableSegments = headerSegs;
      if (isPStashTomlPath(headerSegs)) {
        skippingSection = true;
        continue;
      }
      skippingSection = false;
      if (headerSegs.length >= 2 && headerSegs[0] === "mcp_servers" && headerSegs[1] !== "pstash") {
        preservedSet.add(headerSegs[1]);
      }
      keptLines.push(line);
      continue;
    }

    if (skippingSection) {
      continue;
    }

    const assign = parseTopLevelAssignmentKey(topLevelCode);
    if (assign) {
      // Root table (""): handle inline `mcp_servers = { ... }` and dotted `mcp_servers.pstash.* = ...`
      if (currentTableSegments.length === 0) {
        if (assign.keySegments.length === 1 && assign.keySegments[0] === "mcp_servers" && assign.rhs.startsWith("{")) {
          if (endedAtTopLevel && assign.rhs.endsWith("}")) {
            const inner = assign.rhs.slice(1, -1).trim();
            for (const entryStr of splitInlineTableEntries(inner)) {
              const kv = parseTopLevelAssignmentKey(entryStr);
              if (!kv) continue;
              if (kv.keySegments[0] === "pstash") continue;
              preservedSet.add(kv.keySegments[0]);
              expandedMcpServersLines.push(entryStr);
            }
          } else {
            collectingRootInlineMcp = [topLevelCode];
          }
          continue;
        }
        if (isPStashTomlPath(assign.keySegments)) {
          if (!endedAtTopLevel) skippingStatement = true;
          continue;
        }
        if (assign.keySegments.length >= 2 && assign.keySegments[0] === "mcp_servers") {
          preservedSet.add(assign.keySegments[1]);
        }
      } else if (
        currentTableSegments.length === 1 &&
        currentTableSegments[0] === "mcp_servers"
      ) {
        if (assign.keySegments[0] === "pstash") {
          if (!endedAtTopLevel) skippingStatement = true;
          continue;
        }
        preservedSet.add(assign.keySegments[0]);
      }
    }

    keptLines.push(line);
  }

  if (state.inMlBasic || state.inMlLiteral) {
    throw new Error("Invalid TOML syntax: unclosed multiline string in existing config.toml");
  }
  if (state.bracketDepth !== 0 || state.braceDepth !== 0) {
    throw new Error("Invalid TOML syntax: unclosed '[' or '{' delimiter in existing config.toml");
  }

  if (expandedMcpServersLines.length > 0) {
    while (keptLines.length > 0 && keptLines[keptLines.length - 1].trim() === "") {
      keptLines.pop();
    }
    if (keptLines.length > 0) keptLines.push("");
    keptLines.push("[mcp_servers]");
    for (const item of expandedMcpServersLines) {
      keptLines.push(item);
    }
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

function readRegularConfigFileBounded(configPath: string, st: fs.Stats): string {
  if (process.platform !== "win32") {
    if ((st.mode & 0o222) === 0) {
      throw new Error(
        `Refusing to overwrite read-only agent config file (mode 0${(st.mode & 0o777).toString(8)}): ${configPath}`,
      );
    }
    try {
      fs.accessSync(configPath, fs.constants.W_OK);
    } catch {
      throw new Error(`Refusing to overwrite non-writable agent config file: ${configPath}`);
    }
  }
  if (st.size > MAX_AGENT_CONFIG_BYTES) {
    throw new Error(
      `Agent config file ${configPath} (${st.size} bytes) exceeds ${MAX_AGENT_CONFIG_BYTES}-byte safety limit.`,
    );
  }

  const openFlags =
    fs.constants.O_RDONLY |
    (fs.constants.O_NOFOLLOW ?? 0) |
    (fs.constants.O_NONBLOCK ?? 0);
  const fd = fs.openSync(configPath, openFlags);
  try {
    const fdStat = fs.fstatSync(fd);
    if (!fdStat.isFile()) {
      throw new Error(
        `Refusing to read non-regular file at agent config path: ${configPath}`,
      );
    }
    if (fdStat.size > MAX_AGENT_CONFIG_BYTES) {
      throw new Error(
        `Agent config file ${configPath} (${fdStat.size} bytes) exceeds ${MAX_AGENT_CONFIG_BYTES}-byte safety limit.`,
      );
    }
    const buf = Buffer.alloc(Math.max(0, fdStat.size));
    let offset = 0;
    while (offset < buf.length) {
      const n = fs.readSync(fd, buf, offset, buf.length - offset, null);
      if (n <= 0) break;
      offset += n;
    }
    return buf.subarray(0, offset).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function resolveRealOrLexicalPath(inputPath: string): string {
  const abs = path.resolve(inputPath);
  const tail: string[] = [];
  let cursor = abs;
  while (true) {
    try {
      const real = fs.realpathSync(cursor);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return abs;
      }
      tail.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

export function validateSafeVaultRoot(rawVaultDir: string): string {
  const trimmed = rawVaultDir.trim();
  if (!trimmed || /[\0\r\n]/.test(trimmed)) {
    throw new Error("Invalid vault root path: path must be non-empty and free of control characters.");
  }
  const expanded =
    trimmed === "~"
      ? os.homedir()
      : trimmed.startsWith("~/") || trimmed.startsWith("~\\")
        ? path.join(os.homedir(), trimmed.slice(2))
        : trimmed;
  const resolved = path.resolve(expanded);
  const canonical = resolveRealOrLexicalPath(resolved);

  const norm = (p: string) =>
    process.platform === "win32" ? p.replace(/\\+$/, "").toLowerCase() : p.replace(/\/+$/, "") || "/";

  const candNorm = norm(canonical);
  const rawNorm = norm(resolved);

  // 1. Reject filesystem root (`/` or `C:\`)
  const parsedRoot = norm(path.parse(canonical).root);
  if (candNorm === "/" || candNorm === parsedRoot || rawNorm === "/" || rawNorm === norm(path.parse(resolved).root)) {
    throw new Error(
      `Refusing forbidden filesystem root "${rawVaultDir}" as vault directory. Specify a dedicated vault subdirectory (e.g. ~/OSI-Vault).`,
    );
  }

  // 2. Reject exact $HOME, exact temp roots, and system directories
  const homeRaw = os.homedir();
  const homeCanon = resolveRealOrLexicalPath(homeRaw);
  const tmpRaw = os.tmpdir();
  const tmpCanon = resolveRealOrLexicalPath(tmpRaw);

  const exactForbidden = new Set<string>(
    [
      homeRaw,
      homeCanon,
      tmpRaw,
      tmpCanon,
      "/tmp",
      "/private/tmp",
      "/var",
      "/private/var",
      "/Users",
      "/home",
      ...(process.platform === "win32"
        ? [path.dirname(homeRaw), path.dirname(homeCanon), "C:\\Users"]
        : []),
    ].map(norm),
  );
  if (exactForbidden.has(candNorm) || exactForbidden.has(rawNorm)) {
    throw new Error(
      `Refusing overly broad directory "${rawVaultDir}" ($HOME or system temp root) as vault directory. Specify a dedicated vault subdirectory (e.g. ~/OSI-Vault).`,
    );
  }

  const subtreeForbidden = [
    "/etc",
    "/private/etc",
    "/usr",
    "/bin",
    "/sbin",
    "/System",
    "/proc",
    "/sys",
    "/dev",
    ...(process.platform === "win32"
      ? [
          process.env.SystemRoot ?? process.env.WINDIR ?? "C:\\Windows",
          process.env.ProgramFiles ?? "C:\\Program Files",
          process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)",
          process.env.ProgramData ?? "C:\\ProgramData",
        ]
      : []),
    path.join(homeCanon, ".ssh"),
    path.join(homeCanon, ".aws"),
    path.join(homeCanon, ".gnupg"),
    path.join(homeCanon, ".config"),
    path.join(homeCanon, ".claude"),
    path.join(homeCanon, ".codex"),
    path.join(homeCanon, ".gemini"),
  ].map(norm);

  for (const forbiddenPrefix of subtreeForbidden) {
    if (
      candNorm === forbiddenPrefix ||
      candNorm.startsWith(`${forbiddenPrefix}${path.sep}`) ||
      rawNorm === forbiddenPrefix ||
      rawNorm.startsWith(`${forbiddenPrefix}${path.sep}`)
    ) {
      throw new Error(
        `Refusing sensitive system or credential directory "${rawVaultDir}" as vault directory.`,
      );
    }
  }

  return resolved;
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
  const existingRaw = existed ? readRegularConfigFileBounded(configPath, existingStat) : null;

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
  const defaultVault = path.join(os.homedir(), "OSI-Vault");
  const rawVault = options.vault ?? process.env.PSTASH_VAULT ?? defaultVault;
  const vaultDir = validateSafeVaultRoot(rawVault);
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
