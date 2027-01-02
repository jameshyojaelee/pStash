import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  STARTER_PLASMIDS,
  simulateAgaroseGel,
  simulateDigest,
  type DigestFragment,
} from "@pstash/bio-core";
import { DEFAULT_LADDER_ID, getDnaLadder } from "@pstash/bio-data";
import {
  DEFAULT_OSI_MAX_AGE_MS,
  DEFAULT_OSI_MAX_FUTURE_SKEW_MS,
  DEFAULT_PIXELOLOGY_OSI_WS_URL,
  DEFAULT_PSTASH_OSI_WS_URL,
  OSI_LIVE_V2_PORTS,
  OSI_LIVE_V2_PROTOCOL,
  OsiLiveError,
  OsiReplayGuard,
  assertLoopbackOsiUrl,
  buildPStashExpectedDigestV2,
  canonicalJson,
  hmacSha256BytesSync,
  ingestPixelogyGelVerification,
  isLoopbackOsiUrl,
  osiSha256Hex,
  sendExpectedDigestToPixelogy,
  signOsiEnvelope,
  verifyInboundPixelogyGelEnvelope,
  verifyOsiEnvelope,
  type PixelogyGelVerificationV2,
} from "./osi-live-v2";
import {
  buildPixelogyExpectedDigestPayload,
  dispatchPixelogyExpectedDigest,
} from "./osi-handoff";
import { useWorkbenchStore } from "../store/workbench-store";

const TEST_SECRET = "pixelogy-pstash-shared-secret-2027";
const RAW_GEL_SHA256 =
  "a7b8c9d0e1f2031425364758697a8b9c0d1e2f30415263748596a7b8c9d0e1f2";

function makeVerifiedThumb() {
  const fakePngBytes = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4,
  ]);
  const dataBase64 = Buffer.from(fakePngBytes).toString("base64");
  const sha256 = osiSha256Hex(fakePngBytes);
  return {
    mimeType: "image/png" as const,
    widthPx: 320,
    heightPx: 180,
    sha256,
    dataBase64,
  };
}

function makeVerificationFixture(params: {
  assayId?: string;
  lanes: PixelogyGelVerificationV2["lanes"];
  overallVerdict?: PixelogyGelVerificationV2["overallVerdict"];
  thumbnail?: PixelogyGelVerificationV2["thumbnail"];
}): PixelogyGelVerificationV2 {
  const overall =
    params.overallVerdict ??
    (params.lanes.some((l) => l.verdict === "FAIL")
      ? "FAIL"
      : params.lanes.some((l) => l.verdict === "PARTIAL_DIGEST")
        ? "PARTIAL_DIGEST"
        : "PASS");
  return {
    kind: "pixelogy.gel_verification.v2",
    assayId: params.assayId ?? "assay_clone_verify_2027_01",
    rawGelSha256: RAW_GEL_SHA256,
    calibrationR2: 0.9987,
    overallVerdict: overall,
    verifiedAtIso: "2027-01-01T12:00:00.000Z",
    lanes: params.lanes,
    thumbnail: params.thumbnail ?? makeVerifiedThumb(),
  };
}

