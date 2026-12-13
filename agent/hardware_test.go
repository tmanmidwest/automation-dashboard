package main

import (
	"strings"
	"testing"
)

const smartNVMe = `{
  "smartctl": {"exit_status": 0, "messages": []},
  "device": {"name": "/dev/nvme0", "type": "nvme", "protocol": "NVMe"},
  "model_name": "Samsung SSD 980 PRO 1TB", "serial_number": "S5GXNX0T123456", "firmware_version": "5B2QGXA7",
  "nvme_total_capacity": 1000204886016,
  "smart_status": {"passed": true},
  "temperature": {"current": 41},
  "power_on_time": {"hours": 8123},
  "nvme_smart_health_information_log": {
    "critical_warning": 0, "temperature": 41, "available_spare": 100, "available_spare_threshold": 10,
    "percentage_used": 7, "power_on_hours": 8123, "media_errors": 0
  }
}`

const smartSamsungSATA = `{
  "smartctl": {"exit_status": 0},
  "device": {"protocol": "ATA"},
  "model_name": "Samsung SSD 870 EVO 500GB", "serial_number": "S62ANZ0R111", "rotation_rate": 0,
  "user_capacity": {"bytes": 500107862016},
  "smart_status": {"passed": true},
  "temperature": {"current": 33},
  "power_on_time": {"hours": 20000},
  "ata_smart_attributes": {"table": [
    {"id": 5, "name": "Reallocated_Sector_Ct", "value": 100, "raw": {"value": 0}},
    {"id": 177, "name": "Wear_Leveling_Count", "value": 88, "raw": {"value": 112}},
    {"id": 199, "name": "UDMA_CRC_Error_Count", "value": 100, "raw": {"value": 3}}
  ]}
}`

const smartHDDBad = `{
  "smartctl": {"exit_status": 8},
  "device": {"protocol": "ATA"},
  "model_name": "WDC WD40EFRX-68N32N0", "serial_number": "WD-WCC7K1234567", "rotation_rate": 5400,
  "user_capacity": {"bytes": 4000787030016},
  "smart_status": {"passed": false},
  "temperature": {"current": 46},
  "ata_smart_attributes": {"table": [
    {"id": 5, "name": "Reallocated_Sector_Ct", "value": 180, "raw": {"value": 112}},
    {"id": 197, "name": "Current_Pending_Sector", "value": 200, "raw": {"value": 8}},
    {"id": 198, "name": "Offline_Uncorrectable", "value": 200, "raw": {"value": 2}},
    {"id": 177, "name": "ignored on hdd", "value": 10, "raw": {"value": 0}}
  ]}
}`

const smartStandby = `{
  "smartctl": {"exit_status": 2, "messages": [{"string": "Device is in STANDBY mode, exit(2)", "severity": "information"}]},
  "device": {"protocol": "ATA"}
}`

const smartScanOpen = `{"devices": [
  {"name": "/dev/sda", "info_name": "/dev/sda [SAT]", "type": "sat", "protocol": "ATA"},
  {"name": "/dev/bus/0", "info_name": "/dev/bus/0 [megaraid_disk_00]", "type": "megaraid,0", "protocol": "SCSI"},
  {"name": "/dev/nvme0", "type": "nvme", "protocol": "NVMe"},
  {"name": "/dev/sda", "type": "sat", "protocol": "ATA"}
]}`

func TestParseSmartNVMe(t *testing.T) {
	d := parseSmart(smartDevice{"/dev/nvme0", "nvme", "NVMe"}, []byte(smartNVMe))
	if d.Type != "nvme" || d.Health != "passed" || d.WearPct == nil || *d.WearPct != 7 || d.TempC == nil || *d.TempC != 41 {
		t.Fatalf("nvme: %+v", d)
	}
	if d.Bytes != 1000204886016 || d.PowerOnHours == nil || *d.PowerOnHours != 8123 || d.DevType != "" {
		t.Fatalf("nvme extras: %+v", d)
	}
	if d.SparePct == nil || *d.SparePct != 100 || d.MediaErrors == nil || *d.MediaErrors != 0 {
		t.Fatalf("nvme spare/media: %+v", d)
	}
}

