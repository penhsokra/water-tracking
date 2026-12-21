# Water Tracking as a Telegram bot + Mini App

This guide explains how to run Water Tracking inside Telegram. The bot sends reminder messages at your schedule times, **even when Telegram or the app is closed**. Each reminder has a **✓ Done** button, and the full app opens inside Telegram as a Mini App.

The same code still works as a plain website. Opened in a normal browser, it behaves exactly as before.

There are two ways to host it:

| | **Vercel** (section A) | **Your own server** (section B) |
|---|---|---|
| Runs as | Serverless functions in `api/` | One Node process (`npm start`) |
| Telegram updates | Webhook → `/api/telegram` | Long polling |
| Reminders | A scheduler calls `/api/cron` every minute | Built-in timer (every 30 s) |
| Data | Upstash Redis | JSON files in `DATA_DIR` |

## How it works

```
 Telegram app                      Vercel                                   Telegram Bot API
┌───────────────────────┐ HTTPS   ┌──────────────────────────────────┐     ┌──────────────────┐
│ Mini App (index.html) │ ──────► │ static files (public/)           │     │                  │
│  same UI as the web   │ ◄────── │ /api/state     sync (signed)     │     │                  │
└───────────────────────┘         │ /api/telegram  bot commands  ◄───┼──── │ webhook          │
 Chat with the bot ◄───────────── │ /api/cron      reminders     ────┼───► │ sendMessage      │
  💧 Time to drink 250 ml         └───────────────┬──────────────────┘     └──────────────────┘
  [✓ Done · 250 ml] [📱 Open]       every minute ▲ │
                                  cron-job.org ──┘ ▼ Upstash Redis (user data)
```

- **One set of rules.** The server uses the app's own code for validation, progress, schedule status and reminder rules. A drink is never counted twice, even if you tap ✓ Done in the chat *and* check the item in the app.
- **Sync.** Inside Telegram, the app downloads your data when it starts and uploads each change. Drinks you record from bot messages appear in the app as soon as it's opened or focused again. If both sides change at once, the server keeps all the drinks from both. Simultaneous requests never overwrite each other: Redis saves only if nobody else saved first, and otherwise the change is retried.
- **Security.**
  - Mini App requests carry Telegram's signed launch data, which the server checks with your bot token. Users can only read or write their own data.
  - The webhook accepts only requests that carry your `WEBHOOK_SECRET`, and `/api/cron` only those that carry your `CRON_SECRET`.
  - Only `index.html`, `css/`, `js/` and `assets/` are published. The server code, `.env` and data never are.
- **Time zones.** The app tells the server your time zone. Reminders and day boundaries follow your local time, not the server's.

---

## A. Deploy on Vercel

You need:
- a Vercel account (Hobby is fine);
- your bot token from @BotFather;
- Node.js 22.9+ on your computer, to run one setup command.

### A1. Create the project

Deploy the `my-water` folder:

- **From GitHub:** push the code and import the repository in Vercel. If `my-water` is a subfolder of the repository, set **Root Directory** to `my-water`. Leave Framework Preset as **Other**. `vercel.json` already sets the build command and output folder.
- **Or with the CLI:** run `npx vercel` inside `my-water`.

The build copies only the web app into `public/`, and the three functions in `api/` are deployed automatically.

### A2. Add the database (Upstash Redis)

1. In the project, open **Storage** and choose **Create Database**. Pick **Upstash → Redis** (free plan) and connect it to this project.
2. This sets `KV_REST_API_URL` and `KV_REST_API_TOKEN` for you.
   - If you chose a custom prefix, the names will differ. Make sure the two values are available under those exact names, or as `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN`.

Vercel functions have no lasting disk. Without Redis, the API answers "Server is not configured" and the logs explain what is missing.

### A3. Set environment variables

Open **Settings → Environment Variables** and add these for **Production**. Mark them **Sensitive**.

| Variable | Value |
|---|---|
| `BOT_TOKEN` | Your token from @BotFather |
| `WEBHOOK_SECRET` | A random string, generated with the command below |
| `CRON_SECRET` | A different random string |
| `PUBLIC_URL` | Optional: `https://<your-domain>/`. It defaults to the project's production domain. |

