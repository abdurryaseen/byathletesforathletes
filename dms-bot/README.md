# Comment → DM bot (your own ManyChat)

Someone comments a keyword on your reel. They get a public reply under the comment and a DM with your link, and you don't have to do anything.
It runs 24/7 as a Cloudflare Worker on the **free plan** and uses only **Meta's official Instagram API** (Instagram API with Instagram Login, `graph.instagram.com`).

```
comment "GUIDE" ─► public reply ("Sent you a DM 📩")
                └► private reply: opening DM  [Send me the link]
                        tap ─► (follow check?) ─► link DM  [Get the guide] → /go/<signed token> → your URL
                                                   └─ no click after 60 min ─► one nudge (only inside the 24 h window)
DM "guide" ─────────────────────────────────────► link DM straight away
```

## What it costs: nothing

| Piece | Plan | Limit we stay under |
|---|---|---|
| Cloudflare Workers | Free, no card | 100,000 requests/day, 10 ms CPU/request, 50 outbound calls per run |
| Cloudflare D1 | Free | 100,000 rows written/day, 5 million rows read/day, 5 GB |
| Cron Trigger (`*/5 * * * *`) | Free | 5 cron triggers per account (this uses 1) |
| `*.workers.dev` URL | Free | — |
| Meta developer app + Instagram API | Free | ~750 private replies/hour (queued above that) |
| Cloudflare GraphQL Analytics (optional) | Free | — |

Nothing in this project needs a paid plan. Meta answers the webhook in a few milliseconds of CPU, and all the sending runs after the response in `ctx.waitUntil`. The dashboard shows how close you are to each daily limit.
If you ever add a custom domain, that's the one thing that costs money (a domain registration). A `workers.dev` URL works fine without one.

## Setup (about 30 minutes)

You need: an Instagram **Professional** account (Business or Creator), a Facebook login for Meta's developer site, and Node.js 20+ on your computer.

### 1. Cloudflare: account, database, first deploy

1. Make a free account at <https://dash.cloudflare.com/sign-up>. When it asks for a plan, choose **Free**. No card is needed.
2. On your computer:

```bash
cd dms-bot
```

```bash
npm install
```

```bash
npx wrangler login
```

```bash
npx wrangler d1 create ig-dms
```

3. Copy the `database_id` it prints into `wrangler.toml` (replacing the `0000…` placeholder), then create the tables:

```bash
npm run db:migrate:remote
```

4. Set the dashboard password (pick a long one; it protects the dashboard and the automation API):

```bash
npx wrangler secret put DASHBOARD_PASSWORD
```

5. Deploy:

```bash
npm run deploy
```

Wrangler prints your URL, for example `https://ig-dms.<your-subdomain>.workers.dev`. Put that URL in `wrangler.toml` as `PUBLIC_URL`. While you're there, set `OWNER_CONTACT` (an email address or URL shown on the privacy page). Then deploy again.

### 2. Meta: create the app

1. Go to <https://developers.facebook.com/apps> → **Create app**.
2. Use case: **Manage messaging & content on Instagram**. Give it any name. Business portfolio: optional.
3. **App settings → Basic**: copy the **App secret** (click Show), then:

```bash
npx wrangler secret put APP_SECRET
```

4. In the use case's **Permissions** list, make sure these two are added:
   - `instagram_business_manage_comments`
   - `instagram_business_manage_messages`

   (`instagram_business_basic` is included automatically.)

### 3. Meta: connect Instagram, token and webhooks

New Meta apps use **API setup with Unified login** (Meta removed "API setup with Instagram login" for new apps). It is still Meta's official Instagram API; the bot talks to `graph.facebook.com` with your Instagram account ID (`IG_API = "unified"` in `wrangler.toml`; older apps can set `"instagram"`).

App → **Use cases** → **Manage messaging & content on Instagram** → **Customize** → **API setup with Unified login**:

