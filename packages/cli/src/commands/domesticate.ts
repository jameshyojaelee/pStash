import path from "node:path";
import type { Command } from "commander";
import { type TargetOrganism, domesticateSequence } from "@pstash/bio-core";
import { ansi, printError, printJson, renderTable } from "../formatters";
import {
  VALID_ORGANISMS,
  assertDnaConstruct,
  assertKnownEnzymes,
  assertOneOf,
  loadConstructFromArg,
  parseEnzymeList,
  writeConstructToFile,
} from "../io-helpers";
import { syncConstructCreated } from "../sync-client";

export function registerDomesticateCommand(program: Command): void {
  program
    .command("domesticate <file>")
    .description("Remove internal Type IIS / restriction sites via silent synonymous codon mutations")
    .requiredOption("-e, --enzyme <enzyme>", "Enzyme(s) to eliminate (e.g. BsaI or BsaI,BsmBI)")
    .option("--organism <host>", "Host organism: ecoli|human|mouse|yeast|cho|insect", "ecoli")
    .option("-o, --output <out>", "Write domesticated construct to file")
    .option("--sync", "Push domesticated construct to live pStash Desktop app")
    .option("--json", "Output strict JSON")
    .action(
      async (
        file: string,
        opts: {
          enzyme: string;
          organism: TargetOrganism;
          output?: string;
          sync?: boolean;
          json?: boolean;
        },
      ) => {
        try {
          const { construct, filePath, sourceRecordIndex } = loadConstructFromArg(file);
          assertDnaConstruct(construct, "domesticate");
          const enzymes = parseEnzymeList(opts.enzyme);
          if (enzymes.length === 0) {
            throw new Error("Specify at least one enzyme via -e / --enzyme.");
          }
          assertKnownEnzymes(enzymes);
          const organism = assertOneOf(opts.organism, VALID_ORGANISMS, "--organism") as TargetOrganism;
          const result = domesticateSequence(construct, {
            enzyme: enzymes[0],
            enzymes: enzymes.length > 1 ? enzymes : undefined,
            organism,
          });

          let outputPath: string | undefined;
          if (opts.output) {
            const sameFile =
              filePath !== undefined && path.resolve(opts.output) === path.resolve(filePath);
            outputPath = writeConstructToFile(result.domesticatedConstruct, opts.output, {
              sourceRecordIndex: sameFile ? sourceRecordIndex : undefined,
            }).absolutePath;
          }
          if (opts.sync) {
            await syncConstructCreated(result.domesticatedConstruct, outputPath);
          }

          const payload = {
            ok: true,
            constructName: result.domesticatedConstruct.name,
            enzyme: result.enzyme,
            enzymes,
            organism: result.organism,
            sitesRemoved: result.sitesRemoved,
            sitesRemaining: result.sitesRemaining,
            proteinIdentityPreserved: result.proteinIdentityPreserved,
            mutations: result.mutations,
            warnings: result.warnings,
            outputPath,
          };

          if (opts.json) {
            printJson(payload);
            return;
          }

          console.log(
            `${ansi.boldGreen("Domesticated")} ${construct.name} (${enzymes.join(", ")}, ${opts.organism}): removed ${ansi.bold(String(result.sitesRemoved))} site(s), remaining ${result.sitesRemaining}, protein identity ${result.proteinIdentityPreserved ? ansi.boldGreen("100% preserved") : ansi.boldRed("CHANGED")}`,
          );
          if (result.mutations.length > 0) {
            console.log(
              renderTable(
                [
                  { header: "Pos", align: "right" },
                  { header: "Change" },
                  { header: "CDS" },
                  { header: "Codon" },
                  { header: "AA" },
                  { header: "Silent" },
                ],
                result.mutations.map((m) => [
                  String(m.position + 1),
                  `${m.refBase}→${m.altBase}`,
                  m.cdsName ?? "non-coding",
                  m.refCodon && m.altCodon ? `${m.refCodon}→${m.altCodon}` : "—",
                  m.aminoAcid ?? "—",
                  m.isSilent ? ansi.green("yes") : ansi.red("no"),
                ]),
              ),
            );
          }
          if (outputPath) console.log(ansi.dim(`Saved → ${outputPath}`));
        } catch (err) {
          printError(err instanceof Error ? err.message : String(err), opts.json);
          process.exitCode = 1;
        }
      },
    );
}