Generate each secret with:

```bash
node -e "console.log(require('crypto').randomBytes(24).toString('hex'))"
```

Then **redeploy**: Deployments → ⋯ → Redeploy. Environment variables only apply to new deployments.

> Never paste the token into chats, issues or code. If it leaks, use **/revoke** in @BotFather, update `BOT_TOKEN` in Vercel, redeploy and repeat step A4.

### A4. Connect the bot to Vercel (once)

On your computer, inside `my-water`, create `.env` (it is git-ignored and never deployed) with the same values:

```
BOT_TOKEN=…
PUBLIC_URL=https://your-app.vercel.app/
WEBHOOK_SECRET=…same as in Vercel…
```

Then run:

```bash
npm run telegram:setup
```

```
✓ @your_bot now receives updates at https://your-app.vercel.app/api/telegram
✓ Menu button opens https://your-app.vercel.app/
```

This command:
- registers the webhook with your secret;
- sets the commands `/today`, `/reminders` and `/start`;
- sets the **Water Tracking** menu button.

Run it again if the domain or `WEBHOOK_SECRET` changes.

Use the **production** domain. Preview deployment URLs can be protected by Vercel login, which Telegram cannot get past.

### A5. Schedule the reminders

Something must call `/api/cron` regularly. Each call sends whatever reminders are due.

**Vercel Hobby (free).** Vercel's own cron jobs run at most once a day on Hobby, which is too slow, so use a free external scheduler such as [cron-job.org](https://cron-job.org):

1. Create a cron job with:
   - **URL:** `https://your-app.vercel.app/api/cron`
   - **Schedule:** every minute. Every 5 minutes also works; reminders are then up to 5 minutes late.
   - **Request header:** `Authorization` = `Bearer <your CRON_SECRET>`. In cron-job.org this is under *Advanced → Headers*.
2. Save it and check the job's history. A successful call returns `{"ok":true,"sent":0}`. A `401` means the header doesn't match `CRON_SECRET`.

**Vercel Pro.** You can use Vercel's cron instead. Add this to `vercel.json` and redeploy; Vercel sends the `CRON_SECRET` header for you:

```json
"crons": [{ "path": "/api/cron", "schedule": "* * * * *" }]
```

Don't add a per-minute cron on Hobby: the deployment will fail.

Reminders are sent at most once each and up to 10 minutes late, so a delayed or missed scheduler run still delivers them.

To test by hand:

```bash
curl -H "Authorization: Bearer <CRON_SECRET>" https://your-app.vercel.app/api/cron
```

### A6. Try it

Open your bot in Telegram and send **/start**. Then tap **Water Tracking**, go to **Settings → Schedule & reminders** and turn on **Enable reminders**.

### Costs and limits

- **Per-minute schedule:** about 43,000 function calls a month, well within Hobby's included usage.
- **Database use per check:** when nothing is due, a check makes only 2 Redis requests (list the users, then read them all at once). It writes only for users who have a reminder due.
- **Upstash plan:** check that its monthly request limit covers your usage. Every 5 minutes uses five times fewer requests.

---

## B. Run on your own server (VPS, Render, Railway…)

You need:
- **Node.js 22.9 or newer.** There are no npm packages to install.
- **A public HTTPS URL** for the server. Telegram only opens Mini Apps over HTTPS.
- **Persistent storage** for `DATA_DIR`, such as a VPS disk or a volume. Alternatively, set the Upstash variables and the server uses Redis.
- **One running instance only.** Long polling with the same token from two places conflicts.
- **Not the same token as a Vercel deployment.** `npm start` removes the webhook. If you do run it, run `npm run telegram:setup` again afterwards.

```bash
cp .env.example .env     # set BOT_TOKEN, PUBLIC_URL, PORT, DATA_DIR
npm start
```

```
[http] listening on :3000 (file store, 0 users)
[bot] @your_bot ready (long polling)
```

