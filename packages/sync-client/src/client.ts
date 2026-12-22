import {
  PersistentOutboxQueue,
  type CrdtOperation,
  type OutboxEntry,
  type OutboxStorage,
  type SyncDocType,
  type VectorClock,
} from "./outbox";

export interface PresenceEntry {
  clientId: string;
  userId: string;
  displayName: string;
  cursor?: { blockId?: string; offset?: number; positionBp?: number };
  selection?: { start: number; end: number };
  lastSeenAt: string;
}

export interface SequenceConflict {
  docId: string;
  start: number;
  end: number;
  baseSlice: string;
  localSlice: string;
  remoteSlice: string;
  reason: string;
}

export interface LocalDocumentSnapshot {
  docId: string;
  orgId: string;
  workspaceId: string;
  docType: SyncDocType;
  vectorClock: VectorClock;
  fields: Record<string, unknown>;
  blocks: Array<{
    blockId: string;
    afterId: string | null;
    kind: string;
    fields: Record<string, unknown>;
  }>;
  lockState: "draft" | "in_review" | "witnessed" | "locked";
}

export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
}

export type WebSocketFactory = (
  url: string,
  protocols?: string | string[],
) => WebSocketLike;

export interface DeadLetterEntry {
  entry: OutboxEntry;
  status: number;
  error: string;
  deadLetteredAt: string;
}

export interface SyncClientOptions {
  baseUrl: string;
  wsUrl?: string;
  token: string;
  orgId: string;
  workspaceId: string;
  clientId: string;
  outboxStorage?: OutboxStorage;
  fetchImpl?: typeof fetch;
  webSocketFactory?: WebSocketFactory;
  reconnect?: {
    enabled?: boolean;
    baseDelayMs?: number;
    maxDelayMs?: number;
    maxAttempts?: number;
  };
  onDocumentUpdated?: (doc: LocalDocumentSnapshot) => void;
  onPresenceUpdated?: (docId: string, presence: PresenceEntry[]) => void;
  onConflict?: (conflict: SequenceConflict) => void;
  onDeadLetter?: (item: DeadLetterEntry) => void;
  onConnectionStateChange?: (
    state: "disconnected" | "connecting" | "connected" | "reconnecting",
  ) => void;
}

export interface SyncFlushResult {
  pushed: number;
  failed: number;
  deadLettered: number;
  remaining: number;
  errors: Array<{ entryId: string; status?: number; message: string }>;
}

interface InternalLwwDoc {
  docId: string;
  orgId: string;
  workspaceId: string;
  docType: SyncDocType;
  vectorClock: VectorClock;
  maxLamport: number;
  fieldStamps: Record<string, { lamport: number; wallTimeMs: number; clientId: string }>;
  fields: Record<string, unknown>;
  blocks: Record<
    string,
    {
      blockId: string;
      afterId: string | null;
      kind: string;
      createdAt: { lamport: number; wallTimeMs: number; clientId: string };
      deleted: boolean;
      deletedAt?: { lamport: number; wallTimeMs: number; clientId: string };
      isPlaceholder?: boolean;
      fieldStamps: Record<string, { lamport: number; wallTimeMs: number; clientId: string }>;
      fields: Record<string, unknown>;
    }
  >;
  lockState: "draft" | "in_review" | "witnessed" | "locked";
}

const FORBIDDEN_CRDT_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const RFC6455_SUBPROTOCOL_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function isSafeCrdtKey(key: string): boolean {
  return !FORBIDDEN_CRDT_KEYS.has(key);
}

function compareStamp(
  a: { lamport: number; wallTimeMs: number; clientId: string },
  b: { lamport: number; wallTimeMs: number; clientId: string },
): number {
  if (a.lamport !== b.lamport) return a.lamport - b.lamport;
  if (a.wallTimeMs !== b.wallTimeMs) return a.wallTimeMs - b.wallTimeMs;
  if (a.clientId === b.clientId) return 0;
  return a.clientId < b.clientId ? -1 : 1;
}

interface SequenceHunk {
  start: number;
  end: number;
  replacement: string;
}

