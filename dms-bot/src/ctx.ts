import type { Env } from "./env";

/** Per-invocation context: D1 access that counts rows written, the clock, and the IG call budget. */
export class Ctx {
  writes = 0;
  igCalls = 0;
  privateReplies = 0;
  /** Free plan allows 50 outbound subrequests per invocation; keep headroom. */
  igBudget: number;
  private clockOffset = 0;
  private bg: Promise<unknown>[] = [];

  constructor(
    public env: Env,
    public origin: string,
    private exec: { waitUntil(p: Promise<unknown>): void },
    igBudget = 40,
  ) {
    this.igBudget = igBudget;
  }

  get dry(): boolean {
    const v = (this.env.DMS_DRY_RUN || "").toLowerCase();
    return v === "1" || v === "true" || v === "yes";
  }

  async init(): Promise<this> {
    if (this.dry) {
      const r = await this.first<{ value: string }>("SELECT value FROM kv WHERE key='dry_clock_offset'");
      this.clockOffset = r ? Number(r.value) || 0 : 0;
    }
    return this;
  }

  now(): number {
    return Date.now() + this.clockOffset;
  }

  waitUntil(p: Promise<unknown>) {
    const guarded = p.catch((e) => console.error("background task failed:", e?.stack || e));
    this.bg.push(guarded);
    this.exec.waitUntil(guarded);
  }

  /** Wait for everything queued with waitUntil (used by cron so usage is flushed last). */
  async settle() {
    while (this.bg.length) await Promise.all(this.bg.splice(0));
  }

  async run(sql: string, ...params: unknown[]): Promise<D1Result> {
    const r = await this.env.DB.prepare(sql).bind(...params).run();
    this.writes += r.meta?.rows_written ?? 0;
    return r;
  }

  async all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T[]> {
    const r = await this.env.DB.prepare(sql).bind(...params).all<T>();
    return r.results ?? [];
  }

  async first<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T | null> {
    return (await this.env.DB.prepare(sql).bind(...params).first<T>()) ?? null;
  }

  async kvGet(key: string): Promise<string | null> {
    const r = await this.first<{ value: string }>("SELECT value FROM kv WHERE key=?", key);
    return r ? r.value : null;
  }

  async kvSet(key: string, value: string) {
    await this.run(
      "INSERT INTO kv(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
      key,
      value,
      this.now(),
    );
  }

  /** One upsert per invocation: requests, rows written (including this one), IG calls. */
  async flushUsage(countRequest = true) {
    const day = new Date(Date.now()).toISOString().slice(0, 10);
    const writes = this.writes + 1;
    this.writes = 0;
    const calls = this.igCalls;
    const pr = this.privateReplies;
    this.igCalls = 0;
    this.privateReplies = 0;
    try {
      await this.env.DB.prepare(
        `INSERT INTO usage_daily(day,requests,d1_writes,ig_calls,private_replies) VALUES(?,?,?,?,?)
         ON CONFLICT(day) DO UPDATE SET requests=requests+excluded.requests, d1_writes=d1_writes+excluded.d1_writes,
         ig_calls=ig_calls+excluded.ig_calls, private_replies=private_replies+excluded.private_replies`,
      )
        .bind(day, countRequest ? 1 : 0, writes, calls, pr)
        .run();
    } catch (e) {
      console.error("usage flush failed", e);
    }
  }
}
