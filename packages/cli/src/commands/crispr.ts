import type { Command } from "commander";
import {
  type BaseEditMode,
  type BaseEditorPresetId,
  type CasEnzymeType,
  type HdrArmSymmetry,
  type HdrCasEnzymeType,
  type HdrDonorFormat,
  type HdrDonorStrand,
  type HdrEditMode,
  type TargetOrganism,
  designBaseEditing,
  designCrisprGuides,
  designHdrDonors,
  isCas13Enzyme,
} from "@pstash/bio-core";
import { ansi, printError, printJson, renderTable } from "../formatters";
import {
  VALID_ORGANISMS,
  assertDnaConstruct,
  assertOneOf,
  loadConstructFromArg,
  parseStrictInt,
} from "../io-helpers";

const HDR_EDIT_MODES = ["substitution", "insertion", "deletion"] as const;
const HDR_DONOR_FORMATS = ["ssODN", "dsDNA"] as const;
const HDR_ARM_SYMMETRIES = ["asymmetric", "symmetric"] as const;
const HDR_DONOR_STRANDS = ["auto", "sense", "antisense"] as const;
const BASE_EDIT_MODES = ["aa_mutation", "dna_substitution", "knockout_stop"] as const;
const BASE_EDITOR_PRESETS = [
  "auto",
  "BE4max",
  "YE1-BE4max",
  "ABE8e",
  "CBE-SpG",
  "ABE-SpG",
  "CBE-SpRY",
  "ABE8e-SpRY",
  "SaBE4",
  "SaABE8e",
] as const;
const DNA_BASES = ["A", "C", "G", "T"] as const;

function normalizeHdrCasName(raw: string): HdrCasEnzymeType {
  switch (raw.toLowerCase()) {
    case "spcas9":
    case "cas9":
      return "SpCas9";
    case "sacas9":
      return "SaCas9";
    case "cas12a":
    case "cpf1":
      return "Cas12a";
    case "spry":
      return "SpRY";
    case "xcas9":
      return "xCas9";
    default:
      throw new Error(
        `Unsupported Cas enzyme "${raw}" for HDR. Expected SpCas9|SaCas9|Cas12a|SpRY|xCas9.`,
      );
  }
}

function normalizeCasName(raw: string): CasEnzymeType {
  switch (raw.toLowerCase()) {
    case "spcas9":
    case "cas9":
      return "SpCas9";
    case "sacas9":
      return "SaCas9";
    case "cas12a":
    case "cpf1":
      return "Cas12a";
    case "spry":
      return "SpRY";
    case "xcas9":
      return "xCas9";
    case "rfxcas13d":
    case "casrx":
    case "cas13d":
      return "RfxCas13d";
    case "lwacas13a":
    case "cas13a":
      return "LwaCas13a";
    case "pspcas13b":
    case "cas13b":
      return "PspCas13b";
    default:
      throw new Error(
        `Unsupported Cas enzyme "${raw}". Expected SpCas9|SaCas9|Cas12a|SpRY|xCas9|RfxCas13d|LwaCas13a|PspCas13b.`,
      );
  }
}

