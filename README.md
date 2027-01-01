# Indian Pilot School CRM

A standalone CRM for the academy: leads and follow-ups, one-tap WhatsApp from your own phone,
students and fee ledgers, flying clubs and TRTOs, Google Forms responses as leads, and phone notifications.

It has no paid parts. It runs on Cloudflare's free Workers plan with a free D1 database, and the code lives here in GitHub.

## What is in this repository

| Path | What it is |
| --- | --- |
| `public/index.html` | The whole app screen (plain HTML, CSS and JavaScript, no build step) |
| `public/sw.js`, `public/manifest.webmanifest`, `public/icon-*.png` | Lets phones install the app and receive notifications |
| `src/worker.js` | The server: team sign-in, data storage, Google Forms link, notifications |
| `wrangler.jsonc` | Cloudflare settings. The database is created automatically on the first deploy |
| `google-forms-script.gs` | Reference copy of the Google Forms script (the app gives you a filled-in copy) |

## Putting it online (free)

1. Create a free account at cloudflare.com.
2. In the Cloudflare dashboard open Workers & Pages, choose Create, then import a Git repository, and pick this repository.
3. Keep the suggested settings and deploy. Cloudflare gives the app an address ending in `workers.dev`.
4. Open that address. The first person to open it creates the team password, so do this straight away.
5. Every later change pushed to this repository goes online by itself.

## First-time setup in the app

1. Create the team password and share it with your partners.
2. Each person picks their name once on their phone (Rahul, Deepak, Dheeraj, Utkarsh, Vamsi; edit the list under More).
3. On each phone: add the app to the Home Screen, open it from there, then More, Turn on notifications.
4. More, Connect your Google Forms: copy the script, paste it at script.google.com, run `start` once.

## Moving to another host later

The data is in one SQLite database (Cloudflare D1) with a single `docs` table of JSON records.
Export it with `npx wrangler d1 export indian-pilot-school-crm --remote --output backup.sql`.
The server is about 300 lines of standard JavaScript using `fetch` and SQL, so it can be moved to any host that runs JavaScript and SQLite or Postgres.

## Running it on your own computer

```
npm install
npm run dev
```

## Limits to know about

- Notifications are sent for new leads and schools arriving from Google Forms. WhatsApp replies cannot be seen by the app.
- Google Forms are read every 5 minutes by one script in your Google account, including forms created later.
- One shared team password: anyone who has it can see all records.
- Cloudflare's free plan allows 100,000 requests a day and 100,000 database row writes a day, far above what five people use.
