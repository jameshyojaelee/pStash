import { describe, expect, it } from "vitest";
import type { HttpTransport } from "../integrations/notion";
import {
  fetchAddgenePlasmid,
  fetchEnsemblGene,
  fetchIgemPart,
  fetchNcbiGenBank,
  fetchUniProtEntry,
  searchNcbiNucleotide,
  searchUniProt,
} from "./public-fetch";

describe("Public database fetchers hardening", () => {
  it("P0: fetchAddgenePlasmid rejects login-gated HTML with whitespace blocks instead of returning 0-bp construct", async () => {
    const loginHtml = `<html><head><title>Addgene: pX330 - Sequences</title></head><body><div>${" \n\t ".repeat(100)}</div></body></html>`;
    const mockTransport: HttpTransport = async () => ({
      status: 200,
      ok: true,
      text: loginHtml,
    });
    await expect(fetchAddgenePlasmid("52961", mockTransport)).rejects.toThrow(
      /no downloadable GenBank or full sequence/i
    );

    const validSeq = "ATGCGTACGT".repeat(20);
    const validHtml = `<html><head><title>Addgene: pTest - Sequences</title></head><body><textarea>>pTest\n${validSeq}\n</textarea></body></html>`;
    const res = await fetchAddgenePlasmid("52961", async () => ({
      status: 200,
      ok: true,
      text: validHtml,
    }));
    expect(res.construct.sequence).toBe(validSeq);
    expect(res.construct.name).toBe("pTest");
  });

  it("P1: fetchIgemPart rejects HTTP 200 HTML pages instead of parsing HTML tags as DNA", async () => {
    const html200 = `<!DOCTYPE html><html><body><h1>Part not available</h1><p>ACGTACGT</p></body></html>`;
    await expect(
      fetchIgemPart("BBa_J23100", async () => ({
        status: 200,
        ok: true,
        text: html200,
      }))
    ).rejects.toThrow(/not found/i);

    const validFasta = ">BBa_J23100\nTTGACGGCTAGCTCAGTCCTAGGTACAGTGCTAGC\n";
    const ok = await fetchIgemPart("BBa_J23100", async () => ({
      status: 200,
      ok: true,
      text: validFasta,
    }));
    expect(ok.construct.sequence).toBe("TTGACGGCTAGCTCAGTCCTAGGTACAGTGCTAGC");
  });

  it("P1: NCBI fetchers report HTTP 429 rate-limit explicitly instead of 'not found'", async () => {
    const rateLimited: HttpTransport = async () => ({
      status: 429,
      ok: false,
      text: '{"error":"API rate limit exceeded"}',
    });
    await expect(fetchNcbiGenBank("L09137.2", rateLimited)).rejects.toThrow(/rate limit.*429/i);
    await expect(searchNcbiNucleotide("pUC19", 5, rateLimited)).rejects.toThrow(/rate limit.*429/i);
  });

  it("P2: wraps invalid JSON responses, validates limit/gene.id/Addgene IDs, and lifts 60-feature cap in fetchUniProtEntry", async () => {
    const html200: HttpTransport = async () => ({
      status: 200,
      ok: true,
      text: "<html><body>Proxy Gateway Error</body></html>",
    });
    await expect(searchNcbiNucleotide("pUC19", 5, html200)).rejects.toThrow(/returned invalid JSON/i);
    await expect(searchUniProt("GFP", 5, html200)).rejects.toThrow(/returned invalid JSON/i);
    await expect(fetchUniProtEntry("P42212", html200)).rejects.toThrow(/returned invalid JSON/i);
    await expect(fetchEnsemblGene("TP53", "homo_sapiens", html200)).rejects.toThrow(/returned invalid JSON/i);

    // Clamp negative/NaN limits in searchUniProt & reject empty queries
    let seenUrl = "";
    await searchUniProt("GFP", -5, async (req) => {
      seenUrl = req.url;
      return { status: 200, ok: true, text: '{"results":[]}' };
    });
    expect(seenUrl).toContain("size=1&");
    await expect(searchUniProt("   ", 5, html200)).rejects.toThrow(/must not be empty/i);

    // Validate gene.id before second request in fetchEnsemblGene
    let ensCalls = 0;
    await expect(
      fetchEnsemblGene("TP53", "homo_sapiens", async () => {
        ensCalls++;
        return { status: 200, ok: true, text: "{}" };
      })
    ).rejects.toThrow(/no valid gene ID/i);
    expect(ensCalls).toBe(1);

    // Reject 8-digit IDs and arbitrary localhost port URLs in fetchAddgenePlasmid
    await expect(fetchAddgenePlasmid("12345678", html200)).rejects.toThrow(/Invalid Addgene/i);
    await expect(fetchAddgenePlasmid("http://127.0.0.1:47825/health", html200)).rejects.toThrow(/Invalid Addgene/i);

    // Lift silent 60-feature cap in fetchUniProtEntry
    const manyFeatures = Array.from({ length: 85 }, (_, i) => ({
      type: "Region",
      description: `Domain_${i + 1}`,
      location: { start: { value: i + 1 }, end: { value: i + 2 } },
    }));
    const up = await fetchUniProtEntry("Q99ZW2", async () => ({
      status: 200,
      ok: true,
      text: JSON.stringify({
        primaryAccession: "Q99ZW2",
        uniProtkbId: "CAS9_STRP1",
        sequence: { value: "M".repeat(100) },
        features: manyFeatures,
      }),
    }));
    expect(up.construct.features).toHaveLength(85);
  });
});
