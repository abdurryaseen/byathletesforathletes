import { Ctx } from "./ctx";
import { IG, buttonMessage, classify, plainError, type Button, type IgResult, type Message } from "./ig";
import { fromRow, getAutomation, type Automation } from "./automations";
import { matchKeyword } from "./match";
import { randomId, signLink } from "./crypto";
import { HOUR, MINUTE, PRIVATE_REPLY_MAX_AGE_MS, WINDOW_MARGIN_MS, WINDOW_MS } from "./env";

export interface Run {
  id: string;
  trigger_key: string;
  automation_id: string | null;
  source: "comment" | "dm";
  media_id: string | null;
  comment_id: string | null;
  ig_user_id: string | null;
  username: string | null;
  text: string | null;
  triggered_at: number;
  matched: number;
  status: "pending" | "sent" | "skipped" | "failed" | "queued";
  stage: "new" | "awaiting_tap" | "awaiting_follow" | "tapped" | "link_sent";
  reason: string | null;
  reply_status: string | null;
  reply_text: string | null;
  opening_sent_at: number | null;
  tapped_at: number | null;
  follow_asks: number;
  link_sent_at: number | null;
  clicked_at: number | null;
  clicks: number;
  nudge_due_at: number | null;
  nudge_sent_at: number | null;
  fallback_text: number;
  attempts: number;
  retry_at: number | null;
  created_at: number;
  updated_at: number;
}

// ---------------------------------------------------------------- helpers

export function parseIgTime(t: string | number | undefined, fallback: number): number {
  if (t === undefined || t === null || t === "") return fallback;
  if (typeof t === "number") return t < 1e12 ? t * 1000 : t;
  const ms = Date.parse(String(t).replace(/([+-]\d\d)(\d\d)$/, "$1:$2"));
  return Number.isFinite(ms) ? ms : fallback;
}

async function patchRun(ctx: Ctx, id: string, patch: Partial<Run>) {
  const keys = Object.keys(patch);
  if (!keys.length) return;
  await ctx.run(
    `UPDATE runs SET ${keys.map((k) => `${k}=?`).join(",")}, updated_at=? WHERE id=?`,
    ...keys.map((k) => (patch as any)[k] ?? null),
    ctx.now(),
    id,
  );
  Object.assign(patch, { updated_at: ctx.now() });
}

/** INSERT OR IGNORE on the unique trigger key: returns null when this comment/DM was already handled. */
async function insertRun(ctx: Ctx, r: Partial<Run> & { trigger_key: string; source: Run["source"]; status: Run["status"] }): Promise<Run | null> {
  const now = ctx.now();
  const row: Run = {
    id: randomId("r_"),
    automation_id: null,
    media_id: null,
    comment_id: null,
    ig_user_id: null,
    username: null,
    text: null,
    triggered_at: now,
    matched: 0,
    stage: "new",
    reason: null,
    reply_status: null,
    reply_text: null,
    opening_sent_at: null,
    tapped_at: null,
    follow_asks: 0,
    link_sent_at: null,
    clicked_at: null,
    clicks: 0,
    nudge_due_at: null,
    nudge_sent_at: null,
    fallback_text: 0,
    attempts: 0,
    retry_at: null,
    created_at: now,
    updated_at: now,
    ...r,
  } as Run;
  const keys = Object.keys(row);
  const res = await ctx.run(
    `INSERT OR IGNORE INTO runs(${keys.join(",")}) VALUES(${keys.map(() => "?").join(",")})`,
    ...keys.map((k) => (row as any)[k]),
  );
  return (res.meta?.changes ?? 0) > 0 ? row : null;
}

export async function getRun(ctx: Ctx, id: string): Promise<Run | null> {
  return ctx.first<Run>("SELECT * FROM runs WHERE id=?", id);
}

function originFor(ctx: Ctx): string {
  return (ctx.env.PUBLIC_URL || ctx.origin || "").replace(/\/+$/, "");
}

