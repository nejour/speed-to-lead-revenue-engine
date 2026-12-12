// Builds the n8n workflow files in n8n/ from the tested code in lib/.
//   node scripts/build-workflows.mjs
// Code nodes get the exact functions from lib/*.mjs pasted in, so what the tests
// check is what n8n runs. Re-run after changing anything in lib/.

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { SYSTEM_PROMPT, OUTPUT_SCHEMA } from "../lib/qualify.mjs";
import { sqlClaimDue, sqlWatchdog, SQL_SETTINGS } from "../lib/sql.mjs";

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const OUT = path.join(ROOT, "n8n");
const PREFIX = "AA-";

// ---------- credentials (you pick the real ones after import) ----------
const CRED = {
  ghl: { httpHeaderAuth: { id: "aaS2lGhlKey00001", name: "AA-S2L GHL Private Integration" } },
  postgres: { postgres: { id: "aaS2lSupabase001", name: "AA-S2L Supabase" } },
  secret: { httpHeaderAuth: { id: "aaS2lWebhookSec1", name: "AA-S2L Webhook Secret" } },
  openai: { openAiApi: { id: "aaS2lOpenAi00001", name: "AA-S2L OpenAI" } },
  gmail: { gmailOAuth2: { id: "aaS2lGmail000001", name: "AA-S2L Gmail" } },
  slack: { slackApi: { id: "aaS2lSlack000001", name: "AA-S2L Slack" } },
};

// ---------- lib code for Code nodes ----------
function libSource(name) {
  return fs.readFileSync(path.join(ROOT, name), "utf8")
    .split("\n")
    .filter((l) => !/^import\s/.test(l))
    .map((l) => l.replace(/^export\s+/, ""))
    .join("\n");
}
const LIBS = {
  util: "lib/util.mjs", intake: "lib/intake.mjs", qualify: "lib/qualify.mjs", messages: "lib/messages.mjs",
  appointments: "lib/appointments.mjs", human: "lib/human.mjs", sql: "lib/sql.mjs", ghl: "lib/ghl.mjs", samples: "scripts/samples.mjs",
};
function code(libs, body) {
  const parts = ["util", ...libs.filter((l) => l !== "util")].map((l) => `// ===== from ${LIBS[l]} (tested in tests/) =====\n` + libSource(LIBS[l]));
  return parts.join("\n\n") + "\n\n// ===== this step =====\n" + body.trim() + "\n";
}

// ---------- tiny workflow builder ----------
const uuid = (seed) => {
  const h = crypto.createHash("sha1").update(seed).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
};
class WF {
  constructor(name, notes) {
    this.name = PREFIX + name;
    this.nodes = [];
    this.connections = {};
    this.notes = notes;
  }
  add(name, type, typeVersion, parameters, [col, row], extra = {}) {
    const n = { parameters, id: uuid(this.name + name), name, type, typeVersion, position: [col * 260, row * 200], ...extra };
    this.nodes.push(n);
    return name;
  }
  link(from, to, output = 0, kind = "main") {
    this.connections[from] ??= {};
    this.connections[from][kind] ??= [];
    while (this.connections[from][kind].length <= output) this.connections[from][kind].push([]);
    this.connections[from][kind][output].push({ node: to, type: kind, index: 0 });
  }
  chain(...names) { for (let i = 0; i < names.length - 1; i++) this.link(names[i], names[i + 1]); }
  sticky(text, [col, row], width = 520, height = 260, color = 7) {
    this.nodes.push({ parameters: { content: text, height, width, color }, id: uuid(this.name + text.slice(0, 40)), name: "Note " + this.nodes.length, type: "n8n-nodes-base.stickyNote", typeVersion: 1, position: [col * 260 - 40, row * 200 - 60] });
  }
  toJSON() {
    return {
      name: this.name,
      nodes: this.nodes,
      connections: this.connections,
      active: false,
      settings: { executionOrder: "v1", saveManualExecutions: true, callerPolicy: "workflowsFromSameOwner" },
      tags: [],
      meta: { templateCredsSetupCompleted: false },
      pinData: {},
    };
  }
}

