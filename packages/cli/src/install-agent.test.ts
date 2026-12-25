import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const CLI_BIN = path.resolve(__dirname, "../dist/index.js");

function runCliJson<T = Record<string, unknown>>(args: string[]): T {
  const res = spawnSync(process.execPath, [CLI_BIN, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      NO_COLOR: "1",
      PSTASH_DISABLE_SYNC: "1",
    },
  });
  expect(res.status, `CLI stderr: ${res.stderr}\nstdout: ${res.stdout}`).toBe(0);
  return JSON.parse(res.stdout) as T;
}

describe("@pstash/cli install-agent & mcp --http", () => {
  let tmpDir: string;
  let vaultDir: string;

  beforeAll(() => {
    if (!fs.existsSync(CLI_BIN)) {
      throw new Error(`Built CLI binary not found at ${CLI_BIN}. Run npm run build:cli first.`);
    }
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pstash-install-agent-test-"));
    vaultDir = path.join(tmpDir, "lab-vault");
    fs.mkdirSync(vaultDir, { recursive: true });
  });

  afterAll(() => {
    if (tmpDir) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("non-destructively merges JSON configs for claude-code, claude-desktop, claude-cowork, and antigravity while creating .bak backups", () => {
    const configDir = path.join(tmpDir, "json-configs");
    fs.mkdirSync(configDir, { recursive: true });

    // Pre-populate ~/.claude.json with unrelated server + top-level settings
    const claudeCodePath = path.join(configDir, ".claude.json");
    const originalClaudeCode = JSON.stringify(
      {
        theme: "dark",
        mcpServers: {
          "existing-postgres": {
            command: "npx",
            args: ["-y", "@modelcontextprotocol/server-postgres"],
          },
        },
      },
      null,
      2,
    );
    fs.writeFileSync(claudeCodePath, originalClaudeCode, "utf8");

    const ccRes = runCliJson<{
      ok: boolean;
      results: Array<{
        target: string;
        configPath: string;
        backupPath: string;
        preservedServers: string[];
      }>;
    }>(["install-agent", "claude-code", "--config-dir", configDir, "--vault", vaultDir, "--json"]);

    expect(ccRes.ok).toBe(true);
    expect(ccRes.results[0].backupPath).toMatch(
      new RegExp(`^${claudeCodePath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.bak\\.\\d+`),
    );
    expect(ccRes.results[0].preservedServers).toEqual(["existing-postgres"]);
    expect(fs.readFileSync(ccRes.results[0].backupPath, "utf8")).toBe(originalClaudeCode);
    if (process.platform !== "win32") {
      expect(fs.statSync(claudeCodePath).mode & 0o777).toBe(0o600);
      expect(fs.statSync(ccRes.results[0].backupPath).mode & 0o777).toBe(0o600);
    }

    const mergedClaude = JSON.parse(fs.readFileSync(claudeCodePath, "utf8")) as {
      theme: string;
      mcpServers: Record<string, { command: string; args: string[] }>;
    };
    expect(mergedClaude.theme).toBe("dark");
    expect(mergedClaude.mcpServers["existing-postgres"]).toEqual({
      command: "npx",
      args: ["-y", "@modelcontextprotocol/server-postgres"],
    });
    expect(path.isAbsolute(mergedClaude.mcpServers.pstash.command)).toBe(true);
    expect(mergedClaude.mcpServers.pstash.args.slice(-3)).toEqual(["mcp", "--vault", vaultDir]);

    // Pre-populate claude_desktop_config.json and test claude-cowork alias
    const desktopPath = path.join(configDir, "claude_desktop_config.json");
    fs.writeFileSync(
      desktopPath,
      JSON.stringify({ mcpServers: { filesystem: { command: "fs-mcp", args: [] } } }, null, 2),
      "utf8",
    );

    const coworkRes = runCliJson<{
      ok: boolean;
      results: Array<{ target: string; preservedServers: string[]; backupPath: string }>;
    }>(["install-agent", "claude-cowork", "--config-dir", configDir, "--vault", vaultDir, "--json"]);
    expect(coworkRes.ok).toBe(true);
    expect(coworkRes.results[0].preservedServers).toEqual(["filesystem"]);
    expect(coworkRes.results[0].backupPath).toMatch(/\.bak\.\d+/);
    expect(fs.existsSync(coworkRes.results[0].backupPath)).toBe(true);

    const mergedDesktop = JSON.parse(fs.readFileSync(desktopPath, "utf8")) as {
      mcpServers: Record<string, unknown>;
    };
    expect(mergedDesktop.mcpServers.filesystem).toBeDefined();
    expect(mergedDesktop.mcpServers.pstash).toBeDefined();

    // Test antigravity creating a brand-new mcp_config.json and private 0700 parent dir when absent
    const freshAgDir = path.join(tmpDir, "fresh-ag-private", "antigravity");
    const agRes = runCliJson<{
      ok: boolean;
      results: Array<{ target: string; configPath: string; backupPath?: string }>;
    }>(["install-agent", "antigravity", "--config-dir", freshAgDir, "--vault", vaultDir, "--json"]);
    expect(agRes.ok).toBe(true);
    expect(agRes.results[0].backupPath).toBeUndefined();
    if (process.platform !== "win32") {
      expect(fs.statSync(agRes.results[0].configPath).mode & 0o777).toBe(0o600);
      expect(fs.statSync(freshAgDir).mode & 0o777).toBe(0o700);
    }
    const agConfig = JSON.parse(fs.readFileSync(agRes.results[0].configPath, "utf8")) as {
      mcpServers: Record<string, { command: string; args: string[] }>;
    };
    expect(path.isAbsolute(agConfig.mcpServers.pstash.command)).toBe(true);
    expect(agConfig.mcpServers.pstash.args.slice(-3)).toEqual(["mcp", "--vault", vaultDir]);
  });

  it("non-destructively merges OpenAI Codex TOML config and stays idempotent on repeat runs", () => {
    const configDir = path.join(tmpDir, "toml-configs");
    fs.mkdirSync(configDir, { recursive: true });

    const codexPath = path.join(configDir, "config.toml");
    const originalToml = [
      "# User Codex configuration",
      'model = "o3"',
      "",
      "[mcp_servers.github]",
      'command = "github-mcp"',
      'args = ["serve"]',
      "",
      "[mcp_servers.github.env]",
      'GITHUB_TOKEN = "keep-me"',
      "",
    ].join("\n");
    fs.writeFileSync(codexPath, originalToml, "utf8");

    const first = runCliJson<{
      ok: boolean;
      results: Array<{ target: string; backupPath: string; preservedServers: string[] }>;
    }>(["install-agent", "codex", "--config-dir", configDir, "--vault", vaultDir, "--json"]);

    expect(first.ok).toBe(true);
    expect(first.results[0].backupPath).toMatch(
      new RegExp(`^${codexPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.bak\\.\\d+`),
    );
    expect(first.results[0].preservedServers).toEqual(["github"]);
    expect(fs.readFileSync(first.results[0].backupPath, "utf8")).toBe(originalToml);
    if (process.platform !== "win32") {
      expect(fs.statSync(codexPath).mode & 0o777).toBe(0o600);
      expect(fs.statSync(first.results[0].backupPath).mode & 0o777).toBe(0o600);
    }

    const updated = fs.readFileSync(codexPath, "utf8");
    expect(updated).toContain("# User Codex configuration");
    expect(updated).toContain('model = "o3"');
    expect(updated).toContain("[mcp_servers.github]");
    expect(updated).toContain('GITHUB_TOKEN = "keep-me"');
    expect(updated).toContain("[mcp_servers.pstash]");
    expect(updated).toContain("[mcp_servers.pstash.env]");
    expect(updated).toContain(JSON.stringify(vaultDir));

    // Second run with a new vault path replaces pstash section without duplicating it AND preserves original backup
    const vault2 = path.join(tmpDir, "lab-vault-2");
    const second = runCliJson<{
      ok: boolean;
      results: Array<{ backupPath: string }>;
    }>(["install-agent", "codex", "--config-dir", configDir, "--vault", vault2, "--json"]);
    expect(second.results[0].backupPath).not.toBe(first.results[0].backupPath);
    expect(fs.readFileSync(first.results[0].backupPath, "utf8")).toBe(originalToml);
    expect(fs.readFileSync(second.results[0].backupPath, "utf8")).toContain(JSON.stringify(vaultDir));
    const updatedTwice = fs.readFileSync(codexPath, "utf8");
    const pstashMatches = updatedTwice.match(/\[mcp_servers\.pstash\]/g) ?? [];
    expect(pstashMatches).toHaveLength(1);
    expect(updatedTwice).toContain("[mcp_servers.github]");
    expect(updatedTwice).toContain(JSON.stringify(vault2));
    expect(updatedTwice).not.toContain(JSON.stringify(vaultDir));
  });

  it("removes inline pstash = { ... } under [mcp_servers] in Codex TOML without creating duplicate keys", () => {
    const configDir = path.join(tmpDir, "toml-inline-configs");
    fs.mkdirSync(configDir, { recursive: true });

    const codexPath = path.join(configDir, "config.toml");
    const inlineToml = [
      "[mcp_servers]",
      'github = { command = "github-mcp", args = ["serve"] }',
      'pstash = { command = "old-pstash", args = ["mcp"] }',
      'pstash.timeout = 30',
      "",
    ].join("\n");
    fs.writeFileSync(codexPath, inlineToml, "utf8");

    const res = runCliJson<{
      ok: boolean;
      results: Array<{ target: string; preservedServers: string[] }>;
    }>(["install-agent", "codex", "--config-dir", configDir, "--vault", vaultDir, "--json"]);

    expect(res.ok).toBe(true);
    expect(res.results[0].preservedServers).toContain("github");

    const merged = fs.readFileSync(codexPath, "utf8");
    expect(merged).toContain('github = { command = "github-mcp", args = ["serve"] }');
    expect(merged).not.toContain('pstash = {');
    expect(merged).not.toContain('pstash.timeout');
    expect(merged.match(/\[mcp_servers\.pstash\]/g)).toHaveLength(1);
  });

  it("supports chatgpt instructions and --dry-run for all targets without touching disk", () => {
    const dryDir = path.join(tmpDir, "dry-run-dir");

    const dryAll = runCliJson<{
      ok: boolean;
      dryRun: boolean;
      results: Array<{
        target: string;
        dryRun: boolean;
        instructions?: { startCommand: string; mcpEndpoint: string; tunnelCommands: string[] };
      }>;
    }>([
      "install-agent",
      "all",
      "--config-dir",
      dryDir,
      "--vault",
      vaultDir,
      "--dry-run",
      "--json",
    ]);

    expect(dryAll.ok).toBe(true);
    expect(dryAll.dryRun).toBe(true);
    expect(fs.existsSync(dryDir)).toBe(false);
    const chatgpt = dryAll.results.find((r) => r.target === "chatgpt");
    expect(chatgpt?.dryRun).toBe(true);
    expect(chatgpt?.instructions?.startCommand).toContain("pstash mcp --http --port 47822");
    expect(chatgpt?.instructions?.mcpEndpoint).toBe("http://127.0.0.1:47822/mcp");
    expect(chatgpt?.instructions?.tunnelCommands.length).toBeGreaterThanOrEqual(1);
  });

  it("launches `pstash mcp --http --port 0` and responds to /health", async () => {
    const child = spawn(
      process.execPath,
      [CLI_BIN, "mcp", "--http", "--port", "0", "--host", "127.0.0.1", "--vault", vaultDir],
      {
        env: {
          ...process.env,
          NO_COLOR: "1",
          PSTASH_DISABLE_SYNC: "1",
        },
      },
    );

    try {
      const healthUrl = await new Promise<string>((resolve, reject) => {
        let output = "";
        const timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for pstash mcp --http startup. Output:\n${output}`));
        }, 8000);

        child.stdout.on("data", (chunk) => {
          output += String(chunk);
          const match = /Health check:\s+(http:\/\/127\.0\.0\.1:\d+\/health)/.exec(output);
          if (match) {
            clearTimeout(timer);
            resolve(match[1]);
          }
        });
        child.stderr.on("data", (chunk) => {
          output += String(chunk);
        });
        child.once("exit", (code) => {
          clearTimeout(timer);
          reject(new Error(`pstash mcp --http exited early (code=${code}). Output:\n${output}`));
        });
      });

      const res = await fetch(healthUrl);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { status: string; transport: string; tools: number };
      expect(body.status).toBe("ok");
      expect(body.transport).toBe("streamable-http");
      expect(body.tools).toBeGreaterThanOrEqual(35);
    } finally {
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => child.once("exit", () => resolve()));
    }
  });

  it("PS-P0-2: refuses live symlinks, dangling symlinks, and symlinked parent directories without touching external victims", () => {
    const symDir = path.join(tmpDir, "symlink-guard");
    fs.mkdirSync(symDir, { recursive: true });

    // 1. Live symlink pointing to external victim file
    const victimPath = path.join(tmpDir, "victim-secrets.json");
    const victimOriginal = '{"secret":"DO_NOT_OVERWRITE"}';
    fs.writeFileSync(victimPath, victimOriginal, "utf8");
    const claudeSymlink = path.join(symDir, ".claude.json");
    fs.symlinkSync(victimPath, claudeSymlink);

    const liveSymRes = spawnSync(
      process.execPath,
      [CLI_BIN, "install-agent", "claude-code", "--config-dir", symDir, "--vault", vaultDir, "--json"],
      { encoding: "utf8", env: { ...process.env, NO_COLOR: "1", PSTASH_DISABLE_SYNC: "1" } },
    );
    expect(liveSymRes.status).not.toBe(0);
    expect(`${liveSymRes.stdout}\n${liveSymRes.stderr}`).toMatch(/symlink/i);
    expect(fs.readFileSync(victimPath, "utf8")).toBe(victimOriginal);

    // 2. Dangling symlink pointing to nonexistent external path
    fs.unlinkSync(claudeSymlink);
    const danglingTarget = path.join(tmpDir, "dangling-victim.json");
    fs.symlinkSync(danglingTarget, claudeSymlink);

    const danglingRes = spawnSync(
      process.execPath,
      [CLI_BIN, "install-agent", "claude-code", "--config-dir", symDir, "--vault", vaultDir, "--json"],
      { encoding: "utf8", env: { ...process.env, NO_COLOR: "1", PSTASH_DISABLE_SYNC: "1" } },
    );
    expect(danglingRes.status).not.toBe(0);
    expect(`${danglingRes.stdout}\n${danglingRes.stderr}`).toMatch(/symlink/i);
    expect(fs.existsSync(danglingTarget)).toBe(false);

    // 3. Symlinked --config-dir itself is rejected
    const linkedConfigDir = path.join(tmpDir, "linked-config-dir");
    const realTargetDir = path.join(tmpDir, "real-target-dir");
    fs.mkdirSync(realTargetDir, { recursive: true });
    fs.symlinkSync(realTargetDir, linkedConfigDir);

    const dirSymRes = spawnSync(
      process.execPath,
      [CLI_BIN, "install-agent", "codex", "--config-dir", linkedConfigDir, "--vault", vaultDir, "--json"],
      { encoding: "utf8", env: { ...process.env, NO_COLOR: "1", PSTASH_DISABLE_SYNC: "1" } },
    );
    expect(dirSymRes.status).not.toBe(0);
    expect(`${dirSymRes.stdout}\n${dirSymRes.stderr}`).toMatch(/symlink/i);
    expect(fs.existsSync(path.join(realTargetDir, "config.toml"))).toBe(false);
  });

  it("Loop 8 (P0-XS-1..3, P1-XS-2): enforces forbidden-root refusal, 0444 read-only preservation, JSONC comments/trailing commas, and multiline/quoted-dot/inline Codex TOML safety", () => {
    // 1. Forbidden vault roots refused (filesystem root, $HOME, temp root, system dirs, ~/.ssh)
    const forbiddenRoots = [
      path.parse(os.homedir()).root,
      os.homedir(),
      os.tmpdir(),
      path.join(os.homedir(), ".ssh"),
      ...(process.platform === "win32"
        ? [process.env.SystemRoot ?? process.env.WINDIR ?? "C:\\Windows"]
        : ["/", "/tmp", "/etc"]),
    ];
    for (const badVault of forbiddenRoots) {
      const badRes = spawnSync(
        process.execPath,
        [CLI_BIN, "install-agent", "claude-code", "--config-dir", path.join(tmpDir, "never-written"), "--vault", badVault, "--dry-run", "--json"],
        { encoding: "utf8", env: { ...process.env, NO_COLOR: "1", PSTASH_DISABLE_SYNC: "1" } },
      );
      expect(badRes.status).not.toBe(0);
      expect(`${badRes.stdout}\n${badRes.stderr}`).toMatch(/Refusing/i);
    }

    // 2. Omitted --vault defaults safely to ~/OSI-Vault (never "." or "/")
    const defaultVaultDry = runCliJson<{ ok: boolean; vaultDir: string }>([
      "install-agent",
      "claude-code",
      "--config-dir",
      path.join(tmpDir, "default-vault-dry"),
      "--dry-run",
      "--json",
    ]);
    expect(defaultVaultDry.vaultDir).toBe(path.join(os.homedir(), "OSI-Vault"));

    // 3. Read-only 0444 config refused BEFORE creating any .bak
    if (process.platform !== "win32") {
      const roDir = path.join(tmpDir, "readonly-guard");
      fs.mkdirSync(roDir, { recursive: true });
      const roCfg = path.join(roDir, ".claude.json");
      const roContent = '{"theme":"locked"}\n';
      fs.writeFileSync(roCfg, roContent, { mode: 0o444 });
      fs.chmodSync(roCfg, 0o444);

      const roRes = spawnSync(
        process.execPath,
        [CLI_BIN, "install-agent", "claude-code", "--config-dir", roDir, "--vault", vaultDir, "--json"],
        { encoding: "utf8", env: { ...process.env, NO_COLOR: "1", PSTASH_DISABLE_SYNC: "1" } },
      );
      expect(roRes.status).not.toBe(0);
      expect(`${roRes.stdout}\n${roRes.stderr}`).toMatch(/read-only|non-writable/i);
      expect(fs.readFileSync(roCfg, "utf8")).toBe(roContent);
      const roFiles = fs.readdirSync(roDir);
      expect(roFiles).toEqual([".claude.json"]);
      fs.chmodSync(roCfg, 0o600);
    }

    // 4. JSONC comments + trailing commas parsed cleanly
    const jsoncDir = path.join(tmpDir, "jsonc-configs");
    fs.mkdirSync(jsoncDir, { recursive: true });
    const jsoncPath = path.join(jsoncDir, "mcp_config.json");
    fs.writeFileSync(
      jsoncPath,
      [
        "// VS Code / Cursor style JSONC config",
        "{",
        '  /* Keep URLs with // intact inside strings */',
        '  "endpoint": "https://example.org/api",',
        '  "mcpServers": {',
        '    "other": { "command": "other-mcp", "args": ["--flag",], },',
        "  },",
        "}",
      ].join("\n"),
      "utf8",
    );
    const jsoncRes = runCliJson<{ ok: boolean; results: Array<{ preservedServers: string[] }> }>([
      "install-agent",
      "antigravity",
      "--config-dir",
      jsoncDir,
      "--vault",
      vaultDir,
      "--json",
    ]);
    expect(jsoncRes.ok).toBe(true);
    expect(jsoncRes.results[0].preservedServers).toEqual(["other"]);
    const parsedJsonc = JSON.parse(fs.readFileSync(jsoncPath, "utf8")) as {
      endpoint: string;
      mcpServers: Record<string, unknown>;
    };
    expect(parsedJsonc.endpoint).toBe("https://example.org/api");
    expect(parsedJsonc.mcpServers.pstash).toBeDefined();

    // 5. Codex TOML multiline """[mcp_servers.pstash]""", 4-quote closer, quoted-dot ["mcp_servers.pstash"], and top-level inline mcp_servers = { ... }
    const advTomlDir = path.join(tmpDir, "toml-adversarial");
    fs.mkdirSync(advTomlDir, { recursive: true });
    const advTomlPath = path.join(advTomlDir, "config.toml");
    fs.writeFileSync(
      advTomlPath,
      [
        'model = "gpt-5"',
        'notes = ["""hello""""]',
        'prompt = """',
        "[mcp_servers.pstash]",
        "keep this text inside string!",
        '"""',
        'mcp_servers = { other = { command = "x" } }',
        "",
        '["mcp_servers.pstash"]',
        'user_setting = "DO_NOT_DELETE"',
        "",
      ].join("\n"),
      "utf8",
    );

    const advRes = runCliJson<{ ok: boolean; results: Array<{ preservedServers: string[] }> }>([
      "install-agent",
      "codex",
      "--config-dir",
      advTomlDir,
      "--vault",
      vaultDir,
      "--json",
    ]);
    expect(advRes.ok).toBe(true);
    expect(advRes.results[0].preservedServers).toContain("other");
    const mergedAdv = fs.readFileSync(advTomlPath, "utf8");
    expect(mergedAdv).toContain('keep this text inside string!\n"""');
    expect(mergedAdv).toContain('notes = ["""hello""""]');
    expect(mergedAdv).toContain('["mcp_servers.pstash"]\nuser_setting = "DO_NOT_DELETE"');
    expect(mergedAdv).toContain('[mcp_servers]\nother = { command = "x" }');
    expect(mergedAdv).not.toContain("mcp_servers = {");
  });
});
