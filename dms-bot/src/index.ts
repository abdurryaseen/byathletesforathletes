import { Hono, type Context, type Next } from "hono";
import type { Env } from "./env";
import { Ctx } from "./ctx";
import { IG, fingerprint } from "./ig";
import { verifyMetaSignature, verifyLink, verifyToken, safeEqual, hmac, b64url, fromB64url, randomId } from "./crypto";
import { routeWebhook } from "./webhook";
import { recordClick } from "./flow";
import { runCron } from "./cron";
import { createAutomation, updateAutomation, listAutomations, getAutomation, ValidationError, DEFAULTS } from "./automations";
import { usageReport } from "./usage";
import { dashboardHtml } from "./dashboard";
import { privacyHtml, deletionHtml, deletionStatusHtml } from "./pages";

type App = { Bindings: Env; Variables: { ctx: Ctx } };
const app = new Hono<App>();

// One Ctx per request; flush the usage counters after all background work finishes.
app.use("*", async (c, next) => {
  const ctx = await new Ctx(c.env, new URL(c.req.url).origin, c.executionCtx).init();
  c.set("ctx", ctx);
  await next();
  c.executionCtx.waitUntil(ctx.settle().then(() => ctx.flushUsage()));
});

// ------------------------------------------------------------------ auth

function authorized(c: Context<App>): boolean {
  const pw = c.env.DASHBOARD_PASSWORD;
  if (!pw) return false;
  const h = c.req.header("Authorization") || "";
  if (h.startsWith("Bearer ")) return safeEqual(h.slice(7), pw);
  if (h.startsWith("Basic ")) {
    try {
      const decoded = atob(h.slice(6));
      return safeEqual(decoded.slice(decoded.indexOf(":") + 1), pw);
    } catch {
      return false;
    }
  }
  return false;
}

async function requireAuth(c: Context<App>, next: Next) {
  if (!c.env.DASHBOARD_PASSWORD) return c.text("Set the dashboard password first: npx wrangler secret put DASHBOARD_PASSWORD", 503);
  if (!authorized(c)) return c.text("Password required", 401, { "WWW-Authenticate": 'Basic realm="IG DMs dashboard", charset="UTF-8"' });
  await next();
}

// ------------------------------------------------------------------ public: webhook

app.get("/api/dms/webhook", async (c) => {
  const mode = c.req.query("hub.mode");
  const token = c.req.query("hub.verify_token") || "";
  const challenge = c.req.query("hub.challenge") || "";
  if (!c.env.APP_SECRET) return c.text("APP_SECRET is not set", 503);
  const expected = c.env.VERIFY_TOKEN || (await verifyToken(c.env.APP_SECRET));
  if (mode === "subscribe" && safeEqual(token, expected)) return c.text(challenge);
  return c.text("Verification failed", 403);
});

app.post("/api/dms/webhook", async (c) => {
  const ctx = c.get("ctx");
  const raw = await c.req.text();
  if (!c.env.APP_SECRET) return c.text("APP_SECRET is not set", 503);
  if (!(await verifyMetaSignature(c.env.APP_SECRET, raw, c.req.header("X-Hub-Signature-256")))) return c.text("Bad signature", 401);
  let body: any;
  try {
    body = JSON.parse(raw);
  } catch {
    return c.text("Bad JSON", 400);
  }
  // Answer Meta right away; do the sending in the background.
  for (const job of routeWebhook(ctx, body)) ctx.waitUntil(job());
  return c.text("EVENT_RECEIVED");
});

// ------------------------------------------------------------------ public: tracked links

const PREVIEW_BOTS = /facebookexternalhit|facebot|meta-externalagent|instagram.*bot|whatsapp|twitterbot|slackbot|discordbot|bot\b|crawler|spider/i;

app.get("/go/:token", async (c) => {
  if (!c.env.APP_SECRET) return c.text("Not configured", 503);
  const claims = await verifyLink(c.env.APP_SECRET, c.req.param("token"));
  if (!claims) return c.text("This link is invalid.", 404);
  const ctx = c.get("ctx");
  if (!PREVIEW_BOTS.test(c.req.header("User-Agent") || "")) ctx.waitUntil(recordClick(ctx, claims.r));
  return c.redirect(claims.u, 302);
});