describe("osi-live-v2 protocol codec, crypto & loopback enforcement", () => {
  it("matches Pixelogy canonical port mapping (pStash :47821, Pixelogy :47851) and protocol literal", () => {
    expect(OSI_LIVE_V2_PROTOCOL).toBe("osi-live-v2");
    expect(OSI_LIVE_V2_PORTS.pstash).toBe(47821);
    expect(OSI_LIVE_V2_PORTS.pixelogy).toBe(47851);
    expect(DEFAULT_PSTASH_OSI_WS_URL).toBe("ws://127.0.0.1:47821");
    expect(DEFAULT_PIXELOLOGY_OSI_WS_URL).toBe("ws://127.0.0.1:47851");
  });

  it("enforces strict loopback-only URLs (127.0.0.1, localhost, [::1]) and rejects bypasses", () => {
    expect(isLoopbackOsiUrl("ws://127.0.0.1:47851")).toBe(true);
    expect(isLoopbackOsiUrl("ws://localhost:47821/osi-live-v2")).toBe(true);
    expect(isLoopbackOsiUrl("wss://[::1]:47851")).toBe(true);
    expect(isLoopbackOsiUrl("http://127.0.0.1:47851/health")).toBe(true);

    const forbidden = [
      "ws://192.168.1.25:47851",
      "ws://10.0.0.1:47851",
      "ws://evil.example:47851",
      "ws://localhost.evil.example:47851",
      "ws://0177.0.0.1:47851",
      "ws://2130706433:47851",
      "ws://127.1:47851",
      "ws://localhost.:47851",
      "ws://[::ffff:127.0.0.1]:47851",
      "ws://user:pass@127.0.0.1:47851",
      "ws://127.0.0.1:0",
      "ftp://127.0.0.1:47851",
      "ws://127.0.0.1:47851\r\nInjected: 1",
    ];
    for (const url of forbidden) {
      expect(isLoopbackOsiUrl(url)).toBe(false);
      expect(() => assertLoopbackOsiUrl(url)).toThrowError(OsiLiveError);
      try {
        assertLoopbackOsiUrl(url);
      } catch (err) {
        expect((err as OsiLiveError).code).toBe("OSI_NON_LOOPBACK_HOST");
      }
    }
  });

  it("matches RFC 4231 HMAC-SHA256 vector and RFC 8785 canonical JSON key ordering", () => {
    const mac = hmacSha256BytesSync(
      new TextEncoder().encode("Jefe"),
      new TextEncoder().encode("what do ya want for nothing?"),
    );
    const hex = Array.from(mac)
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    expect(hex).toBe(
      "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843",
    );

    expect(canonicalJson({ z: 1, a: -0, m: [true, null, "ok", 3.5] })).toBe(
      '{"a":0,"m":[true,null,"ok",3.5],"z":1}',
    );
  });

  it("signs & verifies osi-live-v2 envelopes and rejects tampering, replay, expiry, skew, weak secrets, and non-loopback origins", async () => {
    const nowIso = "2027-01-01T12:00:00.000Z";
    const nowMs = Date.parse(nowIso);
    const payload = buildPStashExpectedDigestV2({
      construct: STARTER_PLASMIDS[0],
      assayId: "assay_sig_test_01",
      lanes: [
        {
          assayKind: "restriction_digest",
          enzymes: ["EcoRI", "HindIII"],
          label: "EcoRI+HindIII",
        },
      ],
    });

    // Weak secret rejected
    await expect(
      signOsiEnvelope(
        { sourceApp: "pstash", targetApp: "pixelogy", payload },
        "too-short",
      ),
    ).rejects.toMatchObject({ code: "OSI_WEAK_SECRET" });

    // Reflection attack rejected
    await expect(
      signOsiEnvelope(
        { sourceApp: "pstash", targetApp: "pstash", payload },
        TEST_SECRET,
      ),
    ).rejects.toMatchObject({ code: "OSI_APP_MISMATCH" });

    const signed = await signOsiEnvelope(
      {
        sourceApp: "pstash",
        targetApp: "pixelogy",
        payload,
        sentAtIso: nowIso,
        nonce: "nonce_valid_1234567890abcd",
      },
      TEST_SECRET,
    );

    // Cross-check WebCrypto signature equals pure-TS RFC 2104 signature
    const unsigned = {
      protocol: signed.protocol,
      envelopeId: signed.envelopeId,
      sourceApp: signed.sourceApp,
      targetApp: signed.targetApp,
      messageType: signed.messageType,
      sentAtIso: signed.sentAtIso,
      nonce: signed.nonce,
      payload: signed.payload,
    };
    const syncMacHex = Array.from(
      hmacSha256BytesSync(
        new TextEncoder().encode(TEST_SECRET),
        new TextEncoder().encode(`osi-live-v2\n${canonicalJson(unsigned)}`),
      ),
    )
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    expect(signed.hmacSha256).toBe(syncMacHex);

    const replayGuard = new OsiReplayGuard();

    // Tampered payload rejected BEFORE recording nonce (does not poison replay cache)
    const tampered = {
      ...signed,
      payload: { ...signed.payload, tolerancePct: 49 },
    };
    await expect(
      verifyOsiEnvelope(tampered, TEST_SECRET, { replayGuard, nowMs }),
    ).rejects.toMatchObject({ code: "OSI_INVALID_SIGNATURE" });
    expect(replayGuard.size).toBe(0);

    // Wrong secret rejected
    await expect(
      verifyOsiEnvelope(signed, "different-valid-secret-key-9999", {
        replayGuard,
        nowMs,
      }),
    ).rejects.toMatchObject({ code: "OSI_INVALID_SIGNATURE" });

    // Non-loopback origin rejected
    await expect(
      verifyOsiEnvelope(signed, TEST_SECRET, {
        replayGuard,
        nowMs,
        originUrl: "ws://192.168.1.100:47851",
      }),
    ).rejects.toMatchObject({ code: "OSI_NON_LOOPBACK_HOST" });

    // Expired timestamp (> 5 min) rejected
    await expect(
      verifyOsiEnvelope(signed, TEST_SECRET, {
        replayGuard,
        nowMs: nowMs + DEFAULT_OSI_MAX_AGE_MS + 1,
      }),
    ).rejects.toMatchObject({ code: "OSI_EXPIRED_ENVELOPE" });

    // Future timestamp (> 30s skew) rejected
    await expect(
      verifyOsiEnvelope(signed, TEST_SECRET, {
        replayGuard,
        nowMs: nowMs - DEFAULT_OSI_MAX_FUTURE_SKEW_MS - 1,
      }),
    ).rejects.toMatchObject({ code: "OSI_FUTURE_TIMESTAMP" });

    // Valid verify succeeds & records nonce
    const verified = await verifyOsiEnvelope(signed, TEST_SECRET, {
      replayGuard,
      nowMs: nowMs + 1000,
      expectedSourceApp: "pstash",
      expectedTargetApp: "pixelogy",
      originUrl: "ws://127.0.0.1:47851",
    });
    expect(verified.valid).toBe(true);
    expect(verified.envelope.payload.kind).toBe("pstash.expected_digest.v2");
    expect(replayGuard.size).toBe(1);

    // Replay of same signed envelope fails with OSI_REPLAY_DETECTED
    await expect(
      verifyOsiEnvelope(signed, TEST_SECRET, {
        replayGuard,
        nowMs: nowMs + 2000,
      }),
    ).rejects.toMatchObject({ code: "OSI_REPLAY_DETECTED" });
  });
});

