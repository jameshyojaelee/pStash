import crypto from "node:crypto";

export const AUDIT_GENESIS_HASH = "0".repeat(64);

export interface AuditEventInput {
  orgId: string;
  workspaceId: string;
  actorId: string;
  actorName?: string;
  timestamp?: string;
  entityType: string;
  entityId: string;
  action: string;
  before?: unknown;
  after?: unknown;
  reasonForChange: string;
}

export interface AuditEvent {
  seq: number;
  id: string;
  orgId: string;
  workspaceId: string;
  actorId: string;
  actorName?: string;
  timestamp: string;
  entityType: string;
  entityId: string;
  action: string;
  beforeJson: string;
  afterJson: string;
  reasonForChange: string;
  prevHash: string;
  eventHash: string;
}

export interface AuditVerificationError {
  seq: number;
  id: string;
  kind: "seq_gap" | "prev_hash_mismatch" | "event_hash_mismatch";
  expected: string;
  actual: string;
  message: string;
}

export interface AuditVerificationResult {
  valid: boolean;
  totalEvents: number;
  headHash: string;
  firstBrokenSeq?: number;
  errors: AuditVerificationError[];
}

function canonicalizeJsonInternal(value: unknown, ancestors: Set<object>): string {
  if (value === undefined) return "null";
  if (value instanceof Date) {
    return JSON.stringify(value.toISOString());
  }
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (ancestors.has(value)) {
    throw new TypeError("Cannot canonicalize circular JSON structure");
  }
  const maybeToJson = (value as { toJSON?: unknown }).toJSON;
  if (typeof maybeToJson === "function") {
    ancestors.add(value);
    try {
      return canonicalizeJsonInternal(
        (maybeToJson as () => unknown).call(value),
        ancestors,
      );
    } finally {
      ancestors.delete(value);
    }
  }
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return `[${value.map((item) => canonicalizeJsonInternal(item, ancestors)).join(",")}]`;
    }
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort();
    const entries = keys.map(
      (k) => `${JSON.stringify(k)}:${canonicalizeJsonInternal(obj[k], ancestors)}`,
    );
    return `{${entries.join(",")}}`;
  } finally {
    ancestors.delete(value);
  }
}

export function canonicalizeJson(value: unknown): string {
  return canonicalizeJsonInternal(value, new Set<object>());
}

/**
 * 21 CFR Part 11 hash formula:
 * SHA256(JSON.stringify([prevHash, seq, id, orgId, workspaceId, actorId, actorName, timestamp, entityType, entityId, action, beforeJson, afterJson, reasonForChange]))
 */
export function computeAuditEventHash(event: {
  prevHash: string;
  seq: number;
  id?: string;
  orgId?: string;
  actorId: string;
  actorName?: string;
  timestamp: string;
  workspaceId: string;
  entityType: string;
  entityId: string;
  action: string;
  beforeJson: string;
  afterJson: string;
  reasonForChange: string;
}): string {
  const preimage = JSON.stringify([
    event.prevHash,
    String(event.seq),
    event.id ?? "",
    event.orgId ?? "",
    event.workspaceId,
    event.actorId,
    event.actorName ?? "",
    event.timestamp,
    event.entityType,
    event.entityId,
    event.action,
    event.beforeJson,
    event.afterJson,
    event.reasonForChange,
  ]);
  return crypto.createHash("sha256").update(preimage, "utf8").digest("hex");
}

export function verifyAuditChain(
  events: readonly AuditEvent[],
): AuditVerificationResult {
  const errors: AuditVerificationError[] = [];
  let expectedPrevHash = AUDIT_GENESIS_HASH;
  let headHash = AUDIT_GENESIS_HASH;

  for (let i = 0; i < events.length; i++) {
    const ev = events[i];
    const expectedSeq = i + 1;

    if (ev.seq !== expectedSeq) {
      errors.push({
        seq: ev.seq,
        id: ev.id,
        kind: "seq_gap",
        expected: String(expectedSeq),
        actual: String(ev.seq),
        message: `Expected seq ${expectedSeq} at index ${i}, found ${ev.seq}`,
      });
    }

    if (ev.prevHash !== expectedPrevHash) {
      errors.push({
        seq: ev.seq,
        id: ev.id,
        kind: "prev_hash_mismatch",
        expected: expectedPrevHash,
        actual: ev.prevHash,
        message: `Chain link broken at seq ${ev.seq}: prevHash mismatch`,
      });
    }

    const recomputed = computeAuditEventHash(ev);
    if (recomputed !== ev.eventHash) {
      errors.push({
        seq: ev.seq,
        id: ev.id,
        kind: "event_hash_mismatch",
        expected: recomputed,
        actual: ev.eventHash,
        message: `Tampering detected at seq ${ev.seq}: eventHash does not match canonical payload`,
      });
    }

    expectedPrevHash = ev.eventHash;
    headHash = ev.eventHash;
  }

  return {
    valid: errors.length === 0,
    totalEvents: events.length,
    headHash,
    ...(errors.length > 0 ? { firstBrokenSeq: errors[0].seq } : {}),
    errors,
  };
}

