# Notifications: right away, digest, and roll-ups

Cerebro sends alerts by email, SMS (Textbelt) and Signal. Settings → Notifications
controls which alerts are on, how loud they are, which channels they use, and
**when** they arrive.

## Right away or Digest

Every alert in the matrix is either **Right away** or **Digest**.

Right away by default:

- Stack backup or restore failed
- Connector, uptime monitor or MCP Gateway target down (after the 10-minute wait below)
- Socket proxy update rolled back or failed
- Waypoint approval requested
- Known-exploited CVE updates waiting on a machine
- Automation "notify" actions

Everything else (updates available, image fixes, successes, recoveries, retention
warnings, thresholds, new devices…) goes to the digest. Change any row in the matrix.

## The morning digest

Once a day (default 7:00 AM, in Cerebro's time zone; every day or weekdays) Cerebro
sends one email with three sections:

| Section | What lands there |
| --- | --- |
| Needs you | Failures and problems still open, worst first. Alerts that already went out right away are recapped with "Emailed 2:14 AM". |
| Updates ready | New images, image fixes, OS security updates, firmware. Several of one kind become one row with the hosts as chips. |
| Handled on their own | Recoveries, successes, and failures that passed on retry. Three or more of one kind collapse to one line. |

Grouping rules:

- A down and its recovery about the same thing are one row ("dropped 6×, back up now").
- A stack backup failure followed by a success for the same stack is one row ("failed, then passed").
- The same alert with the same title is one row with a count.
- The socket-proxy image on 9 hosts is one row with 9 host chips.

If nothing needs you and no update is waiting, the digest is skipped (turn off
"Skip it when nothing needs me" to always get it). **Send a digest now** sends what is
waiting without moving the scheduled one. SMS and Signal get one summary line instead
of the full digest.

Buttons link into Cerebro using `APP_URL`; without it the email names the page instead.

## Fewer duplicate and noisy emails

- **Dedupe survives restarts.** Each sent alert's dedupe key is stored in the
  notification history and checked before sending again. Update-style alerts (new
  socket proxy image, image fix published, certificate expiring, new device, OS
  security/known-exploited updates, MCP tool drift) are sent once per version, ever.
  Others once per dedupe window (default 5 minutes).
- **Wait before "down" alerts** (default 10 minutes, Settings → Notifications →
  Delivery). If the connector, monitor or MCP target comes back first, neither the
  down nor the recovery alert is sent; history shows it as "Skipped".
- **Burst guard.** If more than 5 alerts would go to one channel within 10 minutes,
  the rest are held and sent as one roll-up once the burst settles (2 quiet minutes,
  or 10 minutes at most).
- **Quiet hours hold, not drop.** Alerts below the "still deliver" level on the chosen
  channels are held and sent in one roll-up when quiet hours end (or in the digest, if
  it comes first).

Held alerts live in the database, so a restart keeps them.

## Email layout

Right-away emails and the digest share one layout: Cerebro's layered dark look, key
facts as label/value rows (image, current → new digest, CVEs), hosts or stacks as
chips, and one button to the page where you act on it.

## MCP

`send_notification` takes `delivery: "digest"` to add a message to the next digest
instead of sending it now.
