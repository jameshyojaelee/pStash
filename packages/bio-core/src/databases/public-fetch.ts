/**
 * Live Public Molecular Biology Database Fetchers (`@pstash/bio-core`).
 *
 * Transport-agnostic (accepts pluggable `HttpTransport` so it works identically in
 * Tauri Desktop Rust proxy, MCP server, CLI, browser, and unit tests):
 * - Addgene (`addgene.org`) — plasmid catalog lookup + sequence/GenBank extraction
 * - NCBI Entrez (`eutils.ncbi.nlm.nih.gov`) — Nucleotide/RefSeq search & GenBank fetch
 * - UniProt (`rest.uniprot.org`) — Protein search & annotated JSON entry + AlphaFold/PDB links
 * - Ensembl (`rest.ensembl.org`) — Eukaryotic gene lookup with Exon/Intron/UTR/CDS annotations
 * - iGEM Registry (`parts.igem.org`) — BioBrick part FASTA/XML import
 */

import type { Construct, Feature, FeatureType } from "../types/index";
import type { HttpTransport } from "../integrations/notion";
import { parseFasta } from "../parsers/fasta";
import { parseGenBank } from "../parsers/genbank";
import { createBaseConstruct } from "../parsers/utils";

export type PublicBioDbSource = "addgene" | "ncbi" | "uniprot" | "ensembl" | "igem";

export interface PublicDbSearchHit {
  source: PublicBioDbSource;
  id: string;
  title: string;
  organism?: string;
  length?: number;
  moleculeType?: "dsDNA" | "RNA" | "protein";
  summary?: string;
  alphaFoldId?: string;
  pdbIds?: string[];
  url: string;
}

export interface PublicDbFetchResult {
  source: PublicBioDbSource;
  accession: string;
  construct: Construct;
  externalUrl: string;
  alphaFoldId?: string;
  pdbIds?: string[];
  notes?: string;
}

const DEFAULT_FETCH_TIMEOUT_MS = 30_000;

function defaultTransport(): HttpTransport {
  return async (req) => {
    const signal =
      typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
        ? AbortSignal.timeout(DEFAULT_FETCH_TIMEOUT_MS)
        : undefined;
    const res = await fetch(req.url, {
      method: req.method,
      headers: req.headers,
      body: req.body,
      ...(signal ? { signal } : {}),
    });
    return { status: res.status, ok: res.ok, text: await res.text() };
  };
}

function ncbiApiKeyParam(): string {
  const key =
    typeof process !== "undefined" && process.env?.NCBI_API_KEY
      ? process.env.NCBI_API_KEY.trim()
      : "";
  return key ? `&api_key=${encodeURIComponent(key)}` : "";
}

