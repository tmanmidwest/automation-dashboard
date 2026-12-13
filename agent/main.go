// Cerebro Fabric agent.
//
// A tiny, outbound-only agent for Linux/Windows boxes. It exchanges a one-time
// enrollment token for a long-lived credential, then holds a persistent
// WebSocket to Cerebro open (dialing OUT — no inbound firewall rule needed),
// announcing itself and heartbeating so the box shows up in Cerebro's /fabric
// inventory. Phase 1 carries identity + liveness only; RDP/SSH tunnels land in
// Phase 2. See docs/fabric-remote-access.md.
package main

import (
	"bufio"
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"github.com/shirou/gopsutil/v4/host"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
)

const agentVersion = "0.16.0"

// Connection-loop sentinels. errAgentGone means the broker positively reported
// this agent was removed (HTTP 410) — we self-uninstall. errAuthRejected means
// the credential was refused (401/403) — likely removed/revoked, but we don't
// self-destruct on it (could be a transient server issue or a wrong URL); we log
// loudly and back off hard instead.
var (
	errAgentGone    = errors.New("server reported this agent was removed (410 Gone)")
	errAuthRejected = errors.New("credential rejected by server")
)

// modeFlag is parsed from the command line in main() (systemd ExecStart, launchd
// ProgramArguments, or the Windows service binPath pass `--mode waypoint`). It
// decides whether this process is an endpoint agent or a network Waypoint.
var modeFlag string

// Keep in step with FABRIC_HEARTBEAT_MS in packages/shared/src/fabric.ts.
const heartbeatInterval = 15 * time.Second

// How often to re-probe local ports so a service enabled after connect (e.g. the
// operator turning on Screen Sharing) is announced without restarting the agent.
const targetProbeInterval = 60 * time.Second

type config struct {
	URL      string
	Enroll   string
	StateDir string
	// Mode is "endpoint" (proxy only to 127.0.0.1) or "waypoint" (a network
	// gateway whose allow-list is pushed down from Cerebro). See docs/fabric-waypoints.md.
	Mode string
	// OSUpdates is CEREBRO_OS_UPDATES: on (default), report (check only) or off.
	OSUpdates string
	// ProxyRescue is CEREBRO_PROXY_RESCUE: on (default) or off. See proxyrescue.go.
	ProxyRescue string
	// AllowInsecure is CEREBRO_ALLOW_INSECURE: permits a plaintext http:// CEREBRO_URL
	// for a new install. See transport.go.
	AllowInsecure string
}

func (c config) isWaypoint() bool { return c.Mode == "waypoint" }

// resolvedMode returns this process's mode from the --mode flag, then CEREBRO_MODE,
// defaulting to "endpoint". Used by the OS-specific service/self-uninstall code,
// which runs without a config in hand.
func resolvedMode() string {
	m := modeFlag
	if m == "" {
		m = os.Getenv("CEREBRO_MODE")
	}
	if m != "waypoint" {
		m = "endpoint"
	}
	return m
}

// Per-mode service identity, so an endpoint agent and a Waypoint can coexist on
// one box. Keep in sync with the installer names in agent-installers.ts.
func unixServiceName() string {
	if resolvedMode() == "waypoint" {
		return "cerebro-waypoint"
	}
	return "cerebro-agent"
}

func winServiceName() string {
	if resolvedMode() == "waypoint" {
		return "CerebroWaypoint"
	}
	return "CerebroAgent"
}

func launchdLabel() string {
	if resolvedMode() == "waypoint" {
		return "com.cerebro.waypoint"
	}
	return "com.cerebro.agent"
}

func modeConfigDir() string { return defaultConfigDir(resolvedMode()) }

func main() {
	log.SetFlags(log.LstdFlags | log.LUTC)
	// Parse --mode before the (OS-specific) service dispatch so both foreground
	// and service starts see it. Unknown flags are ignored for forward-compat.
	flag.StringVar(&modeFlag, "mode", "", "agent mode: endpoint|waypoint")
	flag.CommandLine.Init(os.Args[0], flag.ContinueOnError)
	flag.CommandLine.SetOutput(io.Discard)
	_ = flag.CommandLine.Parse(os.Args[1:])
	// runAgent is OS-specific: on Windows it runs under the Service Control
	// Manager when launched as a service; elsewhere it runs in the foreground.
	// Both call agentMain with a stop channel.
	runAgent()
}

// agentMain enrolls (if needed) then holds the reconnect loop until stop is
// closed (a service Stop) — or the process exits on an uninstall command.
func agentMain(stop <-chan struct{}) {
	cfg := loadConfig()
	// Tee logs to a file in the state dir. On Windows the service's stderr goes
	// nowhere, so this is the only place its logs land (and it lets the installer
	// verify the connection post-install, the same way journald/launchd do on
	// Linux/macOS). Harmless duplication elsewhere.
	setupFileLog(cfg.StateDir)
	if cfg.URL == "" {
		log.Print("CEREBRO_URL is not set (env or config.env).")
		return
	}
	_, credErr := os.Stat(filepath.Join(cfg.StateDir, "credential"))
	transportWarn, err := checkTransport(cfg.URL, credErr == nil, allowInsecure(cfg.AllowInsecure))
	if err != nil {
		log.Print(err)
		return
	}
	cred, err := ensureCredential(cfg)
	if err != nil {
		log.Printf("enrollment failed: %v", err)
		return
	}
	log.Printf("cerebro-agent v%s starting; endpoint=%s", agentVersion, cfg.URL)
	if transportWarn != "" {
		log.Printf("WARNING: %s", transportWarn)
	}
	// Resource health runs independently of the connection so a box that drops
	// off the network still records what happened and reports it on reconnect.
	go health.run()
	go hardware.run()
	// OS update checks (and signed install/restart commands); see updates.go.
	updates = newUpdater(cfg)
	go updates.run()

	backoff := time.Second
	authFails := 0
	for {
		select {
		case <-stop:
			return
		default:
		}
		connected, err := run(cfg, cred, stop)
		if err != nil {
			log.Printf("connection ended: %v", err)
		}

		// The broker positively reported we've been removed — stop being a zombie
		// and uninstall ourselves (mode-aware). This is the self-cleanup for an
		// agent/Waypoint removed in Cerebro while we were offline.
		if errors.Is(err, errAgentGone) {
			if loadPinnedUpdateKey(cfg) == nil {
				log.Print("this agent was removed in Cerebro — uninstalling now")
				selfUninstall() // spawns a detached remover and exits
				return
			}
			// A pinned agent won't self-destruct on a bare 410 (which a MITM could
			// return without the vault key). A real removal arrives as a signed
			// control-frame uninstall; otherwise the operator runs the manual
			// uninstall. Back off hard and keep trying rather than looping fast.
			log.Print("broker reported 410 Gone, but this agent has a pinned update key — refusing to self-uninstall on an unsigned 410; use the manual uninstall command from Cerebro if this removal is intended")
			jitter := time.Duration(time.Now().UnixNano()%int64(time.Second)) / 2
			select {
			case <-stop:
				return
			case <-time.After(5*time.Minute + jitter):
			}
			continue
		}

		switch {
		case errors.Is(err, errAuthRejected):
			// Refused credential (401/403): almost certainly removed/revoked, but we
			// won't self-destruct on it (could be a transient broker issue or a wrong
			// CEREBRO_URL). Log something actionable and back off hard so we stop
			// hammering — a real outage still recovers once the broker accepts us.
			authFails++
			if authFails == 1 || authFails%10 == 0 {
				log.Printf("credential refused by %s (attempt %d). If you removed this %s in Cerebro, uninstall it here; if not, check CEREBRO_URL and that it still exists.", cfg.URL, authFails, resolvedMode())
			}
			backoff = 5 * time.Minute
		case connected:
			// A real session dropped (e.g. an upstream proxy recycled the socket) —
			// reconnect promptly.
			authFails = 0
			backoff = time.Second
		case justBooted():
			// Right after a boot (an update restart, say) the network may come up a
			// few seconds after we start: keep trying every couple of seconds so
			// Cerebro sees the machine back as soon as it can.
			authFails = 0
			backoff = 2 * time.Second
		default:
			// Never connected (transient dial failure) — exponential backoff to 30s.
			authFails = 0
			if backoff < 30*time.Second {
				backoff *= 2
				if backoff > 30*time.Second {
					backoff = 30 * time.Second
				}
			}
		}

		jitter := time.Duration(time.Now().UnixNano()%int64(time.Second)) / 2
		select {
		case <-stop:
			return
		case <-time.After(backoff + jitter):
		}
	}
}

