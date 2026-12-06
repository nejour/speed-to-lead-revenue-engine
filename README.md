# Speed-to-Lead Revenue Engine (AA-)

Live dashboard: `https://<your-project>.vercel.app` (fill in after deploying, see `Steps/Project-2-Step-by-Step-Guide.md`)
Website form: `/apply` · Referral form: `/refer` · n8n workflows: `n8n/*.json`

## How it works

```
Meta ads (simulated) ─┐
Website form /apply ──┼─► n8n 1 Lead Intake ─► AI qualifies ─► outbox ─► n8n 3 Message Sender ─► Gmail
Referral form /refer ─┘        │                                ▲              (every minute)
                               └─► GoHighLevel contact + deal    │
GHL calendar ─► GHL workflow ─► n8n 2 Booking Events ────────────┘ (cancels old emails, queues new ones, moves stage)
Lead replies / team replies / GHL tag ─► n8n 4 Human Reply Stop ─► pauses the lead, cancels everything pending
Any crash ─► n8n 5 Error Alerts (Slack, email if Slack is down) · n8n 6 Watchdog every 5 min (slow replies, failed or stuck emails, sender down)
Supabase (Postgres) holds leads, events, appointments, the outbox and alerts ─► Vercel dashboard (by source, never blended)
```

1. A lead arrives (Meta webhook shape, website form or referral form) tagged with its source. The webhook answers in about a second: accepted / duplicate ignored / rejected.
2. OpenAI (gpt-5-mini) returns Qualified / Not Qualified / Needs Review, a 0-100 score and a one-line reason. Code checks the answer before it is used.
3. Qualified leads get the booking link (GHL calendar), plus 2 nudges if they don't book. Not Qualified leads get a polite reply. Needs Review leads get a "we'll reply personally" email and the team is pinged in Slack.
4. GHL calendar changes come back through a GHL workflow. n8n reads the real appointment from the GHL API, compares it with what it stored, and moves the deal: Call Booked, Call Rescheduled, Call Cancelled, No-Show or Showed.
5. Every email sits in an outbox table first. The sender checks again just before sending, so a reschedule, cancel or human takeover always wins.

## The real work: how each hard case is handled

| Case | How |
|---|---|
| Same event arrives 3 times | Every event gets a key (Meta lead id, form submission id, or a content hash; for bookings: appointment + status + time + GHL "updated" stamp). The `events` table has a unique key, so only the first copy is processed. Every email also has a unique key (`lead:<id>:booking_link`, `appt:<id>:v2:reminder_1h`), so even two different events can't send the same email twice. Tested with 3 copies sent at the same moment. |
| Reschedule / cancel kills old reminders | On every booking change, all pending emails of that lead are cancelled and the new ones are queued, in one database statement. Reminders carry the appointment version; the sender cancels any reminder whose version is no longer current. |
| A human reply stops all automation | Lead replies (Gmail inbox, matched by thread), team replies from the same Gmail (our own automatic emails are recognised and ignored), or the `AA-human-takeover` tag in GHL. The lead is paused, every pending email is cancelled, the sender re-checks before each send, GHL gets the tag and Slack is told. Out-of-office replies don't count. Removing the tag resumes. |
| Every failure alerts you | Crashes run the Error Alerts workflow (Slack, then email if Slack fails). Bad lead data, AI failures, forged or unknown bookings and failed emails alert from inside the flow. The Watchdog catches silent problems: no first reply after 5 minutes, Needs Review untouched for 4 hours, failed, stuck or overdue emails, and the sender not running. Each problem is reported once. |

## Decisions (one line each)

Architecture
- n8n is the brain and GHL is the CRM and calendar, because the brief asks for n8n workflows and the deal stages must live in GHL.
- Supabase Postgres stores the state, because dedupe and "cancel the old reminders" need unique keys and transactions that GHL tags can't give.
- One outbox table plus a sender that runs every minute, instead of n8n "Wait" nodes, because a waiting execution can't be cancelled when someone reschedules or replies.
- The first reply also goes through the outbox, because one sending path means one place for dedupe, pause checks and retries; it still lands in about 10 seconds.
- Code nodes contain the exact functions from `lib/`, pasted in by `scripts/build-workflows.mjs`, so the 35 tests check the same code n8n runs.
- All SQL values pass through one escaping function, so a name like `O'Brien'); drop table` is stored as text (tested).

Sources
- Meta leads are simulated with the real Meta lead-ads webhook shape, with the answers included as if the "get lead" call had run, because there's no ad account.
- The website and referral forms post to a Vercel function that adds the source and the n8n secret, so the browser can't fake "meta" or see the secret.
- The intake webhook requires a secret header; GHL webhooks are verified by reading the appointment back from the GHL API, because GHL's webhook action can't add headers.
- One lead per email and the first source wins, so a person who comes back through another form isn't counted twice or emailed again.

