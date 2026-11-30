# Portainer connector

Read-only. Lists a Portainer instance's **Stacks** and **Environments**, and feeds App Replicator →
**Import from Portainer** ([portainer-import.md](../portainer-import.md)).

| Field | Notes |
| --- | --- |
| Portainer URL | e.g. `https://portainer.lan:9443` (or `http://…:9000`) |
| Access token | My account → Access tokens. Sent as `X-API-Key`. Admin user recommended. |
| Accept self-signed certificate | On by default (Portainer's :9443 certificate is self-signed). |

Only `GET` requests are sent; Cerebro never deploys, stops or deletes anything in Portainer.