async function linkButtons(ctx: Ctx, run: Run, auto: Automation): Promise<Button[]> {
  const origin = originFor(ctx);
  return Promise.all(
    auto.links.map(async (l, i) => ({
      type: "web_url" as const,
      title: l.title,
      url: `${origin}/go/${await signLink(ctx.env.APP_SECRET!, { r: run.id, i, u: l.url })}`,
    })),
  );
}

async function linkLines(ctx: Ctx, run: Run, auto: Automation): Promise<string> {
  const b = await linkButtons(ctx, run, auto);
  return b.map((x) => `${x.title}: ${(x as any).url}`).join("\n");
}

function pick<T>(arr: T[]): T {
  return arr[Math.floor(Math.random() * arr.length)];
}

function clockTime(ms: number) {
  return new Date(ms).toISOString().slice(11, 16) + " UTC";
}

/** Atomically take one of this hour's private-reply slots (Instagram allows ~750/hour). */
async function takeSlot(ctx: Ctx): Promise<boolean> {
  let limit = Number(ctx.env.PRIVATE_REPLY_HOURLY_LIMIT || 750);
  if (ctx.dry) {
    const v = await ctx.kvGet("dry:hourly_limit"); // lets the simulator exercise the queue
    if (v !== null) limit = Number(JSON.parse(v));
  }
  const hour = Math.floor(ctx.now() / HOUR);
  const r = await ctx.run(
    "INSERT INTO rate(hour,count) VALUES(?,1) ON CONFLICT(hour) DO UPDATE SET count=count+1 WHERE count < ?",
    hour,
    limit,
  );
  return (r.meta?.changes ?? 0) > 0;
}

async function openWindow(ctx: Ctx, userId: string, username?: string | null) {
  const now = ctx.now();
  await ctx.run(
    `INSERT INTO contacts(ig_user_id,username,window_expires_at,updated_at) VALUES(?,?,?,?)
     ON CONFLICT(ig_user_id) DO UPDATE SET window_expires_at=excluded.window_expires_at, updated_at=excluded.updated_at,
     username=COALESCE(excluded.username, contacts.username)`,
    userId,
    username ?? null,
    now + WINDOW_MS,
    now,
  );
}

async function windowOpen(ctx: Ctx, userId: string): Promise<boolean> {
  const c = await ctx.first<{ window_expires_at: number }>("SELECT window_expires_at FROM contacts WHERE ig_user_id=?", userId);
  return !!c && c.window_expires_at - WINDOW_MARGIN_MS > ctx.now();
}

const BACKOFF_MIN = [5, 10, 20, 40, 60, 120, 240];

/** Queue a retry for a temporary failure; give up (failed) after enough attempts. */
function retryPatch(ctx: Ctx, run: Run, why: string, kind: string): Partial<Run> {
  const attempts = run.attempts + 1;
  if (kind !== "rate_limit" && attempts > BACKOFF_MIN.length)
    return { status: "failed", attempts, retry_at: null, reason: `${why} — gave up after ${attempts} tries` };
  const delay = kind === "rate_limit" ? 15 : BACKOFF_MIN[attempts - 1];
  const at = ctx.now() + delay * MINUTE;
  return { status: "queued", attempts, retry_at: at, reason: `${why} — queued, retrying at ${clockTime(at)}` };
}

// ---------------------------------------------------------------- comments

export interface IncomingComment {
  commentId: string;
  mediaId: string;
  fromId?: string;
  username?: string;
  text: string;
  time: number; // ms
  accountId?: string; // entry.id
}

export async function isMe(ig: IG, fromId?: string, username?: string, accountId?: string): Promise<boolean> {
  if (fromId && accountId && fromId === accountId) return true;
  const me = await ig.me();
  if (!me) return false;
  return (!!fromId && (fromId === me.user_id || fromId === me.id)) || (!!username && username.toLowerCase() === me.username?.toLowerCase());
}

