// Dashboard numbers: combines the per-source counts from the database with the
// ad spend sheet. Everything stays split by source; there is no blended total.

export const SOURCE_LABELS = { meta: "Meta ads", website: "Website", referral: "Referrals" };
export const SOURCE_ORDER = ["meta", "website", "referral"];
const VERB = { meta: "bring", website: "brings", referral: "bring" };

// CSV with header: date,source,channel,spend_usd,notes  (one row per day or per bill)
export function parseSpendCsv(text) {
  const rows = [];
  const problems = [];
  const lines = String(text || "").replace(/^﻿/, "").split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length) return { rows, problems: ["the ad spend sheet is empty"] };
  const header = splitCsvLine(lines[0]).map((h) => h.trim().toLowerCase());
  const idx = (n) => header.indexOf(n);
  for (const col of ["date", "source", "spend_usd"]) if (idx(col) < 0) problems.push(`the ad spend sheet has no "${col}" column`);
  if (problems.length) return { rows, problems };
  lines.slice(1).forEach((line, i) => {
    const c = splitCsvLine(line);
    const date = (c[idx("date")] || "").trim();
    const source = (c[idx("source")] || "").trim().toLowerCase();
    const amount = Number(String(c[idx("spend_usd")] || "").replace(/[$,\s]/g, ""));
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !SOURCE_ORDER.includes(source) || !Number.isFinite(amount) || amount < 0) {
      problems.push(`row ${i + 2} skipped (${line.slice(0, 60)})`);
      return;
    }
    rows.push({ date, source, channel: (c[idx("channel")] || "").trim(), spend: amount });
  });
  return { rows, problems };
}

function splitCsvLine(line) {
  const out = []; let cur = ""; let q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) { if (ch === '"' && line[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch; }
    else if (ch === '"') q = true; else if (ch === ",") { out.push(cur); cur = ""; } else cur += ch;
  }
  out.push(cur);
  return out;
}

const div = (a, b) => (b > 0 ? a / b : null);
const round2 = (x) => (x === null ? null : Math.round(x * 100) / 100);

// counts: rows from dashboard_by_source(); spendRows: parsed sheet; from/to: 'YYYY-MM-DD'
export function buildDashboard(counts, spendRows, from, to) {
  const spendBy = Object.fromEntries(SOURCE_ORDER.map((s) => [s, 0]));
  for (const r of spendRows) if (r.date >= from && r.date <= to) spendBy[r.source] += r.spend;

  const sources = SOURCE_ORDER.map((key) => {
    const c = counts.find((r) => r.source === key) || {};
    const n = (k) => Number(c[k] || 0);
    const spend = round2(spendBy[key]);
    const leads = n("leads"), qualified = n("qualified"), booked = n("booked"), showed = n("showed");
    const callsHeld = n("calls_held"), noShows = n("no_show_calls"), replied = n("replied");
    return {
      key, label: SOURCE_LABELS[key],
      spend, leads, qualified, needs_review: n("needs_review"), not_qualified: n("not_qualified"), booked, showed,
      qualified_rate: round2(div(qualified, leads)), booked_rate: round2(div(booked, leads)), show_rate_of_leads: round2(div(showed, leads)),
      cost_per_lead: round2(div(spend, leads)),
      cost_per_booked: round2(div(spend, booked)),
      cost_per_show: round2(div(spend, showed)),
      calls_held: callsHeld, no_show_calls: noShows,
      no_show_rate: round2(div(noShows, callsHeld)),
      median_reply_minutes: c.median_reply_minutes === null || c.median_reply_minutes === undefined ? null : Number(c.median_reply_minutes),
      replied, replied_within_5: n("replied_within_5"),
      within_5_rate: round2(div(n("replied_within_5"), replied)),
      seed_leads: n("seed_leads"),
    };
  });

  // The 10-second answer: cheapest booked call among sources that booked at least one.
  const ranked = sources.filter((s) => s.cost_per_booked !== null).sort((a, b) => a.cost_per_booked - b.cost_per_booked);
  let headline;
  if (!ranked.length) {
    headline = { winner: null, text: "No booked calls in this period yet, so there is no cost per booked call to compare." };
  } else {
    const w = ranked[0];
    const others = ranked.slice(1);
    const times = others.length ? Math.round((others[others.length - 1].cost_per_booked / w.cost_per_booked) * 10) / 10 : null;
    headline = {
      winner: w.key,
      text: `${w.label} ${VERB[w.key]} the cheapest booked calls: $${Math.round(w.cost_per_booked)} each` +
        (others.length ? `, vs ${others.map((o) => `$${Math.round(o.cost_per_booked)} from ${o.label}`).join(" and ")}.` : "."),
      times_cheaper_than_worst: times,
    };
    const free = sources.filter((s) => s.booked > 0 && s.spend === 0);
    if (free.length) headline.note = `${free.map((s) => s.label).join(", ")} had no spend recorded in this period, so their cost shows as $0.`;
  }
  const noBookings = sources.filter((s) => s.booked === 0 && s.leads > 0).map((s) => s.label);
  if (noBookings.length) headline.no_bookings = `${noBookings.join(" and ")} had leads but no booked calls in this period.`;

  return { from, to, sources, ranking: ranked.map((s) => s.key), headline };
}
