import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BIO_CORE_VERSION, STARTER_PLASMIDS } from "@pstash/bio-core";
import {
  OKABE_ITO_PALETTE,
  buildFigSmithSvgHandoffPayload,
  buildSigCurveHandoffPayload,
  dispatchStudioHandoff,
  sanitizeSvgForHandoff,
  sha256Hex,
  sha256HexFallback,
} from "./osi-handoff";
import {
  type OsiHostContext,
  type OsiHostPlatform,
  detectPlatform,
  isMacPlatform,
  isOsiHost,
  isOsiMobileHost,
} from "../components/common/platform";

const tauriInvokeMock = vi.fn();

vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => tauriInvokeMock(...args),
}));

function makeMockHost(platform: OsiHostPlatform, openStudio = vi.fn().mockResolvedValue(undefined)): OsiHostContext {
  return {
    schemaVersion: 1,
    hostVersion: "1.0.0",
    platform,
    studioSlug: "pstash",
    vaultRoot: "/Users/test/OSI-Vault",
    safeAreaInsets: { top: 0, right: 0, bottom: 0, left: 0 },
    applePencilConnected: false,
    returnToHub: vi.fn(),
    openStudio,
  };
}

describe("osi-handoff", () => {
  const originalWindow = globalThis.window;
  const originalDocument = globalThis.document;
  const originalNavigator = globalThis.navigator;
  const originalCreateObjectURL = URL.createObjectURL;
  const originalRevokeObjectURL = URL.revokeObjectURL;

  beforeEach(() => {
    tauriInvokeMock.mockReset();
    Object.defineProperty(globalThis, "window", {
      value: {
        localStorage: {
          getItem: () => null,
          setItem: () => {},
          removeItem: () => {},
          clear: () => {},
          key: () => null,
          length: 0,
        },
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "navigator", {
      value: { webdriver: false, userAgent: "Mozilla/5.0 (Macintosh)", platform: "MacIntel" },
      configurable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, "document", {
      value: {
        createElement: () => ({
          href: "",
          download: "",
          click: vi.fn(),
        }),
        body: {
          appendChild: vi.fn(),
          removeChild: vi.fn(),
        },
      },
      configurable: true,
      writable: true,
    });
    URL.createObjectURL = vi.fn(() => "blob:mock-handoff");
    URL.revokeObjectURL = vi.fn();
  });

  afterEach(() => {
    Object.defineProperty(globalThis, "window", { value: originalWindow, configurable: true, writable: true });
    Object.defineProperty(globalThis, "document", { value: originalDocument, configurable: true, writable: true });
    Object.defineProperty(globalThis, "navigator", { value: originalNavigator, configurable: true, writable: true });
    URL.createObjectURL = originalCreateObjectURL;
    URL.revokeObjectURL = originalRevokeObjectURL;
  });

  it("computes FIPS 180-4 SHA-256 identically in WebCrypto and pure-TS fallback", async () => {
    // Known NIST test vector for "abc"
    const expectedAbc = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    expect(sha256HexFallback("abc")).toBe(expectedAbc);
    expect(await sha256Hex("abc")).toBe(expectedAbc);

    // Multi-block string parity
    const multiBlock = "pStash-OSI-v2-".repeat(40);
    expect(await sha256Hex(multiBlock)).toBe(sha256HexFallback(multiBlock));
  });

  it("builds structured osi-handoff-v2 + sigcurve-handoff-v1 payload for a multi-feature construct", async () => {
    const puc19 = STARTER_PLASMIDS[0];
    const payload = await buildSigCurveHandoffPayload(puc19);

    expect(payload.schemaVersion).toBe("osi-handoff-v2");
    expect(payload.compatProtocol).toBe("sigcurve-handoff-v1");
    expect(payload.fromApp).toBe("pstash");
    expect(payload.toApp).toBe("sigcurve");
    expect(payload.payloadContract).toBe("osi.table/1");
    expect(payload.mimeType).toBe("application/json");
    expect(payload.appVersion).toBe(BIO_CORE_VERSION);

    const expectedRows = (puc19.features?.length ?? 0) + (puc19.primers?.length ?? 0);
    expect(expectedRows).toBeGreaterThan(1);
    expect(payload.table.title).toBe(`${puc19.name} Features & Primers`);
    expect(payload.table.yUnits).toBe("bp");
    expect(payload.table.rowTitles).toHaveLength(expectedRows);
    expect(payload.table.rowTypes).toHaveLength(expectedRows);

    // Every feature & primer name and type must be a non-empty string (never null)
    for (const title of payload.table.rowTitles) {
      expect(typeof title).toBe("string");
      expect(title.length).toBeGreaterThan(0);
    }
    for (const rowType of payload.table.rowTypes) {
      expect(typeof rowType).toBe("string");
      expect(rowType.length).toBeGreaterThan(0);
    }

    // Numeric columns: Start (bp), End (bp), Length (bp), Strand
    expect(payload.table.columns.map((c) => c.name)).toEqual([
      "Start (bp)",
      "End (bp)",
      "Length (bp)",
      "Strand",
    ]);
    for (const col of payload.table.columns) {
      expect(col.values).toHaveLength(expectedRows);
      for (const v of col.values) {
        expect(typeof v).toBe("number");
        expect(Number.isFinite(v)).toBe(true);
      }
    }

    // OSI v2 Design schema
    expect(payload.design.schemaVersion).toBe("design.v1");
    expect(payload.design.experimentalUnit).toBe("construct_feature");
    expect(payload.design.unitVsCondition).toBe("nested");
    expect(payload.design.source).toBe("inferred_from_filename");
    expect(payload.design.samples).toHaveLength(expectedRows);
    for (const sample of payload.design.samples) {
      expect(sample.role).toBe("test");
      expect(sample.sampleId.length).toBeGreaterThan(0);
      expect(sample.unitId.length).toBeGreaterThan(0);
      expect(sample.condition.length).toBeGreaterThan(0);
    }

    // Okabe-Ito style contract & 64-char hex SHA-256 digests
    expect(payload.styleContract).toEqual({
      paletteId: "okabe-ito",
      paletteColors: [...OKABE_ITO_PALETTE],
      fontFloorPt: 7,
    });
    expect(payload.rawSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(payload.provenance.sourceUri).toMatch(/^vault:\/\/Plasmids\//);
    expect(payload.provenance.sourceSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(payload.provenance.rawInputSha256s).toEqual([payload.provenance.sourceSha256]);
    expect(payload.provenance.appVersion).toBe(BIO_CORE_VERSION);
  });

  it("builds FigSmith osi.panel.svg/1 payload with SHA-256 hashes, Okabe-Ito styleContract, and clean SVG", async () => {
    const puc19 = STARTER_PLASMIDS[0];
    const payload = await buildFigSmithSvgHandoffPayload(puc19, {
      mapMode: "circular",
      widthMm: 89,
      heightMm: 89,
    });

    expect(payload.schemaVersion).toBe("osi-handoff-v2");
    expect(payload.fromApp).toBe("pstash");
    expect(payload.toApp).toBe("figsmith");
    expect(payload.payloadContract).toBe("osi.panel.svg/1");
    expect(payload.mimeType).toBe("image/svg+xml");
    expect(payload.widthMm).toBe(89);
    expect(payload.heightMm).toBe(89);
    expect(payload.rawSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(payload.cleanSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(payload.styleContract).toEqual({
      paletteId: "okabe-ito",
      paletteColors: [...OKABE_ITO_PALETTE],
      fontFloorPt: 7,
    });
    expect(payload.provenance.sourceUri).toMatch(/^vault:\/\/Plasmids\//);
    expect(payload.svg).toContain("<svg");
    expect(payload.svg).not.toMatch(/<script\b/i);
    expect(payload.svg).not.toMatch(/<switch\b/i);
    expect(payload.svg).not.toMatch(/<metadata\b/i);

    // Linear map mode
    const linearPayload = await buildFigSmithSvgHandoffPayload(puc19, { mapMode: "linear" });
    expect(linearPayload.svg).toContain("<svg");
    expect(linearPayload.widthMm).toBeGreaterThan(0);
    expect(linearPayload.heightMm).toBeGreaterThan(0);

    // Defense-in-depth sanitizer strips script/switch/metadata tags
    const dirty =
      '<svg><metadata><rdf/></metadata><script>alert(1)</script><switch><g/></switch><circle r="5"/></svg>';
    expect(sanitizeSvgForHandoff(dirty)).toBe('<svg><circle r="5"/></svg>');
  });

  it("distinguishes isOsiHost() vs isOsiMobileHost() across desktop macOS/Windows/Linux and mobile iOS/iPadOS hosts", () => {
    expect(isOsiHost()).toBe(false);
    expect(isOsiMobileHost()).toBe(false);

    (window as unknown as { __OSI_HOST__?: OsiHostContext }).__OSI_HOST__ = makeMockHost("macos");
    expect(isOsiHost()).toBe(true);
    expect(isOsiMobileHost()).toBe(false);
    expect(detectPlatform()).toBe("darwin");
    expect(isMacPlatform()).toBe(true);

    (window as unknown as { __OSI_HOST__?: OsiHostContext }).__OSI_HOST__ = makeMockHost("windows");
    expect(isOsiHost()).toBe(true);
    expect(isOsiMobileHost()).toBe(false);
    expect(detectPlatform()).toBe("win32");
    expect(isMacPlatform()).toBe(false);

    (window as unknown as { __OSI_HOST__?: OsiHostContext }).__OSI_HOST__ = makeMockHost("linux");
    expect(isOsiHost()).toBe(true);
    expect(isOsiMobileHost()).toBe(false);
    expect(detectPlatform()).toBe("linux");

    (window as unknown as { __OSI_HOST__?: OsiHostContext }).__OSI_HOST__ = makeMockHost("ios");
    expect(isOsiHost()).toBe(true);
    expect(isOsiMobileHost()).toBe(true);
    expect(detectPlatform()).toBe("ios");

    (window as unknown as { __OSI_HOST__?: OsiHostContext }).__OSI_HOST__ = makeMockHost("ipados");
    expect(isOsiHost()).toBe(true);
    expect(isOsiMobileHost()).toBe(true);
    expect(detectPlatform()).toBe("ipados");
  });

  it("dispatches via osiPlatform.createHandoff + host.openStudio when running inside OSI Desktop or Mobile host", async () => {
    const puc19 = STARTER_PLASMIDS[0];
    const openStudio = vi.fn().mockResolvedValue(undefined);
    (window as unknown as { __OSI_HOST__?: OsiHostContext }).__OSI_HOST__ = makeMockHost(
      "macos",
      openStudio,
    );
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};

    tauriInvokeMock.mockResolvedValueOnce({ handoffId: "ho-sig-123" });
    const sigRes = await dispatchStudioHandoff("sigcurve", puc19);
    expect(sigRes.status).toBe("sent");
    expect(sigRes.mode).toBe("osi-host");
    expect(sigRes.handoffId).toBe("ho-sig-123");
    expect(tauriInvokeMock).toHaveBeenCalledWith(
      "plugin:osi-platform|create_handoff",
      expect.objectContaining({
        input: expect.objectContaining({
          fromStudio: "pstash",
          toStudio: "sigcurve",
          mimeType: "application/json",
          metadata: expect.objectContaining({
            schemaVersion: "osi-handoff-v2",
            compatProtocol: "sigcurve-handoff-v1",
            payloadContract: "osi.table/1",
          }),
        }),
      }),
    );
    expect(openStudio).toHaveBeenCalledWith("sigcurve", { handoffId: "ho-sig-123" });

    tauriInvokeMock.mockResolvedValueOnce({ handoffId: "ho-fig-456" });
    const figRes = await dispatchStudioHandoff("figsmith", puc19, { mapMode: "circular" });
    expect(figRes.status).toBe("sent");
    expect(figRes.mode).toBe("osi-host");
    expect(figRes.handoffId).toBe("ho-fig-456");
    expect(openStudio).toHaveBeenCalledWith("figsmith", { handoffId: "ho-fig-456" });
  });

  it("falls back to standalone file export when window.__OSI_HOST__ is absent", async () => {
    const puc19 = STARTER_PLASMIDS[0];
    const sigRes = await dispatchStudioHandoff("sigcurve", puc19);
    expect(sigRes.status).toBe("saved");
    expect(sigRes.mode).toBe("standalone-export");
    expect(sigRes.filename).toMatch(/\.osi-handoff\.json$/);
    expect(sigRes.rawSha256).toMatch(/^[0-9a-f]{64}$/);

    const figRes = await dispatchStudioHandoff("figsmith", puc19);
    expect(figRes.status).toBe("saved");
    expect(figRes.mode).toBe("standalone-export");
    expect(figRes.filename).toMatch(/\.svg$/);
    expect(figRes.cleanSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(figRes.note).toContain("osi.panel.svg/1");
  });
});