// run holds one control connection open until it drops, then returns the error
// so main can reconnect with backoff. The bool reports whether a connection was
// actually established this cycle (so the caller can reconnect promptly after a
// real session drops, but back off during a dial outage). It carries both the
// control channel (JSON text frames) and the tunnel data plane (binary frames),
// multiplexed by a per-connection session.
func run(cfg config, cred string, stop <-chan struct{}) (bool, error) {
	wsURL := toWS(cfg.URL) + "/api/fabric/agent/ws"
	header := http.Header{}
	header.Set("Authorization", "Bearer "+cred)

	dialer := *websocket.DefaultDialer
	dialer.HandshakeTimeout = 15 * time.Second
	conn, resp, err := dialer.Dial(wsURL, header)
	if err != nil {
		if resp != nil {
			switch resp.StatusCode {
			case http.StatusGone: // 410 — broker says this agent was removed
				return false, errAgentGone
			case http.StatusUnauthorized, http.StatusForbidden: // 401/403
				return false, fmt.Errorf("%w (%s)", errAuthRejected, resp.Status)
			}
			return false, fmt.Errorf("dial %s: %s", wsURL, resp.Status)
		}
		return false, fmt.Errorf("dial %s: %w", wsURL, err)
	}
	defer conn.Close()
	log.Printf("connected to %s", wsURL)

	// A Waypoint self-discovers nothing: its allow-list is curated in Cerebro and
	// pushed down in hello-ack / set-allow. An endpoint agent probes its own
	// loopback services as before.
	var targets []target
	var allow map[string]bool
	if cfg.isWaypoint() {
		allow = map[string]bool{} // filled by the broker's hello-ack
	} else {
		targets = detectTargets()
		allow = allowSet(targets)
	}
	sess := newSession(conn, allow, cfg, cred)
	defer sess.closeAll()

	writerDone := make(chan struct{})
	go sess.writeLoop(writerDone)

	sess.writeJSON(map[string]any{
		"t":            "hello",
		"agentVersion": agentVersion,
		"os":           runtime.GOOS,
		"osVersion":    osVersion(),
		"hostname":     hostname(),
		"localIp":      localIP(),
		"bootTime":     bootTimeSec(),
		"urlScheme":    urlScheme(cfg.URL),
		"mode":         cfg.Mode,
		"targets":      targets,
	})

	// Fresh connection: re-send inventory so the broker always has current facts.
	health.requestInventory()
	hardware.resend()
	updates.onConnect()

	// Reader goroutine: routes frames and surfaces the first read error.
	readErr := make(chan error, 1)
	go func() {
		for {
			mt, msg, err := conn.ReadMessage()
			if err != nil {
				readErr <- err
				return
			}
			if mt == websocket.BinaryMessage {
				sess.onData(msg)
			} else {
				sess.onControl(msg)
			}
		}
	}()

	ticker := time.NewTicker(heartbeatInterval)
	defer ticker.Stop()
	probe := time.NewTicker(targetProbeInterval)
	defer probe.Stop()
	lastTargets := targetsSig(targets)
	// Drain queued health samples onto the socket every couple of seconds (and the
	// backlog right after a reconnect).
	healthFlush := time.NewTicker(2 * time.Second)
	defer healthFlush.Stop()
	for {
		select {
		case <-stop:
			sess.stop()
			<-writerDone
			return true, nil
		case err := <-readErr:
			sess.stop()
			<-writerDone
			return true, err
		case <-ticker.C:
			sess.writeJSON(map[string]string{"t": "heartbeat"})
		case <-healthFlush.C:
			samples, inv := health.drain()
			hw := hardware.take()
			if len(samples) > 0 || inv != nil || hw != nil {
				frame := map[string]any{"t": "health", "samples": samples}
				if inv != nil {
					frame["inventory"] = inv
				}
				if hw != nil {
					frame["hardware"] = hw
				}
				sess.writeJSON(frame)
			}
		case f := <-updates.outbox:
			sess.writeJSON(f)
		case d := <-sess.hbReset:
			// Broker asked for a different heartbeat cadence — adopt it live.
			log.Printf("heartbeat cadence set to %s by broker", d)
			ticker.Reset(d)
		case <-probe.C:
			// Waypoints don't self-discover — their reach is broker-curated.
			if cfg.isWaypoint() {
				continue
			}
			// Re-announce only when the reachable set actually changed. The allow-list
			// already covers loopback 22/3389/5900 (the ports detectTargets probes), so
			// no allow-list update is needed for the broker to dial a new target.
			cur := detectTargets()
			if sig := targetsSig(cur); sig != lastTargets {
				lastTargets = sig
				log.Printf("local targets changed — re-announcing (%s)", sig)
				sess.writeJSON(map[string]any{"t": "targets", "targets": cur})
			}
		}
	}
}

