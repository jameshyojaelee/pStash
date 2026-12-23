import { describe, expect, it, vi } from "vitest";
import {
  UPDATE_CHECK_INTERVAL_MS,
  UPDATE_PREFS_STORAGE_KEY,
  isAllowedReleaseUrl,
  isNewerVersion,
  selectPlatformAsset,
  shouldAutoCheckForUpdates,
  type ReleaseAssetInfo,
} from "./update-checker";

describe("update-checker", () => {
  it("compares semver versions across v-prefixes, multi-digit components, and prereleases", () => {
    expect(isNewerVersion("0.1.3", "v0.1.4")).toBe(true);
    expect(isNewerVersion("v0.1.9", "0.1.10")).toBe(true);
    expect(isNewerVersion("0.1.3-rc.1", "0.1.3")).toBe(true);
    expect(isNewerVersion("0.1.3", "0.2.0")).toBe(true);

    expect(isNewerVersion("0.1.3", "v0.1.3")).toBe(false);
    expect(isNewerVersion("0.1.4", "v0.1.3")).toBe(false);
    expect(isNewerVersion("0.1.4", "0.1.4-rc.1")).toBe(false);
    expect(isNewerVersion("0.1.3", "not-a-version")).toBe(false);
  });

  it("selects OS-matched assets and ignores untrusted asset URLs", () => {
    const base = "https://github.com/jameshyojaelee/pStash/releases/download/v0.1.4";
    const assets: ReleaseAssetInfo[] = [
      {
        name: "pStash_0.1.4_universal.dmg",
        downloadUrl: "https://malicious.example.org/pStash_0.1.4_universal.dmg",
        size: 100,
      },
      {
        name: "pStash_0.1.4_arm64.dmg",
        downloadUrl: `${base}/pStash_0.1.4_arm64.dmg`,
        size: 14_000_000,
      },
      {
        name: "pStash_0.1.4_universal.dmg",
        downloadUrl: `${base}/pStash_0.1.4_universal.dmg`,
        size: 15_700_000,
      },
      {
        name: "pStash_0.1.4_x64-setup.exe",
        downloadUrl: `${base}/pStash_0.1.4_x64-setup.exe`,
        size: 12_000_000,
      },
      {
        name: "pStash_0.1.4_x64_en-US.msi",
        downloadUrl: `${base}/pStash_0.1.4_x64_en-US.msi`,
        size: 14_000_000,
      },
      {
        name: "pStash_0.1.4_amd64.deb",
        downloadUrl: `${base}/pStash_0.1.4_amd64.deb`,
        size: 11_000_000,
      },
      {
        name: "pStash_0.1.4_amd64.AppImage",
        downloadUrl: `${base}/pStash_0.1.4_amd64.AppImage`,
        size: 16_000_000,
      },
    ];

    expect(selectPlatformAsset(assets, "macos")?.name).toBe("pStash_0.1.4_universal.dmg");
    expect(selectPlatformAsset(assets, "windows")?.name).toBe("pStash_0.1.4_x64-setup.exe");
    expect(selectPlatformAsset(assets, "linux")?.name).toBe("pStash_0.1.4_amd64.AppImage");
  });

  it("enforces strict HTTPS GitHub repo release URL validation", () => {
    expect(
      isAllowedReleaseUrl("https://github.com/jameshyojaelee/pStash/releases/latest"),
    ).toBe(true);
    expect(
      isAllowedReleaseUrl(
        "https://github.com/jameshyojaelee/pStash/releases/download/v0.1.4/pStash_0.1.4_amd64.AppImage",
      ),
    ).toBe(true);

    expect(
      isAllowedReleaseUrl("http://github.com/jameshyojaelee/pStash/releases/latest"),
    ).toBe(false);
    expect(
      isAllowedReleaseUrl("https://github.com/other/pStash/releases/latest"),
    ).toBe(false);
    expect(
      isAllowedReleaseUrl("https://user@github.com/jameshyojaelee/pStash/releases/latest"),
    ).toBe(false);
    expect(isAllowedReleaseUrl("https://evil.example/releases/latest")).toBe(false);
    expect(isAllowedReleaseUrl("javascript:alert(1)")).toBe(false);
  });

  it("throttles automatic checks to once every 24 hours unless disabled", () => {
    const now = 1_700_000_000_000;
    expect(
      shouldAutoCheckForUpdates({ autoCheck: false, lastCheckedAt: null }, now),
    ).toBe(false);
    expect(
      shouldAutoCheckForUpdates({ autoCheck: true, lastCheckedAt: null }, now),
    ).toBe(true);
    expect(
      shouldAutoCheckForUpdates(
        { autoCheck: true, lastCheckedAt: now - UPDATE_CHECK_INTERVAL_MS + 60_000 },
        now,
      ),
    ).toBe(false);
    expect(
      shouldAutoCheckForUpdates(
        { autoCheck: true, lastCheckedAt: now - UPDATE_CHECK_INTERVAL_MS },
        now,
      ),
    ).toBe(true);
  });

  it("lets the store read the saved preference when this file loads first", async () => {
    const getItem = (key: string) => (key === UPDATE_PREFS_STORAGE_KEY ? '{"autoCheck":false}' : null);
    const storage = { getItem, setItem: () => {}, removeItem: () => {} };
    vi.stubGlobal("window", { localStorage: storage, sessionStorage: storage, addEventListener: () => {} });
    vi.resetModules();
    try {
      await import("./update-checker");
      const { useWorkbenchStore } = await import("../store/workbench-store");
      expect(useWorkbenchStore.getState().updateAutoCheck).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
