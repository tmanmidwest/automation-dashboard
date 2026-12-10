//go:build windows

package main

import (
	"os"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

// SYSTEM_POWER_STATUS (winbase.h).
type systemPowerStatus struct {
	ACLineStatus        byte
	BatteryFlag         byte
	BatteryLifePercent  byte
	SystemStatusFlag    byte
	BatteryLifeTime     uint32
	BatteryFullLifeTime uint32
}

var procGetSystemPowerStatus = windows.NewLazySystemDLL("kernel32.dll").NewProc("GetSystemPowerStatus")

// hasBattery reports a system battery (laptop / tablet). BatteryFlag 128 = no
// system battery; 255 = unknown status (treated as none).
func hasBattery() bool {
	var s systemPowerStatus
	r, _, _ := procGetSystemPowerStatus.Call(uintptr(unsafe.Pointer(&s)))
	if r == 0 {
		return false
	}
	return s.BatteryFlag != 128 && s.BatteryFlag != 255
}

// isRemoteDrive: a mapped network drive (DRIVE_REMOTE), e.g. a NAS share on Z:.
func isRemoteDrive(mount string) bool {
	root := strings.TrimRight(mount, `\`) + `\`
	p, err := windows.UTF16PtrFromString(root)
	if err != nil {
		return false
	}
	return windows.GetDriveType(p) == windows.DRIVE_REMOTE
}

// systemDrive is where Windows lives ("C:" on most machines).
func systemDrive() string {
	if d := os.Getenv("SystemDrive"); d != "" {
		return strings.ToUpper(strings.TrimRight(d, `\`))
	}
	return "C:"
}
