import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource/ibm-plex-sans/400.css";
import "@fontsource/ibm-plex-sans/500.css";
import "@fontsource/ibm-plex-sans/600.css";
import "@fontsource/ibm-plex-sans/700.css";
import "@fontsource/ibm-plex-mono/400.css";
import "@fontsource/ibm-plex-mono/500.css";
import "@fontsource/ibm-plex-mono/600.css";
import "@fontsource/ibm-plex-mono/700.css";
import "@fontsource/source-sans-3/400.css";
import "@fontsource/source-sans-3/500.css";
import "@fontsource/source-sans-3/600.css";
import "@fontsource/source-sans-3/700.css";
import "@fontsource/source-code-pro/400.css";
import "@fontsource/source-code-pro/500.css";
import "@fontsource/source-code-pro/600.css";
import "@fontsource/source-code-pro/700.css";
import "./styles/index.css";
import { App } from "./App";
import { ErrorBoundary } from "./components/common";

// Cookie-free Web Studio session ping (strictly browser-only on deployed OSI HTTPS origins)
try {
  const isTauri = "__TAURI_INTERNALS__" in window || "__TAURI__" in window;
  const host = window.location.hostname;
  const isDeployedWeb =
    window.location.protocol === "https:" &&
    (host === "jameshyojaelee.github.io" ||
      host === "openscienceinfra.com" ||
      host === "app.openscienceinfra.com");
  if (!isTauri && isDeployedWeb && !window.sessionStorage.getItem("osi:studio_open:pstash")) {
    window.sessionStorage.setItem("osi:studio_open:pstash", "1");
    void fetch("https://openscienceinfra.com/api/event", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ app: "pstash", event: "studio_open", surface: "web-studio", detail: "web" }),
      keepalive: true,
    }).catch(() => {});
  }
} catch {
  /* ignore storage/network errors */
}

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <ErrorBoundary variant="root" paneName="pStash">
        <App />
      </ErrorBoundary>
    </StrictMode>,
  );
}