// installCA installs an SSH CA public key into the host's sshd trust (best-effort,
// OS-specific), reports the outcome, and — on success — offers the box's host key
// for a host certificate so clients can verify the host via the CA.
func (s *session) installCA(caPub string) {
	err := configureSshdTrustCA(strings.TrimSpace(caPub))
	if err != nil {
		log.Printf("install-ca failed: %v", err)
		s.writeJSON(map[string]any{"t": "ca-result", "ok": false, "error": err.Error()})
		return
	}
	log.Print("installed SSH CA into sshd trust")
	s.writeJSON(map[string]any{"t": "ca-result", "ok": true})

	if pub, keyType, herr := readHostKey(); herr == nil {
		s.writeJSON(map[string]any{"t": "host-key", "publicKey": pub, "keyType": keyType})
	} else {
		log.Printf("no host key to certify: %v", herr)
	}
}

// installHostCert writes a broker-signed host certificate and points sshd at it
// (HostCertificate), validating before reload and reverting on failure.
func (s *session) installHostCert(cert, keyType string) {
	if err := installHostCertFile(strings.TrimSpace(cert), keyType); err != nil {
		log.Printf("install host-cert failed: %v", err)
		return
	}
	log.Print("installed SSH host certificate")
}

// readHostKey returns the box's preferred SSH host public key + its type.
func readHostKey() (pub string, keyType string, err error) {
	for _, kt := range []string{"ed25519", "ecdsa", "rsa"} {
		if b, e := os.ReadFile(sshHostKeyBase(kt) + ".pub"); e == nil {
			return strings.TrimSpace(string(b)), kt, nil
		}
	}
	return "", "", fmt.Errorf("no host public key found")
}

// installHostCertFile writes <hostkey>-cert.pub and ensures a HostCertificate line
// in sshd_config; validates with sshd -t and reverts on failure, then reloads.
func installHostCertFile(cert, keyType string) error {
	if cert == "" {
		return fmt.Errorf("empty certificate")
	}
	// keyType comes from the broker and becomes part of a path written as root,
	// so only the key types readHostKey reports are accepted.
	switch keyType {
	case "ed25519", "ecdsa", "rsa":
	default:
		return fmt.Errorf("unsupported host key type %q", keyType)
	}
	certPath := sshHostKeyBase(keyType) + "-cert.pub"
	if err := os.WriteFile(certPath, []byte(cert+"\n"), 0o644); err != nil {
		return fmt.Errorf("write %s: %w", certPath, err)
	}
	cfg := sshdConfigPath()
	backup, err := os.ReadFile(cfg)
	if err != nil {
		return fmt.Errorf("read %s: %w", cfg, err)
	}
	if _, err := ensureLineInFile(cfg, hostCertLine(certPath)); err != nil {
		return fmt.Errorf("edit %s: %w", cfg, err)
	}
	if err := validateSshd(); err != nil {
		_ = os.WriteFile(cfg, backup, 0o644)
		return fmt.Errorf("sshd config invalid, reverted: %w", err)
	}
	reloadSshd()
	return nil
}

// ensureLineInFile appends `line` to the file if an exact-line match is absent.
// Returns whether it changed the file.
func ensureLineInFile(path, line string) (bool, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return false, err
	}
	for _, existing := range strings.Split(string(b), "\n") {
		if strings.TrimSpace(existing) == line {
			return false, nil
		}
	}
	content := string(b)
	if len(content) > 0 && !strings.HasSuffix(content, "\n") {
		content += "\n"
	}
	content += line + "\n"
	if err := os.WriteFile(path, []byte(content), 0o644); err != nil {
		return false, err
	}
	return true, nil
}

// localIP returns the box's primary outbound IPv4 (the interface used to reach the
// network), determined without sending a packet. Empty if it can't be found.
func localIP() string {
	c, err := net.Dial("udp", "8.8.8.8:80")
	if err != nil {
		return ""
	}
	defer c.Close()
	if addr, ok := c.LocalAddr().(*net.UDPAddr); ok && addr.IP != nil {
		return addr.IP.String()
	}
	return ""
}

// targetsSig is an order-independent signature of a target set, for change detection.
func targetsSig(ts []target) string {
	keys := make([]string, 0, len(ts))
	for _, t := range ts {
		keys = append(keys, fmt.Sprintf("%s/%s:%d", t.Kind, t.Host, t.Port))
	}
	sort.Strings(keys)
	return strings.Join(keys, ",")
}

// --- Tunnel multiplexer ----------------------------------------------------
//
// gorilla/websocket forbids concurrent writers, so every outbound frame (hello,
// heartbeats, stream control, and stream data from any goroutine) is funnelled
// through one buffered channel drained by a single writeLoop. A full channel
// blocks the producer, which is the backpressure signal for a slow tunnel.

type outMsg struct {
	mt   int
	data []byte
}

type session struct {
	conn     *websocket.Conn
	allow    map[string]bool
	egress   []*net.IPNet // Waypoint ad-hoc: any host:port whose IP is in-range is allowed
	cfg      config
	cred     string // this agent's bearer credential (to verify signed uninstall)
	out      chan outMsg
	quit     chan struct{}
	quitOnce sync.Once
	mu       sync.Mutex
	streams  map[uint32]net.Conn
	// streamPorts records the loopback port each open stream dials, so the remote-desktop
	// idle watchdog can tell whether anyone is still connected to a desktop server's port.
	streamPorts map[uint32]int
	// hbReset carries a new heartbeat cadence from a hello-ack to the run loop.
	hbReset chan time.Duration
}

func newSession(conn *websocket.Conn, allow map[string]bool, cfg config, cred string) *session {
	return &session{
		conn:        conn,
		allow:       allow,
		cfg:         cfg,
		cred:        cred,
		out:         make(chan outMsg, 128),
		quit:        make(chan struct{}),
		streams:     map[uint32]net.Conn{},
		streamPorts: map[uint32]int{},
		hbReset:     make(chan time.Duration, 1),
	}
}

func (s *session) writeLoop(done chan struct{}) {
	defer close(done)
	for {
		select {
		case <-s.quit:
			return
		case m := <-s.out:
			_ = s.conn.SetWriteDeadline(time.Now().Add(20 * time.Second))
			if err := s.conn.WriteMessage(m.mt, m.data); err != nil {
				s.stop()
				return
			}
		}
	}
}

