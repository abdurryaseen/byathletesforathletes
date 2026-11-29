import { Ctx } from "./ctx";
import { decryptString } from "./crypto";

// Instagram API with Instagram Login — graph.instagram.com. Official endpoints only.

export interface IgError {
  code?: number;
  subcode?: number;
  message: string;
  status: number;
}

export interface IgResult<T = any> {
  ok: boolean;
  data?: T;
  error?: IgError;
}

export type ErrorKind = "rate_limit" | "retry" | "window_closed" | "auth" | "permanent";

export function classify(e: IgError | undefined): ErrorKind {
  if (!e) return "retry";
  if (e.status === 429 || [4, 17, 32, 613].includes(e.code ?? -1)) return "rate_limit";
  if (e.code === 10 && e.subcode === 2018278) return "window_closed";
  if (e.code === 190) return "auth";
  if (e.status === 0 || e.status >= 500 || e.code === 1 || e.code === 2) return "retry";
  return "permanent";
}

export function plainError(e: IgError | undefined): string {
  if (!e) return "Unknown error from Instagram";
  switch (classify(e)) {
    case "rate_limit":
      return "Instagram rate limit hit";
    case "window_closed":
      return "The 24-hour messaging window had closed";
    case "auth":
      return "Instagram token is expired or invalid — generate a new one and run: wrangler secret put IG_TOKEN";
    case "retry":
      return `Instagram was temporarily unavailable (${e.status || "network"})`;
    default:
      return `Instagram refused it: ${e.message}`.slice(0, 300);
  }
}

export class BudgetExhausted extends Error {}

export interface MediaItem {
  id: string;
  caption?: string;
  timestamp?: string;
  permalink?: string;
  media_product_type?: string;
}

export interface CommentItem {
  id: string;
  text?: string;
  timestamp?: string;
  username?: string;
  from?: { id: string; username?: string };
  parent_id?: string;
}

export type Message =
  | { text: string }
  | { attachment: { type: "template"; payload: { template_type: "button"; text: string; buttons: Button[] } } };

export type Button = { type: "postback"; title: string; payload: string } | { type: "web_url"; title: string; url: string };

export function buttonMessage(text: string, buttons: Button[]): Message {
  return { attachment: { type: "template", payload: { template_type: "button", text, buttons } } };
}

export class IG {
  private tokenCache: string | null = null;
  constructor(private ctx: Ctx) {}

  private get base() {
    return this.unified
      ? `https://graph.facebook.com/${this.ctx.env.GRAPH_VERSION || "v27.0"}`
      : `https://graph.instagram.com/${this.ctx.env.GRAPH_VERSION || "v27.0"}`;
  }

  /** Unified Login (new apps): graph.facebook.com + a system-user token + the IG account ID in paths. */
  get unified(): boolean {
    return (this.ctx.env.IG_API || "unified").toLowerCase() !== "instagram";
  }

  /** The node messages/media are sent from: the IG account ID (Unified Login) or /me (Instagram Login). */
  private async acct(): Promise<string> {
    if (!this.unified) return "/me";
    const me = await this.me();
    if (!me) throw new Error("Couldn't find your Instagram account ID (check IG_TOKEN)");
    return `/${me.user_id}`;
  }

  async token(): Promise<string> {
    if (this.tokenCache) return this.tokenCache;
    let t = this.ctx.env.IG_TOKEN || "";
    // The cron refreshes the 60-day token and stores it encrypted; prefer it when it was
    // refreshed from the same secret that is set now (a newly put secret wins).
    const stored = await this.ctx.kvGet("ig_token_enc");
    if (stored && this.ctx.env.APP_SECRET) {
      const parsed = JSON.parse(stored) as { blob: string; from: string };
      const fp = await fingerprint(t);
      if (parsed.from === fp) {
        const d = await decryptString(this.ctx.env.APP_SECRET, parsed.blob);
        if (d) t = d;
      }
    }
    this.tokenCache = t;
    return t;
  }

