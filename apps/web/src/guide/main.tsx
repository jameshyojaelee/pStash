import React, { useCallback, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource/ibm-plex-sans/400.css";
import "@fontsource/ibm-plex-sans/500.css";
import "@fontsource/ibm-plex-sans/600.css";
import "@fontsource/ibm-plex-sans/700.css";
import "@fontsource/ibm-plex-mono/400.css";
import "@fontsource/ibm-plex-mono/500.css";
import "@fontsource/ibm-plex-mono/600.css";
import "./guide-standalone.css";
import { GuideBookView } from "./GuideBookView";

const THEME_KEY = "pstash.guide.theme";

function loadInitialTheme(): "dark" | "light" {
  try {
    const stored = window.localStorage.getItem(THEME_KEY);
    if (stored === "light" || stored === "dark") return stored;
    const downloadStored = window.localStorage.getItem("pstash.download.theme");
    if (downloadStored === "light" || downloadStored === "dark") return downloadStored;
  } catch {
    // ignore storage errors
  }
  return "dark";
}

function StandaloneGuideApp() {
  const [theme, setTheme] = useState<"dark" | "light">(loadInitialTheme);

  useEffect(() => {
    document.documentElement.setAttribute("data-theme", theme);
  }, [theme]);

  const toggleTheme = useCallback(() => {
    setTheme((prev) => {
      const next = prev === "dark" ? "light" : "dark";
      try {
        window.localStorage.setItem(THEME_KEY, next);
      } catch {
        // ignore storage errors
      }
      return next;
    });
  }, []);

  return (
    <GuideBookView
      mode="standalone"
      theme={theme}
      onToggleTheme={toggleTheme}
      assetBase="./"
      iconSrc="../favicon.svg"
    />
  );
}

const rootEl = document.getElementById("guide-root");
if (rootEl) {
  createRoot(rootEl).render(
    <React.StrictMode>
      <StandaloneGuideApp />
    </React.StrictMode>,
  );
}
