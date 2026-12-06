// Turns whatever a lead source sends into one clean lead shape.
// Accepts: a Meta lead-ads webhook (entry[].changes[].value with field_data),
// or a flat JSON form post from the website / referral form / test scripts.

import { hashText, cleanText, isEmail, toIso } from "./util.mjs";

export const SOURCES = ["meta", "website", "referral"];

const SOURCE_ALIASES = {
  meta: "meta", facebook: "meta", fb: "meta", instagram: "meta", ig: "meta", "meta ads": "meta", "facebook ads": "meta",
  website: "website", web: "website", site: "website", "website form": "website", "landing page": "website", organic: "website",
  referral: "referral", ref: "referral", partner: "referral", "referral partner": "referral",
};

export function normalizeSource(v) {
  const k = (cleanText(v, 40) || "").toLowerCase();
  return SOURCE_ALIASES[k] || null;
}

export const BUDGETS = ["Under $1,500", "$1,500-$3,000", "$3,000-$10,000", "Over $10,000", "Not sure"];

// Map free text ("5000", "$3k-10k", "3000_10000", "not sure") to one of BUDGETS.
export function normalizeBudget(v) {
  const s = cleanText(v, 60);
  if (!s) return null;
  const exact = BUDGETS.find((b) => b.toLowerCase() === s.toLowerCase());
  if (exact) return exact;
  if (/not\s*sure|unsure|don'?t know|tbd/i.test(s)) return "Not sure";
  const nums = [...s.toLowerCase().replace(/,/g, "").matchAll(/(\d+(?:\.\d+)?)\s*(k)?/g)].map((m) => Number(m[1]) * (m[2] ? 1000 : 1));
  if (!nums.length) return "Not sure";
  if (/under|less|below|</i.test(s)) return nums[0] <= 1500 ? "Under $1,500" : nums[0] <= 3000 ? "$1,500-$3,000" : "$3,000-$10,000";
  if (/over|more|above|\+|>/i.test(s) && nums.length === 1) return nums[0] >= 10000 ? "Over $10,000" : nums[0] >= 3000 ? "$3,000-$10,000" : "$1,500-$3,000";
  const top = Math.max(...nums), low = Math.min(...nums);
  const mid = nums.length > 1 ? (low + top) / 2 : top;
  if (mid < 1500) return "Under $1,500";
  if (mid < 3000) return "$1,500-$3,000";
  if (mid <= 10000) return "$3,000-$10,000";
  return "Over $10,000";
}

export const SIZES = ["1-10", "11-50", "51-200", "201-500", "500+"];
export function normalizeSize(v) {
  const s = cleanText(v, 40);
  if (!s) return null;
  const exact = SIZES.find((b) => b === s.replace(/\s/g, ""));
  if (exact) return exact;
  const n = Number((s.match(/\d+/g) || []).pop());
  if (!n) return s;
  if (n <= 10) return "1-10";
  if (n <= 50) return "11-50";
  if (n <= 200) return "51-200";
  if (n <= 500) return "201-500";
  return "500+";
}

function normalizePhone(v) {
  const s = cleanText(v, 40);
  if (!s) return null;
  const plus = s.trim().startsWith("+");
  const digits = s.replace(/\D/g, "");
  if (digits.length < 7) return null;
  return (plus ? "+" : "") + digits;
}

// Meta sends answers as [{name, values: [..]}]. Field names vary by form, so
// several common spellings are accepted.
function metaFields(fieldData) {
  const out = {};
  for (const f of fieldData || []) {
    const key = String(f.name || "").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
    out[key] = Array.isArray(f.values) ? f.values.join(", ") : f.values;
  }
  const pick = (...names) => { for (const n of names) if (out[n] !== undefined && out[n] !== "") return out[n]; return null; };
  return {
    full_name: pick("full_name", "name") || [pick("first_name"), pick("last_name")].filter(Boolean).join(" ") || null,
    email: pick("email", "work_email", "email_address"),
    phone: pick("phone_number", "phone", "mobile"),
    company: pick("company_name", "company", "business_name"),
    job_title: pick("job_title", "role", "title"),
    company_size: pick("company_size", "employees", "number_of_employees"),
    monthly_budget: pick("monthly_marketing_budget", "monthly_budget", "budget"),
    website: pick("website", "company_website"),
    message: pick("what_do_you_need_help_with", "message", "goals", "what_are_your_goals"),
  };
}

function buildLead(raw, source, meta) {
  const email = (cleanText(raw.email, 200) || "").toLowerCase();
  const lead = {
    source,
    source_detail: cleanText(meta.source_detail, 200),
    email,
    full_name: cleanText(raw.full_name || raw.name || [raw.first_name, raw.last_name].filter(Boolean).join(" "), 120),
    phone: normalizePhone(raw.phone || raw.phone_number),
    company: cleanText(raw.company || raw.company_name, 160),
    job_title: cleanText(raw.job_title || raw.role, 120),
    company_size: normalizeSize(raw.company_size),
    monthly_budget: normalizeBudget(raw.monthly_budget || raw.budget),
    website: cleanText(raw.website, 200),
    message: cleanText(raw.message, 1500),
    opted_in_at: toIso(meta.created) || meta.now,
  };
  if (source === "referral") lead.source_detail = cleanText(raw.referred_by || meta.source_detail, 200);
  const errors = [];
  if (!isEmail(lead.email)) errors.push(`missing or invalid email (${lead.email || "empty"})`);
  // A lead can never be "in the future" or older than 30 days when it reaches us.
  const t = new Date(lead.opted_in_at).getTime(), now = new Date(meta.now).getTime();
  if (!(t <= now + 5 * 60000) || t < now - 30 * 86400000) lead.opted_in_at = meta.now;
  const event_key = meta.id
    ? `lead:${source}:${meta.id}`
    : `lead:${source}:h${hashText([lead.email, lead.full_name, lead.phone, lead.company, lead.monthly_budget, lead.message].join("|"))}`;
  return { ok: errors.length === 0, errors, event_key, lead };
}

// body: parsed JSON body, query: query string object, now: ISO string.
// Returns { items: [{ ok, errors, event_key, lead }], errors: [top-level problems] }.
export function normalizeLeadPayload(body, query = {}, now = new Date().toISOString()) {
  const items = [];
  if (!body || typeof body !== "object") return { items, errors: ["the request body is not JSON"] };

  // Meta lead ads webhook shape
  if (body.object === "page" && Array.isArray(body.entry)) {
    for (const entry of body.entry) {
      for (const change of entry.changes || []) {
        if (change.field !== "leadgen") continue;
        const v = change.value || {};
        const raw = metaFields(v.field_data);
        items.push(buildLead(raw, "meta", {
          id: v.leadgen_id,
          created: v.created_time,
          source_detail: v.campaign_name || v.ad_name || (v.form_id ? `form ${v.form_id}` : null),
          now,
        }));
      }
    }
    return items.length ? { items, errors: [] } : { items, errors: ["Meta payload had no leadgen changes"] };
  }

  // Flat form post (website, referral, or a Meta lead already fetched)
  const source = normalizeSource(body.source ?? query.source);
  if (!source) return { items, errors: [`unknown lead source "${cleanText(body.source ?? query.source, 40) || "empty"}" (expected meta, website or referral)`] };
  items.push(buildLead(body, source, {
    id: cleanText(body.submission_id || body.leadgen_id || body.id, 120),
    created: body.submitted_at || body.created_time,
    source_detail: body.campaign || body.utm_campaign || body.form_name || null,
    now,
  }));
  return { items, errors: [] };
}