export function registerCrisprCommand(program: Command): void {
  program
    .command("crispr <file>")
    .description("Design ranked CRISPR gRNAs (DNA Cas9/Cas12a or RNA-targeting Cas13d/13a/13b) and cloning oligos")
    .option("--cas <enzyme>", "Cas enzyme: SpCas9|SaCas9|Cas12a|SpRY|xCas9|RfxCas13d|LwaCas13a|PspCas13b")
    .option("--enzyme <enzyme>", "Alias for --cas")
    .option("--feature <name>", "Restrict scan to a named feature (e.g. eGFP)")
    .option("--start <bp>", "0-indexed start coordinate")
    .option("--end <bp>", "0-indexed exclusive end coordinate")
    .option("--top <n>", "Maximum number of ranked guides to return", "10")
    .option("--vector <preset>", "Cloning oligo preset: pX330_BbsI|lentiCRISPRv2_BsmBI|pXR003_BbsI|pLentiRNAGuide_BsmBI|none")
    .option("--allow-polyt", "Include guides containing Pol III TTTT tracts")
    .option("--json", "Output strict JSON")
    .action(
      (
        file: string,
        opts: {
          cas?: string;
          enzyme?: string;
          feature?: string;
          start?: string;
          end?: string;
          top: string;
          vector?: "pX330_BbsI" | "lentiCRISPRv2_BsmBI" | "pXR003_BbsI" | "pLentiRNAGuide_BsmBI" | "none";
          allowPolyt?: boolean;
          json?: boolean;
        },
      ) => {
        try {
          const { construct } = loadConstructFromArg(file);
          const casEnzyme = normalizeCasName(opts.enzyme ?? opts.cas ?? "SpCas9");
          if (isCas13Enzyme(casEnzyme)) {
            if (construct.moleculeType === "protein") {
              throw new Error(`crispr (${casEnzyme}) requires a DNA or RNA construct, not protein.`);
            }
          } else {
            assertDnaConstruct(construct, "crispr");
          }
          const defaultVector = isCas13Enzyme(casEnzyme)
            ? casEnzyme === "PspCas13b"
              ? "pLentiRNAGuide_BsmBI"
              : "pXR003_BbsI"
            : "pX330_BbsI";
          const cloningVector = assertOneOf(
            opts.vector ?? defaultVector,
            ["pX330_BbsI", "lentiCRISPRv2_BsmBI", "pXR003_BbsI", "pLentiRNAGuide_BsmBI", "none"] as const,
            "--vector",
          );
          const targetStart =
            opts.start !== undefined ? parseStrictInt(opts.start, "--start", { min: 0 }) : undefined;
          const targetEnd =
            opts.end !== undefined ? parseStrictInt(opts.end, "--end", { min: 0 }) : undefined;
          const maxGuides = parseStrictInt(opts.top, "--top", { min: 1, max: 200 });
          const result = designCrisprGuides(construct, {
            casEnzyme,
            targetFeatureName: opts.feature,
            targetStart,
            targetEnd,
            maxGuides,
            cloningVector,
            excludePolyT: !opts.allowPolyt,
            includeBaseEditing: true,
          });

          const payload = { ok: true, ...result };
          if (opts.json) {
            printJson(payload);
            return;
          }

          console.log(
            `${ansi.boldCyan("CRISPR Guides")} (${casEnzyme}) on ${construct.name} [${result.targetStart + 1}..${result.targetEnd}] · scanned ${result.totalCandidatesScanned} candidates`,
          );
          if (result.guides.length === 0) {
            console.log(ansi.yellow("No matching guides found."));
            return;
          }
          console.log(
            renderTable(
              [
                { header: "#", align: "right" },
                { header: "Spacer (5'→3')" },
                { header: "PAM" },
                { header: "Cut", align: "right" },
                { header: "Str" },
                { header: "On-Tgt", align: "right" },
                { header: "Spec", align: "right" },
                { header: "GC%", align: "right" },
              ],
              result.guides.map((g, i) => [
                String(i + 1),
                g.spacer,
                ansi.yellow(g.pam),
                String(g.cutPosition + 1),
                g.strand === 1 ? "+" : "-",
                g.onTargetScore.toFixed(1),
                g.specificityScore.toFixed(1),
                `${g.gcPercent.toFixed(0)}%`,
              ]),
            ),
          );
        } catch (err) {
          printError(err instanceof Error ? err.message : String(err), opts.json);
          process.exitCode = 1;
        }
      },
    );

  program
    .command("crispr-hdr <file>")
    .description("Design ranked CRISPR HDR donor templates (ssODN/dsDNA) with silent PAM blocking & RFLP screening")
    .option("--mode <mode>", "Edit mode: substitution|insertion|deletion", "substitution")
    .option("--pos <bp>", "0-indexed edit position on forward strand")
    .option("--ref-len <n>", "Reference length replaced or deleted")
    .option("--seq <dna>", "Replacement or inserted DNA sequence (5'->3')")
    .option("--feature <name>", "CDS feature name for --mutation")
    .option("--mutation <notation>", "Codon-aware amino-acid mutation (e.g. Y66H)")
    .option("--cas <enzyme>", "DNA Cas nuclease: SpCas9|SaCas9|Cas12a|SpRY|xCas9", "SpCas9")
    .option("--format <format>", "Donor format: ssODN|dsDNA", "ssODN")
    .option("--symmetry <symmetry>", "ssODN arm symmetry: asymmetric|symmetric", "asymmetric")
    .option("--strand <strand>", "Donor strand: auto|sense|antisense", "auto")
    .option("--left-arm <n>", "Left homology arm length in nt")
    .option("--right-arm <n>", "Right homology arm length in nt")
    .option("--organism <organism>", "Host organism for codon selection: ecoli|human|mouse|yeast|cho|insect", "human")
    .option("--no-pam-block", "Disable automatic silent PAM/seed blocking mutation")
    .option("--no-primers", "Disable flanking genotyping PCR primer design")
    .option("--max-dist <n>", "Maximum cut-to-edit distance in bp", "35")
    .option("--top <n>", "Maximum ranked HDR designs to return", "5")
    .option("--json", "Output strict JSON")
    .action(
      (
        file: string,
        opts: {
          mode: string;
          pos?: string;
          refLen?: string;
          seq?: string;
          feature?: string;
          mutation?: string;
          cas: string;
          format: string;
          symmetry: string;
          strand: string;
          leftArm?: string;
          rightArm?: string;
          organism: string;
          pamBlock?: boolean;
          primers?: boolean;
          maxDist: string;
          top: string;
          json?: boolean;
        },
      ) => {
        try {
          const { construct } = loadConstructFromArg(file);
          assertDnaConstruct(construct, "crispr-hdr");

          const editMode: HdrEditMode = assertOneOf(opts.mode, HDR_EDIT_MODES, "--mode");
          const editPosition =
            opts.pos !== undefined ? parseStrictInt(opts.pos, "--pos", { min: 0 }) : undefined;
          if (editPosition !== undefined) {
            const maxPos =
              editMode === "insertion" ? construct.sequence.length : construct.sequence.length - 1;
            if (construct.sequence.length === 0 || editPosition > maxPos) {
              throw new Error(
                `--pos ${editPosition} is out of bounds for "${construct.name}" (${construct.sequence.length} bp; valid range: 0..${Math.max(0, maxPos)}).`,
              );
            }
          }

          const refLength =
            opts.refLen !== undefined ? parseStrictInt(opts.refLen, "--ref-len", { min: 0 }) : undefined;
          const casEnzyme = normalizeHdrCasName(opts.cas);
          const donorFormat: HdrDonorFormat = assertOneOf(opts.format, HDR_DONOR_FORMATS, "--format");
          const armSymmetry: HdrArmSymmetry = assertOneOf(
            opts.symmetry,
            HDR_ARM_SYMMETRIES,
            "--symmetry",
          );
          const donorStrand: HdrDonorStrand = assertOneOf(opts.strand, HDR_DONOR_STRANDS, "--strand");
          const leftArmLength =
            opts.leftArm !== undefined
              ? parseStrictInt(opts.leftArm, "--left-arm", { min: 10 })
              : undefined;
          const rightArmLength =
            opts.rightArm !== undefined
              ? parseStrictInt(opts.rightArm, "--right-arm", { min: 10 })
              : undefined;
          const organism: TargetOrganism = assertOneOf(opts.organism, VALID_ORGANISMS, "--organism");
          const maxCutDistance = parseStrictInt(opts.maxDist, "--max-dist", { min: 0, max: 500 });
          const maxDesigns = parseStrictInt(opts.top, "--top", { min: 1, max: 100 });

          const result = designHdrDonors(construct, {
            editMode,
            editPosition,
            refLength,
            newSequence: opts.seq,
            targetFeatureName: opts.feature,
            aaMutation: opts.mutation,
            casEnzyme,
            donorFormat,
            armSymmetry,
            donorStrand,
            leftArmLength,
            rightArmLength,
            preventRecutting: opts.pamBlock !== false,
            organism,
            maxCutDistance,
            designGenotypingPrimers: opts.primers !== false,
            maxDesigns,
          });

          const payload = { ok: true, ...result };
          if (opts.json) {
            printJson(payload);
            return;
          }

          console.log(
            `${ansi.boldCyan("CRISPR HDR Donors")} (${result.casEnzyme} · ${result.donorFormat}) on ${construct.name} · ${result.editSummary} (pos ${result.editPosition + 1})`,
          );
          if (result.designs.length === 0) {
            console.log(ansi.yellow("No HDR donor designs found within cut-to-edit distance."));
            for (const w of result.warnings) {
              console.log(ansi.dim(`  Note: ${w}`));
            }
            return;
          }

          console.log(
            renderTable(
              [
                { header: "#", align: "right" },
                { header: "Score", align: "right" },
                { header: "Cut Dist", align: "right" },
                { header: "Format / Len" },
                { header: "Blocking Mutation" },
                { header: "RFLP Hits" },
                { header: "Donor (5'→3')" },
              ],
              result.designs.map((d, i) => {
                const blockSummary = d.blockingMutation
                  ? d.blockingMutation.region === "none"
                    ? ansi.dim("none")
                    : `${d.blockingMutation.region}${d.blockingMutation.codonChange ? ` (${d.blockingMutation.codonChange})` : ""}${d.blockingMutation.isSilent ? "" : " [non-silent]"}`
                  : ansi.dim("none");
                const rflpSummary =
                  d.rflpChanges.length > 0
                    ? d.rflpChanges
                        .slice(0, 3)
                        .map((r) => `${r.change === "gained" ? "+" : "-"}${r.enzyme}`)
                        .join(", ") + (d.rflpChanges.length > 3 ? ` (+${d.rflpChanges.length - 3})` : "")
                    : ansi.dim("—");
                const strandTag = d.donorStrand === "sense" ? "+" : "-";
                const donorCell =
                  d.donorSequence.length <= 160
                    ? d.donorSequence
                    : `${d.donorSequence.slice(0, 76)}…${d.donorSequence.slice(-20)}`;
                return [
                  String(i + 1),
                  d.score.toFixed(1),
                  `${d.cutToEditDistance} bp`,
                  `${d.donorFormat} ${d.donorLength}nt (${strandTag})`,
                  blockSummary,
                  rflpSummary,
                  donorCell,
                ];
              }),
            ),
          );

          const topGenotyping = result.designs[0]?.genotypingPrimers;
          if (topGenotyping) {
            console.log(
              ansi.dim(
                `Genotyping PCR (#1): F=${topGenotyping.forward} (${topGenotyping.forwardTm.toFixed(1)}°C)  R=${topGenotyping.reverse} (${topGenotyping.reverseTm.toFixed(1)}°C)  WT=${topGenotyping.wtAmpliconLength}bp / HDR=${topGenotyping.hdrAmpliconLength}bp`,
              ),
            );
          }
          for (const w of result.warnings) {
            console.log(ansi.yellow(`Warning: ${w}`));
          }
        } catch (err) {
          printError(err instanceof Error ? err.message : String(err), opts.json);
          process.exitCode = 1;
        }
      },
    );

  program
    .command("crispr-base-edit <file>")
    .description("Design mutation-first CRISPR base editing (CBE/ABE) and iSTOP knockout guides")
    .option("--mode <mode>", "Mode: aa_mutation|dna_substitution|knockout_stop", "aa_mutation")
    .option("--feature <name>", "CDS feature name for aa_mutation or knockout_stop")
    .option("--mutation <notation>", "Amino-acid mutation notation (e.g. Y66H, Q184*)")
    .option("--pos <bp>", "0-indexed bp position for dna_substitution")
    .option("--alt <base>", "Desired nucleotide on forward strand (A|C|G|T) for dna_substitution")
    .option(
      "--editor <preset>",
      "Base editor: auto|BE4max|YE1-BE4max|ABE8e|CBE-SpG|ABE-SpG|CBE-SpRY|ABE8e-SpRY|SaBE4|SaABE8e",
      "auto",
    )
    .option("--clean-only", "Only return edits with zero non-silent bystanders in core window")
    .option("--no-relaxed-pam", "Exclude PAM-relaxed SpG/SpRY editors when --editor auto")
    .option("--top <n>", "Maximum ranked candidates to return", "10")
    .option("--json", "Output strict JSON")
    .action(
      (
        file: string,
        opts: {
          mode: string;
          feature?: string;
          mutation?: string;
          pos?: string;
          alt?: string;
          editor: string;
          cleanOnly?: boolean;
          relaxedPam?: boolean;
          top: string;
          json?: boolean;
        },
      ) => {
        try {
          const { construct } = loadConstructFromArg(file);
          assertDnaConstruct(construct, "crispr-base-edit");

          const mode: BaseEditMode = assertOneOf(opts.mode, BASE_EDIT_MODES, "--mode");
          const editorPreset: BaseEditorPresetId = assertOneOf(
            opts.editor,
            BASE_EDITOR_PRESETS,
            "--editor",
          );
          const editPosition =
            opts.pos !== undefined ? parseStrictInt(opts.pos, "--pos", { min: 0 }) : undefined;
          if (editPosition !== undefined) {
            if (construct.sequence.length === 0 || editPosition >= construct.sequence.length) {
              throw new Error(
                `--pos ${editPosition} is out of bounds for "${construct.name}" (${construct.sequence.length} bp; valid range: 0..${Math.max(0, construct.sequence.length - 1)}).`,
              );
            }
          }
          const altBase =
            opts.alt !== undefined ? assertOneOf(opts.alt.toUpperCase(), DNA_BASES, "--alt") : undefined;
          const maxDesigns = parseStrictInt(opts.top, "--top", { min: 1, max: 100 });

          const result = designBaseEditing(construct, {
            mode,
            editorPreset,
            includePamRelaxed: opts.relaxedPam !== false,
            targetFeatureName: opts.feature,
            aaMutation: opts.mutation,
            editPosition,
            altBase,
            cleanOnly: Boolean(opts.cleanOnly),
            maxDesigns,
          });

          const payload = { ok: true, ...result };
          if (opts.json) {
            printJson(payload);
            return;
          }

          console.log(
            `${ansi.boldCyan("CRISPR Base Editing")} (${result.mode}) on ${construct.name} · ${result.requestedEditSummary}`,
          );
          if (!result.feasible) {
            console.log(
              `${ansi.boldRed("Infeasible:")} ${result.infeasibilityReason ?? "Requested edit cannot be installed by CBE/ABE base editors."}`,
            );
            if (result.suggestedFallback) {
              const fallbackLabel =
                result.suggestedFallback === "hdr"
                  ? "pstash crispr-hdr (HDR Donor Designer)"
                  : "Prime Editing (crispr_design_prime_editing)";
              console.log(ansi.yellow(`Suggested fallback: ${fallbackLabel}`));
            }
            for (const w of result.warnings) {
              console.log(ansi.dim(`  Note: ${w}`));
            }
            return;
          }

          if (result.candidates.length === 0) {
            console.log(ansi.yellow("No matching base editing candidates found."));
            for (const w of result.warnings) {
              console.log(ansi.dim(`  Note: ${w}`));
            }
            return;
          }

          console.log(
            renderTable(
              [
                { header: "#", align: "right" },
                { header: "Editor" },
                { header: "Class" },
                { header: "Spacer (5'→3')" },
                { header: "PAM" },
                { header: "Pos", align: "right" },
                { header: "Edit" },
                { header: "Bystanders" },
                { header: "Purity", align: "right" },
                { header: "Score", align: "right" },
              ],
              result.candidates.map((c, i) => {
                const editLabel = c.targetAaChange
                  ? `${c.targetStrandEdit} (${c.targetAaChange})`
                  : c.targetStrandEdit;
                const bystanderCell = c.cleanEdit
                  ? ansi.green(
                      c.silentBystanderCount > 0 ? `Clean (${c.silentBystanderCount}S)` : "Clean",
                    )
                  : ansi.yellow(`${c.nonSilentBystanderCount}NS/${c.silentBystanderCount}S`);
                return [
                  String(i + 1),
                  c.editorId,
                  c.editorClass,
                  c.guide.spacer,
                  ansi.yellow(c.guide.pam),
                  String(c.targetSpacerPosition),
                  editLabel,
                  bystanderCell,
                  c.purityScore.toFixed(0),
                  c.compositeScore.toFixed(1),
                ];
              }),
            ),
          );

          for (const w of result.warnings) {
            console.log(ansi.yellow(`Warning: ${w}`));
          }
        } catch (err) {
          printError(err instanceof Error ? err.message : String(err), opts.json);
          process.exitCode = 1;
        }
      },
    );
}
