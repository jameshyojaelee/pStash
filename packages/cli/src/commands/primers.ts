import fs from "node:fs";
import path from "node:path";
import type { Command } from "commander";
import {
  type PolymeraseId,
  type PrimerOrderEntry,
  type PrimerOrderFormat,
  analyzeHeteroDimer,
  analyzeSecondaryStructure,
  calculatePairTa,
  calculateTm,
  designPcrPrimers,
  exportPrimerOrder,
  parseOligoTable,
} from "@pstash/bio-core";
import { ansi, printError, printJson, renderTable } from "../formatters";
import {
  VALID_POLYMERASES,
  VALID_PRIMER_ORDER_FORMATS,
  assertDnaConstruct,
  assertOneOf,
  findFeatureByName,
  loadConstructFromArg,
  parseStrictFloat,
  parseStrictInt,
} from "../io-helpers";

const VALID_OLIGO_RE = /^[ACGTRYKMSWBDHVN]+$/i;

function assertValidOligoSequence(seq: string, label: string): string {
  const cleaned = seq.replace(/\s+/g, "").toUpperCase();
  if (cleaned.length < 5 || !VALID_OLIGO_RE.test(cleaned)) {
    throw new Error(
      `Invalid ${label} "${seq}". Expected an IUPAC nucleotide sequence of at least 5 bases (A/C/G/T/R/Y/K/M/S/W/B/D/H/V/N).`,
    );
  }
  return cleaned;
}

