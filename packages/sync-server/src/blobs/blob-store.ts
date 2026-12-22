import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

export interface BlobMetadata {
  sha256: string;
  orgId: string;
  workspaceId: string;
  contentType: string;
  byteLength: number;
  originalFilename?: string;
  createdBy: string;
  createdAt: string;
  storageBackend: "local" | "s3";
  storageKey: string;
}

export interface PutBlobInput {
  orgId: string;
  workspaceId: string;
  data: Buffer | Uint8Array;
  contentType: string;
  originalFilename?: string;
  createdBy: string;
  expectedSha256?: string;
}

export interface BlobStore {
  put(input: PutBlobInput): Promise<BlobMetadata>;
  get(
    orgId: string,
    workspaceId: string,
    sha256: string,
  ): Promise<{ metadata: BlobMetadata; data: Buffer } | null>;
  head(
    orgId: string,
    workspaceId: string,
    sha256: string,
  ): Promise<BlobMetadata | null>;
  verify(
    orgId: string,
    workspaceId: string,
    sha256: string,
  ): Promise<{ valid: boolean; actualSha256?: string }>;
}

export class BlobIntegrityError extends Error {
  readonly statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.name = "BlobIntegrityError";
    this.statusCode = statusCode;
  }
}

export function sha256Hex(data: Buffer | Uint8Array): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function assertValidSha256Hex(sha256: string): void {
  if (!/^[a-f0-9]{64}$/.test(sha256)) {
    throw new BlobIntegrityError(400, `Invalid SHA-256 digest '${sha256}'`);
  }
}

function assertSafeSegment(segment: string, label: string): void {
  if (!/^[a-zA-Z0-9._-]+$/.test(segment) || segment === "." || segment === "..") {
    throw new BlobIntegrityError(400, `Unsafe ${label} identifier '${segment}'`);
  }
}

/**
 * Local content-addressed filesystem blob store.
 * Writes payloads atomically and enforces per-tenant isolation + SHA-256 verification.
 */
export class LocalFsBlobStore implements BlobStore {
  private readonly rootDir: string;

  constructor(rootDir: string) {
    this.rootDir = path.resolve(rootDir);
  }

  private objectPaths(orgId: string, workspaceId: string, sha256: string): {
    dir: string;
    dataPath: string;
    metaPath: string;
    storageKey: string;
  } {
    assertSafeSegment(orgId, "orgId");
    assertSafeSegment(workspaceId, "workspaceId");
    assertValidSha256Hex(sha256);
    const shard = sha256.slice(0, 2);
    const dir = path.join(this.rootDir, "objects", orgId, workspaceId, shard);
    return {
      dir,
      dataPath: path.join(dir, sha256),
      metaPath: path.join(dir, `${sha256}.meta.json`),
      storageKey: `${orgId}/${workspaceId}/${shard}/${sha256}`,
    };
  }

  async put(input: PutBlobInput): Promise<BlobMetadata> {
    const buf = Buffer.isBuffer(input.data) ? input.data : Buffer.from(input.data);
    const digest = sha256Hex(buf);
    if (input.expectedSha256 && input.expectedSha256.toLowerCase() !== digest) {
      throw new BlobIntegrityError(
        422,
        `SHA-256 mismatch: expected ${input.expectedSha256}, got ${digest}`,
      );
    }

    const { dir, dataPath, metaPath, storageKey } = this.objectPaths(
      input.orgId,
      input.workspaceId,
      digest,
    );
    await fs.mkdir(dir, { recursive: true });

    const existing = await this.head(input.orgId, input.workspaceId, digest);
    if (existing) {
      return existing;
    }

    const metadata: BlobMetadata = {
      sha256: digest,
      orgId: input.orgId,
      workspaceId: input.workspaceId,
      contentType: input.contentType,
      byteLength: buf.byteLength,
      ...(input.originalFilename ? { originalFilename: input.originalFilename } : {}),
      createdBy: input.createdBy,
      createdAt: new Date().toISOString(),
      storageBackend: "local",
      storageKey,
    };

    const tmpData = `${dataPath}.${crypto.randomUUID()}.tmp`;
    const tmpMeta = `${metaPath}.${crypto.randomUUID()}.tmp`;
    await fs.writeFile(tmpData, buf);
    await fs.rename(tmpData, dataPath);
    await fs.writeFile(tmpMeta, JSON.stringify(metadata, null, 2), "utf8");
    await fs.rename(tmpMeta, metaPath);

    return metadata;
  }

  async head(
    orgId: string,
    workspaceId: string,
    sha256: string,
  ): Promise<BlobMetadata | null> {
    const { metaPath } = this.objectPaths(orgId, workspaceId, sha256);
    try {
      const raw = await fs.readFile(metaPath, "utf8");
      return JSON.parse(raw) as BlobMetadata;
    } catch {
      return null;
    }
  }

