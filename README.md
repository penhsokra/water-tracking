# Water Tracking – Daily Water Reminder & Tracker

A simple, mobile-friendly web app for building a daily water-drinking routine:
one-tap tracking, a daily drinking checklist, reminders with sound and browser
notifications, a configurable daily goal and a day-by-day history.

It is built with **plain HTML5, CSS3 and vanilla JavaScript (ES modules)**. It has
no frameworks, no build step, no backend and no dependencies. All data stays in the
browser's LocalStorage.

---

> **Telegram:** Water Tracking can also run as a Telegram bot + Mini App. The bot sends reminder messages even when the app is closed. It can be hosted on **Vercel** (serverless + Upstash Redis) or on any Node server. See **[TELEGRAM.md](TELEGRAM.md)** for setup and deployment.

## Features

| Area | What it does |
|---|---|
| **Daily progress** | Circular progress ring, total vs goal, % completed, remaining ml, drinks today. |
| **Quick add** | `+250 ml`, `+500 ml` and **Custom** amount (1–3,000 ml). Each add shows a success toast with **Undo**. |
| **Drinking schedule** | A checklist with the default plan (6 × 250 ml = 1,500 ml). You can check items off, add, edit, delete or pause them, or restore the defaults. Each item shows a *Due now*, *Upcoming*, *Done* or *Paused* status. |
| **Schedule & reminders** | Choose **My schedule** (your own hand-edited list) or **Every interval**, which generates Today's schedule from a start time, an end time and an interval, and splits your daily goal evenly across the drinks. Reminders always fire at the times in Today's schedule, so the checklist and the reminders match. They use an in-page banner, a sound (Web Audio API) and browser notifications (Notification API). The section shows whether notifications are allowed, when the next reminder is due, and has *Test sound* and *Test notification* buttons. |
| **Daily goal** | Change the target (250–10,000 ml). Progress uses the new goal right away. |
| **History** | Today's drinks (each one can be deleted), plus previous days. Each day shows the amount drunk against that day's goal, the number of drinks, schedule sessions completed and whether the goal was reached. A 7-day summary shows goal days and the daily average. |

## Screens

- **Home** shows today's progress and quick add, then a tabbed card: **Today's schedule** | **History**. The schedule tab shows how many items are done (e.g. `2/6`). The tabs work with a mouse and with the arrow keys. A small status link under the progress ring shows the next reminder (for example "Next reminder 4:00 PM") and opens Settings.
- **Settings** (gear icon in the header, or `#settings` in the URL) holds **Reminders** and **Daily goal**. Use **Back**, the gear icon or **Esc** to return.

Both screens are in the same `index.html` and switch by URL hash, so the page never reloads and reminders keep running on either screen.

## Running the app

ES modules **do not load from `file://`**, so double-clicking `index.html` will
not work. Serve the folder over HTTP using any one of these:

```bash
# Node (no install needed — uses the bundled dev server)
node tests/serve.mjs . 5173          # then open http://localhost:5173

# or Python
python -m http.server 5173

# or npx
npx serve .
```

Or use the VS Code **Live Server** extension and choose "Open with Live Server".

Browser notifications need a **secure context**: `https://…` or `http://localhost`.
They will not work from a LAN IP over plain HTTP. In that case the permission
status shows "Needs HTTPS or localhost".

**Supported browsers:** current Chrome, Edge, Firefox and Safari (desktop and mobile).

## Deployment

The app is a static site, so you can upload the `my-water/` folder to any static
host. All of these serve HTTPS, which notifications need:

- **GitHub Pages:** push the folder to a repo and enable Pages (Settings → Pages → deploy from branch).
- **Netlify / Vercel / Cloudflare Pages:** drag and drop the folder, or connect the repo. There is no build command, and the publish directory is the folder itself.
- **Any web server** (nginx, Apache, IIS): copy the files. Make sure `.js` is served as `text/javascript`.

The `tests/` folder is only for development. You can leave it out of a deployment.

## How reminders work (limitations)

Reminders run on a timer **inside the open page**:

- They only work **while the page is open** in a tab. The tab can be in the background.
- If the browser is closed or the device sleeps, **no reminders are sent**. Browsers may also delay timers in background tabs. Each reminder still fires if it is less than 10 minutes late. After that it is skipped, so you never get a burst of old reminders.
- The app does **not** use a service worker or push server, so it cannot wake the device or notify you when the page is closed.
- Sound can only play after you have clicked or tapped the page once. This is the browser's autoplay rule.
- Some mobile browsers (notably Chrome on Android) only allow notifications from a service worker. On those, the in-page banner and sound still work, and *Test notification* tells you the browser refused.

