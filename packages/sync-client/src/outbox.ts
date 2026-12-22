export type SyncDocType =
  | "eln_entry"
  | "construct_metadata"
  | "construct_sequence";

export type VectorClock = Record<string, number>;

export interface LamportStamp {
  lamport: number;
  wallTimeMs: number;
  clientId: string;
}

export type CrdtOperation =
  | {
      type: "set_field";
      key: string;
      value: unknown;
      stamp: LamportStamp;
    }
  | {
      type: "insert_block";
      blockId: string;
      afterId: string | null;
      kind: string;
      fields: Record<string, unknown>;
      stamp: LamportStamp;
    }
  | {
      type: "update_block_field";
      blockId: string;
      key: string;
      value: unknown;
      stamp: LamportStamp;
    }
  | {
      type: "delete_block";
      blockId: string;
      stamp: LamportStamp;
    };

export interface OutboxEntry {
  id: string;
  orgId: string;
  workspaceId: string;
  docId: string;
  docType: SyncDocType;
  clientId: string;
  vectorClock: VectorClock;
  operations: CrdtOperation[];
  reasonForChange: string;
  createdAt: string;
  attempts: number;
  lastError?: string;
}

export interface OutboxStorage {
  load(): Promise<OutboxEntry[]>;
  save(entries: readonly OutboxEntry[]): Promise<void>;
}

export class InMemoryOutboxStorage implements OutboxStorage {
  private entries: OutboxEntry[] = [];

  async load(): Promise<OutboxEntry[]> {
    return structuredClone(this.entries);
  }

  async save(entries: readonly OutboxEntry[]): Promise<void> {
    this.entries = structuredClone(entries) as OutboxEntry[];
  }
}

export interface KeyValueStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export class BrowserLocalOutboxStorage implements OutboxStorage {
  private readonly storage: KeyValueStorageLike;
  private readonly storageKey: string;

  constructor(storage: KeyValueStorageLike, storageKey = "pstash.sync.outbox.v1") {
    this.storage = storage;
    this.storageKey = storageKey;
  }

  async load(): Promise<OutboxEntry[]> {
    const raw = this.storage.getItem(this.storageKey);
    if (!raw) return [];
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as OutboxEntry[]) : [];
    } catch {
      return [];
    }
  }

  async save(entries: readonly OutboxEntry[]): Promise<void> {
    this.storage.setItem(this.storageKey, JSON.stringify(entries));
  }
}

export class JsonFileOutboxStorage implements OutboxStorage {
  private readonly filePath: string;
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(filePath: string) {
    this.filePath = filePath;
  }

  async load(): Promise<OutboxEntry[]> {
    const fs = await import("node:fs/promises");
    try {
      const raw = await fs.readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as OutboxEntry[]) : [];
    } catch {
      return [];
    }
  }

  async save(entries: readonly OutboxEntry[]): Promise<void> {
    const serialized = JSON.stringify(entries, null, 2);
    const next = this.writeQueue.then(async () => {
      const fs = await import("node:fs/promises");
      const path = await import("node:path");
      const dir = path.dirname(this.filePath);
      await fs.mkdir(dir, { recursive: true });
      const tmp = `${this.filePath}.${process.pid}.${Date.now()}.${makeId()}.tmp`;
      try {
        await fs.writeFile(tmp, serialized, "utf8");
        await fs.rename(tmp, this.filePath);
      } catch (err) {
        try {
          await fs.unlink(tmp);
        } catch {
          // ignore cleanup failure
        }
        throw err;
      }
    });
    this.writeQueue = next.catch(() => {});
    return next;
  }
}

function makeId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return globalThis.crypto.randomUUID();
  }
  return `outbox-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Persistent FIFO outbox queue for offline-first CRDT mutations.
 */
export class PersistentOutboxQueue {
  private readonly storage: OutboxStorage;
  private entries: OutboxEntry[] = [];
  private loaded = false;
  private initPromise: Promise<void> | null = null;

  constructor(storage: OutboxStorage = new InMemoryOutboxStorage()) {
    this.storage = storage;
  }

  async init(): Promise<void> {
    if (this.loaded) return;
    if (!this.initPromise) {
      this.initPromise = this.storage.load().then((loadedEntries) => {
        this.entries = loadedEntries;
        this.loaded = true;
      }).finally(() => {
        this.initPromise = null;
      });
    }
    await this.initPromise;
  }

  async enqueue(
    input: Omit<OutboxEntry, "id" | "createdAt" | "attempts">,
  ): Promise<OutboxEntry> {
    await this.init();
    const entry: OutboxEntry = {
      ...structuredClone(input),
      id: makeId(),
      createdAt: new Date().toISOString(),
      attempts: 0,
    };
    this.entries.push(entry);
    await this.storage.save(this.entries);
    return structuredClone(entry);
  }

  async listPending(): Promise<OutboxEntry[]> {
    await this.init();
    return structuredClone(this.entries);
  }

  async peek(): Promise<OutboxEntry | null> {
    await this.init();
    return this.entries.length > 0 ? structuredClone(this.entries[0]) : null;
  }

  async markAcked(entryId: string): Promise<void> {
    await this.init();
    this.entries = this.entries.filter((e) => e.id !== entryId);
    await this.storage.save(this.entries);
  }

  async recordFailure(entryId: string, errorMessage: string): Promise<void> {
    await this.init();
    const target = this.entries.find((e) => e.id === entryId);
    if (target) {
      target.attempts += 1;
      target.lastError = errorMessage;
      await this.storage.save(this.entries);
    }
  }

  async size(): Promise<number> {
    await this.init();
    return this.entries.length;
  }

  async clear(): Promise<void> {
    this.entries = [];
    this.loaded = true;
    await this.storage.save(this.entries);
  }
}
