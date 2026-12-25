#!/usr/bin/env node
/**
 * @pstash/cli
 * First-class `pstash` CLI with rich ANSI output, ASCII agarose gels,
 * strict `--json` schemas, and live pStash Desktop WebSocket sync.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Command, CommanderError } from "commander";
import { printError } from "./formatters";
import { registerAnnotateCommand } from "./commands/annotate";
import { registerCloneCommand } from "./commands/clone";
import { registerCodonOptCommand } from "./commands/codon-opt";
import { registerContigCommand } from "./commands/contig";
import { registerConvertCommand } from "./commands/convert";
import { registerCrisprCommand } from "./commands/crispr";
import { registerDiffCommand } from "./commands/diff";
import { registerDigestCommand } from "./commands/digest";
import { registerDomesticateCommand } from "./commands/domesticate";
import { registerInspectCommand } from "./commands/inspect";
import { registerInstallAgentCommand } from "./commands/install-agent";
import { registerMigrateCommand } from "./commands/migrate";
import { registerNotionSyncCommand } from "./commands/notion-sync";
import { registerOrderCommand } from "./commands/order";
import { registerPrimersCommand } from "./commands/primers";
import { registerVerifyCommand } from "./commands/verify";
import { registerWorkspaceCommands } from "./commands/workspace";

export const CLI_VERSION = "0.2.5" as const;

export {
  ansi,
  formatBp,
  printError,
  printJson,
  renderAsciiGel,
  renderConstructDiff,
  renderTable,
  renderVerificationReport,
} from "./formatters";
export {
  DEFAULT_CLI_WS_URL,
  sendCliSyncEvent,
  syncConstructCreated,
  syncConstructOpened,
  syncConstructUpdated,
  syncMigrationCompleted,
  syncVerificationCompleted,
} from "./sync-client";
export { maybeConvertBinaryPlist, probeLocalInstallations } from "./migrate-paths";
export {
  runNotionSync,
  type NotionSyncCliOptions,
  type NotionSyncCliResult,
} from "./commands/notion-sync";
export {
  INSTALL_AGENT_TARGETS,
  mergeCodexTomlConfig,
  mergeJsonMcpConfig,
  resolveAgentConfigPath,
  runInstallAgent,
  type ConcreteInstallTarget,
  type InstallAgentActionResult,
  type InstallAgentOptions,
  type InstallAgentTarget,
} from "./commands/install-agent";

export function createProgram(): Command {
  const program = new Command();
  program
    .name("pstash")
    .description("Open-source molecular biology CLI & AI-agent toolkit")
    .version(CLI_VERSION)
    .addHelpText(
      "after",
      [
        "",
        "Examples:",
        "  $ pstash inspect pUC19 --json",
        "  $ pstash digest pUC19 -e EcoRI,HindIII --gel",
        "  $ pstash clone goldengate pUC19:400-2200 insert.gb -e BsaI -o product.dna",
        "  $ pstash verify pET28a-eGFP clone1_fwd.ab1 --json",
        "  $ pstash contig clone1_fwd.ab1 clone1_rev.ab1 --out assembled.pstash.json --json",
        "  $ pstash migrate --from snapgene --auto-detect --vault ./vault --dry-run",
        "  $ pstash install-agent all --vault ./vault",
        "  $ pstash git-init --dir ./vault",
        "",
        "Bundled starters: pUC19, pET28a-eGFP, pX330-Cas9 (pass directly or slice via `pUC19:400-2200:rc`).",
      ].join("\n"),
    );

  registerInspectCommand(program);
  registerConvertCommand(program);
  registerAnnotateCommand(program);
  registerDigestCommand(program);
  registerCloneCommand(program);
  registerOrderCommand(program);
  registerDomesticateCommand(program);
  registerPrimersCommand(program);
  registerVerifyCommand(program);
  registerContigCommand(program);
  registerCrisprCommand(program);
  registerCodonOptCommand(program);
  registerDiffCommand(program);
  registerMigrateCommand(program);
  registerNotionSyncCommand(program);
  registerInstallAgentCommand(program);
  registerWorkspaceCommands(program);

  return program;
}

function applyJsonSafeOutput(cmd: Command, jsonMode: boolean): void {
  cmd.exitOverride();
  if (jsonMode) {
    cmd.configureOutput({
      writeErr: () => {
        // Suppress plain-text Commander stderr errors when --json is passed;
        // runCli emits strict `{ ok: false, error }` JSON to stdout instead.
      },
      outputError: () => {
        // Handled by runCli catch block
      },
    });
  }
  for (const sub of cmd.commands) {
    applyJsonSafeOutput(sub, jsonMode);
  }
}

export async function runCli(argv: string[] = process.argv): Promise<void> {
  const jsonMode = argv.includes("--json");
  const program = createProgram();
  applyJsonSafeOutput(program, jsonMode);

  try {
    await program.parseAsync(argv);
  } catch (err) {
    if (err instanceof CommanderError) {
      if (err.exitCode === 0) {
        return;
      }
      const cleanMessage = err.message.replace(/^error:\s*/i, "").trim();
      if (jsonMode) {
        printError(cleanMessage || err.code, true);
      }
      process.exitCode = err.exitCode || 1;
      return;
    }
    printError(err instanceof Error ? err.message : String(err), jsonMode);
    process.exitCode = 1;
  }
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
  runCli(process.argv).catch((err) => {
    const jsonMode = process.argv.includes("--json");
    printError(err instanceof Error ? err.message : String(err), jsonMode);
    process.exit(1);
  });
}