function findBestSequenceAnchor(
  baseMid: string,
  targetMid: string,
): { basePos: number; targetPos: number; length: number } | null {
  const minLen = Math.min(baseMid.length, targetMid.length);
  if (minLen < 16) return null;

  const maxLen = Math.max(baseMid.length, targetMid.length);
  const k = maxLen >= 8192 ? 24 : maxLen >= 512 ? 16 : 10;
  if (minLen < k) return null;

  const stride = maxLen >= 8192 ? 12 : maxLen >= 512 ? 4 : 1;

  const uniqueTargetPos = new Map<string, number>();
  for (let j = 0; j <= targetMid.length - k; j += stride) {
    const kmer = targetMid.slice(j, j + k);
    const prev = uniqueTargetPos.get(kmer);
    if (prev === undefined) {
      uniqueTargetPos.set(kmer, j);
    } else if (prev !== -1) {
      uniqueTargetPos.set(kmer, -1);
    }
  }

  let bestBase = -1;
  let bestTarget = -1;
  let bestLen = 0;
  let bestDiagDist = Number.POSITIVE_INFINITY;

  const considerCandidate = (i: number, j: number): number => {
    let bStart = i;
    let tStart = j;
    while (
      bStart > 0 &&
      tStart > 0 &&
      baseMid[bStart - 1] === targetMid[tStart - 1]
    ) {
      bStart--;
      tStart--;
    }
    let bEnd = i + k;
    let tEnd = j + k;
    while (
      bEnd < baseMid.length &&
      tEnd < targetMid.length &&
      baseMid[bEnd] === targetMid[tEnd]
    ) {
      bEnd++;
      tEnd++;
    }
    const matchLen = bEnd - bStart;
    const diagDist = Math.abs(
      bStart / baseMid.length - tStart / targetMid.length,
    );
    if (
      matchLen > bestLen ||
      (matchLen === bestLen && diagDist < bestDiagDist)
    ) {
      bestLen = matchLen;
      bestBase = bStart;
      bestTarget = tStart;
      bestDiagDist = diagDist;
    }
    return bEnd;
  };

  let i = 0;
  const limit = baseMid.length - k;
  while (i <= limit) {
    const j = uniqueTargetPos.get(baseMid.slice(i, i + k));
    if (j === undefined || j === -1) {
      i++;
      continue;
    }
    const bEnd = considerCandidate(i, j);
    i = Math.max(i + 1, bEnd);
  }

  if (bestLen < k) {
    const delta = targetMid.length - baseMid.length;
    const diagonals = delta === 0 ? [0] : [0, delta, Math.round(delta / 2)];
    for (const d of diagonals) {
      let b = Math.max(0, -d);
      const bMax = Math.min(baseMid.length, targetMid.length - d);
      while (b < bMax) {
        if (baseMid[b] !== targetMid[b + d]) {
          b++;
          continue;
        }
        const runStart = b;
        while (b < bMax && baseMid[b] === targetMid[b + d]) {
          b++;
        }
        const runLen = b - runStart;
        const tStart = runStart + d;
        const diagDist = Math.abs(
          runStart / baseMid.length - tStart / targetMid.length,
        );
        if (
          runLen > bestLen ||
          (runLen === bestLen && diagDist < bestDiagDist)
        ) {
          bestLen = runLen;
          bestBase = runStart;
          bestTarget = tStart;
          bestDiagDist = diagDist;
        }
      }
    }
  }

  if (bestLen < k && maxLen <= 2048) {
    const multiTargetPos = new Map<string, number[]>();
    for (let j = 0; j <= targetMid.length - k; j += stride) {
      const kmer = targetMid.slice(j, j + k);
      const list = multiTargetPos.get(kmer);
      if (!list) {
        multiTargetPos.set(kmer, [j]);
      } else if (list.length < 4) {
        list.push(j);
      }
    }
    for (let pos = 0; pos <= limit; pos++) {
      const candidates = multiTargetPos.get(baseMid.slice(pos, pos + k));
      if (!candidates) continue;
      let maxEnd = pos + 1;
      for (const j of candidates) {
        const bEnd = considerCandidate(pos, j);
        if (bEnd > maxEnd) maxEnd = bEnd;
      }
      pos = maxEnd - 1;
    }
  }

  if (bestLen < k || bestBase === -1) return null;
  return { basePos: bestBase, targetPos: bestTarget, length: bestLen };
}

function extractSequenceHunks(base: string, target: string): SequenceHunk[] {
  if (base === target) return [];

  const hunks: SequenceHunk[] = [];
  const stack: Array<{ bOffset: number; base: string; target: string }> = [
    { bOffset: 0, base, target },
  ];

  while (stack.length > 0) {
    const item = stack.pop()!;
    const { bOffset, base: curBase, target: curTarget } = item;
    if (curBase === curTarget) continue;

    let prefix = 0;
    const minLen = Math.min(curBase.length, curTarget.length);
    while (prefix < minLen && curBase[prefix] === curTarget[prefix]) {
      prefix++;
    }

    let baseEnd = curBase.length;
    let targetEnd = curTarget.length;
    while (
      baseEnd > prefix &&
      targetEnd > prefix &&
      curBase[baseEnd - 1] === curTarget[targetEnd - 1]
    ) {
      baseEnd--;
      targetEnd--;
    }

    const baseMid = curBase.slice(prefix, baseEnd);
    const targetMid = curTarget.slice(prefix, targetEnd);
    const anchor = findBestSequenceAnchor(baseMid, targetMid);

    if (anchor) {
      const rightBaseStart = prefix + anchor.basePos + anchor.length;
      const rightTargetStart = prefix + anchor.targetPos + anchor.length;
      if (rightBaseStart < baseEnd || rightTargetStart < targetEnd) {
        stack.push({
          bOffset: bOffset + rightBaseStart,
          base: curBase.slice(rightBaseStart, baseEnd),
          target: curTarget.slice(rightTargetStart, targetEnd),
        });
      }
      if (anchor.basePos > 0 || anchor.targetPos > 0) {
        stack.push({
          bOffset: bOffset + prefix,
          base: curBase.slice(prefix, prefix + anchor.basePos),
          target: curTarget.slice(prefix, prefix + anchor.targetPos),
        });
      }
    } else {
      hunks.push({
        start: bOffset + prefix,
        end: bOffset + baseEnd,
        replacement: targetMid,
      });
    }
  }

  return hunks;
}

