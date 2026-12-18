# Usage counts

The server side of Autochart's usage counts: the browser version
(`src/web/usageCounts.js`) and the desktop app (`electron/usageCounts.cjs`,
which sends to `https://app.autochart.org/api/count`) both send here — a
Cloudflare Worker that adds each count to a per-day total in a D1 database,
and serves the chart total the hub site can show. It also stores the in-app
feedback (Help and feedback → Send feedback, `POST /api/feedback`). What
is counted, and what never is, is in [docs/privacy.md](../../docs/privacy.md).
The events and fields it accepts are in `shared/usageEvents.js`.

The desktop app sends only after the one-time usage notice was answered and
the "improve Autochart" switch is on, and only from a packaged build (a
release-smoke run stays out) or when `AUTOCHART_COUNTS_URL` names an
endpoint; an empty `AUTOCHART_COUNTS_URL` disables sending. An unpackaged
development build without that variable sends nothing.

It runs on Cloudflare's free plan. Past the free daily limits (100,000 requests,
100,000 database writes) the Worker answers with an error until the next UTC
day: counts are lost for the rest of that day and nothing is billed. The page
never waits on a count, so nothing in the app changes.

## Setting it up

Always pass `--config`: without it, wrangler goes looking for a project to
set up on its own.

```sh
npx wrangler login
npx wrangler d1 create autochart-usage      # put the database_id it prints in wrangler.toml
npx wrangler d1 execute autochart-usage --remote --config cloudflare/usage-counts/wrangler.toml --file cloudflare/usage-counts/schema.sql
# For an existing database, apply each file in migrations/ in order, e.g.:
# npx wrangler d1 execute autochart-usage --remote --config cloudflare/usage-counts/wrangler.toml --file cloudflare/usage-counts/migrations/0002_feedback.sql
npx wrangler deploy --config cloudflare/usage-counts/wrangler.toml
```

The deploy also registers the daily cron (`[triggers] crons` in wrangler.toml;
check it under the Worker's Triggers in the dashboard). The cron deletes
feedback older than 365 days.

It has no address of its own. The browser version (`cloudflare/web-app/`,
deployed with `npm run web:deploy`, which builds with
`VITE_AUTOCHART_COUNTS_URL=/api/count`) and the hub hand it their `/api/*`
requests through a service binding. A build without that variable sends
nothing.

Spam can only add to the totals or fill the feedback table. To limit it, add
a rate-limiting rule in the Cloudflare dashboard (Security → WAF → Rate
limiting rules): `/api/count` as before, and one for `/api/feedback`, e.g.
block an IP for 10 minutes after 10 requests to that path in 1 minute.

## Feedback

`POST /api/feedback` takes
`{ kind: "idea"|"problem"|"other", text, contact?, version?, os?, client: "desktop"|"web", lang? }`
and answers 204 when it was stored, 400 for invalid input, 413 for a body over
24 KB (unlike `/api/count`, the app needs to know if it worked). `text` is 1–4000
characters, `contact` at most 200, the other optional fields short plain values.
One row lands in the `feedback` table (schema.sql, migrations/0002_feedback.sql):
id, created (UTC to the minute), kind, text, contact, version, os, client, lang.
The IP address and request headers are never read or stored. The daily cron
deletes rows older than 365 days. `queries.sql` has the reading queries.

## Totals

`GET /api/totals` answers the browser version's chart total for the hub site:
`{ charts, updatedAt }`, where `charts` is the sum of `generate_finished`
counts and `updatedAt` is when the totals were computed. The response is
cached for one hour (`Cache-Control: public, max-age=3600`, and the same
window in the edge cache).

## Reading the counts

`queries.sql` has the useful ones: failures by reason and stage, runs cut
short, devices and engines, run times, export share, the Lite offer, recent
feedback. Run one with `npx wrangler d1 execute autochart-usage --remote --command "<query>"` or
in the D1 console in the dashboard.
