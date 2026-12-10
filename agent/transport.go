package main

import (
	"fmt"
	"net"
	"net/url"
	"strings"
)

// Transport security for the agent's link to Cerebro.
//
// The agent derives its WebSocket scheme from CEREBRO_URL: https:// → wss://
// (TLS), http:// → ws:// (plaintext). A plaintext link would carry the agent's
// bearer credential, health data and every tunnelled byte in the clear, so:
//
//   - a NEW install (no saved credential yet) refuses an http:// URL unless the
//     host is loopback or CEREBRO_ALLOW_INSECURE=1 is set;
//   - an agent that is ALREADY enrolled on an http:// URL keeps connecting (so a
//     self-update never strands a box Cerebro can no longer reach) but logs a
//     loud warning and reports the scheme in hello, so Cerebro flags it.

// urlScheme returns "https", "http" or "" (unparseable/other) for CEREBRO_URL.
func urlScheme(raw string) string {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return ""
	}
	switch strings.ToLower(u.Scheme) {
	case "https", "wss":
		return "https"
	case "http", "ws":
		return "http"
	}
	return ""
}

// isLoopbackURL reports whether CEREBRO_URL points at this machine (plaintext
// to localhost never crosses a network).
func isLoopbackURL(raw string) bool {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil {
		return false
	}
	h := u.Hostname()
	if strings.EqualFold(h, "localhost") {
		return true
	}
	ip := net.ParseIP(h)
	return ip != nil && ip.IsLoopback()
}

// allowInsecure reads CEREBRO_ALLOW_INSECURE (env or config.env, via loadConfig).
func allowInsecure(v string) bool {
	switch strings.ToLower(strings.TrimSpace(v)) {
	case "1", "true", "yes", "on":
		return true
	}
	return false
}

// checkTransport decides whether the agent may use cfg.URL. enrolled says the box
// already holds a credential. It returns a non-nil error to refuse, and a
// warning string (possibly empty) to log when it proceeds on plaintext.
func checkTransport(rawURL string, enrolled, allow bool) (warning string, err error) {
	switch urlScheme(rawURL) {
	case "https":
		return "", nil
	case "http":
		if isLoopbackURL(rawURL) {
			return "", nil
		}
		if allow {
			return "CEREBRO_URL is http:// — this connection is NOT encrypted (allowed by CEREBRO_ALLOW_INSECURE).", nil
		}
		if !enrolled {
			return "", fmt.Errorf("refusing to enroll over plaintext: CEREBRO_URL is %s. Use the https:// address of Cerebro (or set CEREBRO_ALLOW_INSECURE=1 if you really mean it)", rawURL)
		}
		return "CEREBRO_URL is http:// — this connection is NOT encrypted; the credential and all traffic cross the network in the clear. Change CEREBRO_URL in config.env to the https:// address and restart the agent.", nil
	default:
		return "", fmt.Errorf("CEREBRO_URL must start with https:// (got %q)", rawURL)
	}
}
