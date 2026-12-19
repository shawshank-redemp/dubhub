import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { dbLabel, openDb } from "../db.js";
import { createApp } from "./app.js";

// Server entry: one process serves the API and the built demo page.
// It reads items from the database (DB_TARGET: local file in dev, Turso in production) and writes
// answers there. It never seeds: items are written by `npm run build:items` (local) or
// `npm run seed` (run in the deploy's build step for Turso), so a cold start writes nothing.

const db = await openDb();
const api = await createApp(db);
console.log(`database: ${dbLabel()}`);

const root = new Hono();
root.route("/", api);
root.use("/*", serveStatic({ root: "./web/dist" }));
root.get("*", serveStatic({ path: "./web/dist/index.html" })); // single-page app fallback

const port = Number(process.env.PORT ?? 8787);
serve({ fetch: root.fetch, port }, () => console.log(`listening on http://localhost:${port}`));