func (s *session) stop() { s.quitOnce.Do(func() { close(s.quit) }) }

// setAllow replaces the tunnel allow-list (Waypoint: pushed by the broker). Stays
// default-deny: only the listed host:port pairs — plus any host inside an egress
// CIDR range (ad-hoc connections) — may be dialed.
func (s *session) setAllow(entries []allowEntry, cidrs []string) {
	m := make(map[string]bool, len(entries))
	for _, e := range entries {
		if e.Host == "" || e.Port <= 0 || e.Port > 65535 {
			continue
		}
		m[fmt.Sprintf("%s:%d", e.Host, e.Port)] = true
	}
	var nets []*net.IPNet
	for _, c := range cidrs {
		if _, n, err := net.ParseCIDR(strings.TrimSpace(c)); err == nil {
			nets = append(nets, n)
		}
	}
	s.mu.Lock()
	s.allow = m
	s.egress = nets
	s.mu.Unlock()
	log.Printf("allow-list updated by broker: %d target(s), %d egress range(s)", len(m), len(nets))
}

// allowed reports whether host:port may be dialed (guarded, since a Waypoint's
// policy can be swapped live by set-allow): an explicit allow-list hit, or a
// literal IP host that falls inside one of the egress CIDR ranges.
func (s *session) allowed(host string, port int) bool {
	key := fmt.Sprintf("%s:%d", host, port)
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.allow[key] {
		return true
	}
	if ip := net.ParseIP(host); ip != nil {
		for _, n := range s.egress {
			if n.Contains(ip) {
				return true
			}
		}
	}
	return false
}

// allowDesktopPort adds a loopback port to the tunnel allow-list at runtime — used when the
// agent itself has just started a remote-desktop server there (so the broker, which only
// dials what it is told, may reach it). Scoped to 127.0.0.1; nothing else is widened.
func (s *session) allowDesktopPort(port int) {
	key := fmt.Sprintf("127.0.0.1:%d", port)
	s.mu.Lock()
	if s.allow == nil {
		s.allow = map[string]bool{}
	}
	s.allow[key] = true
	s.mu.Unlock()
}

// anyStreamOnPort reports whether any currently-open stream is dialed to the given loopback
// port — i.e. whether an operator is still connected to a desktop server there.
func (s *session) anyStreamOnPort(port int) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, p := range s.streamPorts {
		if p == port {
			return true
		}
	}
	return false
}

// desktop idle/teardown timings: how long an operator has to connect after we enable a
// desktop, and how long it may sit with nobody connected before we tear it down. The
// watchdog is what actually reverts a grd enable / kills a virtual desktop on disconnect —
// the security lifecycle the design doc promises. A `desktop-stop` from the broker forces it.
//
// The connect grace is deliberately longer than the broker's four-eyes approval TTL (~5 min):
// the agent enables the desktop before the approval gate runs, so no stream opens until an
// approver says yes — we must not tear it down out from under a still-pending approval.
const (
	desktopConnectGrace = 6 * time.Minute
	desktopIdleTimeout  = 3 * time.Minute
)

// watchDesktopIdle tears a remote desktop (session id) down once nobody is connected: after a
// grace period with no initial connection, after an idle period following a disconnect, or
// immediately when the agent's control session drops (the operator's stream is gone with it).
func (s *session) watchDesktopIdle(id string, res desktopResult) {
	deadline := time.Now().Add(desktopConnectGrace)
	t := time.NewTicker(20 * time.Second)
	defer t.Stop()
	for {
		select {
		case <-s.quit:
			// Control session gone — the brokered stream went with it; don't leak the desktop.
			stopDesktop(id)
			return
		case <-t.C:
			if s.anyStreamOnPort(res.port) {
				deadline = time.Now().Add(desktopIdleTimeout)
				continue
			}
			if time.Now().After(deadline) {
				log.Printf("remote desktop %s idle on 127.0.0.1:%d — tearing down", id, res.port)
				stopDesktop(id)
				return
			}
		}
	}
}

// enqueue blocks the caller until the frame is buffered or the session stops —
// providing per-stream backpressure rather than dropping bytes.
func (s *session) enqueue(m outMsg) {
	select {
	case <-s.quit:
	case s.out <- m:
	}
}

func (s *session) writeJSON(v any) {
	b, err := json.Marshal(v)
	if err != nil {
		return
	}
	s.enqueue(outMsg{websocket.TextMessage, b})
}

func (s *session) writeBinary(b []byte) { s.enqueue(outMsg{websocket.BinaryMessage, b}) }

type allowEntry struct {
	Host string `json:"host"`
	Port int    `json:"port"`
}

type ctrlFrame struct {
	T                  string       `json:"t"`
	StreamID           uint32       `json:"streamId"`
	Host               string       `json:"host"`
	Port               int          `json:"port"`
	LatestAgentVersion string       `json:"latestAgentVersion"`
	UpdateSigningKey   string       `json:"updateSigningPublicKey"`
	HeartbeatMs        int64        `json:"heartbeatMs"`
	CaPublicKey        string       `json:"caPublicKey"`
	Certificate        string       `json:"certificate"`
	KeyType            string       `json:"keyType"`
	Allow              []allowEntry `json:"allow"`
	EgressCidrs        []string     `json:"egressCidrs"`
	UninstallSig       string       `json:"uninstallSig"`
	UninstallIssuedAt  int64        `json:"uninstallIssuedAt"`
	// Health: reporting cadence in ms (nil = keep current; 0 = disabled).
	HealthIntervalMs *int64 `json:"healthIntervalMs"`
	// OS updates: a signed install / restart command (see updatesAuthorized).
	RunID    string `json:"runId"`
	Scope    string `json:"scope"`
	Reboot   string `json:"reboot"`
	IssuedAt int64  `json:"issuedAt"`
	Sig      string `json:"sig"`
	// Proxy rescue: the socket proxy container to bring back (Port above is the port Cerebro reaches it on).
	Container string `json:"container"`
	// Remote Desktop (P1 + P3)
	ID       string `json:"id"`
	Username string `json:"username"`
	Password string `json:"password"`
	Proto    string `json:"proto"`
	Width    int    `json:"width"`
	Height   int    `json:"height"`
}

// desktopResult is what an OS-specific startDesktop reports back: the protocol + loopback
// port the broker should broker to, an optional agent-minted credential to connect with
// (used by the bundled virtual desktop, whose VNC password the agent generates itself), and
// which path was taken ("real" logged-in desktop vs a "virtual" bundled one).
type desktopResult struct {
	proto string
	port  int
	cred  string
	mode  string
}

