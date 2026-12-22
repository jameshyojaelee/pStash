import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import path from "node:path";

const isOsiMobile = process.env.VITE_OSI_MOBILE === "1";

export default defineConfig({
  base: "./",
  plugins: [react(), tailwindcss()],
  build: isOsiMobile
    ? {
        outDir: "dist-ios",
        emptyOutDir: true,
        rollupOptions: {
          input: {
            main: path.resolve(__dirname, "index.html"),
          },
        },
      }
    : {
        rollupOptions: {
          input: {
            main: path.resolve(__dirname, "index.html"),
            download: path.resolve(__dirname, "download/index.html"),
            guide: path.resolve(__dirname, "guide/index.html"),
          },
        },
      },
  resolve: {
    alias: [
      { find: /^@pstash\/bio-data$/, replacement: path.resolve(__dirname, "../../packages/bio-data/src/index.ts") },
      { find: /^@pstash\/bio-core$/, replacement: path.resolve(__dirname, "../../packages/bio-core/src/index.ts") },
      { find: /^@pstash\/bio-core\/types$/, replacement: path.resolve(__dirname, "../../packages/bio-core/src/types/index.ts") },
      { find: /^@pstash\/bio-core\/fixtures$/, replacement: path.resolve(__dirname, "../../packages/bio-core/src/fixtures/starter-plasmids.ts") },
      { find: /^@pstash\/lims-core$/, replacement: path.resolve(__dirname, "../../packages/lims-core/src/index.ts") },
      { find: /^@pstash\/sync-client$/, replacement: path.resolve(__dirname, "../../packages/sync-client/src/index.ts") },
    ],
  },
  server: {
    port: 5173,
    strictPort: false,
  },
});
