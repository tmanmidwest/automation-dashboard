//go:build linux

package main

import (
	"context"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/shirou/gopsutil/v4/host"
)

func hardwareSupported() bool { return true }

var (
	virtOnce  sync.Once
	isVirtual bool
)

// runningVirtual: a VM or container has no physical sensors, drives or BMC worth
// reading (a QEMU disk has no SMART), so those parts are skipped.
func runningVirtual() bool {
	virtOnce.Do(func() {
		if sys, role, err := host.Virtualization(); err == nil && role == "guest" && sys != "" {
			isVirtual = true
		}
	})
	return isVirtual
}

// ── Fast: hwmon + RAPL ──────────────────────────────────────────────────────

type raplState struct {
	last map[string]uint64
	max  map[string]uint64
	at   time.Time
}

func readFastSensors(rs *raplState) *hwFast {
	f := &hwFast{}
	var temps []hwmonReading
	dirs, _ := filepath.Glob("/sys/class/hwmon/hwmon*")
	for _, d := range dirs {
		chip := readTrim(filepath.Join(d, "name"))
		base := d
		// Very old kernels keep the inputs under device/.
		if m, _ := filepath.Glob(filepath.Join(d, "temp*_input")); len(m) == 0 {
			if m2, _ := filepath.Glob(filepath.Join(d, "device", "temp*_input")); len(m2) > 0 {
				base = filepath.Join(d, "device")
			}
		}
		ins, _ := filepath.Glob(filepath.Join(base, "temp*_input"))
		for _, in := range ins {
			v, ok := readMilli(in)
			if !ok {
				continue
			}
			p := strings.TrimSuffix(in, "_input")
			r := hwmonReading{Chip: chip, Label: readTrim(p + "_label"), C: v}
			if hv, ok := readMilli(p + "_max"); ok && hv > 0 && hv < 150 {
				r.High = &hv
			}
			if cv, ok := readMilli(p + "_crit"); ok && cv > 0 && cv < 150 {
				r.Crit = &cv
			}
			temps = append(temps, r)
		}
		fans, _ := filepath.Glob(filepath.Join(base, "fan*_input"))
		for _, in := range fans {
			b, err := os.ReadFile(in)
			if err != nil {
				continue
			}
			rpm, err := strconv.ParseFloat(strings.TrimSpace(string(b)), 64)
			// 0 RPM is usually an empty header, not a stopped fan: leave it out.
			if err != nil || rpm <= 0 || rpm > 50000 {
				continue
			}
			label := readTrim(strings.TrimSuffix(in, "_input") + "_label")
			if label == "" {
				label = strings.TrimSuffix(filepath.Base(in), "_input")
			}
			f.Fans = append(f.Fans, hwFan{Label: chip + " " + label, RPM: rpm, Source: "hwmon"})
		}
	}
	summarizeHwmon(temps, f)
	f.Pi = readPiPower()
	if len(f.Fans) > 24 {
		f.Fans = f.Fans[:24]
	}
	if w := rs.watts(); w != nil {
		f.CPUWatts = w
	}
	return f
}

var (
	piMu       sync.Mutex
	piVcAt     time.Time
	piVcLast   *hwPiPower
	piVcAbsent bool
)

// readPiPower: Raspberry Pi under-voltage / throttling flags. The firmware's
// get_throttled sysfs file (Raspberry Pi kernels), else `vcgencmd get_throttled`
// (at most once a minute), else the mainline rpi_volt hwmon alarm (under-voltage now
// only). nil on anything that isn't a Pi.
func readPiPower() *hwPiPower {
	for _, g := range []string{
		"/sys/devices/platform/soc/soc:firmware/get_throttled",
		"/sys/devices/platform/soc*/*firmware/get_throttled",
		"/sys/devices/platform/*firmware*/get_throttled",
	} {
		m, _ := filepath.Glob(g)
		for _, p := range m {
			if pw, ok := parseThrottled(readTrim(p)); ok {
				pw.Source = "firmware"
				return pw
			}
		}
	}
	piMu.Lock()
	defer piMu.Unlock()
	if !piVcAbsent {
		if time.Since(piVcAt) < time.Minute {
			if piVcLast != nil {
				return piVcLast
			}
		} else if _, err := exec.LookPath("vcgencmd"); err == nil {
			piVcAt = time.Now()
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			out, code, err := runOutStdout(ctx, "vcgencmd", "get_throttled")
			cancel()
			if err == nil && code == 0 {
				if pw, ok := parseThrottled(out); ok {
					pw.Source = "vcgencmd"
					piVcLast = pw
					return pw
				}
			}
			piVcLast = nil
		} else {
			piVcAbsent = true
		}
	}
	dirs, _ := filepath.Glob("/sys/class/hwmon/hwmon*")
	for _, d := range dirs {
		if readTrim(filepath.Join(d, "name")) != "rpi_volt" {
			continue
		}
		v := readTrim(filepath.Join(d, "in0_lcrit_alarm"))
		if v == "" {
			continue
		}
		return &hwPiPower{UnderVoltNow: v == "1", Source: "hwmon"}
	}
	return nil
}

