#!/usr/bin/env node
// Dry-run simulator: starts the worker locally with DMS_DRY_RUN=1 on a fresh local D1, fires signed
// fake Instagram webhooks through every step of the flow, and checks what would have been sent.
// Nothing reaches Instagram. Would-be messages are written to dry-run-outbox.txt.
//
//   npm run simulate            (add --keep to leave the dev server running afterwards)

import { spawn, execFileSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const PORT = 8799;
const BASE = `http://127.0.0.1:${PORT}`;
const PERSIST = join(root, ".wrangler", "sim");
const keep = process.argv.includes("--keep");

// ---------- secrets for local dev (.dev.vars is git-ignored) ----------
const devVars = join(root, ".dev.vars");
if (!existsSync(devVars)) {
  writeFileSync(
    devVars,
    `APP_SECRET=${randomBytes(16).toString("hex")}\nDASHBOARD_PASSWORD=${randomBytes(9).toString("base64url")}\nIG_TOKEN=dry-run-token\n`,
  );
}
const vars = Object.fromEntries(
  readFileSync(devVars, "utf8").split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")).trim(), l.slice(l.indexOf("=") + 1).trim()]),
);
const APP_SECRET = vars.APP_SECRET;
const PASSWORD = vars.DASHBOARD_PASSWORD;

// ---------- output helpers ----------
const C = { dim: "\x1b[2m", b: "\x1b[1m", g: "\x1b[32m", r: "\x1b[31m", y: "\x1b[33m", c: "\x1b[36m", x: "\x1b[0m" };
let failures = 0;
let passes = 0;
const outboxLog = [];
function check(cond, msg) {
  if (cond) { passes++; console.log(`   ${C.g}✓${C.x} ${msg}`); }
  else { failures++; console.log(`   ${C.r}✗ ${msg}${C.x}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let stepNo = 0;
function step(title) {
  console.log(`\n${C.b}${++stepNo}. ${title}${C.x}`);
}

// ---------- worker ----------
let clockOffset = 0; // mirrors the worker's dry-run clock
const simNow = () => Date.now() + clockOffset;

async function api(method, path, body) {
  const r = await fetch(BASE + path, {
    method,
    headers: { Authorization: `Bearer ${PASSWORD}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${method} ${path}: ${r.status} ${JSON.stringify(j)}`);
  return j;
}

async function webhook(payload, { sign = true } = {}) {
  const raw = JSON.stringify(payload);
  const sig = "sha256=" + createHmac("sha256", sign ? APP_SECRET : "wrong-secret").update(raw).digest("hex");
  const r = await fetch(`${BASE}/api/dms/webhook`, { method: "POST", headers: { "Content-Type": "application/json", "X-Hub-Signature-256": sig }, body: raw });
  await sleep(700); // the worker answers first and sends in the background (ctx.waitUntil)
  return r;
}

async function cron() {
  const r = await fetch(`${BASE}/__scheduled?cron=${encodeURIComponent("*/5 * * * *")}`);
  await sleep(500);
  return r.status;
}

async function advance(minutes) {
  await api("POST", "/api/dms/dry/clock", { advance_minutes: minutes });
  clockOffset += minutes * 60_000;
}

const fixture = (obj) => api("POST", "/api/dms/dry/fixture", obj);

let lastOutboxId = 0;
async function newOutbox() {
  const { outbox } = await api("GET", `/api/dms/outbox?since=${lastOutboxId}`);
  for (const m of outbox) {
    lastOutboxId = m.id;
    const body = JSON.parse(m.body);
    let line;
    if (m.kind === "public_reply") line = `💬 public reply under ${m.target}: "${body.message}"`;
    else {
      const p = body.attachment?.payload;
      const text = p ? p.text : body.text;
      const btns = p ? p.buttons.map((b) => `[${b.title}${b.type === "web_url" ? " → " + b.url.replace(BASE, "") .slice(0, 34) + "…" : ""}]`).join(" ") : "";
      line = `✉️  ${m.kind === "private_reply" ? "private reply to" : "DM to"} ${m.target}: "${text.replace(/\n/g, " ⏎ ")}" ${btns}`;
    }
    console.log(`   ${C.c}${line}${C.x}`);
    outboxLog.push(`[${new Date(m.at).toISOString()}] ${m.kind} → ${m.target}\n${JSON.stringify(body, null, 2)}\n`);
  }
  return outbox.map((m) => ({ ...m, body: JSON.parse(m.body) }));
}

async function runFor(commentOrMid) {
  const { activity } = await api("GET", "/api/dms/activity?limit=500");
  return activity.find((r) => r.id === commentOrMid) || null;
}
async function runByText(text) {
  const { activity } = await api("GET", "/api/dms/activity?limit=500");
  return activity.find((r) => r.text === text) || null;
}

// ---------- fake Instagram payloads ----------
const ME = "sim_me";
let seq = 0;
const cid = () => `sim_c_${++seq}`;
const mid = () => `sim_m_${++seq}`;
function commentEvt({ id = cid(), media, from, username, text, time = simNow() }) {
  return { id, payload: { object: "instagram", entry: [{ id: ME, time: Math.floor(time / 1000), changes: [{ field: "comments", value: { from: { id: from, username }, media: { id: media, media_product_type: "REELS" }, id, text } }] }] } };
}
function msgEvt(sender, extra) {
  return { object: "instagram", entry: [{ id: ME, time: Math.floor(simNow() / 1000), messaging: [{ sender: { id: sender }, recipient: { id: ME }, timestamp: simNow(), ...extra }] }] };
}
const tapEvt = (sender, payload) => msgEvt(sender, { postback: { mid: mid(), title: "tap", payload } });
const dmEvt = (sender, text) => msgEvt(sender, { message: { mid: mid(), text } });
const buttonsOf = (m) => m?.body?.attachment?.payload?.buttons ?? [];

// ---------- start ----------
function cli(args) {
  return execFileSync("node", [join(root, "scripts/dms.mjs"), ...args], { env: { ...process.env, DMS_URL: BASE, DMS_PASSWORD: PASSWORD }, encoding: "utf8" });
}

async function main() {
  console.log(`${C.b}Dry-run simulator${C.x} ${C.dim}(fresh local D1 at .wrangler/sim, DMS_DRY_RUN=1 — nothing is sent to Instagram)${C.x}`);
  try { await fetch(`${BASE}/privacy`); throw new Error(`Port ${PORT} is already in use — stop the other dev server first.`); } catch (e) { if (e.message.startsWith("Port")) throw e; }
  rmSync(PERSIST, { recursive: true, force: true });
  execFileSync("npx", ["wrangler", "d1", "migrations", "apply", "ig-dms", "--local", "--persist-to", PERSIST], { cwd: root, stdio: "ignore", env: { ...process.env, CI: "1" } });
  const dev = spawn(
    "npx",
    ["wrangler", "dev", "--local", "--persist-to", PERSIST, "--port", String(PORT), "--ip", "127.0.0.1", "--test-scheduled", "--var", "DMS_DRY_RUN:1", "--var", `PUBLIC_URL:${BASE}`, "--show-interactive-dev-session=false"],
    { cwd: root, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, CI: "1" }, detached: true },
  );
  let devLog = "";
  dev.stdout.on("data", (d) => (devLog += d));
  dev.stderr.on("data", (d) => (devLog += d));
  const stop = () => { try { process.kill(-dev.pid, "SIGTERM"); } catch {} };
  process.on("exit", stop);
  for (let i = 0; ; i++) {
    try { if ((await fetch(`${BASE}/privacy`)).ok) break; } catch {}
    if (i > 120) { console.error(devLog); throw new Error("wrangler dev didn't start"); }
    await sleep(500);
  }

  try {
    await scenario();
  } catch (e) {
    failures++;
    console.error(`${C.r}Simulator error: ${e.stack || e}${C.x}`);
    console.error(C.dim + devLog.split("\n").filter((l) => !l.includes("[wrangler:info]")).slice(-40).join("\n") + C.x);
  }

  writeFileSync(join(root, "dry-run-outbox.txt"), outboxLog.join("\n"));
  console.log(`\n${failures ? C.r : C.g}${C.b}${passes} checks passed, ${failures} failed.${C.x} Would-be messages: dms-bot/dry-run-outbox.txt`);
  if (keep) { console.log(`Dev server still running at ${BASE}/dashboard (password in .dev.vars). Ctrl+C to stop.`); await new Promise(() => {}); }
  stop();
  process.exit(failures ? 1 : 0);
}

async function scenario() {
  const day = 86_400_000;
  await fixture({
    media: [
      { id: "sim_reel_1", caption: "My free training guide 📘 comment GUIDE", timestamp: new Date(simNow() - 2 * day).toISOString(), permalink: "https://www.instagram.com/reel/SIMREEL1/" },
      { id: "sim_reel_2", caption: "Meal plan reel", timestamp: new Date(simNow() - day).toISOString(), permalink: "https://www.instagram.com/reel/SIMREEL2/" },
    ],
    follows: ["u_sam", "u_jo", "u_kim"],
  });

  step("Webhook security");
  const v = await api("GET", "/api/dms/setup");
  let r = await fetch(`${BASE}/api/dms/webhook?hub.mode=subscribe&hub.verify_token=${v.verify_token}&hub.challenge=12345`);
  check(r.status === 200 && (await r.text()) === "12345", "Meta's verification challenge is answered with the verify token from the dashboard");
  r = await fetch(`${BASE}/api/dms/webhook?hub.mode=subscribe&hub.verify_token=nope&hub.challenge=1`);
  check(r.status === 403, "Wrong verify token is refused");
  r = await webhook(commentEvt({ media: "sim_reel_1", from: "u_evil", username: "evil", text: "guide" }).payload, { sign: false });
  check(r.status === 401, "Webhook with a bad signature is rejected (401)");
  r = await fetch(`${BASE}/api/dms/automations`);
  check(r.status === 401, "Automation API needs the dashboard password");

  step("Create automation A with the CLI: watch sim_reel_1, keyword GUIDE, follow check, nudge 60 min");
  console.log(C.dim + cli(["--post", "https://www.instagram.com/reel/SIMREEL1/", "--keyword", "guide", "--link", "Get the guide=https://example.com/guide", "--message", "Here you go 👇", "--follow", "--name", "Free guide"]).trim().replace(/^/gm, "   ") + C.x);
  const A = (await api("GET", "/api/dms/automations")).automations.find((a) => a.name === "Free guide");
  check(A && A.media_id === "sim_reel_1", "Post URL resolved to its media ID");

  step('@alex (not a follower) comments "send me the GUIDE please"');
  const c1 = commentEvt({ media: "sim_reel_1", from: "u_alex", username: "alex", text: "send me the GUIDE please" });
  r = await webhook(c1.payload);
  check(r.status === 200, "Webhook answered 200 straight away");
  let out = await newOutbox();
  check(out.some((m) => m.kind === "public_reply" && A.replies.includes(m.body.message)), "Public reply picked from the reply list");
  const opening = out.find((m) => m.kind === "private_reply");
  check(opening && buttonsOf(opening)[0]?.title === "Send me the link", 'Private reply = opening DM with one "Send me the link" button');
  const tapPayload = buttonsOf(opening)[0]?.payload;

  step("Meta retries the same webhook");
  await webhook(c1.payload);
  out = await newOutbox();
  check(out.length === 0, "Same comment is handled exactly once — nothing sent twice");

  step("Comments that must be left alone");
  await webhook(commentEvt({ media: "sim_reel_1", from: "u_pat", username: "pat", text: "love this 🔥" }).payload);
  await webhook(commentEvt({ media: "sim_reel_1", from: ME, username: "my_account", text: "comment GUIDE below!" }).payload);
  await webhook(commentEvt({ media: "sim_reel_1", from: "u_old", username: "old", text: "guide", time: simNow() - 3 * 3_600_000 }).payload);
  await webhook(commentEvt({ media: "sim_reel_9", from: "u_x", username: "x", text: "guide" }).payload);
  out = await newOutbox();
  check(out.length === 0, "No messages for: no keyword, my own comment, a comment from before switch-on, an unwatched post");
  check((await runByText("love this 🔥"))?.reason === "No keyword in the comment", 'Activity shows "No keyword in the comment"');
  check(/before this automation was switched on/.test((await runByText("guide"))?.reason || ""), "Activity shows the pre-switch-on comment as left alone");
  check(!(await runByText("comment GUIDE below!")), "My own comment isn't even logged");

  step("Seen receipts, reactions, edits and my own echoes are ignored");
  await webhook(msgEvt("u_alex", { read: { mid: "x" } }));
  await webhook(msgEvt("u_alex", { reaction: { mid: "x", action: "react", reaction: "love" } }));
  await webhook(msgEvt("u_alex", { message_edit: { mid: "x", text: "guide", num_edit: 1 } }));
  await webhook(msgEvt(ME, { message: { mid: mid(), text: "guide", is_echo: true } }));
  check((await newOutbox()).length === 0, "Nothing sent");

  step('@alex taps "Send me the link" → follow check (not following) → ask #1');
  await webhook(tapEvt("u_alex", tapPayload));
  out = await newOutbox();
  const ask1 = out.find((m) => m.kind === "dm");
  check(ask1 && buttonsOf(ask1)[0]?.title === "I'm following", 'Asked to follow, with an "I\'m following" button');
  check(!out.some((m) => buttonsOf(m).some((b) => b.type === "web_url")), "No link yet");
  await webhook(tapEvt("u_alex", tapPayload));
  check((await newOutbox()).length === 0, "Tapping the old button again does nothing extra");

  step('@alex taps "I\'m following" but still isn\'t → ask #2');
  await webhook(tapEvt("u_alex", buttonsOf(ask1)[0].payload));
  out = await newOutbox();
  check(out.length === 1 && buttonsOf(out[0])[0]?.title === "I'm following", "Second (last) follow ask");

  step('@alex taps "I\'m following" again → link sent anyway (Instagram can lag behind a new follow)');
  await webhook(tapEvt("u_alex", buttonsOf(out[0])[0].payload));
  out = await newOutbox();
  const alexLink = out.find((m) => buttonsOf(m).some((b) => b.type === "web_url"));
  check(alexLink && buttonsOf(alexLink)[0].title === "Get the guide" && buttonsOf(alexLink)[0].url.includes("/go/"), "Link DM with a tracked /go/ button");
  check(/sent anyway/.test((await runByText("send me the GUIDE please"))?.reason || ""), "Activity explains it was sent after two asks");

  step('@sam (a follower) comments "Guide!" and taps → link straight away');
  await webhook(commentEvt({ media: "sim_reel_1", from: "u_sam", username: "sam", text: "Guide!" }).payload);
  out = await newOutbox();
  const samOpen = out.find((m) => m.kind === "private_reply");
  await webhook(tapEvt("u_sam", buttonsOf(samOpen)[0].payload));
  out = await newOutbox();
  const samLink = out.find((m) => buttonsOf(m).some((b) => b.type === "web_url"));
  check(out.length === 1 && samLink, "Follow confirmed → link DM, no follow ask");

  step("@sam opens the link");
  const goUrl = buttonsOf(samLink)[0].url;
  r = await fetch(goUrl, { redirect: "manual" });
  check(r.status === 302 && r.headers.get("location") === "https://example.com/guide", "/go/ redirects to the real URL");
  await sleep(300);
  check(!!(await runByText("Guide!"))?.clicked_at, "Click recorded");
  const tampered = goUrl.replace(/\/go\/([^.]+)\./, (_, p) => `/go/${p.slice(0, -2)}xx.`);
  r = await fetch(tampered, { redirect: "manual" });
  check(r.status === 404, "A forged/edited token is rejected");
  r = await fetch(goUrl, { redirect: "manual", headers: { "User-Agent": "facebookexternalhit/1.1" } });
  check(r.status === 302, "Link-preview bots are redirected but not counted");

  step("61 minutes later the cron runs → one nudge, only to the person who didn't click");
  await advance(61);
  check((await cron()) === 200, "Cron trigger ran");
  out = await newOutbox();
  check(out.length === 1 && out[0].target === "user:u_alex" && out[0].body.attachment.payload.text === "Just making sure you saw this 👇", "Nudge sent to @alex only (@sam clicked)");
  await advance(61);
  await cron();
  check((await newOutbox()).length === 0, "Only one nudge, ever");

  step('@jo DMs me "GUIDE" (no comment) → window already open → link straight away');
  await webhook(dmEvt("u_jo", "hey can I get the GUIDE"));
  out = await newOutbox();
  check(out.length === 1 && out[0].target === "user:u_jo" && buttonsOf(out[0])[0]?.type === "web_url", "Link DM sent, no button step");
  await webhook(dmEvt("u_jo", "thanks!"));
  check((await newOutbox()).length === 0, "A normal DM doesn't trigger anything");

  step("Automation B with the CLI: --direct --no-reply on sim_reel_2, keyword PLAN");
  console.log(C.dim + cli(["--post", "sim_reel_2", "--keyword", "plan", "--link", "Meal plan=https://example.com/plan", "--link", "Shopping list=https://example.com/list", "--message", "Your plan 🍽️", "--direct", "--no-reply", "--name", "Meal plan"]).trim().replace(/^/gm, "   ") + C.x);
  await webhook(commentEvt({ media: "sim_reel_2", from: "u_lee", username: "lee", text: "PLAN" }).payload);
  out = await newOutbox();
  check(out.length === 1 && out[0].kind === "private_reply" && buttonsOf(out[0]).length === 2 && buttonsOf(out[0]).every((b) => b.type === "web_url"), "No public reply; the private reply is the link DM with 2 link buttons");
  await advance(120);
  await cron();
  out = await newOutbox();
  check(!out.some((m) => m.target === "user:u_lee"), "No nudge in direct mode (no 24-hour window) — the only nudge here is @jo's from the DM flow");

  step("An account that can't receive buttons → plain text with the link");
  await fixture({ fail_next: { kind: "no_buttons", count: 1, onlyButtons: true } });
  await webhook(commentEvt({ media: "sim_reel_2", from: "u_old_app", username: "oldapp", text: "meal plan please" }).payload);
  out = await newOutbox();
  check(out.length === 1 && typeof out[0].body.text === "string" && out[0].body.text.includes("/go/"), "Fallback private reply is plain text containing the tracked links");

  step("Instagram rate limit → queued and retried by the cron, not dropped");
  await fixture({ fail_next: { kind: "rate_limit", count: 1 } });
  await webhook(commentEvt({ media: "sim_reel_2", from: "u_busy", username: "busy", text: "plan" }).payload);
  check((await newOutbox()).length === 0, "Nothing went out yet");
  check((await runByText("plan"))?.status === "queued", "Run is queued");
  await advance(16);
  await cron();
  out = await newOutbox();
  check(out.length === 1 && out[0].target.startsWith("comment:"), "Cron retried and sent the private reply");

  step("Over my own hourly private-reply limit → queued until next hour");
  await fixture({ hourly_limit: 0 });
  await webhook(commentEvt({ media: "sim_reel_2", from: "u_late1", username: "late1", text: "plan pls" }).payload);
  check((await newOutbox()).length === 0, "Held back");
  check(/Hourly private-reply limit/.test((await runByText("plan pls"))?.reason || ""), "Activity explains the hourly limit");
  await fixture({ hourly_limit: 750 });
  await advance(66);
  await cron();
  check((await newOutbox()).length === 1, "Sent once the next hour started");

  step("Automation C with the CLI (dms:next): waits for my next post mentioning RECIPE");
  console.log(C.dim + cli(["--keyword", "recipe", "--link", "Get the recipe=https://example.com/recipe", "--message", "Enjoy 🍝", "--name", "Recipe"]).trim().replace(/^/gm, "   ") + C.x);
  console.log(C.dim + cli(["--keyword", "workout", "--link", "Workout=https://example.com/workout", "--name", "Workout"]).trim().replace(/^/gm, "   ") + C.x);
  await fixture({
    media: [
      { id: "sim_reel_1", caption: "My free training guide", timestamp: new Date(simNow() - 2 * day).toISOString() },
      { id: "sim_reel_2", caption: "Meal plan reel", timestamp: new Date(simNow() - day).toISOString() },
      { id: "sim_reel_3", caption: "Pasta night! Comment RECIPE for the recipe", timestamp: new Date(simNow() + 60_000).toISOString(), permalink: "https://www.instagram.com/reel/SIMREEL3/" },
    ],
  });
  await advance(5);
  await cron();
  let autos = (await api("GET", "/api/dms/automations")).automations;
  check(autos.find((a) => a.name === "Recipe")?.media_id === "sim_reel_3", "Cron connected “Recipe” to the new post whose caption says recipe");
  check(!autos.find((a) => a.name === "Workout")?.media_id, "“Workout” keeps waiting (caption doesn't mention workout)");
  await webhook(commentEvt({ media: "sim_reel_3", from: "u_mia", username: "mia", text: "recipe pls!!" }).payload);
  check((await newOutbox()).length === 2, "Comment on the new post → public reply + opening DM");

  step("A trial reel that never shows up in the media list: first WORKOUT comment connects it");
  await webhook(commentEvt({ media: "sim_trial_7", from: "u_ty", username: "ty", text: "WORKOUT" }).payload);
  autos = (await api("GET", "/api/dms/automations")).automations;
  check(autos.find((a) => a.name === "Workout")?.media_id === "sim_trial_7", "“Workout” connected to the trial reel");
  check((await newOutbox()).length === 2, "…and that comment got its reply + opening DM");

  step("Catch-up: a GUIDE comment whose webhook never arrived");
  await fixture({ "comments:sim_reel_1": [{ id: "sim_lost_1", text: "guide please 🙏", timestamp: new Date(simNow() - 60_000).toISOString(), from: { id: "u_quiet", username: "quiet" } }, { id: c1.id, text: "send me the GUIDE please", timestamp: new Date(simNow() - 3_600_000).toISOString(), from: { id: "u_alex", username: "alex" } }] });
  await cron();
  out = await newOutbox();
  check(out.length === 2 && out.every((m) => m.target === "comment:sim_lost_1"), "Missed comment answered (reply + opening DM); the one already handled is skipped");
  await cron();
  check((await newOutbox()).length === 0, "Next cron doesn't answer it again");

  step("The 24-hour window: no nudge once it has (nearly) closed");
  await webhook(commentEvt({ media: "sim_reel_1", from: "u_kim", username: "kim", text: "the guide" }).payload);
  out = await newOutbox();
  await webhook(tapEvt("u_kim", buttonsOf(out.find((m) => m.kind === "private_reply"))[0].payload));
  await newOutbox();
  // Jump to 5 minutes before the window closes (inside the 10-minute margin) before the nudge goes out.
  await advance(24 * 60 - 5);
  await cron();
  out = await newOutbox();
  check(!out.some((m) => m.target === "user:u_kim"), "Nudge skipped: within 10 minutes of the 24-hour cut-off");
  check(/window closed/.test((await runByText("the guide"))?.reason || ""), "Activity says why");

  step("Dashboard data");
  autos = (await api("GET", "/api/dms/automations")).automations;
  for (const a of autos) console.log(`   ${a.name.padEnd(11)} ${a.funnel.comments} comments → ${a.funnel.dms} DMs → ${a.funnel.taps} taps → ${a.funnel.links} links → ${a.funnel.clicks} clicks${a.funnel.dm_triggers ? `  (+${a.funnel.dm_triggers} by DM)` : ""}`);
  const fa = autos.find((a) => a.name === "Free guide").funnel;
  check(fa.comments === 4 && fa.clicks === 1, "Free guide funnel counts comments and clicks");
  const u = await api("GET", "/api/dms/usage");
  console.log(`   ${C.dim}usage today: ${u.today.requests} requests, ${u.today.d1_writes} D1 rows written, ${u.today.ig_calls} Instagram calls${C.x}`);
  check(u.today.requests > 0 && u.today.d1_writes > 0, "Usage gauges are being counted");
  r = await fetch(`${BASE}/dashboard`, { headers: { Authorization: `Bearer ${PASSWORD}` } });
  check(r.status === 200 && (await r.text()).includes("Comment → DM"), "Dashboard page loads with the password");
  for (const p of ["/privacy", "/data-deletion"]) check((await fetch(BASE + p)).status === 200, `${p} is public`);
}

main();
