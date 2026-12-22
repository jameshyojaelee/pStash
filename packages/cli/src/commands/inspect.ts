import type { Command } from "commander";
import {
  findOrfs,
  findRestrictionSites,
  gcContent,
} from "@pstash/bio-core";
import { ansi, printError, printJson, renderTable } from "../formatters";
import { loadConstructFromArg, parseStrictInt } from "../io-helpers";

export function registerInspectCommand(program: Command): void {
  program
    .command("inspect <file>")
    .description("Inspect a sequence file: topology, length, GC%, features, ORFs, and unique cutters")
    .option("--min-orf <aa>", "Minimum ORF length in amino acids", "75")
    .option("--json", "Output strict JSON")
    .action((file: string, opts: { minOrf: string; json?: boolean }) => {
      try {
        const { construct, filePath } = loadConstructFromArg(file, { strict: true });
        const isNucleic = construct.moleculeType !== "protein";
        const gc = isNucleic ? Number(gcContent(construct.sequence).toFixed(2)) : null;
        const minAaLength = parseStrictInt(opts.minOrf, "--min-orf", { min: 1 });
        const orfs = isNucleic ? findOrfs(construct, { minAaLength }) : [];
        const uniqueSites = isNucleic
          ? findRestrictionSites(construct, { uniqueOnly: true, includeBlocked: false })
          : [];
        const uniqueCutters = Array.from(new Set(uniqueSites.map((s) => s.enzymeName))).sort();

        const payload = {
          ok: true,
          filePath,
          id: construct.id,
          name: construct.name,
          description: construct.description,
          topology: construct.topology,
          moleculeType: construct.moleculeType,
          length: construct.sequence.length,
          gcPercent: gc,
          methylation: construct.metadata.methylation,
          verificationStatus: construct.metadata.inventory?.sequenceVerified ?? "unverified",
          featureCount: construct.features.length,
          features: construct.features.map((f) => ({
            name: f.name,
            type: f.type,
            strand: f.strand,
            start: f.segments[0]?.start ?? 0,
            end: f.segments[f.segments.length - 1]?.end ?? 0,
            color: f.color,
          })),
          primerCount: construct.primers.length,
          orfCount: orfs.length,
          orfs: orfs.slice(0, 20).map((o) => ({
            start: o.start,
            end: o.end,
            strand: o.strand,
            frame: o.frame,
            lengthBp: o.lengthBp,
            lengthAa: o.lengthAa,
          })),
          uniqueCutterCount: uniqueCutters.length,
          uniqueCutters,
        };

        if (opts.json) {
          printJson(payload);
          return;
        }

        console.log(
          `${ansi.boldCyan(construct.name)}  ${ansi.dim(`(${construct.topology} ${construct.moleculeType})`)}`,
        );
        console.log(
          `Length: ${ansi.bold(`${construct.sequence.length.toLocaleString()} ${isNucleic ? "bp" : "aa"}`)}${
            gc !== null ? `  |  GC: ${ansi.bold(`${gc}%`)}` : ""
          }  |  Features: ${construct.features.length}  |  ORFs: ${orfs.length}  |  Unique cutters: ${uniqueCutters.length}`,
        );

        if (construct.features.length > 0) {
          console.log("");
          console.log(
            renderTable(
              [
                { header: "Feature" },
                { header: "Type" },
                { header: "Range (1-based)", align: "right" },
                { header: "Strand" },
              ],
              construct.features.slice(0, 25).map((f) => {
                const start = (f.segments[0]?.start ?? 0) + 1;
                const end = f.segments[f.segments.length - 1]?.end ?? 0;
                return [
                  f.name,
                  f.type,
                  `${start}..${end}`,
                  f.strand === 1 ? "+" : f.strand === -1 ? "-" : ".",
                ];
              }),
            ),
          );
        }

        if (uniqueCutters.length > 0) {
          console.log("");
          const shown = uniqueCutters.slice(0, 24).join(", ");
          const more = uniqueCutters.length > 24 ? ` (+${uniqueCutters.length - 24} more)` : "";
          console.log(`${ansi.bold("Unique cutters:")} ${shown}${ansi.dim(more)}`);
        }
      } catch (err) {
        printError(err instanceof Error ? err.message : String(err), opts.json);
        process.exitCode = 1;
      }
    });
}
