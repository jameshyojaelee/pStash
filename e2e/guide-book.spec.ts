import { expect, test } from "@playwright/test";

test.describe("pStash Guide Book (/guide/ and offline in-app modal)", () => {
  test("renders standalone /guide/, loads images, searches, switches chapters, and toggles theme", async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(err.message));

    await page.goto("/guide/");
    await expect(
      page.getByRole("heading", { name: "5-Minute Quickstart", level: 1 }),
    ).toBeVisible();

    // Verify bundled IBM Plex typography is active with zero external CDNs
    const fontFamily = await page.evaluate(async () => {
      await document.fonts.ready;
      return getComputedStyle(document.querySelector(".pstash-guide")!).fontFamily;
    });
    expect(fontFamily.toLowerCase()).toMatch(/ibm plex sans/);

    // Verify quickstart workbench figure actually loads
    const heroImg = page.locator(".pg-figure img").first();
    await expect(heroImg).toBeVisible();
    const imgLoaded = await heroImg.evaluate(
      (img: HTMLImageElement) => img.complete && img.naturalWidth > 0,
    );
    expect(imgLoaded).toBe(true);

    // Search navigates straight to CRISPR / Verification chapter
    const searchInput = page.getByLabel("Search pStash Guide Book");
    await searchInput.fill("sanger chromatogram");
    const firstHit = page.getByRole("option").first();
    await expect(firstHit).toBeVisible();
    await firstHit.click();
    await expect(
      page.getByRole("heading", {
        name: "Sequencing Verification, CRISPR & Bio-Studios",
        level: 1,
      }),
    ).toBeVisible();

    // Verify CRISPR & Sanger screenshots load on Chapter 4
    const ch4Imgs = page.locator(".pg-figure img");
    await expect(ch4Imgs).toHaveCount(2);
    for (let i = 0; i < 2; i++) {
      const ok = await ch4Imgs
        .nth(i)
        .evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0);
      expect(ok).toBe(true);
    }

    // Switch to printable Cheat Sheet chapter and toggle theme
    await page.getByRole("button", { name: /Cheat Sheet/ }).click();
    await expect(
      page.getByRole("heading", {
        name: "Printable 1-Page Lab Cheat Sheet & Shortcuts",
        level: 1,
      }),
    ).toBeVisible();

    const root = page.locator(".pstash-guide");
    await expect(root).toHaveAttribute("data-guide-theme", "dark");
    await page.getByLabel(/Switch to Lab Paper Light/i).click();
    await expect(root).toHaveAttribute("data-guide-theme", "light");
    await page.getByLabel(/Switch to Obsidian Dark/i).click();
    await expect(root).toHaveAttribute("data-guide-theme", "dark");

    expect(errors).toEqual([]);
  });

  test("opens offline User Guide Book modal from workbench Help menu and closes cleanly", async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(err.message));

    await page.goto("/");
    // Dismiss Quick-Start Tour if open on first load
    const dismissTour = page.getByRole("button", { name: "Dismiss Quick-Start Tour" });
    if (await dismissTour.isVisible()) {
      await dismissTour.click();
    }

    await page
      .getByRole("button", { name: "Help, Quick-Start Tour & Keyboard Shortcuts" })
      .click();
    await page.getByRole("menuitem", { name: /User Guide Book/i }).click();

    const dialog = page.getByRole("dialog", { name: "pStash User Guide Book" });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText("100% Offline")).toBeVisible();
    await expect(
      dialog.getByRole("heading", { name: "5-Minute Quickstart", level: 1 }),
    ).toBeVisible();

    // Verify modal workbench figure loads from ./guide/
    const modalImg = dialog.locator(".pg-figure img").first();
    await expect(modalImg).toBeVisible();
    const loaded = await modalImg.evaluate(
      (img: HTMLImageElement) => img.complete && img.naturalWidth > 0,
    );
    expect(loaded).toBe(true);

    // Search inside modal and navigate
    const modalSearch = dialog.getByLabel("Search pStash Guide Book");
    await modalSearch.fill("golden gate");
    await dialog.getByRole("option").first().click();
    await expect(
      dialog.getByRole("heading", {
        name: "In-Silico Cloning, Primers & Gels",
        level: 1,
      }),
    ).toBeVisible();

    // Close modal with Close button
    await dialog.getByRole("button", { name: "Close pStash Guide Book" }).click();
    await expect(dialog).toBeHidden();
    expect(errors).toEqual([]);
  });
});