1. **Configure your app** → **Create new configuration** → **Use this configuration**. Redirect URL: `https://<your worker>/auth/callback` → **Save**.
2. **Generate access tokens** → **Add account** → invite your Instagram account as an **Instagram Tester**, then accept it on instagram.com: **Settings → Website permissions → Apps and websites → Tester Invites**. Back in Meta, **Generate token** and copy it (shown once; it doesn't expire). Save it as the Worker secret `IG_TOKEN` (Cloudflare dashboard → Workers & Pages → ig-dms → Settings → Variables and Secrets → Add → Secret).
3. **Configure webhooks**: paste the Callback URL and Verify token from the dashboard's Setup panel → **Verify and save**, and subscribe to `comments`, `messages` and `messaging_postbacks`. The bot then subscribes your account itself (`/subscribed_apps`); the Setup panel shows "Account subscribed", with a **Subscribe now** button.

Meta notes a temporary limitation: if the Instagram account is shared without its linked Facebook Page, `messages`/`messaging_postbacks` webhooks may not arrive (comments still do). If button taps never show up, either include the linked Facebook Page when you connect (a configuration with `pages_show_list`), or use `--direct` automations, which only need the comments webhook.

### 4. Meta: privacy policy, data deletion, go Live

1. **App settings → Basic**:
   - **Privacy policy URL**: `https://ig-dms.<you>.workers.dev/privacy`
   - **User data deletion**: choose "Data deletion instructions URL" and use `https://ig-dms.<you>.workers.dev/data-deletion`. You can use the callback URL `…/api/dms/data-deletion` instead; it deletes the person's records automatically.
   - Pick a category and add an app icon, then **Save changes**.
2. Switch the app mode at the top from **Development** to **Live**.

In Development mode, Meta only sends webhooks for people who have a role on the app, so your second test account won't trigger anything until the app is Live. If, once Live, comments from ordinary accounts still don't arrive, open **App Review → Permissions and features** and request **Advanced Access** for the two permissions above. App Review is free, but Meta may ask you to verify the business first.

### 5. On your phone: allow message access

Instagram app → **Settings and activity → Messages and story replies → Message controls → Connected tools → Allow access to messages** → on.
Without this, the private replies and DMs are refused.

### 6. Test it safely

1. Post (or pick) a reel that **nothing else is watching**. **Never run ManyChat and this bot on the same post**, or people get two DMs. Pause ManyChat's automation for a post before you point this bot at it.
2. Create an automation, either on the dashboard (**New automation**) or from the command line (below).
3. From a **second Instagram account**, comment the keyword. Within a few seconds you should see the public reply, then the DM. Tap the button, then open the link. Each step appears in the dashboard's **Recent activity** and in the funnel.

Comments made before you switched an automation on are left alone on purpose (ManyChat or you may already have answered them).

### 7. Optional: exact CPU and request numbers on the dashboard

The bot counts its own requests and database writes. Cloudflare's CPU time can only come from Cloudflare's analytics API (free):

1. Cloudflare dashboard → **My Profile → API Tokens → Create token → Custom token**. Give it the permissions **Account → Account Analytics → Read** and **Account → D1 → Read**. Nothing else.
2. Put your **Account ID** (on the Workers overview page) in `wrangler.toml` as `CF_ACCOUNT_ID`, and the D1 database ID in `CF_D1_DATABASE_ID`. Then:

```bash
npx wrangler secret put CF_API_TOKEN
```

```bash
npm run deploy
```

## Command line

The command line talks to your deployed worker. Create `dms-bot/.dms.json` (it's git-ignored):

```json
{ "url": "https://ig-dms.<you>.workers.dev", "password": "<your dashboard password>" }
```

Wait for your **next post** whose caption mentions the keyword:

```bash
npm run dms:next -- --keyword guide --link "Get the guide=https://example.com/guide" --message "Here you go 👇"
```

Watch a post that's already up, with a follow check:

```bash
npm run dms:next -- --post https://www.instagram.com/reel/ABC123/ --keyword guide --link "Get the guide=https://example.com/guide" --follow
```

| Option | What it does |
|---|---|
| `--keyword <k>` | Keyword; repeat it or comma-separate. Leave it out to trigger on any comment. |
| `--link "Text=URL"` | Link button, 1–3 of them. Button text can be 20 characters at most. |
| `--message <text>` | Text of the link DM. |
| `--post <url or id>` | Watch an existing post. Without it, the automation waits for your next post. |
| `--direct` | No opening DM: the link DM is the private reply itself. Follow check and nudge are skipped. |
| `--follow` | Ask them to follow before sending the link. |
| `--no-reply` | No public reply under the comment. |
| `--reply <line>` | Public reply line; repeat it to give a rotation. |
| `--opening <text>`, `--button <text>` | Opening DM text and button. |
| `--nudge <minutes>` | Nudge if no link was opened (default 60, 0 = off). |
| `--no-dm-trigger` | Don't trigger when someone DMs the keyword. |
| `--name`, `--paused` | Dashboard name; create it switched off. |
| `--list` | List automations with their funnels. |
| `--delete <id>`, `--pause <id>`, `--resume <id>` | Manage existing automations. |

## Dry run and simulator

```bash
npm run simulate
```

This starts the worker locally with `DMS_DRY_RUN=1` on a fresh local database. It fires **signed** fake Instagram webhooks through every step (comment, retry, taps, follow asks, click, nudge, keyword DM, direct mode, plain-text fallback, rate limit, hourly queue, next post, trial reel, catch-up, 24-hour window) and checks each result.
Nothing is sent: would-be messages go to the local `outbox` table and to `dms-bot/dry-run-outbox.txt`.
Add `--keep` to leave the server running and look at the dashboard at `http://127.0.0.1:8799/dashboard` (the password is in `.dev.vars`).
`npm test` runs the keyword-matching unit tests.

To run a deployed worker in dry-run mode, set `DMS_DRY_RUN = "1"` in `wrangler.toml` and deploy.

## How it follows Instagram's rules

| Rule | How it's handled |
|---|---|
| One private reply per comment, within 7 days | Each comment gets one row with a unique `c:<comment_id>` key; older than 7 days → skipped with the reason. |
| 24-hour window after a tap or message (10-minute margin) | Every tap or message stores `window_expires_at`. The link, follow asks and nudges only go out while it has more than 10 minutes left. |
| ~750 private replies/hour | An atomic per-hour counter in D1. Over it, the comment is **queued** and the cron sends it next hour. Instagram rate-limit errors are also queued. Nothing is dropped. |
| Webhook retries and duplicates | Comments and keyword DMs are deduplicated by their ID (`INSERT OR IGNORE`); button taps by message ID. The catch-up job skips comments that were already handled. |
| Your own comments and replies | Ignored (matched against your account ID and username). |
| Comments from before switch-on | Left alone, logged as "made before this automation was switched on". |
| Accounts that can't receive buttons | Fallback to plain text with the tracked link in it. |
| Seen receipts, reactions, edits, echoes | Ignored. |

Keyword matching is case-insensitive and whole-word ("send me the GUIDE please" matches `guide`; "guidebook" doesn't). Multi-word keywords match as a phrase, and fancy Unicode fonts like 𝐆𝐔𝐈𝐃𝐄 count. A keyword DM also goes through the follow check if the automation has one, so following stays required whichever way people ask.

## Security

- The webhook checks Meta's `X-Hub-Signature-256` with your app secret; anything unsigned gets a 401.
- `/go/<token>` links are signed (HMAC-SHA256 with a key derived from the app secret), so clicks can't be forged and the redirect can't be pointed at another site. Link-preview bots are redirected but not counted.
- The dashboard and `/api/dms/*` need the password. Only the webhook, `/go/`, `/privacy`, `/data-deletion` and Meta's deletion callback are public.
- `IG_TOKEN`, `APP_SECRET`, `DASHBOARD_PASSWORD` and `CF_API_TOKEN` are Worker secrets. They are never logged, never returned by the API, and never committed (`.dev.vars` and `.dms.json` are git-ignored). The weekly-refreshed token is stored in D1 encrypted with AES-GCM, using a key derived from the app secret. If you put a new `IG_TOKEN`, it replaces the stored one.

## Files

```
src/index.ts        routes (Hono): webhook, /go, dashboard, API, legal pages, cron entry
src/webhook.ts      turns Meta's payload into jobs (comments, messages, postbacks)
src/flow.ts         the flow: matching, replies, taps, follow check, links, nudges, retries, next post, catch-up
src/ig.ts           Instagram API client + dry-run outbox
src/cron.ts         every 5 minutes: nudges, retries, next-post connect, catch-up, token refresh, cleanup
src/automations.ts  automation settings + validation (20-character buttons, 1–3 links…)
src/dashboard.html  the dashboard
migrations/         D1 schema
scripts/dms.mjs     command line
scripts/simulate.mjs dry-run simulator
```
