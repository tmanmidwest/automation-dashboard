package main

// Hardware health (Cerebro Health → Hardware, docs/health-monitoring.md#hardware).
//
// Two cadences, both read-only and best-effort:
//
//   - Fast (every health sample, ~30 s): temperatures and fan speeds from hwmon,
//     CPU package watts from RAPL energy counters, plus the latest local IPMI
//     readings (Dell / Supermicro / HPE boards: inlet/exhaust temps, fans, power
//     draw at the wall, power-supply status). IPMI is read in-band through
//     /dev/ipmi0 with `ipmitool`, so it needs no BMC licence or network access.
//     It is polled every minute in the background because one `ipmitool sdr`
//     can take a few seconds.
//   - Slow (every 30 min, and shortly after start): SMART for every drive via
//     `smartctl --json` (skipping drives that are spun down, so a check never wakes
//     them), ZFS pool health via `zpool`, and ECC memory error counters from EDAC.
//
// Anything a machine doesn't have (no sensors in a VM, no ipmitool, no ZFS) is left
// out, never reported as zero. Linux only for now; other OSes send nothing.

import (
	"log"
	"sync"
	"time"
)

const (
	hardwareEvery     = 30 * time.Minute
	hardwareFirstWait = 45 * time.Second
	ipmiEvery         = 60 * time.Second
	// IPMI readings older than this are not attached to a sample.
	ipmiMaxAge = 3 * time.Minute
)

// hwTemp is one temperature sensor.
type hwTemp struct {
	Label  string   `json:"label"`
	Kind   string   `json:"kind"` // cpu | board | inlet | exhaust | drive | gpu | other
	C      float64  `json:"c"`
	High   *float64 `json:"high,omitempty"`
	Crit   *float64 `json:"crit,omitempty"`
	Source string   `json:"source"` // hwmon | ipmi
	Status string   `json:"status,omitempty"`
}

// hwFan is one fan.
type hwFan struct {
	Label  string  `json:"label"`
	RPM    float64 `json:"rpm"`
	Source string  `json:"source"`
	Status string  `json:"status,omitempty"`
}

// hwPSU is one power supply as the BMC sees it.
type hwPSU struct {
	Label  string   `json:"label"`
	OK     bool     `json:"ok"`
	Status string   `json:"status,omitempty"`
	Watts  *float64 `json:"watts,omitempty"`
}

// hwFast rides on every health sample as "hw".
type hwFast struct {
	// Hottest CPU reading (package / Tctl), °C.
	CPUTempC *float64 `json:"cpuTempC,omitempty"`
	// That sensor's own high / critical marks, when it publishes them.
	CPUTempHigh *float64 `json:"cpuTempHigh,omitempty"`
	CPUTempCrit *float64 `json:"cpuTempCrit,omitempty"`
	// CPU package power from RAPL (all sockets), W.
	CPUWatts *float64 `json:"cpuWatts,omitempty"`
	// Whole-system draw from the BMC, W.
	PowerWatts *float64 `json:"powerWatts,omitempty"`
	InletC     *float64 `json:"inletC,omitempty"`
	Temps      []hwTemp `json:"temps,omitempty"`
	Fans       []hwFan  `json:"fans,omitempty"`
	PSUs       []hwPSU  `json:"psus,omitempty"`
	// Raspberry Pi firmware flags: under-voltage and throttling (agent 0.16+).
	Pi *hwPiPower `json:"pi,omitempty"`
}

// hwPiPower is the Raspberry Pi firmware's get_throttled bitfield, decoded. "Now" is
// the current state; "SinceBoot" stays set until the next restart.
type hwPiPower struct {
	UnderVoltNow       bool   `json:"underVoltNow"`
	UnderVoltSinceBoot bool   `json:"underVoltSinceBoot"`
	CappedNow          bool   `json:"cappedNow"`
	CappedSinceBoot    bool   `json:"cappedSinceBoot"`
	ThrottledNow       bool   `json:"throttledNow"`
	ThrottledSinceBoot bool   `json:"throttledSinceBoot"`
	SoftTempNow        bool   `json:"softTempNow"`
	SoftTempSinceBoot  bool   `json:"softTempSinceBoot"`
	Raw                string `json:"raw,omitempty"`
	Source             string `json:"source"` // firmware | vcgencmd | hwmon
}

