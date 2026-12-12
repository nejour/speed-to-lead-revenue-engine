// Vercel function: GET /api/dashboard?range=30d|90d|month|lastmonth
// Reads per-source totals from Supabase (service key stays on the server),
// adds the ad spend sheet, and returns only aggregated numbers. No names, no emails.

import fs from "node:fs";
import path from "node:path";
import { parseSpendCsv, buildDashboard } from "../lib/dashboard.mjs";

const RANGES = {
  "30d": "Last 30 days", "90d": "Last 90 days", month: "This month", lastmonth: "Last month",
};

export function rangeDates(range, now = new Date()) {
  const d = (x) => x.toISOString().slice(0, 10);
  const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const back = (n) => new Date(today.getTime() - n * 86400000);
  switch (range) {
    case "90d": return { from: d(back(89)), to: d(today) };
    case "month": return { from: d(new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1))), to: d(today) };
    case "lastmonth": {
      const first = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - 1, 1));
      const last = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 0));
      return { from: d(first), to: d(last) };
    }
    default: return { from: d(back(29)), to: d(today) };
  }
}

function cacheMinutes() {
  const n = Number(process.env.CACHE_MINUTES);
  return Number.isInteger(n) && n >= 0 && n <= 1440 ? n : 2;
}

// Supabase REST call to a database function (see supabase/schema.sql).
export function supabaseRpc(url, key) {
  return async (fn, args) => {
    const res = await fetch(`${url.replace(/\/$/, "")}/rest/v1/rpc/${fn}`, {
      method: "POST",
      headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(args || {}),
    });
    if (!res.ok) throw Object.assign(new Error(`Supabase ${fn} answered HTTP ${res.status}`), { status: res.status });
    return res.json();
  };
}

async function loadSpend() {
  const url = process.env.AD_SPEND_CSV_URL;
  if (url) {
    let res;
    try { res = await fetch(url.trim()); }
    catch (e) { throw Object.assign(new Error(`ad spend sheet could not be fetched: ${e.message}`), { where: "spend" }); }
    if (!res.ok) throw Object.assign(new Error(`ad spend sheet answered HTTP ${res.status}`), { where: "spend" });
    return { ...parseSpendCsv(await res.text()), from: "Google Sheet" };
  }
  const file = path.join(process.cwd(), "data", "ad-spend.csv");
  return { ...parseSpendCsv(fs.readFileSync(file, "utf8")), from: "data/ad-spend.csv" };
}

const cache = new Map();

export function createHandler({ rpc, now = () => new Date() } = {}) {
  return async function handler(req, res) {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    if (req.method && req.method !== "GET") { res.statusCode = 405; return res.end(JSON.stringify({ ok: false, message: "Only GET is allowed." })); }

    let call = rpc;
    if (!call) {
      const url = process.env.SUPABASE_URL, key = process.env.SUPABASE_SERVICE_KEY;
      if (!url || !key) { res.statusCode = 500; return res.end(JSON.stringify({ ok: false, message: "The dashboard is not set up yet: the database connection details are missing." })); }
      call = supabaseRpc(url, key);
    }

    const q = new URL(req.url || "/", "http://x").searchParams;
    const range = RANGES[q.get("range")] ? q.get("range") : "30d";
    const hit = cache.get(range);
    const ttl = cacheMinutes() * 60000;
    if (hit && Date.now() - hit.at < ttl) { res.statusCode = 200; return res.end(JSON.stringify(hit.body)); }

    try {
      const { from, to } = rangeDates(range, now());
      const [counts, statusRows, spend] = await Promise.all([
        call("dashboard_by_source", { p_from: from, p_to: to }),
        call("system_status", {}),
        loadSpend(),
      ]);
      const d = buildDashboard(counts, spend.rows, from, to);
      const st = (statusRows && statusRows[0]) || {};
      const senderAgo = st.sender_last_run ? Math.round((now() - new Date(st.sender_last_run)) / 60000) : null;
      const watchdogAgo = st.watchdog_last_run ? Math.round((now() - new Date(st.watchdog_last_run)) / 60000) : null;
      const lastSpendDate = spend.rows.reduce((m, r) => (r.date > m ? r.date : m), "") || null;
      const body = {
        ok: true, lastUpdated: now().toISOString(), range: { key: range, label: RANGES[range], from, to },
        ...d,
        spend_sheet: { from: spend.from, problems: spend.problems.slice(0, 5), rows: spend.rows.length, last_date: lastSpendDate },
        sample_leads: d.sources.reduce((s, x) => s + x.seed_leads, 0),
        status: {
          automation: senderAgo === null ? "unknown" : senderAgo <= 5 ? "running" : "stopped",
          sender_minutes_ago: senderAgo,
          watchdog: watchdogAgo === null ? "unknown" : watchdogAgo <= 10 ? "running" : "stopped",
          watchdog_minutes_ago: watchdogAgo,
          alerts_24h: st.open_alerts_24h ?? null,
          pending_emails: st.pending_messages ?? null,
          failed_emails: st.failed_messages ?? null,
        },
      };
      cache.set(range, { at: Date.now(), body });
      res.setHeader("Cache-Control", "no-store");
      res.statusCode = 200;
      return res.end(JSON.stringify(body));
    } catch (err) {
      console.error("dashboard failed:", err.status || "", err.message);
      if (hit) { res.statusCode = 200; return res.end(JSON.stringify({ ...hit.body, stale: true })); }
      res.statusCode = 502;
      const message = err.where === "spend"
        ? "The ad spend sheet could not be read. Check that the Google Sheet is still published as CSV."
        : err.status === 401 || err.status === 403
          ? "The database refused the connection (the key may have changed)."
          : "We couldn't reach the database right now. Please try again in a minute.";
      return res.end(JSON.stringify({ ok: false, message }));
    }
  };
}

export default createHandler();