function hunksOverlap(a: SequenceHunk, b: SequenceHunk): boolean {
  if (a.start === a.end && b.start === b.end) {
    return a.start === b.start;
  }
  if (a.start === a.end) {
    return a.start >= b.start && a.start <= b.end;
  }
  if (b.start === b.end) {
    return b.start >= a.start && b.start <= a.end;
  }
  return a.start < b.end && b.start < a.end;
}

function detectThreeWaySequenceMerge(
  docId: string,
  baseSeq: string,
  localSeq: string,
  remoteSeq: string,
): { conflicts: SequenceConflict[]; merged: string | null } {
  if (localSeq === remoteSeq) return { conflicts: [], merged: localSeq };
  if (localSeq === baseSeq) return { conflicts: [], merged: remoteSeq };
  if (remoteSeq === baseSeq) return { conflicts: [], merged: localSeq };

  const localHunks = extractSequenceHunks(baseSeq, localSeq);
  const remoteHunks = extractSequenceHunks(baseSeq, remoteSeq);

  const conflicts: SequenceConflict[] = [];
  const acceptedHunks: SequenceHunk[] = [];

  for (const lh of localHunks) {
    const overlappingRemote = remoteHunks.filter((rh) => hunksOverlap(lh, rh));
    if (overlappingRemote.length === 0) {
      acceptedHunks.push(lh);
      continue;
    }

    let identical = false;
    for (const rh of overlappingRemote) {
      if (
        lh.start === rh.start &&
        lh.end === rh.end &&
        lh.replacement === rh.replacement
      ) {
        identical = true;
      } else {
        const start = Math.min(lh.start, rh.start);
        const end = Math.max(lh.end, rh.end);
        conflicts.push({
          docId,
          start,
          end,
          baseSlice: baseSeq.slice(start, end),
          localSlice: lh.replacement,
          remoteSlice: rh.replacement,
          reason: `Concurrent overlapping sequence edit at [${start}, ${end})`,
        });
      }
    }
    if (identical) {
      acceptedHunks.push(lh);
    }
  }

  for (const rh of remoteHunks) {
    const overlapsLocal = localHunks.some((lh) => hunksOverlap(lh, rh));
    if (!overlapsLocal) {
      acceptedHunks.push(rh);
    }
  }

  if (conflicts.length > 0) {
    return { conflicts, merged: null };
  }

  const sorted = [...acceptedHunks].sort(
    (a, b) => b.start - a.start || b.end - a.end,
  );
  let merged = baseSeq;
  for (const h of sorted) {
    merged = merged.slice(0, h.start) + h.replacement + merged.slice(h.end);
  }
  return { conflicts: [], merged };
}

/**
 * Offline-first multiplayer CRDT sync client with persistent outbox,
 * exponential-backoff WebSocket reconnection, presence, and 3-way conflict surfacing.
 */
export class PstashSyncClient {
  private readonly baseUrl: string;
  private readonly wsUrl: string;
  private readonly token: string;
  private readonly orgId: string;
  private readonly workspaceId: string;
  private readonly clientId: string;
  private readonly outbox: PersistentOutboxQueue;
  private readonly fetchFn: typeof fetch;
  private readonly wsFactory: WebSocketFactory;
  private readonly reconnectOpts: Required<
    NonNullable<SyncClientOptions["reconnect"]>
  >;

  private readonly docs = new Map<string, InternalLwwDoc>();
  private readonly baseSequences = new Map<string, string>();
  private readonly appliedDeltaIds = new Set<string>();
  private readonly conflicts: SequenceConflict[] = [];
  private readonly deadLetterEntries: DeadLetterEntry[] = [];
  private readonly presenceByDoc = new Map<string, PresenceEntry[]>();
  private readonly subscribedDocs = new Set<string>();

  private lastPulledSeq = 0;
  private readonly lastPulledSeqByDoc = new Map<string, number>();
  private ws: WebSocketLike | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private reconnectAttempt = 0;
  private manualDisconnect = false;

  private readonly onDocumentUpdated?: SyncClientOptions["onDocumentUpdated"];
  private readonly onPresenceUpdated?: SyncClientOptions["onPresenceUpdated"];
  private readonly onConflict?: SyncClientOptions["onConflict"];
  private readonly onDeadLetter?: SyncClientOptions["onDeadLetter"];
  private readonly onConnectionStateChange?: SyncClientOptions["onConnectionStateChange"];

