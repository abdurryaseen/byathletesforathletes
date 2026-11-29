export interface Env {
  DB: D1Database;
  // Secrets (wrangler secret put …). Never logged, never returned by the API.
  IG_TOKEN?: string;
  APP_SECRET?: string;
  DASHBOARD_PASSWORD?: string;
  CF_API_TOKEN?: string; // optional, read-only analytics token for exact CPU/request numbers
  // Plain vars (wrangler.toml [vars])
  VERIFY_TOKEN?: string;
  DMS_DRY_RUN?: string;
  GRAPH_VERSION?: string;
  IG_API?: string; // "unified" (default, new Meta apps) or "instagram" (Instagram Login, older apps)
  IG_ACCOUNT_ID?: string; // optional: which shared Instagram account to use
  PRIVATE_REPLY_HOURLY_LIMIT?: string;
  OWNER_NAME?: string;
  OWNER_CONTACT?: string;
  PUBLIC_URL?: string;
  CF_ACCOUNT_ID?: string;
  CF_D1_DATABASE_ID?: string;
}

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;
export const WINDOW_MS = DAY; // 24-hour messaging window
export const WINDOW_MARGIN_MS = 10 * MINUTE; // stop 10 minutes before the cut-off
export const PRIVATE_REPLY_MAX_AGE_MS = 7 * DAY;
