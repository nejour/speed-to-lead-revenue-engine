// Local preview, no Vercel needed. Then open http://localhost:3000
//   npm run demo   -> in-memory database with the sample history (no setup at all)
//   npm run dev    -> your real Supabase (reads .env)
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { createHandler } from "../api/dashboard.mjs";
import optin from "../api/optin.mjs";

const ROOT = process.cwd();
const PORT = Number(process.env.PORT) || 3000;
const envFile = path.join(ROOT, ".env");
if (fs.existsSync(envFile)) for (const line of fs.readFileSync(envFile, "utf8").split(/\r?\n/)) {
  const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
  if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, "").trim();
}

let dashboard;
if (process.argv.includes("--demo")) {
  const { PGlite } = await import("@electric-sql/pglite");
  const db = new PGlite();
  await db.exec(fs.readFileSync(path.join(ROOT, "supabase/schema.sql"), "utf8"));
  await db.exec(fs.readFileSync(path.join(ROOT, "supabase/seed.sql"), "utf8"));
  await db.exec("insert into heartbeats (name) values ('sender')");
  const rpc = async (fn, a) => (fn === "dashboard_by_source"
    ? (await db.query("select * from dashboard_by_source($1::date, $2::date)", [a.p_from, a.p_to])).rows
    : (await db.query("select * from system_status()")).rows);
  // The sample data ends on 27 Nov 2026: pretend today is 28 Nov so every period has data.
  dashboard = createHandler({ rpc, now: () => new Date("2026-11-28T12:00:00Z") });
} else dashboard = createHandler();

const TYPES = { ".html": "text/html; charset=utf-8", ".woff2": "font/woff2", ".txt": "text/plain" };
http.createServer(async (req, res) => {
  const p = new URL(req.url, "http://x").pathname;
  try {
    if (p === "/api/dashboard") return await dashboard(req, res);
    if (p === "/api/optin") return await optin(req, res);
    const file = p === "/" ? "index.html" : p === "/apply" || p === "/refer" ? "optin.html" : p.match(/^\/fonts\/[A-Za-z0-9._-]+$/) ? p.slice(1) : null;
    if (file && fs.existsSync(path.join(ROOT, file))) { res.setHeader("Content-Type", TYPES[path.extname(file)] || "application/octet-stream"); return res.end(fs.readFileSync(path.join(ROOT, file))); }
    res.statusCode = 404; res.end("Not found");
  } catch (e) { console.error(e.message); res.statusCode = 500; res.end("Server error"); }
}).listen(PORT, () => console.log(`Open http://localhost:${PORT}  (/apply = website form, /refer = referral form)`));