function sanitizeId(raw: string): string {
  return raw.trim().replace(/^#/, "");
}

function normalizeSearchLimit(limit: number): number {
  if (!Number.isFinite(limit)) return 10;
  return Math.max(1, Math.min(100, Math.floor(limit)));
}

function parseJsonResponse<T>(text: string, context: string): T {
  try {
    return JSON.parse(text) as T;
  } catch (err) {
    const snippet = text.trim().slice(0, 80).replace(/\s+/g, " ");
    throw new Error(
      `${context} returned invalid JSON (${err instanceof Error ? err.message : String(err)}): "${snippet}"`,
    );
  }
}

/**
 * Search NCBI Nucleotide / RefSeq via E-utilities (`esearch` + `esummary`).
 */
export async function searchNcbiNucleotide(
  query: string,
  limit = 10,
  transport: HttpTransport = defaultTransport(),
): Promise<PublicDbSearchHit[]> {
  const cleanQuery = query.trim();
  if (!cleanQuery) {
    throw new Error("NCBI search query must not be empty.");
  }
  const safeLimit = normalizeSearchLimit(limit);
  const term = encodeURIComponent(cleanQuery);
  const apiKey = ncbiApiKeyParam();
  const searchRes = await transport({
    url: `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esearch.fcgi?db=nuccore&term=${term}&retmax=${safeLimit}&retmode=json${apiKey}`,
    method: "GET",
    headers: { Accept: "application/json" },
  });
  if (searchRes.status === 429) {
    throw new Error("NCBI E-utilities rate limit exceeded (HTTP 429). Retry after a short delay or set NCBI_API_KEY.");
  }
  if (!searchRes.ok) throw new Error(`NCBI esearch failed (${searchRes.status})`);
  const searchJson = parseJsonResponse<{ esearchresult?: { idlist?: string[] } }>(
    searchRes.text,
    "NCBI esearch",
  );
  const ids = searchJson.esearchresult?.idlist ?? [];
  if (ids.length === 0) return [];

  const sumRes = await transport({
    url: `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/esummary.fcgi?db=nuccore&id=${ids.join(",")}&retmode=json${apiKey}`,
    method: "GET",
    headers: { Accept: "application/json" },
  });
  if (sumRes.status === 429) {
    throw new Error("NCBI E-utilities rate limit exceeded (HTTP 429). Retry after a short delay or set NCBI_API_KEY.");
  }
  if (!sumRes.ok) throw new Error(`NCBI esummary failed (${sumRes.status})`);
  const sumJson = parseJsonResponse<{
    result?: Record<
      string,
      {
        accessionversion?: string;
        caption?: string;
        title?: string;
        organism?: string;
        slen?: number;
        moltype?: string;
      }
    >;
  }>(sumRes.text, "NCBI esummary");

  const hits: PublicDbSearchHit[] = [];
  for (const uid of ids) {
    const entry = sumJson.result?.[uid];
    if (!entry) continue;
    const acc = entry.accessionversion || entry.caption || uid;
    hits.push({
      source: "ncbi",
      id: acc,
      title: entry.title || acc,
      organism: entry.organism,
      length: entry.slen,
      moleculeType: entry.moltype?.toLowerCase().includes("rna") ? "RNA" : "dsDNA",
      url: `https://www.ncbi.nlm.nih.gov/nuccore/${encodeURIComponent(acc)}`,
    });
  }
  return hits;
}

/**
 * Fetch a full annotated GenBank construct from NCBI Entrez (`efetch`).
 */
export async function fetchNcbiGenBank(
  accession: string,
  transport: HttpTransport = defaultTransport(),
): Promise<PublicDbFetchResult> {
  const clean = sanitizeId(accession);
  if (!clean) {
    throw new Error("NCBI accession must not be empty.");
  }
  const res = await transport({
    url: `https://eutils.ncbi.nlm.nih.gov/entrez/eutils/efetch.fcgi?db=nuccore&id=${encodeURIComponent(clean)}&rettype=gbwithparts&retmode=text${ncbiApiKeyParam()}`,
    method: "GET",
    headers: { Accept: "text/plain" },
  });
  if (res.status === 429) {
    throw new Error(`NCBI E-utilities rate limit exceeded (HTTP 429) while fetching "${clean}". Retry after a short delay or set NCBI_API_KEY.`);
  }
  if (!res.ok || !res.text.includes("LOCUS")) {
    throw new Error(`NCBI GenBank record "${clean}" not found (HTTP ${res.status})`);
  }
  const construct = parseGenBank(res.text);
  construct.metadata = {
    ...construct.metadata,
    sourceFormat: "ncbi",
    inventory: {
      ...construct.metadata.inventory,
      ncbiAccession: clean,
    },
  };
  return {
    source: "ncbi",
    accession: clean,
    construct,
    externalUrl: `https://www.ncbi.nlm.nih.gov/nuccore/${encodeURIComponent(clean)}`,
  };
}

/**
 * Search UniProtKB proteins (returns accessions + AlphaFold/PDB cross-references).
 */
export async function searchUniProt(
  query: string,
  limit = 10,
  transport: HttpTransport = defaultTransport(),
): Promise<PublicDbSearchHit[]> {
  const cleanQuery = query.trim();
  if (!cleanQuery) {
    throw new Error("UniProt search query must not be empty.");
  }
  const safeLimit = normalizeSearchLimit(limit);
  const res = await transport({
    url: `https://rest.uniprot.org/uniprotkb/search?query=${encodeURIComponent(cleanQuery)}&size=${safeLimit}&format=json&fields=accession,id,protein_name,organism_name,length,xref_alphafolddb,xref_pdb`,
    method: "GET",
    headers: { Accept: "application/json" },
  });
  if (!res.ok) throw new Error(`UniProt search failed (${res.status})`);
  const data = parseJsonResponse<{
    results?: Array<{
      primaryAccession?: string;
      uniProtkbId?: string;
      organism?: { scientificName?: string };
      proteinDescription?: {
        recommendedName?: { fullName?: { value?: string } };
      };
      sequence?: { length?: number };
      uniProtKBCrossReferences?: Array<{ database?: string; id?: string }>;
    }>;
  }>(res.text, "UniProt search");
  return (data.results ?? []).map((r) => {
    const acc = r.primaryAccession ?? r.uniProtkbId ?? "unknown";
    const xrefs = r.uniProtKBCrossReferences ?? [];
    const af = xrefs.find((x) => x.database === "AlphaFoldDB")?.id ?? acc;
    const pdbs = xrefs
      .filter((x) => x.database === "PDB" && x.id)
      .map((x) => x.id!)
      .slice(0, 5);
    return {
      source: "uniprot",
      id: acc,
      title:
        r.proteinDescription?.recommendedName?.fullName?.value ??
        r.uniProtkbId ??
        acc,
      organism: r.organism?.scientificName,
      length: r.sequence?.length,
      moleculeType: "protein",
      alphaFoldId: af,
      pdbIds: pdbs,
      url: `https://www.uniprot.org/uniprotkb/${encodeURIComponent(acc)}`,
    };
  });
}

const UNIPROT_FEATURE_MAP: Record<string, FeatureType> = {
  Domain: "misc_feature",
  "Active site": "misc_binding",
  "Binding site": "misc_binding",
  Signal: "signal_peptide",
  Transmembrane: "misc_feature",
  Region: "misc_feature",
  Motif: "regulatory",
  "Disulfide bond": "misc_binding",
};

/**
 * Fetch a full annotated UniProt protein entry (including curated domain features & AlphaFold ID).
 */
export async function fetchUniProtEntry(
  accession: string,
  transport: HttpTransport = defaultTransport(),
): Promise<PublicDbFetchResult> {
  const clean = sanitizeId(accession);
  if (!clean) {
    throw new Error("UniProt accession must not be empty.");
  }
  const res = await transport({
    url: `https://rest.uniprot.org/uniprotkb/${encodeURIComponent(clean)}.json`,
    method: "GET",
    headers: { Accept: "application/json" },
  });
  if (!res.ok) throw new Error(`UniProt accession "${clean}" not found (HTTP ${res.status})`);
  const data = parseJsonResponse<{
    primaryAccession?: string;
    uniProtkbId?: string;
    organism?: { scientificName?: string };
    proteinDescription?: { recommendedName?: { fullName?: { value?: string } } };
    sequence?: { value?: string };
    features?: Array<{
      type?: string;
      description?: string;
      location?: { start?: { value?: number }; end?: { value?: number } };
    }>;
    uniProtKBCrossReferences?: Array<{ database?: string; id?: string }>;
  }>(res.text, `UniProt entry "${clean}"`);

  const seq = (data.sequence?.value ?? "").toUpperCase().replace(/[^ACDEFGHIKLMNPQRSTVWYBXZU*]/g, "");
  if (!seq) throw new Error(`UniProt entry "${clean}" returned an empty sequence.`);

  const features: Feature[] = [];
  for (let i = 0; i < (data.features ?? []).length; i++) {
    const f = data.features![i];
    const start1 = f.location?.start?.value;
    const end1 = f.location?.end?.value;
    if (!start1 || !end1 || end1 < start1) continue;
    const fType = UNIPROT_FEATURE_MAP[f.type ?? ""] ?? "misc_feature";
    features.push({
      id: `uniprot-feat-${i}`,
      name: f.description || f.type || `Region ${i + 1}`,
      type: fType,
      strand: 1,
      segments: [{ start: Math.max(0, start1 - 1), end: Math.min(seq.length, end1) }],
      color: fType === "signal_peptide" ? "#F59E0B" : fType === "misc_binding" ? "#EC4899" : "#6366F1",
      notes: f.type,
    });
  }

  const acc = data.primaryAccession ?? clean;
  const title = data.proteinDescription?.recommendedName?.fullName?.value ?? data.uniProtkbId ?? acc;
  const construct = createBaseConstruct({
    name: `${data.uniProtkbId ?? acc}`,
    description: `${title}${data.organism?.scientificName ? ` (${data.organism.scientificName})` : ""}`,
    sequence: seq,
    topology: "linear",
    moleculeType: "protein",
    sourceFormat: "uniprot",
    tags: ["uniprot", acc],
  });
  construct.features = features;

  const xrefs = data.uniProtKBCrossReferences ?? [];
  const alphaFoldId = xrefs.find((x) => x.database === "AlphaFoldDB")?.id ?? acc;
  const pdbIds = xrefs
    .filter((x) => x.database === "PDB" && x.id)
    .map((x) => x.id!)
    .slice(0, 8);

  return {
    source: "uniprot",
    accession: acc,
    construct,
    externalUrl: `https://www.uniprot.org/uniprotkb/${encodeURIComponent(acc)}`,
    alphaFoldId,
    pdbIds,
  };
}

/**
 * Fetch an Ensembl eukaryotic gene locus with Exon, Intron, and CDS transcript features.
 */
export async function fetchEnsemblGene(
  symbolOrId: string,
  species = "homo_sapiens",
  transport: HttpTransport = defaultTransport(),
): Promise<PublicDbFetchResult> {
  const clean = sanitizeId(symbolOrId);
  if (!clean) {
    throw new Error("Ensembl gene symbol or ID must not be empty.");
  }
  const lookupUrl = /^ENS[A-Z]*G\d+/i.test(clean)
    ? `https://rest.ensembl.org/lookup/id/${encodeURIComponent(clean)}?expand=1;content-type=application/json`
    : `https://rest.ensembl.org/lookup/symbol/${encodeURIComponent(species)}/${encodeURIComponent(clean)}?expand=1;content-type=application/json`;

  const metaRes = await transport({
    url: lookupUrl,
    method: "GET",
    headers: { Accept: "application/json" },
  });
  if (!metaRes.ok) {
    throw new Error(`Ensembl lookup for "${clean}" (${species}) failed (${metaRes.status})`);
  }
  const gene = parseJsonResponse<{
    id?: string;
    display_name?: string;
    description?: string;
    start: number;
    end: number;
    strand: number;
    seq_region_name?: string;
    Transcript?: Array<{
      id: string;
      is_canonical?: number;
      Exon?: Array<{ id: string; start: number; end: number }>;
      Translation?: { start: number; end: number };
    }>;
  }>(metaRes.text, `Ensembl lookup "${clean}"`);
  if (!gene || typeof gene.id !== "string" || !gene.id.trim()) {
    throw new Error(`Ensembl lookup for "${clean}" (${species}) returned no valid gene ID.`);
  }
  const geneId = gene.id.trim();

  const seqRes = await transport({
    url: `https://rest.ensembl.org/sequence/id/${encodeURIComponent(geneId)}?content-type=application/json`,
    method: "GET",
    headers: { Accept: "application/json" },
  });
  if (!seqRes.ok) throw new Error(`Ensembl sequence fetch failed (${seqRes.status})`);
  const seqJson = parseJsonResponse<{ seq?: string }>(seqRes.text, `Ensembl sequence "${geneId}"`);
  const dna = (seqJson.seq ?? "").toUpperCase().replace(/[^ACGTN]/g, "");
  if (!dna) throw new Error(`Ensembl returned empty sequence for ${geneId}`);

  const canonical =
    gene.Transcript?.find((t) => t.is_canonical === 1) ?? gene.Transcript?.[0];

  const features: Feature[] = [];
  const sortedExons = [...(canonical?.Exon ?? [])].sort((a, b) =>
    gene.strand >= 0 ? a.start - b.start : b.start - a.start,
  );

  const toLocal = (genomicStart: number, genomicEnd: number): { start: number; end: number } => {
    if (gene.strand >= 0) {
      return {
        start: Math.max(0, genomicStart - gene.start),
        end: Math.min(dna.length, genomicEnd - gene.start + 1),
      };
    }
    return {
      start: Math.max(0, gene.end - genomicEnd),
      end: Math.min(dna.length, gene.end - genomicStart + 1),
    };
  };

  let prevExonEnd: number | null = null;
  for (let i = 0; i < sortedExons.length; i++) {
    const ex = sortedExons[i];
    const span = toLocal(ex.start, ex.end);
    if (prevExonEnd !== null && span.start > prevExonEnd) {
      features.push({
        id: `ens-intron-${i}`,
        name: `Intron ${i}`,
        type: "intron",
        strand: 1,
        segments: [{ start: prevExonEnd, end: span.start }],
        color: "#64748B",
      });
    }
    features.push({
      id: `ens-exon-${i + 1}`,
      name: `Exon ${i + 1}`,
      type: "exon",
      strand: 1,
      segments: [span],
      color: "#3B82F6",
      notes: ex.id,
    });
    prevExonEnd = span.end;
  }

  // Add spliced CDS segments if Translation bounds exist
  if (canonical?.Translation && sortedExons.length > 0) {
    const tStart = canonical.Translation.start;
    const tEnd = canonical.Translation.end;
    const cdsSegments: Array<{ start: number; end: number }> = [];
    for (const ex of sortedExons) {
      const ovStart = Math.max(ex.start, tStart);
      const ovEnd = Math.min(ex.end, tEnd);
      if (ovEnd >= ovStart) {
        cdsSegments.push(toLocal(ovStart, ovEnd));
      }
    }
    if (cdsSegments.length > 0) {
      features.push({
        id: `ens-cds-${canonical.id}`,
        name: `${gene.display_name ?? gene.id} CDS`,
        type: "CDS",
        strand: 1,
        segments: cdsSegments,
        color: "#10B981",
        notes: `Canonical transcript ${canonical.id}`,
      });
    }
  }

  const construct = createBaseConstruct({
    name: `${gene.display_name ?? geneId}_${species.split("_")[0]}`,
    description: gene.description ?? `${geneId} (chr${gene.seq_region_name ?? "?"})`,
    sequence: dna,
    topology: "linear",
    moleculeType: "dsDNA",
    sourceFormat: "ensembl",
    tags: ["ensembl", species, geneId],
  });
  construct.features = features;

  return {
    source: "ensembl",
    accession: geneId,
    construct,
    externalUrl: `https://www.ensembl.org/${species}/Gene/Summary?g=${encodeURIComponent(geneId)}`,
  };
}

/**
 * Fetch an Addgene plasmid by catalog number (e.g. "52961" or "https://www.addgene.org/52961/").
 * Parses the Addgene sequences page to locate embedded GenBank/FASTA download URLs or full sequence.
 */
export async function fetchAddgenePlasmid(
  idOrUrl: string,
  transport: HttpTransport = defaultTransport(),
): Promise<PublicDbFetchResult> {
  const trimmedInput = idOrUrl.trim();
  const idMatch =
    /^(?:addgene\s*)?#?(\d{4,7})$/i.exec(trimmedInput) ??
    /^https?:\/\/(?:www\.)?addgene\.org\/(\d{4,7})(?:\/.*|\?.*)?$/i.exec(trimmedInput);
  if (!idMatch) {
    throw new Error(`Invalid Addgene plasmid ID "${idOrUrl}" (expected 4-7 digit ID e.g. 52961 or https://www.addgene.org/52961/)`);
  }
  const addgeneId = idMatch[1];
  const pageUrl = `https://www.addgene.org/${addgeneId}/sequences/`;
  const pageRes = await transport({
    url: pageUrl,
    method: "GET",
    headers: { Accept: "text/html" },
  });
  if (!pageRes.ok) {
    throw new Error(`Addgene #${addgeneId} could not be fetched (HTTP ${pageRes.status})`);
  }
  const html = pageRes.text;

  // Prefer GenBank (.gbk/.gb) link embedded in Addgene sequences page
  const gbLinkMatch = html.match(/href="(https:\/\/media\.addgene\.org\/[^"]+\.gbk?)"/i);
  if (gbLinkMatch) {
    const gbRes = await transport({
      url: gbLinkMatch[1],
      method: "GET",
      headers: { Accept: "text/plain" },
    });
    if (gbRes.ok && gbRes.text.includes("LOCUS")) {
      const construct = parseGenBank(gbRes.text);
      construct.metadata = {
        ...construct.metadata,
        sourceFormat: "addgene",
        inventory: {
          ...construct.metadata.inventory,
          addgeneId,
        },
      };
      return {
        source: "addgene",
        accession: `Addgene #${addgeneId}`,
        construct,
        externalUrl: `https://www.addgene.org/${addgeneId}/`,
      };
    }
  }

  // Fallback: extract inline <textarea> or DNA sequence block from page (must have >= 150 real bases)
  const titleMatch = html.match(/<title>([^<]+)<\/title>/i);
  const plasmidName =
    titleMatch?.[1]?.replace(/Addgene:\s*/i, "").replace(/\s*-\s*Sequences.*/i, "").trim() ||
    `Addgene_${addgeneId}`;

  let cleanDna = "";
  const textareaMatches = html.matchAll(/<textarea[^>]*>([\s\S]*?)<\/textarea>/gi);
  for (const m of textareaMatches) {
    const body = m[1].replace(/^>[^\n]*\n/gm, "");
    if (!/^[ACGTNacgtn\s\d]+$/.test(body)) continue;
    const candidate = body.toUpperCase().replace(/[^ACGTN]/g, "");
    if (candidate.length >= 150) {
      cleanDna = candidate;
      break;
    }
  }
  if (!cleanDna) {
    for (const m of html.matchAll(/>([ACGTNacgtn\s]{150,})</g)) {
      const candidate = m[1].toUpperCase().replace(/[^ACGTN]/g, "");
      if (candidate.length >= 150) {
        cleanDna = candidate;
        break;
      }
    }
  }
  if (cleanDna.length >= 150) {
    const construct = createBaseConstruct({
      name: plasmidName,
      description: `Imported from Addgene #${addgeneId}`,
      sequence: cleanDna,
      topology: "circular",
      moleculeType: "dsDNA",
      sourceFormat: "addgene",
      tags: ["addgene", `#${addgeneId}`],
    });
    construct.metadata.inventory = { addgeneId };
    return {
      source: "addgene",
      accession: `Addgene #${addgeneId}`,
      construct,
      externalUrl: `https://www.addgene.org/${addgeneId}/`,
    };
  }

  throw new Error(
    `Addgene #${addgeneId} page loaded but no downloadable GenBank or full sequence was exposed.`,
  );
}

