import { expect, test } from "@playwright/test";

test.describe("CRISPR HDR Donor Designer & Mutation-First Base Editing UI", () => {
  test("designs HDR donors (eGFP Y66H + HiBiT knock-in) and mutation-first Base Editing (ABE, iSTOP, transversion handoff)", async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(err.message));

    await page.goto("/");
    const dismissTour = page.getByRole("button", { name: "Dismiss Quick-Start Tour" });
    if (await dismissTour.isVisible()) {
      await dismissTour.click();
    }

    // Open CRISPR tab in the Right Inspector (active starter construct is pET28a-eGFP)
    await page.getByRole("tab", { name: /CRISPR/i }).click();
    const modeTabs = page.getByRole("tablist", { name: "CRISPR design workflow" });
    await expect(modeTabs).toBeVisible();
    await expect(modeTabs.getByRole("tab", { name: "KO / Guides" })).toHaveAttribute(
      "aria-selected",
      "true",
    );

    // 1. Switch to HDR Donor tab and test eGFP Y66H silent PAM blocking + ssODN donor
    await modeTabs.getByRole("tab", { name: "HDR Donor" }).click();
    await expect(modeTabs.getByRole("tab", { name: "HDR Donor" })).toHaveAttribute(
      "aria-selected",
      "true",
    );

    const aaInput = page.getByPlaceholder("Y66H, G12D, Q184*");
    await aaInput.fill("Y66H");
    await expect(
      page.getByRole("button", { name: /Select HDR candidate #1\b/i }),
    ).toBeVisible();
    await expect(page.getByText(/Silent (PAM|Seed) Block|Edit disrupts (PAM|seed)/i).first()).toBeVisible();

    // Test Knock-In / Tag mode with HiBiT preset + dsDNA switch
    await page.getByRole("tab", { name: "Knock-In / Tag" }).click();
    await expect(
      page.getByRole("button", { name: /Select HDR candidate #1\b/i }),
    ).toBeVisible();
    await page.getByRole("button", { name: /dsDNA/i }).click();
    await expect(
      page.getByRole("button", { name: /Select HDR candidate #1\b/i }),
    ).toBeVisible();

    // 2. Switch to Base Edit tab and test eGFP Y66H (ABE), iSTOP KO, and transversion -> HDR handoff
    await modeTabs.getByRole("tab", { name: "Base Edit" }).click();
    await expect(modeTabs.getByRole("tab", { name: "Base Edit" })).toHaveAttribute(
      "aria-selected",
      "true",
    );

    await page.getByRole("button", { name: "eGFP Y66H (ABE)" }).first().click();
    await expect(
      page.getByRole("button", { name: /Select Base Editing candidate #1,/i }),
    ).toBeVisible();

    // Switch to Stop KO (iSTOP) mode
    await page.getByRole("tab", { name: "Stop KO (iSTOP)" }).click();
    await expect(
      page.getByRole("button", { name: /Select Base Editing candidate #1,/i }),
    ).toBeVisible();

    // Test transversion infeasibility -> 1-click handoff to HDR Donor tab
    await page.getByRole("tab", { name: "AA Mutation" }).click();
    const baseEditAaInput = page.getByPlaceholder("e.g. Y66H, Q184*, T65S");
    await baseEditAaInput.fill("Y67F");
    const handoffBtn = page.getByRole("button", { name: /Design with HDR Donor instead/i }).first();
    await expect(handoffBtn).toBeVisible();
    await handoffBtn.click();

    await expect(modeTabs.getByRole("tab", { name: "HDR Donor" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    await expect(page.getByPlaceholder("Y66H, G12D, Q184*")).toHaveValue("Y67F");

    expect(errors).toEqual([]);
  });
});