// ---------- node factories ----------
const N = {
  webhook: (wf, name, pathName, pos, { auth = false, respond = "responseNode" } = {}) =>
    wf.add(name, "n8n-nodes-base.webhook", 2, {
      httpMethod: "POST", path: pathName, responseMode: respond,
      ...(auth ? { authentication: "headerAuth" } : {}),
      options: {},
    }, pos, { webhookId: uuid("hook" + pathName), ...(auth ? { credentials: CRED.secret } : {}) }),
  settings: (wf, pos, extra = {}) =>
    wf.add("Load settings", "n8n-nodes-base.postgres", 2.5, { operation: "executeQuery", query: SQL_SETTINGS, options: {} }, pos,
      { credentials: CRED.postgres, executeOnce: true, ...extra }),
  pg: (wf, name, query, pos, extra = {}) =>
    wf.add(name, "n8n-nodes-base.postgres", 2.5, { operation: "executeQuery", query, options: {} }, pos, { credentials: CRED.postgres, ...extra }),
  code: (wf, name, src, pos, each = false, extra = {}) =>
    wf.add(name, "n8n-nodes-base.code", 2, { ...(each ? { mode: "runOnceForEachItem" } : {}), jsCode: src }, pos, extra),
  respond: (wf, name, pos) =>
    wf.add(name, "n8n-nodes-base.respondToWebhook", 1.1, {
      respondWith: "json", responseBody: "={{ JSON.stringify($json.body) }}",
      options: { responseCode: "={{ $json.code }}" },
    }, pos),
  ifTrue: (wf, name, expr, pos) =>
    wf.add(name, "n8n-nodes-base.if", 2.2, {
      conditions: {
        options: { caseSensitive: true, leftValue: "", typeValidation: "loose", version: 2 },
        conditions: [{ id: uuid(wf.name + name + "c"), leftValue: expr, rightValue: "", operator: { type: "boolean", operation: "true", singleValue: true } }],
        combinator: "and",
      },
      looseTypeValidation: true,
      options: {},
    }, pos),
  route: (wf, name, rules, pos, fallback = "Other") =>
    wf.add(name, "n8n-nodes-base.switch", 3.2, {
      rules: {
        values: rules.map(([label, expr]) => ({
          conditions: {
            options: { caseSensitive: true, leftValue: "", typeValidation: "loose", version: 2 },
            conditions: [{ id: uuid(wf.name + name + label), leftValue: expr, rightValue: "", operator: { type: "boolean", operation: "true", singleValue: true } }],
            combinator: "and",
          },
          renameOutput: true, outputKey: label,
        })),
      },
      looseTypeValidation: true,
      options: { fallbackOutput: "extra", renameFallbackOutput: fallback },
    }, pos),
  noop: (wf, name, pos) => wf.add(name, "n8n-nodes-base.noOp", 1, {}, pos),
  ghl: (wf, name, method, urlExpr, bodyExpr, pos, { version = "2021-07-28", query = null, soft = false } = {}) =>
    wf.add(name, "n8n-nodes-base.httpRequest", 4.2, {
      method, url: urlExpr,
      authentication: "genericCredentialType", genericAuthType: "httpHeaderAuth",
      ...(query ? { sendQuery: true, queryParameters: { parameters: query } } : {}),
      sendHeaders: true,
      headerParameters: { parameters: [{ name: "Version", value: version }, { name: "Accept", value: "application/json" }] },
      ...(bodyExpr ? { sendBody: true, specifyBody: "json", jsonBody: bodyExpr } : {}),
      options: { timeout: 20000 },
    }, pos, {
      credentials: CRED.ghl, retryOnFail: true, maxTries: 3, waitBetweenTries: 2000,
      ...(soft ? { onError: "continueRegularOutput" } : {}),
    }),
  slack: (wf, name, textExpr, pos, extra = {}) =>
    wf.add(name, "n8n-nodes-base.slack", 2.3, {
      select: "channel",
      channelId: { __rl: true, mode: "name", value: "={{ $('Load settings').first().json.slack_channel || '#aa-s2l-alerts' }}" },
      text: textExpr,
      otherOptions: { includeLinkToWorkflow: false, mrkdwn: true },
    }, pos, { credentials: CRED.slack, retryOnFail: true, maxTries: 2, waitBetweenTries: 2000, webhookId: uuid(wf.name + name), ...extra }),
  gmailSend: (wf, name, to, subject, html, pos, extra = {}) =>
    wf.add(name, "n8n-nodes-base.gmail", 2.1, {
      sendTo: to, subject, emailType: "html", message: html,
      options: { appendAttribution: false, senderName: "={{ $('Load settings').first().json.sender_name || 'Speed-to-Lead' }}" },
    }, pos, { credentials: CRED.gmail, webhookId: uuid(wf.name + name), ...extra }),
};

// An alert = Slack message; if Slack fails, the same text goes by email.
function alertPair(wf, name, textExpr, [col, row]) {
  const s = N.slack(wf, name, textExpr, [col, row], { onError: "continueErrorOutput" });
  const g = N.gmailSend(wf, name + " (email backup)",
    "={{ $('Load settings').first().json.alert_email }}",
    "=[AA-S2L alert] {{ " + JSON.stringify(name) + " }}",
    "={{ '<pre style=\"font:14px/1.5 monospace;white-space:pre-wrap\">' + String(" + textExpr.replace(/^=\{\{|\}\}$/g, "") + ").replace(/</g,'&lt;') + '</pre><p>Slack could not be reached, so this alert came by email.</p>' }}",
    [col + 1, row + 0.6]);
  wf.link(s, g, 1);
  return s;
}

const SAVE = (n) => `return { json: { ...$('${n}').item.json, is_new: $json.is_new, times_seen: $json.times_seen } };`;
const BASE = "$('Load settings').first().json.ghl_api_base";

