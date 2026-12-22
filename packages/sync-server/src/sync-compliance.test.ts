import crypto from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { exportSPKI, generateKeyPair, SignJWT } from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import WebSocket from "ws";
import {
  issueJwtToken,
  ScopedApiTokenStore,
} from "./auth/rbac";
import {
  LocalFsBlobStore,
  S3HttpBlobStore,
  sha256Hex,
} from "./blobs/blob-store";
import {
  AuditChainStore,
  canonicalizeJson,
  computeAuditEventHash,
  exportAuditCsv,
  InMemoryAuditBackingStore,
  verifyAuditChain,
} from "./compliance/audit-chain";
import {
  ElectronicSignatureService,
  generateTotpCode,
  InMemoryStepUpVerifier,
  LocalTsaSigner,
  type StepUpVerifier,
} from "./compliance/e-signatures";
import {
  applyCrdtOperations,
  createEmptyDocument,
  detectThreeWaySequenceConflicts,
  materializeDocument,
  type CrdtOperation,
} from "./crdt/doc-engine";
import { createSyncServerFromEnv, PstashSyncServer } from "./server";

const JWT_SECRET = "pstash-test-jwt-secret-32bytes-minimum!";
const ORG_A = "11111111-1111-4111-8111-111111111111";
const WS_A = "22222222-2222-4222-8222-222222222222";
const ORG_B = "33333333-3333-4333-8333-333333333333";
const WS_B = "44444444-4444-4444-8444-444444444444";

