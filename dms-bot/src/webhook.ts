import { Ctx } from "./ctx";
import { IG } from "./ig";
import { handleComment, handleMessage, handlePostback, parseIgTime } from "./flow";

/**
 * Turn a verified Instagram webhook body into work items. Returns the list of jobs to run in
 * ctx.waitUntil so the HTTP response to Meta goes out immediately.
 */
export function routeWebhook(ctx: Ctx, body: any): (() => Promise<void>)[] {
  const ig = new IG(ctx);
  const jobs: (() => Promise<void>)[] = [];
  if (!body || (body.object !== "instagram" && body.object !== "page")) return jobs;
  for (const entry of body.entry ?? []) {
    const accountId = entry.id ? String(entry.id) : undefined;
    const entryTime = parseIgTime(entry.time, ctx.now());

    for (const ch of entry.changes ?? []) {
      if (ch.field !== "comments" || !ch.value) continue; // ignore mentions, live_comments, etc.
      const v = ch.value;
      if (!v.id || !v.media?.id) continue;
      jobs.push(() =>
        handleComment(ctx, ig, {
          commentId: String(v.id),
          mediaId: String(v.media.id),
          fromId: v.from?.id ? String(v.from.id) : undefined,
          username: v.from?.username,
          text: String(v.text ?? ""),
          time: v.timestamp ? parseIgTime(v.timestamp, entryTime) : entryTime,
          accountId,
        }),
      );
    }

    for (const ev of entry.messaging ?? []) {
      const senderId = ev.sender?.id ? String(ev.sender.id) : "";
      if (!senderId || senderId === accountId) continue; // my own messages
      const time = parseIgTime(ev.timestamp, ctx.now());
      if (ev.postback) {
        jobs.push(() => handlePostback(ctx, ig, { mid: ev.postback.mid, senderId, payload: String(ev.postback.payload ?? ""), time }));
      } else if (ev.message) {
        const msg = ev.message;
        if (msg.is_echo || msg.is_deleted || msg.is_unsupported) continue;
        // Quick-reply taps arrive as messages with a payload; treat them like postbacks.
        if (msg.quick_reply?.payload) {
          jobs.push(() => handlePostback(ctx, ig, { mid: msg.mid, senderId, payload: String(msg.quick_reply.payload), time }));
          continue;
        }
        jobs.push(() => handleMessage(ctx, ig, { mid: String(msg.mid ?? ""), senderId, text: typeof msg.text === "string" ? msg.text : undefined, time }));
      }
      // read ("seen"), reaction, message_edit, referral, optin: ignored on purpose.
    }
  }
  return jobs;
}
