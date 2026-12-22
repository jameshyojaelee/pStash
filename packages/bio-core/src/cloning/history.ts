/**
 * Provenance DAG utilities for tracking cloning history, parent constructs,
 * enzymes/primers used, and color-coded origin spans across multi-step workflows.
 */

import type {
  CloningHistoryNode,
  Construct,
  HistoryOperation,
  HistorySourceSpan,
} from "../types/construct";

/** High-contrast color palette assigned to parent construct spans in provenance views. */
export const PROVENANCE_PALETTE = [
  "#6366F1", // Indigo
  "#10B981", // Emerald
  "#F59E0B", // Amber
  "#EC4899", // Pink
  "#06B6D4", // Cyan
  "#A855F7", // Purple
  "#EF4444", // Red
  "#14B8A6", // Teal
  "#84CC16", // Lime
  "#F97316", // Orange
] as const;

let historyCounter = 0;

export interface CreateHistoryNodeOptions {
  id?: string;
  timestamp?: string;
  operation: HistoryOperation;
  summary: string;
  parents?: Array<Pick<Construct, "id" | "name">>;
  parentIds?: string[];
  parentNames?: string[];
  enzymesUsed?: string[];
  primersUsed?: string[];
  sourceSpans?: HistorySourceSpan[];
  parameters?: Record<string, unknown>;
  notes?: string;
}

export interface ProvenanceSpan extends HistorySourceSpan {
  /** Alias for `parentId` representing the originating construct ID. */
  originConstructId: string;
  /** Alias for `childStart` (0-indexed inclusive start in resulting construct). */
  start: number;
  /** Alias for `childEnd` (0-indexed exclusive end in resulting construct). */
  end: number;
}

export interface LineageGraphNode {
  id: string;
  operation: HistoryOperation;
  summary: string;
  timestamp: string;
  parentIds: string[];
  parentNames: string[];
  enzymesUsed: string[];
  primersUsed: string[];
  sourceSpans: ProvenanceSpan[];
  depth: number;
}

export interface LineageGraphEdge {
  fromId: string;
  toId: string;
  operation: HistoryOperation;
}

export interface LineageGraph {
  nodes: LineageGraphNode[];
  edges: LineageGraphEdge[];
  /** Node IDs with no known parents inside this graph. */
  roots: string[];
  /** Node IDs with no downstream children inside this graph. */
  leaves: string[];
  /** Color-coded provenance spans from the latest cloning step (if any). */
  provenanceSpans: ProvenanceSpan[];
}

export function pickProvenanceColor(index: number): string {
  return PROVENANCE_PALETTE[((index % PROVENANCE_PALETTE.length) + PROVENANCE_PALETTE.length) % PROVENANCE_PALETTE.length];
}

/**
 * Create a normalized `CloningHistoryNode` recording parent constructs, operation kind,
 * enzymes/primers used, and color-coded source spans.
 */
export function createHistoryNode(options: CreateHistoryNodeOptions): CloningHistoryNode {
  historyCounter += 1;
  const timestamp = options.timestamp ?? new Date().toISOString();
  const id = options.id ?? `hist-${options.operation}-${Date.now()}-${historyCounter}`;

  const parentIds =
    options.parentIds ??
    (options.parents ? options.parents.map((p) => p.id) : []);
  const parentNames =
    options.parentNames ??
    (options.parents ? options.parents.map((p) => p.name) : undefined);

  const sourceSpans = options.sourceSpans?.map((span, idx) => ({
    ...span,
    color: span.color ?? pickProvenanceColor(idx),
  }));

  return {
    id,
    timestamp,
    operation: options.operation,
    summary: options.summary,
    parentIds: [...parentIds],
    ...(parentNames && parentNames.length > 0 ? { parentNames: [...parentNames] } : {}),
    ...(options.enzymesUsed && options.enzymesUsed.length > 0
      ? { enzymesUsed: [...options.enzymesUsed] }
      : {}),
    ...(options.primersUsed && options.primersUsed.length > 0
      ? { primersUsed: [...options.primersUsed] }
      : {}),
    ...(sourceSpans && sourceSpans.length > 0 ? { sourceSpans } : {}),
    ...(options.parameters ? { parameters: { ...options.parameters } } : {}),
    ...(options.notes ? { notes: options.notes } : {}),
  };
}

/**
 * Merge history DAGs from one or more parent constructs and append `newNode`,
 * deduplicating shared ancestor nodes by `id` while preserving topological order.
 */
export function mergeHistories(
  parents: ReadonlyArray<Pick<Construct, "id" | "name" | "history">>,
  newNode: CloningHistoryNode,
): CloningHistoryNode[] {
  const seen = new Set<string>();
  const merged: CloningHistoryNode[] = [];

  for (const parent of parents) {
    for (const node of parent.history) {
      if (!seen.has(node.id)) {
        seen.add(node.id);
        merged.push({
          ...node,
          parentIds: [...node.parentIds],
          ...(node.parentNames ? { parentNames: [...node.parentNames] } : {}),
          ...(node.enzymesUsed ? { enzymesUsed: [...node.enzymesUsed] } : {}),
          ...(node.primersUsed ? { primersUsed: [...node.primersUsed] } : {}),
          ...(node.sourceSpans
            ? { sourceSpans: node.sourceSpans.map((s) => ({ ...s })) }
            : {}),
        });
      }
    }
  }

  // Ensure the new node links back to the latest history node of each parent if not already referenced
  const parentIdSet = new Set<string>(newNode.parentIds);
  for (const parent of parents) {
    const lastNode = parent.history[parent.history.length - 1];
    if (lastNode && lastNode.id !== newNode.id) {
      parentIdSet.add(lastNode.id);
    }
  }
  const linkedNode: CloningHistoryNode = {
    ...newNode,
    parentIds: Array.from(parentIdSet),
  };

  if (!seen.has(linkedNode.id)) {
    merged.push(linkedNode);
  }

  return merged;
}

