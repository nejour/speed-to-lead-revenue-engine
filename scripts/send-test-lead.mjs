// Send a made-up lead to the n8n intake webhook (simulates Meta / website / referral).
//   node scripts/send-test-lead.mjs meta              (qualified Meta lead)
//   node scripts/send-test-lead.mjs website not_qualified
//   node scripts/send-test-lead.mjs referral review
//   node scripts/send-test-lead.mjs meta qualified --times 3    (same event 3 times at once)
// Reads N8N_LEAD_WEBHOOK_URL, N8N_WEBHOOK_HEADER, N8N_WEBHOOK_SECRET from .env
import fs from "node:fs";
import { metaLead, websiteLead, referralLead } from "./samples.mjs";
if (fs.existsSync(".env")) for (const l of fs.readFileSync(".env", "utf8").split(/\r?\n/)) { const m = l.match(/^\s*(\w+)\s*=\s*(.*)$/); if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim(); }
const [source = "meta", profile = "qualified"] = process.argv.slice(2).filter((a) => !a.startsWith("--") && !/^\d+$/.test(a));
const times = Number(process.argv[process.argv.indexOf("--times") + 1]) || 1;
const make = { meta: metaLead, website: websiteLead, referral: referralLead }[source];
if (!make) { console.error("source must be meta, website or referral"); process.exit(1); }
const body = make(Date.now().toString(36), profile);
const url = process.env.N8N_LEAD_WEBHOOK_URL, header = process.env.N8N_WEBHOOK_HEADER || "X-AA-Secret", secret = process.env.N8N_WEBHOOK_SECRET;
if (!url || !secret) { console.error("Set N8N_LEAD_WEBHOOK_URL and N8N_WEBHOOK_SECRET in .env"); process.exit(1); }
const answers = await Promise.all(Array.from({ length: times }, () =>
  fetch(url, { method: "POST", headers: { "Content-Type": "application/json", [header]: secret }, body: JSON.stringify(body) }).then(async (r) => `${r.status} ${await r.text()}`)));
answers.forEach((a, i) => console.log(`copy ${i + 1}: ${a}`));
