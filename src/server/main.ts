import { readFile } from "node:fs/promises";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { deleteItemsExcept, openDb, upsertItem, type ItemRow } from "../db.js";
import { createApp } from "./app.js";

// Server entry: one process serves the API and the built demo page.
// On start it makes the items table equal data/seed/items.json (upsert by id, delete the rest), so restarts are safe.
// Answers live in the same SQLite file; on the host it sits on a persistent volume (DB_PATH),
// so they survive restarts and redeploys.

const db = openDb(process.env.DB_PATH ?? "data/trivia.db");
const seedPath = process.env.SEED_PATH ?? "data/seed/items.json";
const seed = JSON.parse(await readFile(seedPath, "utf8")) as ItemRow[];
// The seed is the full item list: upsert it, and remove items that are no longer in it (answers stay).
db.transaction(() => seed.forEach((item) => upsertItem(db, item)))();
deleteItemsExcept(db, seed.map((i) => i.id));
console.log(`seeded ${seed.length} items into ${process.env.DB_PATH ?? "data/trivia.db"}`);

const root = new Hono();
root.route("/", createApp(db));
root.use("/*", serveStatic({ root: "./web/dist" }));
root.get("*", serveStatic({ path: "./web/dist/index.html" })); // single-page app fallback

const port = Number(process.env.PORT ?? 8787);
serve({ fetch: root.fetch, port }, () => console.log(`listening on http://localhost:${port}`));
