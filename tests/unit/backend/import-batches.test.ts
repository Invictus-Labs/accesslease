import { beforeEach, expect, it } from "vitest";
import { canonicalJson, contentHash } from "../../../src/domain/canonical.js";
import type { EvidenceBundle } from "../../../src/domain/types.js";
import { exportBundle, getImportedLease, importBundle } from "../../../src/services/evidence.js";
import { requestLease } from "../../../src/services/leases.js";
import { type Env, goodRequest, makeEnv } from "./helpers.js";

let env: Env;
beforeEach(async ({ onTestFinished }) => {
  env = await makeEnv();
  onTestFinished(env.drop);
  // Count rows per INSERT at the database, independently of how the SQL is built.
  await env.ctx.db.query("CREATE TABLE import_batches (seq serial PRIMARY KEY, size int NOT NULL)");
  await env.ctx.db.query(`
    CREATE FUNCTION record_batch() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO import_batches (size) SELECT count(*) FROM inserted;
      RETURN NULL;
    END $$`);
  await env.ctx.db.query(`
    CREATE TRIGGER record_batch AFTER INSERT ON imported_leases
    REFERENCING NEW TABLE AS inserted FOR EACH STATEMENT EXECUTE FUNCTION record_batch()`);
});

async function batchSizes() {
  const result = await env.ctx.db.query<{ size: number }>("SELECT size FROM import_batches ORDER BY seq");
  return result.rows.map((row) => row.size);
}

async function exportLeases(count: number) {
  for (let i = 0; i < count; i++) await requestLease(env.ctx, env.operator, goodRequest({ task_ref: `batch-${i}` }));
  return (await exportBundle(env.ctx, env.operator)).bytes;
}

it("skips the document insert for an empty bundle", async () => {
  const bytes = await exportLeases(0);
  expect(await importBundle(env.ctx, env.other.admin, bytes)).toMatchObject({ lease_count: 0, already_imported: false });
  expect(await batchSizes()).toEqual([]);
});

it("imports 51 documents in three statements and writes nothing more on replay", async () => {
  const bytes = await exportLeases(51);
  const receipt = await importBundle(env.ctx, env.other.admin, bytes);
  expect(receipt).toMatchObject({ lease_count: 51, already_imported: false });
  expect(await batchSizes()).toEqual([25, 25, 1]);
  expect(await importBundle(env.ctx, env.other.admin, bytes)).toMatchObject({ import_id: receipt.import_id, already_imported: true });
  expect(await batchSizes()).toEqual([25, 25, 1]);
  expect((await env.ctx.db.query("SELECT 1 FROM audit_events WHERE action = 'evidence.imported'")).rows).toHaveLength(1);
});

it("rolls back the first batch and receipt if PostgreSQL rejects the second statement", async () => {
  const bytes = await exportLeases(26);
  await env.ctx.db.query("ALTER TABLE import_batches ADD CONSTRAINT fail_second CHECK (seq <> 2)");
  await expect(importBundle(env.ctx, env.other.admin, bytes)).rejects.toThrow(/fail_second/);
  const result = await env.ctx.db.query(`
    SELECT (SELECT count(*) FROM evidence_imports)::int AS receipts,
           (SELECT count(*) FROM imported_leases)::int AS documents,
           (SELECT count(*) FROM audit_events WHERE action = 'evidence.imported')::int AS audits`);
  expect(result.rows[0]).toEqual({ receipts: 0, documents: 0, audits: 0 });
  await env.ctx.db.query("ALTER TABLE import_batches DROP CONSTRAINT fail_second");
  expect(await importBundle(env.ctx, env.other.admin, bytes)).toMatchObject({ already_imported: false });
  expect(await batchSizes()).toEqual([25, 1]);
});

it("bounds batches by UTF-8 bytes and preserves oversized originals and their hashes", async () => {
  const bundle: EvidenceBundle = JSON.parse((await exportLeases(5)).toString("utf8"));
  const docs = bundle.manifest.files.filter((entry) => entry.path.startsWith("leases/"));
  // The first two strings together are under 1 MiB in characters but over 1 MiB in UTF-8.
  for (const [index, length] of [300_000, 300_000, 550_000].entries()) {
    const entry = docs[index]!;
    const original = bundle.files[entry.path] as Record<string, unknown>;
    original.extra = "é".repeat(length);
    entry.bytes = Buffer.byteLength(canonicalJson(original));
    entry.sha256 = contentHash(original);
  }
  bundle.manifest.total_bytes = bundle.manifest.files.reduce((n, entry) => n + entry.bytes, 0);
  bundle.manifest.manifest_hash = contentHash(bundle.manifest.files);
  const { bundle_hash: _drop, ...rest } = bundle;
  bundle.bundle_hash = contentHash(rest);
  const receipt = await importBundle(env.ctx, env.other.admin, Buffer.from(canonicalJson(bundle)));
  expect(await batchSizes()).toEqual([1, 1, 1, 2]);
  for (const { path } of docs) {
    const id = path.slice("leases/".length, -".json".length);
    const restored = await getImportedLease(env.ctx, env.other.viewer, receipt.import_id, id);
    expect(restored.evidence).toEqual(bundle.files[path]);
  }
});
