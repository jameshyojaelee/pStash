import { expect, test, type Locator } from "@playwright/test";
import { build } from "esbuild";

test.beforeEach(async ({ page }) => {
  const { outputFiles } = await build({
    absWorkingDir: import.meta.dirname,
    entryPoints: ["fixtures/modal-focus.tsx"],
    bundle: true,
    write: false,
    jsx: "automatic",
  });
  await page.setContent("<!doctype html><main></main>");
  await page.addScriptTag({ content: outputFiles[0].text });
});

async function clickHeading(dialog: Locator) {
  await dialog.getByRole("heading").click();
  await expect(dialog).toBeFocused();
}

test("Tab and Shift+Tab stay in the confirmation dialog after clicking its heading", async ({ page }) => {
  const opener = page.getByRole("button", { name: "Settings" });
  const dialog = page.getByRole("dialog", { name: "Reset appearance?" });
  const phrase = dialog.getByRole("textbox");
  const confirm = dialog.getByRole("button", { name: "Confirm", exact: true });
  const close = dialog.getByRole("button", { name: "Close confirmation dialog" });

  await opener.press("Enter");
  await expect(phrase).toBeFocused();
  await expect(confirm).toBeDisabled();
  await clickHeading(dialog);
  await page.keyboard.press("Shift+Tab");
  await expect(dialog.getByRole("button", { name: "Cancel" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(close).toBeFocused();

  await phrase.fill("RESET");
  await expect(confirm).toBeEnabled();
  await clickHeading(dialog);
  await page.keyboard.press("Tab");
  await expect(close).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(confirm).toBeFocused();
  await clickHeading(dialog);
  await page.keyboard.press("Shift+Tab");
  await expect(confirm).toBeFocused();

  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(opener).toBeFocused();
});

test("dialog boundaries skip unavailable controls and leave interior Tab navigation intact", async ({ page }) => {
  const dialog = page.getByRole("dialog", { name: "Appearance" });
  const first = dialog.getByRole("button", { name: "First" });
  const last = dialog.getByRole("button", { name: "Last" });

  await page.getByRole("button", { name: "Options" }).press("Enter");
  await expect(first).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(last).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(first).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(dialog.getByRole("textbox")).toBeFocused();

  await clickHeading(dialog);
  await page.keyboard.press("Shift+Tab");
  await expect(last).toBeFocused();
  await clickHeading(dialog);
  await page.keyboard.press("Tab");
  await expect(first).toBeFocused();
});

test("cancelling a nested confirmation restores its trigger, then the settings opener", async ({ page }) => {
  const opener = page.getByRole("button", { name: "Options" });
  await opener.press("Enter");
  const reset = page.getByRole("button", { name: "Reset", exact: true });
  await reset.press("Enter");
  const child = page.getByRole("dialog", { name: "Reset options?" });
  await expect(child).toBeVisible();
  await child.getByRole("button", { name: "Cancel" }).press("Enter");
  await expect(child).toBeHidden();
  await expect(reset).toBeFocused();
  await reset.press("Enter");
  await expect(child).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(child).toBeHidden();
  await expect(reset).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(opener).toBeFocused();
});
