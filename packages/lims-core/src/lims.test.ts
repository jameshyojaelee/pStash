import { describe, expect, it } from "vitest";
import { createBaseConstruct, reverseComplement, rotateOrigin } from "@pstash/bio-core";
import { PET28A_EGFP_CONSTRUCT, PUC19_CONSTRUCT } from "@pstash/bio-core/fixtures";
import {
  BUILTIN_PROTOCOL_TEMPLATES,
  DuplicateSequenceError,
  LimsDatabase,
  SchemaValidationError,
  boothMinimalRotation,
  canonicalSequenceHash,
  createDefaultLimsDatabase,
  exportEchoWorklistCsv,
  exportHamiltonWorklistCsv,
  exportInventoryCsv,
  exportOpentronsPython,
  generateZplLabels,
} from "./index";

function bruteForceMinimalRotation(s: string): string {
  if (s.length <= 1) return s;
  let best = s;
  for (let i = 1; i < s.length; i++) {
    const rot = s.slice(i) + s.slice(0, i);
    if (rot < best) best = rot;
  }
  return best;
}

describe("Canonical circular DNA hashing (Booth's algorithm)", () => {
  it("matches brute-force minimal rotation on edge and repetitive strings", () => {
    const samples = [
      "",
      "A",
      "ba",
      "aba",
      "ababab",
      "aaabaaac",
      "CGATCGATCGAT",
      "TTTTAAAACCCCGGGG",
      "GATCGATCAA",
    ];
    for (const s of samples) {
      expect(boothMinimalRotation(s)).toBe(bruteForceMinimalRotation(s));
    }
  });

  it("produces identical canonical hash for pUC19 rotated by 500 bp and reverse-complemented", () => {
    const baseHash = canonicalSequenceHash(PUC19_CONSTRUCT.sequence, "circular", "dsDNA");
    const rotated = rotateOrigin(PUC19_CONSTRUCT, 500);
    const rotatedHash = canonicalSequenceHash(rotated.sequence, "circular", "dsDNA");
    expect(rotatedHash).toBe(baseHash);

    const revCompSeq = reverseComplement(rotated.sequence, false);
    const revCompHash = canonicalSequenceHash(revCompSeq, "circular", "dsDNA");
    expect(revCompHash).toBe(baseHash);

    // Lowercase/whitespace formatting should also match
    const messy = revCompSeq.slice(0, 100).toLowerCase() + "\n " + revCompSeq.slice(100);
    expect(canonicalSequenceHash(messy, "circular", "dsDNA")).toBe(baseHash);

    // Single-base SNP must produce a distinct hash
    const mutated =
      (PUC19_CONSTRUCT.sequence[0] === "A" ? "G" : "A") +
      PUC19_CONSTRUCT.sequence.slice(1);
    expect(canonicalSequenceHash(mutated, "circular", "dsDNA")).not.toBe(baseHash);

    // Linear topology must differ from circular
    expect(canonicalSequenceHash(PUC19_CONSTRUCT.sequence, "linear", "dsDNA")).not.toBe(
      baseHash
    );
  });
});

