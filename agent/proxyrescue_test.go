package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestIsRescuableProxy(t *testing.T) {
	mk := func(sock bool, label string, port string) rescueInspect {
		var c rescueInspect
		if sock {
			c.Mounts = append(c.Mounts, struct {
				Source string `json:"Source"`
			}{Source: "/var/run/docker.sock"})
		}
		c.Config.Labels = map[string]string{}
		if label != "" {
			c.Config.Labels["io.cerebro.role"] = label
		}
		if port != "" {
			c.HostConfig.PortBindings = map[string][]struct{ HostPort string }{"2375/tcp": {{HostPort: port}}}
		}
		return c
	}
	cases := []struct {
		name string
		c    rescueInspect
		port int
		want bool
	}{
		{"labelled proxy", mk(true, "socket-proxy", ""), 2375, true},
		{"publishes the connector port", mk(true, "", "2375"), 2375, true},
		{"other port, no label", mk(true, "", "9000"), 2375, false},
		{"no socket mount (e.g. a web app on 2375)", mk(false, "socket-proxy", "2375"), 2375, false},
		{"socket-mounting app, not a proxy (e.g. portainer)", mk(true, "", ""), 2375, false},
	}
	for _, tc := range cases {
		if got, why := isRescuableProxy(tc.c, tc.port); got != tc.want {
			t.Errorf("%s: got %v (%s), want %v", tc.name, got, why, tc.want)
		}
	}
}

func TestProxyRescueAuthorized(t *testing.T) {
	dir := t.TempDir()
	cfg := config{StateDir: dir}
	cred := "cbroagent_abc_secret1"
	// No pinned key: legacy path allows it, but bad names are always refused.
	if !proxyRescueAuthorized(cfg, cred, 0, "", "run1", "cerebro_client-dockerproxy-1", 2375) {
		t.Fatal("legacy (unpinned) agent should accept")
	}
	for _, bad := range []string{"", "a b", "x;rm", "../x", "-flag"} {
		if proxyRescueAuthorized(cfg, cred, 0, "", "run1", bad, 2375) {
			t.Errorf("name %q should be refused", bad)
		}
	}
	if proxyRescueAuthorized(cfg, cred, 0, "", "run:1", "p", 2375) {
		t.Error("run id with ':' should be refused")
	}

	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	pinUpdateKeyForTest(t, cfg, pub)
	now := time.Now().Unix()
	sign := func(container string, port int) string {
		msg := fmt.Sprintf("proxy-rescue:%s:%d:%s:%s:%d", credHash(cred), now, "run1", container, port)
		return base64.StdEncoding.EncodeToString(ed25519.Sign(priv, []byte(msg)))
	}
	sig := sign("proxy", 2375)
	if !proxyRescueAuthorized(cfg, cred, now, sig, "run1", "proxy", 2375) {
		t.Fatal("valid signature refused")
	}
	if proxyRescueAuthorized(cfg, cred, now, "", "run1", "proxy", 2375) {
		t.Error("pinned agent accepted an unsigned command")
	}
	if proxyRescueAuthorized(cfg, cred, now, sig, "run1", "portainer", 2375) {
		t.Error("signature for one container accepted for another")
	}
	if proxyRescueAuthorized(cfg, cred, now, sig, "run1", "proxy", 2376) {
		t.Error("signature for one port accepted for another")
	}
	if proxyRescueAuthorized(cfg, "cbroagent_def_secret2", now, sig, "run1", "proxy", 2375) {
		t.Error("token replayed to another agent was accepted")
	}
}

func pinUpdateKeyForTest(t *testing.T, cfg config, pub ed25519.PublicKey) {
	t.Helper()
	pinUpdateKey(cfg, base64.StdEncoding.EncodeToString(pub))
	if got := loadPinnedUpdateKey(cfg); got == nil {
		t.Fatalf("key not pinned under %s", filepath.Join(cfg.StateDir))
	}
}