// hwDrive is one physical drive's SMART summary.
type hwDrive struct {
	Device   string `json:"device"`
	DevType  string `json:"devType,omitempty"` // smartctl -d value when not auto (megaraid,N …)
	Model    string `json:"model,omitempty"`
	Serial   string `json:"serial,omitempty"`
	Firmware string `json:"firmware,omitempty"`
	Type     string `json:"type"` // hdd | ssd | nvme | unknown
	Bytes    uint64 `json:"bytes,omitempty"`
	// passed | failed | unknown (smartctl couldn't say, e.g. USB bridge)
	Health string `json:"health"`
	// Spun down when checked: the other fields are left out so it isn't woken.
	Standby bool `json:"standby,omitempty"`
	// Life used, 0–100 (NVMe "percentage used", SSD wear indicators).
	WearPct       *float64 `json:"wearPct,omitempty"`
	TempC         *float64 `json:"tempC,omitempty"`
	PowerOnHours  *int64   `json:"powerOnHours,omitempty"`
	Reallocated   *int64   `json:"reallocated,omitempty"`
	Pending       *int64   `json:"pending,omitempty"`
	Uncorrectable *int64   `json:"uncorrectable,omitempty"`
	MediaErrors   *int64   `json:"mediaErrors,omitempty"`
	CRCErrors     *int64   `json:"crcErrors,omitempty"`
	// NVMe critical-warning bitfield (non-zero = the drive itself is warning).
	CriticalWarning *int64   `json:"criticalWarning,omitempty"`
	SparePct        *float64 `json:"sparePct,omitempty"`
	SpareThreshold  *float64 `json:"spareThreshold,omitempty"`
	Error           string   `json:"error,omitempty"`
}

// hwPool is one ZFS pool.
type hwPool struct {
	Name     string   `json:"name"`
	State    string   `json:"state"` // ONLINE, DEGRADED, FAULTED, …
	Bytes    uint64   `json:"bytes,omitempty"`
	CapPct   *float64 `json:"capPct,omitempty"`
	Errors   int64    `json:"errors"` // read + write + checksum over every device
	DataErrs string   `json:"dataErrors,omitempty"`
	Scan     string   `json:"scan,omitempty"`
	Status   string   `json:"status,omitempty"`
}

// hwECC is the EDAC memory-error count since boot.
type hwECC struct {
	Corrected   int64 `json:"corrected"`
	Uncorrected int64 `json:"uncorrected"`
}

// hwTools says which helpers the machine has, so the page can say what to install.
type hwTools struct {
	Smartctl bool `json:"smartctl"`
	Ipmitool bool `json:"ipmitool"`
	IpmiDev  bool `json:"ipmiDevice"`
	Zpool    bool `json:"zpool"`
	Sensors  bool `json:"sensors"` // any hwmon temperature at all
	Virtual  bool `json:"virtual"` // a VM/container: no physical sensors or drives to read
	// The firmware describes a management chip (SMBIOS type 38) or /dev/ipmi0 exists:
	// only then is ipmitool worth installing (agent 0.16+).
	BMC bool `json:"bmc"`
	// What the machine says it is: device-tree model on ARM boards ("Raspberry Pi 5
	// Model B Rev 1.0"), DMI vendor + product on PCs and servers.
	Board string `json:"board,omitempty"`
	// Buses its physical disks sit on: nvme, sata (also SAS/RAID), usb, mmc (SD/eMMC,
	// which has no SMART), virtio. Lets the page say whether smartctl would help.
	DiskBuses []string `json:"diskBuses,omitempty"`
}

// hardwareReport is the slow report, sent as "hardware" on the health frame.
type hardwareReport struct {
	At     int64     `json:"at"` // unix ms
	Drives []hwDrive `json:"drives,omitempty"`
	Pools  []hwPool  `json:"pools,omitempty"`
	ECC    *hwECC    `json:"ecc,omitempty"`
	Tools  hwTools   `json:"tools"`
}

