import type { Env } from "./env";

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function page(title: string, body: string) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title><style>
:root{color-scheme:light dark;--bg:#fff;--fg:#14171a;--muted:#5b6670;--line:#e3e7ea}
@media (prefers-color-scheme:dark){:root{--bg:#0d1110;--fg:#e8ecea;--muted:#9aa6a0;--line:#26302c}}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.6 system-ui,-apple-system,Segoe UI,Roboto,sans-serif}
main{max-width:720px;margin:0 auto;padding:40px 16px 80px}h1{font-size:28px;line-height:1.2}h2{font-size:19px;margin-top:32px}
p,li{color:var(--fg)}small,.muted{color:var(--muted)}code{background:var(--line);padding:1px 5px;border-radius:4px}
</style></head><body><main>${body}</main></body></html>`;
}

function owner(env: Env) {
  return esc(env.OWNER_NAME || "the account owner");
}

function contact(env: Env) {
  const c = env.OWNER_CONTACT || "";
  if (!c) return "by sending a direct message to our Instagram account";
  return c.includes("@") ? `by email at <a href="mailto:${esc(c)}">${esc(c)}</a>` : `at ${esc(c)}`;
}

export function privacyHtml(env: Env, origin: string) {
  return page(
    "Privacy Policy",
    `<h1>Privacy Policy</h1><p class="muted">For the Instagram messaging automation run by ${owner(env)}. Last updated 29 November 2026.</p>
<p>When you comment a keyword on one of our Instagram posts, or send us that keyword in a direct message, an automated tool replies to your comment and sends you the link you asked for in a direct message. This policy explains what that tool stores.</p>
<h2>What we store</h2><ul>
<li>Your Instagram-scoped user ID and username, as Instagram provides them to us.</li>
<li>The text of the comment or message that triggered the automation, and when it was made.</li>
<li>Which messages we sent you, whether you tapped a button, whether you follow our account (checked only if that automation asks you to follow first), and whether you opened the link we sent.</li></ul>
<h2>How we use it</h2><p>Only to send you the link you asked for, to avoid messaging you twice, to send at most one reminder if you haven't opened the link, and to count how well each post performs. We do not sell your data, share it with advertisers, or use it to build profiles.</p>
<h2>Where it is kept and for how long</h2><p>The data is stored in a database on Cloudflare's infrastructure and processed through Meta's official Instagram API. Records are deleted automatically after 180 days.</p>
<h2>Your choices</h2><p>You can ask us to delete everything we hold about you at any time — see <a href="${esc(origin)}/data-deletion">Data deletion</a>. You can also stop the automation from messaging you by blocking or restricting our account.</p>
<h2>Contact</h2><p>Questions about this policy: contact ${owner(env)} ${contact(env)}.</p>`,
  );
}

export function deletionHtml(env: Env, origin: string) {
  return page(
    "Data Deletion",
    `<h1>Data deletion instructions</h1>
<p>To delete all data our Instagram messaging automation holds about you (your Instagram user ID, username, the comments and messages that triggered it, and the record of messages sent and links opened):</p>
<ol><li>Contact ${owner(env)} ${contact(env)} and include your Instagram username, with the words "delete my data".</li>
<li>We delete your records within 30 days and confirm when it is done.</li></ol>
<p>If you remove our app's access from your Facebook or Instagram settings, Meta notifies us automatically and your records are deleted at once.</p>
<p class="muted">Callback for Meta: <code>${esc(origin)}/api/dms/data-deletion</code></p>`,
  );
}

export function deletionStatusHtml(code: string) {
  return page(
    "Deletion status",
    `<h1>Your data has been deleted</h1><p>Confirmation code: <code>${esc(code || "—")}</code></p><p>All records our Instagram messaging automation held for your account were removed.</p>`,
  );
}
