import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  EXPORT_PREFS_KEY,
  bytesToBase64,
  decodeDataUrl,
  getExportPrefs,
  inferFileType,
  resetExportPrefsCacheForTests,
  saveDataUrlFile,
  saveExportFile,
  setAskExportDestination,
} from "./file-export";

const tauriInvokeMock = vi.fn();

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => tauriInvokeMock(...args),
}));

function makeMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => {
      map.set(k, v);
    },
    removeItem: (k: string) => {
      map.delete(k);
    },
    clear: () => map.clear(),
    key: (i: number) => Array.from(map.keys())[i] ?? null,
    get length() {
      return map.size;
    },
  } as Storage;
}

describe("file-export", () => {
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  const originalNavigator = globalThis.navigator;
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;

  beforeEach(() => {
    vi.useFakeTimers();
    tauriInvokeMock.mockReset();
    const storage = makeMemoryStorage();
    Object.defineProperty(globalThis, "window", {
      value: {
        localStorage: storage,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "navigator", {
      value: { webdriver: false },
      configurable: true,
      writable: true,
    });
    const clicked: HTMLAnchorElement[] = [];
    Object.defineProperty(globalThis, "document", {
      value: {
        createElement: () => {
          const el = {
            href: "",
            download: "",
            click: vi.fn(() => clicked.push(el as unknown as HTMLAnchorElement)),
          };
          return el;
        },
        body: {
          appendChild: vi.fn(),
          removeChild: vi.fn(),
        },
        __clicked: clicked,
      },
      configurable: true,
      writable: true,
    });
    URL.createObjectURL = vi.fn(() => "blob:mock-url");
    URL.revokeObjectURL = vi.fn();
    resetExportPrefsCacheForTests();
  });

  afterEach(() => {
    vi.runOnlyPendingTimers();
    vi.useRealTimers();
    Object.defineProperty(globalThis, "window", { value: originalWindow, configurable: true, writable: true });
    Object.defineProperty(globalThis, "document", { value: originalDocument, configurable: true, writable: true });
    Object.defineProperty(globalThis, "navigator", { value: originalNavigator, configurable: true, writable: true });
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
  });

  it("infers MIME type, filter label, and extensions across common pStash formats", () => {
    expect(inferFileType("pUC19.png")).toEqual({
      mimeType: "image/png",
      filterName: "PNG Image",
      extensions: ["png"],
    });
    expect(inferFileType("gel.svg")).toEqual({
      mimeType: "image/svg+xml;charset=utf-8",
      filterName: "SVG Vector Graphic",
      extensions: ["svg"],
    });
    expect(inferFileType("construct.pstash.json")).toMatchObject({
      mimeType: "application/json;charset=utf-8",
      extensions: ["json"],
    });
    expect(inferFileType("backup.lims.json")).toMatchObject({
      filterName: "pStash LIMS Snapshot",
      extensions: ["json"],
    });
    expect(inferFileType("orders.zip")).toMatchObject({
      mimeType: "application/zip",
      extensions: ["zip"],
    });
    expect(inferFileType("primer_sheet.csv")).toMatchObject({
      mimeType: "text/csv;charset=utf-8",
      extensions: ["csv"],
    });
  });

  it("round-trips bytesToBase64 and decodeDataUrl for binary and text data URLs", () => {
    const raw = new Uint8Array(20_000);
    for (let i = 0; i < raw.length; i++) raw[i] = i % 256;
    const b64 = bytesToBase64(raw);
    const decoded = decodeDataUrl(`data:image/png;base64,${b64}`);
    expect(decoded.mimeType).toBe("image/png");
    expect(decoded.bytes).toEqual(raw);

    const svgDecoded = decodeDataUrl("data:image/svg+xml;charset=utf-8,%3Csvg%2F%3E");
    expect(svgDecoded.mimeType).toBe("image/svg+xml;charset=utf-8");
    expect(new TextDecoder().decode(svgDecoded.bytes)).toBe("<svg/>");
  });

  it("uses Tauri export_save_file, remembers lastDirectory, and respects cancel/default folder", async () => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};

    tauriInvokeMock.mockResolvedValueOnce({
      saved: true,
      cancelled: false,
      path: "/Users/me/Plots/pUC19.svg",
      directory: "/Users/me/Plots",
    });

    const textRes = await saveExportFile({
      filename: "pUC19.svg",
      content: "<svg/>",
      mimeType: "image/svg+xml;charset=utf-8",
    });
    expect(textRes).toEqual({
      status: "saved",
      method: "tauri-dialog",
      path: "/Users/me/Plots/pUC19.svg",
      directory: "/Users/me/Plots",
    });
    expect(tauriInvokeMock).toHaveBeenCalledWith(
      "export_save_file",
      expect.objectContaining({
        defaultFilename: "pUC19.svg",
        contentText: "<svg/>",
        contentBase64: null,
        extensions: ["svg"],
        saveToDefaultDir: false,
      }),
    );
    expect(getExportPrefs().lastDirectory).toBe("/Users/me/Plots");

    // Cancel returns cancelled without browser fallback.
    tauriInvokeMock.mockResolvedValueOnce({
      saved: false,
      cancelled: true,
      path: null,
      directory: null,
    });
    const cancelRes = await saveDataUrlFile("data:image/png;base64,iVBORw==", "map.png");
    expect(cancelRes).toEqual({ status: "cancelled", method: "tauri-dialog" });
    expect((document as unknown as { __clicked: unknown[] }).__clicked.length).toBe(0);

    // Default folder mode sends saveToDefaultDir: true when askDestination is false.
    window.localStorage.setItem(
      EXPORT_PREFS_KEY,
      JSON.stringify({
        askDestination: false,
        defaultDirectory: "/Users/me/DefaultExports",
        lastDirectory: "/Users/me/Plots",
      }),
    );
    resetExportPrefsCacheForTests();
    tauriInvokeMock.mockResolvedValueOnce({
      saved: true,
      cancelled: false,
      path: "/Users/me/DefaultExports/map.png",
      directory: "/Users/me/DefaultExports",
    });
    const defaultRes = await saveExportFile({
      filename: "map.png",
      content: new Uint8Array([1, 2, 3]),
      mimeType: "image/png",
    });
    expect(defaultRes.method).toBe("tauri-default-dir");
    expect(tauriInvokeMock).toHaveBeenLastCalledWith(
      "export_save_file",
      expect.objectContaining({
        contentText: null,
        contentBase64: "AQID",
        saveToDefaultDir: true,
      }),
    );
  });

  it("uses showSaveFilePicker with stripped MIME parameters, handles AbortError, and falls back on SecurityError", async () => {
    const write = vi.fn().mockResolvedValue(undefined);
    const close = vi.fn().mockResolvedValue(undefined);
    const showSaveFilePicker = vi.fn().mockResolvedValue({
      createWritable: vi.fn().mockResolvedValue({ write, close }),
    });
    (window as unknown as { showSaveFilePicker: unknown }).showSaveFilePicker = showSaveFilePicker;

    const okRes = await saveExportFile({
      filename: "notes.md",
      content: "# Hello",
      mimeType: "text/markdown;charset=utf-8",
    });
    expect(okRes).toEqual({ status: "saved", method: "fs-access" });
    expect(showSaveFilePicker).toHaveBeenCalledWith({
      id: "pstash-export",
      suggestedName: "notes.md",
      types: [
        {
          description: "Markdown Document",
          accept: { "text/markdown": [".md"] },
        },
      ],
    });
    expect(write).toHaveBeenCalledWith("# Hello");
    expect(close).toHaveBeenCalled();

    // AbortError must return cancelled without falling back to <a download>.
    showSaveFilePicker.mockRejectedValueOnce(Object.assign(new Error("aborted"), { name: "AbortError" }));
    const abortRes = await saveExportFile({ filename: "notes.md", content: "# Hello" });
    expect(abortRes).toEqual({ status: "cancelled", method: "fs-access" });
    expect((document as unknown as { __clicked: unknown[] }).__clicked.length).toBe(0);

    // SecurityError falls back gracefully to <a download>.
    showSaveFilePicker.mockRejectedValueOnce(Object.assign(new Error("blocked"), { name: "SecurityError" }));
    const fallbackRes = await saveExportFile({ filename: "notes.md", content: "# Hello" });
    expect(fallbackRes).toEqual({ status: "saved", method: "browser-download" });
    expect((document as unknown as { __clicked: unknown[] }).__clicked.length).toBe(1);
    expect(URL.revokeObjectURL).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:mock-url");
  });

  it("skips showSaveFilePicker when webdriver is active or askDestination is disabled", async () => {
    const showSaveFilePicker = vi.fn();
    (window as unknown as { showSaveFilePicker: unknown }).showSaveFilePicker = showSaveFilePicker;

    Object.defineProperty(globalThis, "navigator", {
      value: { webdriver: true },
      configurable: true,
      writable: true,
    });
    const resAuto = await saveExportFile({ filename: "plot.svg", content: "<svg/>" });
    expect(resAuto).toEqual({ status: "saved", method: "browser-download" });
    expect(showSaveFilePicker).not.toHaveBeenCalled();

    Object.defineProperty(globalThis, "navigator", {
      value: { webdriver: false },
      configurable: true,
      writable: true,
    });
    setAskExportDestination(false);
    const resOff = await saveExportFile({ filename: "plot.svg", content: "<svg/>" });
    expect(resOff).toEqual({ status: "saved", method: "browser-download" });
    expect(showSaveFilePicker).not.toHaveBeenCalled();
  });
});