describe("Outbound PStashExpectedDigestV2 construction & Pixelogy :47851 dispatch", () => {
  it("constructs PStashExpectedDigestV2 from simulated restriction digest bands, uncut control, and DNA ladder spec", () => {
    const puc19 = STARTER_PLASMIDS[0];
    const ecoriHindiiiFrags: DigestFragment[] = simulateDigest(puc19, [
      "EcoRI",
      "HindIII",
    ]);
    const pvuiiFrags: DigestFragment[] = simulateDigest(puc19, ["PvuII"]);

    const simulation = simulateAgaroseGel(
      [
        { id: "lane-uncut", label: "Uncut", kind: "undigested", construct: puc19 },
        {
          id: "lane-ecori-hindiii",
          label: "EcoRI+HindIII",
          kind: "digest",
          construct: puc19,
          enzymes: ["EcoRI", "HindIII"],
          fragments: ecoriHindiiiFrags,
        },
        {
          id: "lane-pvuii",
          label: "PvuII",
          kind: "digest",
          construct: puc19,
          enzymes: ["PvuII"],
          fragments: pvuiiFrags,
        },
      ],
      { agarosePercent: 1.2, ladderId: DEFAULT_LADDER_ID, includeLadder: true },
    );

    const payload = buildPixelogyExpectedDigestPayload({
      construct: puc19,
      simulation,
      fragmentsByLane: {
        "lane-ecori-hindiii": ecoriHindiiiFrags,
        "lane-pvuii": pvuiiFrags,
      },
      gelPercentAgarose: 1.2,
      ladderId: DEFAULT_LADDER_ID,
      tolerancePct: 5.5,
      minPeakSnr: 4.0,
    });

    expect(payload.kind).toBe("pstash.expected_digest.v2");
    expect(payload.gelPercentAgarose).toBe(1.2);
    expect(payload.tolerancePct).toBe(5.5);
    expect(payload.minPeakSnr).toBe(4.0);
    expect(payload.lanes).toHaveLength(4);

    // Lane 1: Ladder spec with exact commercial band sizes
    const ladder = getDnaLadder(DEFAULT_LADDER_ID)!;
    expect(payload.lanes[0]).toMatchObject({
      laneIndex: 1,
      constructId: ladder.id,
      constructName: ladder.name,
      assayKind: "ladder",
      isUncutControl: false,
    });
    expect(payload.lanes[0].expectedFragmentsBp).toEqual(
      ladder.bands.map((b) => b.sizeBp).sort((a, b) => b - a),
    );

    // Lane 2: Uncut plasmid control
    expect(payload.lanes[1]).toMatchObject({
      laneIndex: 2,
      constructId: puc19.id,
      assayKind: "uncut_control",
      expectedFragmentsBp: [],
      expectedTotalSizeBp: puc19.sequence.length,
      isUncutControl: true,
    });

    // Lane 3: EcoRI+HindIII digest fragments sorted descending
    expect(payload.lanes[2]).toMatchObject({
      laneIndex: 3,
      constructId: puc19.id,
      assayKind: "restriction_digest",
      enzymes: ["EcoRI", "HindIII"],
      expectedTotalSizeBp: puc19.sequence.length,
      isUncutControl: false,
    });
    expect(payload.lanes[2].expectedFragmentsBp).toEqual(
      ecoriHindiiiFrags.map((f) => f.length).sort((a, b) => b - a),
    );

    // Lane 4: PvuII digest fragments
    expect(payload.lanes[3].enzymes).toEqual(["PvuII"]);
    expect(payload.lanes[3].expectedFragmentsBp).toEqual(
      pvuiiFrags.map((f) => f.length).sort((a, b) => b - a),
    );
  });

  it("supports colony PCR amplicon lanes and NTC negative controls alongside digests", () => {
    const pet28 = STARTER_PLASMIDS[0];
    const digest = buildPStashExpectedDigestV2({
      construct: pet28,
      tolerancePct: 6,
      lanes: [
        {
          assayKind: "colony_pcr",
          constructId: "clone-pcr-1",
          constructName: "Colony PCR Clone 1",
          expectedFragmentsBp: [1150],
        },
        {
          assayKind: "negative_control",
          constructId: "water-ntc",
          constructName: "Water NTC",
        },
      ],
    });

    expect(digest.lanes.map((l) => l.assayKind)).toEqual([
      "ladder",
      "colony_pcr",
      "negative_control",
    ]);
    expect(digest.lanes[1].expectedFragmentsBp).toEqual([1150]);
    expect(digest.lanes[2].expectedFragmentsBp).toEqual([]);
  });

  it("dispatches signed PStashExpectedDigestV2 over loopback :47851 and rejects non-loopback targets", async () => {
    const puc19 = STARTER_PLASMIDS[0];
    const digest = buildPStashExpectedDigestV2({
      construct: puc19,
      lanes: [{ assayKind: "restriction_digest", enzymes: ["PvuII"] }],
    });

    // Reject external non-loopback host before touching WebSocket
    await expect(
      sendExpectedDigestToPixelogy(digest, TEST_SECRET, {
        targetWsUrl: "ws://attacker.example:47851",
      }),
    ).rejects.toMatchObject({ code: "OSI_NON_LOOPBACK_HOST" });

    // Deliver over mock loopback WebSocket and verify peer receives valid signed envelope + ack completes delivery
    const sentFrames: string[] = [];
    const mockFactory = vi.fn((url: string) => {
      expect(url).toBe("ws://127.0.0.1:47851");
      const sock = {
        readyState: 1,
        onopen: null as ((ev: Event) => void) | null,
        onmessage: null as ((ev: MessageEvent) => void) | null,
        onerror: null as ((ev: Event) => void) | null,
        onclose: null as ((ev: CloseEvent) => void) | null,
        send: (data: string | ArrayBufferLike | Blob | ArrayBufferView) => {
          const text = String(data);
          sentFrames.push(text);
          const env = JSON.parse(text) as { envelopeId: string; messageType: string };
          queueMicrotask(() => {
            sock.onmessage?.({
              data: JSON.stringify({
                protocol: "osi-live-v2",
                kind: "osi.ack.v2",
                ok: true,
                envelopeId: env.envelopeId,
                messageType: env.messageType,
                receivedAtMs: Date.now(),
              }),
            } as MessageEvent);
          });
        },
        close: vi.fn(),
      };
      queueMicrotask(() => sock.onopen?.(new Event("open")));
      return sock as unknown as WebSocket;
    });

    const result = await dispatchPixelogyExpectedDigest(
      {
        construct: puc19,
        lanes: [{ assayKind: "restriction_digest", enzymes: ["PvuII"] }],
      },
      {
        hmacSecret: TEST_SECRET,
        webSocketFactory: mockFactory,
      },
    );

    expect(result.status).toBe("sent");
    expect(result.mode).toBe("osi-live-v2");
    expect(result.targetApp).toBe("pixelogy");
    expect(result.targetWsUrl).toBe("ws://127.0.0.1:47851");
    expect(sentFrames).toHaveLength(1);

    const parsedWire = JSON.parse(sentFrames[0]);
    const verified = await verifyOsiEnvelope(parsedWire, TEST_SECRET, {
      expectedSourceApp: "pstash",
      expectedTargetApp: "pixelogy",
    });
    expect(verified.valid).toBe(true);
    expect(verified.envelope.messageType).toBe("pstash.expected_digest.v2");
  });
});