/**
 * Convert a `HistorySourceSpan` into an enriched `ProvenanceSpan` carrying both
 * canonical `parentId`/`childStart`/`childEnd` and convenience `originConstructId`/`start`/`end` fields.
 */
export function toProvenanceSpan(span: HistorySourceSpan, index = 0): ProvenanceSpan {
  return {
    ...span,
    color: span.color ?? pickProvenanceColor(index),
    originConstructId: span.parentId,
    start: span.childStart,
    end: span.childEnd,
  };
}

/**
 * Build a directed acyclic lineage graph from a `Construct` or raw `CloningHistoryNode[]` array.
 * Links nodes both via explicit history-node parent IDs and via parent construct provenance spans.
 */
export function buildLineageGraph(
  input: Pick<Construct, "history"> | readonly CloningHistoryNode[],
): LineageGraph {
  const history: readonly CloningHistoryNode[] = Array.isArray(input)
    ? input
    : (input as Pick<Construct, "history">).history;
  const nodeById = new Map<string, CloningHistoryNode>();
  for (const node of history) {
    nodeById.set(node.id, node);
  }

  const edges: LineageGraphEdge[] = [];
  const edgeKeys = new Set<string>();
  const incoming = new Map<string, number>();
  const outgoing = new Map<string, number>();
  const adj = new Map<string, string[]>();

  for (const node of history) {
    incoming.set(node.id, 0);
    outgoing.set(node.id, 0);
    adj.set(node.id, []);
  }

  const addEdge = (fromId: string, toId: string, operation: HistoryOperation) => {
    if (fromId === toId) return;
    const key = `${fromId}->${toId}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    edges.push({ fromId, toId, operation });
    incoming.set(toId, (incoming.get(toId) ?? 0) + 1);
    outgoing.set(fromId, (outgoing.get(fromId) ?? 0) + 1);
    adj.get(fromId)?.push(toId);
  };

  // Map construct IDs to their latest history node encountered so far
  const constructLatestNode = new Map<string, string>();

  for (let i = 0; i < history.length; i++) {
    const node = history[i];
    let linkedAny = false;

    for (const pid of node.parentIds) {
      if (nodeById.has(pid)) {
        addEdge(pid, node.id, node.operation);
        linkedAny = true;
      } else if (constructLatestNode.has(pid)) {
        addEdge(constructLatestNode.get(pid)!, node.id, node.operation);
        linkedAny = true;
      }
    }

    // Only fall back to connecting preceding leaves when this is genuinely a multi-parent
    // assembly/merge step (parentIds.length > 1) whose parents aren't yet linked by ID.
    // Never wire a single-parent root branch (e.g., an independent PCR of a second template)
    // onto an unrelated preceding branch!
    if (!linkedAny && node.parentIds.length > 1 && i > 0) {
      const prevLeaves = history
        .slice(0, i)
        .filter((prev) => (outgoing.get(prev.id) ?? 0) === 0);
      for (const prev of prevLeaves) {
        addEdge(prev.id, node.id, node.operation);
      }
    }

    // Record any construct IDs produced/referenced for downstream lookups
    const producedId = node.parameters?.["productId"];
    if (typeof producedId === "string") {
      constructLatestNode.set(producedId, node.id);
    }
  }

  // Compute topological depth (longest path from any root)
  const depthMap = new Map<string, number>();
  for (const node of history) {
    depthMap.set(node.id, 0);
  }
  for (const edge of edges) {
    const dFrom = depthMap.get(edge.fromId) ?? 0;
    const dTo = depthMap.get(edge.toId) ?? 0;
    if (dFrom + 1 > dTo) {
      depthMap.set(edge.toId, dFrom + 1);
    }
  }

  const graphNodes: LineageGraphNode[] = history.map((node) => ({
    id: node.id,
    operation: node.operation,
    summary: node.summary,
    timestamp: node.timestamp,
    parentIds: [...node.parentIds],
    parentNames: [...(node.parentNames ?? [])],
    enzymesUsed: [...(node.enzymesUsed ?? [])],
    primersUsed: [...(node.primersUsed ?? [])],
    sourceSpans: (node.sourceSpans ?? []).map((s, idx) => toProvenanceSpan(s, idx)),
    depth: depthMap.get(node.id) ?? 0,
  }));

  const roots = graphNodes.filter((n) => (incoming.get(n.id) ?? 0) === 0).map((n) => n.id);
  const leaves = graphNodes.filter((n) => (outgoing.get(n.id) ?? 0) === 0).map((n) => n.id);

  // Latest node with sourceSpans supplies the construct's active provenance map
  let provenanceSpans: ProvenanceSpan[] = [];
  for (let i = graphNodes.length - 1; i >= 0; i--) {
    if (graphNodes[i].sourceSpans.length > 0) {
      provenanceSpans = graphNodes[i].sourceSpans;
      break;
    }
  }

  return {
    nodes: graphNodes,
    edges,
    roots,
    leaves,
    provenanceSpans,
  };
}
