# Nextcloud connector

Watches and manages one Nextcloud server over HTTPS. Works the same for a baremetal install and a
Docker one; a baremetal server simply doesn't appear in Docker Fleet or Stack Backups.

Code: `apps/server/src/connectors/nextcloud/` (`nextcloud-api.ts` HTTP client, `nextcloud-occ.ts`
SSH allow-list, `nextcloud.connector.ts`). Posture findings: `nextcloudFindings()` in
`apps/server/src/topology/posture.ts`.

## What it reads

All calls are `/ocs/v2.php/...` with `OCS-APIRequest: true`, `format=json` and HTTP Basic auth
(username + app password).

| Tab / tile | Source |
| --- | --- |
| Server row, overview tiles | `apps/serverinfo/api/v1/info?skipUpdate=false&skipApps=false` (cached 5 min). Version, update available, PHP, DB type/version/size, free disk, memory, load, users, files, shares, active users, app updates. The connection test calls it with `skipApps=true` so the every-minute health check never asks the app store. |
| Users | `cloud/users/details` (paged 200 at a time) |
| Groups | `cloud/groups/details` |
| Apps | `cloud/apps?filter=enabled|disabled`, plus serverinfo's `app_updates` |
| Security & setup warnings | `occ setupchecks --output=json` over SSH (cached 1 hour; "Re-run setup checks" on the server row refreshes it). Without SSH the tab shows one row explaining how to set it up. |

Overview metric keys (threshold alerts in brackets): `activeUsers1h`, `activeUsers24h`, `users`, `files`,
`freeSpaceGb`, `dbSizeGb`, `memUsedPct` [nextcloud.memory], `shares`, `appUpdates` [nextcloud.app_updates],
`coreUpdate` 0/1 [nextcloud.core_update, set the limit to 1], and with SSH `setupErrors`
[nextcloud.setup_errors] and `setupWarnings` [nextcloud.setup_warnings].

## What it can change

| Where | Action | How |
| --- | --- | --- |
| Users | New user, Edit user (display name, email, quota, groups), Set password, Enable/Disable, Make/Revoke admin (the `admin` group), Resend welcome email, Delete (deletes their files) | Provisioning API |
| Groups | New group, Delete (not `admin`) | Provisioning API |
| Apps | Enable/Disable. Core apps Cerebro needs or Nextcloud breaks without (serverinfo, provisioning_api, files, dav, settings, …) are refused. | Provisioning API |
| Server | Run background jobs now (`cron.php`), Maintenance mode on/off, Re-run setup checks | `occ` over SSH |

Guards: Cerebro won't disable, de-admin or delete the account it signs in with.

## Setup

1. In Nextcloud, create a user `cerebro` and add it to the `admin` group. Nextcloud has no read-only
   admin role, so this is the least it can be; the app password can be revoked in one click.
2. Signed in as `cerebro`: Personal settings → Security → Devices & sessions → create an app password.
3. Add the connector: Base URL (with any sub-path), `cerebro`, the app password. Test connection.

Optional SSH (setup warnings, maintenance mode, cron):

1. On the Nextcloud machine: `sudo adduser --disabled-password cerebro`, then add Cerebro's SSH key
   (or set a password).
2. `sudo visudo -f /etc/sudoers.d/cerebro-nextcloud` and paste the rule from the connector's setup
   screen. With the default paths it is:

   ```
   cerebro ALL=(www-data) NOPASSWD: /usr/bin/php /var/www/nextcloud/occ setupchecks --output\=json
   cerebro ALL=(www-data) NOPASSWD: /usr/bin/php /var/www/nextcloud/occ status --output\=json
   cerebro ALL=(www-data) NOPASSWD: /usr/bin/php /var/www/nextcloud/occ maintenance\:mode --on
   cerebro ALL=(www-data) NOPASSWD: /usr/bin/php /var/www/nextcloud/occ maintenance\:mode --off
   cerebro ALL=(www-data) NOPASSWD: /usr/bin/php -f /var/www/nextcloud/cron.php
   ```

   That is the user's only extra right: no shell as `www-data`, no other occ command.
3. Fill in the SSH fields (host defaults to the Base URL's host). Change the occ path, php path or
   web-server user if yours differ, and use the same paths in the sudoers rule. The host key is pinned
   on first connect, like the Docker hosts.

Cerebro sends exactly `sudo -n -u <web user> <php> <occ> <command>`, each argument shell-quoted, and
only the five commands above. The paths are validated (absolute, no `..`, occ path ends in `/occ`).

## Posture and Act Now

The version from the connection test feeds the existing checks; nothing extra to configure.

- **Known CVEs**: NVD, CPE `nextcloud:nextcloud_server`, version cut to `major.minor.patch`
  (same path as Proxmox, NPM and UniFi). CVEs on CISA's KEV list mark the finding and reach Act Now's
  exploited tiers.
- **End of life**: endoflife.date `nextcloud` and `php` (high when the server is reachable from the
  internet, low when support ends within 90 days).
- **Update waiting**: Nextcloud's own update check (low; medium when internet-facing).
- **Setup checks** (with SSH): errors → medium, warnings → low, each linking to Nextcloud's docs.

"Internet-facing" comes from the Architecture map: the connector puts a Nextcloud role on the host
its Base URL points at, and an NPM proxy host or port forward to that host draws the path in.

## Not covered

- Updating Nextcloud itself (updater.phar / `occ upgrade` touch the database; would need a
  backup-first flow of its own).
- The host OS: install the health agent on the Nextcloud machine for disk, memory and OS updates.

## Assumptions still to confirm on a live server

- serverinfo returns the `update` block with `skipUpdate=false` (older serverinfo omits it; the
  update tile then stays 0).
- serverinfo reports memory in KiB.
- The JSON shape of `occ setupchecks --output=json` (Nextcloud 28+). It is parsed tolerantly: any
  nested object with a `severity` counts.