func TestParseSmartSATAWear(t *testing.T) {
	d := parseSmart(smartDevice{"/dev/sdb", "sat", "ATA"}, []byte(smartSamsungSATA))
	if d.Type != "ssd" || d.WearPct == nil || *d.WearPct != 12 {
		t.Fatalf("sata ssd wear: %+v (wear %v)", d, d.WearPct)
	}
	if d.CRCErrors == nil || *d.CRCErrors != 3 || d.Reallocated == nil || *d.Reallocated != 0 {
		t.Fatalf("sata counters: %+v", d)
	}
}

func TestParseSmartFailingHDD(t *testing.T) {
	d := parseSmart(smartDevice{"/dev/bus/0", "megaraid,0", "SCSI"}, []byte(smartHDDBad))
	if d.Type != "hdd" || d.Health != "failed" || d.WearPct != nil {
		t.Fatalf("hdd: %+v", d)
	}
	if *d.Reallocated != 112 || *d.Pending != 8 || *d.Uncorrectable != 2 || d.DevType != "megaraid,0" {
		t.Fatalf("hdd counters: %+v", d)
	}
}

func TestParseSmartStandby(t *testing.T) {
	d := parseSmart(smartDevice{"/dev/sdc", "sat", "ATA"}, []byte(smartStandby))
	if !d.Standby || d.Health != "unknown" {
		t.Fatalf("standby: %+v", d)
	}
}

func TestParseSmartScanDedupe(t *testing.T) {
	devs := parseSmartScan([]byte(smartScanOpen))
	if len(devs) != 3 || devs[1].Type != "megaraid,0" {
		t.Fatalf("scan: %+v", devs)
	}
	ds := dedupeDrives([]hwDrive{{Model: "A", Serial: "1"}, {Model: "A", Serial: "1", Device: "/dev/bus/0"}, {Model: "B"}, {Model: "B"}})
	if len(ds) != 3 {
		t.Fatalf("dedupe: %+v", ds)
	}
}

const dellSdr = `Fan1 RPM         | 30h | ok  |  7.1 | 5280 RPM
Fan2 RPM         | 31h | ok  |  7.1 | 5160 RPM
Fan3 RPM         | 32h | ns  |  7.1 | No Reading
Inlet Temp       | 04h | ok  |  7.1 | 23 degrees C
Exhaust Temp     | 01h | ok  |  7.1 | 35 degrees C
Temp             | 0Eh | ok  |  3.1 | 52 degrees C
Temp             | 0Fh | cr  |  3.2 | 98 degrees C
Current 1        | 6Ah | ok  | 10.1 | 0.40 Amps
Voltage 1        | 6Ch | ok  | 10.1 | 232 Volts
Pwr Consumption  | 77h | ok  |  7.1 | 140 Watts
PS1 Status       | 25h | ok  | 10.1 | Presence detected
PS2 Status       | 26h | ok  | 10.2 | Presence detected, Power Supply AC lost
PS Redundancy    | 77h | ok  |  7.1 | Fully Redundant
Intrusion        | 73h | ok  |  7.1 |
`

