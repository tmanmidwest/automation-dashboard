package main

import "testing"

func TestCheckTransport(t *testing.T) {
	cases := []struct {
		url               string
		enrolled, allow   bool
		wantErr, wantWarn bool
	}{
		{"https://cerebro.example.com", false, false, false, false},
		{"https://cerebro.example.com", true, false, false, false},
		{"http://192.168.44.156:3000", false, false, true, false},
		{"http://192.168.44.156:3000", true, false, false, true},
		{"http://192.168.44.156:3000", false, true, false, true},
		{"http://localhost:3000", false, false, false, false},
		{"http://127.0.0.1:3000", false, false, false, false},
		{"http://[::1]:3000", false, false, false, false},
		{"cerebro.example.com", false, false, true, false},
		{"ftp://x", true, false, true, false},
	}
	for _, c := range cases {
		warn, err := checkTransport(c.url, c.enrolled, c.allow)
		if (err != nil) != c.wantErr {
			t.Errorf("%s enrolled=%v allow=%v: err=%v, wantErr=%v", c.url, c.enrolled, c.allow, err, c.wantErr)
		}
		if (warn != "") != c.wantWarn {
			t.Errorf("%s enrolled=%v allow=%v: warn=%q, wantWarn=%v", c.url, c.enrolled, c.allow, warn, c.wantWarn)
		}
	}
	if urlScheme("HTTPS://x") != "https" || urlScheme("http://x") != "http" || urlScheme("x") != "" {
		t.Error("urlScheme")
	}
}
