import { hostname } from 'os';

/**
 * Containers Cerebro must never stop, pause or swap out on a Docker host,
 * because doing so cuts off Cerebro itself halfway through the operation:
 *
 * - the **socket proxy** the Docker connector talks through (an http/tcp
 *   endpoint). Once it is stopped, Cerebro has no way to start it again, and
 *   every later call to that host fails with "connection refused".
 * - **Cerebro's own container**. Stopping it kills the process doing the work.
 *
 * Shared by Docker Fleet's recreate guard and Stack Backup's quiesce step.
 */

export interface LifelineCandidate {
  id: string;
  name: string;
  image?: string;
  mounts?: { source?: string; destination?: string }[];
  ports?: { hostPort?: string }[];
}

const DOCKER_SOCKETS = ['/var/run/docker.sock', '/run/docker.sock'];
const PROXY_NAME = /(socket|docker)[-_]?proxy/i;

/** The TCP port of an http(s)/tcp Docker endpoint, or null for a unix socket / unparseable value. */
function endpointPort(endpoint: string): string | null {
  const m = /^(tcp|https?):\/\/(\[[^\]]+\]|[^/:]+)(?::(\d+))?/i.exec(endpoint.trim());
  if (!m) return null;
  if (m[3]) return m[3];
  const scheme = m[1].toLowerCase();
  return scheme === 'https' ? '443' : scheme === 'http' ? '80' : '2375';
}

/**
 * Is this container the socket proxy Cerebro reaches the host through? Only
 * possible when the connector uses an http/tcp endpoint. Matches by name or
 * image (`docker-socket-proxy`, `dockerproxy`, …), or by a container that
 * mounts the Docker socket and publishes the endpoint's port.
 */
export function isConnectorSocketProxy(c: LifelineCandidate, endpoint: string): boolean {
  const port = endpointPort(endpoint);
  if (!port) return false;
  if (PROXY_NAME.test(`${c.image ?? ''} ${c.name}`)) return true;
  const mountsSocket = (c.mounts ?? []).some((m) => DOCKER_SOCKETS.includes(m.source ?? ''));
  const publishesPort = (c.ports ?? []).some((p) => p.hostPort === port);
  return mountsSocket && publishesPort;
}

/**
 * Is this the container Cerebro is running in? Docker sets a container's
 * hostname to the first 12 characters of its id unless compose overrides it.
 */
export function isCerebroSelf(containerId: string, self: string = hostname()): boolean {
  return /^[0-9a-f]{12,64}$/i.test(self) && containerId.toLowerCase().startsWith(self.toLowerCase());
}

export type LifelineKind = 'socket-proxy' | 'cerebro';

export function lifelineKind(c: LifelineCandidate, endpoint: string, self?: string): LifelineKind | null {
  if (isCerebroSelf(c.id, self)) return 'cerebro';
  if (isConnectorSocketProxy(c, endpoint)) return 'socket-proxy';
  return null;
}