func (s *session) onControl(msg []byte) {
	var c ctrlFrame
	if err := json.Unmarshal(msg, &c); err != nil {
		return
	}
	switch c.T {
	case "open-stream":
		go s.openStream(c.StreamID, c.Host, c.Port)
	case "close-stream":
		s.closeStream(c.StreamID, false)
	case "uninstall":
		// Once an update-signing key is pinned, the uninstall must be signed by it
		// (bound to our credential, fresh timestamp) — so a broker that can talk TLS
		// but lacks the vault key can't trigger a self-destruct. Unsigned fleets keep
		// the legacy behavior. See docs/fabric-agent-signing.md.
		if !uninstallAuthorized(s.cfg, s.cred, c.UninstallIssuedAt, c.UninstallSig) {
			log.Print("refusing uninstall: not signed by the pinned update key. If this removal is intended, use the manual uninstall command shown in Cerebro (Fabric → Removal pending).")
			return
		}
		log.Print("received signed uninstall command from Cerebro — removing this agent")
		// Confirm receipt so the broker can purge our (tombstoned) row — the
		// positive "it's gone" signal. Flush briefly before exit, since
		// selfUninstall() calls os.Exit and would otherwise drop the in-flight frame.
		s.writeJSON(map[string]any{"t": "uninstall-ack"})
		time.Sleep(300 * time.Millisecond)
		selfUninstall() // OS-specific; spawns a detached remover and exits
	case "install-ca":
		go s.installCA(c.CaPublicKey)
	case "host-cert":
		go s.installHostCert(c.Certificate, c.KeyType)
	case "set-allow":
		// Waypoint only: the broker replaced the curated allow-list + egress ranges.
		s.setAllow(c.Allow, c.EgressCidrs)
	case "hello-ack":
		// Pin the update-signing key on first receipt (TOFU); thereafter every
		// self-update must verify against it. A pinned key is never overwritten
		// automatically — a rotation requires re-enrollment (see the runbook).
		if c.UpdateSigningKey != "" {
			pinUpdateKey(s.cfg, c.UpdateSigningKey)
		}
		// Never swap the binary in the middle of an OS update run (it would kill the
		// package manager); the next hello-ack after the run picks the update up.
		if c.LatestAgentVersion != "" && versionLess(agentVersion, c.LatestAgentVersion) && !autoUpdateDisabled() && !updates.busy() {
			log.Printf("agent %s available (have %s) — self-updating", c.LatestAgentVersion, agentVersion)
			go trySelfUpdate(s.cfg)
		}
		// A Waypoint adopts the broker's pushed allow-list on connect. An endpoint
		// agent keeps its self-built one (the broker sends no allow for endpoints).
		if s.cfg.isWaypoint() {
			s.setAllow(c.Allow, c.EgressCidrs)
		}
		if c.HealthIntervalMs != nil {
			health.setInterval(*c.HealthIntervalMs)
		}
		// Adopt the broker's heartbeat cadence (operator-tunable, FABRIC_HEARTBEAT_MS).
		if c.HeartbeatMs >= 1000 {
			select {
			case s.hbReset <- time.Duration(c.HeartbeatMs) * time.Millisecond:
			default:
			}
		}
	case "desktop-start":
		// One-click Remote Desktop: enable the box's real logged-in desktop remotely with
		// the broker's one-time credential; if there's no usable real desktop (headless),
		// fall back to a bundled virtual desktop. Report the loopback port to broker to.
		go func(id, user, pass, proto string, width, height int) {
			res, err := startDesktop(id, user, pass, proto, width, height)
			if err != nil {
				log.Printf("desktop-start failed: %v", err)
				s.writeJSON(map[string]any{"t": "desktop-started", "id": id, "ok": false, "message": err.Error()})
				return
			}
			log.Printf("desktop-start ok: %s (%s) on 127.0.0.1:%d", res.proto, res.mode, res.port)
			// Authorize the exact loopback port we just opened so the broker can dial it. The
			// seeded allow-list only covers 22/3389/5900; a bundled virtual desktop lands on a
			// free 5900+N, which would otherwise be refused by openStream.
			s.allowDesktopPort(res.port)
			// Tear the desktop down once the operator disconnects or never connects.
			go s.watchDesktopIdle(id, res)
			frame := map[string]any{"t": "desktop-started", "id": id, "ok": true, "proto": res.proto, "port": res.port}
			if res.cred != "" {
				frame["credential"] = res.cred
			}
			if res.mode != "" {
				frame["mode"] = res.mode
			}
			s.writeJSON(frame)
		}(c.ID, c.Username, c.Password, c.Proto, c.Width, c.Height)
	case "desktop-stop":
		go func(id string) {
			if err := stopDesktop(id); err != nil {
				log.Printf("desktop-stop: %v", err)
			}
			s.writeJSON(map[string]any{"t": "desktop-stopped", "id": id, "ok": true})
		}(c.ID)
	case "health-config":
		if c.HealthIntervalMs != nil {
			health.setInterval(*c.HealthIntervalMs)
		}
	case "hardware-check":
		hardware.checkNow()
	case "health-now":
		health.now()
	case "updates-check":
		updates.requestCheck()
	case "updates-install":
		if !updatesAuthorized(s.cfg, s.cred, c.IssuedAt, c.Sig, c.RunID, "install", c.Scope, c.Reboot) {
			log.Printf("refusing update install %s: not signed by the pinned update key", c.RunID)
			updates.emit(map[string]any{"t": "updates-result", "result": updatesRun{RunID: c.RunID, Kind: "install", ExitCode: -1, Message: "Refused: the command wasn't signed by the key this agent trusts. Turn on vault signing (Fabric → Update signing) to install updates from Cerebro.", StartedAt: time.Now().UnixMilli(), FinishedAt: time.Now().UnixMilli()}})
			return
		}
		go updates.install(c.RunID, c.Scope, c.Reboot)
	case "updates-repair":
		if !updatesAuthorized(s.cfg, s.cred, c.IssuedAt, c.Sig, c.RunID, "repair", "", "") {
			log.Printf("refusing repair %s: not signed by the pinned update key", c.RunID)
			updates.emit(map[string]any{"t": "updates-result", "result": updatesRun{RunID: c.RunID, Kind: "repair", ExitCode: -1, Message: "Refused: the command wasn't signed by the key this agent trusts.", StartedAt: time.Now().UnixMilli(), FinishedAt: time.Now().UnixMilli()}})
			return
		}
		go updates.repair(c.RunID)
	case "updates-reboot":
		if !updatesAuthorized(s.cfg, s.cred, c.IssuedAt, c.Sig, c.RunID, "reboot", "", "") {
			log.Printf("refusing restart %s: not signed by the pinned update key", c.RunID)
			updates.emit(map[string]any{"t": "updates-result", "result": updatesRun{RunID: c.RunID, Kind: "reboot", ExitCode: -1, Message: "Refused: the command wasn't signed by the key this agent trusts.", StartedAt: time.Now().UnixMilli(), FinishedAt: time.Now().UnixMilli()}})
			return
		}
		go updates.restart(c.RunID)
	case "proxy-rescue":
		go handleProxyRescue(s.cfg, s.cred, c, updates.emit)
	case "ping":
		// no action
	}
}

