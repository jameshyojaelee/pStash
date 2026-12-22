/**
 * Multimodal Wet-Lab Drop Triage Engine (`triageLabDrop`).
 *
 * Processes messy wet-lab artifacts dropped into pStash:
 * - Sanger chromatograms (`.ab1`, `.scf`, `.ztr`) and Nanopore/Plasmidsaurus reads (`.fastq`, `.fasta`)
 *   -> auto-matches each colony/file against EVERY construct in the vault using k-mer fingerprinting,
 *      runs circular-origin-aware alignment & CDS variant classification, ranks colonies
 *      (`clean` -> `silent_only` -> `mutant` -> `unmatched`), and generates a ready-to-save ELN report.
 * - Protocol / Paper / Oligo text snippets (`.txt`, `.md`, `.csv`, pasted text)
 *   -> extracts Addgene plasmid IDs (`Addgene #12345`), inline DNA sequences/primers (>= 18 nt),
 *      and restriction enzymes mentioned in the text.
 */

import type { Ab1TraceData, Construct, VerificationReport } from "../types/index";
import { verifyWholePlasmid } from "../alignment/nanopore-verify";
import { verifySangerTraces } from "../alignment/sanger-verify";
import { parseAb1, parseScf, parseZtr } from "../parsers/abif";
import { parseFasta } from "../parsers/fasta";
import { parseFastq } from "../parsers/fastq";
import { reverseComplement } from "../sequence/iupac";

export interface LabDropFileInput {
  fileName: string;
  /** Raw bytes for binary traces (.ab1, .scf, .ztr) or text files. */
  bytes?: Uint8Array;
  /** Decoded text for .fastq, .fasta, .txt, .md, .csv. */
  text?: string;
}

export type ColonyVerdict = "clean" | "silent_only" | "mutant" | "low_coverage" | "unmatched";

export interface ColonyTriageEntry {
  fileName: string;
  kind: "sanger" | "nanopore";
  matchedConstructId: string | null;
  matchedConstructName: string | null;
  verdict: ColonyVerdict;
  coveragePercent: number;
  meanIdentityPercent: number;
  variantCount: number;
  codingVariants: Array<{
    position: number;
    classification: string;
    aaChange?: string;
    featureName?: string;
    refBase: string;
    altBase: string;
  }>;
  report?: VerificationReport;
  note: string;
}

export interface ExtractedProtocolEntities {
  addgeneIds: string[];
  extractedOligos: Array<{ name: string; sequence: string; length: number }>;
  mentionedEnzymes: string[];
}

export interface WetLabTriageReport {
  createdAt: string;
  totalFiles: number;
  colonies: ColonyTriageEntry[];
  extracted: ExtractedProtocolEntities;
  gelImageNames: string[];
  cleanCount: number;
  mutantCount: number;
  /** Ready-to-save Markdown summary for pStash ELN, Notion, or Google Docs. */
  elnMarkdown: string;
}

function scoreKmerOverlap(readSeq: string, refSeq: string): number {
  const cleanRead = readSeq.toUpperCase().replace(/[^ACGT]/g, "");
  const cleanRef = refSeq.toUpperCase().replace(/[^ACGT]/g, "");
  if (cleanRead.length < 18 || cleanRef.length < 18) return 0;
  const k = 15;
  const doubledRef = cleanRef + cleanRef.slice(0, k - 1);
  const rcRead = reverseComplement(cleanRead);

  const countHits = (q: string): number => {
    const step = Math.max(1, Math.floor((q.length - k) / 24));
    let hits = 0;
    for (let i = 0; i <= q.length - k; i += step) {
      if (doubledRef.includes(q.slice(i, i + k))) hits++;
    }
    return hits;
  };
  return Math.max(countHits(cleanRead), countHits(rcRead));
}

function findBestVaultMatch(
  probeSeq: string,
  vaultConstructs: ReadonlyArray<Construct>,
): { construct: Construct; score: number } | null {
  let best: { construct: Construct; score: number } | null = null;
  for (const c of vaultConstructs) {
    if (c.moleculeType === "protein") continue;
    const score = scoreKmerOverlap(probeSeq, c.sequence);
    if (score >= 2 && (!best || score > best.score)) {
      best = { construct: c, score };
    }
  }
  return best;
}

function classifyVerdict(report: VerificationReport): ColonyVerdict {
  const nonSilent = report.variants.filter(
    (v) => v.impact !== "silent" && v.impact !== "non_coding" && v.impact !== "exact",
  );
  if (nonSilent.length > 0) return "mutant";
  if (report.variants.length > 0) return "silent_only";
  if (report.coveragePercent < 15) return "low_coverage";
  return "clean";
}