// =====================================================================
// 1. Lead intake
// =====================================================================
function leadIntake() {
  const wf = new WF("S2L-1 Lead Intake");
  wf.sticky("## 1. Lead intake (Meta, website, referral)\nPOST JSON to this webhook with the header from the credential **AA-S2L Webhook Secret**.\n\n1. Each lead gets a key (Meta lead id / form submission id / content hash). The key is stored once, so the same lead sent 3 times is processed once.\n2. The webhook answers in about a second: accepted / duplicate ignored / rejected.\n3. AI qualifies, the first email is queued (the Message Sender sends it within a minute), then GoHighLevel is updated.\n4. Bad data and AI failures alert you in Slack (email if Slack is down). Any crash runs **AA-S2L-5 Error Alerts**.", [0, -1.4], 760, 300, 5);
  N.webhook(wf, "Lead webhook", "aa-s2l-lead", [0, 0], { auth: true });
  N.settings(wf, [1, 0]);
  N.code(wf, "Read + check lead", code(["intake", "sql"], `
const req = $('Lead webhook').first().json;
const now = new Date().toISOString();
const { items, errors } = normalizeLeadPayload(req.body, req.query || {}, now);
const out = [];
if (errors.length) out.push({ ok: false, errors, event_key: 'invalid:' + hashText(JSON.stringify(req.body ?? null)), lead: null });
for (const it of items) out.push(it.ok ? it : { ...it, event_key: 'invalid:' + hashText(JSON.stringify(it.lead)) });
return out.map((o) => ({ json: {
  ...o,
  sql_event: sqlRecordEvent(o.event_key, o.ok ? 'lead' : 'invalid_lead', o.ok ? o.lead : { errors: o.errors, body: req.body ?? null }),
  sql_upsert: o.ok ? sqlUpsertLead(o.lead, o.event_key) : null,
} }));`), [2, 0]);
  N.pg(wf, "Record event (dedupe)", "={{ $json.sql_event }}", [3, 0]);
  N.code(wf, "Attach dedupe result", SAVE("Read + check lead"), [4, 0], true);
  N.code(wf, "Build webhook answer", `
const all = $input.all().map((i) => i.json);
const result = all.map((r) => ({
  email: r.lead ? r.lead.email : null, source: r.lead ? r.lead.source : null,
  status: !r.ok ? 'rejected' : r.is_new ? 'accepted' : 'duplicate ignored',
  times_seen: r.times_seen, errors: r.ok ? undefined : r.errors,
}));
return [{ json: { code: all.every((r) => !r.ok) ? 400 : 200, body: { received: all.length, result } } }];`, [5, -0.8]);
  N.respond(wf, "Answer the sender", [6, -0.8]);
  N.route(wf, "New, duplicate or bad?", [
    ["New lead", "={{ $json.ok === true && $json.is_new === true }}"],
    ["Bad data (first time)", "={{ $json.ok === false && $json.is_new === true }}"],
  ], [5, 0.6], "Duplicate");
  wf.chain("Lead webhook", "Load settings", "Read + check lead", "Record event (dedupe)", "Attach dedupe result");
  wf.link("Attach dedupe result", "Build webhook answer");
  wf.link("Build webhook answer", "Answer the sender");
  wf.link("Attach dedupe result", "New, duplicate or bad?");
  N.noop(wf, "Duplicate: ignored", [6, 2]);
  wf.link("New, duplicate or bad?", "Duplicate: ignored", 2);
  alertPair(wf, "Alert: bad lead data", "={{ '⚠️ A lead was rejected: ' + ($json.errors || []).join('; ') + '\\nNothing was sent. Check the form or the sender.' }}", [6, 1.2]);
  wf.link("New, duplicate or bad?", "Alert: bad lead data", 1);

  N.pg(wf, "Save lead", "={{ $json.sql_upsert }}", [6, 0.2]);
  wf.link("New, duplicate or bad?", "Save lead", 0);
  N.ifTrue(wf, "First time we see this email?", "={{ $json.is_new }}", [7, 0.2]);
  wf.link("Save lead", "First time we see this email?");
  N.noop(wf, "Known lead: no new emails", [8, 1.2]);
  wf.link("First time we see this email?", "Known lead: no new emails", 1);
  N.code(wf, "Prepare AI input", code(["qualify"], `return { json: { lead: $json, prompt: buildUserPrompt($json) } };`), [8, 0.2], true);
  wf.link("First time we see this email?", "Prepare AI input", 0);

  wf.add("AI qualify", "@n8n/n8n-nodes-langchain.chainLlm", 1.9, {
    promptType: "define", text: "={{ $json.prompt }}", hasOutputParser: true,
    messages: { messageValues: [{ message: SYSTEM_PROMPT }] },
  }, [9, 0.2], { retryOnFail: true, maxTries: 2, waitBetweenTries: 3000, onError: "continueRegularOutput" });
  wf.add("OpenAI model", "@n8n/n8n-nodes-langchain.lmChatOpenAi", 1.3, {
    model: { __rl: true, mode: "list", value: "gpt-6.1-terra", cachedResultName: "gpt-6.1-terra" }, responsesApiEnabled: false, builtInTools: {}, options: { timeout: 45000, maxRetries: 2 },
  }, [8.7, 1.3], { credentials: CRED.openai });
  wf.add("Answer format", "@n8n/n8n-nodes-langchain.outputParserStructured", 1.3, {
    schemaType: "manual", inputSchema: JSON.stringify(OUTPUT_SCHEMA, null, 2),
  }, [9.4, 1.3]);
  wf.link("Prepare AI input", "AI qualify");
  wf.link("OpenAI model", "AI qualify", 0, "ai_languageModel");
  wf.link("Answer format", "AI qualify", 0, "ai_outputParser");

  N.code(wf, "Check AI answer + plan emails", code(["qualify", "messages", "sql", "ghl"], `
const lead = $('Prepare AI input').item.json.lead;
const s = $('Load settings').first().json;
const d = validateQualification($json, lead);
const stage = { 'Qualified': STAGES.qualified, 'Not Qualified': STAGES.not_qualified, 'Needs Review': STAGES.needs_review }[d.qualification];
const messages = planLeadMessages(lead, d.qualification, s, new Date());
const icon = { 'Qualified': '🟢', 'Needs Review': '🟡', 'Not Qualified': '⚪' }[d.qualification];
return { json: {
  lead, decision: d, stage,
  sql: sqlSaveQualification(lead.id, d, stage, messages),
  ghl_contact: contactBody(lead, d, s.ghl_location_id),
  note: 'AI qualification: ' + d.qualification + ' (' + d.score + '/100). ' + d.reason + (d.problem ? ' [' + d.problem + ']' : ''),
  slack: icon + ' *New ' + SOURCE_NAMES[lead.source].replace('AA ', '') + ' lead: ' + (lead.full_name || lead.email) + '*' + (lead.company ? ' (' + lead.company + ')' : '') +
    '\\n' + d.qualification + ' · score ' + d.score + ' · ' + d.reason +
    (d.qualification === 'Needs Review' ? '\\n👉 Needs a person: reply to them, or add tag AA-human-takeover in GHL.' : '') +
    '\\nFirst email: ' + (messages[0] ? messages[0].kind.replace('_', ' ') : 'none'),
  ai_failed: !d.ai_ok, ai_problem: d.problem,
} };`), [10, 0.2], true);
  wf.link("AI qualify", "Check AI answer + plan emails");
  N.pg(wf, "Save decision + queue first email", "={{ $json.sql }}", [11, 0.2]);
  wf.link("Check AI answer + plan emails", "Save decision + queue first email");
  N.ifTrue(wf, "AI failed?", "={{ $('Check AI answer + plan emails').item.json.ai_failed }}", [12, 1.2]);
  wf.link("Save decision + queue first email", "AI failed?");
  alertPair(wf, "Alert: AI qualification failed", "={{ '⚠️ AI could not qualify ' + $('Check AI answer + plan emails').item.json.lead.email + ': ' + $('Check AI answer + plan emails').item.json.ai_problem + '\\nThe lead was set to Needs Review and got a polite holding reply. Please review it.' }}", [13, 1.2]);
  wf.link("AI failed?", "Alert: AI qualification failed", 0);

  N.ghl(wf, "GHL: create/update contact", "POST", `={{ ${BASE} }}/contacts/upsert`, "={{ JSON.stringify($('Check AI answer + plan emails').item.json.ghl_contact) }}", [12, 0.2]);
  wf.link("Save decision + queue first email", "GHL: create/update contact");
  N.ghl(wf, "GHL: read pipelines", "GET", `={{ ${BASE} }}/opportunities/pipelines`, null, [13, 0.2],
    { query: [{ name: "locationId", value: "={{ $('Load settings').first().json.ghl_location_id }}" }] });
  N.code(wf, "Pick pipeline stage", code(["ghl"], `
const s = $('Load settings').first().json;
const c = $('Check AI answer + plan emails').item.json;
const contact = $('GHL: create/update contact').item.json;
const contactId = (contact.contact && contact.contact.id) || contact.id;
if (!contactId) throw new Error('GoHighLevel did not return a contact id for ' + c.lead.email);
const ids = pickStage($json, s.ghl_pipeline_name, c.stage);
return { json: { contactId, lead: c.lead, opp: opportunityBody(ids, c.lead, contactId, s.ghl_location_id) } };`), [14, 0.2], true);
  N.ghl(wf, "GHL: create/update deal", "POST", `={{ ${BASE} }}/opportunities/upsert`, "={{ JSON.stringify($json.opp) }}", [15, 0.2]);
  N.ghl(wf, "GHL: add AI note", "POST", `={{ ${BASE} }}/contacts/{{ $('Pick pipeline stage').item.json.contactId }}/notes`,
    "={{ JSON.stringify({ body: $('Check AI answer + plan emails').item.json.note }) }}", [16, 0.2]);
  N.code(wf, "Build save-ids SQL", code(["sql"], `
const p = $('Pick pipeline stage').item.json;
const opp = $('GHL: create/update deal').item.json;
const oppId = (opp.opportunity && opp.opportunity.id) || opp.id || null;
return { json: { sql: sqlSaveGhlIds(p.lead.id, p.contactId, oppId) } };`), [17, 0.2], true);
  N.pg(wf, "Save GHL ids", "={{ $json.sql }}", [18, 0.2]);
  N.slack(wf, "Post new lead to Slack", "={{ $('Check AI answer + plan emails').item.json.slack }}", [19, 0.2]);
  wf.chain("GHL: create/update contact", "GHL: read pipelines", "Pick pipeline stage", "GHL: create/update deal", "GHL: add AI note", "Build save-ids SQL", "Save GHL ids", "Post new lead to Slack");
  return wf;
}

