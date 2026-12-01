package main

// Proxy rescue (docs/cerebro-plumbing.md, "When the host can't be reached").
//
// Cerebro reaches each Docker host through a socket proxy container. If an update
// of that proxy goes wrong and neither the proxy nor the test proxy answers,
// Cerebro has no way back in through Docker. The health agent on the same box
// still has its own connection, so Cerebro can send it one fixed, signed command:
// "rescue the proxy container named X". The agent then talks to the local Docker
// socket and does exactly one of:
//
//   - put back the previous proxy container the update renamed aside
//     (<name>-cerebro-old-<n>), replacing the new one;
//   - start the proxy container if it is stopped;
//   - restart it if it is running but not answering.
//
// It never runs a command line and only touches a container that mounts the
// Docker socket and is a Cerebro socket proxy (labelled io.cerebro.role=socket-proxy,
// or publishing the port Cerebro connects to). The box can opt out with
// CEREBRO_PROXY_RESCUE=off in config.env.

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"
)

var proxyNameRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$`)

const proxyAsideMarker = "-cerebro-old-"

// proxyRescueAuthorized: an ed25519 signature over
// "proxy-rescue:<credHash>:<issuedAt>:<runId>:<container>:<port>", so the target
// can't be swapped in flight and the token can't be replayed to another agent.
func proxyRescueAuthorized(cfg config, cred string, issuedAt int64, sigB64, runID, container string, port int) bool {
	if runID == "" || strings.Contains(runID, ":") || !proxyNameRe.MatchString(container) {
		return false
	}
	return signedCommandOK(cfg, cred, issuedAt, sigB64, "proxy-rescue", fmt.Sprintf(":%s:%s:%d", runID, container, port))
}

func dockerSocketPath() string {
	if p := strings.TrimSpace(os.Getenv("CEREBRO_DOCKER_SOCKET")); p != "" {
		return p
	}
	return "/var/run/docker.sock"
}

type dockerLocal struct {
	hc *http.Client
}

func newDockerLocal(sock string) *dockerLocal {
	return &dockerLocal{hc: &http.Client{
		Timeout: 60 * time.Second,
		Transport: &http.Transport{
			DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
				var d net.Dialer
				return d.DialContext(ctx, "unix", sock)
			},
		},
	}}
}

func (d *dockerLocal) do(method, path string, out any) (int, error) {
	req, err := http.NewRequest(method, "http://docker"+path, nil)
	if err != nil {
		return 0, err
	}
	res, err := d.hc.Do(req)
	if err != nil {
		return 0, err
	}
	defer res.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(res.Body, 8<<20))
	if out != nil && res.StatusCode < 300 && len(body) > 0 {
		if err := json.Unmarshal(body, out); err != nil {
			return res.StatusCode, err
		}
	}
	if res.StatusCode >= 300 && res.StatusCode != 304 {
		msg := strings.TrimSpace(string(body))
		var e struct {
			Message string `json:"message"`
		}
		if json.Unmarshal(body, &e) == nil && e.Message != "" {
			msg = e.Message
		}
		return res.StatusCode, fmt.Errorf("docker %s %s: %d %s", method, path, res.StatusCode, msg)
	}
	return res.StatusCode, nil
}

type rescueContainer struct {
	ID    string
	Name  string
	State string // running | exited | created | ...
}

type rescueInspect struct {
	ID    string `json:"Id"`
	Name  string `json:"Name"`
	Image string `json:"Image"`
	State struct {
		Running bool `json:"Running"`
	} `json:"State"`
	Config struct {
		Image  string            `json:"Image"`
		Labels map[string]string `json:"Labels"`
	} `json:"Config"`
	HostConfig struct {
		Binds        []string                               `json:"Binds"`
		PortBindings map[string][]struct{ HostPort string } `json:"PortBindings"`
	} `json:"HostConfig"`
	Mounts []struct {
		Source string `json:"Source"`
	} `json:"Mounts"`
}

// isRescuableProxy: mounts the Docker socket AND is a Cerebro socket proxy, either
// by label or by publishing the port Cerebro connects through.
func isRescuableProxy(c rescueInspect, port int) (bool, string) {
	sock := false
	for _, m := range c.Mounts {
		if strings.HasSuffix(m.Source, "docker.sock") {
			sock = true
		}
	}
	for _, b := range c.HostConfig.Binds {
		if strings.HasPrefix(b, "/var/run/docker.sock:") || strings.HasPrefix(b, "/run/docker.sock:") {
			sock = true
		}
	}
	if !sock {
		return false, "it doesn't mount the Docker socket, so it isn't a socket proxy"
	}
	if c.Config.Labels["io.cerebro.role"] == "socket-proxy" {
		return true, ""
	}
	if port > 0 {
		want := strconv.Itoa(port)
		for _, bs := range c.HostConfig.PortBindings {
			for _, b := range bs {
				if b.HostPort == want {
					return true, ""
				}
			}
		}
	}
	return false, fmt.Sprintf("it isn't labelled as Cerebro's socket proxy and doesn't publish port %d", port)
}

type proxyRescueOutcome struct {
	OK      bool   `json:"ok"`
	Action  string `json:"action"` // restored-previous | started | restarted | none
	Message string `json:"message"`
	Answers bool   `json:"answers"` // the proxy answers on its port afterwards
}

// rescueProxy is the whole command. port is the host port Cerebro reaches the proxy on.
func rescueProxy(d *dockerLocal, name string, port int) proxyRescueOutcome {
	fail := func(f string, a ...any) proxyRescueOutcome {
		return proxyRescueOutcome{Action: "none", Message: fmt.Sprintf(f, a...)}
	}
	if !proxyNameRe.MatchString(name) {
		return fail("Refused: %q isn't a container name.", name)
	}
	var list []struct {
		ID    string   `json:"Id"`
		Names []string `json:"Names"`
		State string   `json:"State"`
	}
	q := url.Values{"all": {"1"}}
	if _, err := d.do("GET", "/containers/json?"+q.Encode(), &list); err != nil {
		return fail("Couldn't reach Docker on this machine: %v", err)
	}
	var current, aside *rescueContainer
	for _, c := range list {
		n := ""
		if len(c.Names) > 0 {
			n = strings.TrimPrefix(c.Names[0], "/")
		}
		rc := &rescueContainer{ID: c.ID, Name: n, State: c.State}
		if n == name {
			current = rc
		} else if strings.HasPrefix(n, name+proxyAsideMarker) && (aside == nil || n > aside.Name) {
			aside = rc
		}
	}
	if current == nil && aside == nil {
		return fail("No container named %s on this machine. Is this the right host?", name)
	}
	// Check every container we'd touch really is a socket proxy.
	for _, c := range []*rescueContainer{current, aside} {
		if c == nil {
			continue
		}
		var ins rescueInspect
		if _, err := d.do("GET", "/containers/"+c.ID+"/json", &ins); err != nil {
			return fail("Couldn't inspect %s: %v", c.Name, err)
		}
		if ok, why := isRescuableProxy(ins, port); !ok {
			return fail("Refused to touch %s: %s.", c.Name, why)
		}
	}

	var out proxyRescueOutcome
	switch {
	case aside != nil:
		// The update renamed the known-good proxy aside and the new one isn't working:
		// put the old one back.
		if current != nil {
			if current.State == "running" {
				if _, err := d.do("POST", "/containers/"+current.ID+"/stop?t=5", nil); err != nil {
					return fail("Couldn't stop the new %s: %v", name, err)
				}
			}
			if _, err := d.do("DELETE", "/containers/"+current.ID+"?force=1", nil); err != nil {
				return fail("Couldn't remove the new %s: %v", name, err)
			}
		}
		if _, err := d.do("POST", "/containers/"+aside.ID+"/rename?name="+url.QueryEscape(name), nil); err != nil {
			return fail("Couldn't rename %s back to %s: %v", aside.Name, name, err)
		}
		if aside.State != "running" {
			if _, err := d.do("POST", "/containers/"+aside.ID+"/start", nil); err != nil {
				return fail("Put the previous %s back but couldn't start it: %v", name, err)
			}
		}
		out = proxyRescueOutcome{OK: true, Action: "restored-previous", Message: fmt.Sprintf("Put the previous %s back (it was renamed %s during the update) and started it.", name, aside.Name)}
	case current.State != "running":
		if _, err := d.do("POST", "/containers/"+current.ID+"/start", nil); err != nil {
			return fail("Couldn't start %s: %v", name, err)
		}
		out = proxyRescueOutcome{OK: true, Action: "started", Message: fmt.Sprintf("Started %s (it was %s).", name, current.State)}
	default:
		if _, err := d.do("POST", "/containers/"+current.ID+"/restart?t=5", nil); err != nil {
			return fail("Couldn't restart %s: %v", name, err)
		}
		out = proxyRescueOutcome{OK: true, Action: "restarted", Message: fmt.Sprintf("Restarted %s (it was running but not answering).", name)}
	}
	if port > 0 {
		out.Answers = waitProxyAnswers(port, 15*time.Second)
		if out.Answers {
			out.Message += fmt.Sprintf(" It answers on port %d.", port)
		} else {
			out.Message += fmt.Sprintf(" It doesn't answer on port %d yet.", port)
		}
	}
	return out
}

func waitProxyAnswers(port int, within time.Duration) bool {
	hc := &http.Client{Timeout: 3 * time.Second}
	deadline := time.Now().Add(within)
	for {
		res, err := hc.Get(fmt.Sprintf("http://127.0.0.1:%d/_ping", port))
		if err == nil {
			res.Body.Close()
			if res.StatusCode == 200 {
				return true
			}
		}
		if time.Now().After(deadline) {
			return false
		}
		time.Sleep(time.Second)
	}
}

// handleProxyRescue runs the command and reports a "proxy-rescue-result" frame.
func handleProxyRescue(cfg config, cred string, c ctrlFrame, emit func(map[string]any)) {
	reply := func(o proxyRescueOutcome) {
		emit(map[string]any{"t": "proxy-rescue-result", "runId": c.RunID, "container": c.Container, "result": o})
	}
	if strings.EqualFold(strings.TrimSpace(cfg.ProxyRescue), "off") {
		reply(proxyRescueOutcome{Action: "none", Message: "Refused: proxy rescue is turned off on this machine (CEREBRO_PROXY_RESCUE=off)."})
		return
	}
	if !proxyRescueAuthorized(cfg, cred, c.IssuedAt, c.Sig, c.RunID, c.Container, c.Port) {
		log.Printf("refusing proxy rescue %s: not signed by the pinned update key", c.RunID)
		reply(proxyRescueOutcome{Action: "none", Message: "Refused: the command wasn't signed by the key this agent trusts."})
		return
	}
	sock := dockerSocketPath()
	if _, err := os.Stat(sock); err != nil {
		reply(proxyRescueOutcome{Action: "none", Message: fmt.Sprintf("No Docker socket at %s on this machine.", sock)})
		return
	}
	log.Printf("proxy rescue %s: %s (port %d)", c.RunID, c.Container, c.Port)
	o := rescueProxy(newDockerLocal(sock), c.Container, c.Port)
	log.Printf("proxy rescue %s: %s", c.RunID, o.Message)
	reply(o)
}