/** Automations watching this media, or a waiting "next post" automation that claims it now. */
async function automationsFor(ctx: Ctx, ig: IG, c: IncomingComment): Promise<Automation[]> {
  const rows = (await ctx.all("SELECT * FROM automations WHERE media_id=? ORDER BY created_at", c.mediaId)).map(fromRow);
  if (rows.length) return rows.filter((a) => a.enabled);

  // Nothing watches this post. A waiting "next post" automation may claim it on its first keyword
  // comment (trial reels don't always show up in the media list).
  const waiting = (
    await ctx.all("SELECT * FROM automations WHERE enabled=1 AND mode='next_post' AND media_id IS NULL ORDER BY created_at")
  ).map(fromRow);
  const candidates = waiting.filter((a) => c.time + 999 >= a.activated_at && matchKeyword(c.text, a.keywords));
  if (!candidates.length) return [];
  const media = await ig.media(c.mediaId);
  const published = media?.timestamp ? parseIgTime(media.timestamp, 0) : null;
  for (const a of candidates) {
    if (published !== null && published < a.activated_at) continue; // an older post — not "the next post"
    const r = await ctx.run(
      "UPDATE automations SET media_id=?, media_caption=?, media_permalink=?, connected_at=?, updated_at=? WHERE id=? AND media_id IS NULL",
      c.mediaId,
      media?.caption ?? null,
      media?.permalink ?? null,
      ctx.now(),
      ctx.now(),
      a.id,
    );
    if ((r.meta?.changes ?? 0) > 0) {
      console.log(`automation ${a.id} connected to media ${c.mediaId} via first keyword comment`);
      return [{ ...a, media_id: c.mediaId }];
    }
  }
  return [];
}

export async function handleComment(ctx: Ctx, ig: IG, c: IncomingComment): Promise<void> {
  if (!c.commentId || !c.mediaId) return;
  if (await isMe(ig, c.fromId, c.username, c.accountId)) return; // my own comments and replies

  const autos = await automationsFor(ctx, ig, c);
  if (!autos.length) return; // not a watched post

  const auto = autos.find((a) => matchKeyword(c.text, a.keywords)) ?? null;
  const base = {
    trigger_key: `c:${c.commentId}`,
    source: "comment" as const,
    media_id: c.mediaId,
    comment_id: c.commentId,
    ig_user_id: c.fromId ?? null,
    username: c.username ?? null,
    text: (c.text || "").slice(0, 500),
    triggered_at: c.time,
  };
  if (!auto) {
    await insertRun(ctx, { ...base, automation_id: autos[0].id, status: "skipped", reason: "No keyword in the comment" });
    return;
  }
  // Webhook times have 1-second precision, so allow up to a second of rounding.
  if (c.time + 999 < auto.activated_at) {
    await insertRun(ctx, { ...base, automation_id: auto.id, status: "skipped", reason: "Made before this automation was switched on — left alone" });
    return;
  }
  if (ctx.now() - c.time > PRIVATE_REPLY_MAX_AGE_MS) {
    await insertRun(ctx, { ...base, automation_id: auto.id, status: "skipped", reason: "Older than 7 days — Instagram no longer allows a private reply" });
    return;
  }
  const run = await insertRun(ctx, { ...base, automation_id: auto.id, matched: 1, status: "pending", reason: "Working on it" });
  if (!run) return; // already handled (Meta retry or catch-up overlap)
  await processInitial(ctx, ig, run, auto);
}