export function registerPrimersCommand(program: Command): void {
  const primers = program
    .command("primers")
    .description("Design PCR primers, check thermodynamics/dimers, and generate IDT/Twist order sheets");

  primers
    .command("design <file>")
    .description("Design polymerase-calibrated PCR primer pairs for a coordinate range or feature")
    .option("--start <bp>", "0-indexed target start coordinate")
    .option("--end <bp>", "0-indexed target end coordinate")
    .option("--feature <name>", "Target feature name to amplify")
    .option("--polymerase <pol>", "Polymerase profile: q5|phusion|taq|basic", "q5")
    .option("--target-tm <temp>", "Target annealing Tm (°C)")
    .option("--fwd-tail <seq>", "5' non-annealing tail for forward primer")
    .option("--rev-tail <seq>", "5' non-annealing tail for reverse primer")
    .option("--top <n>", "Number of candidate pairs to return", "5")
    .option("--json", "Output strict JSON")
    .action(
      (
        file: string,
        opts: {
          start?: string;
          end?: string;
          feature?: string;
          polymerase: PolymeraseId;
          targetTm?: string;
          fwdTail?: string;
          revTail?: string;
          top: string;
          json?: boolean;
        },
      ) => {
        try {
          const { construct } = loadConstructFromArg(file);
          assertDnaConstruct(construct, "primers design");
          const polymerase = assertOneOf(opts.polymerase, VALID_POLYMERASES, "--polymerase") as PolymeraseId;
          let start =
            opts.start !== undefined ? parseStrictInt(opts.start, "--start", { min: 0 }) : undefined;
          let end =
            opts.end !== undefined ? parseStrictInt(opts.end, "--end", { min: 0 }) : undefined;
          if ((start === undefined || end === undefined) && opts.feature) {
            const feat = findFeatureByName(construct, opts.feature);
            if (!feat || feat.segments.length === 0) {
              throw new Error(`Feature "${opts.feature}" not found on "${construct.name}".`);
            }
            start = start ?? feat.segments[0].start;
            end = end ?? feat.segments[feat.segments.length - 1].end;
          }
          if (start === undefined && end === undefined) {
            start = 0;
            end = Math.min(construct.sequence.length, 500);
          } else if (start !== undefined && end === undefined) {
            if (start >= construct.sequence.length) {
              throw new Error(
                `Invalid --start ${start} for construct "${construct.name}" of length ${construct.sequence.length} bp.`,
              );
            }
            end = Math.min(construct.sequence.length, start + 500);
          } else if (start === undefined && end !== undefined) {
            if (end > construct.sequence.length) {
              throw new Error(
                `Invalid --end ${end} for construct "${construct.name}" of length ${construct.sequence.length} bp.`,
              );
            }
            start = Math.max(0, end - 500);
          }
          if (
            start === undefined ||
            end === undefined ||
            start > construct.sequence.length ||
            end > construct.sequence.length
          ) {
            throw new Error(
              `Target coordinates [${start}, ${end}) are out of bounds for construct "${construct.name}" of length ${construct.sequence.length} bp.`,
            );
          }
          if (construct.topology === "linear" && start >= end) {
            throw new Error(
              `Invalid linear target range [${start}, ${end}): --start must be less than --end.`,
            );
          }

          const targetTm =
            opts.targetTm !== undefined
              ? parseStrictFloat(opts.targetTm, "--target-tm", { min: 20, max: 95 })
              : undefined;
          const maxPairs = parseStrictInt(opts.top, "--top", { min: 1, max: 50 });

          const pairs = designPcrPrimers(construct, start, end, {
            targetTm,
            forwardTail: opts.fwdTail,
            reverseTail: opts.revTail,
            thermo: { polymerase },
            maxPairs,
          });

          const payload = {
            ok: true,
            constructName: construct.name,
            targetStart: start,
            targetEnd: end,
            polymerase,
            pairCount: pairs.length,
            pairs,
          };

          if (opts.json) {
            printJson(payload);
            return;
          }

          console.log(
            `${ansi.boldCyan("PCR Primers")} for ${construct.name} [${start + 1}..${end}] (${opts.polymerase.toUpperCase()})`,
          );
          console.log(
            renderTable(
              [
                { header: "#", align: "right" },
                { header: "Score", align: "right" },
                { header: "Ta °C", align: "right" },
                { header: "Amplicon", align: "right" },
                { header: "Fwd (5'→3')" },
                { header: "Rev (5'→3')" },
              ],
              pairs.map((p, i) => [
                String(i + 1),
                p.score.toFixed(1),
                p.recommendedTa.toFixed(1),
                `${p.ampliconLength} bp`,
                p.forward.sequence,
                p.reverse.sequence,
              ]),
            ),
          );
        } catch (err) {
          printError(err instanceof Error ? err.message : String(err), opts.json);
          process.exitCode = 1;
        }
      },
    );

  primers
    .command("check <seq> [pairSeq]")
    .description("Calculate SantaLucia/Owczarzy Tm, Ta, hairpins, self-dimers, and hetero-dimers")
    .option("--polymerase <pol>", "Polymerase profile: q5|phusion|taq|basic", "q5")
    .option("--json", "Output strict JSON")
    .action((seq: string, pairSeq: string | undefined, opts: { polymerase: PolymeraseId; json?: boolean }) => {
      try {
        const polymerase = assertOneOf(opts.polymerase, VALID_POLYMERASES, "--polymerase") as PolymeraseId;
        const cleanSeq = assertValidOligoSequence(seq, "primer sequence");
        const cleanPair = pairSeq !== undefined ? assertValidOligoSequence(pairSeq, "pair sequence") : undefined;
        const thermo = { polymerase };
        const tm = calculateTm(cleanSeq, thermo);
        const secondary = analyzeSecondaryStructure(cleanSeq, thermo);
        const pair = cleanPair
          ? {
              tm: calculateTm(cleanPair, thermo),
              secondary: analyzeSecondaryStructure(cleanPair, thermo),
              pairTa: calculatePairTa(cleanSeq, cleanPair, thermo),
              heteroDimer: analyzeHeteroDimer(cleanSeq, cleanPair, thermo),
            }
          : undefined;

        const payload = { ok: true, polymerase, tm, secondary, pair };
        if (opts.json) {
          printJson(payload);
          return;
        }

        console.log(
          `${ansi.boldCyan("Primer 1:")} ${tm.sequence} (${tm.length} nt · GC ${tm.gcPercent.toFixed(1)}% · ${opts.polymerase.toUpperCase()} Tm ${ansi.bold(`${tm.tm.toFixed(1)}°C`)})`,
        );
        console.log(
          `  Hairpin: ΔG ${secondary.hairpin.deltaG.toFixed(2)} kcal/mol (${secondary.hairpin.severity})  |  Self-dimer: ΔG ${secondary.selfDimer.deltaG.toFixed(2)} kcal/mol (${secondary.selfDimer.severity})`,
        );
        if (pair) {
          console.log(
            `${ansi.boldCyan("Primer 2:")} ${pair.tm.sequence} (${pair.tm.length} nt · GC ${pair.tm.gcPercent.toFixed(1)}% · Tm ${ansi.bold(`${pair.tm.tm.toFixed(1)}°C`)})`,
          );
          console.log(
            `  Recommended Ta: ${ansi.boldGreen(`${pair.pairTa.recommendedTa.toFixed(1)}°C`)}  |  Hetero-dimer: ΔG ${pair.heteroDimer.deltaG.toFixed(2)} kcal/mol (${pair.heteroDimer.severity})`,
          );
        }
      } catch (err) {
        printError(err instanceof Error ? err.message : String(err), opts.json);
        process.exitCode = 1;
      }
    });

  primers
    .command("order <input>")
    .description("Export primers from a construct or CSV/TSV oligo list to IDT / Twist / GenScript format")
    .option(
      "--format <fmt>",
      "Order format: idt_bulk_tsv|idt_bulk_csv|idt_plate|twist_csv|genscript_csv",
      "idt_bulk_tsv",
    )
    .option("-o, --output <out>", "Optional output file path")
    .option("--polymerase <pol>", "Polymerase for Tm calculation: q5|phusion|taq|basic", "q5")
    .option("--json", "Output strict JSON")
    .action(
      (
        input: string,
        opts: { format: PrimerOrderFormat; output?: string; polymerase: PolymeraseId; json?: boolean },
      ) => {
        try {
          const orderFormat = assertOneOf(
            opts.format,
            VALID_PRIMER_ORDER_FORMATS,
            "--format",
          ) as PrimerOrderFormat;
          const polymerase = assertOneOf(opts.polymerase, VALID_POLYMERASES, "--polymerase") as PolymeraseId;
          const abs = path.resolve(input);
          const entries: PrimerOrderEntry[] = [];
          const lower = abs.toLowerCase();

          if (lower.endsWith(".csv") || lower.endsWith(".tsv") || lower.endsWith(".txt")) {
            const rows = parseOligoTable(new Uint8Array(fs.readFileSync(abs)));
            for (const row of rows) {
              const tm = calculateTm(row.sequence, { polymerase });
              entries.push({
                name: row.name,
                sequence: tm.sequence,
                length: tm.length,
                scale: tm.length > 60 ? "100nm" : "25nm",
                purification: tm.length > 60 ? "PAGE" : "STD",
                tm: tm.tm,
                gcPercent: tm.gcPercent,
                notes: row.notes,
              });
            }
          } else {
            const { construct } = loadConstructFromArg(input);
            for (const p of construct.primers) {
              const tm = calculateTm(p.sequence, { polymerase });
              entries.push({
                name: p.name,
                sequence: tm.sequence,
                length: tm.length,
                scale: tm.length > 60 ? "100nm" : "25nm",
                purification: tm.length > 60 ? "PAGE" : "STD",
                tm: p.tm ?? tm.tm,
                gcPercent: p.gcPercent ?? tm.gcPercent,
                notes: p.notes,
              });
            }
          }

          const warnings: string[] = [];
          const content = exportPrimerOrder(entries, orderFormat, { warnings });
          let outputPath: string | undefined;
          if (opts.output) {
            outputPath = path.resolve(opts.output);
            fs.mkdirSync(path.dirname(outputPath), { recursive: true });
            fs.writeFileSync(outputPath, content, "utf8");
          }

          const payload = {
            ok: true,
            format: orderFormat,
            count: entries.length,
            outputPath,
            content,
            ...(warnings.length > 0 ? { warnings } : {}),
          };

          if (opts.json) {
            printJson(payload);
            return;
          }

          for (const w of warnings) {
            console.error(`${ansi.boldYellow("Warning:")} ${w}`);
          }
          if (outputPath) {
            console.log(`${ansi.boldGreen("Exported")} ${entries.length} primer(s) → ${outputPath}`);
          } else {
            process.stdout.write(`${content}\n`);
          }
        } catch (err) {
          printError(err instanceof Error ? err.message : String(err), opts.json);
          process.exitCode = 1;
        }
      },
    );
}
