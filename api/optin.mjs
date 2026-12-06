// Vercel function: POST /api/optin
// The website form (/apply) and the referral form (/refer) post here. This adds
// the source and forwards the lead to the n8n intake webhook with the secret
// header, so the secret never reaches the browser.

const FORM_SOURCE = { apply: "website", refer: "referral" }; // the browser can never claim "meta"
const FIELDS = ["full_name", "email", "phone", "company", "website", "job_title", "company_size", "monthly_budget", "message", "referred_by"];

async function readJson(req) {
  if (req.body && typeof req.body === "object") return req.body;
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const raw = Buffer.concat(chunks).toString("utf8");
  if (raw.length > 20000) throw new Error("too large");
  return JSON.parse(raw || "{}");
}

export default async function handler(req, res) {
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  if (req.method !== "POST") { res.statusCode = 405; return res.end(JSON.stringify({ ok: false, message: "Only POST is allowed." })); }
  const url = process.env.N8N_LEAD_WEBHOOK_URL, headerName = process.env.N8N_WEBHOOK_HEADER || "X-AA-Secret", secret = process.env.N8N_WEBHOOK_SECRET;
  if (!url || !secret) { res.statusCode = 500; return res.end(JSON.stringify({ ok: false, message: "The form is not connected yet." })); }

  let b;
  try { b = await readJson(req); } catch { res.statusCode = 400; return res.end(JSON.stringify({ ok: false, message: "Please try again." })); }
  if (b.company_url_confirm) { res.statusCode = 200; return res.end(JSON.stringify({ ok: true })); } // hidden spam-trap field
  const source = FORM_SOURCE[b.form];
  if (!source) { res.statusCode = 400; return res.end(JSON.stringify({ ok: false, message: "Unknown form." })); }

  const lead = { source, submission_id: String(b.submission_id || "").slice(0, 80) || undefined, submitted_at: new Date().toISOString(), form_name: source === "website" ? "Website: apply for a strategy call" : "Referral partner form" };
  for (const f of FIELDS) if (typeof b[f] === "string" && b[f].trim()) lead[f] = b[f].trim().slice(0, 1500);

  try {
    const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", [headerName]: secret }, body: JSON.stringify(lead) });
    const answer = await r.json().catch(() => ({}));
    const status = answer.result && answer.result[0] && answer.result[0].status;
    if (r.status >= 500 || r.status === 401 || r.status === 403) throw new Error(`n8n answered ${r.status}`);
    res.statusCode = r.status === 400 ? 400 : 200;
    return res.end(JSON.stringify({ ok: r.status !== 400, status, message: r.status === 400 ? "Please check your email address and try again." : "Thanks! Check your inbox in the next couple of minutes." }));
  } catch (e) {
    console.error("optin forward failed:", e.message);
    res.statusCode = 502;
    return res.end(JSON.stringify({ ok: false, message: "Sorry, something went wrong on our side. Please try again in a minute." }));
  }
}