// =====================================================================
// 2. Booking events (GHL calendar)
// =====================================================================
function bookingEvents() {
  const wf = new WF("S2L-2 Booking Events");
  wf.sticky("## 2. Booking events from the GHL calendar\nGHL workflow **AA-S2L Calendar → n8n** posts here when a call is booked, moved, cancelled, marked no-show or showed.\n\nThe webhook is only a nudge: we read the real appointment from the GHL API, so fake or out-of-order copies can't fool it. Then we compare with what we stored:\n- same booking again → ignored\n- new time → **rescheduled**: every old reminder is cancelled, new ones are planned\n- cancelled / no-show → reminders cancelled, re-book emails planned\n\nThe deal moves to the matching stage in GHL.", [0, -1.5], 780, 320, 5);
  N.webhook(wf, "Booking webhook", "aa-s2l-booking", [0, 0]);
  N.settings(wf, [1, 0]);
  N.code(wf, "Read booking webhook", code(["messages", "appointments"], `
const req = $('Booking webhook').first().json;
return [{ json: { ...normalizeAppointmentWebhook(req.body), raw: req.body ?? null } }];`), [2, 0]);
  N.ifTrue(wf, "Has an appointment id?", "={{ $json.ok }}", [3, 0]);
  N.ghl(wf, "GHL: read the real appointment", "GET", `={{ ${BASE} }}/calendars/events/appointments/{{ $json.appointment_id }}`, null, [4, 0], { version: "2021-04-15", soft: true });
  N.code(wf, "Compare with webhook", code(["messages", "appointments", "sql"], `
const hint = $('Read booking webhook').first().json;
const t = normalizeGhlAppointment($json, hint);
const key = t.ok ? t.event_key : 'invalid:' + hashText(JSON.stringify(hint.raw));
return { json: { ...t, hint,
  sql_event: sqlRecordEvent(key, 'appointment', { appointment: t.appt, webhook: hint.raw }),
  sql_context: sqlLoadAppointmentContext({ contact_id: t.appt.contact_id || hint.contact_id, email: hint.email, appointment_id: t.appt.id }),
} };`), [5, 0], true);
  N.pg(wf, "Record event (dedupe)", "={{ $json.sql_event }}", [6, 0]);
  N.code(wf, "Attach dedupe result", SAVE("Compare with webhook"), [7, 0], true);
  N.code(wf, "Build webhook answer", `
const r = $json;
return [{ json: { code: r.ok ? 200 : 400, body: { appointment: r.appt.id, status: !r.ok ? 'rejected' : r.is_new ? 'processing' : 'duplicate ignored', times_seen: r.times_seen, verified_with_ghl: r.appt.verified, errors: r.ok ? undefined : r.errors } } }];`, [8, -0.8]);
  N.respond(wf, "Answer GHL", [9, -0.8]);
  N.route(wf, "New, duplicate or bad?", [
    ["New change", "={{ $json.ok === true && $json.is_new === true }}"],
    ["Bad data (first time)", "={{ $json.ok === false && $json.is_new === true }}"],
  ], [8, 0.6], "Duplicate");
  wf.chain("Booking webhook", "Load settings", "Read booking webhook", "Has an appointment id?");
  wf.link("Has an appointment id?", "GHL: read the real appointment", 0);
  wf.chain("GHL: read the real appointment", "Compare with webhook", "Record event (dedupe)", "Attach dedupe result");
  wf.link("Attach dedupe result", "Build webhook answer");
  wf.link("Build webhook answer", "Answer GHL");
  wf.link("Attach dedupe result", "New, duplicate or bad?");

  N.code(wf, "Answer: rejected", `return [{ json: { code: 400, body: { status: 'rejected', errors: $json.errors } } }];`, [4, 1.4]);
  N.respond(wf, "Answer GHL (rejected)", [5, 1.4]);
  wf.link("Has an appointment id?", "Answer: rejected", 1);
  wf.link("Answer: rejected", "Answer GHL (rejected)");
  alertPair(wf, "Alert: bad booking webhook", "={{ '⚠️ A booking webhook could not be used: ' + ($json.errors || $('Read booking webhook').first().json.errors || []).join('; ') + '\\nCheck the GHL workflow AA-S2L Calendar → n8n.' }}", [6, 1.4]);
  wf.link("Answer GHL (rejected)", "Alert: bad booking webhook");
  wf.link("New, duplicate or bad?", "Alert: bad booking webhook", 1);
  N.noop(wf, "Duplicate: ignored", [9, 2]);
  wf.link("New, duplicate or bad?", "Duplicate: ignored", 2);

  N.pg(wf, "Load lead + appointment", "={{ $json.sql_context }}", [9, 0.4]);
  wf.link("New, duplicate or bad?", "Load lead + appointment", 0);
  N.code(wf, "Decide what changed", code(["messages", "appointments", "sql"], `
const c = $('Attach dedupe result').item.json;
const s = $('Load settings').first().json;
if (!$json.lead) return { json: { route: 'unknown', appt: c.appt, email: c.hint.email } };
const plan = decideAppointment({ lead: $json.lead, current: $json.current, otherActive: $json.other_active || [], incoming: c.appt, settings: s, now: new Date() });
if (plan.action === 'ignore') return { json: { route: 'ignore', why: plan.why } };
const lead = $json.lead;
const when = formatCallTime(plan.appointment.start_at, s.timezone);
const icon = { booked: '📅', rescheduled: '🔁', cancelled: '❌', no_show: '👻', showed: '✅' }[plan.action];
return { json: { route: 'apply', plan, lead, sql: sqlApplyAppointment(plan),
  slack: icon + ' *' + plan.stage + '*: ' + (lead.full_name || lead.email) + ' (' + lead.source + ') · ' + when +
    '\\n' + plan.activity + (c.appt.verified ? '' : '\\n⚠️ Could not confirm with the GHL API, used the webhook data. Please check the appointment in GHL.') } };`), [10, 0.4], true);
  N.route(wf, "What to do?", [["Apply", "={{ $json.route === 'apply' }}"], ["Unknown person", "={{ $json.route === 'unknown' }}"]], [11, 0.4], "Nothing changed");
  wf.chain("Load lead + appointment", "Decide what changed", "What to do?");
  N.noop(wf, "Nothing changed: ignored", [12, 2]);
  wf.link("What to do?", "Nothing changed: ignored", 2);
  alertPair(wf, "Alert: booking from unknown person", "={{ '⚠️ Someone booked (' + ($json.email || 'no email') + ', appointment ' + $json.appt.id + ') who never came through a lead form. No emails were sent. Add them as a lead or ignore.' }}", [12, 1.2]);
  wf.link("What to do?", "Alert: booking from unknown person", 1);
  N.pg(wf, "Apply change (cancel old emails, queue new)", "={{ $json.sql }}", [12, 0.2]);
  wf.link("What to do?", "Apply change (cancel old emails, queue new)", 0);
  N.ghl(wf, "GHL: read pipelines", "GET", `={{ ${BASE} }}/opportunities/pipelines`, null, [13, 0.2],
    { query: [{ name: "locationId", value: "={{ $('Load settings').first().json.ghl_location_id }}" }] });
  N.code(wf, "Pick pipeline stage", code(["ghl"], `
const s = $('Load settings').first().json;
const d = $('Decide what changed').item.json;
const contactId = d.lead.ghl_contact_id || $('Compare with webhook').item.json.appt.contact_id;
if (!contactId) throw new Error('No GoHighLevel contact id for ' + d.lead.email + ', cannot move the deal.');
return { json: { opp: opportunityBody(pickStage($json, s.ghl_pipeline_name, d.plan.stage), d.lead, contactId, s.ghl_location_id) } };`), [14, 0.2], true);
  N.ghl(wf, "GHL: move deal to stage", "POST", `={{ ${BASE} }}/opportunities/upsert`, "={{ JSON.stringify($json.opp) }}", [15, 0.2]);
  N.slack(wf, "Post booking change to Slack", "={{ $('Decide what changed').item.json.slack }}", [16, 0.2]);
  wf.chain("Apply change (cancel old emails, queue new)", "GHL: read pipelines", "Pick pipeline stage", "GHL: move deal to stage", "Post booking change to Slack");
  return wf;
}