func (s *session) onData(msg []byte) {
	if len(msg) < 4 {
		return
	}
	id := binary.BigEndian.Uint32(msg[:4])
	s.mu.Lock()
	local := s.streams[id]
	s.mu.Unlock()
	if local == nil {
		return
	}
	if _, err := local.Write(msg[4:]); err != nil {
		s.closeStream(id, true)
	}
}

func (s *session) openStream(id uint32, host string, port int) {
	key := fmt.Sprintf("%s:%d", host, port)
	if !s.allowed(host, port) {
		s.writeJSON(map[string]any{"t": "stream-error", "streamId": id, "error": "target not allowed"})
		return
	}
	local, err := net.DialTimeout("tcp", key, 5*time.Second)
	if err != nil {
		s.writeJSON(map[string]any{"t": "stream-error", "streamId": id, "error": err.Error()})
		return
	}
	s.mu.Lock()
	s.streams[id] = local
	s.streamPorts[id] = port
	s.mu.Unlock()
	s.writeJSON(map[string]any{"t": "stream-opened", "streamId": id})
	go s.pumpLocalToWS(id, local)
}

func (s *session) pumpLocalToWS(id uint32, local net.Conn) {
	buf := make([]byte, 32*1024)
	for {
		n, err := local.Read(buf)
		if n > 0 {
			frame := make([]byte, 4+n)
			binary.BigEndian.PutUint32(frame, id)
			copy(frame[4:], buf[:n])
			s.writeBinary(frame)
		}
		if err != nil {
			s.closeStream(id, true)
			return
		}
	}
}

// closeStream tears down a stream. notifyPeer sends close-stream to the broker;
// the guard on `local` ensures we only notify once even under concurrent close.
func (s *session) closeStream(id uint32, notifyPeer bool) {
	s.mu.Lock()
	local := s.streams[id]
	delete(s.streams, id)
	delete(s.streamPorts, id)
	s.mu.Unlock()
	if local == nil {
		return
	}
	_ = local.Close()
	if notifyPeer {
		s.writeJSON(map[string]any{"t": "close-stream", "streamId": id})
	}
}

func (s *session) closeAll() {
	s.stop()
	s.mu.Lock()
	for id, c := range s.streams {
		_ = c.Close()
		delete(s.streams, id)
		delete(s.streamPorts, id)
	}
	s.mu.Unlock()
}

// ensureCredential returns a saved credential, or exchanges the enrollment token
// for one and persists it (0600) under the state directory.
func ensureCredential(cfg config) (string, error) {
	path := filepath.Join(cfg.StateDir, "credential")
	if b, err := os.ReadFile(path); err == nil {
		if s := strings.TrimSpace(string(b)); s != "" {
			return s, nil
		}
	}
	if cfg.Enroll == "" {
		return "", fmt.Errorf("no saved credential at %s and ENROLL is not set", path)
	}
	cred, err := enroll(cfg)
	if err != nil {
		return "", err
	}
	if err := os.MkdirAll(cfg.StateDir, 0o700); err != nil {
		return "", fmt.Errorf("create state dir: %w", err)
	}
	if err := os.WriteFile(path, []byte(cred), 0o600); err != nil {
		return "", fmt.Errorf("save credential: %w", err)
	}
	log.Printf("enrolled; credential saved to %s", path)
	return cred, nil
}

