-- Automations: one per keyword campaign.
CREATE TABLE automations (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  mode TEXT NOT NULL DEFAULT 'post',            -- 'post' (watch media_id) | 'next_post' (wait for next post)
  media_id TEXT,                                -- null while a next_post automation is waiting
  media_caption TEXT,
  media_permalink TEXT,
  keywords TEXT NOT NULL DEFAULT '[]',          -- JSON array of strings; [] = any comment
  reply_enabled INTEGER NOT NULL DEFAULT 1,
  replies TEXT NOT NULL DEFAULT '[]',           -- JSON array of public reply lines
  opening_enabled INTEGER NOT NULL DEFAULT 1,
  opening_text TEXT NOT NULL DEFAULT '',
  opening_button TEXT NOT NULL DEFAULT 'Send me the link',
  follow_check INTEGER NOT NULL DEFAULT 0,
  follow_text TEXT NOT NULL DEFAULT '',
  follow_button TEXT NOT NULL DEFAULT 'I''m following',
  link_text TEXT NOT NULL DEFAULT '',
  links TEXT NOT NULL DEFAULT '[]',             -- JSON array of {title,url}, 1-3
  nudge_minutes INTEGER NOT NULL DEFAULT 60,    -- 0 = off
  nudge_text TEXT NOT NULL DEFAULT '',
  dm_trigger INTEGER NOT NULL DEFAULT 1,        -- keyword sent as a DM also triggers
  activated_at INTEGER NOT NULL,                -- ms; comments before this are left alone
  connected_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX automations_media ON automations(media_id);

-- One row per comment / DM trigger seen on a watched post. trigger_key makes each one exactly-once.
CREATE TABLE runs (
  id TEXT PRIMARY KEY,
  trigger_key TEXT NOT NULL UNIQUE,             -- 'c:<comment_id>' or 'm:<message mid>'
  automation_id TEXT,
  source TEXT NOT NULL,                         -- 'comment' | 'dm'
  media_id TEXT,
  comment_id TEXT,
  ig_user_id TEXT,
  username TEXT,
  text TEXT,
  triggered_at INTEGER NOT NULL,                -- when the comment/DM was made (ms)
  matched INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,                         -- pending | sent | skipped | failed | queued
  stage TEXT NOT NULL DEFAULT 'new',            -- new | awaiting_tap | awaiting_follow | link_sent | done
  reason TEXT,                                  -- plain-words explanation
  reply_status TEXT,                            -- sent | off | failed | null
  reply_text TEXT,
  opening_sent_at INTEGER,
  tapped_at INTEGER,
  follow_asks INTEGER NOT NULL DEFAULT 0,
  link_sent_at INTEGER,
  clicked_at INTEGER,
  clicks INTEGER NOT NULL DEFAULT 0,
  nudge_due_at INTEGER,
  nudge_sent_at INTEGER,
  fallback_text INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  retry_at INTEGER,                             -- set while status = 'queued'
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX runs_automation ON runs(automation_id, created_at);
CREATE INDEX runs_retry ON runs(retry_at) WHERE retry_at IS NOT NULL;
CREATE INDEX runs_nudge ON runs(nudge_due_at) WHERE nudge_due_at IS NOT NULL AND nudge_sent_at IS NULL;
CREATE INDEX runs_user ON runs(ig_user_id);

-- People who messaged / tapped: tracks the 24-hour messaging window.
CREATE TABLE contacts (
  ig_user_id TEXT PRIMARY KEY,
  username TEXT,
  window_expires_at INTEGER,
  updated_at INTEGER NOT NULL
);

-- Webhook message/postback ids already handled (Meta retries). Pruned after 8 days.
CREATE TABLE seen (
  key TEXT PRIMARY KEY,
  at INTEGER NOT NULL
);

-- Private replies sent per hour (Instagram allows about 750/hour).
CREATE TABLE rate (
  hour INTEGER PRIMARY KEY,
  count INTEGER NOT NULL
);

-- Daily usage counters for the free-plan gauges.
CREATE TABLE usage_daily (
  day TEXT PRIMARY KEY,                         -- YYYY-MM-DD (UTC, the day Cloudflare resets)
  requests INTEGER NOT NULL DEFAULT 0,
  d1_writes INTEGER NOT NULL DEFAULT 0,
  ig_calls INTEGER NOT NULL DEFAULT 0,
  private_replies INTEGER NOT NULL DEFAULT 0
);

-- Small key/value store: account ids, refreshed token (encrypted), dry-run fixtures.
CREATE TABLE kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- Dry-run outbox: every message that would have been sent.
CREATE TABLE outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL,                           -- public_reply | private_reply | dm
  target TEXT NOT NULL,
  body TEXT NOT NULL
);
CREATE INDEX runs_pending ON runs(updated_at) WHERE status = 'pending';
