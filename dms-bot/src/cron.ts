import { Ctx } from "./ctx";
import { IG, BudgetExhausted, fingerprint } from "./ig";
import { catchUp, connectWaiting, retryQueued, sendDueNudges } from "./flow";
import { encryptString } from "./crypto";
import { DAY, HOUR } from "./env";

/** Every 5 minutes: nudges, retries, "next post" connections, catch-up, upkeep. */
export async function runCron(ctx: Ctx): Promise<Record<string, string>> {
  const ig = new IG(ctx);
  const report: Record<string, string> = {};
  const steps: [string, () => Promise<unknown>][] = [
    ["nudges", () => sendDueNudges(ctx, ig)],
    ["retries", () => retryQueued(ctx, ig)],
    ["next_post", () => connectWaiting(ctx, ig)],
    ["catch_up", () => catchUp(ctx, ig)],
    ["upkeep", () => upkeep(ctx, ig)],
  ];
  for (const [name, fn] of steps) {
    try {
      await fn();
      report[name] = "ok";
    } catch (e: any) {
      report[name] = e instanceof BudgetExhausted ? "stopped: call budget used, continues next run" : `error: ${e?.message || e}`;
      if (!(e instanceof BudgetExhausted)) console.error(`cron ${name} failed`, e?.stack || e);
    }
  }
  await ctx.kvSet("last_cron", JSON.stringify({ at: ctx.now(), report }));
  return report;
}

async function upkeep(ctx: Ctx, ig: IG) {
  const now = ctx.now();
  const today = new Date(now).toISOString().slice(0, 10);
  if ((await ctx.kvGet("pruned_day")) !== today) {
    await ctx.run("DELETE FROM seen WHERE at < ?", now - 8 * DAY);
    await ctx.run("DELETE FROM rate WHERE hour < ?", Math.floor(now / HOUR) - 48);
    await ctx.run("DELETE FROM outbox WHERE at < ?", now - 7 * DAY);
    await ctx.run("DELETE FROM runs WHERE created_at < ?", now - 180 * DAY);
    await ctx.run("DELETE FROM usage_daily WHERE day < ?", new Date(now - 40 * DAY).toISOString().slice(0, 10));
    await ctx.kvSet("pruned_day", today);
  }

  // Make sure Meta delivers webhooks for the account (once per token).
  if (!ctx.dry && ctx.env.IG_TOKEN) {
    const fp = await fingerprint(ctx.env.IG_TOKEN);
    const sub = JSON.parse((await ctx.kvGet("webhook_sub")) || "{}") as { from?: string; ok?: boolean; at?: number };
    if (sub.from !== fp || (!sub.ok && now - (sub.at ?? 0) > HOUR)) {
      const r = await ig.subscribeWebhooks();
      await ctx.kvSet("webhook_sub", JSON.stringify({ from: fp, ok: r.ok, at: now, error: r.error?.message }));
    }
  }

  // Keep the 60-day Instagram token alive: refresh weekly, store it encrypted with a key derived from APP_SECRET.
  if (ctx.dry || ig.unified || !ctx.env.IG_TOKEN || !ctx.env.APP_SECRET) return; // Unified Login tokens don't expire
  const state = JSON.parse((await ctx.kvGet("token_refresh")) || "{}") as { at?: number; ok?: boolean; expires_at?: number; from?: string };
  const from = await fingerprint(ctx.env.IG_TOKEN);
  const due = state.from !== from || !state.at || (state.ok ? now - state.at > 7 * DAY : now - state.at > DAY);
  if (!due) return;
  const r = await ig.refreshToken();
  if (r) {
    await ctx.kvSet("ig_token_enc", JSON.stringify({ blob: await encryptString(ctx.env.APP_SECRET, r.access_token), from }));
    await ctx.kvSet("token_refresh", JSON.stringify({ at: now, ok: true, expires_at: now + r.expires_in * 1000, from }));
  } else {
    await ctx.kvSet("token_refresh", JSON.stringify({ ...state, at: now, ok: false, from: state.from === from ? from : from }));
  }
}