// =====================================================================
// 3. Message sender (the only place that sends email)
// =====================================================================
function sender() {
  const wf = new WF("S2L-3 Message Sender");
  wf.sticky("## 3. Message Sender (every minute)\nThe **only** place that sends email. Every other workflow just adds rows to the outbox (messages table).\n\nBefore sending, each due email is checked again: lead taken over by a person, call moved or cancelled, already booked → it is cancelled instead of sent. Each email is claimed once (row lock), so it can never go out twice.\n\nFailed sends retry after 2 and 4 minutes; after 3 tries you get an alert. While testing, every email goes to the **test_recipient** setting, not the made-up lead.", [0, -1.5], 760, 300, 5);
  wf.add("Every minute", "n8n-nodes-base.scheduleTrigger", 1.2, { rule: { interval: [{ field: "minutes", minutesInterval: 1 }] } }, [0, 0]);
  N.settings(wf, [1, 0]);
  N.pg(wf, "Claim due emails", sqlClaimDue(25), [2, 0]);
  N.ifTrue(wf, "Anything to send?", "={{ !!$json.id }}", [3, 0]);
  N.gmailSend(wf, "Send email (Gmail)", "={{ $json.sent_to }}", "={{ $json.sent_subject }}", "={{ $json.body_html }}", [4, 0], { onError: "continueErrorOutput" });
  N.code(wf, "Build mark-sent SQL", code(["sql"], `
const m = $('Claim due emails').item.json;
return { json: { sql: sqlMarkSent(m.id, $json.id || null, $json.threadId || null) } };`), [5, -0.4], true);
  N.pg(wf, "Mark sent", "={{ $json.sql }}", [6, -0.4]);
  N.code(wf, "Build mark-failed SQL", code(["sql"], `
const m = $('Claim due emails').item.json;
const e = $json.error;
const msg = (e && (e.message || e.description)) || (typeof e === 'string' ? e : JSON.stringify($json).slice(0, 300));
return { json: { sql: sqlMarkFailed(m.id, msg) } };`), [5, 0.6], true);
  N.pg(wf, "Mark failed (retry or give up)", "={{ $json.sql }}", [6, 0.6]);
  N.ifTrue(wf, "Gave up?", "={{ $json.alert }}", [7, 0.6]);
  N.slack(wf, "Alert: email failed", "={{ '🚨 ' + $json.title + ': ' + $json.details }}", [8, 0.6]);
  wf.chain("Every minute", "Load settings", "Claim due emails", "Anything to send?");
  wf.link("Anything to send?", "Send email (Gmail)", 0);
  wf.link("Send email (Gmail)", "Build mark-sent SQL", 0);
  wf.link("Send email (Gmail)", "Build mark-failed SQL", 1);
  wf.chain("Build mark-sent SQL", "Mark sent");
  wf.chain("Build mark-failed SQL", "Mark failed (retry or give up)", "Gave up?");
  wf.link("Gave up?", "Alert: email failed", 0);
  return wf;
}