/**
 * Extract Addgene IDs, raw DNA primers/sequences, and common enzymes from protocol text.
 */
export function extractProtocolEntities(text: string): ExtractedProtocolEntities {
  const addgeneSet = new Set<string>();
  const addgeneRe = /addgene(?:\s*(?:#|plasmid|id|:)?\s*)(\d{4,7})/gi;
  let m: RegExpExecArray | null;
  while ((m = addgeneRe.exec(text)) !== null) {
    addgeneSet.add(m[1]);
  }

  const oligoMap = new Map<string, { name: string; sequence: string; length: number }>();
  const usedNameCounts = new Map<string, number>();
  const lines = text.split(/\r?\n/);
  let autoIdx = 1;
  for (const line of lines) {
    const seqMatches = line.match(/\b[ACGTacgt]{18,120}\b/g);
    if (!seqMatches) continue;
    const labelMatch = line.match(/^\s*([A-Za-z0-9_.-]{2,32})[\t,:= ]/);
    let lineMatchIdx = 0;
    for (const raw of seqMatches) {
      const seq = raw.toUpperCase();
      if (oligoMap.has(seq)) continue;
      lineMatchIdx++;
      let baseName =
        labelMatch && labelMatch[1].toUpperCase() !== seq
          ? seqMatches.length > 1
            ? `${labelMatch[1]}_${lineMatchIdx}`
            : labelMatch[1]
          : `Extracted_Oligo_${autoIdx++}`;
      const prior = usedNameCounts.get(baseName) ?? 0;
      usedNameCounts.set(baseName, prior + 1);
      if (prior > 0) {
        baseName = `${baseName}_${prior + 1}`;
      }
      oligoMap.set(seq, { name: baseName, sequence: seq, length: seq.length });
    }
  }

  const commonEnzymes = [
    "BsaI",
    "BsmBI",
    "BbsI",
    "Esp3I",
    "SapI",
    "PaqCI",
    "EcoRI",
    "BamHI",
    "HindIII",
    "XhoI",
    "NotI",
    "NcoI",
    "NdeI",
    "XbaI",
    "SpeI",
    "PstI",
    "KpnI",
    "SacI",
    "SalI",
    "DpnI",
  ];
  const mentionedEnzymes = commonEnzymes.filter((e) =>
    new RegExp(`\\b${e}\\b`, "i").test(text),
  );

  return {
    addgeneIds: [...addgeneSet],
    extractedOligos: [...oligoMap.values()],
    mentionedEnzymes,
  };
}

/**
 * Triage a batch of dropped wet-lab files against the active pStash vault.
 */
export function triageLabDrop(
  files: ReadonlyArray<LabDropFileInput>,
  vaultConstructs: ReadonlyArray<Construct>,
): WetLabTriageReport {
  const colonies: ColonyTriageEntry[] = [];
  const gelImageNames: string[] = [];
  const combinedProtocolText: string[] = [];

  for (const file of files) {
    const lower = file.fileName.toLowerCase();

    // 1. Gel photo / image files
    if (/\.(png|jpe?g|webp|tiff?)$/.test(lower)) {
      gelImageNames.push(file.fileName);
      continue;
    }

    // 2. Sanger trace files (.ab1, .scf, .ztr)
    if (/\.(ab1|scf|ztr)$/.test(lower) && file.bytes) {
      let trace: Ab1TraceData | null = null;
      try {
        if (lower.endsWith(".ab1")) trace = parseAb1(file.bytes, file.fileName);
        else if (lower.endsWith(".scf")) trace = parseScf(file.bytes, file.fileName);
        else if (lower.endsWith(".ztr")) trace = parseZtr(file.bytes, file.fileName);
      } catch {
        trace = null;
      }

      if (!trace || trace.sequence.length < 18) {
        colonies.push({
          fileName: file.fileName,
          kind: "sanger",
          matchedConstructId: null,
          matchedConstructName: null,
          verdict: "unmatched",
          coveragePercent: 0,
          meanIdentityPercent: 0,
          variantCount: 0,
          codingVariants: [],
          note: "Failed to parse trace or sequence too short (< 18 nt).",
        });
        continue;
      }

      const trimmedSeq = trace.sequence.slice(trace.trimStart, trace.trimEnd);
      const match = findBestVaultMatch(trimmedSeq || trace.sequence, vaultConstructs);
      if (!match) {
        colonies.push({
          fileName: file.fileName,
          kind: "sanger",
          matchedConstructId: null,
          matchedConstructName: null,
          verdict: "unmatched",
          coveragePercent: 0,
          meanIdentityPercent: 0,
          variantCount: 0,
          codingVariants: [],
          note: `No matching construct found in vault (${trace.sequence.length} nt, Q${trace.meanQuality.toFixed(0)}).`,
        });
        continue;
      }

      const report = verifySangerTraces(match.construct, [trace]);
      const verdict = classifyVerdict(report);
      const meanId =
        report.alignments.length > 0
          ? report.alignments.reduce((acc, a) => acc + a.identityPercent, 0) /
            report.alignments.length
          : 0;
      const codingVariants = report.variants
        .filter((v) => v.impact !== "silent" && v.impact !== "non_coding" && v.impact !== "exact")
        .map((v) => ({
          position: v.refPos,
          classification: v.impact,
          aaChange: v.aaChange,
          featureName: v.featureName,
          refBase: v.refBase,
          altBase: v.readBase,
        }));

      colonies.push({
        fileName: file.fileName,
        kind: "sanger",
        matchedConstructId: match.construct.id,
        matchedConstructName: match.construct.name,
        verdict,
        coveragePercent: report.coveragePercent,
        meanIdentityPercent: meanId,
        variantCount: report.variants.length,
        codingVariants,
        report,
        note:
          verdict === "clean"
            ? `Clean match to ${match.construct.name} (${meanId.toFixed(1)}% identity, ${report.coveragePercent.toFixed(1)}% coverage).`
            : verdict === "silent_only"
              ? `Matches ${match.construct.name} with ${report.variants.length} silent/non-coding variant(s) only.`
              : `${codingVariants.length} coding discrepancy(ies) in ${match.construct.name}: ${codingVariants
                  .slice(0, 3)
                  .map((v) => v.aaChange ?? `${v.classification}@${v.position + 1}`)
                  .join(", ")}.`,
      });
      continue;
    }

    // 3. Nanopore / Plasmidsaurus FASTQ or FASTA whole-plasmid sequencing
    if (/\.(fastq|fq|fasta|fa)$/.test(lower) && (file.text || file.bytes)) {
      const text = file.text ?? new TextDecoder().decode(file.bytes);
      let readSeqs: Array<{ id: string; name: string; sequence: string; qualities?: number[] }> = [];
      try {
        if (lower.endsWith(".fastq") || lower.endsWith(".fq")) {
          const parsed = parseFastq(text);
          readSeqs = parsed.slice(0, 12).map((r, i) => ({
            id: r.id || `read-${i + 1}`,
            name: r.id || `read-${i + 1}`,
            sequence: r.sequence,
            qualities: r.qualities,
          }));
        } else {
          const parsed = parseFasta(text);
          readSeqs = parsed.slice(0, 12).map((c, i) => ({
            id: c.id || `contig-${i + 1}`,
            name: c.name,
            sequence: c.sequence,
          }));
        }
      } catch {
        readSeqs = [];
      }

      if (readSeqs.length > 0) {
        // Probe ALL parsed reads/contigs against the vault (not only readSeqs[0]) so a leading
        // short/contaminant read never hides a valid matching colony read.
        let match: { construct: Construct; score: number } | null = null;
        for (const read of readSeqs) {
          const candidate = findBestVaultMatch(read.sequence, vaultConstructs);
          if (candidate && (!match || candidate.score > match.score)) {
            match = candidate;
          }
        }
        if (match) {
          const matchingReads = readSeqs.filter(
            (r) => scoreKmerOverlap(r.sequence, match!.construct.sequence) >= 2,
          );
          const readsForVerify = matchingReads.length > 0 ? matchingReads : readSeqs;
          const report = verifyWholePlasmid(match.construct, readsForVerify);
          const verdict = classifyVerdict(report);
          const meanId =
            report.alignments.length > 0
              ? report.alignments.reduce((acc, a) => acc + a.identityPercent, 0) /
                report.alignments.length
              : 0;
          const codingVariants = report.variants
            .filter((v) => v.impact !== "silent" && v.impact !== "non_coding" && v.impact !== "exact")
            .map((v) => ({
              position: v.refPos,
              classification: v.impact,
              aaChange: v.aaChange,
              featureName: v.featureName,
              refBase: v.refBase,
              altBase: v.readBase,
            }));
          colonies.push({
            fileName: file.fileName,
            kind: "nanopore",
            matchedConstructId: match.construct.id,
            matchedConstructName: match.construct.name,
            verdict,
            coveragePercent: report.coveragePercent,
            meanIdentityPercent: meanId,
            variantCount: report.variants.length,
            codingVariants,
            report,
            note:
              verdict === "clean"
                ? `100% clean whole-plasmid match to ${match.construct.name} (${report.coveragePercent.toFixed(1)}% coverage).`
                : `${codingVariants.length} coding variant(s) detected vs ${match.construct.name}.`,
          });
          continue;
        }
      }

      // Unmatched FASTA/FASTQ sequencing files must be recorded as unmatched colonies and
      // never fall through into protocol oligo extraction.
      colonies.push({
        fileName: file.fileName,
        kind: "nanopore",
        matchedConstructId: null,
        matchedConstructName: null,
        verdict: "unmatched",
        coveragePercent: 0,
        meanIdentityPercent: 0,
        variantCount: 0,
        codingVariants: [],
        note:
          readSeqs.length === 0
            ? "Failed to parse FASTA/FASTQ reads or file contained no valid sequences."
            : `No matching construct found in vault across ${readSeqs.length} read(s)/contig(s).`,
      });
      continue;
    }

    // 4. Protocol / Paper / Primer sheet text
    if (file.text || file.bytes) {
      const text = file.text ?? new TextDecoder().decode(file.bytes);
      combinedProtocolText.push(text);
    }
  }

  // Sort colonies: clean first, then silent_only, then mutant, then low_coverage, then unmatched
  const rank: Record<ColonyVerdict, number> = {
    clean: 0,
    silent_only: 1,
    mutant: 2,
    low_coverage: 3,
    unmatched: 4,
  };
  colonies.sort((a, b) => rank[a.verdict] - rank[b.verdict]);

  const extracted = extractProtocolEntities(combinedProtocolText.join("\n"));
  const cleanCount = colonies.filter((c) => c.verdict === "clean" || c.verdict === "silent_only").length;
  const mutantCount = colonies.filter((c) => c.verdict === "mutant").length;

  // Build ready-to-save ELN / Notion / Google Docs Markdown summary
  const dateStr = new Date().toISOString().slice(0, 10);
  const mdLines: string[] = [
    `# Wet-Lab Colony & File Triage (${dateStr})`,
    "",
    `- **Files triaged:** ${files.length}`,
    `- **Colonies verified:** ${colonies.length} (${cleanCount} clean/silent, ${mutantCount} mutant)`,
  ];
  if (gelImageNames.length > 0) {
    mdLines.push(`- **Gel photos attached:** ${gelImageNames.join(", ")}`);
  }
  if (extracted.addgeneIds.length > 0) {
    mdLines.push(`- **Addgene IDs extracted:** ${extracted.addgeneIds.map((id) => `#${id}`).join(", ")}`);
  }
  if (extracted.extractedOligos.length > 0) {
    mdLines.push(`- **Oligos extracted:** ${extracted.extractedOligos.length}`);
  }
  if (colonies.length > 0) {
    mdLines.push("", "## Colony Verification Ranking", "");
    mdLines.push("| File | Reference | Verdict | Coverage | Identity | Notes |");
    mdLines.push("|---|---|---|---|---|---|");
    for (const c of colonies) {
      const badge =
        c.verdict === "clean"
          ? "PASS (Clean)"
          : c.verdict === "silent_only"
            ? "PASS (Silent)"
            : c.verdict === "mutant"
              ? "FAIL (Mutant)"
              : c.verdict.toUpperCase();
      mdLines.push(
        `| ${c.fileName} | ${c.matchedConstructName ?? "Unmatched"} | ${badge} | ${c.coveragePercent.toFixed(1)}% | ${c.meanIdentityPercent.toFixed(1)}% | ${c.note} |`,
      );
    }
  }
  if (extracted.extractedOligos.length > 0) {
    mdLines.push("", "## Extracted Oligos / Sequences", "");
    for (const o of extracted.extractedOligos.slice(0, 20)) {
      mdLines.push(`- **${o.name}** (${o.length} nt): \`${o.sequence}\``);
    }
  }

  return {
    createdAt: new Date().toISOString(),
    totalFiles: files.length,
    colonies,
    extracted,
    gelImageNames,
    cleanCount,
    mutantCount,
    elnMarkdown: mdLines.join("\n"),
  };
}
