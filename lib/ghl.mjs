// GoHighLevel helpers used inside the workflows.

import { splitName } from "./util.mjs";

export const SOURCE_NAMES = { meta: "AA Meta Ads", website: "AA Website", referral: "AA Referral" };

// Find the pipeline and stage ids by name, so nothing breaks if ids change.
export function pickStage(pipelinesResponse, pipelineName, stageName) {
  const norm = (s) => String(s || "").trim().toLowerCase();
  const pipelines = (pipelinesResponse && pipelinesResponse.pipelines) || [];
  const p = pipelines.find((x) => norm(x.name) === norm(pipelineName));
  if (!p) throw new Error(`GoHighLevel pipeline "${pipelineName}" not found. Create it (see README, GoHighLevel setup) or fix the ghl_pipeline_name setting.`);
  const st = (p.stages || []).find((x) => norm(x.name) === norm(stageName));
  if (!st) throw new Error(`Stage "${stageName}" not found in pipeline "${pipelineName}". It has: ${(p.stages || []).map((x) => x.name).join(", ")}.`);
  return { pipelineId: p.id, stageId: st.id };
}

const slug = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

export function contactBody(lead, decision, locationId) {
  const { first, last } = splitName(lead.full_name);
  const body = {
    locationId,
    email: lead.email,
    firstName: first || undefined,
    lastName: last || undefined,
    name: lead.full_name || undefined,
    phone: lead.phone || undefined,
    companyName: lead.company || undefined,
    website: lead.website || undefined,
    source: SOURCE_NAMES[lead.source],
    tags: ["AA-s2l", `AA-src-${lead.source}`, `AA-${slug(decision.qualification)}`],
  };
  for (const k of Object.keys(body)) if (body[k] === undefined) delete body[k];
  return body;
}

export function opportunityBody({ pipelineId, stageId }, lead, contactId, locationId) {
  return {
    pipelineId, locationId, contactId, pipelineStageId: stageId, status: "open",
    name: `${lead.full_name || lead.email} - ${SOURCE_NAMES[lead.source].replace("AA ", "")}`,
  };
}