// =====================================================================
// 4. Human reply stops automation
// =====================================================================
function human() {
  const wf = new WF("S2L-4 Human Reply Stop");
  wf.sticky("## 4. A human reply stops all automation\nThree triggers:\n- **Lead replied** (Gmail inbox, out-of-office ignored)\n- **Team replied** from the same Gmail (our own automatic emails are recognised and ignored)\n- **GHL takeover**: tag `AA-human-takeover` added (pause) or removed (resume), or GHL 'Customer replied' for SMS\n\nThe lead is matched by Gmail thread first, then email, then GHL contact. Every pending email for them is cancelled, the Sender re-checks before each send, and GHL gets the tag so the team sees it.", [0, -1.6], 760, 320, 5);
  wf.add("Gmail: lead replied", "n8n-nodes-base.gmailTrigger", 1.2, {
    pollTimes: { item: [{ mode: "everyMinute" }] }, simple: false, filters: { q: "in:inbox -from:me", includeSpamTrash: false }, options: {},
  }, [0, 0], { credentials: CRED.gmail });
  wf.add("Gmail: team replied", "n8n-nodes-base.gmailTrigger", 1.2, {
    pollTimes: { item: [{ mode: "everyMinute" }] }, simple: false, filters: { q: "in:sent", includeSpamTrash: false }, options: {},
  }, [0, 1], { credentials: CRED.gmail });
  N.webhook(wf, "GHL takeover webhook", "aa-s2l-human", [0, 2], { respond: "onReceived" });
  const reader = (box) => code(["human", "sql"], `
return $input.all()
  .map((i) => normalizeGmailItem(i.json, '${box}'))
  .filter((ev) => !ev.skip)
  .map((ev) => ({ json: { ...ev, sql_event: sqlRecordEvent(ev.event_key, 'human', ev), sql_human: sqlHumanEvent(ev) } }));`);
  N.code(wf, "Read lead reply", reader("inbox"), [1, 0]);
  N.code(wf, "Read team reply", reader("sent"), [1, 1]);
  N.code(wf, "Read GHL takeover", code(["human", "sql"], `
return $input.all()
  .map((i) => normalizeGhlHumanWebhook(i.json.body, new Date().toISOString()))
  .filter((ev) => !ev.skip)
  .map((ev) => ({ json: { ...ev, sql_event: sqlRecordEvent(ev.event_key, 'human', ev), sql_human: sqlHumanEvent(ev) } }));`), [1, 2]);
  N.pg(wf, "Record event (dedupe)", "={{ $json.sql_event }}", [2, 1]);
  wf.link("Gmail: lead replied", "Read lead reply");
  wf.link("Gmail: team replied", "Read team reply");
  wf.link("GHL takeover webhook", "Read GHL takeover");
  for (const r of ["Read lead reply", "Read team reply", "Read GHL takeover"]) wf.link(r, "Record event (dedupe)");
  N.code(wf, "Attach dedupe result", `
const pick = (n) => { try { return $(n).item.json; } catch (e) { return null; } };
const ev = pick('Read lead reply') || pick('Read team reply') || pick('Read GHL takeover');
return { json: { ...ev, is_new: $json.is_new } };`, [3, 1], true);
  N.ifTrue(wf, "First time?", "={{ $json.is_new }}", [4, 1]);
  N.pg(wf, "Stop or resume automation", "={{ $json.sql_human }}", [5, 1]);
  N.settings(wf, [6, 1], { executeOnce: false });
  N.code(wf, "Did anything change?", `
const r = $('Stop or resume automation').item.json;
const ev = $('Attach dedupe result').item.json;
if (!r.changed) return { json: { changed: false } };
const who = r.full_name || r.email;
const text = r.action === 'pause'
  ? '🙋 *Automation stopped* for ' + who + ' (' + r.source + '): ' + ev.reason + '. ' + r.cancelled + ' planned email(s) cancelled. Over to you.'
  : '▶️ *Automation resumed* for ' + who + ' (' + r.source + '). Old emails are not re-sent; new events (bookings) will email again.';
return { json: { changed: true, text, needs_tag: r.action === 'pause' && ev.channel === 'gmail' && !!r.ghl_contact_id, contact_id: r.ghl_contact_id } };`, [7, 1], true);
  N.ifTrue(wf, "Changed?", "={{ $json.changed }}", [8, 1]);
  N.ifTrue(wf, "Tag in GHL?", "={{ $json.needs_tag }}", [9, 1]);
  N.ghl(wf, "GHL: add tag AA-human-takeover", "POST", `={{ ${BASE} }}/contacts/{{ $json.contact_id }}/tags`, '={{ JSON.stringify({ tags: ["AA-human-takeover"] }) }}', [10, 0.4]);
  N.slack(wf, "Tell the team", "={{ $('Did anything change?').item.json.text }}", [11, 1]);
  wf.chain("Record event (dedupe)", "Attach dedupe result", "First time?");
  wf.link("First time?", "Stop or resume automation", 0);
  wf.chain("Stop or resume automation", "Load settings", "Did anything change?", "Changed?");
  wf.link("Changed?", "Tag in GHL?", 0);
  wf.link("Tag in GHL?", "GHL: add tag AA-human-takeover", 0);
  wf.link("Tag in GHL?", "Tell the team", 1);
  wf.link("GHL: add tag AA-human-takeover", "Tell the team");
  return wf;
}