  async get(
    orgId: string,
    workspaceId: string,
    sha256: string,
  ): Promise<{ metadata: BlobMetadata; data: Buffer } | null> {
    const { dataPath } = this.objectPaths(orgId, workspaceId, sha256);
    const metadata = await this.head(orgId, workspaceId, sha256);
    if (!metadata) return null;
    try {
      const data = await fs.readFile(dataPath);
      const actual = sha256Hex(data);
      if (actual !== sha256) {
        throw new BlobIntegrityError(
          500,
          `Stored blob corruption detected for ${sha256}: actual ${actual}`,
        );
      }
      return { metadata, data };
    } catch (err) {
      if (err instanceof BlobIntegrityError) throw err;
      return null;
    }
  }

  async verify(
    orgId: string,
    workspaceId: string,
    sha256: string,
  ): Promise<{ valid: boolean; actualSha256?: string }> {
    const { dataPath } = this.objectPaths(orgId, workspaceId, sha256);
    try {
      const data = await fs.readFile(dataPath);
      const actual = sha256Hex(data);
      return { valid: actual === sha256, actualSha256: actual };
    } catch {
      return { valid: false };
    }
  }
}

export interface S3BlobStoreConfig {
  endpoint: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle?: boolean;
  fetchImpl?: typeof fetch;
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac("sha256", key).update(data, "utf8").digest();
}