  private async call<T>(method: "GET" | "POST", path: string, params: Record<string, string> = {}, body?: unknown): Promise<IgResult<T>> {
    if (this.ctx.igBudget <= 0) throw new BudgetExhausted("subrequest budget used up for this run");
    this.ctx.igBudget--;
    this.ctx.igCalls++;
    const url = new URL(this.base + path);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    const token = await this.token();
    if (!token) return { ok: false, error: { status: 401, code: 190, message: "IG_TOKEN is not set" } };
    try {
      const res = await fetch(url.toString(), {
        method,
        headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      const json: any = await res.json().catch(() => ({}));
      if (!res.ok || json.error) {
        const err = json.error || {};
        return { ok: false, error: { status: res.status, code: err.code, subcode: err.error_subcode, message: String(err.message || res.statusText) } };
      }
      return { ok: true, data: json as T };
    } catch (e: any) {
      return { ok: false, error: { status: 0, message: String(e?.message || e) } };
    }
  }

  // ---------- dry-run plumbing ----------
  private async dryFixture<T>(key: string, fallback: T): Promise<T> {
    const v = await this.ctx.kvGet(`dry:${key}`);
    return v ? (JSON.parse(v) as T) : fallback;
  }

  /** In dry run, a fixture can make the next N sends fail with a given Instagram error. */
  private async dryFailure(kind: string): Promise<IgError | null> {
    const f = await this.dryFixture<{ kind: string; count: number; onlyButtons?: boolean } | null>("fail_next", null);
    if (!f || f.count <= 0) return null;
    if (f.onlyButtons && kind !== "buttons") return null;
    f.count--;
    await this.ctx.kvSet("dry:fail_next", JSON.stringify(f));
    if (f.kind === "rate_limit") return { status: 400, code: 613, message: "Calls to this api have exceeded the rate limit." };
    if (f.kind === "no_buttons") return { status: 400, code: 100, message: "Invalid parameter: template messages are not supported for this user" };
    return { status: 500, code: 2, message: "Service temporarily unavailable" };
  }

  private async drySend(kind: string, target: string, body: unknown, hasButtons: boolean): Promise<IgResult> {
    this.ctx.igCalls++;
    const fail = await this.dryFailure(hasButtons ? "buttons" : "text");
    if (fail) {
      console.log(`[dry-run] ✗ ${kind} → ${target} failed: ${fail.message}`);
      return { ok: false, error: fail };
    }
    await this.ctx.run("INSERT INTO outbox(at,kind,target,body) VALUES(?,?,?,?)", this.ctx.now(), kind, target, JSON.stringify(body));
    console.log(`[dry-run] ${kind} → ${target}: ${JSON.stringify(body)}`);
    return { ok: true, data: { id: `dry_${crypto.randomUUID()}` } };
  }

  // ---------- account ----------
  async me(): Promise<{ user_id: string; username: string; id?: string } | null> {
    if (this.ctx.dry) return { user_id: "sim_me", username: "my_account", id: "sim_me_scoped" };
    const cached = await this.ctx.kvGet("me");
    if (cached) return JSON.parse(cached);
    let me: { user_id: string; username: string; id?: string } | null = null;
    if (this.unified) {
      // With a system-user token, /me is the system user; the shared IG accounts are listed here.
      const r = await this.call<{ data: { id: string; username: string }[] }>("GET", "/me/assigned_instagram_accounts", { fields: "id,username" });
      const list = r.ok ? (r.data?.data ?? []) : [];
      const want = (this.ctx.env.IG_ACCOUNT_ID || "").trim();
      const a = list.find((x) => x.id === want) ?? list[0];
      if (a) me = { user_id: a.id, username: a.username, id: a.id };
    } else {
      const r = await this.call<{ user_id: string; username: string; id: string }>("GET", "/me", { fields: "user_id,username" });
      if (r.ok && r.data) me = r.data;
    }
    if (!me) return null;
    await this.ctx.kvSet("me", JSON.stringify(me));
    return me;
  }

  // ---------- sending ----------
  async publicReply(commentId: string, text: string): Promise<IgResult> {
    if (this.ctx.dry) return this.drySend("public_reply", `comment:${commentId}`, { message: text }, false);
    return this.call("POST", `/${commentId}/replies`, { message: text });
  }

  async privateReply(commentId: string, message: Message): Promise<IgResult> {
    this.ctx.privateReplies++;
    const body = { recipient: { comment_id: commentId }, message };
    if (this.ctx.dry) return this.drySend("private_reply", `comment:${commentId}`, message, "attachment" in message);
    return this.call("POST", `${await this.acct()}/messages`, {}, body);
  }

  async sendDM(userId: string, message: Message): Promise<IgResult> {
    const body = { recipient: { id: userId }, message };
    if (this.ctx.dry) return this.drySend("dm", `user:${userId}`, message, "attachment" in message);
    return this.call("POST", `${await this.acct()}/messages`, {}, body);
  }

  // ---------- reading ----------
  /** true / false, or null when Instagram didn't say. */
  async followsMe(userId: string): Promise<boolean | null> {
    if (this.ctx.dry) {
      this.ctx.igCalls++;
      const follows = await this.dryFixture<string[]>("follows", []);
      return follows.includes(userId);
    }
    const r = await this.call<{ is_user_follow_business?: boolean }>("GET", `/${userId}`, { fields: "username,is_user_follow_business" });
    if (!r.ok || typeof r.data?.is_user_follow_business !== "boolean") return null;
    return r.data.is_user_follow_business;
  }

  async recentMedia(limit = 25): Promise<MediaItem[] | null> {
    if (this.ctx.dry) {
      this.ctx.igCalls++;
      return this.dryFixture<MediaItem[]>("media", []);
    }
    const r = await this.call<{ data: MediaItem[] }>("GET", `${await this.acct()}/media`, {
      fields: "id,caption,timestamp,permalink,media_product_type",
      limit: String(limit),
    });
    return r.ok ? (r.data?.data ?? []) : null;
  }

  async media(id: string): Promise<MediaItem | null> {
    if (this.ctx.dry) {
      this.ctx.igCalls++;
      const list = await this.dryFixture<MediaItem[]>("media", []);
      return list.find((m) => m.id === id) ?? null;
    }
    const r = await this.call<MediaItem>("GET", `/${id}`, { fields: "id,caption,timestamp,permalink,media_product_type" });
    return r.ok ? (r.data ?? null) : null;
  }

  async comments(mediaId: string): Promise<CommentItem[] | null> {
    if (this.ctx.dry) {
      this.ctx.igCalls++;
      return this.dryFixture<CommentItem[]>(`comments:${mediaId}`, []);
    }
    const r = await this.call<{ data: CommentItem[] }>("GET", `/${mediaId}/comments`, {
      fields: "id,text,timestamp,username,from,parent_id",
      limit: "50",
    });
    return r.ok ? (r.data?.data ?? []) : null;
  }

  /** Unified Login: turn on webhook delivery for the account (POST /<ig-id>/subscribed_apps). */
  async subscribeWebhooks(fields = "comments,messages,messaging_postbacks"): Promise<IgResult> {
    if (this.ctx.dry) return { ok: true, data: { success: true } };
    const node = this.unified ? await this.acct() : "/me";
    return this.call("POST", `${node}/subscribed_apps`, { subscribed_fields: fields });
  }

  /** Long-lived tokens last 60 days; refreshing gives a fresh 60 days. */
  async refreshToken(): Promise<{ access_token: string; expires_in: number } | null> {
    if (this.ctx.dry || this.unified) return null; // Unified Login system-user tokens don't expire
    if (this.ctx.igBudget <= 0) return null;
    this.ctx.igBudget--;
    this.ctx.igCalls++;
    const url = new URL("https://graph.instagram.com/refresh_access_token");
    url.searchParams.set("grant_type", "ig_refresh_token");
    url.searchParams.set("access_token", await this.token());
    try {
      const res = await fetch(url.toString());
      const j: any = await res.json();
      return res.ok && j.access_token ? j : null;
    } catch {
      return null;
    }
  }
}

export async function fingerprint(token: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return [...new Uint8Array(d)].slice(0, 8).map((b) => b.toString(16).padStart(2, "0")).join("");
}
