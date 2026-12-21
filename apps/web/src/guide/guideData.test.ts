import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  GUIDE_CHAPTERS,
  PSTASH_GUIDE_VERSION,
  getGuideChapter,
  searchGuide,
} from "./guideData";

const PUBLIC_GUIDE_DIR = path.resolve(__dirname, "../../public/guide");

describe("pStash Guide Book data & search", () => {
  it("contains 8 uniquely numbered chapters with unique section IDs", () => {
    expect(GUIDE_CHAPTERS).toHaveLength(8);
    expect(PSTASH_GUIDE_VERSION).toMatch(/^\d+\.\d+\.\d+$/);

    const chapterIds = new Set<string>();
    const sectionIds = new Set<string>();

    GUIDE_CHAPTERS.forEach((chapter, idx) => {
      expect(chapter.number).toBe(String(idx + 1).padStart(2, "0"));
      expect(chapterIds.has(chapter.id)).toBe(false);
      chapterIds.add(chapter.id);
      expect(chapter.sections.length).toBeGreaterThan(0);

      for (const section of chapter.sections) {
        expect(sectionIds.has(section.id)).toBe(false);
        sectionIds.add(section.id);
        expect(section.blocks.length).toBeGreaterThan(0);
      }
    });
  });

  it("references only existing WebP figure assets in public/guide", () => {
    const figureAssets: string[] = [];
    for (const chapter of GUIDE_CHAPTERS) {
      for (const section of chapter.sections) {
        for (const block of section.blocks) {
          if (block.type === "figure") {
            figureAssets.push(block.src);
            if (block.lightSrc) figureAssets.push(block.lightSrc);
          }
        }
      }
    }
    expect(figureAssets.length).toBeGreaterThanOrEqual(4);
    for (const asset of figureAssets) {
      const fullPath = path.join(PUBLIC_GUIDE_DIR, asset);
      expect(fs.existsSync(fullPath), `missing guide figure asset: ${asset}`).toBe(
        true,
      );
      expect(fs.statSync(fullPath).size).toBeGreaterThan(1024);
    }
  });

  it("uses current Golden Gate terminology with zero legacy strings", () => {
    const serialized = JSON.stringify(GUIDE_CHAPTERS);
    expect(serialized).not.toMatch(/potapov/i);
  });

  it("resolves chapters by chapter ID, section ID, or fallback", () => {
    expect(getGuideChapter("cloning-studio").id).toBe("cloning-studio");
    expect(getGuideChapter("strict-offline-mode").id).toBe("offline-validation");
    expect(getGuideChapter("nonexistent-id").id).toBe("quickstart");
    expect(getGuideChapter(null).id).toBe("quickstart");
  });

  it("ranks multi-token full-text searches accurately across key workflows", () => {
    expect(searchGuide("")).toEqual([]);
    expect(searchGuide("   ")).toEqual([]);

    const ggHits = searchGuide("golden gate domesticate");
    expect(ggHits.length).toBeGreaterThan(0);
    expect(ggHits[0].chapterId).toBe("cloning-studio");

    const sangerHits = searchGuide("sanger ab1 chromatogram");
    expect(sangerHits.length).toBeGreaterThan(0);
    expect(sangerHits[0].chapterId).toBe("verification-crispr");

    const mcpHits = searchGuide("install-agent chatgpt http");
    expect(mcpHits.length).toBeGreaterThan(0);
    expect(mcpHits[0].chapterId).toBe("ai-cli-mcp");

    const offlineHits = searchGuide("strict offline biopython");
    expect(offlineHits.length).toBeGreaterThan(0);
    expect(offlineHits.some((h) => h.chapterId === "offline-validation")).toBe(true);

    const shortcutHits = searchGuide("keyboard shortcuts revcomp");
    expect(shortcutHits.length).toBeGreaterThan(0);
    expect(shortcutHits[0].chapterId).toBe("cheatsheet");

    const hdrHits = searchGuide("hdr ssodn pam blocking");
    expect(hdrHits.length).toBeGreaterThan(0);
    expect(hdrHits[0].chapterId).toBe("verification-crispr");

    const baseEditHits = searchGuide("istop base editing bystander");
    expect(baseEditHits.length).toBeGreaterThan(0);
    expect(baseEditHits[0].chapterId).toBe("verification-crispr");
  });
});
