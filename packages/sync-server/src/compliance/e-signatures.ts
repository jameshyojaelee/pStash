/**
 * Electronic signature workflow engine & step-up verifier.
 * NOTE: Reference implementation for experimental sync-server workflows — NOT yet independently 21 CFR Part 11 validated.
 */
import crypto from "node:crypto";
import { assertPermission, type AuthPrincipal } from "../auth/rbac";
import { type MaterializedDocument } from "../crdt/doc-engine";
import { AuditChainStore, canonicalizeJson } from "./audit-chain";

export type RecordLockState = "draft" | "in_review" | "witnessed" | "locked";

export type SignatureMeaning = "Author" | "Reviewer" | "QA_Approver";

export type StepUpMethod = "password" | "totp" | "webauthn" | "oidc_acr";

export interface StepUpProof {
  method: StepUpMethod;
  credential: string;
}

export interface TsaTimestampToken {
  policyOid: string;
  genTime: string;
  serialNumber: string;
  messageImprintSha256: string;
  tsaAuthority: string;
  signatureHex: string;
}

export interface ElectronicSignatureRecord {
  id: string;
  orgId: string;
  workspaceId: string;
  docId: string;
  fromState: RecordLockState;
  toState: RecordLockState;
  meaning: SignatureMeaning;
  signerId: string;
  signerName: string;
  signerEmail: string;
  stepUpMethod: StepUpMethod;
  stepUpVerifiedAt: string;
  contentSha256: string;
  manifestSha256: string;
  prevSigHash: string;
  sigHash: string;
  tsaToken?: TsaTimestampToken;
  signedAt: string;
}

export interface ArchivalSignatureManifest {
  manifestVersion: "1.0";
  orgId: string;
  workspaceId: string;
  docId: string;
  currentState: RecordLockState;
  contentSha256: string;
  signatures: ElectronicSignatureRecord[];
  manifestSha256: string;
  generatedAt: string;
}

