# Portainer connector

Lists a Portainer instance's **Stacks** and **Environments**, and feeds App Replicator →
**Import from Portainer** ([portainer-import.md](../portainer-import.md)).

| Field | Notes |
| --- | --- |
| Portainer URL | e.g. `https://portainer.lan:9443` (or `http://…:9000`) |
| Access token | My account → Access tokens. Sent as `X-API-Key`. Admin user recommended. |
| Accept self-signed certificate | Off by default. Turn on only for Portainer's built-in self-signed certificate on :9443. |

Cerebro only reads, with one exception: **adopt in place** (App Replicator, after you type the
stack name) deletes that one stack in Portainer, and creates it again if the adopt rolls back. The
token's user therefore needs rights to delete and create stacks on that environment (an admin has
them).
