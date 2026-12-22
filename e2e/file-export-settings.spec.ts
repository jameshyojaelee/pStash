import fs from "node:fs";
import { expect, test, type Page } from "@playwright/test";

async function waitForAppReady(page: Page) {
  await page.waitForTimeout(250);
  await page.evaluate(
    () =>
      new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      ),
  );
}

async function dismissQuickStartIfOpen(page: Page) {
  const dismissBtn = page.getByRole("button", { name: "Dismiss Quick-Start Tour" });
  if (await dismissBtn.isVisible().catch(() => false)) {
    await dismissBtn.click();
    await expect(dismissBtn).toBeHidden();
    await waitForAppReady(page);
  }
}

test.describe("Exports & Save Location", () => {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];

  test.beforeEach(async ({ page }) => {
    consoleErrors.length = 0;
    pageErrors.length = 0;
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (err) => {
      pageErrors.push(err.message);
    });

    await page.addInitScript(() => {
      if (!window.sessionStorage.getItem("pstash.e2e.exportInit")) {
        window.sessionStorage.setItem("pstash.e2e.exportInit", "1");
        window.localStorage.removeItem("pstash.workbench.v1");
        window.localStorage.removeItem("pstash.prefs.v1");
        window.localStorage.removeItem("pstash.export-prefs.v1");
      }
    });

    await page.goto("/", { waitUntil: "networkidle" });
    await waitForAppReady(page);
    await dismissQuickStartIfOpen(page);
  });

  test.afterEach(() => {
    expect(pageErrors, `Uncaught page errors:\n${pageErrors.join("\n")}`).toEqual([]);
    expect(consoleErrors, `Console errors:\n${consoleErrors.join("\n")}`).toEqual([]);
  });

  test("1. Settings toggle persists 'Ask where to save plots and exported files' across reload", async ({
    page,
  }) => {
    await page.getByRole("button", { name: "Settings and AI Agent Setup" }).click();
    const toggle = page.getByRole("switch", {
      name: "Ask where to save plots and exported files",
    });
    await expect(toggle).toBeVisible();
    await expect(toggle).toHaveAttribute("aria-checked", "true");

    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-checked", "false");

    await page.reload({ waitUntil: "networkidle" });
    await waitForAppReady(page);
    await dismissQuickStartIfOpen(page);

    await page.getByRole("button", { name: "Settings and AI Agent Setup" }).click();
    const toggleAfterReload = page.getByRole("switch", {
      name: "Ask where to save plots and exported files",
    });
    await expect(toggleAfterReload).toHaveAttribute("aria-checked", "false");
    await toggleAfterReload.click();
    await expect(toggleAfterReload).toHaveAttribute("aria-checked", "true");
  });

  test("2. Circular map PNG and SVG exports download valid files cleanly through unified save helper", async ({
    page,
  }) => {
    await page.getByRole("button", { name: "Export active construct" }).click();
    const [svgDownload] = await Promise.all([
      page.waitForEvent("download"),
      page.getByRole("menuitem", { name: /Publication Vector SVG/ }).click(),
    ]);
    expect(svgDownload.suggestedFilename()).toBe("pET28a-eGFP.svg");
    const svgPath = await svgDownload.path();
    expect(svgPath).toBeTruthy();
    const svgText = fs.readFileSync(svgPath!, "utf8");
    expect(svgText).toContain("<svg");

    await page.getByRole("button", { name: "Export active construct" }).click();
    const [pngDownload] = await Promise.all([
      page.waitForEvent("download"),
      page.getByRole("menuitem", { name: /Retina Map Snapshot/ }).click(),
    ]);
    expect(pngDownload.suggestedFilename()).toBe("pET28a-eGFP.png");
    const pngPath = await pngDownload.path();
    expect(pngPath).toBeTruthy();
    const pngBytes = fs.readFileSync(pngPath!);
    expect(pngBytes.length).toBeGreaterThan(100);
    // PNG magic header: 89 50 4E 47 0D 0A 1A 0A
    expect(pngBytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(true);
  });
});
