# Cerebro's database: the official Postgres 16 image with the Alpine base packages upgraded.
# The Postgres maintainers rebuild postgres:16-alpine on their own schedule; Alpine often
# publishes security fixes before that (Act Now's "Patch the base image", docs/act-now.md).
# Postgres itself stays on 16: a new major version needs a dump and restore, not a new image.
FROM postgres:16-alpine
RUN apk upgrade --no-cache
LABEL cerebro.patched-from="postgres:16-alpine"
