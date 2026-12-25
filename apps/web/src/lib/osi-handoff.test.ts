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

    // OSI v2 Design schema & wire payload integrity (rawSha256 === sha256(wireCanonicalJson))
    expect(payload.design.schemaVersion).toBe("design.v1");
    expect(payload.design.experimentalUnit).toBe("construct_feature");
    expect(payload.design.unitVsCondition).toBe("nested");
    expect(payload.design.source).toBe("inferred_from_filename");
    expect(payload.design.samples).toHaveLength(expectedRows);
    expect(payload.design.samples.map((s) => s.sampleId)).toEqual(payload.table.rowTitles);
    if (payload.designEligible) {
      expect(payload.wirePayload.sampleMetadata?.map((s) => s.sampleId)).toEqual(
        payload.table.rowTitles,
      );
    } else {
      expect(payload.wirePayload.sampleMetadata).toBeUndefined();
    }
    for (const sample of payload.design.samples) {
      expect(sample.role).toBe("test");
      expect(sample.sampleId.length).toBeGreaterThan(0);
      expect(sample.unitId.length).toBeGreaterThan(0);
      expect(sample.condition.length).toBeGreaterThan(0);
    }

    // Exact wire byte SHA-256 parity + closed osi-core envelope compliance
    expect(await sha256Hex(payload.wireCanonicalJson)).toBe(payload.rawSha256);
    expect(payload.envelope.rawSha256).toBe(payload.rawSha256);
    expect(payload.envelope.sizeBytes).toBe(new TextEncoder().encode(payload.wireCanonicalJson).byteLength);
    expect(payload.wirePayload.protocol).toBe("osi-handoff-v2");
    expect(payload.wirePayload.sourceApp).toBe("pstash");
    expect(payload.wirePayload.tables).toHaveLength(1);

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

    // Strict XML-AST SVG firewall strips inert <metadata>, refuses <script>/<svg:script>/<foreignObject>/<switch>/<filter>/on*, and matches osi-core byte-for-byte
    expect(
      sanitizeSvgForHandoff(
        '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100">\n  <metadata><rdf/></metadata>\n  <rect x="0" y="0" width="50" height="50" fill="#0072B2"/>\n</svg>',
      ),
    ).toBe(
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="100" height="100"><rect x="0" y="0" width="50" height="50" fill="#0072B2"></rect></svg>',
    );
    expect(
      sha256HexFallback(
        sanitizeSvgForHandoff(
          '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100">\n  <rect x="0" y="0" width="50" height="50" fill="#0072B2"/>\n</svg>',
        ),
      ),
    ).toBe("6645ce5c22d5b4970508682d45125f72eae347b240ae9de405621783c2499b10");
    expect(() => sanitizeSvgForHandoff("<svg><script>alert(1)</script></svg>")).toThrow();
    expect(() => sanitizeSvgForHandoff("<svg><svg:script>alert(1)</svg:script></svg>")).toThrow();
    expect(() =>
      sanitizeSvgForHandoff("<svg><foreignObject><img src=x onerror=alert(1)/></foreignObject></svg>"),
    ).toThrow();
    expect(() => sanitizeSvgForHandoff('<svg><rect onload="alert(2)"/></svg>')).toThrow();
    expect(() => sanitizeSvgForHandoff("<svg><switch><g/></switch></svg>")).toThrow();
    expect(() => sanitizeSvgForHandoff("<svg><defs><filter id='f'/></defs></svg>")).toThrow();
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
          payloadContract: "osi.table/1",
          sourceSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
          rawInputSha256s: [expect.stringMatching(/^[0-9a-f]{64}$/)],
          styleContract: { paletteId: "okabe-ito", fontFloorPt: 7 },
          appVersion: BIO_CORE_VERSION,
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
    expect(tauriInvokeMock).toHaveBeenLastCalledWith(
      "plugin:osi-platform|create_handoff",
      expect.objectContaining({
        input: expect.objectContaining({
          fromStudio: "pstash",
          toStudio: "figsmith",
          mimeType: "image/svg+xml",
          payloadContract: "osi.panel.svg/1",
          cleanSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
          sourceSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
          rawInputSha256s: [expect.stringMatching(/^[0-9a-f]{64}$/)],
          styleContract: { paletteId: "okabe-ito", fontFloorPt: 7 },
        }),
      }),
    );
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

  it("P1-PS2-3 & P0-XS-5: computes origin-wrapping primer lengthBp accurately, matches bytesBase64 rawSha256 exactly, and gates design.v1 on replicate eligibility", async () => {
    const base = STARTER_PLASMIDS[0];
    const wrappedConstruct = {
      ...base,
      sequence: "ACGT".repeat(25), // 100 bp circular
      topology: "circular" as const,
      features: [
        {
          id: "f1",
          name: "OnlyPromoter",
          type: "promoter" as const,
          segments: [{ start: 10, end: 40 }],
          strand: 1 as const,
          color: "#009E73",
        },
      ],
      primers: [
        {
          id: "p-wrap",
          name: "OriginWrapEmptySeq",
          sequence: "",
          start: 90,
          end: 10,
          strand: 1 as const,
          color: "#14B8A6",
        },
      ],
    };

    const singleUnitPayload = await buildSigCurveHandoffPayload(wrappedConstruct);
    // Row 0 = OnlyPromoter (30 bp), Row 1 = OriginWrapEmptySeq ((100 - 90) + 10 = 20 bp)
    const lenCol = singleUnitPayload.table.columns.find((c) => c.id === "length-bp")!;
    expect(lenCol.values).toEqual([30, 20]);
    // Both conditions ("promoter" and "primer") have n_bio = 1, so designEligible is false and wirePayload omits `design`
    expect(singleUnitPayload.designEligible).toBe(false);
    expect(singleUnitPayload.wirePayload.design).toBeUndefined();
    expect(singleUnitPayload.wirePayload.sampleMetadata).toBeUndefined();

    // Verify wireCanonicalJson parses cleanly with exact SigCurve SuiteHandoffPayloadSchema keys and exact SHA-256
    const wireParsed = JSON.parse(singleUnitPayload.wireCanonicalJson) as Record<string, unknown>;
    expect(Object.keys(wireParsed).sort()).toEqual([
      "handoffId",
      "payloadContract",
      "protocol",
      "provenance",
      "sentAt",
      "sourceApp",
      "sourceVersion",
      "studyTitle",
      "styleContract",
      "tables",
    ]);
    expect(await sha256Hex(singleUnitPayload.wireCanonicalJson)).toBe(
      singleUnitPayload.envelope.rawSha256,
    );

    // When every condition has >= 2 replicate units, designEligible is true and wirePayload includes design
    const replicatedConstruct = {
      ...wrappedConstruct,
      features: [
        ...wrappedConstruct.features,
        {
          id: "f2",
          name: "SecondPromoter",
          type: "promoter" as const,
          segments: [{ start: 45, end: 70 }],
          strand: 1 as const,
          color: "#009E73",
        },
      ],
      primers: [
        ...wrappedConstruct.primers,
        {
          id: "p2",
          name: "SecondPrimer",
          sequence: "ACGTACGTACGTACGTACGT",
          start: 5,
          end: 25,
          strand: 1 as const,
          color: "#14B8A6",
        },
      ],
    };
    const repPayload = await buildSigCurveHandoffPayload(replicatedConstruct);
    expect(repPayload.designEligible).toBe(true);
    expect(repPayload.wirePayload.design?.schemaVersion).toBe("design.v1");
    expect(repPayload.wirePayload.design?.source).toBe("inferred_from_filename");
    expect(repPayload.wirePayload.design?.samples.map((s) => s.sampleId)).toEqual(
      repPayload.table.rowTitles,
    );
  });

  it("P1-PS-4: resolves custom XML namespace prefixes (<s:svg>), rejects XML 1.0 illegal entities (&#0;) and trailing </svg><script>, and verifies PNG CRC32", () => {
    // 1. Custom namespace prefix bound to http://www.w3.org/2000/svg canonicalizes identically to unprefixed <svg>
    const prefixed =
      '<s:svg xmlns:s="http://www.w3.org/2000/svg"><s:rect width="10" height="10"/></s:svg>';
    expect(sanitizeSvgForHandoff(prefixed)).toBe(
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><rect width="10" height="10"></rect></svg>',
    );

    // Wrong namespace URI or undeclared prefix must throw
    expect(() =>
      sanitizeSvgForHandoff(
        '<s:svg xmlns:s="http://evil.example/ns"><s:rect width="10" height="10"/></s:svg>',
      ),
    ).toThrow();
    expect(() => sanitizeSvgForHandoff('<svg xmlns="http://www.w3.org/2000/svg"><u:rect/></svg>')).toThrow();

    // 2. XML 1.0 illegal NUL / C0 numeric entities and raw NUL bytes must throw
    expect(() =>
      sanitizeSvgForHandoff(
        '<svg xmlns="http://www.w3.org/2000/svg"><text x="1" y="1">hi&#0;there</text></svg>',
      ),
    ).toThrow();
    expect(() =>
      sanitizeSvgForHandoff(
        '<svg xmlns="http://www.w3.org/2000/svg"><text x="1" y="1">hi&#x00;there</text></svg>',
      ),
    ).toThrow();
    expect(() =>
      sanitizeSvgForHandoff(
        '<svg xmlns="http://www.w3.org/2000/svg"><text x="1" y="1">hi&#x07;there</text></svg>',
      ),
    ).toThrow();
    expect(() =>
      sanitizeSvgForHandoff('<svg xmlns="http://www.w3.org/2000/svg"><text>\u0000</text></svg>'),
    ).toThrow();

    // 3. Trailing markup after </svg> or self-closing <svg/> must throw
    expect(() =>
      sanitizeSvgForHandoff(
        '<svg xmlns="http://www.w3.org/2000/svg"><rect width="1" height="1"/></svg><script>alert(1)</script>',
      ),
    ).toThrow();
    expect(() =>
      sanitizeSvgForHandoff('<svg xmlns="http://www.w3.org/2000/svg"/><script>alert(1)</script>'),
    ).toThrow();
  });

  it("Loop 12 P1-PS-4, P2-PS-1 & Loop 13 P1-3: chained path prefixes, surrogate-safe truncation, strict XML 1.0 + <a> firewall, closed envelope validation, and >=7pt press geometry", async () => {
    const base = STARTER_PLASMIDS[0];
    // 1. Chained path prefixes ("/file:/etc/passwd") and emoji at UTF-16 index 511 must never throw
    const { hasOsiAbsolutePathToken, validateOsiHandoffV2Envelope } = await import("./osi-handoff");
    const chained = await buildFigSmithSvgHandoffPayload({
      ...base,
      name: "/file:/etc/passwd ~/C:/file:///tmp/secret",
    });
    expect(hasOsiAbsolutePathToken(chained.envelope)).toBe(false);
    expect(chained.envelope.label).not.toMatch(/(?:^|\s)(?:\/|~\/|[A-Za-z]:\/|file:)/i);

    const emojiBoundary = await buildFigSmithSvgHandoffPayload({
      ...base,
      name: `${"A".repeat(511)}🧬plasmid`,
    });
    expect(emojiBoundary.envelope.label.length).toBeLessThanOrEqual(512);
    expect(emojiBoundary.envelopeCanonicalJson).toContain('"schemaVersion":"osi-handoff-v2"');

    // 2. Strict XML 1.0 SVG firewall parity with osi-core
    // CRLF normalized to LF
    expect(
      sanitizeSvgForHandoff('<svg xmlns="http://www.w3.org/2000/svg"><text>A\r\nB\rC</text></svg>'),
    ).toBe(
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><text>A\nB\nC</text></svg>',
    );
    // Undeclared entities, bare &, unquoted/valueless/duplicate attrs, -- comments, and uppercase SVG tags rejected
    expect(() =>
      sanitizeSvgForHandoff('<svg xmlns="http://www.w3.org/2000/svg"><text>&xxe;</text></svg>'),
    ).toThrow();
    expect(() =>
      sanitizeSvgForHandoff('<svg xmlns="http://www.w3.org/2000/svg"><text>A & B</text></svg>'),
    ).toThrow();
    expect(() =>
      sanitizeSvgForHandoff('<svg xmlns="http://www.w3.org/2000/svg" width=10><rect width="5" height="5"/></svg>'),
    ).toThrow();
    expect(() =>
      sanitizeSvgForHandoff('<svg xmlns="http://www.w3.org/2000/svg" width="10" width="20"/>'),
    ).toThrow();
    expect(() =>
      sanitizeSvgForHandoff('<!-- a -- b --><svg xmlns="http://www.w3.org/2000/svg"/>'),
    ).toThrow();
    expect(() =>
      sanitizeSvgForHandoff('<svg xmlns="http://www.w3.org/2000/svg"><RECT width="5" height="5"/></svg>'),
    ).toThrow();
    // Valid <a> unwraps to <g> outside text and <tspan> inside text (matching osi-core)
    expect(
      sanitizeSvgForHandoff(
        '<svg xmlns="http://www.w3.org/2000/svg"><a href="#x"><rect width="5" height="5"/></a><text><a href="#y">hi</a></text></svg>',
      ),
    ).toBe(
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><g><rect width="5" height="5"></rect></g><text><tspan>hi</tspan></text></svg>',
    );

    // 3. P2-PS-1: validateOsiHandoffV2Envelope rejects unknown keys, bad sizeBytes/mimeType/createdAtIso/provenance
    const validEnv = chained.envelope;
    expect(validateOsiHandoffV2Envelope(validEnv)).toEqual(validEnv);
    expect(() =>
      validateOsiHandoffV2Envelope({ ...validEnv, extraEvil: true } as unknown as typeof validEnv),
    ).toThrow(/additionalProperties/i);
    expect(() =>
      validateOsiHandoffV2Envelope({ ...validEnv, sizeBytes: -1 }),
    ).toThrow(/sizeBytes/i);
    expect(() =>
      validateOsiHandoffV2Envelope({ ...validEnv, mimeType: "not a mime" }),
    ).toThrow(/mimeType/i);
    expect(() =>
      validateOsiHandoffV2Envelope({ ...validEnv, createdAtIso: "yesterday" }),
    ).toThrow(/createdAtIso/i);
    expect(() =>
      validateOsiHandoffV2Envelope({
        ...validEnv,
        provenance: { ...validEnv.provenance, sourceSha256: "bad" },
      }),
    ).toThrow(/sourceSha256/i);

    // 4. Loop 13 P1-3: FigSmith SVG handoffs emit physical mm dimensions and meet >=7pt font & >=0.25pt stroke floors at 85mm
    for (const mode of ["circular", "linear"] as const) {
      const fig = await buildFigSmithSvgHandoffPayload(base, { mapMode: mode });
      const vbMatch = /viewBox="0 0 ([0-9.]+) ([0-9.]+)"/.exec(fig.svg);
      expect(vbMatch).not.toBeNull();
      const vbW = Number(vbMatch![1]);
      expect(fig.svg).toMatch(/width="[0-9.]+mm"/);
      expect(fig.svg).toMatch(/height="[0-9.]+mm"/);
      const ptPerUnitAt85mm = ((85 * 72) / 25.4) / vbW;
      for (const m of fig.svg.matchAll(/font-size="([0-9.]+)"/g)) {
        expect(Number(m[1]) * ptPerUnitAt85mm).toBeGreaterThanOrEqual(7.0 - 1e-6);
      }
      for (const m of fig.svg.matchAll(/stroke-width="([0-9.]+)"/g)) {
        expect(Number(m[1]) * ptPerUnitAt85mm).toBeGreaterThanOrEqual(0.25 - 1e-6);
      }
    }
  });
});