// ------------------------------------------------------------------ public: legal pages (Meta requires these)

app.get("/privacy", (c) => c.html(privacyHtml(c.env, new URL(c.req.url).origin)));
app.get("/data-deletion", (c) => c.html(deletionHtml(c.env, new URL(c.req.url).origin)));
app.get("/deletion-status", (c) => c.html(deletionStatusHtml(c.req.query("code") || "")));

/** Meta's data-deletion callback: signed_request → delete that person's rows. */
app.post("/api/dms/data-deletion", async (c) => {
  const ctx = c.get("ctx");
  const form = await c.req.parseBody();
  const sr = String(form["signed_request"] || "");
  const [sig, payload] = sr.split(".");
  if (!sig || !payload || !c.env.APP_SECRET) return c.json({ error: "bad request" }, 400);
  const expected = b64url(new Uint8Array(await hmac(c.env.APP_SECRET, payload)));
  if (!safeEqual(sig, expected)) return c.json({ error: "bad signature" }, 400);
  const data = JSON.parse(new TextDecoder().decode(fromB64url(payload)));
  const userId = String(data.user_id || "");
  if (userId) {
    await ctx.run("DELETE FROM runs WHERE ig_user_id=?", userId);
    await ctx.run("DELETE FROM contacts WHERE ig_user_id=?", userId);
  }
  const code = randomId("del_");
  return c.json({ url: `${new URL(c.req.url).origin}/deletion-status?code=${code}`, confirmation_code: code });
});

// ------------------------------------------------------------------ private: dashboard + API

app.get("/", (c) => c.redirect("/dashboard"));
app.use("/dashboard", requireAuth);
app.get("/dashboard", (c) => c.html(dashboardHtml()));
app.use("/api/dms/*", async (c, next) => {
  const p = new URL(c.req.url).pathname;
  if (p === "/api/dms/webhook" || p === "/api/dms/data-deletion") return next();
  return requireAuth(c, next);
});

function bad(c: Context<App>, e: unknown) {
  if (e instanceof ValidationError) return c.json({ error: e.message }, 400);
  console.error(e);
  return c.json({ error: String((e as any)?.message || e) }, 500);
}

/** Accepts a media ID or a post/reel URL in `post`, and fills in media_id/caption/permalink. */
async function resolvePost(ctx: Ctx, input: any) {
  const post = String(input.post || "").trim();
  if (!post) return input;
  const ig = new IG(ctx);
  const code = /instagram\.com\/(?:[^/]+\/)?(?:reel|reels|p|tv)\/([A-Za-z0-9_-]+)/.exec(post)?.[1];
  if (code) {
    const media = (await ig.recentMedia(50)) ?? [];
    const m = media.find((x) => x.permalink?.includes(`/${code}`));
    if (!m) throw new ValidationError("Couldn't find that post among your 50 most recent posts. Paste its media ID instead.");
    return { ...input, mode: "post", media_id: m.id, media_caption: (m.caption || "").slice(0, 300), media_permalink: m.permalink };
  }
  const m = await ig.media(post);
  return { ...input, mode: "post", media_id: post, media_caption: m?.caption?.slice(0, 300) ?? null, media_permalink: m?.permalink ?? null };
}

app.get("/api/dms/automations", async (c) => {
  const ctx = c.get("ctx");
  const autos = await listAutomations(ctx);
  const funnel = await ctx.all<any>(
    `SELECT automation_id,
       SUM(CASE WHEN source='comment' AND matched=1 THEN 1 ELSE 0 END) AS comments,
       SUM(CASE WHEN source='comment' AND (opening_sent_at IS NOT NULL OR link_sent_at IS NOT NULL) THEN 1 ELSE 0 END) AS dms,
       SUM(CASE WHEN tapped_at IS NOT NULL THEN 1 ELSE 0 END) AS taps,
       SUM(CASE WHEN link_sent_at IS NOT NULL THEN 1 ELSE 0 END) AS links,
       SUM(CASE WHEN clicked_at IS NOT NULL THEN 1 ELSE 0 END) AS clicks,
       SUM(CASE WHEN source='dm' THEN 1 ELSE 0 END) AS dm_triggers,
       SUM(CASE WHEN status='queued' THEN 1 ELSE 0 END) AS queued,
       SUM(CASE WHEN status='failed' THEN 1 ELSE 0 END) AS failed
     FROM runs WHERE automation_id IS NOT NULL GROUP BY automation_id`,
  );
  const byId = new Map(funnel.map((f) => [f.automation_id, f]));
  return c.json({
    automations: autos.map((a) => ({
      ...a,
      funnel: byId.get(a.id) ?? { comments: 0, dms: 0, taps: 0, links: 0, clicks: 0, dm_triggers: 0, queued: 0, failed: 0 },
    })),
    defaults: DEFAULTS,
  });
});

