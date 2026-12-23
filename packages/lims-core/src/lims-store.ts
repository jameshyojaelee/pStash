/**
 * @pstash/lims-core — Local-First Relational LIMS Engine (`LimsDatabase`)
 *
 * Pure TypeScript, zero-dependency (beyond @pstash/bio-core) relational store
 * with JSON snapshot persistence compatible with IndexedDB, OPFS, Node fs,
 * and SQLite/PostgreSQL migrations (`migrations/001_init.sql`).
 */

import type { Construct, MoleculeType, Topology } from "@pstash/bio-core";
import {
  canonicalSequenceHash,
  canonicalizeSequence,
} from "./canonical-hash";
import {
  LIMS_SNAPSHOT_VERSION,
  type AssayResult,
  type AssayType,
  type BoxOrPlate,
  type BoxOrPlateFormat,
  type Container,
  type DuplicateSequenceMatch,
  type ElnAssayTableBlock,
  type ElnBlock,
  type ElnEntry,
  type ElnEntryStatus,
  type ElnMentionRef,
  type ElnProtocolTemplate,
  type ElnRegistrationTableBlock,
  type EntityLink,
  type EntityLinkRelationship,
  type EntitySchema,
  type InventoryLedgerEntry,
  type InventoryTransferInput,
  type LimsSnapshot,
  type LocationKind,
  type LowStockAlert,
  type Notebook,
  type RegisterEntityInput,
  type RegistryEntity,
  type SchemaFieldDefinition,
  type SchemaFieldValue,
  type StorageLocation,
} from "./types";

export class DuplicateSequenceError extends Error {
  readonly match: DuplicateSequenceMatch;

  constructor(match: DuplicateSequenceMatch) {
    super(
      `Duplicate sequence detected: matches ${match.matchedEntity.registryId} (${match.matchedEntity.name}) via ${match.matchKind}`
    );
    this.name = "DuplicateSequenceError";
    this.match = match;
  }
}

export class SchemaValidationError extends Error {
  readonly issues: string[];

  constructor(issues: string[]) {
    super(`Schema validation failed: ${issues.join("; ")}`);
    this.name = "SchemaValidationError";
    this.issues = issues;
  }
}

function nowIso(): string {
  return new Date().toISOString();
}

function makeId(prefix: string): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  const rand = Math.random().toString(36).slice(2, 10);
  const ts = Date.now().toString(36);
  return `${prefix}_${ts}_${rand}`;
}

export function getBoxDimensions(format: BoxOrPlateFormat): {
  rows: number;
  cols: number;
} {
  switch (format) {
    case "9x9":
      return { rows: 9, cols: 9 };
    case "10x10":
      return { rows: 10, cols: 10 };
    case "96-well":
      return { rows: 8, cols: 12 };
    case "384-well":
      return { rows: 16, cols: 24 };
  }
}

export function formatWellLabel(rowIndex: number, colIndex: number): string {
  const rowChar = String.fromCharCode(65 + rowIndex);
  return `${rowChar}${colIndex + 1}`;
}

export function parseWellCoordinate(
  well: string,
  rows: number,
  cols: number
): { rowIndex: number; colIndex: number; well: string } {
  const match = /^([A-Za-z])(\d{1,2})$/.exec(well.trim());
  if (!match) {
    throw new Error(`Invalid well coordinate "${well}". Expected format like A1 or H12.`);
  }
  const rowIndex = match[1].toUpperCase().charCodeAt(0) - 65;
  const colIndex = Number.parseInt(match[2], 10) - 1;
  if (rowIndex < 0 || rowIndex >= rows || colIndex < 0 || colIndex >= cols) {
    throw new Error(
      `Well "${well}" is out of bounds for ${rows}x${cols} container.`
    );
  }
  return {
    rowIndex,
    colIndex,
    well: formatWellLabel(rowIndex, colIndex),
  };
}

// ============================================================================
// Built-in Schemas & ELN Protocol Templates
// ============================================================================

export function createBuiltinSchemas(timestamp = nowIso()): EntitySchema[] {
  return [
    {
      id: "schema_plm",
      name: "Plasmid",
      prefix: "PLM",
      description: "Circular or linear cloning & expression vectors",
      color: "#6366F1",
      icon: "Dna",
      nextSeqNumber: 1,
      isBuiltin: true,
      createdAt: timestamp,
      updatedAt: timestamp,
      fields: [
        {
          key: "resistance",
          label: "Antibiotic Resistance",
          type: "dropdown",
          required: true,
          options: ["unknown", "Ampicillin", "Kanamycin", "Chloramphenicol", "Spectinomycin", "Gentamicin", "Zeocin", "None"],
          defaultValue: "unknown",
        },
        {
          key: "origin",
          label: "Origin of Replication",
          type: "dropdown",
          options: ["ColE1 / pUC", "p15A", "pSC101", "pBR322", "f1", "2-micron", "CEN/ARS"],
          defaultValue: "ColE1 / pUC",
        },
        {
          key: "promoter",
          label: "Promoter",
          type: "text",
        },
        {
          key: "copy_number",
          label: "Copy Number",
          type: "dropdown",
          options: ["High", "Medium", "Low"],
          defaultValue: "High",
        },
        {
          key: "size_bp",
          label: "Length",
          type: "number",
          unit: "bp",
        },
        {
          key: "sequence_verified",
          label: "Sequence Verified",
          type: "boolean",
          defaultValue: false,
        },
        {
          key: "parent_vector",
          label: "Parent Vector",
          type: "entity_link",
          targetSchemaPrefix: "PLM",
        },
        {
          key: "inserts",
          label: "Inserts / Parts",
          type: "multi_link",
        },
        {
          key: "construct_seq",
          label: "Sequence Record",
          type: "sequence_ref",
        },
      ],
    },
    {
      id: "schema_olg",
      name: "Oligonucleotide",
      prefix: "OLG",
      description: "PCR primers, sequencing primers, and gRNA oligos",
      color: "#06B6D4",
      icon: "Scissors",
      nextSeqNumber: 1,
      isBuiltin: true,
      createdAt: timestamp,
      updatedAt: timestamp,
      fields: [
        { key: "tm_c", label: "Annealing Tm", type: "number", unit: "°C" },
        { key: "gc_percent", label: "GC Content", type: "number", unit: "%" },
        {
          key: "purification",
          label: "Purification",
          type: "dropdown",
          options: ["Standard Desalt", "PAGE", "HPLC", "RNase-Free HPLC"],
          defaultValue: "Standard Desalt",
        },
        {
          key: "scale",
          label: "Synthesis Scale",
          type: "dropdown",
          options: ["25 nmol", "100 nmol", "250 nmol", "1 umol"],
          defaultValue: "25 nmol",
        },
        { key: "modifications", label: "Modifications", type: "text" },
        {
          key: "target_plasmid",
          label: "Target Plasmid",
          type: "entity_link",
          targetSchemaPrefix: "PLM",
        },
      ],
    },
    {
      id: "schema_str",
      name: "Strain",
      prefix: "STR",
      description: "Bacterial, yeast, and microbial host strains",
      color: "#10B981",
      icon: "Bug",
      nextSeqNumber: 1,
      isBuiltin: true,
      createdAt: timestamp,
      updatedAt: timestamp,
      fields: [
        {
          key: "species",
          label: "Species",
          type: "dropdown",
          required: true,
          options: ["Escherichia coli", "Saccharomyces cerevisiae", "Bacillus subtilis", "Pseudomonas putida", "Other"],
          defaultValue: "Escherichia coli",
        },
        { key: "genotype", label: "Genotype", type: "text" },
        { key: "resistance", label: "Chromosomal Markers", type: "text" },
        {
          key: "biosafety_level",
          label: "Biosafety Level",
          type: "dropdown",
          options: ["BSL-1", "BSL-2"],
          defaultValue: "BSL-1",
        },
        {
          key: "harbored_plasmid",
          label: "Harbored Plasmid",
          type: "entity_link",
          targetSchemaPrefix: "PLM",
        },
      ],
    },
    {
      id: "schema_cln",
      name: "Cell Line",
      prefix: "CLN",
      description: "Mammalian, insect, and engineered cell lines",
      color: "#F59E0B",
      icon: "CircleDot",
      nextSeqNumber: 1,
      isBuiltin: true,
      createdAt: timestamp,
      updatedAt: timestamp,
      fields: [
        {
          key: "organism",
          label: "Organism",
          type: "dropdown",
          required: true,
          options: ["Homo sapiens", "Mus musculus", "Cricetulus griseus (CHO)", "Spodoptera frugiperda", "Other"],
          defaultValue: "Homo sapiens",
        },
        { key: "tissue", label: "Tissue / Lineage", type: "text" },
        { key: "media", label: "Growth Media", type: "text" },
        { key: "passage_number", label: "Passage #", type: "number" },
        { key: "mycoplasma_negative", label: "Mycoplasma Negative", type: "boolean", defaultValue: true },
        { key: "integrated_constructs", label: "Integrated Constructs", type: "multi_link", targetSchemaPrefix: "PLM" },
      ],
    },
    {
      id: "schema_prt",
      name: "Protein",
      prefix: "PRT",
      description: "Purified recombinant proteins and enzymes",
      color: "#EC4899",
      icon: "Atom",
      nextSeqNumber: 1,
      isBuiltin: true,
      createdAt: timestamp,
      updatedAt: timestamp,
      fields: [
        { key: "molecular_weight_kda", label: "Molecular Weight", type: "number", unit: "kDa" },
        { key: "extinction_coeff", label: "Extinction Coeff (ε280)", type: "number", unit: "M⁻¹cm⁻¹" },
        { key: "expression_tag", label: "Purification Tag", type: "text" },
        { key: "encoded_by", label: "Expression Plasmid", type: "entity_link", targetSchemaPrefix: "PLM" },
      ],
    },
    {
      id: "schema_aby",
      name: "Antibody",
      prefix: "ABY",
      description: "Primary & secondary antibodies and nanobodies",
      color: "#8B5CF6",
      icon: "Shield",
      nextSeqNumber: 1,
      isBuiltin: true,
      createdAt: timestamp,
      updatedAt: timestamp,
      fields: [
        {
          key: "host_species",
          label: "Host Species",
          type: "dropdown",
          options: ["Rabbit", "Mouse", "Goat", "Rat", "Llama / Nanobody", "Human"],
          defaultValue: "Rabbit",
        },
        { key: "target_antigen", label: "Target Antigen", type: "text", required: true },
        {
          key: "clonality",
          label: "Clonality",
          type: "dropdown",
          options: ["Monoclonal", "Polyclonal", "Recombinant"],
          defaultValue: "Monoclonal",
        },
        { key: "conjugate", label: "Conjugate / Fluorophore", type: "text" },
      ],
    },
    {
      id: "schema_smp",
      name: "Sample",
      prefix: "SMP",
      description: "Experimental lysates, DNA extractions, and clinical/assay samples",
      color: "#F43F5E",
      icon: "TestTube2",
      nextSeqNumber: 1,
      isBuiltin: true,
      createdAt: timestamp,
      updatedAt: timestamp,
      fields: [
        {
          key: "sample_type",
          label: "Sample Type",
          type: "dropdown",
          required: true,
          options: ["Miniprep DNA", "Midiprep DNA", "PCR Amplicon", "Glycerol Stock", "Cell Lysate", "RNA", "Other"],
          defaultValue: "Miniprep DNA",
        },
        { key: "collection_date", label: "Collection Date", type: "date" },
        { key: "source_material", label: "Source Material", type: "text" },
        { key: "linked_entities", label: "Linked Entities", type: "multi_link" },
      ],
    },
  ];
}