type hardwareCollector struct {
	mu      sync.Mutex
	report  *hardwareReport
	sent    bool
	ipmi    *ipmiReadings
	ipmiAt  time.Time
	rapl    raplState
	pending chan struct{}
}

var hardware = &hardwareCollector{pending: make(chan struct{}, 1)}

// run polls IPMI every minute and the slow report every 30 min. Never returns.
func (h *hardwareCollector) run() {
	if !hardwareSupported() {
		return
	}
	for {
		func() {
			defer func() {
				if r := recover(); r != nil {
					log.Printf("hardware collector panic (restarting): %v", r)
					time.Sleep(time.Minute)
				}
			}()
			h.loop()
		}()
	}
}

func (h *hardwareCollector) loop() {
	ipmiTick := time.NewTicker(ipmiEvery)
	defer ipmiTick.Stop()
	slow := time.NewTimer(hardwareFirstWait)
	defer slow.Stop()
	h.pollIPMI()
	for {
		select {
		case <-ipmiTick.C:
			h.pollIPMI()
		case <-slow.C:
			h.collectSlow()
			slow.Reset(hardwareEvery)
		case <-h.pending:
			h.collectSlow()
		}
	}
}

// checkNow re-reads drives/pools now (operator pressed "Check drives").
func (h *hardwareCollector) checkNow() {
	select {
	case h.pending <- struct{}{}:
	default:
	}
}

func (h *hardwareCollector) pollIPMI() {
	r := readIPMI()
	h.mu.Lock()
	h.ipmi = r
	if r != nil {
		h.ipmiAt = time.Now()
	}
	h.mu.Unlock()
}

func (h *hardwareCollector) collectSlow() {
	rep := collectHardwareReport()
	if rep == nil {
		return
	}
	h.mu.Lock()
	h.report = rep
	h.sent = false
	h.mu.Unlock()
}

// fast builds the per-sample block (nil when there is nothing to say).
func (h *hardwareCollector) fast() *hwFast {
	// A container sees the host's /sys (hwmon, RAPL): those readings aren't its own.
	if !hardwareSupported() || runningVirtual() {
		return nil
	}
	f := readFastSensors(&h.rapl)
	h.mu.Lock()
	ipmi := h.ipmi
	fresh := time.Since(h.ipmiAt) < ipmiMaxAge
	h.mu.Unlock()
	if ipmi != nil && fresh {
		mergeIPMI(f, ipmi)
	}
	if f.empty() {
		return nil
	}
	return f
}

// take hands the slow report to the connection loop once per collection, and again
// after a reconnect (resend).
func (h *hardwareCollector) take() *hardwareReport {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.report == nil || h.sent {
		return nil
	}
	h.sent = true
	return h.report
}

// resend marks the last report to go out again (new connection).
func (h *hardwareCollector) resend() {
	h.mu.Lock()
	h.sent = false
	h.mu.Unlock()
}

func (f *hwFast) empty() bool {
	return f.CPUTempC == nil && f.CPUWatts == nil && f.PowerWatts == nil && f.InletC == nil &&
		len(f.Temps) == 0 && len(f.Fans) == 0 && len(f.PSUs) == 0 && f.Pi == nil
}

// mergeIPMI adds BMC readings to the hwmon ones. The BMC's CPU temperature only
// stands in when hwmon has none (VM passthrough, missing driver).
func mergeIPMI(f *hwFast, r *ipmiReadings) {
	f.Temps = append(f.Temps, r.Temps...)
	f.Fans = append(f.Fans, r.Fans...)
	f.PSUs = append(f.PSUs, r.PSUs...)
	if r.PowerWatts != nil {
		f.PowerWatts = r.PowerWatts
	}
	if r.InletC != nil {
		f.InletC = r.InletC
	}
	if f.CPUTempC == nil {
		for _, t := range r.Temps {
			if t.Kind != "cpu" {
				continue
			}
			if f.CPUTempC == nil || t.C > *f.CPUTempC {
				v := t.C
				f.CPUTempC, f.CPUTempHigh, f.CPUTempCrit = &v, t.High, t.Crit
			}
		}
	}
	if len(f.Temps) > 32 {
		f.Temps = f.Temps[:32]
	}
	if len(f.Fans) > 24 {
		f.Fans = f.Fans[:24]
	}
}