func TestParseIPMIDell(t *testing.T) {
	r := parseIPMISdr(dellSdr)
	if r == nil {
		t.Fatal("nil")
	}
	if len(r.Fans) != 2 || r.Fans[0].Label != "Fan1" || r.Fans[0].RPM != 5280 {
		t.Fatalf("fans: %+v", r.Fans)
	}
	if r.PowerWatts == nil || *r.PowerWatts != 140 || r.InletC == nil || *r.InletC != 23 {
		t.Fatalf("power/inlet: %+v %+v", r.PowerWatts, r.InletC)
	}
	var cpu []hwTemp
	for _, x := range r.Temps {
		if x.Kind == "cpu" {
			cpu = append(cpu, x)
		}
	}
	if len(cpu) != 2 || cpu[0].Label != "CPU 1" || cpu[1].Status != "critical" {
		t.Fatalf("cpu temps: %+v", cpu)
	}
	if len(r.PSUs) != 3 || !r.PSUs[0].OK || r.PSUs[1].OK || !r.PSUs[2].OK {
		t.Fatalf("psus: %+v", r.PSUs)
	}
	// Fills CPU temp only when hwmon had none.
	f := &hwFast{}
	mergeIPMI(f, r)
	if f.CPUTempC == nil || *f.CPUTempC != 98 || f.PowerWatts == nil {
		t.Fatalf("merge: %+v", f)
	}
}

const zList = "rpool\t998579896320\t41\tONLINE\ntank\t7999376588800\t83\tDEGRADED\n"
const zStatus = `  pool: rpool
 state: ONLINE
  scan: scrub repaired 0B in 00:04:12 with 0 errors on Sun Dec  8 00:28:13 2026
config:

	NAME                                    STATE     READ WRITE CKSUM
	rpool                                   ONLINE       0     0     0
	  nvme-eui.0025385b11b2c1d2-part3       ONLINE       0     0     0

errors: No known data errors

  pool: tank
 state: DEGRADED
status: One or more devices could not be used because the label is missing or
	invalid.  Sufficient replicas exist for the pool to continue
	functioning in a degraded state.
action: Replace the device using 'zpool replace'.
  scan: scrub repaired 0B in 05:01:09 with 0 errors on Sun Dec  8 05:25:10 2026
config:

	NAME                        STATE     READ WRITE CKSUM
	tank                        DEGRADED     0     0     0
	  mirror-0                  DEGRADED     0     0     0
	    ata-WDC_WD40EFRX-1      ONLINE       0     0     3
	    ata-WDC_WD40EFRX-2      UNAVAIL      2     0     0  corrupted data

errors: No known data errors
`

func TestParseZpool(t *testing.T) {
	ps := applyZpoolStatus(parseZpoolList(zList), zStatus)
	if len(ps) != 2 {
		t.Fatalf("pools: %+v", ps)
	}
	if ps[0].State != "ONLINE" || ps[0].Errors != 0 || ps[0].CapPct == nil || *ps[0].CapPct != 41 {
		t.Fatalf("rpool: %+v", ps[0])
	}
	if ps[1].State != "DEGRADED" || ps[1].Errors != 5 || ps[1].Status == "" || ps[1].DataErrs != "" {
		t.Fatalf("tank: %+v", ps[1])
	}
}

func TestSummarizeHwmon(t *testing.T) {
	hi, cr := 84.0, 100.0
	rs := []hwmonReading{
		{Chip: "coretemp", Label: "Package id 0", C: 61, High: &hi, Crit: &cr},
		{Chip: "coretemp", Label: "Core 0", C: 59},
		{Chip: "coretemp", Label: "Package id 1", C: 66, High: &hi, Crit: &cr},
		{Chip: "nvme", Label: "Composite", C: 40},
		{Chip: "acpitz", C: 27.8},
		{Chip: "pch_cannonlake", C: 200}, // bogus
	}
	f := &hwFast{}
	summarizeHwmon(rs, f)
	if f.CPUTempC == nil || *f.CPUTempC != 66 || f.CPUTempHigh == nil || *f.CPUTempHigh != 84 {
		t.Fatalf("cpu: %+v", f)
	}
	if len(f.Temps) != 3 || f.Temps[0].Kind != "cpu" || f.Temps[2].Label != "acpitz" {
		t.Fatalf("temps: %+v", f.Temps)
	}
	// AMD: Tctl only
	f2 := &hwFast{}
	summarizeHwmon([]hwmonReading{{Chip: "k10temp", Label: "Tctl", C: 70.25}}, f2)
	if f2.CPUTempC == nil || *f2.CPUTempC != 70.3 {
		t.Fatalf("amd: %+v", f2.CPUTempC)
	}
}