export const BUILTIN_PROTOCOL_TEMPLATES: ElnProtocolTemplate[] = [
  {
    id: "tpl_miniprep_qc",
    name: "Miniprep & Sanger QC",
    category: "Cloning QC",
    description: "Standard plasmid DNA isolation, Nanodrop quantification, and Sanger sequence verification.",
    blocks: [
      {
        id: "blk_h1",
        type: "heading",
        level: 2,
        text: "Objective & Construct Scope",
      },
      {
        id: "blk_p1",
        type: "paragraph",
        text: "Isolate plasmid DNA from overnight LB + antibiotic cultures and verify sequence integrity against reference constructs.",
      },
      {
        id: "blk_prot",
        type: "protocol",
        templateId: "tpl_miniprep_qc",
        title: "Bench Checklist",
        steps: [
          { id: "st_1", text: "Pellet 3 mL overnight culture at 6,800 x g for 3 min", done: false },
          { id: "st_2", text: "Perform alkaline lysis and silica spin-column purification", done: false },
          { id: "st_3", text: "Elute in 50 uL nuclease-free water and measure A260/A280", done: false },
          { id: "st_4", text: "Submit 500 ng DNA + sequencing primers for Sanger verification", done: false },
        ],
      },
      {
        id: "blk_assay",
        type: "assay_table",
        title: "QC Assay Results",
        rows: [],
      },
    ],
  },
  {
    id: "tpl_gibson_batch",
    name: "Gibson Assembly & Bulk Registration",
    category: "Molecular Cloning",
    description: "Assemble constructs, register new plasmids in bulk, and log transformation colony counts.",
    blocks: [
      {
        id: "blk_h1",
        type: "heading",
        level: 2,
        text: "Gibson / HiFi Assembly Plan",
      },
      {
        id: "blk_p1",
        type: "paragraph",
        text: "Assemble linearized vector and PCR insert(s) at 50°C for 30 min using NEBuilder HiFi DNA Assembly Master Mix.",
      },
      {
        id: "blk_reg",
        type: "registration_table",
        title: "Constructs to Register",
        schemaPrefix: "PLM",
        columns: ["resistance", "origin", "promoter", "copy_number"],
        rows: [],
      },
      {
        id: "blk_prot",
        type: "protocol",
        templateId: "tpl_gibson_batch",
        title: "Transformation Steps",
        steps: [
          { id: "st_1", text: "Incubate 2 uL assembly reaction with 50 uL NEB 5-alpha on ice 30 min", done: false },
          { id: "st_2", text: "Heat shock 42°C for 30 s, recover in 950 uL SOC for 1 h at 37°C", done: false },
          { id: "st_3", text: "Plate 100 uL on selective agar and incubate overnight at 37°C", done: false },
        ],
      },
    ],
  },
  {
    id: "tpl_echo_normalization",
    name: "96-Well Normalization & Liquid Handler Run",
    category: "Automation",
    description: "Normalize plasmid stocks into 96-well / 384-well plates for Echo or Opentrons OT-2 runs.",
    blocks: [
      {
        id: "blk_h1",
        type: "heading",
        level: 2,
        text: "Automation Worklist Summary",
      },
      {
        id: "blk_p1",
        type: "paragraph",
        text: "Cherry-pick validated plasmid stocks into destination plate and export liquid-handler worklist.",
      },
      {
        id: "blk_assay",
        type: "assay_table",
        title: "Post-Normalization QC",
        rows: [],
      },
    ],
  },
];

// ============================================================================
// Main Relational LIMS Database Engine
// ============================================================================

export class LimsDatabase {
  private schemas = new Map<string, EntitySchema>();
  private entities = new Map<string, RegistryEntity>();
  private entityLinks = new Map<string, EntityLink>();
  private locations = new Map<string, StorageLocation>();
  private boxes = new Map<string, BoxOrPlate>();
  private containers = new Map<string, Container>();
  private ledger: InventoryLedgerEntry[] = [];
  private notebooks = new Map<string, Notebook>();
  private elnEntries = new Map<string, ElnEntry>();
  private assayResults = new Map<string, AssayResult>();
  private nextBarcodeNum = 1;

  constructor(options?: { seedBuiltinSchemas?: boolean }) {
    if (options?.seedBuiltinSchemas !== false) {
      for (const schema of createBuiltinSchemas()) {
        this.schemas.set(schema.id, structuredClone(schema));
      }
    }
  }

  // --------------------------------------------------------------------------
  // Snapshot Persistence
  // --------------------------------------------------------------------------

  toSnapshot(): LimsSnapshot {
    return {
      version: LIMS_SNAPSHOT_VERSION,
      exportedAt: nowIso(),
      schemas: this.listSchemas(),
      entities: this.listEntities(),
      entityLinks: Array.from(this.entityLinks.values()),
      locations: this.listLocations(),
      boxes: this.listBoxes(),
      containers: this.listContainers(),
      ledger: structuredClone(this.ledger),
      notebooks: this.listNotebooks(),
      elnEntries: this.listElnEntries(),
      assayResults: Array.from(this.assayResults.values()),
    };
  }

  toJSON(): string {
    return JSON.stringify(this.toSnapshot(), null, 2);
  }

  static fromSnapshot(snapshot: LimsSnapshot): LimsDatabase {
    if (!snapshot || typeof snapshot !== "object") {
      throw new Error("Invalid LIMS snapshot: expected an object.");
    }
    if (snapshot.version !== LIMS_SNAPSHOT_VERSION) {
      throw new Error(
        `Unsupported LIMS snapshot version "${String((snapshot as { version?: unknown }).version)}" (expected ${LIMS_SNAPSHOT_VERSION}).`
      );
    }
    const requiredArrays: Array<keyof LimsSnapshot> = [
      "schemas",
      "entities",
      "entityLinks",
      "locations",
      "boxes",
      "containers",
      "ledger",
      "notebooks",
      "elnEntries",
      "assayResults",
    ];
    for (const key of requiredArrays) {
      if (!Array.isArray(snapshot[key])) {
        throw new Error(`Invalid LIMS snapshot: "${key}" must be an array.`);
      }
    }

    const db = new LimsDatabase({ seedBuiltinSchemas: false });
    for (const s of snapshot.schemas) {
      if (!s || typeof s.id !== "string" || !s.id) {
        throw new Error("Invalid LIMS snapshot: schema missing id.");
      }
      db.schemas.set(s.id, structuredClone(s));
    }
    for (const e of snapshot.entities) {
      if (!e || typeof e.id !== "string" || !e.id) {
        throw new Error("Invalid LIMS snapshot: entity missing id.");
      }
      if (!db.schemas.has(e.schemaId)) {
        throw new Error(
          `Invalid LIMS snapshot: entity "${e.id}" references missing schemaId "${e.schemaId}".`
        );
      }
      db.entities.set(e.id, structuredClone(e));
    }
    for (const l of snapshot.entityLinks) {
      if (!l || typeof l.id !== "string" || !l.id) {
        throw new Error("Invalid LIMS snapshot: entityLink missing id.");
      }
      if (!db.entities.has(l.sourceEntityId) || !db.entities.has(l.targetEntityId)) {
        throw new Error(
          `Invalid LIMS snapshot: entityLink "${l.id}" references missing entity.`
        );
      }
      db.entityLinks.set(l.id, structuredClone(l));
    }
    for (const loc of snapshot.locations) {
      if (!loc || typeof loc.id !== "string" || !loc.id) {
        throw new Error("Invalid LIMS snapshot: location missing id.");
      }
      db.locations.set(loc.id, structuredClone(loc));
    }
    for (const b of snapshot.boxes) {
      if (!b || typeof b.id !== "string" || !b.id) {
        throw new Error("Invalid LIMS snapshot: box missing id.");
      }
      if (b.locationId && !db.locations.has(b.locationId)) {
        throw new Error(
          `Invalid LIMS snapshot: box "${b.id}" references missing locationId "${b.locationId}".`
        );
      }
      db.boxes.set(b.id, structuredClone(b));
    }
    for (const c of snapshot.containers) {
      if (!c || typeof c.id !== "string" || !c.id) {
        throw new Error("Invalid LIMS snapshot: container missing id.");
      }
      if (c.entityId && !db.entities.has(c.entityId)) {
        throw new Error(
          `Invalid LIMS snapshot: container "${c.id}" references missing entityId "${c.entityId}".`
        );
      }
      if (c.boxId && !db.boxes.has(c.boxId)) {
        throw new Error(
          `Invalid LIMS snapshot: container "${c.id}" references missing boxId "${c.boxId}".`
        );
      }
      db.containers.set(c.id, structuredClone(c));
      const m = /^PV-(\d+)$/.exec(c.barcode);
      if (m) {
        db.nextBarcodeNum = Math.max(db.nextBarcodeNum, Number.parseInt(m[1], 10) + 1);
      }
    }
    db.ledger = structuredClone(snapshot.ledger);
    for (const nb of snapshot.notebooks) {
      if (!nb || typeof nb.id !== "string" || !nb.id) {
        throw new Error("Invalid LIMS snapshot: notebook missing id.");
      }
      db.notebooks.set(nb.id, structuredClone(nb));
    }
    for (const entry of snapshot.elnEntries) {
      if (!entry || typeof entry.id !== "string" || !entry.id) {
        throw new Error("Invalid LIMS snapshot: elnEntry missing id.");
      }
      if (!db.notebooks.has(entry.notebookId)) {
        throw new Error(
          `Invalid LIMS snapshot: elnEntry "${entry.id}" references missing notebookId "${entry.notebookId}".`
        );
      }
      db.elnEntries.set(entry.id, structuredClone(entry));
    }
    for (const res of snapshot.assayResults) {
      if (!res || typeof res.id !== "string" || !res.id) {
        throw new Error("Invalid LIMS snapshot: assayResult missing id.");
      }
      db.assayResults.set(res.id, structuredClone(res));
    }
    return db;
  }

