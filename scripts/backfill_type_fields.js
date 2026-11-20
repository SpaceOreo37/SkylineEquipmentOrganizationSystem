#!/usr/bin/env node
/**
 * Backfill the soft-delete and denormalised-total fields on equipmentTypes:
 *
 *   deletedAt:  null   (only added if the field is missing)
 *   deletedBy:  null   (only added if the field is missing)
 *   totalUnits: number of equipmentUnits docs with this typeId
 *
 * Idempotent: every type is compared against what it should be and only the
 * fields that differ are written, so a second run writes nothing. A type that
 * already has deletedAt/deletedBy (e.g. it has been soft-deleted) keeps its
 * value — this script never "undeletes" anything.
 *
 * Read-light: totals come from count() aggregations (1 billed read per 1,000
 * matching index entries, so ~1 read per type), never from reading unit
 * documents. A full run costs roughly 1 read per type doc + 1 per count
 * (~2,700 reads for 1,349 types) and at most 1 write per type.
 *
 * Usage:
 *   SERVICE_ACCOUNT_PATH=/path/to/key.json node scripts/backfill_type_fields.js --dry-run
 *   SERVICE_ACCOUNT_PATH=/path/to/key.json node scripts/backfill_type_fields.js
 *
 * --dry-run  Read and count everything, print what would change, write nothing.
 */

const { initializeApp, cert } = require("firebase-admin/app");
const { getFirestore } = require("firebase-admin/firestore");

const BATCH_SIZE = 400; // Firestore max is 500; stay under it.
const COUNT_CONCURRENCY = 20;
const COUNT_ATTEMPTS = 3;
const SAMPLE_LINES = 20;

const DRY_RUN = process.argv.includes("--dry-run");

if (!process.env.SERVICE_ACCOUNT_PATH) {
  console.error(
    "Error: SERVICE_ACCOUNT_PATH is not set.\n" +
      "Run with:\n" +
      "  SERVICE_ACCOUNT_PATH=/path/to/serviceAccountKey.json node scripts/backfill_type_fields.js [--dry-run]"
  );
  process.exit(1);
}

const serviceAccount = require(process.env.SERVICE_ACCOUNT_PATH);

initializeApp({
  credential: cert(serviceAccount),
  projectId: "skyline-eos",
});

const db = getFirestore();
// REST transport, same as the import script — gRPC streams can hang silently.
db.settings({ preferRest: true });

async function countUnits(typeId) {
  const q = db.collection("equipmentUnits").where("typeId", "==", typeId);
  for (let attempt = 1; ; attempt++) {
    try {
      const snap = await q.count().get();
      return snap.data().count;
    } catch (err) {
      if (attempt >= COUNT_ATTEMPTS) {
        throw new Error(`count() for type ${typeId} failed after ${COUNT_ATTEMPTS} attempts: ${err.message}`);
      }
      console.warn(`  count() for type ${typeId} attempt ${attempt} failed (${err.message}) — retrying...`);
    }
  }
}