Qualification
- Ideal client: B2B company, 11-500 staff, $3,000+/month marketing budget, a decision-maker, wants pipeline or sales meetings (full rules in `lib/qualify.mjs`).
- Score bands are fixed (70+ Qualified, 40-69 Needs Review, under 40 Not Qualified); if the AI's label and score disagree, a person reviews it.
- If the AI says Qualified but the form says "Under $1,500", the lead goes to Needs Review, because the form answer is a fact and AI text can be manipulated.
- If the AI is down or answers badly, the lead becomes Needs Review, gets a holding reply and you get an alert, so no lead waits.
- "Use Responses API" is off on the OpenAI node, because with it on, n8n's structured parser fails (found by running the workflow).

Messages and timing
- Channel: email through Gmail, because the rules provide it for free and replies come back to the same inbox, which makes reply detection reliable.
- While testing, every email goes to the `test_recipient` setting and the subject shows the real lead, so only you get messages.
- Qualified: booking link now, nudges after 1 and 3 days. Booked: confirmation, reminders 24 h and 1 h before. Cancelled: re-book link now and after 2 days. No-show: re-book emails after 10 minutes, 1 day and 3 days.
- Reminders that would land in the past, or within 10 minutes of the call, are skipped.
- Failed sends retry after 2 and 4 minutes, then stop and alert, because retrying forever spams the lead when Gmail recovers.
- An email stuck in "sending" is alerted, not resent, because Gmail may already have delivered it.

Pipeline (GHL "AA-Speed to Lead")
- Stages: Needs Review, Not Qualified, Qualified - Link Sent, Call Booked, Call Rescheduled, Call Cancelled, No-Show, Showed.
- Stage ids are looked up by name on each run, so recreating a stage doesn't break anything.
- No-show and showed come from the rep changing the appointment status in GHL, because only the closer knows if the person turned up.
- After a human takes over, bookings still move the stage (so the dashboard stays right) but send no email.

Dashboard
- Hosted on Vercel and reads Supabase through a server function, so the database key never reaches the browser and only totals are sent.
- The first line answers the owner's question: which source has the cheapest booked call, with the other two next to it.
- A warning appears when the cheapest-per-lead source isn't the cheapest-per-booked-call one, because cost per lead is the number that misleads.
- Leads are followed as a group: leads who opted in during the period, with their bookings and shows counted even if those happened later.
- No-show rate = no-shows ÷ calls whose time has passed; upcoming and cancelled calls are left out.
- Ad spend comes from a sheet (Google Sheet published as CSV, or `data/ad-spend.csv`), so the owner updates spend without touching code.
- The spend sheet is realistic: Meta daily spend (lower at weekends), Google Search ads plus a monthly SEO retainer for the website, and monthly partner fees plus referral bonuses.
- 315 made-up sample leads (Sep-Nov 2026, `origin = 'seed'`) give realistic numbers; the footer says so and `supabase/remove-seed.sql` deletes them.
- Colours: one fixed colour per source (blue Meta, orange Website, green Referrals), checked for colour-blind safety, with values written next to every bar.
- A status line shows if the automation is running, how many emails are waiting or failed, and alerts in the last 24 h.

## Tested

- `npm test`: 35 checks. Logic: sources, dedupe keys, AI answer checks, timings, booking transitions, human replies, costs. Database: the real schema on Postgres, walking leads through every case above.
- All 7 workflows were imported into n8n 1.123 and run end to end against a real Postgres, with stand-ins for GHL, OpenAI, Gmail and Slack:
  - 3 parallel copies → 1 processed
  - book → reschedule → cancel → re-book → no-show, each with the right stage and emails
  - a forged booking rejected
  - our own email and an out-of-office ignored
  - lead reply and team reply both pause the lead
  - Gmail failing 3 times → one alert
  - the watchdog flags a slow lead

## Known limits
- If n8n itself is down, nothing inside n8n can alert. Add a free uptime monitor (e.g. UptimeRobot) on the dashboard's status, or on any n8n webhook.
- In production, Meta needs one extra HTTP node to fetch the lead's answers from the Graph API using `leadgen_id`.

## Files
- `n8n/` the 7 workflows to import · `supabase/` schema, sample data, removal script · `data/ad-spend.csv` the ad spend sheet
- `api/` Vercel functions · `index.html` dashboard · `optin.html` website and referral forms
- `lib/` the logic used in n8n and the dashboard · `tests/` · `scripts/` (build workflows, sample data, test senders, local preview)
- `Steps/Project-2-Step-by-Step-Guide.md` setup, test and Loom script