// watts: CPU package power from the RAPL energy counters since the last call.
func (rs *raplState) watts() *float64 {
	dirs, _ := filepath.Glob("/sys/class/powercap/intel-rapl:*")
	now := time.Now()
	cur := map[string]uint64{}
	for _, d := range dirs {
		// Top-level package domains only (intel-rapl:0), not sub-zones (intel-rapl:0:0).
		if strings.Count(filepath.Base(d), ":") != 1 {
			continue
		}
		if !strings.HasPrefix(readTrim(filepath.Join(d, "name")), "package") {
			continue
		}
		e, err := strconv.ParseUint(readTrim(filepath.Join(d, "energy_uj")), 10, 64)
		if err != nil {
			continue
		}
		cur[d] = e
		if rs.max == nil {
			rs.max = map[string]uint64{}
		}
		if _, ok := rs.max[d]; !ok {
			if m, err := strconv.ParseUint(readTrim(filepath.Join(d, "max_energy_range_uj")), 10, 64); err == nil {
				rs.max[d] = m
			}
		}
	}
	defer func() { rs.last, rs.at = cur, now }()
	if len(cur) == 0 || rs.last == nil {
		return nil
	}
	el := now.Sub(rs.at).Seconds()
	if el < 1 {
		return nil
	}
	var uj float64
	for d, e := range cur {
		prev, ok := rs.last[d]
		if !ok {
			return nil
		}
		if e >= prev {
			uj += float64(e - prev)
		} else if m := rs.max[d]; m > prev {
			uj += float64(m - prev + e) // counter wrapped
		} else {
			return nil
		}
	}
	w := round1(uj / 1e6 / el)
	if w <= 0 || w > 5000 {
		return nil
	}
	return &w
}

func readTrim(p string) string {
	b, err := os.ReadFile(p)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(b))
}

func readMilli(p string) (float64, bool) {
	s := readTrim(p)
	if s == "" {
		return 0, false
	}
	v, err := strconv.ParseFloat(s, 64)
	if err != nil {
		return 0, false
	}
	return v / 1000, true
}

// ── IPMI (in-band, local BMC) ───────────────────────────────────────────────

var ipmiModprobe sync.Once

func ipmiDevice() bool {
	for _, p := range []string{"/dev/ipmi0", "/dev/ipmi/0", "/dev/ipmidev/0"} {
		if _, err := os.Stat(p); err == nil {
			return true
		}
	}
	return false
}

