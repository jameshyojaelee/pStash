import { expect, test } from "@playwright/test";

test.describe("Primer Hybridization Parameters, Inline Editing, Sequence Rendering & Double-Click", () => {
  test("auto-binds a 5'-overhang + single-mismatch primer, edits it inline, toggles hybridization settings, and double-clicks objects into edit mode", async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(err.message));

    await page.goto("/");
    const dismissTour = page.getByRole("button", { name: "Dismiss Quick-Start Tour" });
    if (await dismissTour.isVisible()) {
      await dismissTour.click();
    }

    // 1. Open Primers tab in Right Inspector (active construct is pET28a-eGFP)
    await page.getByRole("tab", { name: /Primers/i }).click();

    // Open Hybridization Parameters drawer and verify defaults (10 bp 3', isolated mm Yes, 40°C, 5' 15 bp Yes)
    const hybToggle = page.getByRole("button", { name: /3' ≥10 bp/i });
    await expect(hybToggle).toBeVisible();
    await hybToggle.click();
    await expect(page.getByText(/Hybridization Parameters/i)).toBeVisible();
    await expect(page.getByText(/Match at least/i)).toBeVisible();
    await expect(page.getByText(/Allow a single isolated mismatch/i)).toBeVisible();
    await expect(page.getByText(/Require Tm of at least/i)).toBeVisible();

    // 2. Paste a primer with a 6 bp EcoRI 5' overhang (GAATTC) + 1 isolated mismatch inside eGFP (bp 5311..5330)
    // Exact pET28a-eGFP 5311..5330: CTCGTGACCACCCTGACCTA
    // With 1 isolated mismatch (C->G at offset 10) + 6 bp 5' overhang GAATTC:
    const tailedMmPrimer = "GAATTCCTCGTGACCAGCCTGACCTA";
    await page.getByRole("button", { name: /^Add$/i }).click();
    await page.getByPlaceholder("e.g. eGFP_Fwd").fill("eGFP_EcoRI_F");
    await page
      .getByPlaceholder("ATGGTGAGCAAGGGCGAGGAG or >eGFP_F")
      .fill(tailedMmPrimer);

    // Must auto-detect the true site at 5310..5330 (bp 5310 is C so trailing C of GAATTC pairs too!) with 5' overhang & 1 mm (NOT bp 1!)
    await expect(page.getByText(/5,?31[01]\.\.5,?330/)).toBeVisible();
    await expect(page.getByText(/5['′]\s*Tail\s*[56]\s*nt|[56]\s*nt\s*overhang/i).first()).toBeVisible();

    // Save the primer
    await page.getByRole("button", { name: /^Add Primer$/i }).click();
    const editPrimerBtn = page.getByRole("button", {
      name: "Edit primer eGFP_EcoRI_F",
      exact: true,
    });
    await expect(editPrimerBtn).toBeVisible();

    // 3. Edit the existing primer inline (add a note & save)
    await editPrimerBtn.click();
    await expect(page.getByRole("button", { name: "Save Changes" })).toBeVisible();
    await page
      .getByPlaceholder("Optional annealing, cloning, or tube notes...")
      .fill("EcoRI cloning primer");
    await page.getByRole("button", { name: "Save Changes" }).click();
    await expect(page.getByRole("button", { name: "Save Changes" })).toBeHidden();

    // 4. Verify Hybridization Parameter toggle updates live binding detection
    await page.getByRole("button", { name: /^Add$/i }).click();
    await page
      .getByPlaceholder("ATGGTGAGCAAGGGCGAGGAG or >eGFP_F")
      .fill(tailedMmPrimer);
    const detectedSiteBtn = page.getByRole("button", {
      name: /\+\s*5310\.\.5330\s*1 mm/i,
    });
    await expect(detectedSiteBtn).toBeVisible();
    const mmCheckbox = page.getByRole("checkbox", {
      name: /Allow a single isolated mismatch/i,
    });
    await mmCheckbox.uncheck();
    await expect(
      page.getByText(/No binding site matched current hybridization parameters/i),
    ).toBeVisible();
    await mmCheckbox.check();
    await expect(detectedSiteBtn).toBeVisible();
    await page.getByRole("button", { name: "Close add primer form" }).click();

    // 5. While Sequence Canvas is scrolled to eGFP_EcoRI_F (bp 5310..5330), switch to Features tab,
    // then double-click the `eGFP_EcoRI_F` primer track on the Sequence Canvas -> switches back to Primers tab & opens Edit form!
    const seqCanvas = page.locator("canvas[aria-label*='Double-stranded DNA sequence viewer']");
    await expect(seqCanvas).toBeVisible();
    const box = await seqCanvas.boundingBox();
    expect(box).not.toBeNull();

    const humanDblClick = async (x: number, y: number) => {
      await page.mouse.move(x, y);
      await page.mouse.down({ clickCount: 1 });
      await page.mouse.up({ clickCount: 1 });
      await page.waitForTimeout(150);
      await page.mouse.down({ clickCount: 2 });
      await page.mouse.up({ clickCount: 2 });
    };

    await page.getByRole("tab", { name: /Features/i }).click();
    await expect(page.getByRole("tab", { name: /Features/i })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    // Human-paced 150ms double-click on `eGFP_EcoRI_F` primer track
    await humanDblClick(box!.x + 150, box!.y + 572);
    await expect(page.getByRole("tab", { name: /Primers/i })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(page.getByRole("button", { name: "Save Changes" })).toBeVisible();

    // Cancel edit and double-click the SAME primer a second time (verifies monotonic inspectorFocus seq!)
    await page.getByRole("button", { name: "Cancel editing eGFP_EcoRI_F" }).click();
    await expect(page.getByRole("button", { name: "Save Changes" })).toBeHidden();
    await humanDblClick(box!.x + 150, box!.y + 572);
    await expect(page.getByRole("button", { name: "Save Changes" })).toBeVisible();

    // 6. Now human-paced 150ms double-click on the `6xHis-eGFP` feature bar in row 1 (y + 92) -> switches to Features tab & opens Edit Feature form!
    await humanDblClick(box!.x + 150, box!.y + 92);
    await expect(page.getByRole("tab", { name: /Features/i })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(page.getByText("EDIT FEATURE", { exact: false })).toBeVisible();
    await expect(page.getByRole("button", { name: "Save Changes" })).toBeVisible();

    expect(errors).toEqual([]);
  });
});