describe("Typed Bio-Registry, Custom Schemas, Deduplication & Lineage", () => {
  it("auto-increments registry IDs and validates custom schema fields", () => {
    const db = new LimsDatabase();

    const vectorSchema = db.createSchema({
      name: "Viral Vector",
      prefix: "VEC",
      color: "#06B6D4",
      fields: [
        {
          key: "serotype",
          label: "Serotype",
          type: "dropdown",
          required: true,
          options: ["AAV2", "AAV9", "Lentivirus-VSVG"],
        },
        { key: "titer_vg_ml", label: "Titer", type: "number", unit: "vg/mL" },
        { key: "helper_free", label: "Helper-Free", type: "boolean", defaultValue: true },
        { key: "production_date", label: "Production Date", type: "date" },
        { key: "backbone_plasmid", label: "Backbone", type: "entity_link", targetSchemaPrefix: "PLM" },
      ],
    });

    expect(vectorSchema.prefix).toBe("VEC");

    const plm = db.registerConstruct(PUC19_CONSTRUCT);
    expect(plm.registryId).toBe("PLM-0001");

    // Validation failure on invalid dropdown & missing required field
    expect(() =>
      db.registerEntity({
        schemaIdOrPrefix: "VEC",
        name: "Bad Vector",
        fields: { serotype: "AAV-Invalid" },
      })
    ).toThrow(SchemaValidationError);

    const vec1 = db.registerEntity({
      schemaIdOrPrefix: "VEC",
      name: "AAV9-CAG-GFP",
      fields: {
        serotype: "AAV9",
        titer_vg_ml: 1.4e13,
        production_date: "2026-12-10",
        backbone_plasmid: plm.registryId,
      },
    });

    expect(vec1.registryId).toBe("VEC-0001");
    expect(vec1.fields.helper_free).toBe(true);
    expect(vec1.fields.backbone_plasmid).toBe(plm.id);

    const lineage = db.getLineage(vec1.id);
    expect(lineage.parents).toHaveLength(1);
    expect(lineage.parents[0].entity.registryId).toBe("PLM-0001");

    const plmLineage = db.getLineage("PLM-0001");
    expect(plmLineage.children).toHaveLength(1);
    expect(plmLineage.children[0].entity.registryId).toBe("VEC-0001");
  });

  it("blocks registering rotated or reverse-complemented duplicate plasmids unless allowed", () => {
    const db = new LimsDatabase();
    const first = db.registerConstruct(PET28A_EGFP_CONSTRUCT);
    expect(first.registryId).toBe("PLM-0001");

    const rotated = rotateOrigin(PET28A_EGFP_CONSTRUCT, 500);
    const revCompRotated = reverseComplement(rotated.sequence, false);

    let caught: unknown;
    try {
      db.registerEntity({
        schemaIdOrPrefix: "PLM",
        name: "pET28a-eGFP-duplicate-rc",
        sequence: revCompRotated,
        topology: "circular",
        moleculeType: "dsDNA",
        fields: { resistance: "Kanamycin" },
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(DuplicateSequenceError);
    const dupErr = caught as DuplicateSequenceError;
    expect(dupErr.match.matchedEntity.registryId).toBe("PLM-0001");
    expect(dupErr.match.matchKind).toBe("reverse_complement_rotation");

    // Explicit override succeeds
    const copy = db.registerEntity({
      schemaIdOrPrefix: "PLM",
      name: "pET28a-eGFP-lot2",
      sequence: revCompRotated,
      topology: "circular",
      moleculeType: "dsDNA",
      allowDuplicateSequence: true,
      fields: { resistance: "Kanamycin" },
    });
    expect(copy.registryId).toBe("PLM-0002");
  });
});

describe("Spatial Freezer / Plate Inventory, Aliquots & Low-Stock Alerts", () => {
  it("tracks locations, 9x9/96-well placement, volume transfers, freeze-thaws, and alerts", () => {
    const db = new LimsDatabase();
    const plm = db.registerConstruct(PUC19_CONSTRUCT);

    const room = db.createLocation({ name: "Lab 204", kind: "room" });
    const freezer = db.createLocation({
      parentId: room.id,
      name: "-80 Freezer B",
      kind: "freezer",
      temperatureC: -80,
    });
    const rack = db.createLocation({
      parentId: freezer.id,
      name: "Rack 3",
      kind: "rack",
      temperatureC: -80,
    });

    expect(db.getLocationPath(rack.id)).toBe("Lab 204 / -80 Freezer B / Rack 3");

    const cryoBox = db.createBoxOrPlate({
      locationId: rack.id,
      name: "Cryo Box A",
      format: "9x9",
    });
    const plate96 = db.createBoxOrPlate({
      locationId: freezer.id,
      name: "Cherry-Pick Plate 1",
      format: "96-well",
    });

    const masterTube = db.placeContainer({
      boxId: cryoBox.id,
      well: "A1",
      entityId: plm.id,
      volumeUl: 50,
      lowStockThresholdUl: 15,
      concentrationNgUl: 320,
      barcode: "PV-MASTER-01",
    });

    // Collision guard
    expect(() =>
      db.placeContainer({
        boxId: cryoBox.id,
        well: "A1",
        entityId: plm.id,
        volumeUl: 20,
      })
    ).toThrow(/already occupied/);

    // Transfer 40 uL to 96-well plate well B3 -> leaves 10 uL (triggers low-stock alert <= 15 uL)
    const { source, destination } = db.transferVolume({
      sourceContainerId: masterTube.id,
      volumeUl: 40,
      targetBoxId: plate96.id,
      targetWell: "B3",
      actor: "Dr. Chen",
    });

    expect(source.volumeUl).toBe(10);
    expect(source.freezeThawCount).toBe(1);
    expect(destination?.well).toBe("B3");
    expect(destination?.volumeUl).toBe(40);
    expect(destination?.entityId).toBe(plm.id);

    // Checkout & checkin with additional volume use
    db.checkoutContainer(destination!.id, "Dr. Chen");
    const checkedIn = db.checkinContainer(destination!.id, {
      volumeUsedUl: 15,
      actor: "Dr. Chen",
    });
    expect(checkedIn.volumeUl).toBe(25);
    expect(checkedIn.freezeThawCount).toBe(1);
    expect(checkedIn.status).toBe("available");

    const alerts = db.getLowStockAlerts();
    expect(alerts).toHaveLength(1);
    expect(alerts[0].container.barcode).toBe("PV-MASTER-01");
    expect(alerts[0].locationPath).toBe("Lab 204 / -80 Freezer B / Rack 3");

    // Audit ledger captured deposit + transfer
    const sourceLedger = db.getLedger(masterTube.id);
    expect(sourceLedger.map((l) => l.action)).toEqual(["deposit", "transfer"]);
  });
});

describe("ZPL Barcode Labels & Liquid-Handler Worklist Exporters", () => {
  it("generates ZPL II labels, Echo nL CSV, Opentrons OT-2/Flex Python, and Hamilton CSV", () => {
    const db = createDefaultLimsDatabase([PUC19_CONSTRUCT, PET28A_EGFP_CONSTRUCT]);
    const containers = db.listContainers();
    const resolveCtx = (c: (typeof containers)[number]) => {
      const box = db.getBox(c.boxId);
      const entity = c.entityId ? db.getEntity(c.entityId) : undefined;
      return {
        box,
        entity,
        locationPath: box ? db.getLocationPath(box.locationId) : undefined,
      };
    };

    const zpl = generateZplLabels(containers.slice(0, 2), resolveCtx, {
      dpi: 300,
      includeQr: true,
      includeLinearBarcode: true,
    });
    expect(zpl).toContain("^XA");
    expect(zpl).toContain("^BQN,2,4^FDQA,");
    expect(zpl).toContain("PLM-0001");
    expect(zpl).toContain("^XZ");

    const csv = exportInventoryCsv(containers, resolveCtx);
    expect(csv.split("\n").length).toBe(containers.length + 1);
    expect(csv).toContain("PLM-0001");

    const tasks = [
      {
        sourcePlateName: "Source_384",
        sourceBarcode: "SRC-001",
        sourceWell: "A1",
        destinationPlateName: "Dest_96",
        destinationBarcode: "DST-001",
        destinationWell: "C4",
        volumeUl: 0.125, // 125 nL
        registryId: "PLM-0001",
        sampleName: "pUC19",
      },
      {
        sourcePlateName: "Source_384",
        sourceBarcode: "SRC-001",
        sourceWell: "A2",
        destinationPlateName: "Dest_96",
        destinationBarcode: "DST-001",
        destinationWell: "C5",
        volumeUl: 2.5,
        registryId: "PLM-0002",
        sampleName: "pET28a-eGFP",
      },
    ];

    const echoCsv = exportEchoWorklistCsv(tasks);
    expect(echoCsv).toContain("Source Plate Name,Source Plate Barcode");
    expect(echoCsv).toContain(",A1,Dest_96,DST-001,384LDV_Plus,C4,125,pUC19,PLM-0001");
    expect(echoCsv).toContain(",A2,Dest_96,DST-001,384LDV_Plus,C5,2500,pET28a-eGFP,PLM-0002");

    const ot2Py = exportOpentronsPython(tasks, { robotType: "OT-2" });
    expect(ot2Py).toContain("from opentrons import protocol_api");
    expect(ot2Py).toContain('"robotType": "OT-2"');
    expect(ot2Py).toContain('pipette.transfer(0.13, source_plate["A1"], dest_plate["C4"]');

    const flexPy = exportOpentronsPython(tasks, { robotType: "Flex" });
    expect(flexPy).toContain('"robotType": "Flex"');
    expect(flexPy).toContain("flex_1channel_50");

    const hamCsv = exportHamiltonWorklistCsv(tasks);
    expect(hamCsv).toContain("SourceRack,SourceBarcode,SourcePosition");
    expect(hamCsv).toContain("HighVolumeFilter_Water_DispenseSurface,PLM-0001,pUC19");
  });
});

describe("Structured ELN, @Mentions, Bulk Registration, Assay Linking & Snapshot Persistence", () => {
  it("parses @mentions, bulk-registers ELN table rows with box placement, links assays, and roundtrips JSON", () => {
    const db = new LimsDatabase();
    const plm1 = db.registerConstruct(PUC19_CONSTRUCT);

    const room = db.createLocation({ name: "Lab 1", kind: "room" });
    const cryoBox = db.createBoxOrPlate({
      locationId: room.id,
      name: "ELN Output Box",
      format: "9x9",
    });

    const nb = db.createNotebook({ title: "CRISPR Screen Notebook", project: "Cas9" });
    const entry = db.createElnEntry({
      notebookId: nb.id,
      title: "Gibson Cloning Batch 12",
      templateId: BUILTIN_PROTOCOL_TEMPLATES[1].id,
      blocks: [
        {
          id: "p_1",
          type: "paragraph",
          text: `Cloned inserts into @${plm1.registryId} backbone.`,
        },
        {
          id: "reg_tbl",
          type: "registration_table",
          title: "New Constructs",
          schemaPrefix: "PLM",
          columns: ["resistance", "origin", "promoter"],
          targetBoxId: cryoBox.id,
          defaultVolumeUl: 40,
          defaultConcentrationNgUl: 180,
          rows: [
            {
              id: "r1",
              name: "pCMV-mNeonGreen",
              sequence: "ATGGTGAGCAAGGGCGAGGAGGATAACATGGCCATCATCAAGGAGTTCATGCGCTTCAAG",
              topology: "circular",
              moleculeType: "dsDNA",
              fields: { resistance: "Kanamycin", origin: "ColE1 / pUC", promoter: "CMV" },
            },
            {
              id: "r2",
              name: "pCMV-mNeonGreen-dup-rotated",
              sequence: "AGGAGGATAACATGGCCATCATCAAGGAGTTCATGCGCTTCAAGATGGTGAGCAAGGGCG",
              topology: "circular",
              moleculeType: "dsDNA",
              fields: { resistance: "Kanamycin", origin: "ColE1 / pUC", promoter: "CMV" },
            },
          ],
        },
        {
          id: "asy_tbl",
          type: "assay_table",
          title: "Sanger QC",
          rows: [
            {
              id: "ar1",
              entityRef: "PLM-0002",
              assayName: "Sanger Sequencing",
              assayType: "sanger_qc",
              passed: true,
              metrics: { identity_pct: 100, q_score: 54 },
            },
          ],
        },
      ],
    });

    // Mention extracted for @PLM-0001
    expect(entry.mentionedEntityIds).toContain(plm1.id);

    // Bulk register: row 1 succeeds as PLM-0002 & placed in A1; row 2 blocked as rotated duplicate!
    const bulkResult = db.bulkRegisterFromElnTable(entry.id, "reg_tbl");
    expect(bulkResult.registered).toHaveLength(1);
    expect(bulkResult.registered[0].registryId).toBe("PLM-0002");
    expect(bulkResult.containers).toHaveLength(1);
    expect(bulkResult.containers[0].well).toBe("A1");
    expect(bulkResult.errors).toHaveLength(1);
    expect(bulkResult.errors[0].message).toContain("Duplicate sequence detected");

    // Sync assay table
    const assaySync = db.syncAssayTableFromEln(entry.id, "asy_tbl");
    expect(assaySync.recorded).toHaveLength(1);
    expect(db.listAssayResultsForEntity("PLM-0002")).toHaveLength(1);

    // Sign locks blocks
    const signed = db.signElnEntry(entry.id, "PI Reviewer");
    expect(signed.status).toBe("signed");
    expect(() => db.updateElnEntry(entry.id, { blocks: [] })).toThrow(/Signed ELN entries are locked/);

    // JSON snapshot roundtrip
    const json = db.toJSON();
    const restored = LimsDatabase.fromJSON(json);
    expect(restored.getEntity("PLM-0002")?.name).toBe("pCMV-mNeonGreen");
    expect(restored.listContainers({ boxId: cryoBox.id })).toHaveLength(1);
    expect(restored.listAssayResultsForEntity("PLM-0002")).toHaveLength(1);
  });
});

describe("v0.1.6 Adversarial Hardening Regressions (H4.1, H4.4, M4.6, L4.8)", () => {
  it("H4.1: keeps transferVolume atomic on target failure, rejects NaN/<=0/negative volumes, and blocks discarded containers", () => {
    const db = new LimsDatabase();
    const plm = db.registerConstruct(PUC19_CONSTRUCT);
    const room = db.createLocation({ name: "Lab 1", kind: "room" });
    const box = db.createBoxOrPlate({ locationId: room.id, name: "Cryo 1", format: "9x9" });

    const src = db.placeContainer({
      boxId: box.id,
      well: "A1",
      entityId: plm.id,
      volumeUl: 100,
      barcode: "SRC-01",
    });
    const occupied = db.placeContainer({
      boxId: box.id,
      well: "A2",
      entityId: plm.id,
      volumeUl: 25,
      barcode: "OCC-02",
    });

    // Reject NaN / Infinity / <= 0 in transferVolume
    for (const badVol of [NaN, Infinity, -Infinity, 0, -10]) {
      expect(() =>
        db.transferVolume({
          sourceContainerId: src.id,
          volumeUl: badVol,
          targetBoxId: box.id,
          targetWell: "B1",
        })
      ).toThrow();
    }

    // Reject NaN / Infinity / negative in placeContainer and checkinContainer
    for (const badVol of [NaN, Infinity, -1]) {
      expect(() =>
        db.placeContainer({ boxId: box.id, well: "B1", volumeUl: badVol })
      ).toThrow();
      expect(() =>
        db.checkinContainer(src.id, { volumeUsedUl: badVol })
      ).toThrow();
    }

    // Non-atomic target failures must NOT deplete source or increment freezeThawCount or add ledger rows
    const ledgerCountBefore = db.getLedger(src.id).length;
    expect(() =>
      db.transferVolume({
        sourceContainerId: src.id,
        volumeUl: 50,
        targetContainerId: "missing-id",
      })
    ).toThrow(/not found/);
    expect(() =>
      db.transferVolume({
        sourceContainerId: src.id,
        volumeUl: 50,
        targetBoxId: box.id,
        targetWell: "A2",
      })
    ).toThrow(/already occupied/);
    expect(() =>
      db.transferVolume({
        sourceContainerId: src.id,
        volumeUl: 50,
        targetBoxId: "missing-box",
        targetWell: "B1",
      })
    ).toThrow(/not found/);
    expect(() =>
      db.transferVolume({
        sourceContainerId: src.id,
        volumeUl: 50,
        targetBoxId: box.id,
        targetWell: "Z99",
      })
    ).toThrow(/out of bounds/);
    expect(() =>
      db.transferVolume({
        sourceContainerId: src.id,
        volumeUl: 50,
        targetBoxId: box.id,
        targetWell: "B1",
        targetBarcode: occupied.barcode,
      })
    ).toThrow(/already exists/);

    const srcAfterFailures = db.getContainer(src.id)!;
    expect(srcAfterFailures.volumeUl).toBe(100);
    expect(srcAfterFailures.freezeThawCount).toBe(0);
    expect(srcAfterFailures.status).toBe("available");
    expect(db.getLedger(src.id)).toHaveLength(ledgerCountBefore);

    // Discarded source/target containers rejected in transferVolume and checkoutContainer
    const snap = db.toSnapshot();
    const discardedSrc = snap.containers.find((c) => c.id === src.id)!;
    discardedSrc.status = "discarded";
    const dbWithDiscarded = LimsDatabase.fromSnapshot(snap);

    expect(() =>
      dbWithDiscarded.transferVolume({
        sourceContainerId: src.id,
        volumeUl: 10,
        targetBoxId: box.id,
        targetWell: "B1",
      })
    ).toThrow(/discarded/i);
    expect(() =>
      dbWithDiscarded.transferVolume({
        sourceContainerId: occupied.id,
        volumeUl: 10,
        targetContainerId: src.id,
      })
    ).toThrow(/discarded/i);
    expect(() => dbWithDiscarded.checkoutContainer(src.id)).toThrow(/discarded/i);
    expect(() => dbWithDiscarded.checkinContainer(src.id)).toThrow(/discarded/i);
    expect(dbWithDiscarded.getContainer(occupied.id)!.volumeUl).toBe(25);
  });

  it("H4.4: blocks bulkRegisterFromElnTable and syncAssayTableFromEln on signed and archived ELN entries before any mutations", () => {
    const db = new LimsDatabase();
    const existingPlm = db.registerConstruct(PUC19_CONSTRUCT);
    const room = db.createLocation({ name: "Lab 1", kind: "room" });
    const box = db.createBoxOrPlate({ locationId: room.id, name: "Box 1", format: "9x9" });
    const nb = db.createNotebook({ title: "Locked NB" });

    const makeLockedEntry = (status: "signed" | "archived") => {
      const entry = db.createElnEntry({
        notebookId: nb.id,
        title: `Entry ${status}`,
        blocks: [
          {
            id: "reg_1",
            type: "registration_table",
            title: "Reg",
            schemaPrefix: "PLM",
            columns: ["resistance"],
            targetBoxId: box.id,
            rows: [
              {
                id: "r1",
                name: "LeakedPlasmid",
                sequence: "ATGCGTACGTACGTACGTACGTACGTACGTAC",
                topology: "circular",
                moleculeType: "dsDNA",
                fields: { resistance: "Kanamycin" },
              },
            ],
          },
          {
            id: "asy_1",
            type: "assay_table",
            title: "Assays",
            rows: [
              {
                id: "a1",
                entityRef: existingPlm.registryId,
                assayName: "Leaked Assay",
                assayType: "sanger_qc",
                passed: true,
                metrics: { identity_pct: 100 },
              },
            ],
          },
        ],
      });
      if (status === "signed") {
        db.signElnEntry(entry.id, "QA");
      } else {
        db.updateElnEntry(entry.id, { status: "archived" });
      }
      return entry.id;
    };

    const signedId = makeLockedEntry("signed");
    const archivedId = makeLockedEntry("archived");

    const entitiesBefore = db.listEntities().length;
    const containersBefore = db.listContainers().length;
    const ledgerBefore = db.getLedger().length;
    const assaysBefore = db.listAllAssayResults().length;

    expect(() => db.bulkRegisterFromElnTable(signedId, "reg_1")).toThrow(
      "Signed ELN entries are locked and cannot have blocks modified."
    );
    expect(() => db.syncAssayTableFromEln(signedId, "asy_1")).toThrow(
      "Signed ELN entries are locked and cannot have blocks modified."
    );
    expect(() => db.bulkRegisterFromElnTable(archivedId, "reg_1")).toThrow(/archived/i);
    expect(() => db.syncAssayTableFromEln(archivedId, "asy_1")).toThrow(/archived/i);

    expect(db.listEntities()).toHaveLength(entitiesBefore);
    expect(db.listContainers()).toHaveLength(containersBefore);
    expect(db.getLedger()).toHaveLength(ledgerBefore);
    expect(db.listAllAssayResults()).toHaveLength(assaysBefore);
    expect(db.listEntities().some((e) => e.name === "LeakedPlasmid")).toBe(false);
  });

  it("M4.6: neutralizes CSV formula triggers and rejects NaN or <= 0 transfer volumes across liquid-handler exporters", () => {
    const db = createDefaultLimsDatabase([PUC19_CONSTRUCT]);
    const evilEntity = db.registerEntity({
      schemaIdOrPrefix: "PLM",
      name: "=CMD|'/C calc'!A0",
      sequence: "ATGCATGCATGCATGCATGCATGC",
      fields: { resistance: "Ampicillin" },
    });
    const box = db.listBoxes()[0];
    const evilContainer = db.placeContainer({
      boxId: box.id,
      well: "H9",
      entityId: evilEntity.id,
      volumeUl: 42.5,
      concentrationNgUl: 150,
      lotNumber: "+SUM(1,2)",
      barcode: "@EVIL-BC",
    });

    const invCsv = exportInventoryCsv([evilContainer], () => ({
      box,
      locationPath: "\t=HYPERLINK(\"http://evil\")",
      entity: evilEntity,
    }));
    const invRow = invCsv.split("\n")[1];
    expect(invRow).toContain("'@EVIL-BC");
    expect(invRow).toContain("'=CMD|'/C calc'!A0");
    expect(invRow).toContain("'\t=HYPERLINK");
    expect(invRow).toContain("'+SUM(1,2)");
    // Numeric fields remain raw numbers without leading apostrophe
    expect(invRow).toContain(",42.5,42.5,150,");

    const evilTasks = [
      {
        sourcePlateName: "-1+1",
        sourceBarcode: "@SRC",
        sourceWell: "A1",
        destinationPlateName: "\r=1+1",
        destinationBarcode: "=DST",
        destinationWell: "B2",
        volumeUl: 1.5,
        registryId: "PLM-0001",
        sampleName: "+CMD()",
      },
    ];
    const echoCsv = exportEchoWorklistCsv(evilTasks);
    expect(echoCsv).toContain("'-1+1");
    expect(echoCsv).toContain("'@SRC");
    expect(echoCsv).toContain("'\r=1+1");
    expect(echoCsv).toContain("'=DST");
    expect(echoCsv).toContain("'+CMD()");
    expect(echoCsv).toContain(",1500,");

    const hamCsv = exportHamiltonWorklistCsv(evilTasks);
    expect(hamCsv).toContain("'-1+1");
    expect(hamCsv).toContain("'+CMD()");
    expect(hamCsv).toContain(",1.5,");

    for (const badVol of [NaN, Infinity, -Infinity, 0, -5]) {
      const badTasks = [{ sourceWell: "A1", destinationWell: "B1", volumeUl: badVol }];
      expect(() => exportEchoWorklistCsv(badTasks)).toThrow(/Invalid transfer volume/);
      expect(() => exportHamiltonWorklistCsv(badTasks)).toThrow(/Invalid transfer volume/);
      expect(() => exportOpentronsPython(badTasks)).toThrow(/Invalid transfer volume/);
    }
  });

  it("L4.8: extracts lowercase and mixed-case @mentions and [[@...]] wiki mentions", () => {
    const db = new LimsDatabase();
    db.createSchema({ name: "Guide RNA", prefix: "GRN", fields: [] });
    const grn = db.registerEntity({ schemaIdOrPrefix: "GRN", name: "sgRosa26" });
    const plm = db.registerConstruct(PUC19_CONSTRUCT);

    const refs = db.extractMentionsFromText(
      `Tested @${grn.registryId.toLowerCase()} and [[@${plm.registryId.toLowerCase()}]] in HEK293T.`
    );
    expect(refs.map((r) => r.registryId)).toEqual([grn.registryId, plm.registryId]);

    const nb = db.createNotebook({ title: "Mentions NB" });
    const entry = db.createElnEntry({
      notebookId: nb.id,
      title: "Lowercase mention check",
      blocks: [
        {
          id: "p1",
          type: "paragraph",
          text: "Cloned @grn-0001 into @plm-0001.",
        },
      ],
    });
    expect(entry.mentionedEntityIds).toEqual([grn.id, plm.id]);
  });

  it("Batch 1: blocks signed/archived ELN lock bypass, validates snapshots, rejects lineage cycles, and syncs link fields on updateEntity", () => {
    const db = new LimsDatabase();
    const nb = db.createNotebook({ title: "Lock NB" });
    const e1 = db.createElnEntry({ notebookId: nb.id, title: "Signed Entry", blocks: [] });
    db.signElnEntry(e1.id, "QA");
    expect(() => db.updateElnEntry(e1.id, { status: "draft" })).toThrow(/Signed ELN entries are locked/);
    expect(() => db.updateElnEntry(e1.id, { title: "Tampered" })).toThrow(/Signed ELN entries are locked/);
    expect(() => db.updateElnEntry(e1.id, { tags: ["x"] })).toThrow(/Signed ELN entries are locked/);

    const e2 = db.createElnEntry({ notebookId: nb.id, title: "Archived Entry", blocks: [] });
    db.updateElnEntry(e2.id, { status: "archived" });
    expect(() => db.updateElnEntry(e2.id, { status: "draft" })).toThrow(/Archived ELN entries are locked/);

    // Snapshot validation (bad version, partial JSON, orphan schemaId)
    expect(() => LimsDatabase.fromJSON('{"schemas":[]}')).toThrow(/version/i);
    const badSnap = db.toSnapshot();
    badSnap.version = 999 as 1;
    expect(() => LimsDatabase.fromSnapshot(badSnap)).toThrow(/version/i);
    const orphanSnap = db.toSnapshot();
    const a = db.registerEntity({ schemaIdOrPrefix: "PLM", name: "PlasmidA", fields: { resistance: "Ampicillin" } });
    orphanSnap.entities.push({ ...a, schemaId: "missing-schema" });
    expect(() => LimsDatabase.fromSnapshot(orphanSnap)).toThrow(/missing schemaId/i);

    // Lineage self-loop & cycle rejection + updateEntity link sync
    const b = db.registerEntity({ schemaIdOrPrefix: "PLM", name: "PlasmidB", fields: { resistance: "Ampicillin" } });
    const c = db.registerEntity({ schemaIdOrPrefix: "PLM", name: "PlasmidC", fields: { resistance: "Ampicillin" } });
    expect(() =>
      db.addEntityLink({ sourceEntityId: a.id, targetEntityId: a.id, relationship: "derived_from" })
    ).toThrow(/self-loop/i);
    db.addEntityLink({ sourceEntityId: a.id, targetEntityId: b.id, relationship: "derived_from" });
    db.addEntityLink({ sourceEntityId: b.id, targetEntityId: c.id, relationship: "derived_from" });
    expect(() =>
      db.addEntityLink({ sourceEntityId: c.id, targetEntityId: a.id, relationship: "derived_from" })
    ).toThrow(/cycle/i);

    // updateEntity resyncs entity_link field (`parent_vector`)
    db.updateEntity(a.id, { fields: { parent_vector: c.id } });
    expect(db.getLineage(a.id).parents.some((p) => p.link.fieldKey === "parent_vector" && p.entity.id === c.id)).toBe(true);
    db.updateEntity(a.id, { fields: { parent_vector: b.id } });
    const pvLinks = db.getLineage(a.id).parents.filter((p) => p.link.fieldKey === "parent_vector");
    expect(pvLinks.map((p) => p.entity.id)).toEqual([b.id]);
  });

  it("P2 regressions: LIMS-HASH-01, LIMS-SORT-01, LIMS-SCHEMA-01, LIMS-ELN-02, LIMS-EXP-01/02/03", () => {
    // LIMS-HASH-01: zero-width Unicode & BOM stripped from canonical sequence hash
    expect(canonicalSequenceHash("ATG\u200BCCC\uFEFFGGG", "linear", "dsDNA")).toBe(
      canonicalSequenceHash("ATGCCCGGG", "linear", "dsDNA")
    );
    expect(canonicalSequenceHash("ATG\u200DCCC\u2060GGG", "circular", "dsDNA")).toBe(
      canonicalSequenceHash("ATGCCCGGG", "circular", "dsDNA")
    );

    // LIMS-SORT-01: numeric registryId sorting (PLM-9999 before PLM-10000)
    const db = new LimsDatabase();
    const snap = db.toSnapshot();
    snap.schemas.find((s) => s.prefix === "PLM")!.nextSeqNumber = 9999;
    const db10k = LimsDatabase.fromSnapshot(snap);
    db10k.registerEntity({ schemaIdOrPrefix: "PLM", name: "N9999", fields: { resistance: "Ampicillin" } });
    db10k.registerEntity({ schemaIdOrPrefix: "PLM", name: "N10000", fields: { resistance: "Ampicillin" } });
    expect(db10k.listEntities({ prefix: "PLM" }).map((e) => e.registryId)).toEqual([
      "PLM-9999",
      "PLM-10000",
    ]);

    // LIMS-SCHEMA-01: enforce targetSchemaPrefix on entity_link and multi_link fields
    const olg = db.registerEntity({ schemaIdOrPrefix: "OLG", name: "Primer1" });
    expect(() =>
      db.registerEntity({
        schemaIdOrPrefix: "PLM",
        name: "BadParentVector",
        fields: { resistance: "Ampicillin", parent_vector: olg.id },
      })
    ).toThrow(SchemaValidationError);

    db.createSchema({
      name: "MultiCheck",
      prefix: "MCH",
      fields: [
        { key: "plasmids", label: "Plasmids", type: "multi_link", targetSchemaPrefix: "PLM" },
      ],
    });
    expect(() =>
      db.registerEntity({
        schemaIdOrPrefix: "MCH",
        name: "BadMulti",
        fields: { plasmids: [olg.id] },
      })
    ).toThrow(SchemaValidationError);

    // LIMS-ELN-02: bulkRegisterFromElnTable reports an error when targetBoxId is full
    const loc = db.createLocation({ name: "Lab Full", kind: "room" });
    const fullBox = db.createBoxOrPlate({ locationId: loc.id, name: "FullBox", format: "9x9" });
    for (let r = 0; r < 9; r++) {
      for (let c = 0; c < 9; c++) {
        db.placeContainer({
          boxId: fullBox.id,
          well: `${String.fromCharCode(65 + r)}${c + 1}`,
          volumeUl: 10,
        });
      }
    }
    const nb = db.createNotebook({ title: "Full Box NB" });
    const elnEntry = db.createElnEntry({
      notebookId: nb.id,
      title: "Overflow bulk",
      blocks: [
        {
          id: "reg_full",
          type: "registration_table",
          title: "Overflow",
          schemaPrefix: "PLM",
          columns: ["resistance"],
          targetBoxId: fullBox.id,
          rows: [{ id: "r1", name: "OverflowPlm", fields: { resistance: "Ampicillin" } }],
        },
      ],
    });
    const bulkRes = db.bulkRegisterFromElnTable(elnEntry.id, "reg_full");
    expect(bulkRes.registered).toHaveLength(1);
    expect(bulkRes.containers).toHaveLength(0);
    expect(bulkRes.errors).toHaveLength(1);
    expect(bulkRes.errors[0].message).toMatch(/full/i);

    // LIMS-EXP-01: reject sub-resolution positive volumes that would silently round to 0
    expect(() =>
      exportEchoWorklistCsv([{ sourceWell: "A1", destinationWell: "B1", volumeUl: 0.001 }])
    ).toThrow(/2\.5 nL/);
    expect(() =>
      exportHamiltonWorklistCsv([{ sourceWell: "A1", destinationWell: "B1", volumeUl: 0.004 }])
    ).toThrow(/rounds to 0/);
    expect(() =>
      exportOpentronsPython([{ sourceWell: "A1", destinationWell: "B1", volumeUl: 0.004 }])
    ).toThrow(/rounds to 0/);

    // LIMS-EXP-02: >96 transfers allocate multiple tip racks & mix_after never exceeds transfer volume
    const manyTasks = Array.from({ length: 120 }, (_, i) => ({
      sourceWell: `A${(i % 12) + 1}`,
      destinationWell: `B${(i % 12) + 1}`,
      volumeUl: i === 0 ? 0.5 : 10,
    }));
    const otMulti = exportOpentronsPython(manyTasks, { robotType: "OT-2", mixAfter: true });
    expect((otMulti.match(/load_labware\("opentrons_96_tiprack_20ul"/g) ?? []).length).toBe(2);
    expect(otMulti).toContain("tip_racks=[tiprack_1, tiprack_2]");
    expect(otMulti).toContain("pipette.transfer(0.5,");
    expect(otMulti).toContain("mix_after=(3, 0.4)");
    expect(otMulti).not.toContain("mix_after=(3, 2)");

    // LIMS-EXP-03: reject untrusted/injected robotType, apiLevel, pipetteMount
    expect(() =>
      exportOpentronsPython([{ sourceWell: "A1", destinationWell: "B1", volumeUl: 10 }], {
        pipetteMount: 'left", tip_racks=[]); __import__("os").system("id"); #' as "left",
      })
    ).toThrow(/pipetteMount/i);
    expect(() =>
      exportOpentronsPython([{ sourceWell: "A1", destinationWell: "B1", volumeUl: 10 }], {
        robotType: 'OT-2"}; import os; #' as "OT-2",
      })
    ).toThrow(/robotType/i);
    expect(() =>
      exportOpentronsPython([{ sourceWell: "A1", destinationWell: "B1", volumeUl: 10 }], {
        apiLevel: '2.16"}; import os; #' as "2.16",
      })
    ).toThrow(/apiLevel/i);
  });

  it("P0-PS-3: defaults PLM resistance schema and unannotated construct registrations to 'unknown' (never 'Ampicillin')", () => {
    const db = new LimsDatabase();
    const plmSchema = db.getSchema("PLM");
    const resistanceField = plmSchema?.fields.find((f) => f.key === "resistance");
    expect(resistanceField?.options).toContain("unknown");
    expect(resistanceField?.defaultValue).toBe("unknown");

    // Unannotated construct with no resistance feature or inventory marker
    const unannotated = createBaseConstruct({
      name: "pUnknownVector",
      sequence: "ATGCGTACGTAGCTAGCTAGCTGATCGTAGCTAGCTA",
      topology: "circular",
      moleculeType: "dsDNA",
    });
    const registeredUnannotated = db.registerConstruct(unannotated);
    expect(registeredUnannotated.fields.resistance).toBe("unknown");
    expect(registeredUnannotated.fields.resistance).not.toBe("Ampicillin");

    // Construct with an unrecognized resistance marker also falls back to "unknown"
    const customMarker = createBaseConstruct({
      name: "pHygroVector",
      sequence: "GCTAGCTAGCTAGCATGCGTACGTAGCTAGCTAGCTG",
      topology: "circular",
      moleculeType: "dsDNA",
    });
    customMarker.features.push({
      id: "feat-hygro",
      name: "HygromycinR",
      type: "resistance",
      segments: [{ start: 0, end: 15 }],
      strand: 1,
      color: "#D55E00",
    });
    const registeredCustom = db.registerConstruct(customMarker);
    expect(registeredCustom.fields.resistance).toBe("unknown");

    // Explicit resistance markers still resolve accurately
    const registeredAmp = db.registerConstruct(PUC19_CONSTRUCT);
    expect(registeredAmp.fields.resistance).toBe("Ampicillin");
    const registeredKan = db.registerConstruct(PET28A_EGFP_CONSTRUCT);
    expect(registeredKan.fields.resistance).toBe("Kanamycin");
  });
});