app.post("/api/dms/automations", async (c) => {
  const ctx = c.get("ctx");
  try {
    const input = await resolvePost(ctx, await c.req.json());
    return c.json({ automation: await createAutomation(ctx, input) }, 201);
  } catch (e) {
    return bad(c, e);
  }
});

app.put("/api/dms/automations/:id", async (c) => {
  const ctx = c.get("ctx");
  try {
    const input = await resolvePost(ctx, await c.req.json());
    const a = await updateAutomation(ctx, c.req.param("id"), input);
    return a ? c.json({ automation: a }) : c.json({ error: "not found" }, 404);
  } catch (e) {
    return bad(c, e);
  }
});

app.delete("/api/dms/automations/:id", async (c) => {
  const ctx = c.get("ctx");
  const a = await getAutomation(ctx, c.req.param("id"));
  if (!a) return c.json({ error: "not found" }, 404);
  await ctx.run("DELETE FROM automations WHERE id=?", a.id);
  // Stop anything still scheduled for it.
  await ctx.run("UPDATE runs SET nudge_due_at=NULL, retry_at=NULL WHERE automation_id=? AND (nudge_due_at IS NOT NULL OR retry_at IS NOT NULL)", a.id);
  return c.json({ deleted: a.id });
});

app.get("/api/dms/activity", async (c) => {
  const ctx = c.get("ctx");
  const auto = c.req.query("automation");
  const limit = Math.min(Number(c.req.query("limit") || 100), 500);
  const rows = await ctx.all(
    `SELECT r.id, r.automation_id, a.name AS automation_name, r.source, r.media_id, r.username, r.ig_user_id, r.text, r.status, r.stage,
       r.reason, r.reply_status, r.reply_text, r.follow_asks, r.opening_sent_at, r.tapped_at, r.link_sent_at, r.clicked_at, r.clicks,
       r.nudge_due_at, r.nudge_sent_at, r.retry_at, r.triggered_at, r.created_at, r.updated_at
     FROM runs r LEFT JOIN automations a ON a.id = r.automation_id
     ${auto ? "WHERE r.automation_id = ?" : ""} ORDER BY r.created_at DESC LIMIT ?`,
    ...(auto ? [auto, limit] : [limit]),
  );
  return c.json({ activity: rows });
});

app.get("/api/dms/setup", async (c) => {
  const ctx = c.get("ctx");
  const origin = (c.env.PUBLIC_URL || new URL(c.req.url).origin).replace(/\/+$/, "");
  const ig = new IG(ctx);
  const me = c.env.IG_TOKEN || ctx.dry ? await ig.me() : null;
  const refresh = JSON.parse((await ctx.kvGet("token_refresh")) || "null");
  const lastCron = JSON.parse((await ctx.kvGet("last_cron")) || "null");
  if ((await ctx.kvGet("origin")) !== origin) await ctx.kvSet("origin", origin); // the cron needs it for tracked links
  return c.json({
    api: ig.unified ? "Instagram API with Unified Login (graph.facebook.com)" : "Instagram API with Instagram Login (graph.instagram.com)",
    webhook_subscription: JSON.parse((await ctx.kvGet("webhook_sub")) || "null"),
    dry_run: ctx.dry,
    webhook_url: `${origin}/api/dms/webhook`,
    verify_token: c.env.APP_SECRET ? c.env.VERIFY_TOKEN || (await verifyToken(c.env.APP_SECRET)) : null,
    privacy_url: `${origin}/privacy`,
    data_deletion_url: `${origin}/data-deletion`,
    data_deletion_callback: `${origin}/api/dms/data-deletion`,
    secrets: { IG_TOKEN: !!c.env.IG_TOKEN, APP_SECRET: !!c.env.APP_SECRET, DASHBOARD_PASSWORD: !!c.env.DASHBOARD_PASSWORD, CF_API_TOKEN: !!c.env.CF_API_TOKEN },
    account: me ? { username: me.username, user_id: me.user_id } : null,
    token_refresh: refresh ? { at: refresh.at, ok: refresh.ok, expires_at: refresh.expires_at } : null,
    last_cron: lastCron,
  });
});