describe("pStash Sync Server & 21 CFR Part 11 Compliance Integration", () => {
  let tmpBlobDir: string;
  let server: PstashSyncServer;
  let baseUrl: string;
  let wsUrl: string;
  let auditBacking: InMemoryAuditBackingStore;
  let stepUpVerifier: InMemoryStepUpVerifier;
  let apiTokenStore: ScopedApiTokenStore;

  let scientistToken: string;
  let reviewerToken: string;
  let qaAdminToken: string;
  let viewerToken: string;
  let orgBScientistToken: string;

  beforeAll(async () => {
    tmpBlobDir = await fs.mkdtemp(path.join(os.tmpdir(), "pstash-sync-test-"));
    auditBacking = new InMemoryAuditBackingStore();
    stepUpVerifier = new InMemoryStepUpVerifier();
    apiTokenStore = new ScopedApiTokenStore();

    stepUpVerifier.registerPassword("user-scientist", "sci-pass-2026!");
    stepUpVerifier.registerPassword("user-reviewer", "rev-pass-2026!");
    stepUpVerifier.registerPassword("user-qa", "qa-pass-2026!");

    server = new PstashSyncServer({
      host: "127.0.0.1",
      port: 0,
      authConfig: {
        jwtHmacSecret: JWT_SECRET,
        issuer: "https://auth.pstash.test",
        audience: "pstash-sync",
        apiTokenStore,
      },
      blobStore: new LocalFsBlobStore(tmpBlobDir),
      auditBacking,
      stepUpVerifier,
    });

    const started = await server.start();
    baseUrl = started.url;
    wsUrl = started.wsUrl;

    scientistToken = await issueJwtToken({
      secret: JWT_SECRET,
      userId: "user-scientist",
      email: "alice@orgA.bio",
      displayName: "Dr. Alice",
      orgId: ORG_A,
      workspaceId: WS_A,
      role: "scientist",
      issuer: "https://auth.pstash.test",
      audience: "pstash-sync",
    });

    reviewerToken = await issueJwtToken({
      secret: JWT_SECRET,
      userId: "user-reviewer",
      email: "bob@orgA.bio",
      displayName: "Dr. Bob",
      orgId: ORG_A,
      workspaceId: WS_A,
      role: "reviewer",
      issuer: "https://auth.pstash.test",
      audience: "pstash-sync",
    });

    qaAdminToken = await issueJwtToken({
      secret: JWT_SECRET,
      userId: "user-qa",
      email: "qa@orgA.bio",
      displayName: "QA Lead Carol",
      orgId: ORG_A,
      workspaceId: WS_A,
      role: "lab_admin",
      issuer: "https://auth.pstash.test",
      audience: "pstash-sync",
    });

    viewerToken = await issueJwtToken({
      secret: JWT_SECRET,
      userId: "user-viewer",
      email: "viewer@orgA.bio",
      displayName: "Viewer Dan",
      orgId: ORG_A,
      workspaceId: WS_A,
      role: "viewer",
      issuer: "https://auth.pstash.test",
      audience: "pstash-sync",
    });

    orgBScientistToken = await issueJwtToken({
      secret: JWT_SECRET,
      userId: "user-orgb",
      email: "eve@orgB.bio",
      displayName: "Dr. Eve",
      orgId: ORG_B,
      workspaceId: WS_B,
      role: "scientist",
      issuer: "https://auth.pstash.test",
      audience: "pstash-sync",
    });
  });

  afterAll(async () => {
    await server.close();
    await fs.rm(tmpBlobDir, { recursive: true, force: true });
  });

  it("responds healthy on /health and enforces multi-tenant RBAC isolation", async () => {
    const healthResp = await fetch(`${baseUrl}/health`);
    expect(healthResp.status).toBe(200);
    const health = (await healthResp.json()) as { status: string };
    expect(health.status).toBe("ok");

    // Unauthenticated rejected 401
    const unauthResp = await fetch(`${baseUrl}/v1/sync/pull`);
    expect(unauthResp.status).toBe(401);

    // Viewer blocked from write (403)
    const viewerPush = await fetch(`${baseUrl}/v1/sync/push`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${viewerToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        docId: "construct-rbac-test",
        clientId: "client-viewer",
        operations: [
          {
            type: "set_field",
            key: "name",
            value: "Unauthorized Edit",
            stamp: { lamport: 1, wallTimeMs: 1000, clientId: "client-viewer" },
          },
        ],
        reasonForChange: "viewer should be denied",
      }),
    });
    expect(viewerPush.status).toBe(403);

    // Scoped API token works for permitted action and rejects unpermitted action
    const { rawToken } = apiTokenStore.issueToken({
      userId: "user-svc",
      email: "svc@orgA.bio",
      displayName: "Pipeline Runner",
      orgId: ORG_A,
      workspaceId: WS_A,
      role: "scientist",
      scopes: ["sync:pull", "doc:read"],
    });
    const scopedPull = await fetch(`${baseUrl}/v1/sync/pull`, {
      headers: { authorization: `Bearer ${rawToken}` },
    });
    expect(scopedPull.status).toBe(200);

    const scopedPush = await fetch(`${baseUrl}/v1/sync/push`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${rawToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        docId: "construct-rbac-test",
        clientId: "svc",
        operations: [
          {
            type: "set_field",
            key: "name",
            value: "Denied",
            stamp: { lamport: 1, wallTimeMs: 1000, clientId: "svc" },
          },
        ],
        reasonForChange: "missing sync:push scope",
      }),
    });
    expect(scopedPush.status).toBe(403);

    // Cross-org access rejected 403
    const crossOrgPull = await fetch(
      `${baseUrl}/v1/sync/pull?orgId=${ORG_A}&workspaceId=${WS_A}`,
      {
        headers: { authorization: `Bearer ${orgBScientistToken}` },
      },
    );
    expect(crossOrgPull.status).toBe(403);
  });

  it("converges deterministically on concurrent offline CRDT edits from two clients and detects 3-way sequence conflicts", async () => {
    const docId = "eln-crdt-convergence";

    // Two clients make concurrent offline edits (overlapping wallTime, distinct fields + blocks + same field tie-break)
    const clientAOps: CrdtOperation[] = [
      {
        type: "set_field",
        key: "title",
        value: "pET28a-eGFP Gibson Assembly",
        stamp: { lamport: 1, wallTimeMs: 2000, clientId: "client-A" },
      },
      {
        type: "set_field",
        key: "sharedNote",
        value: "From Client A",
        stamp: { lamport: 2, wallTimeMs: 2001, clientId: "client-A" },
      },
      {
        type: "insert_block",
        blockId: "blk-a1",
        afterId: null,
        kind: "protocol_step",
        fields: { text: "Digest pET28a with NdeI/XhoI" },
        stamp: { lamport: 3, wallTimeMs: 2002, clientId: "client-A" },
      },
    ];

    const clientBOps: CrdtOperation[] = [
      {
        type: "set_field",
        key: "strain",
        value: "BL21(DE3)",
        stamp: { lamport: 1, wallTimeMs: 2000, clientId: "client-B" },
      },
      {
        type: "set_field",
        key: "sharedNote",
        value: "From Client B",
        stamp: { lamport: 2, wallTimeMs: 2001, clientId: "client-B" },
      },
      {
        type: "insert_block",
        blockId: "blk-b1",
        afterId: null,
        kind: "protocol_step",
        fields: { text: "Verify insert by Sanger sequencing" },
        stamp: { lamport: 3, wallTimeMs: 2002, clientId: "client-B" },
      },
    ];

    // Connect a WebSocket listener in ORG_A using subprotocol bearer auth (not query string)
    const ws = new WebSocket(`${wsUrl}?docId=${docId}`, [
      "pstash.v1",
      `pstash.auth.${viewerToken}`,
    ]);
    const wsMessages: Array<Record<string, unknown>> = [];
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    ws.on("message", (buf) => {
      wsMessages.push(JSON.parse(buf.toString()) as Record<string, unknown>);
    });

    // Push Client A then Client B to server
    const pushA = await fetch(`${baseUrl}/v1/sync/push`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${scientistToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        docId,
        docType: "eln_entry",
        clientId: "client-A",
        vectorClock: { "client-A": 3 },
        operations: clientAOps,
        reasonForChange: "Offline ELN edit batch from Client A",
      }),
    });
    expect(pushA.status).toBe(200);

    const pushB = await fetch(`${baseUrl}/v1/sync/push`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${scientistToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        docId,
        docType: "eln_entry",
        clientId: "client-B",
        vectorClock: { "client-B": 3 },
        operations: clientBOps,
        reasonForChange: "Offline ELN edit batch from Client B",
      }),
    });
    expect(pushB.status).toBe(200);

    // Local reverse-order replay (Client B then Client A) must converge identically to server state
    const docResp = await fetch(`${baseUrl}/v1/crdt/${docId}`, {
      headers: { authorization: `Bearer ${scientistToken}` },
    });
    expect(docResp.status).toBe(200);
    const serverDocPayload = (await docResp.json()) as {
      document: ReturnType<typeof materializeDocument>;
    };

    const reverseDoc = createEmptyDocument({
      docId,
      orgId: ORG_A,
      workspaceId: WS_A,
      docType: "eln_entry",
    });
    applyCrdtOperations(reverseDoc, clientBOps, { "client-B": 3 });
    applyCrdtOperations(reverseDoc, clientAOps, { "client-A": 3 });
    const reverseMat = materializeDocument(reverseDoc);

    expect(reverseMat.fields).toEqual(serverDocPayload.document.fields);
    expect(reverseMat.blocks).toEqual(serverDocPayload.document.blocks);
    expect(reverseMat.vectorClock).toEqual({ "client-A": 3, "client-B": 3 });
    // clientId tie-breaker: "client-B" > "client-A"
    expect(serverDocPayload.document.fields.sharedNote).toBe("From Client B");

    // Verify WS broadcast reached ORG_A listener
    await new Promise((r) => setTimeout(r, 50));
    ws.close();
    expect(wsMessages.some((m) => m.type === "sync_delta")).toBe(true);

    // 3-way sequence conflict detection: disjoint edits merge cleanly; overlapping edits surface conflict
    const baseSeq = "ATGGTGAGCAAGGGCGAGGAGCTGTTCACCGGGGTGGTGCCCATCCTGGTCGAGCTGGAC";
    const localDisjoint =
      "ATGAAAGTGAGCAAGGGCGAGGAGCTGTTCACCGGGGTGGTGCCCATCCTGGTCGAGCTGGAC";
    const remoteDisjoint =
      "ATGGTGAGCAAGGGCGAGGAGCTGTTCACCGGGGTGGTGCCCATCCTGGTCGAGCTGGACTAA";

    const cleanMerge = detectThreeWaySequenceConflicts(
      baseSeq,
      localDisjoint,
      remoteDisjoint,
    );
    expect(cleanMerge.hasConflicts).toBe(false);
    expect(cleanMerge.mergedSequence).toBe(
      "ATGAAAGTGAGCAAGGGCGAGGAGCTGTTCACCGGGGTGGTGCCCATCCTGGTCGAGCTGGACTAA",
    );

    const localConflict = "ATGCCCAGCAAGGGCGAGGAGCTGTTCACCGGGGTGGTGCCCATCCTGGTCGAGCTGGAC";
    const remoteConflict = "ATGTTTAGCAAGGGCGAGGAGCTGTTCACCGGGGTGGTGCCCATCCTGGTCGAGCTGGAC";
    const conflictResult = detectThreeWaySequenceConflicts(
      baseSeq,
      localConflict,
      remoteConflict,
    );
    expect(conflictResult.hasConflicts).toBe(true);
    expect(conflictResult.mergedSequence).toBeNull();
    expect(conflictResult.conflicts.length).toBeGreaterThan(0);
  });

  it("uploads, downloads, and verifies content-addressed SHA-256 blobs (local + S3 adapter)", async () => {
    const ab1Payload = Buffer.from(
      "ABIF\x00\x65MockSangerChromatogramTracePayloadForpUC19",
      "utf8",
    );
    const expectedDigest = sha256Hex(ab1Payload);

    // Reject mismatched SHA-256 digest
    const badDigest = "f".repeat(64);
    const badPut = await fetch(
      `${baseUrl}/v1/blobs/${badDigest}?filename=trace.ab1`,
      {
        method: "PUT",
        headers: {
          authorization: `Bearer ${scientistToken}`,
          "content-type": "application/x-ab1",
        },
        body: ab1Payload,
      },
    );
    expect(badPut.status).toBe(422);

    // Valid upload
    const putResp = await fetch(
      `${baseUrl}/v1/blobs/${expectedDigest}?filename=pUC19_M13F.ab1`,
      {
        method: "PUT",
        headers: {
          authorization: `Bearer ${scientistToken}`,
          "content-type": "application/x-ab1",
        },
        body: ab1Payload,
      },
    );
    expect(putResp.status).toBe(201);

    // Download & verify digest and security headers
    const getResp = await fetch(`${baseUrl}/v1/blobs/${expectedDigest}`, {
      headers: { authorization: `Bearer ${viewerToken}` },
    });
    expect(getResp.status).toBe(200);
    expect(getResp.headers.get("x-content-sha256")).toBe(expectedDigest);
    expect(getResp.headers.get("x-content-type-options")).toBe("nosniff");
    expect(getResp.headers.get("content-disposition")).toBe("attachment");
    expect(getResp.headers.get("content-security-policy")).toBe(
      "default-src 'none'; sandbox",
    );
    const downloaded = Buffer.from(await getResp.arrayBuffer());
    expect(downloaded.equals(ab1Payload)).toBe(true);

    // Org B cannot access Org A's blob by SHA-256
    const crossOrgBlob = await fetch(`${baseUrl}/v1/blobs/${expectedDigest}`, {
      headers: { authorization: `Bearer ${orgBScientistToken}` },
    });
    expect(crossOrgBlob.status).toBe(404);

    // S3HttpBlobStore signs AWS SigV4 requests and verifies SHA-256 roundtrip
    const inMemoryS3 = new Map<string, { data: Buffer; contentType: string }>();
    const s3Store = new S3HttpBlobStore({
      endpoint: "https://s3.local.test",
      bucket: "pstash-blobs",
      region: "us-east-1",
      accessKeyId: "AKIAEXAMPLE",
      secretAccessKey: "secret-key-example",
      fetchImpl: async (input, init) => {
        const url = new URL(typeof input === "string" ? input : input.toString());
        const headers = new Headers(init?.headers);
        expect(headers.get("Authorization")).toContain("AWS4-HMAC-SHA256");
        const key = url.pathname;
        if (init?.method === "PUT") {
          const bodyBuf = Buffer.from(init.body as Uint8Array);
          inMemoryS3.set(key, {
            data: bodyBuf,
            contentType: headers.get("content-type") ?? "application/octet-stream",
          });
          return new Response(null, { status: 200 });
        }
        const entry = inMemoryS3.get(key);
        if (!entry) return new Response(null, { status: 404 });
        return new Response(new Uint8Array(entry.data), {
          status: 200,
          headers: { "content-type": entry.contentType },
        });
      },
    });
    const s3Meta = await s3Store.put({
      orgId: ORG_A,
      workspaceId: WS_A,
      data: ab1Payload,
      contentType: "application/x-ab1",
      createdBy: "user-scientist",
    });
    expect(s3Meta.sha256).toBe(expectedDigest);
    const s3Get = await s3Store.get(ORG_A, WS_A, expectedDigest);
    expect(s3Get?.data.equals(ab1Payload)).toBe(true);
  });

  it("enforces 21 CFR Part 11 e-signature lifecycle (draft -> in_review -> witnessed -> locked), blocks post-lock edits, and detects audit tampering", async () => {
    const docId = "construct-part11-signed";

    // Create initial document in draft state
    const createResp = await fetch(`${baseUrl}/v1/sync/push`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${scientistToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        docId,
        docType: "construct_sequence",
        clientId: "bench-mac-1",
        operations: [
          {
            type: "set_field",
            key: "name",
            value: "pAAV-CAG-Cas9-v2",
            stamp: { lamport: 1, wallTimeMs: 5000, clientId: "bench-mac-1" },
          },
          {
            type: "set_field",
            key: "sequence",
            value: "ATGGACAAGAAGTACTCCATTGGGCTCGATATCGGCACAAACAGCGTCGGC",
            stamp: { lamport: 2, wallTimeMs: 5001, clientId: "bench-mac-1" },
          },
        ],
        reasonForChange: "Initial validated construct sequence submission",
      }),
    });
    expect(createResp.status).toBe(200);

    // 1) Invalid step-up password must fail 401
    const badStepUp = await fetch(`${baseUrl}/v1/signatures/sign`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${scientistToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        docId,
        targetState: "in_review",
        meaning: "Author",
        stepUp: { method: "password", credential: "wrong-password" },
        reasonForChange: "Submit construct for QA review",
      }),
    });
    expect(badStepUp.status).toBe(401);

    // 2) Cannot skip draft -> locked directly (409)
    const skipTransition = await fetch(`${baseUrl}/v1/signatures/transition`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${qaAdminToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        docId,
        targetState: "locked",
        meaning: "QA_Approver",
        stepUp: { method: "password", credential: "qa-pass-2026!" },
        reasonForChange: "Attempt illegal state skip",
      }),
    });
    expect(skipTransition.status).toBe(409);

    // 3) Valid draft -> in_review (Author)
    const step1 = await fetch(`${baseUrl}/v1/signatures/sign`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${scientistToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        docId,
        targetState: "in_review",
        meaning: "Author",
        stepUp: { method: "password", credential: "sci-pass-2026!" },
        reasonForChange: "Author attestation and submission for review",
      }),
    });
    expect(step1.status).toBe(200);

    // 4) Valid in_review -> witnessed (Reviewer, distinct from Author)
    const step2 = await fetch(`${baseUrl}/v1/signatures/sign`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${reviewerToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        docId,
        targetState: "witnessed",
        meaning: "Reviewer",
        stepUp: { method: "password", credential: "rev-pass-2026!" },
        reasonForChange: "Independent peer review and trace verification",
      }),
    });
    expect(step2.status).toBe(200);

    // 5) Valid witnessed -> locked (QA_Approver)
    const step3 = await fetch(`${baseUrl}/v1/signatures/transition`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${qaAdminToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        docId,
        targetState: "locked",
        meaning: "QA_Approver",
        stepUp: { method: "password", credential: "qa-pass-2026!" },
        reasonForChange: "Final QA approval and archival record lock",
        includeTsaTimestamp: true,
      }),
    });
    expect(step3.status).toBe(200);
    const lockPayload = (await step3.json()) as {
      state: string;
      manifest: {
        manifestSha256: string;
        contentSha256: string;
        signatures: Array<{ tsaToken?: { messageImprintSha256: string } }>;
      };
    };
    expect(lockPayload.state).toBe("locked");
    expect(lockPayload.manifest.manifestSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(lockPayload.manifest.signatures).toHaveLength(3);
    expect(
      lockPayload.manifest.signatures[2].tsaToken?.messageImprintSha256,
    ).toBe(lockPayload.manifest.contentSha256);

    // 6) Post-lock edits MUST be blocked (423 Locked)
    const postLockEdit = await fetch(`${baseUrl}/v1/sync/push`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${scientistToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        docId,
        clientId: "bench-mac-1",
        operations: [
          {
            type: "set_field",
            key: "name",
            value: "Mutated After Lock",
            stamp: { lamport: 99, wallTimeMs: 9999, clientId: "bench-mac-1" },
          },
        ],
        reasonForChange: "Unauthorized post-lock edit",
      }),
    });
    expect(postLockEdit.status).toBe(423);

    // 7) Audit chain verification passes while intact, and CSV export succeeds for reviewer
    const verifyIntactResp = await fetch(`${baseUrl}/v1/audit/verify`, {
      headers: { authorization: `Bearer ${reviewerToken}` },
    });
    expect(verifyIntactResp.status).toBe(200);
    const verifyIntact = (await verifyIntactResp.json()) as {
      valid: boolean;
      totalEvents: number;
    };
    expect(verifyIntact.valid).toBe(true);
    expect(verifyIntact.totalEvents).toBeGreaterThanOrEqual(5);

    const csvResp = await fetch(`${baseUrl}/v1/audit?format=csv`, {
      headers: { authorization: `Bearer ${reviewerToken}` },
    });
    expect(csvResp.status).toBe(200);
    const csvText = await csvResp.text();
    expect(csvText).toContain("reason_for_change");
    expect(csvText).toContain("Final QA approval and archival record lock");

    // 8) Tamper a single historical field/reason in the backing store and verify immediate detection
    const rawChain = auditBacking.getChain(ORG_A, WS_A);
    const originalReason = rawChain[0].reasonForChange;
    rawChain[0].reasonForChange = "Tampered historical reason";

    const tamperedVerifyResp = await fetch(`${baseUrl}/v1/audit/verify`, {
      headers: { authorization: `Bearer ${reviewerToken}` },
    });
    expect(tamperedVerifyResp.status).toBe(409);
    const tamperedVerify = (await tamperedVerifyResp.json()) as {
      valid: boolean;
      firstBrokenSeq?: number;
      errors: Array<{ kind: string; seq: number }>;
    };
    expect(tamperedVerify.valid).toBe(false);
    expect(tamperedVerify.firstBrokenSeq).toBe(1);
    expect(tamperedVerify.errors[0].kind).toBe("event_hash_mismatch");

    // Restore so any subsequent checks remain clean
    rawChain[0].reasonForChange = originalReason;
    expect(verifyAuditChain(rawChain).valid).toBe(true);
  });

  it("blocks prototype pollution CRDT keys and enforces secure startup defaults", async () => {
    // 1. HTTP push rejects __proto__, constructor, and prototype in field keys, blockId, and block fields
    for (const badBody of [
      `{"docId":"proto-test","clientId":"c1","operations":[{"type":"set_field","key":"__proto__","value":{"polluted":true},"stamp":{"lamport":1,"wallTimeMs":1000,"clientId":"c1"}}]}`,
      `{"docId":"proto-test","clientId":"c1","operations":[{"type":"set_field","key":"constructor","value":"bad","stamp":{"lamport":1,"wallTimeMs":1000,"clientId":"c1"}}]}`,
      `{"docId":"proto-test","clientId":"c1","operations":[{"type":"insert_block","blockId":"prototype","afterId":null,"kind":"step","fields":{"text":"ok"},"stamp":{"lamport":1,"wallTimeMs":1000,"clientId":"c1"}}]}`,
      `{"docId":"proto-test","clientId":"c1","operations":[{"type":"insert_block","blockId":"blk-1","afterId":null,"kind":"step","fields":{"__proto__":{"polluted":true}},"stamp":{"lamport":1,"wallTimeMs":1000,"clientId":"c1"}}]}`,
      `{"docId":"proto-test","clientId":"c1","operations":[{"type":"update_block_field","blockId":"blk-1","key":"prototype","value":"bad","stamp":{"lamport":1,"wallTimeMs":1000,"clientId":"c1"}}]}`,
    ]) {
      const resp = await fetch(`${baseUrl}/v1/sync/push`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${scientistToken}`,
          "content-type": "application/json",
        },
        body: badBody,
      });
      expect(resp.status).toBe(400);
    }

    // 2. Direct CRDT engine also throws on forbidden keys
    const doc = createEmptyDocument({
      docId: "proto-direct",
      orgId: ORG_A,
      workspaceId: WS_A,
      docType: "eln_entry",
    });
    expect(() =>
      applyCrdtOperations(doc, [
        {
          type: "set_field",
          key: "__proto__",
          value: "x",
          stamp: { lamport: 1, wallTimeMs: 1, clientId: "c1" },
        },
      ]),
    ).toThrow(/Forbidden CRDT/);

    // 3. Startup defaults to 127.0.0.1 and refuses weak/unset JWT or TSA secret on 0.0.0.0 or production
    const prevHost = process.env.PSTASH_SYNC_HOST;
    const prevSecret = process.env.PSTASH_JWT_SECRET;
    const prevTsaSecret = process.env.PSTASH_TSA_SECRET;
    const prevEnv = process.env.NODE_ENV;
    try {
      delete process.env.PSTASH_SYNC_HOST;
      delete process.env.PSTASH_JWT_SECRET;
      delete process.env.PSTASH_TSA_SECRET;
      process.env.NODE_ENV = "development";
      const localSrv = createSyncServerFromEnv();
      expect(localSrv.host).toBe("127.0.0.1");

      // Non-loopback without strong secret must throw
      process.env.PSTASH_SYNC_HOST = "0.0.0.0";
      expect(() => createSyncServerFromEnv()).toThrow(/PSTASH_JWT_SECRET/);

      // Short secret (<32 chars) in production must throw even on loopback
      process.env.PSTASH_SYNC_HOST = "127.0.0.1";
      process.env.NODE_ENV = "production";
      process.env.PSTASH_JWT_SECRET = "too-short-secret";
      expect(() => createSyncServerFromEnv()).toThrow(/PSTASH_JWT_SECRET/);

      // Missing PSTASH_TSA_SECRET in production must throw
      process.env.PSTASH_JWT_SECRET = "a".repeat(32);
      expect(() => createSyncServerFromEnv()).toThrow(/PSTASH_TSA_SECRET/);

      // Strong JWT + TSA secrets (>=32 chars) succeed
      process.env.PSTASH_TSA_SECRET = "b".repeat(32);
      const prodSrv = createSyncServerFromEnv();
      expect(prodSrv.host).toBe("127.0.0.1");
    } finally {
      if (prevHost === undefined) delete process.env.PSTASH_SYNC_HOST;
      else process.env.PSTASH_SYNC_HOST = prevHost;
      if (prevSecret === undefined) delete process.env.PSTASH_JWT_SECRET;
      else process.env.PSTASH_JWT_SECRET = prevSecret;
      if (prevTsaSecret === undefined) delete process.env.PSTASH_TSA_SECRET;
      else process.env.PSTASH_TSA_SECRET = prevTsaSecret;
      if (prevEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevEnv;
    }

    // 4. Hardening regressions: RFC 6238 TOTP + replay block, TSA placeholder reject, malformed URI 400, WS ?token= reject
    const verifier = new InMemoryStepUpVerifier();
    const base32Secret = "JBSWY3DPEHPK3PXP";
    verifier.registerTotpSecret("u1", base32Secret);
    const codeNow = generateTotpCode(base32Secret, Date.now());
    expect(await verifier.verify("u1", { method: "totp", credential: codeNow })).toBe(true);
    expect(await verifier.verify("u1", { method: "totp", credential: codeNow })).toBe(false);
    expect(await verifier.verify("u1", { method: "webauthn", credential: "x" })).toBe(false);

    expect(() => new LocalTsaSigner("urn:test", "pstash-tsa-key")).toThrow();

    const badUriRes = await fetch(`${baseUrl}/v1/crdt/%E0%A4%A`, {
      headers: { authorization: `Bearer ${scientistToken}` },
    });
    expect(badUriRes.status).toBe(400);

    await expect(
      new Promise<void>((resolve, reject) => {
        const wsLegacy = new WebSocket(
          `${wsUrl}?token=${encodeURIComponent(viewerToken)}`,
        );
        wsLegacy.once("open", () => {
          wsLegacy.close();
          resolve();
        });
        wsLegacy.once("error", reject);
        wsLegacy.once("unexpected-response", () => reject(new Error("rejected")));
      }),
    ).rejects.toThrow();
  });

  it("C2.1 & M2.12: survives oversized WebSocket frames without crashing and accepts pstash.auth.*-only handshakes", async () => {
    // M2.12: handshake offering ONLY pstash.auth.<token> (without pstash.v1) must succeed
    const authOnlyWs = new WebSocket(`${wsUrl}?docId=proto-only-doc`, [
      `pstash.auth.${viewerToken}`,
    ]);
    const connectedMsg = await new Promise<Record<string, unknown>>((resolve, reject) => {
      authOnlyWs.once("error", reject);
      authOnlyWs.once("message", (buf) => {
        resolve(JSON.parse(buf.toString()) as Record<string, unknown>);
      });
    });
    expect(connectedMsg.type).toBe("connected");
    expect(authOnlyWs.protocol).toBe(`pstash.auth.${viewerToken}`);
    authOnlyWs.close();

    // C2.1: oversized WS payload (> 4 MiB) must terminate client cleanly without crashing sync-server
    const attackerWs = new WebSocket(`${wsUrl}?docId=oversize-test`, [
      "pstash.v1",
      `pstash.auth.${viewerToken}`,
    ]);
    await new Promise<void>((resolve, reject) => {
      attackerWs.once("open", () => resolve());
      attackerWs.once("error", reject);
    });
    const closedPromise = new Promise<number>((resolve) => {
      attackerWs.once("close", (code) => resolve(code));
      attackerWs.once("error", () => resolve(1006));
    });
    attackerWs.send(Buffer.alloc(5 * 1024 * 1024, "A"));
    const closeCode = await closedPromise;
    expect(closeCode).toBeGreaterThanOrEqual(1000);

    // Server remains healthy and responsive after oversized WS frame
    const healthAfter = await fetch(`${baseUrl}/health`);
    expect(healthAfter.status).toBe(200);
  });

  it("H2.3 & H2.4: serializes concurrent signAndTransition calls, blocks mutations in in_review/witnessed, and rejects mid-review digest drift", async () => {
    // 1. Direct service concurrency serialization test with delayed async StepUpVerifier
    const localAudit = new AuditChainStore(new InMemoryAuditBackingStore());
    const delayedVerifier: StepUpVerifier = {
      async verify() {
        await new Promise((r) => setTimeout(r, 35));
        return true;
      },
    };
    const sigSvc = new ElectronicSignatureService({
      stepUpVerifier: delayedVerifier,
      auditStore: localAudit,
      tsaSigner: new LocalTsaSigner("urn:test:tsa", "tsa-test-secret-32-characters-min!"),
    });

    const doc = materializeDocument(
      applyCrdtOperations(
        createEmptyDocument({
          docId: "concurrent-sig-doc",
          orgId: ORG_A,
          workspaceId: WS_A,
          docType: "construct_sequence",
        }),
        [
          {
            type: "set_field",
            key: "sequence",
            value: "ATGGCTAGCTAGCTAG",
            stamp: { lamport: 1, wallTimeMs: 1000, clientId: "c1" },
          },
        ],
      ),
    );
    const author1 = {
      userId: "user-a1",
      email: "a1@orgA.bio",
      displayName: "Author 1",
      orgId: ORG_A,
      workspaceId: WS_A,
      role: "scientist" as const,
      authMethod: "jwt" as const,
    };
    const author2 = {
      userId: "user-a2",
      email: "a2@orgA.bio",
      displayName: "Author 2",
      orgId: ORG_A,
      workspaceId: WS_A,
      role: "scientist" as const,
      authMethod: "jwt" as const,
    };

    const [r1, r2] = await Promise.allSettled([
      sigSvc.signAndTransition({
        principal: author1,
        document: doc,
        targetState: "in_review",
        meaning: "Author",
        stepUp: { method: "password", credential: "ok" },
        reasonForChange: "Submit 1",
      }),
      sigSvc.signAndTransition({
        principal: author2,
        document: doc,
        targetState: "in_review",
        meaning: "Author",
        stepUp: { method: "password", credential: "ok" },
        reasonForChange: "Submit 2",
      }),
    ]);

    expect(r1.status).toBe("fulfilled");
    expect(r2.status).toBe("rejected");
    if (r2.status === "rejected") {
      expect((r2.reason as { statusCode?: number }).statusCode).toBe(409);
    }
    const sigs = sigSvc.getSignatures(ORG_A, WS_A, "concurrent-sig-doc");
    expect(sigs).toHaveLength(1);
    expect(sigs[0].signerId).toBe("user-a1");
    expect(localAudit.list(ORG_A, WS_A)).toHaveLength(1);

    // H2.4: digest mismatch mid-review returns 409
    const modifiedDoc = {
      ...doc,
      fields: { ...doc.fields, sequence: "TTTTTTTTTTTTTTTT" },
    };
    await expect(
      sigSvc.signAndTransition({
        principal: {
          userId: "user-rev",
          email: "rev@orgA.bio",
          displayName: "Reviewer",
          orgId: ORG_A,
          workspaceId: WS_A,
          role: "reviewer",
          authMethod: "jwt",
        },
        document: modifiedDoc,
        targetState: "witnessed",
        meaning: "Reviewer",
        stepUp: { method: "password", credential: "ok" },
        reasonForChange: "Witness tampered doc",
      }),
    ).rejects.toMatchObject({ statusCode: 409 });

    // 2. HTTP workflow: create doc -> concurrent /v1/signatures/sign -> push blocked in in_review & witnessed (423)
    const httpDocId = "http-h23-h24-doc";
    const initPush = await fetch(`${baseUrl}/v1/sync/push`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${scientistToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        docId: httpDocId,
        docType: "construct_sequence",
        clientId: "c-http",
        operations: [
          {
            type: "set_field",
            key: "sequence",
            value: "ATGAAACGCATTAGCACCACCATTACCACCACCTGA",
            stamp: { lamport: 1, wallTimeMs: 1000, clientId: "c-http" },
          },
        ],
        reasonForChange: "Initial draft",
      }),
    });
    expect(initPush.status).toBe(200);

    const [signResA, signResB] = await Promise.all([
      fetch(`${baseUrl}/v1/signatures/sign`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${scientistToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          docId: httpDocId,
          targetState: "in_review",
          meaning: "Author",
          stepUp: { method: "password", credential: "sci-pass-2026!" },
          reasonForChange: "Concurrent sign A",
        }),
      }),
      fetch(`${baseUrl}/v1/signatures/sign`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${scientistToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          docId: httpDocId,
          targetState: "in_review",
          meaning: "Author",
          stepUp: { method: "password", credential: "sci-pass-2026!" },
          reasonForChange: "Concurrent sign B",
        }),
      }),
    ]);
    const statuses = [signResA.status, signResB.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);

    // Push during in_review -> HTTP 423
    const pushInReview = await fetch(`${baseUrl}/v1/sync/push`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${scientistToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        docId: httpDocId,
        clientId: "c-http",
        operations: [
          {
            type: "set_field",
            key: "sequence",
            value: "GGGGGGGGGGGGGGGG",
            stamp: { lamport: 99, wallTimeMs: 9999, clientId: "c-http" },
          },
        ],
        reasonForChange: "Attempt mutation in review",
      }),
    });
    expect(pushInReview.status).toBe(423);

    // Witness transition succeeds with intact digest
    const witnessRes = await fetch(`${baseUrl}/v1/signatures/sign`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${reviewerToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        docId: httpDocId,
        targetState: "witnessed",
        meaning: "Reviewer",
        stepUp: { method: "password", credential: "rev-pass-2026!" },
        reasonForChange: "Independent witness",
      }),
    });
    expect(witnessRes.status).toBe(200);

    // Push during witnessed -> HTTP 423
    const pushWitnessed = await fetch(`${baseUrl}/v1/sync/push`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${scientistToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        docId: httpDocId,
        clientId: "c-http",
        operations: [
          {
            type: "set_field",
            key: "sequence",
            value: "CCCCCCCCCCCCCCCC",
            stamp: { lamport: 100, wallTimeMs: 10000, clientId: "c-http" },
          },
        ],
        reasonForChange: "Attempt mutation while witnessed",
      }),
    });
    expect(pushWitnessed.status).toBe(423);

    // Also verify HTTP materialization happens after stepUpVerifier.verify()
    const slowTmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pstash-slow-sig-"));
    const slowVerifier: StepUpVerifier = {
      async verify() {
        await new Promise((r) => setTimeout(r, 40));
        return true;
      },
    };
    const slowSrv = new PstashSyncServer({
      host: "127.0.0.1",
      port: 0,
      authConfig: { jwtHmacSecret: JWT_SECRET, issuer: "https://auth.pstash.test", audience: "pstash-sync" },
      blobStore: new LocalFsBlobStore(slowTmpDir),
      stepUpVerifier: slowVerifier,
    });
    try {
      const slowInfo = await slowSrv.start();
      const docRace = "race-materialize-doc";
      await fetch(`${slowInfo.url}/v1/sync/push`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${scientistToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          docId: docRace,
          docType: "construct_sequence",
          clientId: "c-race",
          operations: [
            {
              type: "set_field",
              key: "sequence",
              value: "AAAA",
              stamp: { lamport: 1, wallTimeMs: 1000, clientId: "c-race" },
            },
          ],
          reasonForChange: "v1",
        }),
      });
      // Kick off sign, then immediately push v2 while stepUpVerifier.verify() is awaiting
      const signPromise = fetch(`${slowInfo.url}/v1/signatures/sign`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${scientistToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          docId: docRace,
          targetState: "in_review",
          meaning: "Author",
          stepUp: { method: "password", credential: "ignored" },
          reasonForChange: "Sign latest",
        }),
      });
      await new Promise((r) => setTimeout(r, 10));
      const pushV2 = await fetch(`${slowInfo.url}/v1/sync/push`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${scientistToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          docId: docRace,
          docType: "construct_sequence",
          clientId: "c-race",
          operations: [
            {
              type: "set_field",
              key: "sequence",
              value: "TTTTTTTT",
              stamp: { lamport: 2, wallTimeMs: 2000, clientId: "c-race" },
            },
          ],
          reasonForChange: "v2",
        }),
      });
      expect(pushV2.status).toBe(200);
      const signRes = await signPromise;
      // SYNC-SIG-02: mid-step-up mutation MUST reject the stale sign with 409 instead of silently signing mutated content
      expect(signRes.status).toBe(409);
      const signErr = (await signRes.json()) as { error: string };
      expect(signErr.error).toBe("document_digest_mismatch");

      // Re-signing after reviewing v2 ("TTTTTTTT") succeeds with 200 and signs v2's digest
      const retrySign = await fetch(`${slowInfo.url}/v1/signatures/sign`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${scientistToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          docId: docRace,
          targetState: "in_review",
          meaning: "Author",
          stepUp: { method: "password", credential: "ignored" },
          reasonForChange: "Sign latest after re-review",
        }),
      });
      expect(retrySign.status).toBe(200);
      const signJson = (await retrySign.json()) as {
        signature: { contentSha256: string };
      };
      const latestDocRes = await fetch(`${slowInfo.url}/v1/crdt/${docRace}`, {
        headers: { authorization: `Bearer ${scientistToken}` },
      });
      const latestDocJson = (await latestDocRes.json()) as {
        document: ReturnType<typeof materializeDocument>;
      };
      expect(latestDocJson.document.fields.sequence).toBe("TTTTTTTT");
      const { computeDocumentContentDigest } = await import("./compliance/e-signatures");
      expect(signJson.signature.contentSha256).toBe(
        computeDocumentContentDigest(latestDocJson.document),
      );
    } finally {
      await slowSrv.close();
      await fs.rm(slowTmpDir, { recursive: true, force: true });
    }
  });

  it("M2.7, M2.8, & L2.14: cleans up unsubscribed WS presence, caps presenceDocs, isolates ':' tenant keys, validates compose, and exempts jwtPublicKeyPem", async () => {
    // M2.8a: WS ghost presence cleanup for unsubscribed docId + presenceDocs cap
    const wsPresence = new WebSocket(`${wsUrl}`, [
      "pstash.v1",
      `pstash.auth.${viewerToken}`,
    ]);
    await new Promise<void>((resolve, reject) => {
      wsPresence.once("open", () => resolve());
      wsPresence.once("error", reject);
    });

    // Send presence_update on an unsubscribed docId
    const ghostDocId = "unsubscribed-presence-doc";
    wsPresence.send(
      JSON.stringify({
        type: "presence_update",
        docId: ghostDocId,
        cursor: { positionBp: 42 },
      }),
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(server.crdtEngine.getPresence(ORG_A, WS_A, ghostDocId)).toHaveLength(1);

    // Enforce MAX_ROOMS_PER_WS_CLIENT (100) on presenceDocs too
    const errorMsgs: Array<Record<string, unknown>> = [];
    wsPresence.on("message", (buf) => {
      const m = JSON.parse(buf.toString()) as Record<string, unknown>;
      if (m.type === "error") errorMsgs.push(m);
    });
    for (let i = 1; i <= 101; i++) {
      wsPresence.send(
        JSON.stringify({
          type: "presence_update",
          docId: `cap-doc-${i}`,
          cursor: { positionBp: i },
        }),
      );
    }
    await new Promise((r) => setTimeout(r, 50));
    expect(errorMsgs.some((m) => m.code === "room_limit_exceeded")).toBe(true);

    // Close socket -> all tracked presenceDocs (including unsubscribed ghostDocId) must be removed
    await new Promise<void>((resolve) => {
      wsPresence.once("close", () => resolve());
      wsPresence.close();
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(server.crdtEngine.getPresence(ORG_A, WS_A, ghostDocId)).toHaveLength(0);
    expect(server.crdtEngine.getPresence(ORG_A, WS_A, "cap-doc-50")).toHaveLength(0);

    // M2.8b: ':' delimiter collision isolation in audit-chain, crdtEngine, and e-signatures
    const colonAudit = new AuditChainStore(new InMemoryAuditBackingStore());
    colonAudit.append({
      orgId: "org:a",
      workspaceId: "ws",
      actorId: "u1",
      entityType: "doc",
      entityId: "d1",
      action: "create",
      reasonForChange: "tenant1",
    });
    colonAudit.append({
      orgId: "org",
      workspaceId: "a:ws",
      actorId: "u2",
      entityType: "doc",
      entityId: "d1",
      action: "create",
      reasonForChange: "tenant2",
    });
    expect(colonAudit.list("org:a", "ws")).toHaveLength(1);
    expect(colonAudit.list("org", "a:ws")).toHaveLength(1);
    expect(colonAudit.list("org:a", "ws")[0].actorId).toBe("u1");
    expect(colonAudit.list("org", "a:ws")[0].actorId).toBe("u2");

    // M2.7: docker-compose.yml requires PSTASH_TSA_SECRET and defaults container host to 0.0.0.0 while binding 127.0.0.1 port
    const composePath = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../docker-compose.yml",
    );
    const composeYaml = fsSync.readFileSync(composePath, "utf8");
    expect(composeYaml).toContain("PSTASH_SYNC_HOST: ${PSTASH_SYNC_HOST:-0.0.0.0}");
    expect(composeYaml).toContain(
      "PSTASH_TSA_SECRET: ${PSTASH_TSA_SECRET:?Set PSTASH_TSA_SECRET to at least 32 characters}",
    );
    expect(composeYaml).toContain('"127.0.0.1:8787:8787"');

    // L2.14: assertStartupJwtSecurity exempts authConfig.jwtPublicKeyPem deployments without jwtHmacSecret
    const { publicKey, privateKey } = await generateKeyPair("RS256");
    const spkiPem = await exportSPKI(publicKey);
    const asymTmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pstash-asym-"));
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    let asymSrv: PstashSyncServer | undefined;
    try {
      asymSrv = new PstashSyncServer({
        host: "0.0.0.0",
        port: 0,
        tsaSigningSecret: "c".repeat(32),
        blobStore: new LocalFsBlobStore(asymTmpDir),
        authConfig: {
          jwtPublicKeyPem: spkiPem,
          jwtPublicKeyAlg: "RS256",
          issuer: "https://auth.pstash.test",
          audience: "pstash-sync",
        },
      });
      const asymInfo = await asymSrv.start();
      const rsToken = await new SignJWT({
        email: "asym@orgA.bio",
        name: "Asym User",
        org_id: ORG_A,
        workspace_id: WS_A,
        role: "viewer",
      })
        .setProtectedHeader({ alg: "RS256" })
        .setSubject("user-asym")
        .setIssuer("https://auth.pstash.test")
        .setAudience("pstash-sync")
        .setExpirationTime("1h")
        .sign(privateKey);

      const pullRes = await fetch(`${asymInfo.url}/v1/sync/pull`, {
        headers: { authorization: `Bearer ${rsToken}` },
      });
      expect(pullRes.status).toBe(200);
    } finally {
      if (asymSrv) await asymSrv.close();
      if (prevEnv === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = prevEnv;
      await fs.rm(asymTmpDir, { recursive: true, force: true });
    }
  });

  it("Batch 1: audit hash covers orgId/id/actorName without | collisions, Date canonicalizes, CRDT handles placeholder + cyclic afterId, and sync/push deduplicates idempotencyKey", async () => {
    // 1. Audit hash covers orgId, id, actorName & prevents `|` delimiter collision
    expect(canonicalizeJson(new Date("2026-01-01T00:00:00.000Z"))).toBe(
      '"2026-01-01T00:00:00.000Z"',
    );
    const store = new AuditChainStore(new InMemoryAuditBackingStore());
    const ev = store.append({
      orgId: ORG_A,
      workspaceId: WS_A,
      actorId: "u1",
      actorName: "Alice",
      entityType: "doc",
      entityId: "d1",
      action: "edit",
      before: null,
      after: { v: 1 },
      reasonForChange: "initial",
    });
    expect(verifyAuditChain([{ ...ev, orgId: "org-tampered" }]).valid).toBe(false);
    expect(verifyAuditChain([{ ...ev, id: "id-tampered" }]).valid).toBe(false);
    expect(verifyAuditChain([{ ...ev, actorName: "Mallory" }]).valid).toBe(false);

    const h1 = computeAuditEventHash({
      prevHash: "0",
      seq: 1,
      actorId: "a|b",
      timestamp: "c",
      workspaceId: "w",
      entityType: "t",
      entityId: "e",
      action: "act",
      beforeJson: "null",
      afterJson: "null",
      reasonForChange: "r",
    });
    const h2 = computeAuditEventHash({
      prevHash: "0",
      seq: 1,
      actorId: "a",
      timestamp: "b|c",
      workspaceId: "w",
      entityType: "t",
      entityId: "e",
      action: "act",
      beforeJson: "null",
      afterJson: "null",
      reasonForChange: "r",
    });
    expect(h1).not.toBe(h2);

    // 2. Server CRDT out-of-order placeholder (insert_block has HIGHER stamp than update_block_field) + cyclic afterId
    const doc = createEmptyDocument({
      orgId: ORG_A,
      workspaceId: WS_A,
      docId: "doc-crdt-b1",
      docType: "eln_entry",
    });
    applyCrdtOperations(doc, [
      {
        type: "update_block_field",
        blockId: "b1",
        key: "text",
        value: "early",
        stamp: { lamport: 1, wallTimeMs: 1000, clientId: "c1" },
      },
      {
        type: "insert_block",
        blockId: "b1",
        afterId: null,
        kind: "paragraph",
        fields: { text: "real" },
        stamp: { lamport: 5, wallTimeMs: 5000, clientId: "c2" },
      },
      {
        type: "insert_block",
        blockId: "cycA",
        afterId: "cycB",
        kind: "step",
        fields: { text: "A" },
        stamp: { lamport: 6, wallTimeMs: 6000, clientId: "c1" },
      },
      {
        type: "insert_block",
        blockId: "cycB",
        afterId: "cycA",
        kind: "step",
        fields: { text: "B" },
        stamp: { lamport: 7, wallTimeMs: 7000, clientId: "c2" },
      },
    ]);
    const mat = materializeDocument(doc);
    expect(mat.blocks.find((b) => b.blockId === "b1")?.kind).toBe("paragraph");
    expect(mat.blocks.map((b) => b.blockId)).toEqual(
      expect.arrayContaining(["b1", "cycA", "cycB"]),
    );

    // 3. POST /v1/sync/push idempotencyKey prevents duplicate deltas & audit events
    const idemDoc = "doc-idem-b1";
    const pushBody = JSON.stringify({
      orgId: ORG_A,
      workspaceId: WS_A,
      docId: idemDoc,
      docType: "eln_entry",
      clientId: "cli-idem",
      idempotencyKey: "idem-key-123",
      operations: [
        {
          type: "set_field",
          key: "title",
          value: "Once",
          stamp: { lamport: 1, wallTimeMs: 1000, clientId: "cli-idem" },
        },
      ],
      reasonForChange: "idempotent push",
    });
    const r1 = await fetch(`${baseUrl}/v1/sync/push`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${scientistToken}`,
        "content-type": "application/json",
      },
      body: pushBody,
    });
    const r2 = await fetch(`${baseUrl}/v1/sync/push`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${scientistToken}`,
        "content-type": "application/json",
      },
      body: pushBody,
    });
    const j1 = (await r1.json()) as { deltaId: string; seq: number };
    const j2 = (await r2.json()) as { deltaId: string; seq: number };
    expect(j1.deltaId).toBe(j2.deltaId);
    expect(j1.seq).toBe(j2.seq);
  });

  it("P1/P2 regressions: SYNC-HASH-02, SYNC-AUDIT-03, SYNC-BLOB-01, SYNC-SIG-01, SYNC-CRDT-04, SYNC-CRDT-05", async () => {
    // SYNC-HASH-02: circular JSON throws descriptive TypeError while shared non-circular refs succeed
    const shared = { a: 1 };
    expect(canonicalizeJson({ x: shared, y: shared })).toBe('{"x":{"a":1},"y":{"a":1}}');
    const circular: Record<string, unknown> = { a: 1 };
    circular.self = circular;
    expect(() => canonicalizeJson(circular)).toThrow(TypeError);
    expect(() => canonicalizeJson(circular)).toThrow(/circular/i);

    // SYNC-AUDIT-03: exportAuditCsv neutralizes formula injection (=, +, -, @)
    const csvAuditStore = new AuditChainStore(new InMemoryAuditBackingStore());
    const evCsv = csvAuditStore.append({
      orgId: ORG_A,
      workspaceId: WS_A,
      actorId: "u-csv",
      actorName: "=CMD|'/C calc'!A0",
      entityType: "plasmid",
      entityId: "PLM-1",
      action: "update",
      reasonForChange: '=HYPERLINK("http://evil.example","Click")',
    });
    const exportedCsv = exportAuditCsv([evCsv]);
    expect(exportedCsv).toContain("'=CMD|'/C calc'!A0");
    expect(exportedCsv).toContain('"\'=HYPERLINK(""http://evil.example"",""Click"")"');

    // SYNC-BLOB-01: S3HttpBlobStore.verify() returns { valid: false, actualSha256 } on corrupted bytes instead of throwing
    const goodBytes = Buffer.from("expected-blob-payload");
    const goodSha = sha256Hex(goodBytes);
    const corruptedBytes = Buffer.from("CORRUPTED-BLOB-PAYLOAD");
    const corruptedSha = sha256Hex(corruptedBytes);
    const s3Corrupt = new S3HttpBlobStore({
      endpoint: "http://127.0.0.1:9000",
      bucket: "test-bucket",
      region: "us-east-1",
      accessKeyId: "AKIA",
      secretAccessKey: "SECRET",
      fetchImpl: async () => new Response(new Uint8Array(corruptedBytes), { status: 200 }),
    });
    const verifyRes = await s3Corrupt.verify(ORG_A, WS_A, goodSha);
    expect(verifyRes).toEqual({ valid: false, actualSha256: corruptedSha });

    // SYNC-SIG-01: QA_Approver must be distinct from both Author and Reviewer when enforceDistinctWitness=true
    const sodDoc = "sod-qa-distinct-doc";
    const orgAdminToken = await issueJwtToken({
      secret: JWT_SECRET,
      userId: "user-sod-admin",
      email: "admin@orgA.bio",
      displayName: "Org Admin",
      orgId: ORG_A,
      workspaceId: WS_A,
      role: "org_admin",
      issuer: "https://auth.pstash.test",
      audience: "pstash-sync",
    });
    stepUpVerifier.registerPassword("user-sod-admin", "admin-pass-2026!");
    await fetch(`${baseUrl}/v1/sync/push`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${orgAdminToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        docId: sodDoc,
        docType: "eln_entry",
        clientId: "sod-c",
        operations: [
          {
            type: "set_field",
            key: "title",
            value: "SoD Test",
            stamp: { lamport: 1, wallTimeMs: 1000, clientId: "sod-c" },
          },
        ],
        reasonForChange: "Seed SoD doc",
      }),
    });
    const sodAuthor = await fetch(`${baseUrl}/v1/signatures/sign`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${orgAdminToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        docId: sodDoc,
        targetState: "in_review",
        meaning: "Author",
        stepUp: { method: "password", credential: "admin-pass-2026!" },
        reasonForChange: "Author sign",
      }),
    });
    expect(sodAuthor.status).toBe(200);
    const sodWitness = await fetch(`${baseUrl}/v1/signatures/sign`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${reviewerToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        docId: sodDoc,
        targetState: "witnessed",
        meaning: "Reviewer",
        stepUp: { method: "password", credential: "rev-pass-2026!" },
        reasonForChange: "Reviewer witness",
      }),
    });
    expect(sodWitness.status).toBe(200);
    // Author attempting QA_Approver lock -> 403
    const authorAsQa = await fetch(`${baseUrl}/v1/signatures/sign`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${orgAdminToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        docId: sodDoc,
        targetState: "locked",
        meaning: "QA_Approver",
        stepUp: { method: "password", credential: "admin-pass-2026!" },
        reasonForChange: "Author tries QA lock",
      }),
    });
    expect(authorAsQa.status).toBe(403);
    // Reviewer attempting QA_Approver lock -> 403
    const reviewerAsQa = await fetch(`${baseUrl}/v1/signatures/sign`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${reviewerToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        docId: sodDoc,
        targetState: "locked",
        meaning: "QA_Approver",
        stepUp: { method: "password", credential: "rev-pass-2026!" },
        reasonForChange: "Reviewer tries QA lock",
      }),
    });
    expect(reviewerAsQa.status).toBe(403);
    // Distinct 3rd party QA_Approver succeeds -> 200
    const distinctQa = await fetch(`${baseUrl}/v1/signatures/sign`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${qaAdminToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        docId: sodDoc,
        targetState: "locked",
        meaning: "QA_Approver",
        stepUp: { method: "password", credential: "qa-pass-2026!" },
        reasonForChange: "Independent QA lock",
      }),
    });
    expect(distinctQa.status).toBe(200);

    // SYNC-CRDT-04: repeat-tolerant multi-hunk 3-way merge on large sequence containing 10-bp natural repeat near edit
    const bases = ["A", "C", "G", "T"];
    let seed = 42;
    const nextBase = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return bases[(seed >>> 16) & 3];
    };
    const bodyChars = Array.from({ length: 20_000 }, nextBase);
    // Inject a 10-bp repeat overlapping bp 51..61 and again at bp 301..311 (mirrors T4 phage failure mode)
    const repeat10 = "ACTTCATCAT";
    const baseGenome =
      bodyChars.slice(0, 50).join("") +
      "G" +
      repeat10 +
      bodyChars.slice(61, 301).join("") +
      repeat10 +
      bodyChars.slice(311).join("");
    const localGenome =
      baseGenome.slice(0, 50) +
      "GATTACA" +
      baseGenome.slice(57, baseGenome.length - 60) +
      "CCGGTTA" +
      baseGenome.slice(baseGenome.length - 53);
    const remoteGenome =
      baseGenome.slice(0, 10_000) + "TTTTTTT" + baseGenome.slice(10_007);
    const expectedMergedGenome =
      baseGenome.slice(0, 50) +
      "GATTACA" +
      baseGenome.slice(57, 10_000) +
      "TTTTTTT" +
      baseGenome.slice(10_007, baseGenome.length - 60) +
      "CCGGTTA" +
      baseGenome.slice(baseGenome.length - 53);
    const mergeRes = detectThreeWaySequenceConflicts(
      baseGenome,
      localGenome,
      remoteGenome,
    );
    expect(mergeRes.hasConflicts).toBe(false);
    expect(mergeRes.nonConflictingHunksApplied).toBe(3);
    expect(mergeRes.mergedSequence).toBe(expectedMergedGenome);

    // SYNC-CRDT-05: materializeDocument sorts vectorClock keys regardless of operation arrival order
    const docAB = createEmptyDocument({
      docId: "vc-order",
      orgId: ORG_A,
      workspaceId: WS_A,
      docType: "eln_entry",
    });
    const docBA = createEmptyDocument({
      docId: "vc-order",
      orgId: ORG_A,
      workspaceId: WS_A,
      docType: "eln_entry",
    });
    const opZ: CrdtOperation = {
      type: "set_field",
      key: "z",
      value: 1,
      stamp: { lamport: 1, wallTimeMs: 1000, clientId: "client-z" },
    };
    const opA: CrdtOperation = {
      type: "set_field",
      key: "a",
      value: 2,
      stamp: { lamport: 1, wallTimeMs: 1000, clientId: "client-a" },
    };
    applyCrdtOperations(docAB, [opZ, opA]);
    applyCrdtOperations(docBA, [opA, opZ]);
    expect(JSON.stringify(materializeDocument(docAB))).toBe(
      JSON.stringify(materializeDocument(docBA)),
    );
    expect(Object.keys(materializeDocument(docAB).vectorClock)).toEqual([
      "client-a",
      "client-z",
    ]);
  });
});
