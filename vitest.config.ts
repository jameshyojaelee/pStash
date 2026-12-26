import { defineConfig } from "vitest/config";
import os from "node:os";
import path from "node:path";

const maxForks = process.env.CI ? 2 : Math.min(8, Math.max(4, os.availableParallelism?.() ?? os.cpus().length));

const repoRoot = __dirname;
const relCwd = path.relative(repoRoot, process.cwd()).split(path.sep).join("/");
const subpackageMatch = /^(packages|apps)\/[^/]+/.exec(relCwd);
const includePatterns = subpackageMatch
  ? [`${subpackageMatch[0]}/src/**/*.test.{ts,tsx}`]
  : ["packages/*/src/**/*.test.ts", "apps/*/src/**/*.test.{ts,tsx}"];

export default defineConfig({
  root: repoRoot,
  resolve: {
    alias: [
      { find: /^@pstash\/bio-data$/, replacement: path.resolve(__dirname, "packages/bio-data/src/index.ts") },
      { find: /^@pstash\/bio-core$/, replacement: path.resolve(__dirname, "packages/bio-core/src/index.ts") },
      { find: /^@pstash\/bio-core\/types$/, replacement: path.resolve(__dirname, "packages/bio-core/src/types/index.ts") },
      { find: /^@pstash\/bio-core\/fixtures$/, replacement: path.resolve(__dirname, "packages/bio-core/src/fixtures/starter-plasmids.ts") },
      { find: /^@pstash\/mcp-server$/, replacement: path.resolve(__dirname, "packages/mcp-server/src/index.ts") },
      { find: /^@pstash\/cli$/, replacement: path.resolve(__dirname, "packages/cli/src/index.ts") },
      { find: /^@pstash\/lims-core$/, replacement: path.resolve(__dirname, "packages/lims-core/src/index.ts") },
      { find: /^@pstash\/sync-server$/, replacement: path.resolve(__dirname, "packages/sync-server/src/index.ts") },
      { find: /^@pstash\/sync-client$/, replacement: path.resolve(__dirname, "packages/sync-client/src/index.ts") },
    ],
  },
  test: {
    include: includePatterns,
    environment: "node",
    globals: false,
    passWithNoTests: false,
    testTimeout: 30_000,
    maxConcurrency: 8,
    poolOptions: {
      forks: { maxForks },
    },
  },
});
