//go:build !linux

package main

// Hardware health is Linux-only for now (docs/health-monitoring.md#hardware).

type raplState struct{}

func hardwareSupported() bool                { return false }
func runningVirtual() bool                   { return false }
func readFastSensors(*raplState) *hwFast     { return &hwFast{} }
func readIPMI() *ipmiReadings                { return nil }
func collectHardwareReport() *hardwareReport { return nil }