/**
 * Fetch an iGEM Registry BioBrick part (`BBa_J23100`, `BBa_E0040`, etc.).
 */
export async function fetchIgemPart(
  partName: string,
  transport: HttpTransport = defaultTransport(),
): Promise<PublicDbFetchResult> {
  const clean = sanitizeId(partName);
  if (!clean) {
    throw new Error("iGEM part name must not be empty.");
  }
  const res = await transport({
    url: `https://parts.igem.org/fasta/parts/${encodeURIComponent(clean)}`,
    method: "GET",
    headers: { Accept: "text/plain" },
  });
  const trimmed = res.text.trimStart();
  const looksLikeHtml =
    /^<(!doctype|html|head|body|script|div)\b/i.test(trimmed) ||
    /<html[\s>]/i.test(res.text.slice(0, 1024));
  if (!res.ok || looksLikeHtml || !trimmed.startsWith(">")) {
    throw new Error(`iGEM part "${clean}" not found (HTTP ${res.status})`);
  }
  const parsed = parseFasta(res.text);
  if (parsed.length === 0 || parsed[0].sequence.length === 0) {
    throw new Error(`No FASTA sequence found for iGEM part "${clean}".`);
  }
  const construct = parsed[0];
  construct.name = clean;
  construct.topology = "linear";
  construct.metadata.tags = [...new Set([...construct.metadata.tags, "igem", clean])];
  return {
    source: "igem",
    accession: clean,
    construct,
    externalUrl: `https://parts.igem.org/Part:${encodeURIComponent(clean)}`,
  };
}