**Duplicate protection.** Each reminder has a stable key (the schedule item and its
time). Keys that have fired are saved per day in LocalStorage, so a
refresh or a second open tab won't repeat a reminder. Notifications share one
`tag`, so they replace each other instead of stacking. The whole app runs **one**
heartbeat timer, and a guard stops a second one from starting.

**One schedule, two ways to build it.**
- *My schedule:* your own list. Add, edit, delete or pause items in Today's schedule.
- *Every interval:* Today's schedule is generated from the start time, end time and interval. For example, 7:00 AM–5:00 PM every hour gives 11 drinks. Your daily goal is split evenly across them in 10 ml steps, and the amounts add up to the goal exactly. Changing the times, interval or goal regenerates the list. While it's active, the list can't be edited on the home screen; a "Change in Settings" link is shown instead. Your own list is saved (`mywater_schedule_backup`) and comes back when you choose *My schedule* again. Generated items have ids based on their time, so a drink you already checked stays checked when the list is regenerated.

**Smart skipping.** Reminders fire only at the times in Today's schedule. Completed and paused items are skipped, and no reminders are sent once the daily goal is reached.

## No double counting: one data set

Every drink is **one `WaterEntry`** in `mywater_entries`, whether it came from a quick-add
button, a custom amount or a schedule checkbox. All totals are computed from that one list.

- Checking a schedule item creates exactly one entry with `source: "schedule"`
  and its `scheduleItemId`. Unchecking it removes that entry.
- The schedule stores **no completion flags**. An item counts as "done today" only when
  an entry for today points to it. This means:
  - the checklist resets at local midnight with no extra code, and
  - a schedule item can never be counted twice. This is enforced when the entry is
    added and again whenever data is loaded.

## Data model (LocalStorage)

| Key | Contents |
|---|---|
| `mywater_entries` | `WaterEntry[]`: `{ id, amountMl, timestamp (ISO), date ("YYYY-MM-DD", local), source ("quick_add" \| "custom" \| "schedule"), scheduleItemId }` |
| `mywater_schedule` | `ScheduleItem[]`: `{ id, time ("HH:MM"), amountMl, description, enabled }` |
| `mywater_goal` | `{ targetMl }` |
| `mywater_reminders` | `{ enabled, soundEnabled, notificationEnabled, mode ("schedule" \| "interval"), startTime, endTime, intervalMinutes }` |
| `mywater_history` | `{ [date]: { date, totalMl, drinks, scheduleCompleted, scheduleTotal, goalMl, achieved } }` |
| `mywater_reminder_log` | `{ date, keys[] }`: reminders already sent today |
| `mywater_schedule_backup` | Your own `ScheduleItem[]`, kept while "Every interval" generates the schedule (absent otherwise) |

- **Time zones and dates.** Days are always the user's *local* calendar day. Each entry
  stores the local `date` it was recorded on, so it stays on that day even if the
  time zone changes later.
- **Daily reset.** The app checks for a date change on every heartbeat and whenever the
  tab becomes visible again. On a new day, the checklist and totals start at zero.
  Earlier days stay untouched.
- **History.** A summary for each day is saved with *that day's* goal, so changing the
  goal later doesn't rewrite the past. Detailed entries are kept for 180 days. Daily
  summaries are kept indefinitely.
- **Corrupt data.** Every value read from storage is validated. Invalid JSON, wrong
  types and out-of-range values are dropped or replaced with defaults instead
  of crashing the app. If storage is blocked or full, the app shows a warning.
- **Multiple tabs.** Open tabs listen for `storage` events and reload, so they stay in sync.

## Project structure

