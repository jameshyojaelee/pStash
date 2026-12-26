import { defineConfig, devices } from "@playwright/test";
import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.dirname(fileURLToPath(import.meta.url));
const hasBuiltDist = existsSync(path.resolve(rootDir, "apps/web/dist/index.html"));
const port = Number(process.env.PSTASH_E2E_PORT || 4175);
const baseURL = `http://127.0.0.1:${port}`;
const localWorkers = Math.min(6, Math.max(2, Math.floor((os.availableParallelism?.() ?? os.cpus().length) / 2)));

export default defineConfig({
  testDir: "./e2e",
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  workers: process.env.CI ? 2 : localWorkers,
  timeout: 60_000,
  expect: {
    timeout: 10_000,
  },
  reporter: [["list"]],
  use: {
    baseURL,
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 2,
    trace: "on-first-retry",
    screenshot: "only-on-failure",
  },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        viewport: { width: 1440, height: 900 },
        deviceScaleFactor: 2,
      },
    },
  ],
  webServer: {
    command: hasBuiltDist
      ? `npm exec --offline --workspace=@pstash/web -- vite preview --host 127.0.0.1 --port ${port} --strictPort`
      : `npm exec --offline --workspace=@pstash/web -- vite --host 127.0.0.1 --port ${port} --strictPort`,
    url: baseURL,
    reuseExistingServer: false,
    timeout: 60_000,
  },
});