func readIPMI() *ipmiReadings {
	if runningVirtual() {
		return nil
	}
	if _, err := exec.LookPath("ipmitool"); err != nil {
		return nil
	}
	if !ipmiDevice() {
		// Debian's ipmitool package doesn't load the device driver; try once.
		ipmiModprobe.Do(func() {
			ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
			defer cancel()
			_, _, _ = runOut(ctx, nil, "modprobe", "-q", "ipmi_devintf")
			_, _, _ = runOut(ctx, nil, "modprobe", "-q", "ipmi_si")
		})
		if !ipmiDevice() {
			return nil
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Second)
	defer cancel()
	out, code, err := runOut(ctx, nil, "ipmitool", "sdr", "elist")
	if err != nil || code != 0 {
		return nil
	}
	return parseIPMISdr(out)
}

// ── Slow: SMART, ZFS, EDAC ──────────────────────────────────────────────────

func collectHardwareReport() *hardwareReport {
	rep := &hardwareReport{At: time.Now().UnixMilli()}
	rep.Tools.Virtual = runningVirtual()
	_, errS := exec.LookPath("smartctl")
	_, errI := exec.LookPath("ipmitool")
	_, errZ := exec.LookPath("zpool")
	rep.Tools.Smartctl, rep.Tools.Ipmitool, rep.Tools.Zpool = errS == nil, errI == nil, errZ == nil
	rep.Tools.IpmiDev = ipmiDevice()
	if m, _ := filepath.Glob("/sys/class/hwmon/hwmon*/temp*_input"); len(m) > 0 {
		rep.Tools.Sensors = true
	} else if m, _ := filepath.Glob("/sys/class/hwmon/hwmon*/device/temp*_input"); len(m) > 0 {
		rep.Tools.Sensors = true
	}

	rep.Tools.BMC = rep.Tools.IpmiDev || smbiosHasIPMI()
	rep.Tools.Board = boardName()
	if !rep.Tools.Virtual {
		rep.Tools.DiskBuses = diskBuses()
	}

	if rep.Tools.Smartctl && !rep.Tools.Virtual {
		rep.Drives = collectSmart()
	}
	if rep.Tools.Zpool {
		rep.Pools = collectZFS()
	}
	// A container reads the host's EDAC counters: they aren't its own.
	if !rep.Tools.Virtual {
		rep.ECC = collectEDAC()
	}
	return rep
}

// smbiosHasIPMI: the firmware lists an IPMI device (SMBIOS type 38), i.e. the board
// has a management chip even before the ipmi_si driver is loaded.
func smbiosHasIPMI() bool {
	m, _ := filepath.Glob("/sys/firmware/dmi/entries/38-*")
	return len(m) > 0
}

// boardName: the device-tree model on ARM boards, else DMI vendor + product.
func boardName() string {
	if b, err := os.ReadFile("/proc/device-tree/model"); err == nil {
		if s := strings.TrimSpace(strings.TrimRight(string(b), "\x00")); s != "" {
			return truncate(s, 80)
		}
	}
	return truncate(joinBoard(readTrim("/sys/class/dmi/id/sys_vendor"), readTrim("/sys/class/dmi/id/product_name")), 80)
}

// diskBuses lists the buses of the machine's whole disks (not partitions, loop, RAM,
// device-mapper or optical drives).
func diskBuses() []string {
	ents, _ := os.ReadDir("/sys/block")
	var names []string
	paths := map[string]string{}
	for _, e := range ents {
		n := e.Name()
		names = append(names, n)
		if real, err := filepath.EvalSymlinks(filepath.Join("/sys/block", n)); err == nil {
			paths[n] = real
		}
	}
	return classifyDiskBuses(names, paths)
}

func collectSmart() []hwDrive {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	out, _, err := runOutStdout(ctx, "smartctl", "--scan-open", "--json")
	cancel()
	if err != nil {
		return nil
	}
	devs := parseSmartScan([]byte(out))
	if len(devs) > 32 {
		devs = devs[:32]
	}
	prev := map[string]hwDrive{}
	hardware.mu.Lock()
	if hardware.report != nil {
		for _, d := range hardware.report.Drives {
			prev[d.Device+"|"+d.DevType] = d
		}
	}
	hardware.mu.Unlock()

	drives := make([]hwDrive, 0, len(devs))
	for _, dev := range devs {
		args := []string{"--json", "-a", "-n", "standby"}
		if dev.Type != "" {
			args = append(args, "-d", dev.Type)
		}
		args = append(args, dev.Name)
		ctx, cancel := context.WithTimeout(context.Background(), 45*time.Second)
		out, _, err := runOutStdout(ctx, "smartctl", args...)
		cancel()
		if err != nil {
			log.Printf("hardware: smartctl %s: %v", dev.Name, err)
			continue
		}
		d := parseSmart(dev, []byte(out))
		if d.Standby {
			// Keep what we knew from when it was awake, flagged as asleep.
			if p, ok := prev[d.Device+"|"+d.DevType]; ok && !p.Standby {
				p.Standby = true
				d = p
			}
		}
		drives = append(drives, d)
	}
	return dedupeDrives(drives)
}

func collectZFS() []hwPool {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	list, code, err := runOutStdout(ctx, "zpool", "list", "-H", "-p", "-o", "name,size,capacity,health")
	if err != nil || code != 0 {
		return nil
	}
	pools := parseZpoolList(list)
	if len(pools) == 0 {
		return nil
	}
	if st, _, err := runOutStdout(ctx, "zpool", "status", "-p"); err == nil {
		pools = applyZpoolStatus(pools, st)
	}
	return pools
}

func collectEDAC() *hwECC {
	mcs, _ := filepath.Glob("/sys/devices/system/edac/mc/mc*")
	if len(mcs) == 0 {
		return nil
	}
	e := &hwECC{}
	for _, mc := range mcs {
		if v, err := strconv.ParseInt(readTrim(filepath.Join(mc, "ce_count")), 10, 64); err == nil {
			e.Corrected += v
		}
		if v, err := strconv.ParseInt(readTrim(filepath.Join(mc, "ue_count")), 10, 64); err == nil {
			e.Uncorrected += v
		}
	}
	return e
}

// runOutStdout runs a command and returns stdout only (smartctl/zpool print warnings
// on stderr that would break JSON parsing). A non-zero exit is not an error:
// smartctl uses its exit code as a bitmask of findings.
func runOutStdout(ctx context.Context, name string, args ...string) (string, int, error) {
	cmd := exec.CommandContext(ctx, name, args...)
	stopTreeOnCancel(cmd)
	cmd.Env = append(os.Environ(), "LC_ALL=C")
	out, err := cmd.Output()
	if err != nil {
		if ee, ok := err.(*exec.ExitError); ok {
			return string(out), ee.ExitCode(), nil
		}
		return string(out), -1, err
	}
	return string(out), 0, nil
}