export interface AuditBackingStore {
  getChain(orgId: string, workspaceId: string): AuditEvent[];
  appendEvent(orgId: string, workspaceId: string, event: AuditEvent): void;
}

export class InMemoryAuditBackingStore implements AuditBackingStore {
  private readonly chains = new Map<string, AuditEvent[]>();

  private key(orgId: string, workspaceId: string): string {
    return JSON.stringify([orgId, workspaceId]);
  }

  getChain(orgId: string, workspaceId: string): AuditEvent[] {
    const k = this.key(orgId, workspaceId);
    let chain = this.chains.get(k);
    if (!chain) {
      chain = [];
      this.chains.set(k, chain);
    }
    return chain;
  }

  appendEvent(orgId: string, workspaceId: string, event: AuditEvent): void {
    this.getChain(orgId, workspaceId).push(event);
  }
}

export class AuditChainStore {
  private readonly backing: AuditBackingStore;

  constructor(backing: AuditBackingStore = new InMemoryAuditBackingStore()) {
    this.backing = backing;
  }

  append(input: AuditEventInput): AuditEvent {
    const reason = input.reasonForChange?.trim();
    if (!reason) {
      throw new Error(
        "21 CFR Part 11 violation: reasonForChange is required and cannot be empty",
      );
    }

    const chain = this.backing.getChain(input.orgId, input.workspaceId);
    const seq = chain.length + 1;
    const prevHash =
      chain.length === 0 ? AUDIT_GENESIS_HASH : chain[chain.length - 1].eventHash;
    const timestamp = input.timestamp ?? new Date().toISOString();
    const beforeJson = canonicalizeJson(input.before ?? null);
    const afterJson = canonicalizeJson(input.after ?? null);

    const id = crypto.randomUUID();
    const unsigned = {
      prevHash,
      seq,
      id,
      orgId: input.orgId,
      actorId: input.actorId,
      actorName: input.actorName ?? "",
      timestamp,
      workspaceId: input.workspaceId,
      entityType: input.entityType,
      entityId: input.entityId,
      action: input.action,
      beforeJson,
      afterJson,
      reasonForChange: reason,
    };

    const event: AuditEvent = {
      seq,
      id,
      orgId: input.orgId,
      workspaceId: input.workspaceId,
      actorId: input.actorId,
      ...(input.actorName ? { actorName: input.actorName } : {}),
      timestamp,
      entityType: input.entityType,
      entityId: input.entityId,
      action: input.action,
      beforeJson,
      afterJson,
      reasonForChange: reason,
      prevHash,
      eventHash: computeAuditEventHash(unsigned),
    };

    this.backing.appendEvent(input.orgId, input.workspaceId, event);
    return structuredClone(event);
  }

  list(
    orgId: string,
    workspaceId: string,
    filter?: { entityType?: string; entityId?: string; limit?: number },
  ): AuditEvent[] {
    let items = this.backing
      .getChain(orgId, workspaceId)
      .map((e) => structuredClone(e));

    if (filter?.entityType) {
      items = items.filter((e) => e.entityType === filter.entityType);
    }
    if (filter?.entityId) {
      items = items.filter((e) => e.entityId === filter.entityId);
    }
    if (filter?.limit && filter.limit > 0) {
      items = items.slice(-filter.limit);
    }
    return items;
  }

  verify(orgId: string, workspaceId: string): AuditVerificationResult {
    const chain = this.backing.getChain(orgId, workspaceId);
    return verifyAuditChain(chain);
  }
}

const CSV_FORMULA_TRIGGER_RE = /^[=+\-@\t\r]/;

function escapeCsvCell(value: string): string {
  const safe = CSV_FORMULA_TRIGGER_RE.test(value) ? `'${value}` : value;
  if (
    safe.includes(",") ||
    safe.includes('"') ||
    safe.includes("\n") ||
    safe.includes("\r")
  ) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

export function exportAuditCsv(events: readonly AuditEvent[]): string {
  const header = [
    "seq",
    "id",
    "org_id",
    "workspace_id",
    "timestamp",
    "actor_id",
    "actor_name",
    "entity_type",
    "entity_id",
    "action",
    "reason_for_change",
    "before_json",
    "after_json",
    "prev_hash",
    "event_hash",
  ].join(",");

  const rows = events.map((e) =>
    [
      String(e.seq),
      e.id,
      e.orgId,
      e.workspaceId,
      e.timestamp,
      e.actorId,
      e.actorName ?? "",
      e.entityType,
      e.entityId,
      e.action,
      e.reasonForChange,
      e.beforeJson,
      e.afterJson,
      e.prevHash,
      e.eventHash,
    ]
      .map(escapeCsvCell)
      .join(","),
  );

  return [header, ...rows].join("\n");
}

export function exportAuditJson(events: readonly AuditEvent[]): string {
  const verification = verifyAuditChain(events);
  return JSON.stringify(
    {
      schema: "pstash.part11.audit_export.v1",
      exportedAt: new Date().toISOString(),
      verification,
      events,
    },
    null,
    2,
  );
}
