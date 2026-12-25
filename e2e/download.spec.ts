import { expect, test } from "@playwright/test";

const MOCK_RELEASE = {
  tag_name: "v0.2.4",
  assets: [
    {
      name: "pStash_0.2.4_universal.dmg",
      browser_download_url:
        "https://github.com/jameshyojaelee/pStash/releases/download/v0.2.4/pStash_0.2.4_universal.dmg",
      size: 17111567,
    },
    {
      name: "pStash_universal.app.tar.gz",
      browser_download_url:
        "https://github.com/jameshyojaelee/pStash/releases/download/v0.2.4/pStash_universal.app.tar.gz",
      size: 15760842,
    },
    {
      name: "pStash_0.2.4_x64-setup.exe",
      browser_download_url:
        "https://github.com/jameshyojaelee/pStash/releases/download/v0.2.4/pStash_0.2.4_x64-setup.exe",
      size: 6310372,
    },
    {
      name: "pStash_0.2.4_x64_en-US.msi",
      browser_download_url:
        "https://github.com/jameshyojaelee/pStash/releases/download/v0.2.4/pStash_0.2.4_x64_en-US.msi",
      size: 8105984,
    },
    {
      name: "pStash_0.2.4_amd64.deb",
      browser_download_url:
        "https://github.com/jameshyojaelee/pStash/releases/download/v0.2.4/pStash_0.2.4_amd64.deb",
      size: 8399482,
    },
    {
      name: "pStash_0.2.4_amd64.AppImage",
      browser_download_url:
        "https://github.com/jameshyojaelee/pStash/releases/download/v0.2.4/pStash_0.2.4_amd64.AppImage",
      size: 91609592,
    },
  ],
};

test.describe("pStash guided download portal", () => {
  test("auto-selects OS tabs via hash, renders IBM Plex fonts, toggles theme, and links to workbench", async ({
    page,
  }) => {
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(err.message));

    await page.route("https://api.github.com/repos/jameshyojaelee/pStash/releases/latest", async (route) => {
      await route.fulfill({ json: MOCK_RELEASE });
    });

    await page.goto("/download/#mac");
    await expect(page.getByRole("heading", { name: "Download pStash" })).toBeVisible();
    await expect(page.locator("#detected-text")).toContainText("Mac detected");
    await expect(page.locator("#detected-text")).toContainText("v0.2.4");

    const macTab = page.getByRole("tab", { name: "Mac" });
    await expect(macTab).toHaveAttribute("aria-selected", "true");
    await expect(page.locator("#primary-btn")).toHaveAttribute(
      "href",
      /pStash_0\.2\.1_universal\.dmg$/,
    );
    await expect(page.locator("#primary-meta")).toContainText("pStash_0.2.4_universal.dmg");
    await expect(page.locator(".cmd-row code").first()).toContainText("xattr -cr /Applications/pStash.app");

    // Verify pStash bundled IBM Plex Sans & IBM Plex Mono typography is active
    const fonts = await page.evaluate(async () => {
      await document.fonts.ready;
      const bodyFont = getComputedStyle(document.body).fontFamily;
      const h1Font = getComputedStyle(document.querySelector("h1")!).fontFamily;
      const codeFont = getComputedStyle(document.querySelector(".cmd-row code")!).fontFamily;
      return { bodyFont, h1Font, codeFont };
    });
    expect(fonts.bodyFont.toLowerCase()).toMatch(/^["']?ibm plex sans/);
    expect(fonts.h1Font.toLowerCase()).toMatch(/^["']?ibm plex sans/);
    expect(fonts.codeFont.toLowerCase()).toMatch(/^["']?ibm plex mono/);

    // Switch to Windows tab via click
    await page.getByRole("tab", { name: "Windows" }).click();
    await expect(page).toHaveURL(/#windows$/);
    await expect(page.locator("#primary-btn")).toHaveAttribute(
      "href",
      /pStash_0\.2\.1_x64-setup\.exe$/,
    );
    await expect(page.getByRole("link", { name: /MSI Installer/ })).toHaveAttribute(
      "href",
      /pStash_0\.2\.1_x64_en-US\.msi$/,
    );

    // Hash navigation to #linux
    await page.goto("/download/#linux");
    await expect(page.getByRole("tab", { name: "Linux" })).toHaveAttribute("aria-selected", "true");
    await expect(page.locator("#primary-btn")).toHaveAttribute("href", /pStash_0\.2\.1_amd64\.deb$/);
    await expect(page.getByRole("link", { name: /Portable AppImage/ })).toHaveAttribute(
      "href",
      /pStash_0\.2\.1_amd64\.AppImage$/,
    );
    await expect(page.locator(".cmd-row code").first()).toContainText(
      "sudo apt install ./pStash_0.2.4_amd64.deb",
    );

    // Theme toggle switches Obsidian Dark <-> Lab Paper Light
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await page.locator("#theme-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await page.locator("#theme-toggle").click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");

    // Launch Web Workbench navigates to main studio cleanly
    await page.locator("a.nav-link").click();
    await expect(page.getByRole("complementary", { name: "Workspace sidebar" })).toBeVisible();
    expect(errors).toEqual([]);
  });
});