func enroll(cfg config) (string, error) {
	body, _ := json.Marshal(map[string]string{"token": cfg.Enroll})
	req, err := http.NewRequest("POST", strings.TrimRight(cfg.URL, "/")+"/api/fabric/enroll", bytes.NewReader(body))
	if err != nil {
		return "", err
	}
	req.Header.Set("Content-Type", "application/json")
	client := &http.Client{Timeout: 20 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode/100 != 2 {
		return "", fmt.Errorf("enroll rejected: %s", resp.Status)
	}
	var out struct {
		Credential string `json:"credential"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		return "", err
	}
	if out.Credential == "" {
		return "", fmt.Errorf("enroll response missing credential")
	}
	return out.Credential, nil
}

type target struct {
	Kind string `json:"kind"`
	Host string `json:"host"`
	Port int    `json:"port"`
}

// detectTargets probes the usual local remote-access ports and declares whichever
// are listening, falling back to the OS default so the agent always offers one.
func detectTargets() []target {
	var out []target
	add := func(kind string, port int) {
		out = append(out, target{Kind: kind, Host: "127.0.0.1", Port: port})
	}
	if portOpen(22) {
		add("ssh", 22)
	}
	if portOpen(3389) {
		add("rdp", 3389)
	}
	if portOpen(5900) {
		add("vnc", 5900) // VNC / macOS Screen Sharing
	}
	if len(out) == 0 {
		if runtime.GOOS == "windows" {
			add("rdp", 3389)
		} else {
			add("ssh", 22)
		}
	}
	return out
}

// allowSet is the tunnel allow-list: the agent will only dial these host:port
// pairs. It is the declared targets plus the standard loopback SSH/RDP ports, so
// the broker can never pivot the agent into arbitrary host:ports on the box.
func allowSet(ts []target) map[string]bool {
	m := map[string]bool{
		"127.0.0.1:22":   true,
		"127.0.0.1:3389": true,
		"127.0.0.1:5900": true,
	}
	for _, t := range ts {
		m[fmt.Sprintf("%s:%d", t.Host, t.Port)] = true
	}
	return m
}

func portOpen(port int) bool {
	c, err := net.DialTimeout("tcp", fmt.Sprintf("127.0.0.1:%d", port), 500*time.Millisecond)
	if err != nil {
		return false
	}
	_ = c.Close()
	return true
}

func loadConfig() config {
	// Mode selects the per-mode config/state directory so an endpoint agent and a
	// Waypoint can coexist on one box without sharing credentials.
	mode := resolvedMode()
	configDir := getenv("CEREBRO_CONFIG_DIR", defaultConfigDir(mode))
	fileVals := readEnvFile(filepath.Join(configDir, "config.env"))
	get := func(k string) string {
		if v := os.Getenv(k); v != "" {
			return v
		}
		return fileVals[k]
	}
	stateDir := get("CEREBRO_STATE_DIR")
	if stateDir == "" {
		stateDir = os.Getenv("STATE_DIRECTORY") // set by systemd StateDirectory=
	}
	if stateDir == "" {
		stateDir = configDir
	}
	return config{
		URL:           strings.TrimRight(get("CEREBRO_URL"), "/"),
		Enroll:        get("ENROLL"),
		StateDir:      stateDir,
		Mode:          mode,
		OSUpdates:     get("CEREBRO_OS_UPDATES"),
		ProxyRescue:   get("CEREBRO_PROXY_RESCUE"),
		AllowInsecure: get("CEREBRO_ALLOW_INSECURE"),
	}
}

// setupFileLog tees log output to <dir>/agent.log, bounded by truncating the
// file when it has grown past a couple MB across long-running restarts. Best
// effort: on any error we just keep logging to stderr.
func setupFileLog(dir string) {
	if dir == "" {
		return
	}
	logPath := filepath.Join(dir, "agent.log")
	if fi, err := os.Stat(logPath); err == nil && fi.Size() > 2<<20 {
		_ = os.Truncate(logPath, 0)
	}
	f, err := os.OpenFile(logPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return
	}
	log.SetOutput(io.MultiWriter(os.Stderr, f))
}

func defaultConfigDir(mode string) string {
	base := "cerebro-agent"
	winBase := "CerebroAgent"
	if mode == "waypoint" {
		base = "cerebro-waypoint"
		winBase = "CerebroWaypoint"
	}
	if runtime.GOOS == "windows" {
		pd := os.Getenv("ProgramData")
		if pd == "" {
			pd = `C:\ProgramData`
		}
		return filepath.Join(pd, winBase)
	}
	return "/etc/" + base
}

func readEnvFile(path string) map[string]string {
	m := map[string]string{}
	f, err := os.Open(path)
	if err != nil {
		return m
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		i := strings.Index(line, "=")
		if i <= 0 {
			continue
		}
		key := strings.TrimSpace(line[:i])
		val := strings.Trim(strings.TrimSpace(line[i+1:]), `"'`)
		m[key] = val
	}
	return m
}

func toWS(httpURL string) string {
	switch {
	case strings.HasPrefix(httpURL, "https://"):
		return "wss://" + strings.TrimPrefix(httpURL, "https://")
	case strings.HasPrefix(httpURL, "http://"):
		return "ws://" + strings.TrimPrefix(httpURL, "http://")
	default:
		return httpURL
	}
}

func hostname() string {
	h, err := os.Hostname()
	if err != nil {
		return ""
	}
	return h
}

// osVersion is best-effort: PRETTY_NAME from /etc/os-release on Linux, empty
// elsewhere (the server treats it as optional).
func osVersion() string {
	if runtime.GOOS != "linux" {
		return ""
	}
	if pn := readEnvFile("/etc/os-release")["PRETTY_NAME"]; pn != "" {
		return pn
	}
	return ""
}

func getenv(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

// --- Self-update ------------------------------------------------------------
//
// The broker advertises its latest agent version in hello-ack; an older agent
// downloads the matching binary and swaps itself out (doSelfUpdate is
// OS-specific, since replacing a running executable differs on Windows). One
// attempt at a time; disabled by CEREBRO_NO_AUTO_UPDATE.

var updating atomic.Bool

func autoUpdateDisabled() bool {
	v := os.Getenv("CEREBRO_NO_AUTO_UPDATE")
	return v == "1" || strings.EqualFold(v, "true")
}

func trySelfUpdate(cfg config) {
	if !updating.CompareAndSwap(false, true) {
		return
	}
	if err := doSelfUpdate(cfg); err != nil {
		log.Printf("self-update failed: %v", err)
		updating.Store(false) // allow a retry on a later hello-ack
	}
}

// downloadAgentBinary fetches the current agent binary for this OS/arch to dest.
func downloadAgentBinary(cfg config, dest string) error {
	url := strings.TrimRight(cfg.URL, "/") + "/api/fabric/agent/binary?os=" + runtime.GOOS + "&arch=" + runtime.GOARCH
	client := &http.Client{Timeout: 120 * time.Second}
	resp, err := client.Get(url)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode/100 != 2 {
		return fmt.Errorf("download: %s", resp.Status)
	}
	f, err := os.OpenFile(dest, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o755)
	if err != nil {
		return err
	}
	defer f.Close()
	n, err := io.Copy(f, resp.Body)
	if err != nil {
		return err
	}
	if n < 1024 {
		return fmt.Errorf("downloaded binary is implausibly small (%d bytes)", n)
	}
	if err := f.Sync(); err != nil { // flush to disk before we hash/verify it
		return err
	}
	// Integrity: if this agent has pinned an update-signing key, the new binary
	// must carry a valid ed25519 signature over its sha256 — otherwise refuse to
	// swap (a compromised broker/MITM can't push an unsigned or forged binary).
	if err := verifyUpdateSignature(cfg, dest); err != nil {
		_ = os.Remove(dest)
		return err
	}
	return nil
}

// updateKeyPath is where the agent pins the broker's update-signing public key.
func updateKeyPath(cfg config) string { return filepath.Join(cfg.StateDir, "update-key.pub") }

// pinUpdateKey writes the signing public key on first receipt (TOFU) and never
// overwrites an existing pin — a changed key would be a tamper signal, and a
// legitimate rotation is handled by re-enrollment.
func pinUpdateKey(cfg config, b64 string) {
	path := updateKeyPath(cfg)
	if _, err := os.Stat(path); err == nil {
		return // already pinned
	}
	if raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(b64)); err != nil || len(raw) != ed25519.PublicKeySize {
		log.Printf("ignoring malformed update-signing key from broker")
		return
	}
	if err := os.WriteFile(path, []byte(strings.TrimSpace(b64)+"\n"), 0o600); err != nil {
		log.Printf("could not pin update-signing key: %v", err)
		return
	}
	log.Printf("pinned agent-update signing key (%s)", path)
}

// loadPinnedUpdateKey returns the pinned ed25519 public key, or nil if none.
func loadPinnedUpdateKey(cfg config) ed25519.PublicKey {
	b, err := os.ReadFile(updateKeyPath(cfg))
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil // genuinely no key pinned — legacy path
		}
		// The pin file exists but can't be read (permissions/IO). Fail closed — a
		// non-nil, wrong-length key makes verify + uninstall refuse — rather than
		// silently dropping to the unsigned path.
		log.Printf("pinned update key unreadable (%v) — failing closed until it can be read", err)
		return ed25519.PublicKey{}
	}
	raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(string(b)))
	if err != nil || len(raw) != ed25519.PublicKeySize {
		log.Printf("pinned update key is malformed — refusing updates until re-pinned")
		return ed25519.PublicKey{} // non-nil, wrong length → verifyUpdateSignature refuses (fails closed)
	}
	return ed25519.PublicKey(raw)
}