// =====================================================================
// 5. Error alerts (set as the error workflow of 1-4 and 6)
// =====================================================================
function errors() {
  const wf = new WF("S2L-5 Error Alerts");
  wf.sticky("## 5. Error alerts: no silent failures\nSet this as the **Error workflow** of workflows 1, 2, 3, 4 and 6 (Workflow settings → Error workflow).\n\nAny node that crashes ends up here: Slack first, email if Slack fails. It also works when the database is down (the fallback addresses below are used).", [0, -1.3], 640, 240, 3);
  wf.add("When any workflow fails", "n8n-nodes-base.errorTrigger", 1, {}, [0, 0]);
  N.settings(wf, [1, 0], { onError: "continueRegularOutput", alwaysOutputData: true });
  N.code(wf, "Write the alert", code(["sql"], `
// Fallbacks if the database itself is down. EDIT THESE TWO LINES ONCE.
const FALLBACK = { slack_channel: '#aa-s2l-alerts', alert_email: 'you@example.com' };
const t = $('When any workflow fails').first().json;
const s = $('Load settings').first().json || {};
const ex = t.execution || {}; const err = ex.error || t.trigger?.error || {};
const text = '🚨 *' + ((t.workflow && t.workflow.name) || 'A workflow') + '* failed' + (ex.lastNodeExecuted ? ' at step "' + ex.lastNodeExecuted + '"' : '') +
  '\\n' + (err.message || 'Unknown error') + (err.description ? '\\n' + err.description : '') +
  (ex.url ? '\\nOpen the run: ' + ex.url : '') + '\\nTime: ' + new Date().toISOString();
return [{ json: { text, slack_channel: s.slack_channel || FALLBACK.slack_channel, alert_email: s.alert_email || FALLBACK.alert_email,
  sql: sqlRecordAlert('wf-error:' + (ex.id || Date.now()), 'error', 'Workflow failed: ' + ((t.workflow && t.workflow.name) || ''), text) } }];`), [2, 0]);
  N.pg(wf, "Log alert", "={{ $json.sql }}", [3, 0.8], { onError: "continueRegularOutput" });
  wf.add("Alert in Slack", "n8n-nodes-base.slack", 2.3, {
    select: "channel", channelId: { __rl: true, mode: "name", value: "={{ $('Write the alert').first().json.slack_channel }}" },
    text: "={{ $('Write the alert').first().json.text }}", otherOptions: { includeLinkToWorkflow: false, mrkdwn: true },
  }, [3, 0], { credentials: CRED.slack, onError: "continueErrorOutput", retryOnFail: true, maxTries: 2, webhookId: uuid("err-slack") });
  wf.add("Alert by email (Slack failed)", "n8n-nodes-base.gmail", 2.1, {
    sendTo: "={{ $('Write the alert').first().json.alert_email }}", subject: "[AA-S2L] A workflow failed", emailType: "text",
    message: "={{ $('Write the alert').first().json.text }}\n\n(Slack could not be reached, so this came by email.)", options: { appendAttribution: false },
  }, [4, 0.4], { credentials: CRED.gmail, webhookId: uuid("err-gmail") });
  wf.chain("When any workflow fails", "Load settings", "Write the alert");
  wf.link("Write the alert", "Alert in Slack");
  wf.link("Write the alert", "Log alert");
  wf.link("Alert in Slack", "Alert by email (Slack failed)", 1);
  return wf;
}