When it starts, the server switches the bot to long polling, sets the commands and the menu button, and checks reminders every 30 s.

**VPS.** Put Caddy or nginx in front for HTTPS:

```bash
# Caddyfile: HTTPS certificate is automatic
water.example.com {
    reverse_proxy 127.0.0.1:3000
}
```

To keep it running after reboots, use a systemd service:

```ini
# /etc/systemd/system/my-water.service
[Service]
WorkingDirectory=/opt/my-water
ExecStart=/usr/bin/npm start
Restart=always
EnvironmentFile=/opt/my-water/.env

[Install]
WantedBy=multi-user.target
```

**Render or Railway.**
- Start command: `npm start`.
- Add the environment variables.
- Attach a persistent disk and point `DATA_DIR` at it; without one, data is lost on every deploy.
- Free tiers that sleep when idle stop the reminders, so use an always-on plan.

**Health check:** `GET /health` returns `ok`.

---

## Using the bot

| In the chat | What happens |
|---|---|
| **/start** | Welcome message and an **Open Water Tracking** button. Needed once so the bot is allowed to message you. |
| **/today** | Progress (e.g. `750 / 1,500 ml (50%)`) with **+250 ml** / **+500 ml** buttons. |
| **/reminders** | Turn reminders on or off. |
| Reminder message | `💧 Time to drink 250 ml · 10:00 AM · Mid-morning` with **✓ Done**. A second tap is not counted. A reminder from an earlier day is refused. |
| Menu button **Water Tracking** | Opens the full app: progress, quick add, schedule, history and settings. |

Inside Telegram, the browser's sound and notification options are hidden because the bot delivers the reminders.

Reminders follow **Today's schedule**: your own list, or the one generated by **Every interval**.
- Completed and paused items are skipped.
- Nothing is sent after the daily goal is reached.
- Each reminder is sent at most once.

If a user blocks the bot, it stops messaging them until they send /start again. Telegram sometimes repeats an update; repeats are ignored, so a button tap is never counted twice.

## Data

| Storage | Where | Backup / delete |
|---|---|---|
| Upstash Redis | `mywater:user:<telegram-user-id>` (JSON) and `mywater:users` | Use Upstash's backup/export. To delete a user, remove their `mywater:user:<id>` and `mywater:rev:<id>` keys and remove the id from `mywater:users`. |
| Files | `DATA_DIR/<telegram-user-id>.json` | Copy the folder. To delete a user, stop the server and remove their file. |

## Testing

```bash
npm test                         # 72 unit tests: app logic + server (auth, sync merge, bot, stores, webhook, cron)
node tests/e2e-telegram.mjs      # Mini App + server + bot end to end, with a fake Telegram (offline)
```

## Troubleshooting

| Problem | Fix |
|---|---|
| The bot doesn't answer (Vercel) | Run `npm run telegram:setup` and read "Last webhook error". Check that `WEBHOOK_SECRET` matches in Vercel and `.env`, and that you redeployed after setting variables. |
| "Server is not configured" (Vercel) | Open the function's logs. A variable is missing: `BOT_TOKEN`, `WEBHOOK_SECRET`, `CRON_SECRET` or the Redis variables. Add it and redeploy. |
| No reminders | Is the cron job running and getting `200`? You must have sent /start, and reminders must be on. Check that the schedule has unchecked times left today and that the goal isn't reached yet. |
| `/api/cron` returns 401 | The header must be exactly `Authorization: Bearer <CRON_SECRET>`. |
| "Open Water Tracking" shows an error page | `PUBLIC_URL` must be the exact public **https** URL. On Vercel, use the production domain. |
| App says "Could not sync with the Water Tracking bot" | The server is unreachable or not configured. Changes are kept on the device and sync later. |
| "Session expired" | Close the Mini App and open it again (Telegram launch data is valid for 24 h). |
| `Another instance is polling…` / webhook removed | A local `npm start` used the same token. Stop it and run `npm run telegram:setup` again. |
| The token leaked | Use **/revoke** in @BotFather. Put the new token in Vercel (or `.env`), redeploy and rerun setup. |