  constructor(options: SyncClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, "");
    this.wsUrl =
      options.wsUrl ??
      this.baseUrl.replace(/^http:/, "ws:").replace(/^https:/, "wss:") + "/ws";
    this.token = options.token;
    this.orgId = options.orgId;
    this.workspaceId = options.workspaceId;
    this.clientId = options.clientId;
    this.outbox = new PersistentOutboxQueue(options.outboxStorage);
    this.fetchFn = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.wsFactory =
      options.webSocketFactory ??
      ((url: string, protocols?: string | string[]) =>
        new globalThis.WebSocket(url, protocols) as unknown as WebSocketLike);
    this.reconnectOpts = {
      enabled: options.reconnect?.enabled ?? true,
      baseDelayMs: options.reconnect?.baseDelayMs ?? 250,
      maxDelayMs: options.reconnect?.maxDelayMs ?? 15_000,
      maxAttempts: options.reconnect?.maxAttempts ?? 12,
    };

    this.onDocumentUpdated = options.onDocumentUpdated;
    this.onPresenceUpdated = options.onPresenceUpdated;
    this.onConflict = options.onConflict;
    this.onDeadLetter = options.onDeadLetter;
    this.onConnectionStateChange = options.onConnectionStateChange;
  }

  private getOrCreateLocalDoc(
    docId: string,
    docType: SyncDocType = "construct_metadata",
  ): InternalLwwDoc {
    let doc = this.docs.get(docId);
    if (!doc) {
      doc = {
        docId,
        orgId: this.orgId,
        workspaceId: this.workspaceId,
        docType,
        vectorClock: Object.create(null) as VectorClock,
        maxLamport: 0,
        fieldStamps: Object.create(null) as InternalLwwDoc["fieldStamps"],
        fields: Object.create(null) as Record<string, unknown>,
        blocks: Object.create(null) as InternalLwwDoc["blocks"],
        lockState: "draft",
      };
      this.docs.set(docId, doc);
    }
    return doc;
  }

  private applyOpsLocally(
    doc: InternalLwwDoc,
    operations: readonly CrdtOperation[],
    incomingClock?: VectorClock,
  ): void {
    for (const op of operations) {
      if (!isSafeCrdtKey(op.stamp.clientId)) continue;
      doc.maxLamport = Math.max(doc.maxLamport, op.stamp.lamport);
      doc.vectorClock[op.stamp.clientId] = Math.max(
        doc.vectorClock[op.stamp.clientId] ?? 0,
        op.stamp.lamport,
      );

      if (op.type === "set_field") {
        if (!isSafeCrdtKey(op.key)) continue;
        const cur = Object.prototype.hasOwnProperty.call(doc.fieldStamps, op.key)
          ? doc.fieldStamps[op.key]
          : undefined;
        if (!cur || compareStamp(op.stamp, cur) > 0) {
          doc.fieldStamps[op.key] = { ...op.stamp };
          doc.fields[op.key] = structuredClone(op.value);
        }
      } else if (op.type === "insert_block") {
        if (!isSafeCrdtKey(op.blockId)) continue;
        if (op.afterId !== null && !isSafeCrdtKey(op.afterId)) continue;
        let blk = Object.prototype.hasOwnProperty.call(doc.blocks, op.blockId)
          ? doc.blocks[op.blockId]
          : undefined;
        if (!blk) {
          blk = {
            blockId: op.blockId,
            afterId: op.afterId,
            kind: op.kind,
            createdAt: { ...op.stamp },
            deleted: false,
            isPlaceholder: false,
            fieldStamps: Object.create(null) as InternalLwwDoc["blocks"][string]["fieldStamps"],
            fields: Object.create(null) as Record<string, unknown>,
          };
          doc.blocks[op.blockId] = blk;
        } else if (blk.isPlaceholder || compareStamp(op.stamp, blk.createdAt) < 0) {
          blk.createdAt = { ...op.stamp };
          blk.afterId = op.afterId;
          blk.kind = op.kind;
          blk.isPlaceholder = false;
        }
        for (const [k, v] of Object.entries(op.fields)) {
          if (!isSafeCrdtKey(k)) continue;
          const cur = Object.prototype.hasOwnProperty.call(blk.fieldStamps, k)
            ? blk.fieldStamps[k]
            : undefined;
          if (!cur || compareStamp(op.stamp, cur) > 0) {
            blk.fieldStamps[k] = { ...op.stamp };
            blk.fields[k] = structuredClone(v);
          }
        }
      } else if (op.type === "update_block_field") {
        if (!isSafeCrdtKey(op.blockId) || !isSafeCrdtKey(op.key)) continue;
        let blk = Object.prototype.hasOwnProperty.call(doc.blocks, op.blockId)
          ? doc.blocks[op.blockId]
          : undefined;
        if (!blk) {
          blk = {
            blockId: op.blockId,
            afterId: null,
            kind: "unknown",
            createdAt: { ...op.stamp },
            deleted: false,
            isPlaceholder: true,
            fieldStamps: Object.create(null) as InternalLwwDoc["blocks"][string]["fieldStamps"],
            fields: Object.create(null) as Record<string, unknown>,
          };
          doc.blocks[op.blockId] = blk;
        }
        const cur = Object.prototype.hasOwnProperty.call(blk.fieldStamps, op.key)
          ? blk.fieldStamps[op.key]
          : undefined;
        if (!cur || compareStamp(op.stamp, cur) > 0) {
          blk.fieldStamps[kOrKey(op.key)] = { ...op.stamp };
          blk.fields[op.key] = structuredClone(op.value);
        }
      } else if (op.type === "delete_block") {
        if (!isSafeCrdtKey(op.blockId)) continue;
        let blk = Object.prototype.hasOwnProperty.call(doc.blocks, op.blockId)
          ? doc.blocks[op.blockId]
          : undefined;
        if (!blk) {
          blk = {
            blockId: op.blockId,
            afterId: null,
            kind: "unknown",
            createdAt: { ...op.stamp },
            deleted: true,
            deletedAt: { ...op.stamp },
            isPlaceholder: true,
            fieldStamps: Object.create(null) as InternalLwwDoc["blocks"][string]["fieldStamps"],
            fields: Object.create(null) as Record<string, unknown>,
          };
          doc.blocks[op.blockId] = blk;
        } else if (!blk.deleted || !blk.deletedAt || compareStamp(op.stamp, blk.deletedAt) > 0) {
          blk.deleted = true;
          blk.deletedAt = { ...op.stamp };
        }
      }
    }
    if (incomingClock) {
      for (const [cid, count] of Object.entries(incomingClock)) {
        if (!isSafeCrdtKey(cid)) continue;
        doc.vectorClock[cid] = Math.max(doc.vectorClock[cid] ?? 0, count);
      }
    }
  }

  getDocumentSnapshot(docId: string): LocalDocumentSnapshot | null {
    const doc = this.docs.get(docId);
    if (!doc) return null;

    const fields: Record<string, unknown> = {};
    for (const key of Object.keys(doc.fields).sort()) {
      if (!isSafeCrdtKey(key)) continue;
      fields[key] = structuredClone(doc.fields[key]);
    }

    const allBlocks = Object.values(doc.blocks);
    const childrenByParent = new Map<string, InternalLwwDoc["blocks"][string][]>();
    const rootKey = "__ROOT__";

    for (const blk of allBlocks) {
      const parentKey =
        blk.afterId && Object.prototype.hasOwnProperty.call(doc.blocks, blk.afterId)
          ? blk.afterId
          : rootKey;
      const list = childrenByParent.get(parentKey) ?? [];
      list.push(blk);
      childrenByParent.set(parentKey, list);
    }

    for (const list of childrenByParent.values()) {
      list.sort((a, b) => {
        const cmp = compareStamp(b.createdAt, a.createdAt);
        if (cmp !== 0) return cmp;
        return a.blockId.localeCompare(b.blockId);
      });
    }

    const blocks: LocalDocumentSnapshot["blocks"] = [];
    const visited = new Set<string>();
    const visitBlock = (child: InternalLwwDoc["blocks"][string]): void => {
      if (visited.has(child.blockId)) return;
      visited.add(child.blockId);
      if (!child.deleted) {
        const blkFields: Record<string, unknown> = {};
        for (const k of Object.keys(child.fields).sort()) {
          if (!isSafeCrdtKey(k)) continue;
          blkFields[k] = structuredClone(child.fields[k]);
        }
        blocks.push({
          blockId: child.blockId,
          afterId: child.afterId,
          kind: child.kind,
          fields: blkFields,
        });
      }
      dfs(child.blockId);
    };
    const dfs = (parentKey: string): void => {
      const children = childrenByParent.get(parentKey);
      if (!children) return;
      for (const child of children) {
        visitBlock(child);
      }
    };
    dfs(rootKey);

    if (visited.size < allBlocks.length) {
      const remaining = allBlocks
        .filter((b) => !visited.has(b.blockId))
        .sort((a, b) => {
          const cmp = compareStamp(b.createdAt, a.createdAt);
          if (cmp !== 0) return cmp;
          return a.blockId.localeCompare(b.blockId);
        });
      for (const blk of remaining) {
        visitBlock(blk);
      }
    }

    const vectorClock: VectorClock = {};
    for (const k of Object.keys(doc.vectorClock).sort()) {
      if (!isSafeCrdtKey(k)) continue;
      vectorClock[k] = doc.vectorClock[k];
    }

    return {
      docId: doc.docId,
      orgId: doc.orgId,
      workspaceId: doc.workspaceId,
      docType: doc.docType,
      vectorClock,
      fields,
      blocks,
      lockState: doc.lockState,
    };
  }

  getConflicts(): SequenceConflict[] {
    return structuredClone(this.conflicts);
  }

  getDeadLetterEntries(): DeadLetterEntry[] {
    return structuredClone(this.deadLetterEntries);
  }

  clearDeadLetterEntries(): void {
    this.deadLetterEntries.length = 0;
  }

  getPresence(docId: string): PresenceEntry[] {
    return structuredClone(this.presenceByDoc.get(docId) ?? []);
  }

  async getPendingOutboxCount(): Promise<number> {
    return this.outbox.size();
  }

  setBaseSequence(docId: string, baseSequence: string): void {
    this.baseSequences.set(docId, baseSequence);
  }

  /**
   * Queues a local offline/online edit into the persistent outbox and updates local CRDT state.
   */
  async enqueueEdit(params: {
    docId: string;
    docType?: SyncDocType;
    operations: Array<
      | { type: "set_field"; key: string; value: unknown }
      | {
          type: "insert_block";
          blockId: string;
          afterId: string | null;
          kind: string;
          fields: Record<string, unknown>;
        }
      | { type: "update_block_field"; blockId: string; key: string; value: unknown }
      | { type: "delete_block"; blockId: string }
    >;
    reasonForChange: string;
  }): Promise<{ entry: OutboxEntry; snapshot: LocalDocumentSnapshot }> {
    const doc = this.getOrCreateLocalDoc(
      params.docId,
      params.docType ?? "construct_metadata",
    );
    if (doc.lockState === "locked") {
      throw new Error(`Document '${params.docId}' is locked locally`);
    }

    const stampedOps: CrdtOperation[] = params.operations.map((op) => {
      doc.maxLamport += 1;
      return {
        ...op,
        stamp: {
          lamport: doc.maxLamport,
          wallTimeMs: Date.now(),
          clientId: this.clientId,
        },
      };
    });

    this.applyOpsLocally(doc, stampedOps);
    const entry = await this.outbox.enqueue({
      orgId: this.orgId,
      workspaceId: this.workspaceId,
      docId: params.docId,
      docType: doc.docType,
      clientId: this.clientId,
      vectorClock: { ...doc.vectorClock },
      operations: stampedOps,
      reasonForChange: params.reasonForChange,
    });

    const snapshot = this.getDocumentSnapshot(params.docId)!;
    this.onDocumentUpdated?.(snapshot);
    return { entry, snapshot };
  }

  /**
   * Flushes pending outbox mutations in FIFO order to the sync server.
   * Permanent 4xx errors (excluding 401/408/429) are dead-lettered so they do not
   * retry indefinitely, while preserving per-document ordering within the flush.
   */
  async flushOutbox(): Promise<SyncFlushResult> {
    const pending = await this.outbox.listPending();
    let pushed = 0;
    let failed = 0;
    let deadLettered = 0;
    const errors: SyncFlushResult["errors"] = [];
    const blockedDocIds = new Set<string>();

    for (const entry of pending) {
      if (blockedDocIds.has(entry.docId)) {
        continue;
      }
      try {
        const resp = await this.fetchFn(`${this.baseUrl}/v1/sync/push`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${this.token}`,
            "content-type": "application/json",
            "x-idempotency-key": entry.id,
          },
          body: JSON.stringify({
            orgId: entry.orgId,
            workspaceId: entry.workspaceId,
            docId: entry.docId,
            docType: entry.docType,
            clientId: entry.clientId,
            vectorClock: entry.vectorClock,
            operations: entry.operations,
            reasonForChange: entry.reasonForChange,
            idempotencyKey: entry.id,
          }),
        });

        if (!resp.ok) {
          const msg = await resp.text();
          await this.outbox.recordFailure(entry.id, msg);
          failed += 1;
          errors.push({ entryId: entry.id, status: resp.status, message: msg });
          const isPermanent4xx =
            resp.status >= 400 &&
            resp.status < 500 &&
            resp.status !== 401 &&
            resp.status !== 408 &&
            resp.status !== 429;
          if (isPermanent4xx) {
            const deadItem: DeadLetterEntry = {
              entry: {
                ...structuredClone(entry),
                attempts: entry.attempts + 1,
                lastError: msg,
              },
              status: resp.status,
              error: msg,
              deadLetteredAt: new Date().toISOString(),
            };
            this.deadLetterEntries.push(deadItem);
            await this.outbox.markAcked(entry.id);
            deadLettered += 1;
            blockedDocIds.add(entry.docId);
            this.onDeadLetter?.(structuredClone(deadItem));
            continue;
          }
          break;
        }

        const payload = (await resp.json()) as {
          document: LocalDocumentSnapshot;
          lockState: LocalDocumentSnapshot["lockState"];
        };
        const doc = this.getOrCreateLocalDoc(entry.docId, entry.docType);
        doc.lockState = payload.lockState;
        await this.outbox.markAcked(entry.id);
        pushed += 1;
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        await this.outbox.recordFailure(entry.id, msg);
        failed += 1;
        errors.push({ entryId: entry.id, message: msg });
        break;
      }
    }

    return {
      pushed,
      failed,
      deadLettered,
      remaining: await this.outbox.size(),
      errors,
    };
  }

  private applyIncomingDelta(
    delta: {
      id?: string;
      seq: number;
      docId: string;
      docType: SyncDocType;
      clientId?: string;
      vectorClock: VectorClock;
      operations: CrdtOperation[];
    },
    options?: { advanceGlobalCursor?: boolean },
  ): Omit<OutboxEntry, "id" | "createdAt" | "attempts"> | null {
    if (delta.id) {
      if (this.appliedDeltaIds.has(delta.id)) {
        return null;
      }
      this.appliedDeltaIds.add(delta.id);
    }

    const doc = this.getOrCreateLocalDoc(delta.docId, delta.docType);
    const localSeq =
      typeof doc.fields.sequence === "string" ? doc.fields.sequence : null;
    const remoteSeqOp = [...delta.operations]
      .reverse()
      .find(
        (op): op is Extract<CrdtOperation, { type: "set_field" }> =>
          op.type === "set_field" &&
          op.key === "sequence" &&
          typeof op.value === "string",
      );

    let mergedSequenceToWrite: string | null = null;

    if (remoteSeqOp && typeof remoteSeqOp.value === "string") {
      if (delta.clientId !== this.clientId && localSeq !== null) {
        const baseSeq = this.baseSequences.get(delta.docId) ?? localSeq;
        const check = detectThreeWaySequenceMerge(
          delta.docId,
          baseSeq,
          localSeq,
          remoteSeqOp.value,
        );
        if (check.conflicts.length > 0) {
          for (const conflict of check.conflicts) {
            this.conflicts.push(conflict);
            this.onConflict?.(conflict);
          }
        } else if (check.merged !== null) {
          this.baseSequences.set(delta.docId, check.merged);
          if (check.merged !== remoteSeqOp.value) {
            mergedSequenceToWrite = check.merged;
          }
        }
      } else if (localSeq === null || !this.baseSequences.has(delta.docId)) {
        this.baseSequences.set(delta.docId, remoteSeqOp.value);
      }
    }

    this.applyOpsLocally(doc, delta.operations, delta.vectorClock);

    let localDeltaToEnqueue: Omit<
      OutboxEntry,
      "id" | "createdAt" | "attempts"
    > | null = null;

    if (mergedSequenceToWrite !== null) {
      doc.maxLamport =
        Math.max(
          doc.maxLamport,
          doc.fieldStamps["sequence"]?.lamport ?? 0,
        ) + 1;
      const mergedStamp = {
        lamport: doc.maxLamport,
        wallTimeMs: Date.now(),
        clientId: this.clientId,
      };
      doc.vectorClock[this.clientId] = Math.max(
        doc.vectorClock[this.clientId] ?? 0,
        doc.maxLamport,
      );
      doc.fieldStamps["sequence"] = mergedStamp;
      doc.fields["sequence"] = mergedSequenceToWrite;

      if (doc.lockState === "draft") {
        localDeltaToEnqueue = {
          orgId: this.orgId,
          workspaceId: this.workspaceId,
          docId: delta.docId,
          docType: doc.docType,
          clientId: this.clientId,
          vectorClock: { ...doc.vectorClock },
          operations: [
            {
              type: "set_field",
              key: "sequence",
              value: mergedSequenceToWrite,
              stamp: mergedStamp,
            },
          ],
          reasonForChange: "3-way sequence auto-merge",
        };
      }
    }

    if (options?.advanceGlobalCursor !== false) {
      this.lastPulledSeq = Math.max(this.lastPulledSeq, delta.seq);
    }
    this.lastPulledSeqByDoc.set(
      delta.docId,
      Math.max(this.lastPulledSeqByDoc.get(delta.docId) ?? 0, delta.seq),
    );
    const snapshot = this.getDocumentSnapshot(delta.docId);
    if (snapshot) this.onDocumentUpdated?.(snapshot);

    return localDeltaToEnqueue;
  }

  /**
   * Pulls remote deltas since `lastPulledSeq` (or per-doc cursor when `docIdFilter` is provided),
   * checks 3-way sequence conflicts, and updates local materialized state.
   */
  async pullDeltas(docIdFilter?: string): Promise<number> {
    const sinceSeq = docIdFilter
      ? Math.max(this.lastPulledSeq, this.lastPulledSeqByDoc.get(docIdFilter) ?? 0)
      : this.lastPulledSeq;
    const params = new URLSearchParams({
      orgId: this.orgId,
      workspaceId: this.workspaceId,
      sinceSeq: String(sinceSeq),
    });
    if (docIdFilter) params.set("docId", docIdFilter);

    const resp = await this.fetchFn(
      `${this.baseUrl}/v1/sync/pull?${params.toString()}`,
      {
        headers: { authorization: `Bearer ${this.token}` },
      },
    );
    if (!resp.ok) {
      throw new Error(`Sync pull failed (${resp.status}): ${await resp.text()}`);
    }

    const payload = (await resp.json()) as {
      headSeq: number;
      deltas: Array<{
        id?: string;
        seq: number;
        docId: string;
        docType: SyncDocType;
        clientId: string;
        vectorClock: VectorClock;
        operations: CrdtOperation[];
      }>;
    };

    for (const delta of payload.deltas) {
      const mergedDelta = this.applyIncomingDelta(delta, {
        advanceGlobalCursor: !docIdFilter,
      });
      if (mergedDelta) {
        await this.outbox.enqueue(mergedDelta);
      }
    }

    return payload.deltas.length;
  }

  connectWebSocket(docId?: string): void {
    this.manualDisconnect = false;
    if (docId) this.subscribedDocs.add(docId);

    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    if (this.ws) {
      const prev = this.ws;
      this.ws = null;
      prev.onopen = null;
      prev.onmessage = null;
      prev.onclose = null;
      prev.onerror = null;
      try {
        prev.close(1000, "reconnect");
      } catch {
        // Ignore close errors on stale socket
      }
    }

    const url = new URL(this.wsUrl);
    url.searchParams.set("clientId", this.clientId);
    if (docId) url.searchParams.set("docId", docId);

    this.onConnectionStateChange?.(
      this.reconnectAttempt > 0 ? "reconnecting" : "connecting",
    );

    const hasValidSubprotocolToken =
      this.token.length > 0 && RFC6455_SUBPROTOCOL_TOKEN_RE.test(this.token);
    const protocols = hasValidSubprotocolToken
      ? ["pstash.v1", `pstash.auth.${this.token}`]
      : ["pstash.v1"];
    const ws = this.wsFactory(url.toString(), protocols);
    this.ws = ws;

    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.reconnectAttempt = 0;
      this.onConnectionStateChange?.("connected");
      for (const roomDocId of this.subscribedDocs) {
        ws.send(JSON.stringify({ type: "subscribe", docId: roomDocId }));
      }
    };

    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      try {
        const msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
        if (msg.type === "presence" && typeof msg.docId === "string") {
          const list = Array.isArray(msg.presence)
            ? (msg.presence as PresenceEntry[])
            : [];
          this.presenceByDoc.set(msg.docId, list);
          this.onPresenceUpdated?.(msg.docId, list);
        } else if (msg.type === "sync_delta" && msg.delta && typeof msg.delta === "object") {
          const d = msg.delta as {
            id?: string;
            seq: number;
            docId: string;
            docType: SyncDocType;
            clientId?: string;
            vectorClock: VectorClock;
            operations: CrdtOperation[];
          };
          const mergedDelta = this.applyIncomingDelta(d);
          if (mergedDelta) {
            void this.outbox.enqueue(mergedDelta).catch(() => undefined);
          }
        } else if (
          msg.type === "signature_transition" &&
          typeof msg.docId === "string" &&
          typeof msg.state === "string"
        ) {
          const doc = this.docs.get(msg.docId);
          if (doc) {
            doc.lockState = msg.state as LocalDocumentSnapshot["lockState"];
            const snap = this.getDocumentSnapshot(msg.docId);
            if (snap) this.onDocumentUpdated?.(snap);
          }
        }
      } catch {
        // Ignore malformed frame
      }
    };

    ws.onclose = () => {
      if (this.ws !== ws) return;
      this.ws = null;
      if (this.manualDisconnect) {
        this.onConnectionStateChange?.("disconnected");
        return;
      }
      if (
        this.reconnectOpts.enabled &&
        this.reconnectAttempt < this.reconnectOpts.maxAttempts
      ) {
        this.scheduleReconnect();
      } else {
        this.onConnectionStateChange?.("disconnected");
      }
    };

    ws.onerror = () => {
      // Let onclose drive exponential backoff reconnection
    };
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) return;
    const expDelay = Math.min(
      this.reconnectOpts.maxDelayMs,
      this.reconnectOpts.baseDelayMs * Math.pow(2, this.reconnectAttempt),
    );
    const jitter = Math.floor(Math.random() * Math.min(150, expDelay * 0.25));
    this.reconnectAttempt += 1;
    this.onConnectionStateChange?.("reconnecting");

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.manualDisconnect) {
        try {
          this.connectWebSocket();
        } catch {
          if (
            this.reconnectOpts.enabled &&
            this.reconnectAttempt < this.reconnectOpts.maxAttempts
          ) {
            this.scheduleReconnect();
          } else {
            this.onConnectionStateChange?.("disconnected");
          }
        }
      }
    }, expDelay + jitter);
  }

  updatePresence(
    docId: string,
    cursor?: PresenceEntry["cursor"],
    selection?: PresenceEntry["selection"],
  ): void {
    if (this.ws && this.ws.readyState === 1) {
      this.ws.send(
        JSON.stringify({
          type: "presence_update",
          docId,
          cursor,
          selection,
        }),
      );
    }
  }

  disconnect(): void {
    this.manualDisconnect = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.close(1000, "client_disconnect");
      this.ws = null;
    }
    this.onConnectionStateChange?.("disconnected");
  }
}

function kOrKey(k: string): string {
  return k;
}