describe("Inbound PixelogyGelVerificationV2 PASS / PARTIAL_DIGEST / FAIL ingestion", () => {
  beforeEach(() => {
    useWorkbenchStore.getState().resetStarterVault();
  });

  afterEach(() => {
    useWorkbenchStore.getState().resetStarterVault();
  });

  it("ingests PASS, PARTIAL_DIGEST, and FAIL verdicts onto matching construct records with verified thumbnail & residual metrics", async () => {
    const storeConstructs = useWorkbenchStore.getState().constructs;
    const [cPass, cPartial, cFail] = storeConstructs;
    expect(cPass).toBeDefined();
    expect(cPartial).toBeDefined();
    expect(cFail).toBeDefined();

    const verification = makeVerificationFixture({
      lanes: [
        {
          laneIndex: 1,
          constructId: "neb_1kb_plus",
          constructName: "NEB 1 kb Plus DNA Ladder",
          assayKind: "ladder",
          verdict: "PASS",
          reason: "Ladder calibrated with 12 bands.",
          expectedFragmentsBp: [10000, 5000, 3000, 1000, 500],
          observedFragmentsBp: [10010, 4995, 3002, 1001, 498],
          matchedBands: [],
          partialDigestBands: [],
          missingFragmentsBp: [],
          unexpectedFragmentsBp: [],
          maxAbsResidualBp: 0,
          meanAbsResidualBp: 0,
          maxAbsErrorPct: 0,
          uncutControlDetected: false,
        },
        {
          laneIndex: 2,
          constructId: cPass.id,
          constructName: cPass.name,
          assayKind: "restriction_digest",
          verdict: "PASS",
          reason: "All 2 expected fragments matched within ±6% (max residual 12.0 bp).",
          expectedFragmentsBp: [4680, 720],
          observedFragmentsBp: [4692, 712],
          matchedBands: [
            { expectedBp: 4680, observedBp: 4692, residualBp: 12, errorPct: 0.26 },
            { expectedBp: 720, observedBp: 712, residualBp: -8, errorPct: -1.11 },
          ],
          partialDigestBands: [],
          missingFragmentsBp: [],
          unexpectedFragmentsBp: [],
          maxAbsResidualBp: 12,
          meanAbsResidualBp: 10,
          maxAbsErrorPct: 1.11,
          uncutControlDetected: false,
        },
        {
          laneIndex: 3,
          constructId: cPartial.id,
          constructName: cPartial.name,
          assayKind: "restriction_digest",
          verdict: "PARTIAL_DIGEST",
          reason: "Incomplete digest detected: 2698 bp ≈ 2364+322 bp.",
          expectedFragmentsBp: [2364, 322],
          observedFragmentsBp: [2698, 2360, 325],
          matchedBands: [
            { expectedBp: 2364, observedBp: 2360, residualBp: -4, errorPct: -0.17 },
            { expectedBp: 322, observedBp: 325, residualBp: 3, errorPct: 0.93 },
          ],
          partialDigestBands: [
            {
              observedBp: 2698,
              constituentFragmentsBp: [2364, 322],
              expectedSumBp: 2686,
              residualBp: 12,
              errorPct: 0.45,
            },
          ],
          missingFragmentsBp: [],
          unexpectedFragmentsBp: [],
          maxAbsResidualBp: 12,
          meanAbsResidualBp: 6.33,
          maxAbsErrorPct: 0.93,
          uncutControlDetected: true,
        },
        {
          laneIndex: 4,
          constructId: cFail.id,
          constructName: cFail.name,
          assayKind: "restriction_digest",
          verdict: "FAIL",
          reason: "Digest verification failed: missing 4680, 720 bp; unexpected 3200, 1850 bp.",
          expectedFragmentsBp: [4680, 720],
          observedFragmentsBp: [3200, 1850],
          matchedBands: [],
          partialDigestBands: [],
          missingFragmentsBp: [4680, 720],
          unexpectedFragmentsBp: [3200, 1850],
          maxAbsResidualBp: 0,
          meanAbsResidualBp: 0,
          maxAbsErrorPct: 0,
          uncutControlDetected: false,
        },
      ],
    });

    // Sign as Pixelogy -> pStash and verify inbound envelope first
    const env = await signOsiEnvelope(
      {
        sourceApp: "pixelogy",
        targetApp: "pstash",
        payload: verification,
      },
      TEST_SECRET,
    );
    const replayGuard = new OsiReplayGuard();
    const verified = await verifyInboundPixelogyGelEnvelope(env, TEST_SECRET, {
      replayGuard,
      originUrl: "ws://127.0.0.1:47821",
    });
    expect(verified.valid).toBe(true);

    // Apply via workbench store
    const ingestResult = useWorkbenchStore
      .getState()
      .handleOsiLiveEnvelope(verified.envelope);
    expect(ingestResult).not.toBeNull();
    expect(ingestResult!.overallVerdict).toBe("FAIL");
    expect(ingestResult!.matchedConstructIds.sort()).toEqual(
      [cPass.id, cPartial.id, cFail.id].sort(),
    );
    expect(ingestResult!.unmatchedConstructIds).toEqual([]);

    const state = useWorkbenchStore.getState();

    // Verify PASS construct record + badge
    const passRec = state.gelVerifications[cPass.id];
    const passConstruct = state.constructs.find((c) => c.id === cPass.id)!;
    expect(passRec.verdict).toBe("PASS");
    expect(passRec.rawGelSha256).toBe(RAW_GEL_SHA256);
    expect(passRec.maxAbsResidualBp).toBe(12);
    expect(passRec.meanAbsResidualBp).toBe(10);
    expect(passRec.thumbnailDataUrl).toMatch(/^data:image\/png;base64,/);
    expect(passConstruct.metadata.gelVerification?.verdict).toBe("PASS");
    expect(passConstruct.metadata.tags).toContain("gel:pass");

    // Verify PARTIAL_DIGEST construct record + badge
    const partialRec = state.gelVerifications[cPartial.id];
    const partialConstruct = state.constructs.find((c) => c.id === cPartial.id)!;
    expect(partialRec.verdict).toBe("PARTIAL_DIGEST");
    expect(partialRec.lanes[0].partialDigestBands).toHaveLength(1);
    expect(partialRec.lanes[0].uncutControlDetected).toBe(true);
    expect(partialConstruct.metadata.gelVerification?.verdict).toBe("PARTIAL_DIGEST");
    expect(partialConstruct.metadata.tags).toContain("gel:partial_digest");

    // Verify FAIL construct record + badge
    const failRec = state.gelVerifications[cFail.id];
    const failConstruct = state.constructs.find((c) => c.id === cFail.id)!;
    expect(failRec.verdict).toBe("FAIL");
    expect(failRec.lanes[0].missingFragmentsBp).toEqual([4680, 720]);
    expect(failRec.lanes[0].unexpectedFragmentsBp).toEqual([3200, 1850]);
    expect(failConstruct.metadata.gelVerification?.verdict).toBe("FAIL");
    expect(failConstruct.metadata.tags).toContain("gel:fail");

    // Duplicate envelopeId is safely deduplicated by store
    expect(
      useWorkbenchStore.getState().handleOsiLiveEnvelope(verified.envelope),
    ).toBeNull();

    // Clear gel verification cleanly removes record & gel:* badge tag
    useWorkbenchStore.getState().clearGelVerification(cPass.id);
    expect(useWorkbenchStore.getState().gelVerifications[cPass.id]).toBeUndefined();
    const clearedConstruct = useWorkbenchStore
      .getState()
      .constructs.find((c) => c.id === cPass.id)!;
    expect(clearedConstruct.metadata.gelVerification).toBeUndefined();
    expect(clearedConstruct.metadata.tags).not.toContain("gel:pass");
  });

  it("rejects tampered thumbnail SHA-256 digests with OSI_THUMBNAIL_DIGEST_MISMATCH", () => {
    const puc19 = STARTER_PLASMIDS[0];
    const badThumb = {
      ...makeVerifiedThumb(),
      sha256: "0000000000000000000000000000000000000000000000000000000000000000",
    };
    const tampered = makeVerificationFixture({
      thumbnail: badThumb,
      lanes: [
        {
          laneIndex: 1,
          constructId: puc19.id,
          constructName: puc19.name,
          assayKind: "restriction_digest",
          verdict: "PASS",
          reason: "All bands matched.",
          expectedFragmentsBp: [2686],
          observedFragmentsBp: [2686],
          matchedBands: [
            { expectedBp: 2686, observedBp: 2686, residualBp: 0, errorPct: 0 },
          ],
          partialDigestBands: [],
          missingFragmentsBp: [],
          unexpectedFragmentsBp: [],
          maxAbsResidualBp: 0,
          meanAbsResidualBp: 0,
          maxAbsErrorPct: 0,
          uncutControlDetected: false,
        },
      ],
    });

    expect(() => ingestPixelogyGelVerification([puc19], tampered)).toThrowError(
      OsiLiveError,
    );
    try {
      ingestPixelogyGelVerification([puc19], tampered);
    } catch (err) {
      expect((err as OsiLiveError).code).toBe("OSI_THUMBNAIL_DIGEST_MISMATCH");
    }
  });
});