export class SignatureWorkflowError extends Error {
  readonly statusCode: number;
  readonly code: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = "SignatureWorkflowError";
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface StepUpVerifier {
  verify(userId: string, proof: StepUpProof): Promise<boolean>;
}

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function decodeBase32Secret(raw: string): Buffer | null {
  const clean = raw.replace(/[\s=-]+/g, "").toUpperCase();
  if (clean.length < 8 || !/^[A-Z2-7]+$/.test(clean)) {
    return null;
  }
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const idx = BASE32_ALPHABET.indexOf(ch);
    if (idx === -1) return null;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

/** Generate a 6-digit RFC 6238 / RFC 4226 TOTP code (30s step, HMAC-SHA1). */
export function generateTotpCode(
  secret: string | Buffer,
  timestampMs = Date.now(),
  stepSeconds = 30,
  digits = 6,
): string {
  const counter = Math.floor(timestampMs / 1000 / stepSeconds);
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(BigInt(counter));
  const keyBuf = Buffer.isBuffer(secret)
    ? secret
    : (decodeBase32Secret(secret) ?? Buffer.from(secret, "utf8"));
  const hmac = crypto.createHmac("sha1", keyBuf).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const codeInt =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(codeInt % 10 ** digits).padStart(digits, "0");
}

/**
 * Verifies user step-up credentials using scrypt password digests or RFC 6238 TOTP tokens
 * with constant-time comparison and per-user step replay protection.
 * NOTE: `"webauthn"` and `"oidc_acr"` are unimplemented in `InMemoryStepUpVerifier` and always return `false`.
 */
export class InMemoryStepUpVerifier implements StepUpVerifier {
  private readonly passwordHashes = new Map<string, string>();
  private readonly totpSecrets = new Map<string, string>();
  private readonly lastAcceptedTotpStep = new Map<string, number>();

  registerPassword(userId: string, password: string): void {
    const salt = crypto.randomBytes(16).toString("hex");
    const derived = crypto.scryptSync(password, salt, 32).toString("hex");
    this.passwordHashes.set(userId, `${salt}:${derived}`);
  }

  registerTotpSecret(userId: string, secret: string): void {
    this.totpSecrets.set(userId, secret);
    this.lastAcceptedTotpStep.delete(userId);
  }

  async verify(userId: string, proof: StepUpProof): Promise<boolean> {
    if (!proof || !proof.credential) return false;

    if (proof.method === "password") {
      const stored = this.passwordHashes.get(userId);
      if (!stored) return false;
      const [salt, expectedHex] = stored.split(":");
      if (!salt || !expectedHex) return false;
      const derived = crypto.scryptSync(proof.credential, salt, 32);
      const expected = Buffer.from(expectedHex, "hex");
      return (
        derived.length === expected.length &&
        crypto.timingSafeEqual(derived, expected)
      );
    }

    if (proof.method === "totp") {
      const secret = this.totpSecrets.get(userId);
      if (!secret) return false;
      const candidate = proof.credential.trim();
      if (!/^\d{6}$/.test(candidate)) return false;

      const stepSeconds = 30;
      const currentStep = Math.floor(Date.now() / 1000 / stepSeconds);
      const lastAccepted = this.lastAcceptedTotpStep.get(userId);
      const candidateBuf = Buffer.from(candidate, "utf8");

      for (const offset of [0, -1, 1]) {
        const step = currentStep + offset;
        if (lastAccepted !== undefined && step <= lastAccepted) {
          continue;
        }
        const expected = generateTotpCode(secret, step * stepSeconds * 1000, stepSeconds, 6);
        const expectedBuf = Buffer.from(expected, "utf8");
        if (
          candidateBuf.length === expectedBuf.length &&
          crypto.timingSafeEqual(candidateBuf, expectedBuf)
        ) {
          this.lastAcceptedTotpStep.set(userId, step);
          return true;
        }
      }
      return false;
    }

    // `"webauthn"` and `"oidc_acr"` require external hardware/IdP verification and are not implemented here.
    return false;
  }
}

export interface TsaSigner {
  stamp(messageImprintSha256: string): TsaTimestampToken;
}

/** Development/example PEN OID only — configure a production organization OID via `PSTASH_TSA_POLICY_OID` when deploying. */
export const DEV_LOCAL_TSA_POLICY_OID = "1.3.6.1.4.1.55555.1.1";

export class LocalTsaSigner implements TsaSigner {
  private readonly authority: string;
  private readonly signingSecret: string;
  private readonly policyOid: string;

  constructor(
    authority = "urn:pstash:local-tsa",
    signingSecret?: string,
    policyOid = DEV_LOCAL_TSA_POLICY_OID,
  ) {
    this.authority = authority;
    if (signingSecret !== undefined) {
      const trimmed = signingSecret.trim();
      if (trimmed === "pstash-tsa-key" || trimmed.length < 16) {
        throw new Error(
          "LocalTsaSigner requires an explicit secret of at least 16 characters (never the legacy placeholder).",
        );
      }
      this.signingSecret = trimmed;
    } else {
      // Ephemeral random dev key when omitted in local tests/development
      this.signingSecret = crypto.randomBytes(32).toString("hex");
    }
    this.policyOid = policyOid;
  }

  stamp(messageImprintSha256: string): TsaTimestampToken {
    const genTime = new Date().toISOString();
    const serialNumber = crypto.randomBytes(8).toString("hex");
    const policyOid = this.policyOid;
    const sigHex = crypto
      .createHmac("sha256", this.signingSecret)
      .update(`${policyOid}|${genTime}|${serialNumber}|${messageImprintSha256}`)
      .digest("hex");

    return {
      policyOid,
      genTime,
      serialNumber,
      messageImprintSha256,
      tsaAuthority: this.authority,
      signatureHex: sigHex,
    };
  }
}

interface TransitionSpec {
  from: RecordLockState;
  to: RecordLockState;
  requiredMeaning: SignatureMeaning;
  requiredPermission:
    | "signature:submit_review"
    | "signature:witness"
    | "signature:lock";
}

const ALLOWED_TRANSITIONS: readonly TransitionSpec[] = [
  {
    from: "draft",
    to: "in_review",
    requiredMeaning: "Author",
    requiredPermission: "signature:submit_review",
  },
  {
    from: "in_review",
    to: "witnessed",
    requiredMeaning: "Reviewer",
    requiredPermission: "signature:witness",
  },
  {
    from: "witnessed",
    to: "locked",
    requiredMeaning: "QA_Approver",
    requiredPermission: "signature:lock",
  },
];

export function computeDocumentContentDigest(doc: MaterializedDocument): string {
  const canonical = canonicalizeJson({
    docId: doc.docId,
    orgId: doc.orgId,
    workspaceId: doc.workspaceId,
    docType: doc.docType,
    fields: doc.fields,
    blocks: doc.blocks,
    vectorClock: doc.vectorClock,
  });
  return crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
}

export class ElectronicSignatureService {
  private readonly states = new Map<string, RecordLockState>();
  private readonly signatures = new Map<string, ElectronicSignatureRecord[]>();
  private readonly manifests = new Map<string, ArchivalSignatureManifest>();
  private readonly docLocks = new Map<string, Promise<void>>();
  private readonly stepUpVerifier: StepUpVerifier;
  private readonly auditStore: AuditChainStore;
  private readonly tsaSigner?: TsaSigner;
  private readonly enforceDistinctWitness: boolean;

  constructor(params: {
    stepUpVerifier: StepUpVerifier;
    auditStore: AuditChainStore;
    tsaSigner?: TsaSigner;
    enforceDistinctWitness?: boolean;
  }) {
    this.stepUpVerifier = params.stepUpVerifier;
    this.auditStore = params.auditStore;
    this.tsaSigner = params.tsaSigner;
    this.enforceDistinctWitness = params.enforceDistinctWitness ?? true;
  }

  private key(orgId: string, workspaceId: string, docId: string): string {
    return JSON.stringify([orgId, workspaceId, docId]);
  }

  private async withDocumentLock<T>(
    key: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const previous = this.docLocks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.docLocks.set(key, current);
    await previous;
    try {
      return await fn();
    } finally {
      if (this.docLocks.get(key) === current) {
        this.docLocks.delete(key);
      }
      release();
    }
  }

  getState(orgId: string, workspaceId: string, docId: string): RecordLockState {
    return this.states.get(this.key(orgId, workspaceId, docId)) ?? "draft";
  }

  isLocked(orgId: string, workspaceId: string, docId: string): boolean {
    return this.getState(orgId, workspaceId, docId) === "locked";
  }

  getSignatures(
    orgId: string,
    workspaceId: string,
    docId: string,
  ): ElectronicSignatureRecord[] {
    return structuredClone(
      this.signatures.get(this.key(orgId, workspaceId, docId)) ?? [],
    );
  }

  getManifest(
    orgId: string,
    workspaceId: string,
    docId: string,
  ): ArchivalSignatureManifest | null {
    const manifest = this.manifests.get(this.key(orgId, workspaceId, docId));
    return manifest ? structuredClone(manifest) : null;
  }

  async signAndTransition(params: {
    principal: AuthPrincipal;
    document: MaterializedDocument;
    resolveDocument?: () => MaterializedDocument;
    targetState: RecordLockState;
    meaning: SignatureMeaning;
    stepUp: StepUpProof;
    reasonForChange: string;
    includeTsaTimestamp?: boolean;
    expectedContentSha256?: string;
  }): Promise<{
    signature: ElectronicSignatureRecord;
    manifest: ArchivalSignatureManifest;
    state: RecordLockState;
  }> {
    const {
      principal,
      document,
      resolveDocument,
      targetState,
      meaning,
      stepUp,
      reasonForChange,
    } = params;
    const { orgId, workspaceId, docId } = document;
    const k = this.key(orgId, workspaceId, docId);

    return this.withDocumentLock(k, async () => {
      const validateTransitionPreconditions = (
        docSnapshot: MaterializedDocument,
      ): {
        currentState: RecordLockState;
        existingSigs: ElectronicSignatureRecord[];
        contentSha256: string;
      } => {
        const currentState = this.getState(orgId, workspaceId, docId);

        if (currentState === "locked") {
          throw new SignatureWorkflowError(
            423,
            "document_locked",
            `Document '${docId}' is locked and cannot accept new signatures or transitions`,
          );
        }

        const spec = ALLOWED_TRANSITIONS.find(
          (t) => t.from === currentState && t.to === targetState,
        );
        if (!spec) {
          throw new SignatureWorkflowError(
            409,
            "invalid_state_transition",
            `Invalid signature transition '${currentState}' -> '${targetState}'`,
          );
        }

        if (spec.requiredMeaning !== meaning) {
          throw new SignatureWorkflowError(
            422,
            "invalid_signature_meaning",
            `Transition '${currentState}' -> '${targetState}' requires meaning '${spec.requiredMeaning}', got '${meaning}'`,
          );
        }

        assertPermission(principal, spec.requiredPermission);

        const existingSigs = this.signatures.get(k) ?? [];
        if (this.enforceDistinctWitness) {
          if (
            targetState === "witnessed" &&
            existingSigs.some(
              (s) => s.meaning === "Author" && s.signerId === principal.userId,
            )
          ) {
            throw new SignatureWorkflowError(
              403,
              "witness_separation_of_duty",
              "21 CFR Part 11 separation of duty: Author cannot witness their own record",
            );
          }
          if (
            targetState === "locked" &&
            existingSigs.some(
              (s) =>
                (s.meaning === "Author" || s.meaning === "Reviewer") &&
                s.signerId === principal.userId,
            )
          ) {
            throw new SignatureWorkflowError(
              403,
              "qa_separation_of_duty",
              "21 CFR Part 11 separation of duty: QA_Approver must be distinct from Author and Reviewer",
            );
          }
        }

        if (!reasonForChange || !reasonForChange.trim()) {
          throw new SignatureWorkflowError(
            422,
            "missing_reason_for_change",
            "reasonForChange is required for electronic signature execution",
          );
        }

        const contentSha256 = computeDocumentContentDigest(docSnapshot);
        if (
          existingSigs.length > 0 &&
          existingSigs.some((sig) => sig.contentSha256 !== contentSha256)
        ) {
          throw new SignatureWorkflowError(
            409,
            "document_digest_mismatch",
            `Document '${docId}' was modified after prior signature; content digest does not match existing signature chain`,
          );
        }

        return { currentState, existingSigs, contentSha256 };
      };

      const initialDoc = resolveDocument ? resolveDocument() : document;
      const { contentSha256: initialContentSha256 } =
        validateTransitionPreconditions(initialDoc);
      if (
        params.expectedContentSha256 &&
        params.expectedContentSha256.toLowerCase() !== initialContentSha256
      ) {
        throw new SignatureWorkflowError(
          409,
          "document_digest_mismatch",
          `Document '${docId}' content digest does not match expectedContentSha256`,
        );
      }

      const stepUpOk = await this.stepUpVerifier.verify(principal.userId, stepUp);
      if (!stepUpOk) {
        throw new SignatureWorkflowError(
          401,
          "step_up_failed",
          "Step-up re-authentication verification failed",
        );
      }

      // Re-read state, signature chain, and document digest after async step-up verification
      // and ensure the document did not mutate mid-flight while step-up was pending.
      const latestDoc = resolveDocument ? resolveDocument() : document;
      const { currentState, existingSigs, contentSha256 } =
        validateTransitionPreconditions(latestDoc);
      if (contentSha256 !== initialContentSha256) {
        throw new SignatureWorkflowError(
          409,
          "document_digest_mismatch",
          `Document '${docId}' was modified during step-up verification; re-review content and retry signing`,
        );
      }

      const signedAt = new Date().toISOString();
      const prevSigHash =
        existingSigs.length === 0
          ? "0".repeat(64)
          : existingSigs[existingSigs.length - 1].sigHash;

      const tsaToken =
        params.includeTsaTimestamp !== false && this.tsaSigner
          ? this.tsaSigner.stamp(contentSha256)
          : undefined;

      const sigPreimage = canonicalizeJson({
        orgId,
        workspaceId,
        docId,
        fromState: currentState,
        toState: targetState,
        meaning,
        signerId: principal.userId,
        signerEmail: principal.email,
        stepUpMethod: stepUp.method,
        contentSha256,
        prevSigHash,
        signedAt,
      });
      const sigHash = crypto
        .createHash("sha256")
        .update(sigPreimage, "utf8")
        .digest("hex");

      const preliminaryRecord: ElectronicSignatureRecord = {
        id: crypto.randomUUID(),
        orgId,
        workspaceId,
        docId,
        fromState: currentState,
        toState: targetState,
        meaning,
        signerId: principal.userId,
        signerName: principal.displayName,
        signerEmail: principal.email,
        stepUpMethod: stepUp.method,
        stepUpVerifiedAt: signedAt,
        contentSha256,
        manifestSha256: "",
        prevSigHash,
        sigHash,
        ...(tsaToken ? { tsaToken } : {}),
        signedAt,
      };

      const nextSigs = [...existingSigs, preliminaryRecord];
      const manifestBody = {
        manifestVersion: "1.0" as const,
        orgId,
        workspaceId,
        docId,
        currentState: targetState,
        contentSha256,
        signatures: nextSigs.map((s) => ({
          id: s.id,
          fromState: s.fromState,
          toState: s.toState,
          meaning: s.meaning,
          signerId: s.signerId,
          signerName: s.signerName,
          signerEmail: s.signerEmail,
          stepUpMethod: s.stepUpMethod,
          contentSha256: s.contentSha256,
          prevSigHash: s.prevSigHash,
          sigHash: s.sigHash,
          tsaToken: s.tsaToken ?? null,
          signedAt: s.signedAt,
        })),
        generatedAt: signedAt,
      };
      const manifestSha256 = crypto
        .createHash("sha256")
        .update(canonicalizeJson(manifestBody), "utf8")
        .digest("hex");

      preliminaryRecord.manifestSha256 = manifestSha256;

      const manifest: ArchivalSignatureManifest = {
        manifestVersion: "1.0",
        orgId,
        workspaceId,
        docId,
        currentState: targetState,
        contentSha256,
        signatures: nextSigs,
        manifestSha256,
        generatedAt: signedAt,
      };

      this.states.set(k, targetState);
      this.signatures.set(k, nextSigs);
      this.manifests.set(k, manifest);

      this.auditStore.append({
        orgId,
        workspaceId,
        actorId: principal.userId,
        actorName: principal.displayName,
        timestamp: signedAt,
        entityType: "electronic_signature",
        entityId: docId,
        action: `signature_transition_${currentState}_to_${targetState}`,
        before: { state: currentState },
        after: {
          state: targetState,
          meaning,
          contentSha256,
          manifestSha256,
          sigHash,
        },
        reasonForChange: reasonForChange.trim(),
      });

      return {
        signature: structuredClone(preliminaryRecord),
        manifest: structuredClone(manifest),
        state: targetState,
      };
    });
  }
}