/** Public reply + the one private reply this comment allows. Safe to call again for a queued run. */
export async function processInitial(ctx: Ctx, ig: IG, run: Run, auto: Automation): Promise<void> {
  const patch: Partial<Run> = {};
  if (ctx.now() - run.triggered_at > PRIVATE_REPLY_MAX_AGE_MS) {
    await patchRun(ctx, run.id, { status: "failed", retry_at: null, reason: "Couldn't send within 7 days of the comment — Instagram's limit" });
    return;
  }

  // 1. Public reply (once).
  if (run.reply_status == null) {
    if (!auto.reply_enabled || !auto.replies.length) patch.reply_status = "off";
    else {
      const text = pick(auto.replies);
      const r = await ig.publicReply(run.comment_id!, text);
      patch.reply_status = r.ok ? "sent" : "failed";
      patch.reply_text = r.ok ? text : `${text} (failed: ${plainError(r.error)})`;
    }
  }

  // 2. Private reply: respect the hourly limit; over it, queue for the next hour.
  if (!(await takeSlot(ctx))) {
    const next = (Math.floor(ctx.now() / HOUR) + 1) * HOUR + Math.floor(Math.random() * 5 * MINUTE);
    await patchRun(ctx, run.id, { ...patch, status: "queued", retry_at: next, reason: `Hourly private-reply limit reached — queued until ${clockTime(next)}` });
    return;
  }

  const withButtons: Message = auto.opening_enabled
    ? buttonMessage(auto.opening_text, [{ type: "postback", title: auto.opening_button, payload: `TAP:${run.id}` }])
    : buttonMessage(auto.link_text, await linkButtons(ctx, run, auto));
  let r = await ig.privateReply(run.comment_id!, withButtons);
  const now = ctx.now();
  if (r.ok) {
    if (auto.opening_enabled)
      await patchRun(ctx, run.id, { ...patch, status: "sent", stage: "awaiting_tap", opening_sent_at: now, retry_at: null, reason: "Opening DM sent — waiting for them to tap" });
    else await patchRun(ctx, run.id, { ...patch, status: "sent", stage: "link_sent", link_sent_at: now, retry_at: null, reason: "Link DM sent (direct)" });
    return;
  }

  const kind = classify(r.error);
  if (kind === "rate_limit" || kind === "retry" || kind === "auth") {
    await patchRun(ctx, run.id, { ...patch, ...retryPatch(ctx, run, plainError(r.error), kind) });
    return;
  }

  // 3. The account can't take buttons in a private reply: plain text with the link in it.
  const text = `${auto.opening_enabled ? auto.opening_text : auto.link_text}\n\n${await linkLines(ctx, run, auto)}`.slice(0, 1000);
  r = await ig.privateReply(run.comment_id!, { text });
  if (r.ok) {
    await patchRun(ctx, run.id, {
      ...patch,
      status: "sent",
      stage: "link_sent",
      fallback_text: 1,
      opening_sent_at: auto.opening_enabled ? ctx.now() : null,
      link_sent_at: ctx.now(),
      retry_at: null,
      reason: "Sent as plain text with the link — this account couldn't receive buttons",
    });
    return;
  }
  const k2 = classify(r.error);
  if (k2 === "rate_limit" || k2 === "retry" || k2 === "auth") await patchRun(ctx, run.id, { ...patch, ...retryPatch(ctx, run, plainError(r.error), k2) });
  else await patchRun(ctx, run.id, { ...patch, status: "failed", retry_at: null, reason: plainError(r.error) });
}

// ---------------------------------------------------------------- the link step (needs the 24h window)

async function sendLink(ctx: Ctx, ig: IG, run: Run, auto: Automation, note = ""): Promise<IgResult> {
  let r = await ig.sendDM(run.ig_user_id!, buttonMessage(auto.link_text, await linkButtons(ctx, run, auto)));
  let fallback = false;
  if (!r.ok && classify(r.error) === "permanent") {
    r = await ig.sendDM(run.ig_user_id!, { text: `${auto.link_text}\n\n${await linkLines(ctx, run, auto)}`.slice(0, 1000) });
    fallback = r.ok;
  }
  if (r.ok) {
    const now = ctx.now();
    await patchRun(ctx, run.id, {
      status: "sent",
      stage: "link_sent",
      link_sent_at: now,
      retry_at: null,
      fallback_text: fallback ? 1 : run.fallback_text,
      nudge_due_at: auto.nudge_minutes > 0 && !run.clicked_at ? now + auto.nudge_minutes * MINUTE : null,
      reason: `Link sent${fallback ? " as plain text" : ""}${note}`,
    });
  }
  return r;
}

