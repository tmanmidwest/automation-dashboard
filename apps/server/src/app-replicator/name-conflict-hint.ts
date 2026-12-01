/**
 * `docker compose up` fails with "The container name "/x" is already in use by
 * container <id>" when a container with the compose file's `container_name`
 * exists but isn't labelled as part of this compose project — e.g. one made by
 * hand, by another tool, or (before the fix) recreated by Docker Fleet without
 * its compose labels. Compose won't touch it, so every (re)deploy fails the same
 * way. Put a plain explanation and the fix in front of Docker's raw output.
 */
export function explainNameConflict(message: string): string {
  const m = /container name "\/?([^"]+)" is already in use by container "?([0-9a-f]{12})/i.exec(message);
  if (!m) return message;
  const [, name, id] = m;
  return (
    `A container named "${name}" (${id}) already exists on this host but isn't part of this stack, so Docker Compose won't replace it. ` +
    `If it is this app's old container, remove it on the host with \`docker rm -f ${name}\` (named volumes are kept), then redeploy.\n\n` +
    message
  );
}
