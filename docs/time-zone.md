# Time zone

Every schedule in Cerebro runs in one time zone, and every time on screen is shown in it.
The default is **America/Chicago**. Change it in **Settings → Time zone**.

## What follows it

Each schedule stores a clock time ("daily at 03:00") and runs at that clock time in this zone:

| Schedule | Where it's set |
| --- | --- |
| Stack backups (per stack and per backup set) | Stack Backups |
| Retention clean-up and prune | fixed, 02:30 nightly |
| Scheduled test restores | Stack Backups → Assurance |
| Repository integrity checks (monthly 5% read) | fixed, 04:00 nightly sweep |
| Backblaze (Proxmox dump) backups | Backblaze connector settings |
| OS update windows and rings, one-off "Later" installs and restarts | Health → Updates |
| Automation schedule triggers (cron) and time-window conditions | Automations |
| Notification quiet hours | Settings → Notifications |
| Nightly image CVE scan (03:00), secret-rotation reminders (09:00) | fixed |

Times in the web app (run history, "next run", alerts, snapshot lists) are shown in this zone even
when the computer viewing them is set to another one. Server-written text (alert bodies, run logs,
connector detail rows) uses it too, with the zone's short name, for example `2026-12-01 21:00 CST`.

## Daylight saving

Handled automatically:

- A time the spring change skips (02:30 on that night) runs an hour later, at 03:30.
- A time the autumn change repeats (01:30) runs once, the first time.
- "Next run" and day-to-day arithmetic use calendar days, so a 23- or 25-hour day never shifts a run.

## Changing the zone

Saving a new zone takes effect immediately, with no restart. Each schedule keeps its clock time
and moves with the zone: a 03:00 backup still runs at 03:00, now in the new zone.

## Where the zone comes from

1. The zone saved in **Settings → Time zone** (`app.timezone` setting).
2. Otherwise `CEREBRO_TIMEZONE` on the server container.
3. Otherwise `TZ` on the server container, unless it is plain UTC (the Docker default).
4. Otherwise America/Chicago.

`GET /api/settings/timezone` returns the zone, its short name and offset; it needs no sign-in, so the
login page shows local times too. `PUT` with `{ "timeZone": "America/Chicago" }` changes it and needs
`settings:write`. Changes are audited as `settings.timezone_changed`.

## Before this change

The server container ran in UTC, so every schedule's clock time was read as UTC: a backup set for
03:00 ran at 21:00 Chicago time the evening before. Stored schedules are not rewritten. The clock
times you picked are the times you meant, and they now run at those times in your zone.