```
my-water/
├── index.html               semantic page structure (no inline JS)
├── css/
│   ├── style.css            design tokens (CSS variables) + mobile-first styles
│   └── responsive.css       breakpoints: ≤380px, ≥600px, ≥960px (two-column desktop)
├── js/
│   ├── app.js               bootstrap, wiring, toast, single heartbeat, day rollover, tab sync
│   ├── water-tracker.js     WaterTracker (entries, goal, progress) + progress/quick-add/goal views
│   ├── drinking-schedule.js DrinkingSchedule (items, complete/uncomplete) + checklist view
│   ├── reminder.js          reminder logic, SoundPlayer (Web Audio), notifications, settings view
│   ├── storage.js           the only LocalStorage access + validation/sanitizing
│   ├── history.js           HistoryManager (daily summaries) + history view
│   └── utils.js             date/time/format helpers, safe DOM builder
├── assets/icons/            icons.svg sprite (Material-style icons) and app icon
├── js/telegram.js           Telegram Mini App mode: launch detection, sync with the bot server
├── server/                  Telegram bot server (Node 22, no dependencies) — see TELEGRAM.md
│   ├── index.js             own-server entry point (HTTP + long polling + reminder timer)
│   ├── runtime.js           builds store + bot from environment variables
│   ├── handlers.js          Request→Response handlers: /api/state, webhook, cron
│   ├── http.js              Node HTTP server: static files + /api/state
│   ├── bot.js               Bot API client, commands, buttons, reminder check, polling/webhook setup
│   ├── core.js              per-user state, sync merge, reminders (reuses js/ modules)
│   ├── store.js             async store interface; file store (one JSON per user) + memory store
│   ├── redis-store.js       Upstash Redis store (REST, compare-and-set) for Vercel
│   └── telegram-auth.js     Telegram initData signature check
├── api/                     Vercel functions: state.js, telegram.js (webhook), cron.js (reminders)
├── scripts/
│   ├── build-static.mjs     Vercel build: copies only the web app to public/
│   └── telegram-setup.mjs   npm run telegram:setup — registers the webhook, commands, menu button
├── vercel.json              Vercel build/output settings and headers
├── package.json             npm start / npm test / npm run telegram:setup (no dependencies)
├── .env.example             server configuration template
├── tests/                   dev-only tests (see below)
└── README.md
```

The logic classes don't touch the DOM. Each view function sits next to its model and
builds its DOM with a small `el()` helper that only uses text nodes, so user text
can't inject HTML.

## Testing

### Automated

Requires Node 20 or later. There are no packages to install.

```bash
cd my-water
npm test                              # 72 unit tests (app logic + Telegram server)
node tests/serve.mjs . 5173           # in a second terminal
node tests/e2e.mjs                    # 43 end-to-end checks in headless Chrome + screenshots
node tests/e2e-telegram.mjs           # Telegram Mini App + bot server end to end (fake Telegram, offline)
```

- `app.test.mjs` runs the real modules against an in-memory LocalStorage and a
  controllable clock. It covers adding 250, 500 and custom amounts, completing a schedule
  item, duplicate completion, quick-add and schedule sharing one total, goal maths and
  changes, turning reminders on and off, active hours, reminder deduplication across
  checks and tabs, notification and sound delivery (with fakes), persistence across
  "refreshes", recovery from corrupt data, and the midnight reset with history kept.
- `e2e.mjs` drives the real UI in headless Chrome. It clicks the buttons, the dialog,
  the checklist, the schedule editor, the goal form, the reminder switches and both test
  buttons. It fires a real reminder (banner + Notification + Web Audio), reloads the page
  to check persistence, and simulates the next day. It also fails if any console error
  or exception occurs. Screenshots are saved to `tests/e2e-output/`.

### Manual checklist

1. Tap **+250 ml** and **+500 ml**. The ring, totals and toast update.
2. Tap **Custom**, enter `330` (or pick a chip) and press **Add water**.
3. Check a schedule item. 250 ml is added. Tap it again to uncheck it, and the drink is removed.
4. Open **Settings** (gear icon) and change the goal to 2,000 ml. The percentage is recalculated.
5. Turn on **Reminders** and allow notifications. Press **Test sound** and **Test notification**.
6. Add a schedule item for the current minute and wait up to 20 s. The banner, sound and notification appear once.
7. Refresh the page. Everything is still there.
8. Daily reset: either wait until midnight, or move your computer's clock forward one day and reload. Today starts at 0, and yesterday appears under **Previous days**.
9. Responsive layout: use DevTools device mode (e.g. 360 px and 390 px wide), then a desktop width of 960 px or more.

## Accessibility

- Semantic landmarks and headings, plus a skip link.
- Every control has a label. The checkboxes and switches are native inputs.
- Touch targets are 48 px or larger, and focus outlines are visible.
- Toasts and the reminder banner use live regions or `role="alert"`, and the ring is a `role="progressbar"` with a text value.
- `prefers-reduced-motion` is respected.