function signAwsV4Headers(params: {
  method: "PUT" | "GET" | "HEAD";
  url: URL;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  payloadHash: string;
  extraHeaders?: Record<string, string>;
  now?: Date;
}): Record<string, string> {
  const now = params.now ?? new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const service = "s3";

  const headers: Record<string, string> = {
    host: params.url.host,
    "x-amz-content-sha256": params.payloadHash,
    "x-amz-date": amzDate,
    ...(params.extraHeaders ?? {}),
  };

  const sortedKeys = Object.keys(headers)
    .map((k) => k.toLowerCase())
    .sort();
  const lowerMap = new Map<string, string>();
  for (const [k, v] of Object.entries(headers)) {
    lowerMap.set(k.toLowerCase(), v.trim());
  }

  const canonicalHeaders = sortedKeys
    .map((k) => `${k}:${lowerMap.get(k) ?? ""}\n`)
    .join("");
  const signedHeaders = sortedKeys.join(";");

  const canonicalRequest = [
    params.method,
    params.url.pathname,
    params.url.searchParams.toString(),
    canonicalHeaders,
    signedHeaders,
    params.payloadHash,
  ].join("\n");

  const credentialScope = `${dateStamp}/${params.region}/${service}/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    crypto.createHash("sha256").update(canonicalRequest, "utf8").digest("hex"),
  ].join("\n");

  const kDate = hmacSha256(`AWS4${params.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, params.region);
  const kService = hmacSha256(kRegion, service);
  const kSigning = hmacSha256(kService, "aws4_request");
  const signature = hmacSha256(kSigning, stringToSign).toString("hex");

  const authorization =
    `AWS4-HMAC-SHA256 Credential=${params.accessKeyId}/${credentialScope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  return {
    ...headers,
    Authorization: authorization,
  };
}

/**
 * S3/MinIO-compatible HTTP blob store using AWS Signature Version 4.
 * Stores content-addressed payloads under `<orgId>/<workspaceId>/<sha256[0..1]>/<sha256>`.
 */
export class S3HttpBlobStore implements BlobStore {
  private readonly cfg: S3BlobStoreConfig;
  private readonly fetchFn: typeof fetch;
  private readonly metadataIndex = new Map<string, BlobMetadata>();

  constructor(cfg: S3BlobStoreConfig) {
    this.cfg = cfg;
    this.fetchFn = cfg.fetchImpl ?? globalThis.fetch;
  }

  private objectKey(orgId: string, workspaceId: string, sha256: string): string {
    assertSafeSegment(orgId, "orgId");
    assertSafeSegment(workspaceId, "workspaceId");
    assertValidSha256Hex(sha256);
    return `${orgId}/${workspaceId}/${sha256.slice(0, 2)}/${sha256}`;
  }

  private buildUrl(key: string): URL {
    const base = new URL(this.cfg.endpoint);
    if (this.cfg.forcePathStyle ?? true) {
      base.pathname = `${base.pathname.replace(/\/$/, "")}/${this.cfg.bucket}/${key}`;
    } else {
      base.hostname = `${this.cfg.bucket}.${base.hostname}`;
      base.pathname = `/${key}`;
    }
    return base;
  }

  async put(input: PutBlobInput): Promise<BlobMetadata> {
    const buf = Buffer.isBuffer(input.data) ? input.data : Buffer.from(input.data);
    const digest = sha256Hex(buf);
    if (input.expectedSha256 && input.expectedSha256.toLowerCase() !== digest) {
      throw new BlobIntegrityError(
        422,
        `SHA-256 mismatch: expected ${input.expectedSha256}, got ${digest}`,
      );
    }

    const key = this.objectKey(input.orgId, input.workspaceId, digest);
    const url = this.buildUrl(key);
    const headers = signAwsV4Headers({
      method: "PUT",
      url,
      region: this.cfg.region,
      accessKeyId: this.cfg.accessKeyId,
      secretAccessKey: this.cfg.secretAccessKey,
      payloadHash: digest,
      extraHeaders: {
        "content-type": input.contentType,
        "x-amz-meta-pstash-org": input.orgId,
        "x-amz-meta-pstash-workspace": input.workspaceId,
      },
    });

    const resp = await this.fetchFn(url, {
      method: "PUT",
      headers,
      body: new Uint8Array(buf),
    });
    if (!resp.ok) {
      throw new BlobIntegrityError(
        502,
        `S3 PUT failed with status ${resp.status}: ${await resp.text()}`,
      );
    }

    const metadata: BlobMetadata = {
      sha256: digest,
      orgId: input.orgId,
      workspaceId: input.workspaceId,
      contentType: input.contentType,
      byteLength: buf.byteLength,
      ...(input.originalFilename ? { originalFilename: input.originalFilename } : {}),
      createdBy: input.createdBy,
      createdAt: new Date().toISOString(),
      storageBackend: "s3",
      storageKey: key,
    };
    this.metadataIndex.set(key, metadata);
    return metadata;
  }

  async head(
    orgId: string,
    workspaceId: string,
    sha256: string,
  ): Promise<BlobMetadata | null> {
    const key = this.objectKey(orgId, workspaceId, sha256);
    const cached = this.metadataIndex.get(key);
    if (cached) return cached;

    const url = this.buildUrl(key);
    const emptyHash = sha256Hex(Buffer.alloc(0));
    const headers = signAwsV4Headers({
      method: "HEAD",
      url,
      region: this.cfg.region,
      accessKeyId: this.cfg.accessKeyId,
      secretAccessKey: this.cfg.secretAccessKey,
      payloadHash: emptyHash,
    });
    const resp = await this.fetchFn(url, { method: "HEAD", headers });
    if (resp.status === 404) return null;
    if (!resp.ok) {
      throw new BlobIntegrityError(502, `S3 HEAD failed with status ${resp.status}`);
    }
    const contentLength = Number(resp.headers.get("content-length") ?? "0");
    return {
      sha256,
      orgId,
      workspaceId,
      contentType: resp.headers.get("content-type") ?? "application/octet-stream",
      byteLength: Number.isFinite(contentLength) ? contentLength : 0,
      createdBy: "s3",
      createdAt: resp.headers.get("last-modified") ?? new Date().toISOString(),
      storageBackend: "s3",
      storageKey: key,
    };
  }

  async get(
    orgId: string,
    workspaceId: string,
    sha256: string,
  ): Promise<{ metadata: BlobMetadata; data: Buffer } | null> {
    const key = this.objectKey(orgId, workspaceId, sha256);
    const url = this.buildUrl(key);
    const emptyHash = sha256Hex(Buffer.alloc(0));
    const headers = signAwsV4Headers({
      method: "GET",
      url,
      region: this.cfg.region,
      accessKeyId: this.cfg.accessKeyId,
      secretAccessKey: this.cfg.secretAccessKey,
      payloadHash: emptyHash,
    });

    const resp = await this.fetchFn(url, { method: "GET", headers });
    if (resp.status === 404) return null;
    if (!resp.ok) {
      throw new BlobIntegrityError(502, `S3 GET failed with status ${resp.status}`);
    }
    const data = Buffer.from(await resp.arrayBuffer());
    const actual = sha256Hex(data);
    if (actual !== sha256) {
      throw new BlobIntegrityError(
        500,
        `S3 blob corruption detected for ${sha256}: actual ${actual}`,
      );
    }

    const metadata: BlobMetadata =
      this.metadataIndex.get(key) ?? {
        sha256,
        orgId,
        workspaceId,
        contentType: resp.headers.get("content-type") ?? "application/octet-stream",
        byteLength: data.byteLength,
        createdBy: "s3",
        createdAt: new Date().toISOString(),
        storageBackend: "s3",
        storageKey: key,
      };
    return { metadata, data };
  }

  async verify(
    orgId: string,
    workspaceId: string,
    sha256: string,
  ): Promise<{ valid: boolean; actualSha256?: string }> {
    const key = this.objectKey(orgId, workspaceId, sha256);
    const url = this.buildUrl(key);
    const emptyHash = sha256Hex(Buffer.alloc(0));
    const headers = signAwsV4Headers({
      method: "GET",
      url,
      region: this.cfg.region,
      accessKeyId: this.cfg.accessKeyId,
      secretAccessKey: this.cfg.secretAccessKey,
      payloadHash: emptyHash,
    });

    try {
      const resp = await this.fetchFn(url, { method: "GET", headers });
      if (!resp.ok) return { valid: false };
      const data = Buffer.from(await resp.arrayBuffer());
      const actual = sha256Hex(data);
      return { valid: actual === sha256, actualSha256: actual };
    } catch {
      return { valid: false };
    }
  }
}
