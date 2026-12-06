// Made-up test leads (no real people). Emails use example.com, which can never
// receive mail. While testing, the "test_recipient" setting sends every email to
// your own inbox instead.

const PROFILES = {
  qualified: {
    full_name: "Dana Whitfield", company: "Ledgerline Software", website: "ledgerline.example.com",
    job_title: "Head of Marketing", company_size: "51-200", monthly_budget: "$3,000-$10,000",
    message: "We sell accounting software to mid-size firms and need more demo calls from paid ads.",
  },
  not_qualified: {
    full_name: "Rico Salas", company: "Rico's Taco Truck", website: "",
    job_title: "Owner", company_size: "1-10", monthly_budget: "Under $1,500",
    message: "Want more people to come to my food truck on weekends.",
  },
  review: {
    full_name: "Priya Menon", company: "Atlas Freight Systems", website: "atlasfreight.example.com",
    job_title: "Operations Manager", company_size: "201-500", monthly_budget: "Not sure",
    message: "Exploring options for B2B lead generation, budget not decided yet.",
  },
};

function emailFor(name, tag) {
  return `${name.toLowerCase().replace(/[^a-z]+/g, ".")}+${tag}@example.com`;
}

export function websiteLead(tag = Date.now().toString(36), profile = "qualified") {
  const p = PROFILES[profile];
  return {
    source: "website",
    submission_id: `web-${tag}`,
    submitted_at: new Date().toISOString(),
    ...p,
    email: emailFor(p.full_name, tag),
    phone: "+12015550123",
    form_name: "Apply for a strategy call",
  };
}

export function referralLead(tag = Date.now().toString(36), profile = "qualified") {
  const p = { ...PROFILES[profile], full_name: profile === "qualified" ? "Marcus Okafor" : PROFILES[profile].full_name, company: profile === "qualified" ? "Brightpath IT Services" : PROFILES[profile].company };
  return {
    source: "referral",
    submission_id: `ref-${tag}`,
    submitted_at: new Date().toISOString(),
    ...p,
    email: emailFor(p.full_name, tag),
    phone: "+12015550145",
    referred_by: "Helen Cho (partner, Cho Advisory)",
  };
}

// Shaped like a real Meta lead-ads webhook, with the answers (field_data)
// already filled in, as if the "get lead details" call had run.
export function metaLead(tag = Date.now().toString(36), profile = "qualified") {
  const p = { ...PROFILES[profile], full_name: profile === "qualified" ? "Sofia Lindqvist" : PROFILES[profile].full_name };
  const now = Math.floor(Date.now() / 1000);
  return {
    object: "page",
    entry: [{
      id: "100000000000001",
      time: now,
      changes: [{
        field: "leadgen",
        value: {
          leadgen_id: `meta-${tag}`,
          form_id: "880000000000001",
          page_id: "100000000000001",
          ad_id: "120000000000001",
          campaign_name: "AA - B2B Demo Calls - Nov",
          created_time: now,
          field_data: [
            { name: "full_name", values: [p.full_name] },
            { name: "email", values: [emailFor(p.full_name, tag)] },
            { name: "phone_number", values: ["+12015550177"] },
            { name: "company_name", values: [p.company] },
            { name: "job_title", values: [p.job_title] },
            { name: "company_size", values: [p.company_size] },
            { name: "monthly_marketing_budget", values: [p.monthly_budget] },
            { name: "what_do_you_need_help_with", values: [p.message] },
          ],
        },
      }],
    }],
  };
}
