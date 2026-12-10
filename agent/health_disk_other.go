//go:build !windows

package main

// isRemoteDrive is Windows-only (network shares elsewhere are told apart by filesystem).
func isRemoteDrive(string) bool { return false }

func systemDrive() string { return "C:" } // only consulted for goos "windows"