// =====================================================================
// 6. Watchdog (catches what never errors: things that just didn't happen)
// =====================================================================
function watchdog() {
  const wf = new WF("S2L-6 Watchdog");
  wf.sticky("## 6. Watchdog (every 5 minutes)\nCatches problems that don't crash anything:\n- a lead with no first reply after 5 minutes\n- a Needs Review lead nobody handled in 4 hours\n- emails that failed, got stuck, or are overdue\n- the Message Sender not running\n\nEach problem is reported **once** (alerts table), not every 5 minutes.", [0, -1.3], 640, 260, 5);
  wf.add("Every 5 minutes", "n8n-nodes-base.scheduleTrigger", 1.2, { rule: { interval: [{ field: "minutes", minutesInterval: 5 }] } }, [0, 0]);
  N.settings(wf, [1, 0]);
  N.pg(wf, "Find new problems", sqlWatchdog(), [2, 0]);
  N.ifTrue(wf, "Any?", "={{ !!$json.alert_key }}", [3, 0]);
  N.code(wf, "Write one message", `
const rows = $input.all().map((i) => i.json).filter((r) => r.alert_key);
const icon = (l) => (l === 'error' ? '🚨' : '⚠️');
return [{ json: { text: '*Watchdog found ' + rows.length + ' new problem(s)*\\n' + rows.map((r) => icon(r.level) + ' *' + r.title + '*: ' + r.details).join('\\n') } }];`, [4, 0]);
  alertPair(wf, "Alert: watchdog", "={{ $json.text }}", [5, 0]);
  wf.chain("Every 5 minutes", "Load settings", "Find new problems", "Any?");
  wf.link("Any?", "Write one message", 0);
  wf.link("Write one message", "Alert: watchdog");
  return wf;
}

// =====================================================================
// 0. Test lead sender (simulated Meta / website / referral, plus duplicates)
// =====================================================================
function testSender() {
  const wf = new WF("S2L-0 Test Lead Sender");
  wf.sticky("## 0. Send test leads (no ad account needed)\nClick **Execute workflow**. It posts made-up leads to workflow 1:\n- 1 Meta lead (shaped like a real Meta lead-ads webhook)\n- 1 website lead, 1 referral lead\n- 1 Meta lead that should NOT qualify, 1 that needs review\n- the **same** website lead 3 times (only one is processed)\n\nSet your webhook address in the first Code node.", [0, -1.4], 620, 280, 4);
  wf.add("Click to send test leads", "n8n-nodes-base.manualTrigger", 1, {}, [0, 0]);
  N.code(wf, "Make test leads", code(["samples"], `
// Your n8n production webhook address for workflow 1 (activate workflow 1 first):
const WEBHOOK_URL = 'https://n8ndemo.remotelyx.com/webhook/aa-s2l-lead';
const run = Date.now().toString(36);
const dup = websiteLead(run + 'dup');
const list = [
  ['Meta, qualified', metaLead(run + 'm1')],
  ['Website, qualified', websiteLead(run + 'w1')],
  ['Referral, qualified', referralLead(run + 'r1')],
  ['Meta, not qualified', metaLead(run + 'm2', 'not_qualified')],
  ['Meta, needs review', metaLead(run + 'm3', 'review')],
  ['Website duplicate, copy 1', dup], ['Website duplicate, copy 2', dup], ['Website duplicate, copy 3', dup],
];
return list.map(([label, payload]) => ({ json: { label, url: WEBHOOK_URL, payload } }));`), [1, 0]);
  wf.add("Post to lead webhook", "n8n-nodes-base.httpRequest", 4.2, {
    method: "POST", url: "={{ $json.url }}", authentication: "genericCredentialType", genericAuthType: "httpHeaderAuth",
    sendBody: true, specifyBody: "json", jsonBody: "={{ JSON.stringify($json.payload) }}",
    options: { batching: { batch: { batchSize: 1, batchInterval: 300 } }, response: { response: { neverError: true } } },
  }, [2, 0], { credentials: CRED.secret });
  N.code(wf, "Show results", `
return $input.all().map((i, n) => ({ json: { test: $('Make test leads').all()[n].json.label, answer: i.json } }));`, [3, 0]);
  wf.chain("Click to send test leads", "Make test leads", "Post to lead webhook", "Show results");
  return wf;
}

// ---------- write ----------
fs.mkdirSync(OUT, { recursive: true });
const all = [testSender(), leadIntake(), bookingEvents(), sender(), human(), errors(), watchdog()];
for (const wf of all) {
  const j = wf.toJSON();
  const file = path.join(OUT, wf.name.replace(/[^A-Za-z0-9-]+/g, "-").replace(/-+$/, "") + ".json");
  fs.writeFileSync(file, JSON.stringify(j, null, 2));
  console.log(`${path.relative(ROOT, file)}  (${j.nodes.length} nodes)`);
}