// credHash mirrors the server (fabric-credentials.ts): sha256(secret) hex, where
// the credential is cbroagent_<prefix>_<secret>. Returns "" for a malformed cred.
func credHash(cred string) string {
	const pfx = "cbroagent_"
	if !strings.HasPrefix(cred, pfx) {
		return ""
	}
	rest := cred[len(pfx):]
	i := strings.IndexByte(rest, '_')
	if i <= 0 || i >= len(rest)-1 {
		return ""
	}
	sum := sha256.Sum256([]byte(rest[i+1:]))
	return hex.EncodeToString(sum[:])
}

// uninstallAuthorized reports whether an uninstall command may proceed. With no
// pinned update key (signing not set up) it's the legacy path — always allowed.
// Once a key is pinned, the command must carry a valid ed25519 signature over
// "uninstall:<credHash>:<issuedAt>", bound to THIS agent's credential (so a token
// can't be replayed to another agent) and fresh (±1h) — fail-closed otherwise.
func uninstallAuthorized(cfg config, cred string, issuedAt int64, sigB64 string) bool {
	return signedCommandOK(cfg, cred, issuedAt, sigB64, "uninstall", "")
}

// updatesAuthorized checks an OS update install/restart command the same way: an
// ed25519 signature over "updates:<credHash>:<issuedAt>:<runId>:<action>:<scope>:<reboot>",
// so the exact options can't be altered in flight and a token can't be replayed
// to another agent. Legacy (no pinned key) agents accept it unsigned.
func updatesAuthorized(cfg config, cred string, issuedAt int64, sigB64, runID, action, scope, reboot string) bool {
	if runID == "" || strings.ContainsAny(runID+scope+reboot, ":") {
		return false
	}
	return signedCommandOK(cfg, cred, issuedAt, sigB64, "updates", fmt.Sprintf(":%s:%s:%s:%s", runID, action, scope, reboot))
}

// signedCommandOK: with no pinned key it's the legacy path (allowed). Once a key
// is pinned the command must carry a valid signature over
// "<prefix>:<credHash>:<issuedAt><suffix>", fresh (±1h) — fail-closed otherwise.
func signedCommandOK(cfg config, cred string, issuedAt int64, sigB64, prefix, suffix string) bool {
	pub := loadPinnedUpdateKey(cfg)
	if pub == nil {
		return true // no key pinned — legacy behavior
	}
	if len(pub) != ed25519.PublicKeySize {
		log.Printf("pinned update key is malformed — refusing %s until re-pinned", prefix)
		return false
	}
	if sigB64 == "" || issuedAt == 0 {
		return false
	}
	if d := time.Now().Unix() - issuedAt; d > 3600 || d < -3600 {
		log.Printf("%s authorization timestamp out of range (%ds) — refusing", prefix, d)
		return false
	}
	sig, err := base64.StdEncoding.DecodeString(strings.TrimSpace(sigB64))
	if err != nil || len(sig) != ed25519.SignatureSize {
		return false
	}
	ch := credHash(cred)
	if ch == "" {
		return false
	}
	return ed25519.Verify(pub, []byte(fmt.Sprintf("%s:%s:%d%s", prefix, ch, issuedAt, suffix)), sig)
}

// verifyUpdateSignature refuses an update binary that isn't validly signed for a
// pinned key. When no key is pinned (signing not set up for this agent), it's a
// no-op — the legacy path — so signing can be rolled out without touching agents.
func verifyUpdateSignature(cfg config, binPath string) error {
	pub := loadPinnedUpdateKey(cfg)
	if pub == nil {
		return nil // no key pinned yet — legacy behavior
	}
	// A malformed pin file returns a non-nil, wrong-length key. ed25519.Verify
	// PANICS on a non-32-byte key, so guard here and fail closed (refuse the
	// update) rather than crashing the agent into a restart loop.
	if len(pub) != ed25519.PublicKeySize {
		return fmt.Errorf("pinned update key is malformed — refusing update until re-pinned")
	}
	sigURL := strings.TrimRight(cfg.URL, "/") + "/api/fabric/agent/binary.sig?os=" + runtime.GOOS + "&arch=" + runtime.GOARCH
	client := &http.Client{Timeout: 30 * time.Second}
	resp, err := client.Get(sigURL)
	if err != nil {
		return fmt.Errorf("update signature unavailable (refusing unsigned update): %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode/100 != 2 {
		return fmt.Errorf("update signature unavailable (%s) — refusing unsigned update", resp.Status)
	}
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 4096))
	if err != nil {
		return err
	}
	sig, err := base64.StdEncoding.DecodeString(strings.TrimSpace(string(raw)))
	if err != nil || len(sig) != ed25519.SignatureSize {
		return fmt.Errorf("malformed update signature")
	}
	data, err := os.ReadFile(binPath)
	if err != nil {
		return err
	}
	sum := sha256.Sum256(data)
	if !ed25519.Verify(pub, sum[:], sig) {
		return fmt.Errorf("update signature does not verify against the pinned key — refusing update")
	}
	log.Print("agent-update signature verified against pinned key")
	return nil
}

// versionLess reports whether dotted version a is older than b (e.g. 0.2.0 < 0.3.0).
func versionLess(a, b string) bool {
	pa, pb := parseVer(a), parseVer(b)
	for i := 0; i < 3; i++ {
		if pa[i] != pb[i] {
			return pa[i] < pb[i]
		}
	}
	return false
}

func parseVer(s string) [3]int {
	var out [3]int
	for i, part := range strings.SplitN(s, ".", 3) {
		if i >= 3 {
			break
		}
		n, _ := strconv.Atoi(strings.TrimSpace(part))
		out[i] = n
	}
	return out
}

// bootTimeSec: when the machine booted (unix seconds; 0 if unknown). Sent in hello
// so Cerebro can tell a real restart from a dropped connection.
func bootTimeSec() uint64 {
	bt, err := host.BootTime()
	if err != nil {
		return 0
	}
	return bt
}

// justBooted: the machine started less than 3 minutes ago.
func justBooted() bool {
	up, err := host.Uptime()
	return err == nil && up < 180
}