app.get("/api/dms/usage", async (c) => c.json(await usageReport(c.get("ctx"))));

app.get("/api/dms/media", async (c) => {
  const media = await new IG(c.get("ctx")).recentMedia(25);
  if (!media) return c.json({ error: "Couldn't load your posts from Instagram (check IG_TOKEN)." }, 502);
  const watched = await c.get("ctx").all<{ media_id: string; name: string }>("SELECT media_id, name FROM automations WHERE media_id IS NOT NULL");
  return c.json({ media: media.map((m) => ({ ...m, watched_by: watched.filter((w) => w.media_id === m.id).map((w) => w.name) })) });
});

app.post("/api/dms/subscribe", async (c) => {
  const ctx = c.get("ctx");
  const r = await new IG(ctx).subscribeWebhooks();
  await ctx.kvSet("webhook_sub", JSON.stringify({ from: c.env.IG_TOKEN ? await fingerprint(c.env.IG_TOKEN) : "", ok: r.ok, at: ctx.now(), error: r.error?.message }));
  return c.json({ ok: r.ok, error: r.error?.message }, r.ok ? 200 : 502);
});

/** Redirect URL for Meta's login configuration. Nothing is exchanged here; the token comes from the dashboard. */
app.get("/auth/callback", (c) => c.html("<!doctype html><meta name=viewport content='width=device-width'><body style='font:16px system-ui;padding:24px'><h1>Connected</h1><p>You can close this window.</p></body>"));

app.post("/api/dms/cron", async (c) => {
  const ctx = c.get("ctx");
  return c.json({ report: await runCron(ctx) });
});

// ----- dry-run helpers (only work while DMS_DRY_RUN=1) -----
app.use("/api/dms/dry/*", async (c, next) => {
  if (!c.get("ctx").dry) return c.json({ error: "only available with DMS_DRY_RUN=1" }, 403);
  await next();
});
app.get("/api/dms/outbox", async (c) => {
  const ctx = c.get("ctx");
  const since = Number(c.req.query("since") || 0);
  return c.json({ outbox: await ctx.all("SELECT * FROM outbox WHERE id > ? ORDER BY id", since) });
});
app.post("/api/dms/dry/fixture", async (c) => {
  const ctx = c.get("ctx");
  const body = await c.req.json<Record<string, unknown>>();
  for (const [k, v] of Object.entries(body)) await ctx.kvSet(`dry:${k}`, JSON.stringify(v));
  return c.json({ ok: true });
});
app.post("/api/dms/dry/clock", async (c) => {
  const ctx = c.get("ctx");
  const { advance_minutes } = await c.req.json<{ advance_minutes: number }>();
  const cur = Number((await ctx.kvGet("dry_clock_offset")) || 0);
  const next = cur + Number(advance_minutes || 0) * 60_000;
  await ctx.kvSet("dry_clock_offset", String(next));
  return c.json({ offset_minutes: next / 60_000 });
});

app.notFound((c) => c.text("Not found", 404));

export default {
  fetch: app.fetch,
  async scheduled(_event: ScheduledController, env: Env, exec: ExecutionContext) {
    const origin = env.PUBLIC_URL || "";
    const ctx = await new Ctx(env, origin, exec).init();
    if (!origin) {
      // Tracked links need the public URL; remember it from the last dashboard/webhook request if not set.
      ctx.origin = (await ctx.kvGet("origin")) || "";
    }
    await runCron(ctx);
    await ctx.settle();
    await ctx.flushUsage();
  },
};