/** After a tap (or a keyword DM): follow check if switched on, then the link. */
export async function deliverLink(ctx: Ctx, ig: IG, run: Run, auto: Automation): Promise<void> {
  if (!run.ig_user_id) return;
  if (!(await windowOpen(ctx, run.ig_user_id))) {
    await patchRun(ctx, run.id, { status: "failed", retry_at: null, reason: "The 24-hour messaging window closed before the link could be sent" });
    return;
  }
  let note = "";
  if (auto.follow_check) {
    if (run.follow_asks < 2) {
      const follows = await ig.followsMe(run.ig_user_id);
      if (follows === false) {
        const r = await ig.sendDM(
          run.ig_user_id,
          buttonMessage(auto.follow_text, [{ type: "postback", title: auto.follow_button, payload: `FOL:${run.id}` }]),
        );
        if (r.ok) {
          const asks = run.follow_asks + 1;
          await patchRun(ctx, run.id, { status: "sent", stage: "awaiting_follow", follow_asks: asks, retry_at: null, reason: `Asked them to follow first (ask ${asks} of 2)` });
        } else await failDm(ctx, run, r);
        return;
      }
      if (follows === null) note = " (couldn't check the follow — sent anyway)";
      else if (run.follow_asks > 0) note = " (follow confirmed)";
    } else note = " (asked twice — sent anyway, Instagram can lag behind a new follow)";
  }
  const r = await sendLink(ctx, ig, run, auto, note);
  if (!r.ok) await failDm(ctx, run, r);
}

async function failDm(ctx: Ctx, run: Run, r: IgResult) {
  const kind = classify(r.error);
  if (kind === "window_closed") await patchRun(ctx, run.id, { status: "failed", retry_at: null, reason: plainError(r.error) });
  else if (kind === "permanent") await patchRun(ctx, run.id, { status: "failed", retry_at: null, reason: plainError(r.error) });
  else await patchRun(ctx, run.id, { stage: "tapped", ...retryPatch(ctx, run, plainError(r.error), kind) });
}

// ---------------------------------------------------------------- messages & taps

export interface IncomingMessage {
  mid: string;
  senderId: string;
  text?: string;
  time: number;
}

export async function handleMessage(ctx: Ctx, ig: IG, m: IncomingMessage): Promise<void> {
  if (!m.senderId) return;
  await openWindow(ctx, m.senderId); // any message opens/extends the 24-hour window
  if (!m.text || !m.mid) return;
  const autos = (await ctx.all("SELECT * FROM automations WHERE enabled=1 AND dm_trigger=1 ORDER BY updated_at DESC"))
    .map(fromRow)
    .filter((a) => a.keywords.length);
  const auto = autos.find((a) => matchKeyword(m.text!, a.keywords));
  if (!auto) return;
  const run = await insertRun(ctx, {
    trigger_key: `m:${m.mid}`,
    source: "dm",
    automation_id: auto.id,
    media_id: auto.media_id,
    ig_user_id: m.senderId,
    text: m.text.slice(0, 500),
    triggered_at: m.time,
    matched: 1,
    status: "pending",
    stage: "tapped",
    tapped_at: ctx.now(),
    reply_status: "off",
    reason: "Keyword sent as a DM",
  });
  if (!run) return;
  await deliverLink(ctx, ig, run, auto);
}

export interface IncomingPostback {
  mid?: string;
  senderId: string;
  payload: string;
  time: number;
}

