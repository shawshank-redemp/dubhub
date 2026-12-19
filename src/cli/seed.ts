import { readFile } from "node:fs/promises";
import { allItems, dbLabel, dbTarget, deleteItemsExcept, openDb, upsertItems, type ItemRow } from "../db.js";

// `npm run seed`: make the items table of the selected database equal data/seed/items.json
// (upsert every item by id, delete items no longer in the file). Answers are never touched.
//
// Production (Turso) is seeded only from the deploy's build step, with DB_TARGET=turso set there.
// Locally DB_TARGET defaults to "local", so this writes data/trivia.db, never Turso.

const seedPath = process.env.SEED_PATH ?? "data/seed/items.json";
const seed = JSON.parse(await readFile(seedPath, "utf8")) as ItemRow[];
const db = await openDb();
console.log(`seeding ${seed.length} items from ${seedPath} into ${dbLabel()}`);

const before = (await allItems(db)).length;
await upsertItems(db, seed);
const removed = await deleteItemsExcept(db, seed.map((i) => i.id));
const after = (await allItems(db)).length;
console.log(`items: ${before} before, ${after} after (${removed} removed). target=${dbTarget()}`);
db.close();