/** Run fn over items with at most `limit` in flight; results keep input order. */
async function mapPool(items, limit, fn, onProgress) {
  const results = new Array(items.length);
  let next = 0;
  let done = 0;
  async function worker() {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
      done++;
      if (onProgress) onProgress(done);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

async function main() {
  console.log(DRY_RUN ? "DRY RUN — nothing will be written.\n" : "LIVE RUN — changes will be written.\n");

  const typesSnap = await db.collection("equipmentTypes").get();
  const types = typesSnap.docs;
  console.log(`Loaded ${types.length} equipmentTypes. Counting units per type (${COUNT_CONCURRENCY} at a time)...`);

  const started = Date.now();
  const totals = await mapPool(types, COUNT_CONCURRENCY, (d) => countUnits(d.id), (done) => {
    if (done % 200 === 0 || done === types.length) {
      console.log(`  counted ${done}/${types.length} (${((Date.now() - started) / 1000).toFixed(1)}s)`);
    }
  });

  const updates = []; // { ref, name, data }
  const stats = { addDeletedAt: 0, addDeletedBy: 0, totalChanged: 0, unchanged: 0, zeroUnits: 0 };
  let totalSum = 0;

  types.forEach((d, i) => {
    const data = d.data();
    const total = totals[i];
    totalSum += total;
    if (total === 0) stats.zeroUnits++;

    const update = {};
    if (!("deletedAt" in data)) {
      update.deletedAt = null;
      stats.addDeletedAt++;
    }
    if (!("deletedBy" in data)) {
      update.deletedBy = null;
      stats.addDeletedBy++;
    }
    if (data.totalUnits !== total) {
      update.totalUnits = total;
      stats.totalChanged++;
    }

    if (Object.keys(update).length === 0) {
      stats.unchanged++;
    } else {
      updates.push({ ref: d.ref, name: data.name, before: data.totalUnits, data: update });
    }
  });

  // Sanity check: every unit should belong to exactly one type. If the sum of
  // per-type counts is short of the collection count, some units carry a
  // typeId that matches no equipmentTypes doc. (1 extra read.)
  const unitCount = (await db.collection("equipmentUnits").count().get()).data().count;

  console.log("\n" + "=".repeat(60));
  console.log(`BACKFILL ${DRY_RUN ? "PLAN (dry run)" : "SUMMARY"}`);
  console.log("=".repeat(60));
  const row = (label, value) => console.log(`${label.padEnd(34)}${value}`);
  row("equipmentTypes scanned:", types.length);
  row("  need deletedAt added:", stats.addDeletedAt);
  row("  need deletedBy added:", stats.addDeletedBy);
  row("  totalUnits missing/out of date:", stats.totalChanged);
  row("  already up to date:", stats.unchanged);
  row("  types with 0 units:", stats.zeroUnits);
  row("Documents to write:", updates.length);
  row("Sum of totalUnits:", totalSum);
  row("equipmentUnits count():", unitCount);
  if (totalSum !== unitCount) {
    console.log(
      `  WARNING: ${unitCount - totalSum} unit(s) have a typeId that matches no equipmentTypes doc.`
    );
  }

  if (updates.length > 0) {
    console.log(`\nSample changes (first ${Math.min(SAMPLE_LINES, updates.length)} of ${updates.length}):`);
    for (const u of updates.slice(0, SAMPLE_LINES)) {
      const parts = [];
      if ("totalUnits" in u.data) parts.push(`totalUnits ${u.before ?? "(missing)"} -> ${u.data.totalUnits}`);
      if ("deletedAt" in u.data) parts.push("+deletedAt");
      if ("deletedBy" in u.data) parts.push("+deletedBy");
      console.log(`  ${u.ref.id}  ${u.name}: ${parts.join(", ")}`);
    }
  }

  if (DRY_RUN) {
    console.log("\nDry run complete. Re-run without --dry-run to apply.");
    return;
  }
  if (updates.length === 0) {
    console.log("\nNothing to write — already backfilled.");
    return;
  }

  console.log("");
  const totalBatches = Math.ceil(updates.length / BATCH_SIZE);
  for (let i = 0; i < updates.length; i += BATCH_SIZE) {
    const batch = db.batch();
    for (const { ref, data } of updates.slice(i, i + BATCH_SIZE)) {
      batch.update(ref, data);
    }
    await batch.commit();
    console.log(
      `  batch ${Math.floor(i / BATCH_SIZE) + 1}/${totalBatches} committed ` +
        `(${Math.min(i + BATCH_SIZE, updates.length)}/${updates.length} docs)`
    );
  }
  console.log(`\nDone. Wrote ${updates.length} equipmentTypes docs.`);
}

main().catch((err) => {
  console.error("Backfill failed:", err);
  process.exit(1);
});