  static fromJSON(json: string): LimsDatabase {
    let parsed: unknown;
    try {
      parsed = JSON.parse(json);
    } catch (err) {
      throw new Error(
        `Invalid LIMS snapshot JSON: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    if (!parsed || typeof parsed !== "object" || !Array.isArray((parsed as LimsSnapshot).schemas)) {
      throw new Error("Invalid LIMS snapshot JSON");
    }
    return LimsDatabase.fromSnapshot(parsed as LimsSnapshot);
  }

  // --------------------------------------------------------------------------
  // Schemas
  // --------------------------------------------------------------------------

  listSchemas(): EntitySchema[] {
    return Array.from(this.schemas.values()).map((s) => structuredClone(s));
  }

  getSchema(idOrPrefix: string): EntitySchema | undefined {
    const byId = this.schemas.get(idOrPrefix);
    if (byId) return structuredClone(byId);
    const upper = idOrPrefix.trim().toUpperCase();
    for (const schema of this.schemas.values()) {
      if (schema.prefix.toUpperCase() === upper) {
        return structuredClone(schema);
      }
    }
    return undefined;
  }

  createSchema(input: {
    name: string;
    prefix: string;
    description?: string;
    color?: string;
    icon?: string;
    fields: SchemaFieldDefinition[];
  }): EntitySchema {
    const prefix = input.prefix.trim().toUpperCase();
    if (!/^[A-Z]{2,6}$/.test(prefix)) {
      throw new Error("Schema prefix must be 2–6 uppercase letters (e.g. 'VEC', 'GRN').");
    }
    if (this.getSchema(prefix)) {
      throw new Error(`A schema with prefix "${prefix}" already exists.`);
    }
    const ts = nowIso();
    const schema: EntitySchema = {
      id: makeId("schema"),
      name: input.name.trim(),
      prefix,
      description: input.description,
      color: input.color ?? "#6366F1",
      icon: input.icon,
      fields: structuredClone(input.fields),
      nextSeqNumber: 1,
      isBuiltin: false,
      createdAt: ts,
      updatedAt: ts,
    };
    this.schemas.set(schema.id, schema);
    return structuredClone(schema);
  }

  updateSchema(
    schemaIdOrPrefix: string,
    patch: Partial<Pick<EntitySchema, "name" | "description" | "color" | "icon" | "fields">>
  ): EntitySchema {
    const found = this.getSchema(schemaIdOrPrefix);
    if (!found) {
      throw new Error(`Schema "${schemaIdOrPrefix}" not found.`);
    }
    const existing = this.schemas.get(found.id)!;
    const updated: EntitySchema = {
      ...existing,
      ...(patch.name !== undefined ? { name: patch.name.trim() } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.color !== undefined ? { color: patch.color } : {}),
      ...(patch.icon !== undefined ? { icon: patch.icon } : {}),
      ...(patch.fields !== undefined ? { fields: structuredClone(patch.fields) } : {}),
      updatedAt: nowIso(),
    };
    this.schemas.set(updated.id, updated);
    return structuredClone(updated);
  }

  deleteSchema(schemaIdOrPrefix: string): void {
    const found = this.getSchema(schemaIdOrPrefix);
    if (!found) return;
    if (found.isBuiltin) {
      throw new Error(`Built-in schema "${found.prefix}" cannot be deleted.`);
    }
    for (const entity of this.entities.values()) {
      if (entity.schemaId === found.id) {
        throw new Error(
          `Cannot delete schema "${found.prefix}" because entities exist under it.`
        );
      }
    }
    this.schemas.delete(found.id);
  }

  validateEntityFields(
    schema: EntitySchema,
    rawFields: Record<string, SchemaFieldValue>
  ): Record<string, SchemaFieldValue> {
    const issues: string[] = [];
    const normalized: Record<string, SchemaFieldValue> = { ...rawFields };

    for (const field of schema.fields) {
      let val = normalized[field.key];
      if (val === undefined && field.defaultValue !== undefined) {
        val = field.defaultValue;
        normalized[field.key] = val;
      }

      const isEmpty =
        val === undefined ||
        val === null ||
        val === "" ||
        (Array.isArray(val) && val.length === 0);

      if (field.required && isEmpty) {
        issues.push(`Field "${field.label}" (${field.key}) is required`);
        continue;
      }
      if (isEmpty) continue;

      switch (field.type) {
        case "number": {
          const num = typeof val === "number" ? val : Number(val);
          if (!Number.isFinite(num)) {
            issues.push(`Field "${field.label}" must be a valid number`);
          } else {
            normalized[field.key] = num;
          }
          break;
        }
        case "boolean": {
          if (typeof val !== "boolean") {
            if (val === "true" || val === "false") {
              normalized[field.key] = val === "true";
            } else {
              issues.push(`Field "${field.label}" must be a boolean`);
            }
          }
          break;
        }
        case "dropdown": {
          if (field.options && field.options.length > 0 && !field.options.includes(String(val))) {
            issues.push(
              `Field "${field.label}" value "${String(val)}" is not in allowed options [${field.options.join(", ")}]`
            );
          }
          break;
        }
        case "entity_link": {
          const target = this.getEntity(String(val));
          if (!target) {
            issues.push(
              `Field "${field.label}" references unknown entity "${String(val)}"`
            );
          } else if (
            field.targetSchemaPrefix &&
            target.prefix.toUpperCase() !== field.targetSchemaPrefix.toUpperCase()
          ) {
            issues.push(
              `Field "${field.label}" expects entity with prefix "${field.targetSchemaPrefix}", got "${target.prefix}" (${target.registryId})`
            );
          } else {
            normalized[field.key] = target.id;
          }
          break;
        }
        case "multi_link": {
          const arr = Array.isArray(val) ? val : [String(val)];
          const resolvedIds: string[] = [];
          for (const item of arr) {
            const target = this.getEntity(String(item));
            if (!target) {
              issues.push(
                `Field "${field.label}" references unknown entity "${String(item)}"`
              );
            } else if (
              field.targetSchemaPrefix &&
              target.prefix.toUpperCase() !== field.targetSchemaPrefix.toUpperCase()
            ) {
              issues.push(
                `Field "${field.label}" expects entity with prefix "${field.targetSchemaPrefix}", got "${target.prefix}" (${target.registryId})`
              );
            } else {
              resolvedIds.push(target.id);
            }
          }
          normalized[field.key] = resolvedIds;
          break;
        }
        case "date": {
          if (Number.isNaN(Date.parse(String(val)))) {
            issues.push(`Field "${field.label}" must be a valid ISO date`);
          }
          break;
        }
        case "text":
        case "sequence_ref":
          normalized[field.key] = String(val);
          break;
      }
    }

    if (issues.length > 0) {
      throw new SchemaValidationError(issues);
    }

    return normalized;
  }

  // --------------------------------------------------------------------------
  // Registry Entities, Canonical Sequence Deduplication & Lineage
  // --------------------------------------------------------------------------

  findDuplicateBySequence(
    sequence: string,
    topology: Topology = "circular",
    moleculeType: MoleculeType = "dsDNA"
  ): DuplicateSequenceMatch | null {
    const hash = canonicalSequenceHash(sequence, topology, moleculeType);
    if (!hash) return null;

    const incomingCanon = canonicalizeSequence(sequence, topology, moleculeType);

    for (const entity of this.entities.values()) {
      if (entity.status === "archived") continue;
      if (entity.canonicalHash !== hash) continue;

      let matchKind: DuplicateSequenceMatch["matchKind"] =
        topology === "circular" ? "exact_rotation" : "exact_linear";

      if (entity.sequence) {
        const existingCanon = canonicalizeSequence(
          entity.sequence,
          entity.topology ?? topology,
          entity.moleculeType ?? moleculeType
        );
        if (
          incomingCanon.forwardMinimal !== existingCanon.forwardMinimal &&
          incomingCanon.reverseComplementMinimal === existingCanon.forwardMinimal
        ) {
          matchKind = "reverse_complement_rotation";
        }
      }

      return {
        canonicalHash: hash,
        matchedEntity: structuredClone(entity),
        matchKind,
      };
    }

    return null;
  }

  registerEntity(input: RegisterEntityInput): RegistryEntity {
    const schemaFound = this.getSchema(input.schemaIdOrPrefix);
    if (!schemaFound) {
      throw new Error(`Unknown schema "${input.schemaIdOrPrefix}".`);
    }
    const schema = this.schemas.get(schemaFound.id)!;

    const topology: Topology | undefined = input.sequence
      ? input.topology ?? (schema.prefix === "OLG" ? "linear" : "circular")
      : input.topology;
    const moleculeType: MoleculeType | undefined = input.sequence
      ? input.moleculeType ?? (schema.prefix === "PRT" ? "protein" : schema.prefix === "OLG" ? "ssDNA" : "dsDNA")
      : input.moleculeType;

    let canonicalHash: string | undefined;
    if (input.sequence && input.sequence.trim().length > 0) {
      canonicalHash = canonicalSequenceHash(
        input.sequence,
        topology ?? "circular",
        moleculeType ?? "dsDNA"
      );
      if (!input.allowDuplicateSequence) {
        const dup = this.findDuplicateBySequence(
          input.sequence,
          topology ?? "circular",
          moleculeType ?? "dsDNA"
        );
        if (dup) {
          throw new DuplicateSequenceError(dup);
        }
      }
    }

    const rawFields = { ...(input.fields ?? {}) };
    if (
      input.sequence &&
      schema.fields.some((f) => f.key === "size_bp") &&
      rawFields["size_bp"] === undefined
    ) {
      rawFields["size_bp"] = input.sequence
        .replace(/[\u200B-\u200D\u2060\uFEFF]/g, "")
        .replace(/[\s\d*.-]+/g, "").length;
    }

    const validatedFields = this.validateEntityFields(schema, rawFields);

    const seqNum = schema.nextSeqNumber;
    schema.nextSeqNumber = seqNum + 1;
    schema.updatedAt = nowIso();

    const registryId = `${schema.prefix}-${String(seqNum).padStart(4, "0")}`;
    const ts = nowIso();

    const entity: RegistryEntity = {
      id: makeId("ent"),
      registryId,
      schemaId: schema.id,
      prefix: schema.prefix,
      name: input.name.trim(),
      aliases: input.aliases ? [...input.aliases] : [],
      description: input.description,
      status: input.status ?? "registered",
      fields: validatedFields,
      sequence: input.sequence,
      topology,
      moleculeType,
      canonicalHash,
      constructId: input.constructId,
      author: input.author ?? "Lab User",
      tags: input.tags ? [...input.tags] : [],
      createdAt: ts,
      updatedAt: ts,
    };

    this.entities.set(entity.id, entity);

    // Sync relational EntityLink records from schema fields & explicit parents
    if (input.parentEntityIds) {
      for (const parentRef of input.parentEntityIds) {
        const parent = this.getEntity(parentRef);
        if (parent) {
          this.addEntityLink({
            sourceEntityId: entity.id,
            targetEntityId: parent.id,
            relationship: "derived_from",
          });
        }
      }
    }

    for (const field of schema.fields) {
      const fval = validatedFields[field.key];
      if (field.type === "entity_link" && typeof fval === "string" && fval) {
        this.addEntityLink({
          sourceEntityId: entity.id,
          targetEntityId: fval,
          relationship: field.key === "parent_vector" ? "parent_vector" : "schema_field",
          fieldKey: field.key,
        });
      } else if (field.type === "multi_link" && Array.isArray(fval)) {
        for (const targetId of fval) {
          this.addEntityLink({
            sourceEntityId: entity.id,
            targetEntityId: String(targetId),
            relationship: field.key === "inserts" ? "insert" : "schema_field",
            fieldKey: field.key,
          });
        }
      }
    }

    return structuredClone(entity);
  }

  registerConstruct(
    construct: Construct,
    options?: {
      fields?: Record<string, SchemaFieldValue>;
      author?: string;
      allowDuplicateSequence?: boolean;
      parentEntityIds?: string[];
    }
  ): RegistryEntity {
    const inferredResistance =
      construct.metadata.inventory?.resistance?.[0] ??
      construct.features.find((f) => f.type === "resistance")?.name;

    const resistanceOptions =
      this.getSchema("PLM")?.fields.find((f) => f.key === "resistance")?.options ?? [];

    const matchedResistance = inferredResistance
      ? resistanceOptions.find(
          (opt) =>
            opt !== "unknown" &&
            inferredResistance.toLowerCase().includes(opt.toLowerCase().slice(0, 3))
        ) ?? "unknown"
      : "unknown";

    const promoter = construct.features.find((f) => f.type === "promoter")?.name;

    return this.registerEntity({
      schemaIdOrPrefix: "PLM",
      name: construct.name,
      description: construct.description,
      status:
        construct.metadata.inventory?.sequenceVerified === "verified"
          ? "verified"
          : "registered",
      sequence: construct.sequence,
      topology: construct.topology,
      moleculeType: construct.moleculeType,
      constructId: construct.id,
      author: options?.author ?? "Lab User",
      tags: construct.metadata.tags,
      allowDuplicateSequence: options?.allowDuplicateSequence,
      parentEntityIds: options?.parentEntityIds,
      fields: {
        resistance: matchedResistance,
        ...(promoter ? { promoter } : {}),
        size_bp: construct.sequence.length,
        sequence_verified:
          construct.metadata.inventory?.sequenceVerified === "verified",
        construct_seq: construct.id,
        ...(options?.fields ?? {}),
      },
    });
  }

  getEntity(idOrRegistryId: string): RegistryEntity | undefined {
    const direct = this.entities.get(idOrRegistryId);
    if (direct) return structuredClone(direct);
    const upper = idOrRegistryId.trim().toUpperCase();
    for (const entity of this.entities.values()) {
      if (entity.registryId.toUpperCase() === upper) {
        return structuredClone(entity);
      }
    }
    return undefined;
  }

  listEntities(filter?: {
    prefix?: string;
    schemaId?: string;
    query?: string;
    status?: RegistryEntity["status"];
    tag?: string;
  }): RegistryEntity[] {
    let items = Array.from(this.entities.values());
    if (filter?.prefix) {
      const p = filter.prefix.toUpperCase();
      items = items.filter((e) => e.prefix.toUpperCase() === p);
    }
    if (filter?.schemaId) {
      items = items.filter((e) => e.schemaId === filter.schemaId);
    }
    if (filter?.status) {
      items = items.filter((e) => e.status === filter.status);
    }
    if (filter?.tag) {
      items = items.filter((e) => e.tags.includes(filter.tag!));
    }
    if (filter?.query && filter.query.trim()) {
      const q = filter.query.trim().toLowerCase();
      items = items.filter(
        (e) =>
          e.registryId.toLowerCase().includes(q) ||
          e.name.toLowerCase().includes(q) ||
          e.aliases.some((a) => a.toLowerCase().includes(q)) ||
          (e.description ?? "").toLowerCase().includes(q) ||
          e.tags.some((t) => t.toLowerCase().includes(q)) ||
          Object.values(e.fields).some((v) =>
            String(v ?? "").toLowerCase().includes(q)
          )
      );
    }
    return items
      .sort((a, b) =>
        a.registryId.localeCompare(b.registryId, undefined, { numeric: true })
      )
      .map((e) => structuredClone(e));
  }

  updateEntity(
    idOrRegistryId: string,
    patch: Partial<
      Pick<
        RegistryEntity,
        "name" | "aliases" | "description" | "status" | "fields" | "tags" | "constructId"
      >
    >
  ): RegistryEntity {
    const found = this.getEntity(idOrRegistryId);
    if (!found) {
      throw new Error(`Entity "${idOrRegistryId}" not found.`);
    }
    const existing = this.entities.get(found.id)!;
    const schema = this.schemas.get(existing.schemaId)!;

    const mergedFields =
      patch.fields !== undefined
        ? this.validateEntityFields(schema, { ...existing.fields, ...patch.fields })
        : existing.fields;

    // If entity_link / multi_link schema fields changed, prepare and validate provenance links first
    const patchedLinkFields =
      patch.fields !== undefined
        ? schema.fields.filter(
            (f) =>
              (f.type === "entity_link" || f.type === "multi_link") &&
              Object.prototype.hasOwnProperty.call(patch.fields, f.key)
          )
        : [];
    const savedLinksSnapshot =
      patchedLinkFields.length > 0 ? new Map(this.entityLinks) : null;

    if (patchedLinkFields.length > 0) {
      try {
        for (const field of patchedLinkFields) {
          for (const [linkId, link] of this.entityLinks.entries()) {
            if (link.sourceEntityId === existing.id && link.fieldKey === field.key) {
              this.entityLinks.delete(linkId);
            }
          }
          const fval = mergedFields[field.key];
          if (field.type === "entity_link" && typeof fval === "string" && fval) {
            this.addEntityLink({
              sourceEntityId: existing.id,
              targetEntityId: fval,
              relationship: field.key === "parent_vector" ? "parent_vector" : "schema_field",
              fieldKey: field.key,
            });
          } else if (field.type === "multi_link" && Array.isArray(fval)) {
            for (const targetId of fval) {
              this.addEntityLink({
                sourceEntityId: existing.id,
                targetEntityId: String(targetId),
                relationship: field.key === "inserts" ? "insert" : "schema_field",
                fieldKey: field.key,
              });
            }
          }
        }
      } catch (err) {
        if (savedLinksSnapshot) {
          this.entityLinks = savedLinksSnapshot;
        }
        throw err;
      }
    }

    const updated: RegistryEntity = {
      ...existing,
      ...(patch.name !== undefined ? { name: patch.name.trim() } : {}),
      ...(patch.aliases !== undefined ? { aliases: [...patch.aliases] } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.tags !== undefined ? { tags: [...patch.tags] } : {}),
      ...(patch.constructId !== undefined ? { constructId: patch.constructId } : {}),
      fields: mergedFields,
      updatedAt: nowIso(),
    };
    this.entities.set(updated.id, updated);
    return structuredClone(updated);
  }

  archiveEntity(idOrRegistryId: string): RegistryEntity {
    const found = this.getEntity(idOrRegistryId);
    if (!found) throw new Error(`Entity "${idOrRegistryId}" not found.`);
    const existing = this.entities.get(found.id)!;
    const updated: RegistryEntity = {
      ...existing,
      status: "archived",
      archivedAt: nowIso(),
      updatedAt: nowIso(),
    };
    this.entities.set(updated.id, updated);
    return structuredClone(updated);
  }

  addEntityLink(input: {
    sourceEntityId: string;
    targetEntityId: string;
    relationship: EntityLinkRelationship;
    fieldKey?: string;
    notes?: string;
  }): EntityLink {
    const src = this.getEntity(input.sourceEntityId);
    const dst = this.getEntity(input.targetEntityId);
    if (!src || !dst) {
      throw new Error("Both source and target entities must exist to create a link.");
    }
    if (src.id === dst.id) {
      throw new Error(`Cannot link entity "${src.registryId}" to itself (self-loop).`);
    }
    // Avoid duplicate identical edges
    for (const existing of this.entityLinks.values()) {
      if (
        existing.sourceEntityId === src.id &&
        existing.targetEntityId === dst.id &&
        existing.relationship === input.relationship &&
        existing.fieldKey === input.fieldKey
      ) {
        return structuredClone(existing);
      }
    }
    // Reject provenance cycles: if src is reachable from dst via existing links, src -> dst closes a cycle
    const visited = new Set<string>([dst.id]);
    const queue: string[] = [dst.id];
    while (queue.length > 0) {
      const current = queue.shift()!;
      for (const existing of this.entityLinks.values()) {
        if (existing.sourceEntityId !== current) continue;
        if (existing.targetEntityId === src.id) {
          throw new Error(
            `Cannot link "${src.registryId}" -> "${dst.registryId}": would create a provenance cycle.`
          );
        }
        if (!visited.has(existing.targetEntityId)) {
          visited.add(existing.targetEntityId);
          queue.push(existing.targetEntityId);
        }
      }
    }
    const link: EntityLink = {
      id: makeId("link"),
      sourceEntityId: src.id,
      targetEntityId: dst.id,
      relationship: input.relationship,
      fieldKey: input.fieldKey,
      notes: input.notes,
      createdAt: nowIso(),
    };
    this.entityLinks.set(link.id, link);
    return structuredClone(link);
  }

  getLineage(entityIdOrRegistryId: string): {
    entity: RegistryEntity;
    parents: Array<{ link: EntityLink; entity: RegistryEntity }>;
    children: Array<{ link: EntityLink; entity: RegistryEntity }>;
  } {
    const entity = this.getEntity(entityIdOrRegistryId);
    if (!entity) {
      throw new Error(`Entity "${entityIdOrRegistryId}" not found.`);
    }
    const parents: Array<{ link: EntityLink; entity: RegistryEntity }> = [];
    const children: Array<{ link: EntityLink; entity: RegistryEntity }> = [];

    for (const link of this.entityLinks.values()) {
      if (link.sourceEntityId === entity.id) {
        const target = this.entities.get(link.targetEntityId);
        if (target) parents.push({ link: structuredClone(link), entity: structuredClone(target) });
      }
      if (link.targetEntityId === entity.id) {
        const source = this.entities.get(link.sourceEntityId);
        if (source) children.push({ link: structuredClone(link), entity: structuredClone(source) });
      }
    }

    return { entity, parents, children };
  }

  // --------------------------------------------------------------------------
  // Spatial Locations, Boxes/Plates & Physical Containers
  // --------------------------------------------------------------------------

  createLocation(input: {
    parentId?: string | null;
    name: string;
    kind: LocationKind;
    temperatureC?: number;
    barcode?: string;
    description?: string;
  }): StorageLocation {
    if (input.parentId && !this.locations.has(input.parentId)) {
      throw new Error(`Parent location "${input.parentId}" not found.`);
    }
    const ts = nowIso();
    const loc: StorageLocation = {
      id: makeId("loc"),
      parentId: input.parentId ?? null,
      name: input.name.trim(),
      kind: input.kind,
      temperatureC: input.temperatureC,
      barcode: input.barcode,
      description: input.description,
      createdAt: ts,
      updatedAt: ts,
    };
    this.locations.set(loc.id, loc);
    return structuredClone(loc);
  }

  listLocations(): StorageLocation[] {
    return Array.from(this.locations.values()).map((l) => structuredClone(l));
  }

  getLocationPath(locationId: string): string {
    const parts: string[] = [];
    let current = this.locations.get(locationId);
    const guard = new Set<string>();
    while (current && !guard.has(current.id)) {
      guard.add(current.id);
      parts.unshift(current.name);
      current = current.parentId ? this.locations.get(current.parentId) : undefined;
    }
    return parts.join(" / ");
  }

  createBoxOrPlate(input: {
    locationId: string;
    name: string;
    format: BoxOrPlateFormat;
    barcode?: string;
    notes?: string;
  }): BoxOrPlate {
    if (!this.locations.has(input.locationId)) {
      throw new Error(`Location "${input.locationId}" not found.`);
    }
    const { rows, cols } = getBoxDimensions(input.format);
    const ts = nowIso();
    const box: BoxOrPlate = {
      id: makeId("box"),
      locationId: input.locationId,
      name: input.name.trim(),
      format: input.format,
      rows,
      cols,
      barcode: input.barcode ?? `BOX-${String(this.boxes.size + 1).padStart(4, "0")}`,
      notes: input.notes,
      createdAt: ts,
      updatedAt: ts,
    };
    this.boxes.set(box.id, box);
    return structuredClone(box);
  }

  listBoxes(locationId?: string): BoxOrPlate[] {
    let items = Array.from(this.boxes.values());
    if (locationId) {
      items = items.filter((b) => b.locationId === locationId);
    }
    return items.map((b) => structuredClone(b));
  }

  getBox(boxId: string): BoxOrPlate | undefined {
    const box = this.boxes.get(boxId);
    return box ? structuredClone(box) : undefined;
  }

  listContainers(filter?: {
    boxId?: string;
    entityId?: string;
    status?: Container["status"];
  }): Container[] {
    let items = Array.from(this.containers.values());
    if (filter?.boxId) items = items.filter((c) => c.boxId === filter.boxId);
    if (filter?.entityId) {
      const target = this.getEntity(filter.entityId);
      const idToMatch = target ? target.id : filter.entityId;
      items = items.filter((c) => c.entityId === idToMatch);
    }
    if (filter?.status) items = items.filter((c) => c.status === filter.status);
    return items
      .sort((a, b) => a.rowIndex - b.rowIndex || a.colIndex - b.colIndex)
      .map((c) => structuredClone(c));
  }

  getContainer(containerIdOrBarcode: string): Container | undefined {
    const direct = this.containers.get(containerIdOrBarcode);
    if (direct) return structuredClone(direct);
    for (const c of this.containers.values()) {
      if (c.barcode === containerIdOrBarcode) {
        return structuredClone(c);
      }
    }
    return undefined;
  }

  getBoxGrid(boxId: string): {
    box: BoxOrPlate;
    slots: Array<Array<{ well: string; rowIndex: number; colIndex: number; container: Container | null }>>;
  } {
    const box = this.boxes.get(boxId);
    if (!box) throw new Error(`Box/Plate "${boxId}" not found.`);
    const boxContainers = this.listContainers({ boxId });
    const byWell = new Map<string, Container>();
    for (const c of boxContainers) {
      byWell.set(c.well, c);
    }
    const slots: Array<
      Array<{ well: string; rowIndex: number; colIndex: number; container: Container | null }>
    > = [];
    for (let r = 0; r < box.rows; r++) {
      const rowSlots: Array<{
        well: string;
        rowIndex: number;
        colIndex: number;
        container: Container | null;
      }> = [];
      for (let c = 0; c < box.cols; c++) {
        const well = formatWellLabel(r, c);
        rowSlots.push({
          well,
          rowIndex: r,
          colIndex: c,
          container: byWell.get(well) ?? null,
        });
      }
      slots.push(rowSlots);
    }
    return { box: structuredClone(box), slots };
  }

  findNextOpenWell(boxId: string): string | null {
    const grid = this.getBoxGrid(boxId);
    for (const row of grid.slots) {
      for (const slot of row) {
        if (!slot.container) return slot.well;
      }
    }
    return null;
  }

  private allocateBarcode(): string {
    let candidate = `PV-${String(this.nextBarcodeNum).padStart(6, "0")}`;
    while (this.getContainer(candidate)) {
      this.nextBarcodeNum += 1;
      candidate = `PV-${String(this.nextBarcodeNum).padStart(6, "0")}`;
    }
    this.nextBarcodeNum += 1;
    return candidate;
  }

  private validateContainerPlacement(input: {
    boxId: string;
    well: string;
    entityId?: string | null;
    volumeUl: number;
    barcode?: string;
  }): {
    box: BoxOrPlate;
    coords: { rowIndex: number; colIndex: number; well: string };
    resolvedEntityId: string | null;
    explicitBarcode: string | undefined;
  } {
    if (!Number.isFinite(input.volumeUl) || input.volumeUl < 0) {
      throw new Error("Container volume must be a finite non-negative number.");
    }
    const box = this.boxes.get(input.boxId);
    if (!box) throw new Error(`Box/Plate "${input.boxId}" not found.`);
    const coords = parseWellCoordinate(input.well, box.rows, box.cols);

    for (const existing of this.containers.values()) {
      if (existing.boxId === box.id && existing.well === coords.well) {
        throw new Error(
          `Slot ${coords.well} in "${box.name}" is already occupied by ${existing.barcode}.`
        );
      }
    }

    let resolvedEntityId: string | null = null;
    if (input.entityId) {
      const ent = this.getEntity(input.entityId);
      if (!ent) throw new Error(`Entity "${input.entityId}" not found.`);
      resolvedEntityId = ent.id;
    }

    const trimmedBarcode = input.barcode?.trim();
    if (trimmedBarcode && this.getContainer(trimmedBarcode)) {
      throw new Error(`Container barcode "${trimmedBarcode}" already exists.`);
    }

    return {
      box,
      coords,
      resolvedEntityId,
      explicitBarcode: trimmedBarcode || undefined,
    };
  }

  placeContainer(input: {
    boxId: string;
    well: string;
    entityId?: string | null;
    volumeUl: number;
    lowStockThresholdUl?: number;
    concentrationNgUl?: number;
    concentrationUnit?: Container["concentrationUnit"];
    barcode?: string;
    lotNumber?: string;
    freezeThawCount?: number;
    actor?: string;
    notes?: string;
  }): Container {
    const { box, coords, resolvedEntityId, explicitBarcode } =
      this.validateContainerPlacement(input);
    const barcode = explicitBarcode ?? this.allocateBarcode();

    const volumeUl = input.volumeUl === 0 ? 0 : input.volumeUl;
    const ts = nowIso();
    const container: Container = {
      id: makeId("cnt"),
      boxId: box.id,
      entityId: resolvedEntityId,
      well: coords.well,
      rowIndex: coords.rowIndex,
      colIndex: coords.colIndex,
      barcode,
      lotNumber: input.lotNumber,
      volumeUl,
      initialVolumeUl: volumeUl,
      lowStockThresholdUl: input.lowStockThresholdUl ?? 10,
      concentrationNgUl: input.concentrationNgUl,
      concentrationUnit: input.concentrationUnit ?? "ng/uL",
      freezeThawCount: input.freezeThawCount ?? 0,
      status: volumeUl === 0 ? "empty" : "available",
      notes: input.notes,
      createdAt: ts,
      updatedAt: ts,
    };

    this.containers.set(container.id, container);
    this.recordLedger({
      containerId: container.id,
      action: "deposit",
      deltaVolumeUl: volumeUl,
      volumeAfterUl: volumeUl,
      freezeThawDelta: 0,
      actor: input.actor ?? "Lab User",
      notes: input.notes ?? `Placed in ${box.name} ${coords.well}`,
    });

    return structuredClone(container);
  }

  transferVolume(input: InventoryTransferInput): {
    source: Container;
    destination: Container | null;
  } {
    if (!Number.isFinite(input.volumeUl) || input.volumeUl <= 0) {
      throw new Error("Transfer volume must be greater than 0 uL.");
    }

    const sourceFound = this.getContainer(input.sourceContainerId);
    if (!sourceFound) {
      throw new Error(`Source container "${input.sourceContainerId}" not found.`);
    }
    const source = this.containers.get(sourceFound.id)!;
    if (source.status === "discarded") {
      throw new Error(
        `Source container "${source.barcode}" is discarded and cannot be transferred from.`
      );
    }
    if (source.volumeUl < input.volumeUl) {
      throw new Error(
        `Insufficient volume in ${source.barcode} (${source.well}): requested ${input.volumeUl} uL, available ${source.volumeUl} uL.`
      );
    }

    // Validate and resolve destination completely before mutating source inventory
    let targetDest: Container | null = null;
    let createTargetPlacement = false;

    if (input.targetContainerId) {
      const destFound = this.getContainer(input.targetContainerId);
      if (!destFound) {
        throw new Error(`Target container "${input.targetContainerId}" not found.`);
      }
      targetDest = this.containers.get(destFound.id)!;
      if (targetDest.status === "discarded") {
        throw new Error(
          `Target container "${targetDest.barcode}" is discarded and cannot receive volume.`
        );
      }
      if (targetDest.id === source.id) {
        throw new Error(
          `Cannot transfer volume from container "${source.barcode}" to itself.`
        );
      }
    } else if (input.targetBoxId && input.targetWell) {
      this.validateContainerPlacement({
        boxId: input.targetBoxId,
        well: input.targetWell,
        entityId: source.entityId,
        volumeUl: input.volumeUl,
        barcode: input.targetBarcode,
      });
      createTargetPlacement = true;
    }

    const ftDelta = input.incrementFreezeThaw === false ? 0 : 1;
    source.volumeUl = Number((source.volumeUl - input.volumeUl).toFixed(3));
    source.freezeThawCount += ftDelta;
    if (source.volumeUl === 0) {
      source.status = "empty";
    }
    source.updatedAt = nowIso();

    let destination: Container | null = null;

    if (targetDest) {
      targetDest.volumeUl = Number((targetDest.volumeUl + input.volumeUl).toFixed(3));
      targetDest.status = targetDest.volumeUl > 0 ? "available" : targetDest.status;
      targetDest.updatedAt = nowIso();
      destination = targetDest;

      this.recordLedger({
        containerId: targetDest.id,
        action: "deposit",
        deltaVolumeUl: input.volumeUl,
        volumeAfterUl: targetDest.volumeUl,
        freezeThawDelta: 0,
        relatedContainerId: source.id,
        actor: input.actor ?? "Lab User",
        notes: input.notes ?? `Received ${input.volumeUl} uL from ${source.barcode}`,
      });
    } else if (createTargetPlacement) {
      const created = this.placeContainer({
        boxId: input.targetBoxId!,
        well: input.targetWell!,
        entityId: source.entityId,
        volumeUl: input.volumeUl,
        lowStockThresholdUl: source.lowStockThresholdUl,
        concentrationNgUl: source.concentrationNgUl,
        concentrationUnit: source.concentrationUnit,
        barcode: input.targetBarcode,
        lotNumber: source.lotNumber,
        freezeThawCount: 0,
        actor: input.actor ?? "Lab User",
        notes: input.notes ?? `Aliquot from ${source.barcode} (${source.well})`,
      });
      destination = this.containers.get(created.id)!;
    }

    this.recordLedger({
      containerId: source.id,
      action: destination ? "transfer" : "aliquot",
      deltaVolumeUl: -input.volumeUl,
      volumeAfterUl: source.volumeUl,
      freezeThawDelta: ftDelta,
      relatedContainerId: destination?.id,
      actor: input.actor ?? "Lab User",
      notes:
        input.notes ??
        (destination
          ? `Transferred ${input.volumeUl} uL to ${destination.barcode} (${destination.well})`
          : `Aliquoted ${input.volumeUl} uL`),
    });

    return {
      source: structuredClone(source),
      destination: destination ? structuredClone(destination) : null,
    };
  }

  checkoutContainer(
    containerIdOrBarcode: string,
    actor = "Lab User",
    notes?: string
  ): Container {
    const found = this.getContainer(containerIdOrBarcode);
    if (!found) throw new Error(`Container "${containerIdOrBarcode}" not found.`);
    const container = this.containers.get(found.id)!;
    if (container.status === "discarded") {
      throw new Error(
        `Container "${container.barcode}" is discarded and cannot be checked out.`
      );
    }
    container.status = "checked_out";
    container.checkedOutBy = actor;
    container.updatedAt = nowIso();

    this.recordLedger({
      containerId: container.id,
      action: "checkout",
      deltaVolumeUl: 0,
      volumeAfterUl: container.volumeUl,
      freezeThawDelta: 0,
      actor,
      notes: notes ?? "Checked out from storage",
    });

    return structuredClone(container);
  }

  checkinContainer(
    containerIdOrBarcode: string,
    options?: {
      volumeUsedUl?: number;
      incrementFreezeThaw?: boolean;
      actor?: string;
      notes?: string;
    }
  ): Container {
    const found = this.getContainer(containerIdOrBarcode);
    if (!found) throw new Error(`Container "${containerIdOrBarcode}" not found.`);
    const container = this.containers.get(found.id)!;
    if (container.status === "discarded") {
      throw new Error(
        `Container "${container.barcode}" is discarded and cannot be checked in.`
      );
    }
    const rawUsed = options?.volumeUsedUl ?? 0;
    if (!Number.isFinite(rawUsed) || rawUsed < 0) {
      throw new Error("Volume used must be a finite non-negative number.");
    }
    const used = rawUsed === 0 ? 0 : rawUsed;
    if (used > container.volumeUl) {
      throw new Error(
        `Cannot deduct ${used} uL from ${container.barcode}; only ${container.volumeUl} uL remaining.`
      );
    }
    const ftDelta = options?.incrementFreezeThaw === false ? 0 : 1;
    container.volumeUl = Number((container.volumeUl - used).toFixed(3));
    container.freezeThawCount += ftDelta;
    container.checkedOutBy = undefined;
    container.status = container.volumeUl === 0 ? "empty" : "available";
    container.updatedAt = nowIso();

    this.recordLedger({
      containerId: container.id,
      action: "checkin",
      deltaVolumeUl: -used,
      volumeAfterUl: container.volumeUl,
      freezeThawDelta: ftDelta,
      actor: options?.actor ?? "Lab User",
      notes: options?.notes ?? "Checked back into storage",
    });

    return structuredClone(container);
  }

  getLedger(containerId?: string): InventoryLedgerEntry[] {
    const entries = containerId
      ? this.ledger.filter((e) => e.containerId === containerId)
      : this.ledger;
    return structuredClone(entries);
  }

  getLowStockAlerts(): LowStockAlert[] {
    const alerts: LowStockAlert[] = [];
    for (const container of this.containers.values()) {
      if (container.status === "discarded") continue;
      if (container.volumeUl <= container.lowStockThresholdUl) {
        const box = this.boxes.get(container.boxId);
        if (!box) continue;
        const entity = container.entityId
          ? this.entities.get(container.entityId)
          : undefined;
        alerts.push({
          container: structuredClone(container),
          box: structuredClone(box),
          locationPath: this.getLocationPath(box.locationId),
          entity: entity ? structuredClone(entity) : undefined,
          volumeUl: container.volumeUl,
          thresholdUl: container.lowStockThresholdUl,
        });
      }
    }
    return alerts.sort((a, b) => a.volumeUl - b.volumeUl);
  }

  private recordLedger(
    entry: Omit<InventoryLedgerEntry, "id" | "createdAt">
  ): void {
    this.ledger.push({
      ...entry,
      id: makeId("ldg"),
      createdAt: nowIso(),
    });
  }

  // --------------------------------------------------------------------------
  // Structured ELN, @Mentions, Bulk Registration & Assay Results
  // --------------------------------------------------------------------------

  createNotebook(input: {
    title: string;
    project?: string;
    description?: string;
    owner?: string;
  }): Notebook {
    const ts = nowIso();
    const nb: Notebook = {
      id: makeId("nb"),
      title: input.title.trim(),
      project: input.project,
      description: input.description,
      owner: input.owner ?? "Lab User",
      createdAt: ts,
      updatedAt: ts,
    };
    this.notebooks.set(nb.id, nb);
    return structuredClone(nb);
  }

  listNotebooks(): Notebook[] {
    return Array.from(this.notebooks.values()).map((n) => structuredClone(n));
  }

  extractMentionsFromText(text: string): ElnMentionRef[] {
    const refs: ElnMentionRef[] = [];
    const seen = new Set<string>();
    const regex = /@([A-Z]{2,6}-\d{1,6})\b/gi;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(text)) !== null) {
      const entity = this.getEntity(match[1]);
      if (entity && !seen.has(entity.id)) {
        seen.add(entity.id);
        refs.push({
          entityId: entity.id,
          registryId: entity.registryId,
          name: entity.name,
          prefix: entity.prefix,
        });
      }
    }
    return refs;
  }

  private hydrateEntryMentions(blocks: ElnBlock[]): {
    blocks: ElnBlock[];
    mentionedEntityIds: string[];
  } {
    const mentionedSet = new Set<string>();
    const hydrated = blocks.map((block) => {
      if (block.type === "paragraph") {
        const mentions = this.extractMentionsFromText(block.text);
        for (const m of mentions) mentionedSet.add(m.entityId);
        return { ...block, mentions };
      }
      if (block.type === "registration_table") {
        for (const row of block.rows) {
          if (row.registeredEntityId) mentionedSet.add(row.registeredEntityId);
        }
      }
      if (block.type === "assay_table") {
        for (const row of block.rows) {
          const ent = this.getEntity(row.entityRef);
          if (ent) mentionedSet.add(ent.id);
        }
      }
      return block;
    });

    return {
      blocks: structuredClone(hydrated),
      mentionedEntityIds: Array.from(mentionedSet),
    };
  }

  createElnEntry(input: {
    notebookId: string;
    title: string;
    entryDate?: string;
    author?: string;
    templateId?: string;
    blocks?: ElnBlock[];
    tags?: string[];
  }): ElnEntry {
    if (!this.notebooks.has(input.notebookId)) {
      throw new Error(`Notebook "${input.notebookId}" not found.`);
    }
    let initialBlocks = input.blocks ? structuredClone(input.blocks) : undefined;
    if (!initialBlocks && input.templateId) {
      const tpl = BUILTIN_PROTOCOL_TEMPLATES.find((t) => t.id === input.templateId);
      if (tpl) {
        initialBlocks = structuredClone(tpl.blocks).map((b) => ({
          ...b,
          id: makeId("blk"),
        }));
      }
    }
    const { blocks, mentionedEntityIds } = this.hydrateEntryMentions(
      initialBlocks ?? []
    );
    const ts = nowIso();
    const entry: ElnEntry = {
      id: makeId("eln"),
      notebookId: input.notebookId,
      title: input.title.trim(),
      entryDate: input.entryDate ?? ts.slice(0, 10),
      author: input.author ?? "Lab User",
      status: "in_progress",
      templateId: input.templateId,
      blocks,
      mentionedEntityIds,
      tags: input.tags ? [...input.tags] : [],
      createdAt: ts,
      updatedAt: ts,
    };
    this.elnEntries.set(entry.id, entry);
    return structuredClone(entry);
  }

  listElnEntries(notebookId?: string): ElnEntry[] {
    let items = Array.from(this.elnEntries.values());
    if (notebookId) items = items.filter((e) => e.notebookId === notebookId);
    return items
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .map((e) => structuredClone(e));
  }

  getElnEntry(entryId: string): ElnEntry | undefined {
    const entry = this.elnEntries.get(entryId);
    return entry ? structuredClone(entry) : undefined;
  }

  updateElnEntry(
    entryId: string,
    patch: Partial<Pick<ElnEntry, "title" | "status" | "blocks" | "tags" | "entryDate">>
  ): ElnEntry {
    const existing = this.elnEntries.get(entryId);
    if (!existing) throw new Error(`ELN entry "${entryId}" not found.`);
    if (existing.status === "signed") {
      throw new Error("Signed ELN entries are locked and cannot be modified.");
    }
    if (existing.status === "archived") {
      throw new Error("Archived ELN entries are locked and cannot be modified.");
    }
    if (patch.status === "signed") {
      throw new Error("Use signElnEntry() to sign an ELN entry.");
    }

    const hydrated =
      patch.blocks !== undefined
        ? this.hydrateEntryMentions(patch.blocks)
        : {
            blocks: existing.blocks,
            mentionedEntityIds: existing.mentionedEntityIds,
          };

    const updated: ElnEntry = {
      ...existing,
      ...(patch.title !== undefined ? { title: patch.title.trim() } : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.tags !== undefined ? { tags: [...patch.tags] } : {}),
      ...(patch.entryDate !== undefined ? { entryDate: patch.entryDate } : {}),
      blocks: hydrated.blocks,
      mentionedEntityIds: hydrated.mentionedEntityIds,
      updatedAt: nowIso(),
    };
    this.elnEntries.set(updated.id, updated);
    return structuredClone(updated);
  }

  signElnEntry(entryId: string, signedBy = "Lab User"): ElnEntry {
    const existing = this.elnEntries.get(entryId);
    if (!existing) throw new Error(`ELN entry "${entryId}" not found.`);
    const ts = nowIso();
    const updated: ElnEntry = {
      ...existing,
      status: "signed" as ElnEntryStatus,
      signedBy,
      signedAt: ts,
      updatedAt: ts,
    };
    this.elnEntries.set(updated.id, updated);
    return structuredClone(updated);
  }

  bulkRegisterFromElnTable(
    entryId: string,
    blockId: string,
    options?: {
      author?: string;
      allowDuplicateSequence?: boolean;
    }
  ): {
    entry: ElnEntry;
    registered: RegistryEntity[];
    containers: Container[];
    errors: Array<{ rowId: string; message: string }>;
  } {
    const entry = this.elnEntries.get(entryId);
    if (!entry) throw new Error(`ELN entry "${entryId}" not found.`);
    if (entry.status === "signed") {
      throw new Error("Signed ELN entries are locked and cannot have blocks modified.");
    }
    if (entry.status === "archived") {
      throw new Error("Archived ELN entries are locked and cannot have blocks modified.");
    }

    const blockIdx = entry.blocks.findIndex((b) => b.id === blockId);
    if (blockIdx === -1) {
      throw new Error(`Block "${blockId}" not found in ELN entry "${entryId}".`);
    }
    const block = entry.blocks[blockIdx];
    if (block.type !== "registration_table") {
      throw new Error(`Block "${blockId}" is not a registration_table.`);
    }

    const tableBlock = structuredClone(block) as ElnRegistrationTableBlock;
    const registered: RegistryEntity[] = [];
    const containers: Container[] = [];
    const errors: Array<{ rowId: string; message: string }> = [];

    for (const row of tableBlock.rows) {
      if (row.registeredEntityId && this.entities.has(row.registeredEntityId)) {
        continue;
      }
      try {
        const entity = this.registerEntity({
          schemaIdOrPrefix: tableBlock.schemaPrefix,
          name: row.name,
          sequence: row.sequence,
          topology: row.topology,
          moleculeType: row.moleculeType,
          fields: row.fields,
          author: options?.author ?? entry.author,
          allowDuplicateSequence: options?.allowDuplicateSequence,
        });
        row.registeredEntityId = entity.id;
        row.registeredRegistryId = entity.registryId;
        row.error = undefined;
        registered.push(entity);

        if (tableBlock.targetBoxId) {
          const nextWell = this.findNextOpenWell(tableBlock.targetBoxId);
          if (nextWell) {
            const container = this.placeContainer({
              boxId: tableBlock.targetBoxId,
              well: nextWell,
              entityId: entity.id,
              volumeUl: tableBlock.defaultVolumeUl ?? 50,
              concentrationNgUl: tableBlock.defaultConcentrationNgUl,
              actor: options?.author ?? entry.author,
              notes: `Bulk-registered from ELN "${entry.title}"`,
            });
            containers.push(container);
          } else {
            const box = this.boxes.get(tableBlock.targetBoxId);
            const message = box
              ? `Entity ${entity.registryId} registered, but target box "${box.name}" (${box.id}) is full; container placement skipped.`
              : `Entity ${entity.registryId} registered, but target box "${tableBlock.targetBoxId}" was not found; container placement skipped.`;
            row.error = message;
            errors.push({ rowId: row.id, message });
          }
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        row.error = message;
        errors.push({ rowId: row.id, message });
      }
    }

    const nextBlocks = structuredClone(entry.blocks);
    nextBlocks[blockIdx] = tableBlock;
    const updatedEntry = this.updateElnEntry(entry.id, { blocks: nextBlocks });

    return {
      entry: updatedEntry,
      registered,
      containers,
      errors,
    };
  }

  recordAssayResult(input: {
    entityIdOrRegistryId: string;
    elnEntryId?: string;
    assayName: string;
    assayType: AssayType;
    passed: boolean | null;
    metrics: Record<string, string | number | boolean>;
    notes?: string;
    recordedBy?: string;
  }): AssayResult {
    const entity = this.getEntity(input.entityIdOrRegistryId);
    if (!entity) {
      throw new Error(`Entity "${input.entityIdOrRegistryId}" not found.`);
    }
    const result: AssayResult = {
      id: makeId("asy"),
      entityId: entity.id,
      elnEntryId: input.elnEntryId,
      assayName: input.assayName.trim(),
      assayType: input.assayType,
      passed: input.passed,
      metrics: structuredClone(input.metrics),
      notes: input.notes,
      recordedBy: input.recordedBy ?? "Lab User",
      recordedAt: nowIso(),
    };
    this.assayResults.set(result.id, result);
    return structuredClone(result);
  }

  syncAssayTableFromEln(
    entryId: string,
    blockId: string,
    recordedBy?: string
  ): {
    entry: ElnEntry;
    recorded: AssayResult[];
    errors: Array<{ rowId: string; message: string }>;
  } {
    const entry = this.elnEntries.get(entryId);
    if (!entry) throw new Error(`ELN entry "${entryId}" not found.`);
    if (entry.status === "signed") {
      throw new Error("Signed ELN entries are locked and cannot have blocks modified.");
    }
    if (entry.status === "archived") {
      throw new Error("Archived ELN entries are locked and cannot have blocks modified.");
    }
    const blockIdx = entry.blocks.findIndex((b) => b.id === blockId);
    if (blockIdx === -1) throw new Error(`Block "${blockId}" not found.`);
    const block = entry.blocks[blockIdx];
    if (block.type !== "assay_table") {
      throw new Error(`Block "${blockId}" is not an assay_table.`);
    }

    const assayBlock = structuredClone(block) as ElnAssayTableBlock;
    const recorded: AssayResult[] = [];
    const errors: Array<{ rowId: string; message: string }> = [];

    for (const row of assayBlock.rows) {
      if (row.recordedResultId && this.assayResults.has(row.recordedResultId)) {
        continue;
      }
      try {
        const res = this.recordAssayResult({
          entityIdOrRegistryId: row.entityRef,
          elnEntryId: entry.id,
          assayName: row.assayName,
          assayType: row.assayType,
          passed: row.passed,
          metrics: row.metrics,
          notes: row.notes,
          recordedBy: recordedBy ?? entry.author,
        });
        row.recordedResultId = res.id;
        recorded.push(res);
      } catch (err) {
        errors.push({
          rowId: row.id,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }

    const nextBlocks = structuredClone(entry.blocks);
    nextBlocks[blockIdx] = assayBlock;
    const updatedEntry = this.updateElnEntry(entry.id, { blocks: nextBlocks });

    return { entry: updatedEntry, recorded, errors };
  }

  listAssayResultsForEntity(entityIdOrRegistryId: string): AssayResult[] {
    const entity = this.getEntity(entityIdOrRegistryId);
    if (!entity) return [];
    return Array.from(this.assayResults.values())
      .filter((r) => r.entityId === entity.id)
      .sort((a, b) => b.recordedAt.localeCompare(a.recordedAt))
      .map((r) => structuredClone(r));
  }

  listAllAssayResults(): AssayResult[] {
    return Array.from(this.assayResults.values())
      .sort((a, b) => b.recordedAt.localeCompare(a.recordedAt))
      .map((r) => structuredClone(r));
  }
}

// ============================================================================
// Default Workspace Seed Factory
// ============================================================================

export function createDefaultLimsDatabase(
  starterConstructs: Construct[] = []
): LimsDatabase {
  const db = new LimsDatabase({ seedBuiltinSchemas: true });

  // 1. Register starter constructs (if provided) + baseline reagents
  const registeredPlasmids: RegistryEntity[] = [];
  for (const c of starterConstructs) {
    try {
      const entity = db.registerConstruct(c, { author: "pStash Vault" });
      registeredPlasmids.push(entity);
    } catch {
      // Skip duplicate starter constructs gracefully
    }
  }

  if (registeredPlasmids.length === 0) {
    registeredPlasmids.push(
      db.registerEntity({
        schemaIdOrPrefix: "PLM",
        name: "pUC19",
        description: "Standard high-copy E. coli cloning vector (AmpR)",
        status: "verified",
        sequence: "ATGACCATGATTACGCCAAGCTTGCATGCCTGCAGGTCGACTCTAGAGGATCCCCGGGTACCGAGCTCGAATTC",
        topology: "circular",
        moleculeType: "dsDNA",
        author: "pStash Lab",
        fields: {
          resistance: "Ampicillin",
          origin: "ColE1 / pUC",
          promoter: "lac",
          copy_number: "High",
          sequence_verified: true,
        },
      })
    );
  }

  const primaryPlm = registeredPlasmids[0];

  const fwdPrimer = db.registerEntity({
    schemaIdOrPrefix: "OLG",
    name: "M13-F (-20)",
    sequence: "GTAAAACGACGGCCAGT",
    topology: "linear",
    moleculeType: "ssDNA",
    author: "pStash Lab",
    fields: {
      tm_c: 56.2,
      gc_percent: 58.8,
      purification: "Standard Desalt",
      scale: "25 nmol",
      target_plasmid: primaryPlm.id,
    },
  });

  const revPrimer = db.registerEntity({
    schemaIdOrPrefix: "OLG",
    name: "M13-R (-27)",
    sequence: "CAGGAAACAGCTATGAC",
    topology: "linear",
    moleculeType: "ssDNA",
    author: "pStash Lab",
    fields: {
      tm_c: 52.4,
      gc_percent: 47.1,
      purification: "Standard Desalt",
      scale: "25 nmol",
      target_plasmid: primaryPlm.id,
    },
  });

  const neb5 = db.registerEntity({
    schemaIdOrPrefix: "STR",
    name: "NEB 5-alpha Competent E. coli",
    author: "pStash Lab",
    fields: {
      species: "Escherichia coli",
      genotype: "fhuA2 Δ(argF-lacZ)U169 phoA glnV44 Φ80 Δ(lacZ)M15 gyrA96 recA1 relA1 endA1 thi-1 hsdR17",
      biosafety_level: "BSL-1",
      harbored_plasmid: primaryPlm.id,
    },
  });

  // 2. Spatial Location Tree: Room -> -80 Freezer -> Rack -> 9x9 Cryo Box & 96-Well Working Plate
  const labRoom = db.createLocation({
    name: "Wet Lab 402",
    kind: "room",
    temperatureC: 21,
  });
  const freezer80 = db.createLocation({
    parentId: labRoom.id,
    name: "-80°C Freezer Alpha",
    kind: "freezer",
    temperatureC: -80,
    barcode: "FRZ-001",
  });
  const rackA = db.createLocation({
    parentId: freezer80.id,
    name: "Rack A (Shelf 2)",
    kind: "rack",
    temperatureC: -80,
  });
  const fridge4 = db.createLocation({
    parentId: labRoom.id,
    name: "4°C Deli Fridge",
    kind: "freezer",
    temperatureC: 4,
  });

  const cryoBox = db.createBoxOrPlate({
    locationId: rackA.id,
    name: "Plasmids & Stocks Box 01",
    format: "9x9",
    barcode: "BOX-PLM-01",
  });
  const workingPlate = db.createBoxOrPlate({
    locationId: fridge4.id,
    name: "Working Assay Plate 96",
    format: "96-well",
    barcode: "PLT-96-01",
  });

  // Place starter containers
  registeredPlasmids.forEach((plm, idx) => {
    const well = formatWellLabel(0, idx);
    db.placeContainer({
      boxId: cryoBox.id,
      well,
      entityId: plm.id,
      volumeUl: 45 - idx * 8,
      lowStockThresholdUl: 10,
      concentrationNgUl: 240 + idx * 55,
      concentrationUnit: "ng/uL",
      lotNumber: `LOT-2026-0${idx + 1}`,
      actor: "pStash Lab",
    });
  });

  db.placeContainer({
    boxId: cryoBox.id,
    well: "B1",
    entityId: fwdPrimer.id,
    volumeUl: 100,
    concentrationNgUl: 100,
    concentrationUnit: "uM",
    actor: "pStash Lab",
  });
  db.placeContainer({
    boxId: cryoBox.id,
    well: "B2",
    entityId: revPrimer.id,
    volumeUl: 100,
    concentrationNgUl: 100,
    concentrationUnit: "uM",
    actor: "pStash Lab",
  });
  db.placeContainer({
    boxId: cryoBox.id,
    well: "C1",
    entityId: neb5.id,
    volumeUl: 500,
    concentrationNgUl: 1.2,
    concentrationUnit: "OD600",
    actor: "pStash Lab",
  });
  db.placeContainer({
    boxId: workingPlate.id,
    well: "A1",
    entityId: primaryPlm.id,
    volumeUl: 8,
    lowStockThresholdUl: 10,
    concentrationNgUl: 50,
    concentrationUnit: "ng/uL",
    actor: "pStash Lab",
    notes: "Normalized working dilution (low stock demo)",
  });

  // 3. Notebook + Structured ELN Entry + Sample Assay Result
  const nb = db.createNotebook({
    title: "Molecular Cloning & Vector QC",
    project: "Core Plasmid Library",
    description: "Validated constructs, sequencing runs, and liquid-handling batches.",
    owner: "pStash Lab",
  });

  const entry = db.createElnEntry({
    notebookId: nb.id,
    title: `Initial Plasmid Verification — ${primaryPlm.name}`,
    author: "pStash Lab",
    tags: ["qc", "sanger", "plasmid"],
    blocks: [
      {
        id: "blk_intro",
        type: "heading",
        level: 2,
        text: "Construct & Primer Summary",
      },
      {
        id: "blk_body",
        type: "paragraph",
        text: `Verified @${primaryPlm.registryId} stock using @${fwdPrimer.registryId} and @${revPrimer.registryId} sequencing primers. Glycerol stock archived in @${neb5.registryId}.`,
      },
      {
        id: "blk_reg_demo",
        type: "registration_table",
        title: "New Constructs Batch",
        schemaPrefix: "PLM",
        columns: ["resistance", "origin", "promoter", "copy_number"],
        targetBoxId: cryoBox.id,
        defaultVolumeUl: 50,
        defaultConcentrationNgUl: 200,
        rows: [
          {
            id: "row_demo_1",
            name: "pLV-EF1a-mScarlet3",
            sequence: "ATGGTGAGCAAGGGCGAGGCAGTGATCAAGGAGTTCATGCGGTTCAAGGTGCACATGGAGGGCTCCATGAAC",
            topology: "circular",
            moleculeType: "dsDNA",
            fields: {
              resistance: "Ampicillin",
              origin: "ColE1 / pUC",
              promoter: "EF1a",
              copy_number: "High",
            },
          },
        ],
      },
      {
        id: "blk_assay_demo",
        type: "assay_table",
        title: "Sanger & Nanodrop QC",
        rows: [
          {
            id: "asy_row_1",
            entityRef: primaryPlm.registryId,
            assayName: "Full-Plasmid Sanger QC",
            assayType: "sanger_qc",
            passed: true,
            metrics: {
              identity_pct: 100,
              a260_a280: 1.88,
              conc_ng_ul: 240,
            },
            notes: "100% match across promoter and MCS",
          },
        ],
      },
    ],
  });

  db.syncAssayTableFromEln(entry.id, "blk_assay_demo", "pStash Lab");

  return db;
}
