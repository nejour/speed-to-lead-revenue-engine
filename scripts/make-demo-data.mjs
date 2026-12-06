// Generates the ad spend sheet (data/ad-spend.csv) and 3 months of made-up
// sample history (supabase/seed.sql) so the dashboard has realistic numbers
// before many live leads exist. Deterministic: same output every run.
//   node scripts/make-demo-data.mjs
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const START = new Date("2026-09-01T00:00:00Z");
const END = new Date("2026-11-27T00:00:00Z"); // last full day of sample data
const NOW = new Date("2026-11-28T00:00:00Z");

let seed = 20260901;
const rnd = () => { seed = (seed * 1664525 + 1013904223) % 4294967296; return seed / 4294967296; };
const pick = (a) => a[Math.floor(rnd() * a.length)];
const between = (a, b) => a + rnd() * (b - a);
const days = [];
for (let d = new Date(START); d <= END; d = new Date(d.getTime() + 86400000)) days.push(d);
const ymd = (d) => d.toISOString().slice(0, 10);

// ---------- ad spend sheet ----------
// Meta: daily campaign spend, lower at weekends. Website: Google Search ads daily
// + an SEO/content retainer. Referrals: partner program (fees + gifts), monthly.
const spend = [["date", "source", "channel", "spend_usd", "notes"]];
const monthDays = (d) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
for (const d of days) {
  const wk = d.getUTCDay() === 0 || d.getUTCDay() === 6;
  spend.push([ymd(d), "meta", "Meta Ads (Facebook + Instagram)", (wk ? between(62, 85) : between(95, 135)).toFixed(2), "Campaign: AA - B2B Demo Calls"]);
  spend.push([ymd(d), "website", "Google Search Ads", (wk ? between(28, 40) : between(48, 66)).toFixed(2), "Brand + 'B2B lead generation agency' keywords"]);
  if (d.getUTCDate() === 1) {
    spend.push([ymd(d), "website", "SEO & content retainer", "900.00", "Monthly invoice, Copyhouse Studio"]);
    spend.push([ymd(d), "referral", "Partner referral program", "750.00", "Monthly partner fees (3 partners)"]);
  }
  if (d.getUTCDate() === 15) spend.push([ymd(d), "referral", "Partner referral program", "400.00", "Referral bonuses paid for booked calls"]);
  void monthDays;
}
fs.mkdirSync(path.join(ROOT, "data"), { recursive: true });
fs.writeFileSync(path.join(ROOT, "data", "ad-spend.csv"), spend.map((r) => r.map((c) => (/[",]/.test(c) ? `"${c.replace(/"/g, '""')}"` : c)).join(",")).join("\n") + "\n");

// ---------- sample leads ----------
// Per source: leads per weekday, qualified share, booking share of qualified,
// no-show share, cancel share. Meta = cheap leads, weak; referrals = few, strong.
const PROFILE = {
  meta: { perDay: [1.2, 3.2], q: 0.3, review: 0.14, book: 0.56, noShow: 0.38, cancel: 0.08, resched: 0.12 },
  website: { perDay: [0.5, 1.5], q: 0.46, review: 0.16, book: 0.62, noShow: 0.22, cancel: 0.07, resched: 0.1 },
  referral: { perDay: [0.2, 0.75], q: 0.74, review: 0.12, book: 0.8, noShow: 0.09, cancel: 0.05, resched: 0.08 },
};
const FIRST = ["Ava", "Liam", "Noah", "Mia", "Ethan", "Zoe", "Omar", "Lena", "Ravi", "Chloe", "Diego", "Hana", "Felix", "Nora", "Ivan", "Sara", "Theo", "Maya", "Jonas", "Elif", "Kofi", "Yara", "Leo", "Iris"];
const LAST = ["Hart", "Novak", "Reyes", "Okafor", "Lindqvist", "Moreau", "Tanaka", "Haddad", "Becker", "Silva", "Kowalski", "Byrne", "Nair", "Fischer", "Costa", "Ward"];
const CO = ["Ledgerline", "Brightpath IT", "Cargoflow", "Nimbus HR", "Quantix Labs", "Ironbridge Mfg", "Datavale", "Pivotal Freight", "Clearroute", "Stackwise", "Northgate Legal", "Veridian Health Tech"];
const REASONS = {
  Qualified: ["B2B SaaS, 51-200 staff, budget $3k-10k, head of marketing.", "B2B services firm, founder, budget over $10k.", "Mid-size logistics company, VP sales, clear lead-gen goal."],
  "Needs Review": ["Good B2B fit but budget not decided.", "Company over 500 staff, role unclear.", "Budget $1.5k-3k, otherwise strong fit."],
  "Not Qualified": ["Consumer business with budget under $1,500.", "Job seeker, not a buyer.", "Agency trying to sell services to us."],
};
const q = (v) => (v === null ? "null" : `'${String(v).replace(/'/g, "''")}'`);
const ts = (d) => q(d.toISOString());

const leadRows = [], apptRows = [];
let n = 0, a = 0;
for (const d of days) {
  const wk = d.getUTCDay() === 0 || d.getUTCDay() === 6;
  for (const [source, p] of Object.entries(PROFILE)) {
    let count = between(...p.perDay) * (wk ? 0.45 : 1.15);
    count = Math.floor(count) + (rnd() < count % 1 ? 1 : 0);
    for (let i = 0; i < count; i++) {
      n++;
      const id = `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
      const name = `${pick(FIRST)} ${pick(LAST)}`;
      const opted = new Date(d.getTime() + between(7, 21) * 3600000);
      const reply = new Date(opted.getTime() + between(0.4, rnd() < 0.05 ? 6 : 2.6) * 60000);
      const r = rnd();
      const label = r < p.q ? "Qualified" : r < p.q + p.review ? "Needs Review" : "Not Qualified";
      const score = label === "Qualified" ? Math.round(between(70, 96)) : label === "Needs Review" ? Math.round(between(42, 68)) : Math.round(between(5, 38));
      let booked = null, showed = null, noShows = 0, stage = { Qualified: "Qualified - Link Sent", "Needs Review": "Needs Review", "Not Qualified": "Not Qualified" }[label];
      const canBook = label === "Qualified" || (label === "Needs Review" && rnd() < 0.3);
      if (canBook && rnd() < p.book) {
        booked = new Date(opted.getTime() + between(0.1, 52) * 3600000);
        let start = new Date(booked.getTime() + between(20, 140) * 3600000);
        start = new Date(Math.round(start.getTime() / 1800000) * 1800000);
        const resched = rnd() < p.resched;
        if (resched) start = new Date(start.getTime() + between(24, 72) * 3600000);
        let status;
        if (start > NOW) status = resched ? "rescheduled" : "booked";
        else if (rnd() < p.cancel) status = "cancelled";
        else if (rnd() < p.noShow) status = "no_show";
        else status = "showed";
        a++;
        apptRows.push(`(${q("seed-appt-" + a)}, ${q(id)}, ${q(status)}, ${ts(start)}, ${resched ? 2 : 1}, ${ts(booked)})`);
        stage = { booked: "Call Booked", rescheduled: "Call Rescheduled", cancelled: "Call Cancelled", no_show: "No-Show", showed: "Showed" }[status];
        if (status === "showed") showed = start;
        if (status === "no_show") {
          noShows = 1;
          // some no-shows re-book from the re-book emails and turn up
          if (rnd() < 0.35) {
            const s2 = new Date(start.getTime() + between(48, 120) * 3600000);
            if (s2 < NOW) {
              a++;
              apptRows.push(`(${q("seed-appt-" + a)}, ${q(id)}, 'showed', ${ts(s2)}, 1, ${ts(new Date(start.getTime() + 86400000))})`);
              showed = s2; stage = "Showed";
            }
          }
        }
      }
      const email = `${name.toLowerCase().replace(/ /g, ".")}.${n}@example.com`;
      leadRows.push(`(${q(id)}, ${q(email)}, ${q(name)}, ${q(pick(CO))}, ${q(source)}, 'seed', ${ts(opted)}, ${ts(opted)}, ${ts(reply)}, ${q(label)}, ${score}, ${q(pick(REASONS[label]))}, 'ai', ${q(stage)}, ${booked ? ts(booked) : "null"}, ${showed ? ts(showed) : "null"}, ${noShows})`);
    }
  }
}

const sql = `-- Made-up sample history (${days.length} days, ${leadRows.length} leads, ${apptRows.length} calls). Generated by scripts/make-demo-data.mjs.
-- Every row has origin = 'seed'. Remove it any time with supabase/remove-seed.sql.
-- Run AFTER schema.sql. Safe to re-run.
begin;
delete from leads where origin = 'seed';
insert into leads (id, email, full_name, company, source, origin, opted_in_at, last_opt_in_at, first_reply_at, qualification, score, reason, qualified_by, stage, booked_at, showed_at, no_show_count) values
${leadRows.join(",\n")};
insert into appointments (id, lead_id, status, start_at, version, booked_at) values
${apptRows.join(",\n")};
commit;
`;
fs.writeFileSync(path.join(ROOT, "supabase", "seed.sql"), sql);
fs.writeFileSync(path.join(ROOT, "supabase", "remove-seed.sql"), "-- Removes the made-up sample history (and its calls). Live leads are untouched.\ndelete from leads where origin = 'seed';\n");
console.log(`data/ad-spend.csv: ${spend.length - 1} rows · supabase/seed.sql: ${leadRows.length} leads, ${apptRows.length} calls`);
