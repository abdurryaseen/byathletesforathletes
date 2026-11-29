import { Ctx } from "./ctx";
import { cleanKeywords } from "./match";
import { randomId } from "./crypto";
import { MINUTE, WINDOW_MARGIN_MS, WINDOW_MS } from "./env";

export interface Link {
  title: string;
  url: string;
}

export interface Automation {
  id: string;
  name: string;
  enabled: boolean;
  mode: "post" | "next_post";
  media_id: string | null;
  media_caption: string | null;
  media_permalink: string | null;
  keywords: string[];
  reply_enabled: boolean;
  replies: string[];
  opening_enabled: boolean;
  opening_text: string;
  opening_button: string;
  follow_check: boolean;
  follow_text: string;
  follow_button: string;
  link_text: string;
  links: Link[];
  nudge_minutes: number;
  nudge_text: string;
  dm_trigger: boolean;
  activated_at: number;
  connected_at: number | null;
  created_at: number;
  updated_at: number;
}

export const DEFAULTS = {
  replies: ["Sent you a DM 📩", "In your DMs 🙌", "Check your DMs ✨", "Just sent it over 📬"],
  opening_text: "Hey! Tap the button below and I'll send you the link 👇",
  opening_button: "Send me the link",
  follow_text: "Almost there! Follow me first, then tap the button and I'll send it right over 🙏",
  follow_button: "I'm following",
  link_text: "Here you go 👇",
  nudge_text: "Just making sure you saw this 👇",
  nudge_minutes: 60,
};

export const BUTTON_MAX = 20; // Instagram's button title limit
export const TEXT_MAX = 640; // button template text limit
const MAX_NUDGE = Math.floor((WINDOW_MS - WINDOW_MARGIN_MS) / MINUTE) - 1;

export function fromRow(r: any): Automation {
  return {
    ...r,
    enabled: !!r.enabled,
    keywords: JSON.parse(r.keywords || "[]"),
    reply_enabled: !!r.reply_enabled,
    replies: JSON.parse(r.replies || "[]"),
    opening_enabled: !!r.opening_enabled,
    follow_check: !!r.follow_check,
    links: JSON.parse(r.links || "[]"),
    dm_trigger: !!r.dm_trigger,
  };
}

export class ValidationError extends Error {}

function str(v: unknown, field: string, max: number, fallback: string): string {
  if (v === undefined || v === null) return fallback;
  const s = String(v).trim();
  if (s.length > max) throw new ValidationError(`${field} is ${s.length} characters; the limit is ${max}.`);
  return s;
}

function charLen(s: string) {
  return [...s].length;
}

function buttonTitle(v: unknown, field: string, fallback: string): string {
  const s = v === undefined || v === null ? fallback : String(v).trim();
  if (!s) throw new ValidationError(`${field} can't be empty.`);
  if (charLen(s) > BUTTON_MAX) throw new ValidationError(`${field} "${s}" is ${charLen(s)} characters; Instagram allows ${BUTTON_MAX}.`);
  return s;
}

