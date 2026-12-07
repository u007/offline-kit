import { describe, expect, it } from "vitest";
import { defineCollection, defineMutation } from "./define";
import { buildRegistry, deriveNames, validateAppId, validateSchemaVersion } from "./registry";

type Row = { id: string };
const rows = defineCollection<Row>({ id: "rows", getKey: (r) => r.id, load: async () => [] });
const others = defineCollection<Row>({ id: "others", getKey: (r) => r.id, load: async () => [] });
const write = defineMutation<"rows", Row>({
  collection: "rows",
  describe: (m) => `write ${String(m.key)}`,
  send: async () => undefined,
});

describe("validateAppId", () => {
  it("accepts lower-case letters, digits and hyphens", () => {
    expect(() => validateAppId("dmms")).not.toThrow();
    expect(() => validateAppId("site-2")).not.toThrow();
  });

  it("rejects anything else, including dots, capitals, underscores and empty", () => {
    for (const bad of ["", "DMMS", "my_app", "my.app", "app name", "../x"]) {
      expect(() => validateAppId(bad)).toThrow(/appId/);
    }
  });
});

describe("validateSchemaVersion", () => {
  it("accepts a positive integer", () => {
    expect(() => validateSchemaVersion(1)).not.toThrow();
    expect(() => validateSchemaVersion(3)).not.toThrow();
  });

  it("rejects zero, negatives, fractions and NaN", () => {
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      expect(() => validateSchemaVersion(bad)).toThrow(/schemaVersion/);
    }
  });
});

describe("deriveNames", () => {
  it("prefixes every device-side name with the app id", () => {
    expect(deriveNames("dmms")).toEqual({
      database: "dmms-offline.sqlite",
      outboxDatabase: "dmms-outbox",
      conflictDatabase: "dmms-conflicts",
      wipeChannel: "dmms-offline-wipe",
      pageCache: "dmms-pages",
      discardedKey: "dmms.discardedChanges",
      ownerKey: "dmms.owner",
      loadedAtKey: "dmms.loadedAt",
      rowVersionsKey: "dmms.rowVersions",
      accountKey: "dmms.lastAccount",
      queryKeyPrefix: ["offline", "dmms"],
    });
  });
});

describe("buildRegistry", () => {
  it("maps collection ids to registry keys and lists the mutations", () => {
    const registry = buildRegistry({ rows, others }, { "rows.write": write });
    expect(registry.collectionNames).toEqual(["rows", "others"]);
    expect(registry.collectionNameById.get("rows")).toBe("rows");
    expect(registry.mutationNames).toEqual(["rows.write"]);
  });

  it("rejects two collections with the same id", () => {
    const twin = defineCollection<Row>({ id: "rows", getKey: (r) => r.id, load: async () => [] });
    expect(() => buildRegistry({ rows, twin }, {})).toThrow(/collection id "rows" is used by both "rows" and "twin"/);
  });

  it("rejects a collection with an empty id", () => {
    const blank = defineCollection<Row>({ id: "", getKey: (r) => r.id, load: async () => [] });
    expect(() => buildRegistry({ blank }, {})).toThrow(/empty id/);
  });

  it("rejects a mutation that points at an unknown collection", () => {
    const stray = defineMutation<"workOrders", Row>({
      collection: "workOrders",
      describe: () => "x",
      send: async () => undefined,
    });
    expect(() => buildRegistry({ rows }, { "x.stray": stray })).toThrow(
      /mutation "x.stray" points at unknown collection "workOrders"/,
    );
  });

  it("rejects an empty mutation name", () => {
    expect(() => buildRegistry({ rows }, { "": write })).toThrow(/empty name/);
  });
});
