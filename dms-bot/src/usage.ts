import { Ctx } from "./ctx";
import { HOUR } from "./env";

export const LIMITS = { requests: 100_000, d1_writes: 100_000, cpu_ms: 10, d1_reads: 5_000_000 };

export async function usageReport(ctx: Ctx) {
  const day = new Date().toISOString().slice(0, 10);
  const today = (await ctx.first<any>("SELECT * FROM usage_daily WHERE day=?", day)) ?? { requests: 0, d1_writes: 0, ig_calls: 0, private_replies: 0 };
  const history = await ctx.all<any>("SELECT * FROM usage_daily ORDER BY day DESC LIMIT 14");
  const hour = await ctx.first<{ count: number }>("SELECT count FROM rate WHERE hour=?", Math.floor(ctx.now() / HOUR));
  const analytics = await cloudflareAnalytics(ctx).catch((e) => ({ error: String(e?.message || e) }));
  return {
    day,
    resets: "Cloudflare resets the daily limits at 00:00 UTC",
    limits: { ...LIMITS, private_replies_per_hour: Number(ctx.env.PRIVATE_REPLY_HOURLY_LIMIT || 750) },
    today,
    private_replies_this_hour: hour?.count ?? 0,
    history,
    analytics,
  };
}

/** Optional: exact numbers (incl. CPU time) from Cloudflare's free GraphQL Analytics API. */
async function cloudflareAnalytics(ctx: Ctx): Promise<any> {
  const { CF_API_TOKEN, CF_ACCOUNT_ID, CF_D1_DATABASE_ID } = ctx.env;
  if (!CF_API_TOKEN || !CF_ACCOUNT_ID) return { configured: false };
  const now = new Date();
  const start = new Date(now.toISOString().slice(0, 10) + "T00:00:00Z");
  const q = async (query: string, variables: Record<string, unknown>) => {
    const r = await fetch("https://api.cloudflare.com/client/v4/graphql", {
      method: "POST",
      headers: { Authorization: `Bearer ${CF_API_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ query, variables }),
    });
    const j: any = await r.json();
    if (j.errors?.length) throw new Error(j.errors[0].message);
    return j.data?.viewer?.accounts?.[0];
  };
  const out: any = { configured: true };
  const w = await q(
    `query($a:String!,$s:String!,$from:Time!,$to:Time!){viewer{accounts(filter:{accountTag:$a}){
      workersInvocationsAdaptive(limit:1,filter:{scriptName:$s,datetime_geq:$from,datetime_leq:$to}){
        sum{requests errors subrequests} quantiles{cpuTimeP50 cpuTimeP99}}}}}`,
    { a: CF_ACCOUNT_ID, s: "ig-dms", from: start.toISOString(), to: now.toISOString() },
  );
  const row = w?.workersInvocationsAdaptive?.[0];
  out.requests = row?.sum?.requests ?? 0;
  out.errors = row?.sum?.errors ?? 0;
  out.cpu_p50_ms = row ? row.quantiles.cpuTimeP50 / 1000 : null;
  out.cpu_p99_ms = row ? row.quantiles.cpuTimeP99 / 1000 : null;
  if (CF_D1_DATABASE_ID) {
    const d = await q(
      `query($a:String!,$db:String!,$d:Date!){viewer{accounts(filter:{accountTag:$a}){
        d1AnalyticsAdaptiveGroups(limit:1,filter:{databaseId:$db,date_geq:$d}){sum{rowsRead rowsWritten}}}}}`,
      { a: CF_ACCOUNT_ID, db: CF_D1_DATABASE_ID, d: start.toISOString().slice(0, 10) },
    );
    const s = d?.d1AnalyticsAdaptiveGroups?.[0]?.sum;
    out.d1_rows_written = s?.rowsWritten ?? 0;
    out.d1_rows_read = s?.rowsRead ?? 0;
  }
  return out;
}
