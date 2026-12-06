// Re-send a GHL booking webhook N times at once, to show duplicates are ignored.
//   node scripts/send-test-booking.mjs <GHL appointment id> [--times 3]
// The appointment must exist in GHL: n8n reads the real appointment from the API.
import fs from "node:fs";
if (fs.existsSync(".env")) for (const l of fs.readFileSync(".env", "utf8").split(/\r?\n/)) { const m = l.match(/^\s*(\w+)\s*=\s*(.*)$/); if (m && !process.env[m[1]]) process.env[m[1]] = m[2].trim(); }
const id = process.argv[2];
const times = Number(process.argv[process.argv.indexOf("--times") + 1]) || 3;
const url = process.env.N8N_BOOKING_WEBHOOK_URL;
if (!id || !url) { console.error("Usage: node scripts/send-test-booking.mjs <appointmentId>  (and set N8N_BOOKING_WEBHOOK_URL in .env)"); process.exit(1); }
const body = JSON.stringify({ customData: { appointment_id: id } });
const answers = await Promise.all(Array.from({ length: times }, () => fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body }).then(async (r) => `${r.status} ${await r.text()}`)));
answers.forEach((a, i) => console.log(`copy ${i + 1}: ${a}`));