export async function handlePostback(ctx: Ctx, ig: IG, p: IncomingPostback): Promise<void> {
  if (!p.senderId || !p.payload) return;
  const key = `pb:${p.mid || `${p.senderId}:${p.time}:${p.payload}`}`;
  const seen = await ctx.run("INSERT OR IGNORE INTO seen(key,at) VALUES(?,?)", key, ctx.now());
  if ((seen.meta?.changes ?? 0) === 0) return; // Meta retry
  await openWindow(ctx, p.senderId);

  const m = /^(TAP|FOL):(.+)$/.exec(p.payload);
  if (!m) return;
  const run = await getRun(ctx, m[2]);
  if (!run || run.ig_user_id !== p.senderId) return;
  const auto = run.automation_id ? await getAutomation(ctx, run.automation_id) : null;
  if (!auto) return;

  // TAP only counts while we're waiting for the first tap, FOL only while waiting for "I'm following".
  const from = m[1] === "TAP" && run.stage === "awaiting_tap" ? "awaiting_tap" : m[1] === "FOL" && run.stage === "awaiting_follow" ? "awaiting_follow" : null;
  if (from) {
    const r = await ctx.run(
      "UPDATE runs SET stage='tapped', tapped_at=COALESCE(tapped_at, ?), updated_at=? WHERE id=? AND stage=?",
      ctx.now(),
      ctx.now(),
      run.id,
      from,
    );
    if ((r.meta?.changes ?? 0) === 0) return;
    run.stage = "tapped";
    run.tapped_at ??= ctx.now();
    await deliverLink(ctx, ig, run, auto);
  } else if (run.stage === "link_sent" && (await windowOpen(ctx, run.ig_user_id!))) {
    // Tapped an old button after the link went out — just resend the link.
    await ig.sendDM(run.ig_user_id!, buttonMessage(auto.link_text, await linkButtons(ctx, run, auto)));
  }
}

// ---------------------------------------------------------------- clicks

export async function recordClick(ctx: Ctx, runId: string) {
  const now = ctx.now();
  await ctx.run(
    `UPDATE runs SET clicks=clicks+1, clicked_at=COALESCE(clicked_at, ?),
       nudge_due_at=CASE WHEN nudge_sent_at IS NULL THEN NULL ELSE nudge_due_at END, updated_at=? WHERE id=?`,
    now,
    now,
    runId,
  );
}

// ---------------------------------------------------------------- cron

export async function sendDueNudges(ctx: Ctx, ig: IG) {
  const now = ctx.now();
  const rows = await ctx.all<Run & { win: number | null }>(
    `SELECT r.*, c.window_expires_at AS win FROM runs r LEFT JOIN contacts c ON c.ig_user_id = r.ig_user_id
     WHERE r.nudge_due_at IS NOT NULL AND r.nudge_sent_at IS NULL AND r.nudge_due_at <= ? AND r.clicked_at IS NULL
     ORDER BY r.nudge_due_at LIMIT 15`,
    now,
  );
  for (const run of rows) {
    const auto = run.automation_id ? await getAutomation(ctx, run.automation_id) : null;
    if (!auto || !auto.enabled || auto.nudge_minutes <= 0) {
      await patchRun(ctx, run.id, { nudge_due_at: null });
      continue;
    }
    if (!run.win || run.win - WINDOW_MARGIN_MS <= now) {
      await patchRun(ctx, run.id, { nudge_due_at: null, reason: `${run.reason ?? "Link sent"} · nudge skipped (24-hour window closed)` });
      continue;
    }
    const r = await ig.sendDM(run.ig_user_id!, buttonMessage(auto.nudge_text, await linkButtons(ctx, run, auto)));
    if (r.ok) await patchRun(ctx, run.id, { nudge_sent_at: now, reason: `${run.reason ?? "Link sent"} · nudged` });
    else if (classify(r.error) === "permanent" || classify(r.error) === "window_closed") await patchRun(ctx, run.id, { nudge_due_at: null });
    else await patchRun(ctx, run.id, { nudge_due_at: now + 10 * MINUTE });
  }
}

export async function retryQueued(ctx: Ctx, ig: IG) {
  const now = ctx.now();
  const due = await ctx.all<Run>("SELECT * FROM runs WHERE retry_at IS NOT NULL AND retry_at <= ? ORDER BY retry_at LIMIT 15", now);
  // Runs stuck in 'pending' (the worker stopped mid-way) get another go after 10 minutes.
  const stuck = await ctx.all<Run>("SELECT * FROM runs WHERE status='pending' AND updated_at < ? LIMIT 5", now - 10 * MINUTE);
  for (const run of [...due, ...stuck]) {
    const claim = await ctx.run(
      "UPDATE runs SET retry_at=NULL, status='pending', updated_at=? WHERE id=? AND updated_at=?",
      now,
      run.id,
      run.updated_at,
    );
    if ((claim.meta?.changes ?? 0) === 0) continue;
    const auto = run.automation_id ? await getAutomation(ctx, run.automation_id) : null;
    if (!auto) {
      await patchRun(ctx, run.id, { status: "failed", reason: "The automation was deleted" });
      continue;
    }
    if (run.stage === "new") await processInitial(ctx, ig, run, auto);
    else if (run.stage === "tapped") await deliverLink(ctx, ig, run, auto);
    else await patchRun(ctx, run.id, { status: "sent" });
  }
}