export function parseLinks(v: unknown): Link[] {
  const arr = Array.isArray(v) ? v : [];
  if (arr.length < 1 || arr.length > 3) throw new ValidationError("Add one to three links.");
  return arr.map((l: any, i: number) => {
    const title = buttonTitle(l?.title, `Link ${i + 1} button text`, "");
    let url: URL;
    try {
      url = new URL(String(l?.url || "").trim());
    } catch {
      throw new ValidationError(`Link ${i + 1} URL isn't a valid URL.`);
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") throw new ValidationError(`Link ${i + 1} must start with https://`);
    return { title, url: url.toString() };
  });
}

/** Validate input from the dashboard or CLI. `prev` is the existing automation when editing. */
export function validate(input: any, prev?: Automation): Omit<Automation, "id" | "activated_at" | "connected_at" | "created_at" | "updated_at"> {
  const p: any = prev ?? {};
  const pick = (k: string, d: unknown) => (input[k] !== undefined ? input[k] : p[k] !== undefined ? p[k] : d);
  const mode = pick("mode", "post");
  if (mode !== "post" && mode !== "next_post") throw new ValidationError("mode must be 'post' or 'next_post'.");
  const media_id = mode === "post" ? (pick("media_id", null) as string | null) : prev?.mode === "next_post" ? (p.media_id ?? null) : null;
  if (mode === "post" && !media_id) throw new ValidationError("Pick the post to watch (or choose 'Next post').");
  const replies = (pick("replies", DEFAULTS.replies) as unknown[]).map((r) => String(r).trim()).filter(Boolean);
  const reply_enabled = !!pick("reply_enabled", true);
  if (reply_enabled && !replies.length) throw new ValidationError("Add at least one public reply line, or switch public replies off.");
  for (const r of replies) if (r.length > 300) throw new ValidationError("Public reply lines must be under 300 characters.");
  const nudge = Number(pick("nudge_minutes", DEFAULTS.nudge_minutes));
  if (!Number.isInteger(nudge) || nudge < 0 || nudge > MAX_NUDGE)
    throw new ValidationError(`Nudge must be 0 (off) to ${MAX_NUDGE} minutes (it has to land inside the 24-hour window).`);
  const keywords = cleanKeywords(pick("keywords", []));
  const name = str(pick("name", ""), "Name", 80, "") || (keywords.length ? keywords.join(", ") : "Any comment");
  return {
    name,
    enabled: !!pick("enabled", true),
    mode,
    media_id,
    media_caption: (pick("media_caption", null) as string | null) ?? null,
    media_permalink: (pick("media_permalink", null) as string | null) ?? null,
    keywords,
    reply_enabled,
    replies,
    opening_enabled: !!pick("opening_enabled", true),
    opening_text: str(pick("opening_text", DEFAULTS.opening_text), "Opening message", TEXT_MAX, DEFAULTS.opening_text) || DEFAULTS.opening_text,
    opening_button: buttonTitle(pick("opening_button", DEFAULTS.opening_button), "Opening button", DEFAULTS.opening_button),
    follow_check: !!pick("follow_check", false),
    follow_text: str(pick("follow_text", DEFAULTS.follow_text), "Follow message", TEXT_MAX, DEFAULTS.follow_text) || DEFAULTS.follow_text,
    follow_button: buttonTitle(pick("follow_button", DEFAULTS.follow_button), "Follow button", DEFAULTS.follow_button),
    link_text: str(pick("link_text", DEFAULTS.link_text), "Link message", TEXT_MAX, DEFAULTS.link_text) || DEFAULTS.link_text,
    links: parseLinks(pick("links", [])),
    nudge_minutes: nudge,
    nudge_text: str(pick("nudge_text", DEFAULTS.nudge_text), "Nudge message", TEXT_MAX, DEFAULTS.nudge_text) || DEFAULTS.nudge_text,
    dm_trigger: !!pick("dm_trigger", true),
  };
}

const COLS = [
  "name", "enabled", "mode", "media_id", "media_caption", "media_permalink", "keywords", "reply_enabled", "replies",
  "opening_enabled", "opening_text", "opening_button", "follow_check", "follow_text", "follow_button", "link_text",
  "links", "nudge_minutes", "nudge_text", "dm_trigger",
] as const;

function toDb(v: unknown) {
  if (typeof v === "boolean") return v ? 1 : 0;
  if (Array.isArray(v)) return JSON.stringify(v);
  return v ?? null;
}

export async function createAutomation(ctx: Ctx, input: any): Promise<Automation> {
  const a = validate(input);
  const now = ctx.now();
  const id = randomId("a_");
  await ctx.run(
    `INSERT INTO automations(id,${COLS.join(",")},activated_at,connected_at,created_at,updated_at)
     VALUES(?,${COLS.map(() => "?").join(",")},?,?,?,?)`,
    id,
    ...COLS.map((c) => toDb((a as any)[c])),
    now,
    a.media_id ? now : null,
    now,
    now,
  );
  return (await getAutomation(ctx, id))!;
}

export async function updateAutomation(ctx: Ctx, id: string, input: any): Promise<Automation | null> {
  const prev = await getAutomation(ctx, id);
  if (!prev) return null;
  const a = validate(input, prev);
  const now = ctx.now();
  // Switching on (or re-targeting) resets the start line: older comments are left alone.
  const reactivate = (a.enabled && !prev.enabled) || a.media_id !== prev.media_id || a.mode !== prev.mode;
  await ctx.run(
    `UPDATE automations SET ${COLS.map((c) => `${c}=?`).join(",")}, activated_at=?, connected_at=?, updated_at=? WHERE id=?`,
    ...COLS.map((c) => toDb((a as any)[c])),
    reactivate ? now : prev.activated_at,
    a.media_id !== prev.media_id ? (a.media_id ? now : null) : prev.connected_at,
    now,
    id,
  );
  return getAutomation(ctx, id);
}

export async function getAutomation(ctx: Ctx, id: string): Promise<Automation | null> {
  const r = await ctx.first("SELECT * FROM automations WHERE id=?", id);
  return r ? fromRow(r) : null;
}

export async function listAutomations(ctx: Ctx): Promise<Automation[]> {
  return (await ctx.all("SELECT * FROM automations ORDER BY created_at DESC")).map(fromRow);
}