// TestRescueProxyLiveDocker runs the rescue against a real Docker daemon.
// CEREBRO_TEST_DOCKER=1 CEREBRO_TEST_PROXY_IMAGE=tecnativa/docker-socket-proxy go test -run Live
func TestRescueProxyLiveDocker(t *testing.T) {
	if os.Getenv("CEREBRO_TEST_DOCKER") != "1" {
		t.Skip("set CEREBRO_TEST_DOCKER=1 to run against the local Docker daemon")
	}
	img := os.Getenv("CEREBRO_TEST_PROXY_IMAGE")
	if img == "" {
		img = "tecnativa/docker-socket-proxy:latest"
	}
	const name = "rescue-test-proxy"
	const port = 23999
	sh := func(args ...string) string {
		out, err := exec.Command("docker", args...).CombinedOutput()
		if err != nil {
			t.Fatalf("docker %v: %v\n%s", args, err, out)
		}
		return strings.TrimSpace(string(out))
	}
	cleanup := func() {
		out, _ := exec.Command("docker", "ps", "-aq", "--filter", "name=^/"+name).Output()
		for _, id := range strings.Fields(string(out)) {
			_ = exec.Command("docker", "rm", "-f", id).Run()
		}
	}
	run := func(cname string, label bool) string {
		args := []string{"run", "-d", "--name", cname, "-v", "/var/run/docker.sock:/var/run/docker.sock", "-p", fmt.Sprintf("%d:2375", port), "-e", "DISABLE_IPV6=1"}
		if label {
			args = append(args, "--label", "io.cerebro.role=socket-proxy")
		}
		return sh(append(args, img)...)
	}
	state := func(cname string) string {
		out, err := exec.Command("docker", "inspect", "-f", "{{.State.Status}}", cname).Output()
		if err != nil {
			return "missing"
		}
		return strings.TrimSpace(string(out))
	}
	d := newDockerLocal(dockerSocketPath())
	cleanup()
	t.Cleanup(cleanup)

	// 1. Stopped proxy → started.
	run(name, false)
	sh("stop", name)
	o := rescueProxy(d, name, port)
	if !o.OK || o.Action != "started" || !o.Answers || state(name) != "running" {
		t.Fatalf("stopped: %+v state=%s", o, state(name))
	}

	// 2. Running but (supposedly) not answering → restarted.
	o = rescueProxy(d, name, port)
	if !o.OK || o.Action != "restarted" || !o.Answers {
		t.Fatalf("running: %+v", o)
	}

	// 3. Interrupted swap: old renamed aside + stopped, new one created → old one restored.
	oldID := sh("inspect", "-f", "{{.Id}}", name)
	sh("stop", name)
	sh("rename", name, name+"-cerebro-old-1700000000")
	sh("create", "--name", name, "-v", "/var/run/docker.sock:/var/run/docker.sock", "-p", fmt.Sprintf("%d:2375", port), img)
	o = rescueProxy(d, name, port)
	if !o.OK || o.Action != "restored-previous" || !o.Answers {
		t.Fatalf("aside: %+v", o)
	}
	if got := sh("inspect", "-f", "{{.Id}}", name); got != oldID {
		t.Fatalf("expected the old container back (%s), got %s", oldID[:12], got[:12])
	}
	if state(name+"-cerebro-old-1700000000") != "missing" {
		t.Fatal("aside name still present")
	}

	// 4. Refuses a non-proxy container with that name (no socket mount).
	cleanup()
	sh("run", "-d", "--name", name, "-p", fmt.Sprintf("%d:2375", port), "--entrypoint", "sleep", img, "300")
	sh("stop", "-t", "0", name)
	o = rescueProxy(d, name, port)
	if o.OK || state(name) != "exited" {
		t.Fatalf("non-proxy should be refused and left alone: %+v state=%s", o, state(name))
	}

	// 5. Unknown name.
	cleanup()
	if o = rescueProxy(d, name, port); o.OK {
		t.Fatalf("missing container: %+v", o)
	}
}