export async function connectWaiting(ctx: Ctx, ig: IG) {
  const waiting = (
    await ctx.all("SELECT * FROM automations WHERE enabled=1 AND mode='next_post' AND media_id IS NULL ORDER BY created_at")
  ).map(fromRow);
  if (!waiting.length) return;
  const media = await ig.recentMedia(25);
  if (!media?.length) return;
  const ids = media.map((m) => m.id);
  const claimed = new Set(
    (await ctx.all<{ media_id: string }>(`SELECT media_id FROM automations WHERE media_id IN (${ids.map(() => "?").join(",")})`, ...ids)).map(
      (r) => r.media_id,
    ),
  );
  const sorted = media
    .map((m) => ({ ...m, ts: parseIgTime(m.timestamp, 0) }))
    .sort((a, b) => a.ts - b.ts); // oldest first
  for (const a of waiting) {
    const m = sorted.find((x) => x.ts > a.activated_at && !claimed.has(x.id) && (!a.keywords.length || matchKeyword(x.caption || "", a.keywords)));
    if (!m) continue;
    const r = await ctx.run(
      "UPDATE automations SET media_id=?, media_caption=?, media_permalink=?, connected_at=?, updated_at=? WHERE id=? AND media_id IS NULL",
      m.id,
      (m.caption || "").slice(0, 300),
      m.permalink ?? null,
      ctx.now(),
      ctx.now(),
      a.id,
    );
    if ((r.meta?.changes ?? 0) > 0) {
      claimed.add(m.id);
      console.log(`automation ${a.id} connected to new post ${m.id}`);
    }
  }
}

/** Re-read recent comments on watched posts and handle any whose webhook never arrived. */
export async function catchUp(ctx: Ctx, ig: IG, maxMedia = 6) {
  const rows = await ctx.all<{ media_id: string; since: number }>(
    "SELECT media_id, MIN(activated_at) AS since FROM automations WHERE enabled=1 AND media_id IS NOT NULL GROUP BY media_id ORDER BY MAX(connected_at) DESC",
  );
  if (!rows.length) return;
  const cursor = Number((await ctx.kvGet("catchup_cursor")) || 0);
  const pickN = Math.min(maxMedia, rows.length);
  const chosen = Array.from({ length: pickN }, (_, i) => rows[(cursor + i) % rows.length]);
  if (rows.length > maxMedia) await ctx.kvSet("catchup_cursor", String((cursor + pickN) % rows.length));
  const accountId = (await ig.me())?.user_id;
  for (const { media_id, since } of chosen) {
    const comments = await ig.comments(media_id);
    if (!comments?.length) continue;
    const fresh = comments.filter((c) => {
      const t = parseIgTime(c.timestamp, 0);
      return t >= since && ctx.now() - t < PRIVATE_REPLY_MAX_AGE_MS;
    });
    if (!fresh.length) continue;
    const keys = fresh.map((c) => `c:${c.id}`);
    const existing = new Set(
      (await ctx.all<{ trigger_key: string }>(`SELECT trigger_key FROM runs WHERE trigger_key IN (${keys.map(() => "?").join(",")})`, ...keys)).map(
        (r) => r.trigger_key,
      ),
    );
    for (const c of fresh) {
      if (existing.has(`c:${c.id}`)) continue;
      await handleComment(ctx, ig, {
        commentId: c.id,
        mediaId: media_id,
        fromId: c.from?.id,
        username: c.from?.username ?? c.username,
        text: c.text || "",
        time: parseIgTime(c.timestamp, ctx.now()),
        accountId,
      });
    }
  }
}
