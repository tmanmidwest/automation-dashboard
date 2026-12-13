package main

// Pure parsers for the hardware collector (hardware.go): smartctl JSON, ipmitool
// `sdr elist`, zpool output and hwmon chip names. No I/O, so they are unit-tested
// on any OS (hardware_test.go).

import (
	"encoding/json"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

// ── smartctl ────────────────────────────────────────────────────────────────

type smartScan struct {
	Devices []struct {
		Name     string `json:"name"`
		Type     string `json:"type"`
		Protocol string `json:"protocol"`
	} `json:"devices"`
}

type smartDevice struct{ Name, Type, Protocol string }

// parseSmartScan reads `smartctl --scan-open --json`. Duplicates (the same disk
// seen as /dev/sda and through a RAID card) are kept: the serial dedupes later.
func parseSmartScan(b []byte) []smartDevice {
	var s smartScan
	if json.Unmarshal(b, &s) != nil {
		return nil
	}
	out := []smartDevice{}
	seen := map[string]bool{}
	for _, d := range s.Devices {
		if d.Name == "" {
			continue
		}
		k := d.Name + "|" + d.Type
		if seen[k] {
			continue
		}
		seen[k] = true
		out = append(out, smartDevice{d.Name, d.Type, d.Protocol})
	}
	return out
}

type smartAttr struct {
	ID    int    `json:"id"`
	Name  string `json:"name"`
	Value int64  `json:"value"`
	Raw   struct {
		Value int64 `json:"value"`
	} `json:"raw"`
}

type smartJSON struct {
	Smartctl struct {
		ExitStatus int `json:"exit_status"`
		Messages   []struct {
			String   string `json:"string"`
			Severity string `json:"severity"`
		} `json:"messages"`
	} `json:"smartctl"`
	Device struct {
		Protocol string `json:"protocol"`
	} `json:"device"`
	ModelName       string `json:"model_name"`
	ScsiModelName   string `json:"scsi_model_name"`
	ScsiProduct     string `json:"scsi_product"`
	SerialNumber    string `json:"serial_number"`
	FirmwareVersion string `json:"firmware_version"`
	RotationRate    *int64 `json:"rotation_rate"`
	UserCapacity    struct {
		Bytes uint64 `json:"bytes"`
	} `json:"user_capacity"`
	NvmeTotalCapacity uint64 `json:"nvme_total_capacity"`
	SmartStatus       *struct {
		Passed bool `json:"passed"`
	} `json:"smart_status"`
	Temperature *struct {
		Current *float64 `json:"current"`
	} `json:"temperature"`
	PowerOnTime *struct {
		Hours *int64 `json:"hours"`
	} `json:"power_on_time"`
	AtaSmartAttributes *struct {
		Table []smartAttr `json:"table"`
	} `json:"ata_smart_attributes"`
	AtaDeviceStatistics *struct {
		Pages []struct {
			Table []struct {
				Name  string `json:"name"`
				Value *int64 `json:"value"`
			} `json:"table"`
		} `json:"pages"`
	} `json:"ata_device_statistics"`
	Nvme *struct {
		CriticalWarning *int64   `json:"critical_warning"`
		Temperature     *float64 `json:"temperature"`
		AvailableSpare  *float64 `json:"available_spare"`
		SpareThreshold  *float64 `json:"available_spare_threshold"`
		PercentageUsed  *float64 `json:"percentage_used"`
		PowerOnHours    *int64   `json:"power_on_hours"`
		MediaErrors     *int64   `json:"media_errors"`
	} `json:"nvme_smart_health_information_log"`
	ScsiPercentUsed  *float64 `json:"scsi_percentage_used_endurance_indicator"`
	ScsiGrownDefects *int64   `json:"scsi_grown_defect_list"`
	ScsiErrorLog     *struct {
		Read *struct {
			Uncorrected *int64 `json:"total_uncorrected_errors"`
		} `json:"read"`
	} `json:"scsi_error_counter_log"`
}

// SSD life-left attributes whose *normalized* value counts down from 100.
var ataLifeLeftAttrs = []int{231, 233, 177, 202, 169}

// parseSmart turns one `smartctl --json -a` result into a drive summary.
func parseSmart(dev smartDevice, b []byte) hwDrive {
	d := hwDrive{Device: dev.Name, Type: "unknown", Health: "unknown"}
	if dev.Type != "" && dev.Type != "sat" && dev.Type != "nvme" && dev.Type != "scsi" && dev.Type != "ata" {
		d.DevType = dev.Type
	}
	var s smartJSON
	if err := json.Unmarshal(b, &s); err != nil {
		d.Error = "smartctl gave no readable output"
		return d
	}
	for _, m := range s.Smartctl.Messages {
		up := strings.ToUpper(m.String)
		if strings.Contains(up, "STANDBY") || strings.Contains(up, "SLEEP") {
			d.Standby = true
			return d
		}
	}
	d.Model = firstNonEmpty(s.ModelName, s.ScsiModelName, s.ScsiProduct)
	d.Serial = strings.TrimSpace(s.SerialNumber)
	d.Firmware = s.FirmwareVersion
	d.Bytes = s.UserCapacity.Bytes
	if d.Bytes == 0 {
		d.Bytes = s.NvmeTotalCapacity
	}
	proto := strings.ToUpper(firstNonEmpty(s.Device.Protocol, dev.Protocol))
	switch {
	case proto == "NVME":
		d.Type = "nvme"
	case s.RotationRate != nil && *s.RotationRate == 0:
		d.Type = "ssd"
	case s.RotationRate != nil && *s.RotationRate > 0:
		d.Type = "hdd"
	}
	if s.SmartStatus != nil {
		if s.SmartStatus.Passed {
			d.Health = "passed"
		} else {
			d.Health = "failed"
		}
	}
	if s.Temperature != nil && s.Temperature.Current != nil && *s.Temperature.Current > 0 && *s.Temperature.Current < 150 {
		d.TempC = s.Temperature.Current
	}
	if s.PowerOnTime != nil && s.PowerOnTime.Hours != nil {
		d.PowerOnHours = s.PowerOnTime.Hours
	}
	if n := s.Nvme; n != nil {
		d.CriticalWarning = n.CriticalWarning
		d.SparePct = n.AvailableSpare
		d.SpareThreshold = n.SpareThreshold
		d.MediaErrors = n.MediaErrors
		if n.PercentageUsed != nil {
			d.WearPct = clampPct(*n.PercentageUsed)
		}
		if d.PowerOnHours == nil {
			d.PowerOnHours = n.PowerOnHours
		}
		if d.TempC == nil && n.Temperature != nil && *n.Temperature > 0 && *n.Temperature < 150 {
			d.TempC = n.Temperature
		}
	}
	if a := s.AtaSmartAttributes; a != nil {
		by := map[int]smartAttr{}
		for _, x := range a.Table {
			by[x.ID] = x
		}
		raw := func(id int) *int64 {
			if x, ok := by[id]; ok {
				v := x.Raw.Value
				return &v
			}
			return nil
		}
		d.Reallocated = raw(5)
		d.Pending = raw(197)
		d.Uncorrectable = raw(198)
		d.CRCErrors = raw(199)
		if d.Type != "hdd" {
			for _, id := range ataLifeLeftAttrs {
				if x, ok := by[id]; ok && x.Value >= 0 && x.Value <= 100 {
					d.WearPct = clampPct(float64(100 - x.Value))
					break
				}
			}
		}
	}
	// The device-statistics endurance indicator is the drive's own "% used": prefer it.
	if st := s.AtaDeviceStatistics; st != nil && d.Type != "hdd" {
		for _, p := range st.Pages {
			for _, row := range p.Table {
				if strings.Contains(strings.ToLower(row.Name), "percentage used endurance") && row.Value != nil {
					d.WearPct = clampPct(float64(*row.Value))
				}
			}
		}
	}
	if s.ScsiPercentUsed != nil {
		d.WearPct = clampPct(*s.ScsiPercentUsed)
	}
	if s.ScsiGrownDefects != nil && d.Reallocated == nil {
		d.Reallocated = s.ScsiGrownDefects
	}
	if s.ScsiErrorLog != nil && s.ScsiErrorLog.Read != nil && d.Uncorrectable == nil {
		d.Uncorrectable = s.ScsiErrorLog.Read.Uncorrected
	}
	// Exit bit 1 = the device couldn't be opened; bit 2 = a SMART command failed.
	if s.Smartctl.ExitStatus&0x3 != 0 && d.Model == "" {
		for _, m := range s.Smartctl.Messages {
			if m.Severity == "error" {
				d.Error = truncate(m.String, 200)
				break
			}
		}
		if d.Error == "" {
			d.Error = "smartctl could not read this drive"
		}
	}
	return d
}

// dedupeDrives drops a second view of the same physical drive (same serial).
func dedupeDrives(in []hwDrive) []hwDrive {
	seen := map[string]bool{}
	out := make([]hwDrive, 0, len(in))
	for _, d := range in {
		if d.Serial != "" {
			k := strings.ToLower(d.Model + "|" + d.Serial)
			if seen[k] {
				continue
			}
			seen[k] = true
		}
		out = append(out, d)
	}
	return dropRaidVolumes(out)
}

// raidPassthrough: smartctl -d types that read a physical disk behind a RAID card.
var raidPassthrough = regexp.MustCompile(`(?i)\b(megaraid|cciss|aacraid|3ware|areca|hpt|sssraid)\b`)

// dropRaidVolumes: when the disks behind a RAID card are read directly (megaraid,N …),
// the card's logical volumes (/dev/sda = "DELL PERC H730 Mini") are left out: they
// have no SMART of their own and would count every disk twice.
func dropRaidVolumes(in []hwDrive) []hwDrive {
	pass := false
	for _, d := range in {
		if raidPassthrough.MatchString(d.DevType) {
			pass = true
			break
		}
	}
	if !pass {
		return in
	}
	out := in[:0:0]
	for _, d := range in {
		if d.DevType == "" && d.Health == "unknown" && d.Type == "unknown" {
			continue
		}
		out = append(out, d)
	}
	return out
}

// classifyDiskBuses turns /sys/block names (and where each links to) into the set of
// buses the machine's disks use.
func classifyDiskBuses(names []string, realPath map[string]string) []string {
	seen := map[string]bool{}
	for _, n := range names {
		var bus string
		switch {
		case strings.HasPrefix(n, "nvme"):
			bus = "nvme"
		case strings.HasPrefix(n, "mmcblk"):
			if strings.Contains(n, "boot") || strings.Contains(n, "rpmb") {
				continue
			}
			bus = "mmc"
		case strings.HasPrefix(n, "sd"):
			if strings.Contains(realPath[n], "/usb") {
				bus = "usb"
			} else {
				bus = "sata"
			}
		case strings.HasPrefix(n, "vd"), strings.HasPrefix(n, "xvd"):
			bus = "virtio"
		default:
			continue // loop, ram, zram, dm-, md, sr, nbd …
		}
		seen[bus] = true
	}
	out := make([]string, 0, len(seen))
	for b := range seen {
		out = append(out, b)
	}
	sort.Strings(out)
	return out
}

// joinBoard: "Dell Inc." + "PowerEdge R730" → "Dell Inc. PowerEdge R730", leaving out
// the placeholders cheap boards ship with.
func joinBoard(vendor, product string) string {
	junk := regexp.MustCompile(`(?i)^(to be filled|default string|system product name|system manufacturer|not specified|none|o\.e\.m\.?)`)
	var parts []string
	for _, p := range []string{vendor, product} {
		p = strings.TrimSpace(p)
		if p == "" || junk.MatchString(p) {
			continue
		}
		parts = append(parts, p)
	}
	return strings.Join(parts, " ")
}

// ── ipmitool ────────────────────────────────────────────────────────────────

type ipmiReadings struct {
	Temps      []hwTemp
	Fans       []hwFan
	PSUs       []hwPSU
	PowerWatts *float64
	InletC     *float64
}

var (
	reNumUnit   = regexp.MustCompile(`^(-?[0-9]+(?:\.[0-9]+)?)\s+(.+)$`)
	rePowerName = regexp.MustCompile(`(?i)(pwr|power)\s*consum|system\s*level|total\s*power|sys(tem)?\s*power|^pwr$|input\s*power`)
	rePSUName   = regexp.MustCompile(`(?i)^ps\s*\d|power supply`)
)

// parseIPMISdr reads `ipmitool sdr elist`:
//
//	Inlet Temp       | 04h | ok  |  7.1 | 23 degrees C
//	Fan1 RPM         | 30h | ok  |  7.1 | 5280 RPM
//	Pwr Consumption  | 77h | ok  |  7.1 | 140 Watts
//	PS1 Status       | 25h | ok  | 10.1 | Presence detected
func parseIPMISdr(out string) *ipmiReadings {
	r := &ipmiReadings{}
	for _, line := range strings.Split(out, "\n") {
		parts := strings.Split(line, "|")
		if len(parts) < 5 {
			continue
		}
		name := strings.TrimSpace(parts[0])
		status := strings.ToLower(strings.TrimSpace(parts[2]))
		entity := strings.TrimSpace(parts[3])
		reading := strings.TrimSpace(parts[4])
		if name == "" {
			continue
		}
		st := ipmiStatus(status)
		lname := strings.ToLower(name)
		isPSU := strings.HasPrefix(entity, "10.") || strings.Contains(lname, "redundan") || rePSUName.MatchString(name)

		if m := reNumUnit.FindStringSubmatch(reading); m != nil {
			v, err := strconv.ParseFloat(m[1], 64)
			if err != nil {
				continue
			}
			unit := strings.ToLower(m[2])
			switch {
			case strings.Contains(unit, "degrees c"):
				t := hwTemp{Label: name, C: v, Source: "ipmi", Status: st}
				switch {
				case strings.Contains(lname, "inlet") || strings.Contains(lname, "ambient"):
					t.Kind = "inlet"
					if r.InletC == nil {
						vv := v
						r.InletC = &vv
					}
				case strings.Contains(lname, "exhaust"):
					t.Kind = "exhaust"
				case strings.HasPrefix(entity, "3.") || strings.Contains(lname, "cpu") || strings.Contains(lname, "proc"):
					t.Kind = "cpu"
					if name == "Temp" {
						t.Label = "CPU " + strings.TrimPrefix(entity, "3.")
					}
				default:
					t.Kind = "board"
				}
				r.Temps = append(r.Temps, t)
			case unit == "rpm":
				r.Fans = append(r.Fans, hwFan{Label: strings.TrimSpace(strings.TrimSuffix(name, " RPM")), RPM: v, Source: "ipmi", Status: st})
			case unit == "watts":
				if r.PowerWatts == nil && (rePowerName.MatchString(name) || !isPSU) {
					vv := v
					r.PowerWatts = &vv
				}
			}
			continue
		}
		// Discrete sensors: only power supplies matter here.
		if isPSU && status != "ns" && reading != "" && !strings.EqualFold(reading, "no reading") {
			low := strings.ToLower(reading)
			bad := strings.Contains(low, "fail") || strings.Contains(low, "lost") || strings.Contains(low, "predictive") ||
				strings.Contains(low, "degraded") || strings.Contains(low, "insufficient") || strings.Contains(low, "absent") ||
				st == "critical"
			if strings.Contains(lname, "redundan") && strings.Contains(low, "fully redundant") {
				bad = false
			}
			r.PSUs = append(r.PSUs, hwPSU{Label: name, OK: !bad, Status: reading})
		}
	}
	if len(r.Temps) == 0 && len(r.Fans) == 0 && len(r.PSUs) == 0 && r.PowerWatts == nil {
		return nil
	}
	return r
}

func ipmiStatus(s string) string {
	switch s {
	case "ok":
		return "ok"
	case "nc", "lnc", "unc":
		return "warning"
	case "cr", "lcr", "ucr", "nr", "lnr", "unr":
		return "critical"
	}
	return ""
}

// ── zpool ───────────────────────────────────────────────────────────────────

// parseZpoolList reads `zpool list -H -p -o name,size,capacity,health`.
func parseZpoolList(out string) []hwPool {
	var pools []hwPool
	for _, line := range strings.Split(strings.TrimSpace(out), "\n") {
		f := strings.Split(line, "\t")
		if len(f) < 4 || f[0] == "" {
			continue
		}
		p := hwPool{Name: f[0], State: strings.ToUpper(strings.TrimSpace(f[3]))}
		if v, err := strconv.ParseUint(strings.TrimSpace(f[1]), 10, 64); err == nil {
			p.Bytes = v
		}
		if v, err := strconv.ParseFloat(strings.TrimSuffix(strings.TrimSpace(f[2]), "%"), 64); err == nil {
			p.CapPct = clampPct(v)
		}
		pools = append(pools, p)
	}
	return pools
}

// applyZpoolStatus fills error counts, scan line and status text from `zpool status -p`.
func applyZpoolStatus(pools []hwPool, out string) []hwPool {
	idx := map[string]int{}
	for i, p := range pools {
		idx[p.Name] = i
	}
	cur := -1
	inConfig := false
	var statusLines []string
	flushStatus := func() {
		if cur >= 0 && len(statusLines) > 0 {
			pools[cur].Status = truncate(strings.Join(statusLines, " "), 400)
		}
		statusLines = nil
	}
	field := ""
	for _, raw := range strings.Split(out, "\n") {
		line := strings.TrimRight(raw, " \t")
		trim := strings.TrimSpace(line)
		if k, v, ok := strings.Cut(trim, ":"); ok && !strings.Contains(k, " ") && isZpoolKey(k) {
			field = k
			v = strings.TrimSpace(v)
			switch k {
			case "pool":
				flushStatus()
				inConfig = false
				if i, ok := idx[v]; ok {
					cur = i
				} else {
					pools = append(pools, hwPool{Name: v})
					idx[v] = len(pools) - 1
					cur = len(pools) - 1
				}
			case "state":
				if cur >= 0 && v != "" {
					pools[cur].State = strings.ToUpper(v)
				}
			case "status":
				if v != "" {
					statusLines = append(statusLines, v)
				}
			case "scan":
				if cur >= 0 {
					pools[cur].Scan = truncate(v, 200)
				}
			case "config":
				inConfig = true
			case "errors":
				inConfig = false
				if cur >= 0 && v != "" && !strings.EqualFold(v, "No known data errors") {
					pools[cur].DataErrs = truncate(v, 200)
				}
			}
			continue
		}
		if field == "status" && trim != "" && !inConfig {
			statusLines = append(statusLines, trim)
			continue
		}
		if inConfig && cur >= 0 && trim != "" {
			f := strings.Fields(trim)
			if len(f) >= 5 && f[0] != "NAME" {
				for _, x := range f[2:5] {
					if n, err := strconv.ParseInt(x, 10, 64); err == nil {
						pools[cur].Errors += n
					}
				}
			}
		}
	}
	flushStatus()
	return pools
}

func isZpoolKey(k string) bool {
	switch k {
	case "pool", "state", "status", "action", "see", "scan", "config", "errors", "remove", "checkpoint":
		return true
	}
	return false
}

// ── hwmon ───────────────────────────────────────────────────────────────────

// hwmonKind sorts a hwmon chip (its `name` file) into a temperature kind.
func hwmonKind(chip string) string {
	c := strings.ToLower(chip)
	switch {
	case c == "coretemp" || c == "k10temp" || c == "zenpower" || c == "cpu_thermal" || c == "k8temp" || strings.HasPrefix(c, "via_cputemp"):
		return "cpu"
	case c == "nvme" || c == "drivetemp":
		return "drive"
	case c == "amdgpu" || c == "nouveau" || c == "radeon" || c == "i915" || c == "xe":
		return "gpu"
	case c == "iwlwifi_1" || strings.HasPrefix(c, "iwlwifi") || c == "mt7921_phy0" || strings.HasPrefix(c, "ath"):
		return "other"
	}
	return "board"
}

// hwmonReading is one raw temperature input from sysfs.
type hwmonReading struct {
	Chip, Label string
	C           float64
	High, Crit  *float64
}

// summarizeHwmon collapses raw hwmon temps into the sample's list: per-core CPU
// readings fold into one per package (or one "CPU" when no package sensor), drive
// sensors are left to SMART, and the hottest CPU reading becomes CPUTempC.
func summarizeHwmon(rs []hwmonReading, f *hwFast) {
	type pkg struct {
		label      string
		c          float64
		high, crit *float64
	}
	var cpuPkgs []pkg
	var cpuOther *pkg
	for _, r := range rs {
		if r.C <= -40 || r.C >= 150 {
			continue // unplugged probe / bogus value
		}
		kind := hwmonKind(r.Chip)
		switch kind {
		case "drive", "other":
			continue
		case "cpu":
			l := strings.ToLower(r.Label)
			if strings.HasPrefix(l, "package") || l == "tctl" || l == "tdie" {
				label := r.Label
				if l == "tctl" || l == "tdie" {
					label = "CPU (" + r.Label + ")"
				}
				cpuPkgs = append(cpuPkgs, pkg{label, r.C, r.High, r.Crit})
			} else if cpuOther == nil || r.C > cpuOther.c {
				label := "CPU"
				cpuOther = &pkg{label, r.C, r.High, r.Crit}
			}
			continue
		}
		label := r.Label
		if label == "" {
			label = r.Chip
		} else if !strings.Contains(strings.ToLower(label), strings.ToLower(r.Chip)) {
			label = r.Chip + " " + label
		}
		f.Temps = append(f.Temps, hwTemp{Label: label, Kind: kind, C: round1(r.C), High: r.High, Crit: r.Crit, Source: "hwmon"})
	}
	// k10temp reports both Tctl and Tdie on some parts: keep the first per chip order.
	if len(cpuPkgs) == 0 && cpuOther != nil {
		cpuPkgs = append(cpuPkgs, *cpuOther)
	}
	cpu := make([]hwTemp, 0, len(cpuPkgs))
	for _, p := range cpuPkgs {
		cpu = append(cpu, hwTemp{Label: p.label, Kind: "cpu", C: round1(p.c), High: p.high, Crit: p.crit, Source: "hwmon"})
		if f.CPUTempC == nil || p.c > *f.CPUTempC {
			v := round1(p.c)
			f.CPUTempC, f.CPUTempHigh, f.CPUTempCrit = &v, p.high, p.crit
		}
	}
	f.Temps = append(cpu, f.Temps...)
	sort.SliceStable(f.Temps, func(i, j int) bool { return kindRank(f.Temps[i].Kind) < kindRank(f.Temps[j].Kind) })
	if len(f.Temps) > 24 {
		f.Temps = f.Temps[:24]
	}
}

func kindRank(k string) int {
	switch k {
	case "cpu":
		return 0
	case "inlet":
		return 1
	case "exhaust":
		return 2
	case "gpu":
		return 3
	case "board":
		return 4
	}
	return 5
}

// ── helpers ─────────────────────────────────────────────────────────────────

func clampPct(v float64) *float64 {
	if v < 0 {
		v = 0
	}
	if v > 100 {
		v = 100
	}
	r := round1(v)
	return &r
}

func firstNonEmpty(xs ...string) string {
	for _, x := range xs {
		if s := strings.TrimSpace(x); s != "" {
			return s
		}
	}
	return ""
}

func truncate(s string, n int) string {
	s = strings.TrimSpace(s)
	if len(s) > n {
		return s[:n]
	}
	return s
}

// ── Raspberry Pi power ──────────────────────────────────────────────────────

// parseThrottled decodes the firmware's get_throttled value ("0x50005", "50005" or
// vcgencmd's "throttled=0x50005").
func parseThrottled(s string) (*hwPiPower, bool) {
	s = strings.TrimSpace(s)
	if i := strings.IndexByte(s, '='); i >= 0 {
		s = s[i+1:]
	}
	s = strings.TrimPrefix(strings.ToLower(s), "0x")
	if s == "" {
		return nil, false
	}
	v, err := strconv.ParseUint(s, 16, 32)
	if err != nil {
		return nil, false
	}
	bit := func(n uint) bool { return v&(1<<n) != 0 }
	return &hwPiPower{
		UnderVoltNow: bit(0), CappedNow: bit(1), ThrottledNow: bit(2), SoftTempNow: bit(3),
		UnderVoltSinceBoot: bit(16), CappedSinceBoot: bit(17), ThrottledSinceBoot: bit(18), SoftTempSinceBoot: bit(19),
		Raw: "0x" + strconv.FormatUint(v, 16),
	}, true
}