func TestDropRaidVolumes(t *testing.T) {
	in := []hwDrive{
		{Device: "/dev/bus/0", DevType: "sat+megaraid,4", Model: "CT2000MX500SSD1", Serial: "A", Type: "ssd", Health: "passed"},
		{Device: "/dev/bus/0", DevType: "megaraid,1", Model: "SEAGATE ST91000640SS", Serial: "B", Type: "hdd", Health: "passed"},
		{Device: "/dev/sda", Model: "DELL PERC H730 Mini", Serial: "VD1", Type: "unknown", Health: "unknown"},
		{Device: "/dev/sdb", Model: "DELL PERC H730 Mini", Serial: "VD2", Type: "unknown", Health: "unknown"},
		{Device: "/dev/nvme0", Model: "Samsung 980", Serial: "C", Type: "nvme", Health: "passed"},
	}
	out := dedupeDrives(in)
	if len(out) != 3 {
		t.Fatalf("want 3 physical drives, got %d: %+v", len(out), out)
	}
	for _, d := range out {
		if d.Model == "DELL PERC H730 Mini" {
			t.Fatalf("RAID volume kept: %+v", d)
		}
	}
	// Without passthrough the volume is all there is: keep it.
	solo := dedupeDrives([]hwDrive{{Device: "/dev/sda", Model: "DELL PERC H730 Mini", Serial: "VD1", Type: "unknown", Health: "unknown"}})
	if len(solo) != 1 {
		t.Fatalf("lone RAID volume dropped")
	}
}

func TestClassifyDiskBuses(t *testing.T) {
	names := []string{"loop0", "mmcblk0", "mmcblk0boot0", "sda", "sdb", "nvme0n1", "dm-0", "zram0", "sr0"}
	paths := map[string]string{
		"sda": "/sys/devices/platform/scb/fd500000.pcie/pci0000:00/0000:01:00.0/usb2/2-1/2-1:1.0/host0/target0:0:0/0:0:0:0/block/sda",
		"sdb": "/sys/devices/pci0000:00/0000:00:17.0/ata1/host0/target0:0:0/0:0:0:0/block/sdb",
	}
	got := strings.Join(classifyDiskBuses(names, paths), ",")
	if got != "mmc,nvme,sata,usb" {
		t.Fatalf("got %q", got)
	}
	if b := classifyDiskBuses([]string{"vda", "loop1"}, nil); len(b) != 1 || b[0] != "virtio" {
		t.Fatalf("virtio: %v", b)
	}
}

func TestJoinBoard(t *testing.T) {
	if g := joinBoard("Dell Inc.", "PowerEdge R730"); g != "Dell Inc. PowerEdge R730" {
		t.Fatal(g)
	}
	if g := joinBoard("To Be Filled By O.E.M.", "Default string"); g != "" {
		t.Fatal(g)
	}
	if g := joinBoard("System manufacturer", "B550M DS3H"); g != "B550M DS3H" {
		t.Fatal(g)
	}
}

func TestParseThrottled(t *testing.T) {
	p, ok := parseThrottled("throttled=0x50005")
	if !ok || !p.UnderVoltNow || !p.ThrottledNow || p.CappedNow || !p.UnderVoltSinceBoot || !p.ThrottledSinceBoot || p.SoftTempSinceBoot {
		t.Fatalf("%+v", p)
	}
	p, ok = parseThrottled("0\n")
	if !ok || p.UnderVoltNow || p.UnderVoltSinceBoot || p.Raw != "0x0" {
		t.Fatalf("%+v", p)
	}
	if _, ok := parseThrottled("garbage"); ok {
		t.Fatal("garbage parsed")
	}
}
