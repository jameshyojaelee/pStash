import type { Command } from "commander";
import { ansi, printError, printJson } from "../formatters";
import { assertOneOf, loadConstructsFromArg, writeConstructsToFile } from "../io-helpers";

export function registerConvertCommand(program: Command): void {
  program
    .command("convert <input>")
    .description("Convert between SnapGene .dna, GenBank .gb/.ape, FASTA, EMBL, GFF3, .pstash.json, and SVG")
    .requiredOption("-o, --output <out>", "Output file path")
    .option("--format <fmt>", "Explicit output format: dna|gb|ape|fasta|embl|gff3|pstash|svg")
    .option("--theme <theme>", "SVG theme: dark|light", "light")
    .option("--map-type <type>", "SVG map layout: circular|linear")
    .option("--json", "Output strict JSON")
    .action(
      (
        input: string,
        opts: {
          output: string;
          format?: string;
          theme: "dark" | "light";
          mapType?: "circular" | "linear";
          json?: boolean;
        },
      ) => {
        try {
          const { constructs } = loadConstructsFromArg(input);
          const theme = assertOneOf(opts.theme, ["dark", "light"] as const, "--theme");
          const mapType = opts.mapType
            ? assertOneOf(opts.mapType, ["circular", "linear"] as const, "--map-type")
            : undefined;
          const written = writeConstructsToFile(constructs, opts.output, {
            format: opts.format,
            theme,
            mapType,
          });

          const primary = constructs[0];
          const payload = {
            ok: true,
            input,
            outputPath: written.absolutePath,
            format: written.format,
            recordCount: written.recordCount,
            constructName: primary.name,
            length: primary.sequence.length,
            topology: primary.topology,
            moleculeType: primary.moleculeType,
            ...(constructs.length > 1
              ? {
                  constructs: constructs.map((c) => ({
                    name: c.name,
                    length: c.sequence.length,
                    topology: c.topology,
                    moleculeType: c.moleculeType,
                  })),
                }
              : {}),
            sizeBytes: written.sizeBytes,
          };

          if (opts.json) {
            printJson(payload);
            return;
          }

          if (constructs.length > 1) {
            console.log(
              `${ansi.boldGreen("Converted")} ${constructs.length} records (${constructs.map((c) => c.name).join(", ")}) → ${ansi.bold(written.absolutePath)} ${ansi.dim(`[${written.format}, ${written.sizeBytes} bytes]`)}`,
            );
          } else {
            console.log(
              `${ansi.boldGreen("Converted")} ${primary.name} (${primary.sequence.length} bp) → ${ansi.bold(written.absolutePath)} ${ansi.dim(`[${written.format}, ${written.sizeBytes} bytes]`)}`,
            );
          }
        } catch (err) {
          printError(err instanceof Error ? err.message : String(err), opts.json);
          process.exitCode = 1;
        }
      },
    );
}
