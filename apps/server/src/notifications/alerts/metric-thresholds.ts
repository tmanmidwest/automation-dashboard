/**
 * Numeric "alert when a metric crosses a limit" definitions. Each maps an
 * overview metric (by key) to an alert type, and to a per-connector threshold
 * stored under `notify.connector.<id>.threshold.<id>`. Add an entry here to make
 * a new metric threshold-able (e.g. CPU %, memory %) — the monitor, the settings
 * API, and the connector UI all read from this list.
 */
export interface MetricThresholdDef {
  /** Stable id, also the per-connector setting suffix, e.g. 'cost'. */
  id: string;
  /** The overview metric key to watch, e.g. 'costMtd'. */
  metricKey: string;
  /** The alert type raised when the threshold is crossed. */
  alertKey: string;
  /** Human label for messages, e.g. 'Monthly cost'. */
  label: string;
}

export const METRIC_THRESHOLDS: MetricThresholdDef[] = [
  { id: 'cost', metricKey: 'costMtd', alertKey: 'cost.threshold', label: 'Monthly cost' },
  { id: 'storage', metricKey: 'repoSizeGb', alertKey: 'storage.threshold', label: 'Repository size' },
  // Home Assistant health (counts from the connector's /api/states overview).
  { id: 'haUnavailable', metricKey: 'entitiesUnavailable', alertKey: 'ha.unavailable', label: 'Unavailable entities' },
  { id: 'haBatteries', metricKey: 'batteriesLow', alertKey: 'ha.batteries_low', label: 'Low batteries' },
  { id: 'haUpdates', metricKey: 'updatesAvailable', alertKey: 'ha.updates', label: 'Updates available' },
  { id: 'haAutomationsOff', metricKey: 'automationsOff', alertKey: 'ha.automations_off', label: 'Automations off' },
  { id: 'haIntegrations', metricKey: 'integrationsDegraded', alertKey: 'ha.integrations', label: 'Degraded integrations' },
  // Cloudflare health (counts from the connector's overview).
  { id: 'cfTunnelsDown', metricKey: 'tunnelsDown', alertKey: 'cloudflare.tunnels_down', label: 'Tunnels down' },
  { id: 'cfZonesPaused', metricKey: 'zonesPaused', alertKey: 'cloudflare.zones_paused', label: 'Zones paused' },
  { id: 'cfCertsExpiring', metricKey: 'certsExpiringSoon', alertKey: 'cloudflare.certs_expiring', label: 'Certificates expiring' },
  { id: 'cfTokensExpiring', metricKey: 'tokensExpiringSoon', alertKey: 'cloudflare.tokens_expiring', label: 'Service tokens expiring' },
  { id: 'cfThreats', metricKey: 'threats24h', alertKey: 'cloudflare.threats', label: 'Threats (24h)' },
  // Docker health (counts from the connector's overview).
  { id: 'dockerUnhealthy', metricKey: 'containersUnhealthy', alertKey: 'docker.unhealthy', label: 'Unhealthy containers' },
  { id: 'dockerStopped', metricKey: 'containersStopped', alertKey: 'docker.stopped', label: 'Stopped containers' },
  { id: 'dockerDisk', metricKey: 'diskUsedGb', alertKey: 'docker.disk_high', label: 'Docker disk used' },
  { id: 'dockerRestarting', metricKey: 'containersRestarting', alertKey: 'docker.restart_loop', label: 'Restarting containers' },
  { id: 'dockerUpdates', metricKey: 'updatesAvailable', alertKey: 'docker.updates_available', label: 'Image updates available' },
  { id: 'dockerHostDisk', metricKey: 'hostRootDiskPct', alertKey: 'docker.host_disk', label: 'Host root disk used' },
  { id: 'dockerHostMem', metricKey: 'hostMemUsedPct', alertKey: 'docker.host_mem', label: 'Host memory used' },
  { id: 'dockerHostLoad', metricKey: 'hostLoadPct', alertKey: 'docker.host_load', label: 'Host CPU load' },
  { id: 'jellyfinTranscodes', metricKey: 'transcodes', alertKey: 'jellyfin.transcodes_high', label: 'Transcoding sessions' },
  { id: 'jellyfinStreams', metricKey: 'activeStreams', alertKey: 'jellyfin.active_streams', label: 'Active streams' },
  { id: 'jellyfinTasksFailed', metricKey: 'tasksFailed', alertKey: 'jellyfin.tasks_failed', label: 'Failed tasks' },
  // Nextcloud health (counts from the connector's serverinfo overview; setup counts need SSH).
  { id: 'ncCoreUpdate', metricKey: 'coreUpdate', alertKey: 'nextcloud.core_update', label: 'Nextcloud update available' },
  { id: 'ncAppUpdates', metricKey: 'appUpdates', alertKey: 'nextcloud.app_updates', label: 'App updates' },
  { id: 'ncSetupErrors', metricKey: 'setupErrors', alertKey: 'nextcloud.setup_errors', label: 'Setup errors' },
  { id: 'ncSetupWarnings', metricKey: 'setupWarnings', alertKey: 'nextcloud.setup_warnings', label: 'Setup warnings' },
  { id: 'ncLogErrors', metricKey: 'logErrors24h', alertKey: 'nextcloud.log_errors', label: 'Log errors (24h)' },
  { id: 'ncMemory', metricKey: 'memUsedPct', alertKey: 'nextcloud.memory', label: 'Memory used (%)' },
  // Nginx Proxy Manager health (counts from the connector's overview).
  { id: 'npmCertsExpiring', metricKey: 'certsExpiring', alertKey: 'npm.certs_expiring', label: 'Certificates expiring' },
  { id: 'npmHostsErrored', metricKey: 'erroredHosts', alertKey: 'npm.hosts_errored', label: 'Hosts offline' },
  { id: 'npmHostsDisabled', metricKey: 'disabledHosts', alertKey: 'npm.hosts_disabled', label: 'Disabled hosts' },
  // Technitium DNS health (counts from the connector's dashboard-stats overview).
  { id: 'technitiumZonesExpired', metricKey: 'zonesExpired', alertKey: 'technitium.zones_expired', label: 'Zones expired' },
  { id: 'technitiumServerFailures', metricKey: 'serverFailures1h', alertKey: 'technitium.server_failures', label: 'Server failures (1h)' },
  { id: 'technitiumBlockRate', metricKey: 'blockedPct', alertKey: 'technitium.block_rate', label: 'Block rate (%)' },
  // UniFi Network health (from the connector's controller overview).
  { id: 'unifiDevicesOffline', metricKey: 'unifiDevicesOffline', alertKey: 'unifi.devices_offline', label: 'Devices offline' },
  { id: 'unifiWanDown', metricKey: 'unifiWanDown', alertKey: 'unifi.wan_down', label: 'WAN links down' },
  { id: 'unifiWanLatency', metricKey: 'unifiWanLatencyMs', alertKey: 'unifi.wan_latency', label: 'Internet latency (ms)' },
  { id: 'unifiGatewayCpu', metricKey: 'unifiGatewayCpuPct', alertKey: 'unifi.gateway_cpu', label: 'Gateway CPU (%)' },
  { id: 'unifiGatewayMem', metricKey: 'unifiGatewayMemPct', alertKey: 'unifi.gateway_mem', label: 'Gateway memory (%)' },
  { id: 'unifiGatewayTemp', metricKey: 'unifiGatewayTempC', alertKey: 'unifi.gateway_temp', label: 'Gateway temperature (°C)' },
  { id: 'unifiStorage', metricKey: 'unifiStoragePct', alertKey: 'unifi.storage', label: 'Console storage used (%)' },
  { id: 'unifiAlarms', metricKey: 'unifiAlarms', alertKey: 'unifi.alarms', label: 'Active alarms' },
  { id: 'unifiFirmware', metricKey: 'unifiFirmwareUpdates', alertKey: 'unifi.firmware_updates', label: 'Firmware updates' },
  { id: 'unifiHighEvents', metricKey: 'unifiHighEvents24h', alertKey: 'unifi.high_events', label: 'High-severity events (24h)' },
  { id: 'unifiThreats', metricKey: 'unifiThreats24h', alertKey: 'unifi.threats', label: 'Threats blocked (24h)' },
];

export function thresholdByAlertKey(alertKey: string): MetricThresholdDef | undefined {
  return METRIC_THRESHOLDS.find((t) => t.alertKey === alertKey);
}
