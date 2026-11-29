#!/usr/bin/env node
// Command line for the comment-to-DM bot.
//
//   npm run dms:next -- --keyword guide --link "Get the guide=https://…" --message "Here you go 👇"
//
// Options:
//   --keyword <k>        keyword (repeat or comma-separate; none = any comment)
//   --link "Text=URL"    link button, 1–3 (button text ≤ 20 characters)
//   --message <text>     text of the link DM
//   --post <url|id>      watch a post that's already up (default: wait for the next post)
//   --direct             no opening DM; the link DM is the private reply itself
//   --follow             ask them to follow before sending the link
//   --no-reply           no public reply under the comment
//   --reply <line>       public reply line (repeat; default: a built-in rotation)
//   --opening <text>     opening DM text      --button <text>   opening DM button
//   --nudge <minutes>    nudge if no link opened (default 60, 0 = off)
//   --no-dm-trigger      don't trigger when someone DMs the keyword
//   --name <name>        name shown on the dashboard
//   --paused             create it switched off
//   --list               list automations with their funnels
//   --delete <id>        delete an automation
//   --pause <id> / --resume <id>
//
// Where to send it: DMS_URL and DMS_PASSWORD environment variables, or a .dms.json file next to
// package.json: { "url": "https://ig-dms.<you>.workers.dev", "password": "…" } (git-ignored).

import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function config() {
  let url = process.env.DMS_URL;
  let password = process.env.DMS_PASSWORD;
  const f = join(root, ".dms.json");
  if ((!url || !password) && existsSync(f)) {
    const j = JSON.parse(readFileSync(f, "utf8"));
    url ||= j.url;
    password ||= j.password;
  }
  if (!url || !password) {
    console.error("Set DMS_URL and DMS_PASSWORD, or create dms-bot/.dms.json with {\"url\": …, \"password\": …}.");
    process.exit(2);
  }
  return { url: url.replace(/\/+$/, ""), password };
}

function parseArgs(argv) {
  const multi = new Set(["keyword", "link", "reply"]);
  const flags = new Set(["direct", "follow", "no-reply", "list", "no-dm-trigger", "paused", "help"]);
  const out = { keyword: [], link: [], reply: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) throw new Error(`Unexpected argument: ${a}`);
    const key = a.slice(2);
    if (flags.has(key)) { out[key] = true; continue; }
    const val = argv[++i];
    if (val === undefined) throw new Error(`--${key} needs a value`);
    if (multi.has(key)) out[key].push(val); else out[key] = val;
  }
  return out;
}

async function call(cfg, method, path, body) {
  const r = await fetch(cfg.url + path, {
    method,
    headers: { Authorization: `Bearer ${cfg.password}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let j;
  try { j = JSON.parse(text); } catch { j = { error: text }; }
  if (!r.ok) throw new Error(j.error || `${r.status} ${r.statusText}`);
  return j;
}

function describe(a) {
  const where = a.media_id ? `post ${a.media_id}${a.media_permalink ? ` (${a.media_permalink})` : ""}` : "waiting for your next post";
  const lines = [
    `${a.enabled ? "●" : "○"} ${a.name}  [${a.id}]`,
    `   watches:  ${where}`,
    `   keywords: ${a.keywords.length ? a.keywords.join(", ") : "(any comment)"}${a.dm_trigger && a.keywords.length ? " · also by DM" : ""}`,
    `   flow:     ${[a.reply_enabled ? "public reply" : null, a.opening_enabled ? `opening DM [${a.opening_button}]` : null, a.opening_enabled && a.follow_check ? "follow check" : null, `link DM (${a.links.map((l) => l.title).join(" | ")})`, a.opening_enabled && a.nudge_minutes ? `nudge after ${a.nudge_minutes}m` : null].filter(Boolean).join(" → ")}`,
  ];
  if (a.funnel) {
    const f = a.funnel;
    lines.push(`   funnel:   ${f.comments} comments → ${f.dms} DMs → ${f.taps} taps → ${f.links} links → ${f.clicks} clicks${f.queued ? ` · ${f.queued} queued` : ""}${f.failed ? ` · ${f.failed} failed` : ""}`);
  }
  return lines.join("\n");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(readFileSync(fileURLToPath(import.meta.url), "utf8").split("\n").filter((l) => l.startsWith("//")).map((l) => l.slice(3)).join("\n"));
    return;
  }
  const cfg = config();
  if (args.list) {
    const { automations } = await call(cfg, "GET", "/api/dms/automations");
    console.log(automations.length ? automations.map(describe).join("\n\n") : "No automations yet.");
    return;
  }
  if (args.delete) {
    await call(cfg, "DELETE", `/api/dms/automations/${encodeURIComponent(args.delete)}`);
    console.log(`Deleted ${args.delete}`);
    return;
  }
  if (args.pause || args.resume) {
    const id = args.pause || args.resume;
    const { automation } = await call(cfg, "PUT", `/api/dms/automations/${encodeURIComponent(id)}`, { enabled: !!args.resume });
    console.log(describe(automation));
    return;
  }

  if (!args.link.length) throw new Error('Add at least one --link "Button text=https://…"');
  const links = args.link.map((s) => {
    const m = /^(.*?)=(https?:\/\/.+)$/.exec(s);
    if (!m) throw new Error(`--link must look like "Button text=https://…" (got: ${s})`);
    return { title: m[1].trim(), url: m[2].trim() };
  });
  const body = {
    keywords: args.keyword.flatMap((k) => k.split(",")),
    links,
    mode: args.post ? "post" : "next_post",
    opening_enabled: !args.direct,
    follow_check: !!args.follow,
    reply_enabled: !args["no-reply"],
    dm_trigger: !args["no-dm-trigger"],
    enabled: !args.paused,
  };
  if (args.post) body.post = args.post;
  if (args.message) body.link_text = args.message;
  if (args.name) body.name = args.name;
  if (args.reply.length) body.replies = args.reply;
  if (args.opening) body.opening_text = args.opening;
  if (args.button) body.opening_button = args.button;
  if (args.nudge !== undefined) body.nudge_minutes = Number(args.nudge);
  const { automation } = await call(cfg, "POST", "/api/dms/automations", body);
  console.log("Created:\n" + describe(automation));
}

main().catch((e) => {
  console.error("Error:", e.message);
  process.exit(1);
});
