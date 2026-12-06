-- Run once in Supabase (SQL Editor) if you created the database before 5 Dec 2026.
-- Adds the two settings used instead of the GHL API (the sandbox token has no API scopes).
insert into settings (key, value, note) values
  ('ghl_webhook_secret', '', 'Shared secret the GHL booking webhook sends in its custom data (key "secret"). Empty = not checked.'),
  ('ghl_sync_url',       '', 'Inbound Webhook URL of the GHL workflow "AA-S2L Sync from n8n". Keep it private.')
on conflict (key) do nothing;

create or replace view app_settings as
select
  max(value) filter (where key = 'agency_name')        as agency_name,
  max(value) filter (where key = 'sender_name')        as sender_name,
  max(value) filter (where key = 'booking_url')        as booking_url,
  max(value) filter (where key = 'alert_email')        as alert_email,
  max(value) filter (where key = 'slack_channel')      as slack_channel,
  max(value) filter (where key = 'test_recipient')     as test_recipient,
  max(value) filter (where key = 'ghl_location_id')    as ghl_location_id,
  max(value) filter (where key = 'ghl_pipeline_name')  as ghl_pipeline_name,
  max(value) filter (where key = 'timezone')           as timezone,
  max(value) filter (where key = 'ghl_api_base')       as ghl_api_base,
  coalesce(max(value) filter (where key = 'first_reply_sla_minutes'), '5')::int as first_reply_sla_minutes,
  max(value) filter (where key = 'ghl_sync_url')       as ghl_sync_url,
  max(value) filter (where key = 'ghl_webhook_secret') as ghl_webhook_secret
from settings;
