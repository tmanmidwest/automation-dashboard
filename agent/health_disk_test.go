package main

import "testing"

func TestDiskKind(t *testing.T) {
	cases := []struct {
		goos   string
		d      healthDisk
		remote bool
		want   string
	}{
		// Trevor's MacBook: Xcode iOS Simulator runtime, read-only cryptex, 97% full.
		{"darwin", healthDisk{Mount: "/private/var/run/com.apple.security.cryptexd/mnt/com.apple.iPhoneOS.Simulator.abc", FS: "apfs", Device: "/dev/disk5s1", ReadOnly: true}, false, "virtual"},
		{"darwin", healthDisk{Mount: "/Library/Developer/CoreSimulator/Volumes/iOS_22A3351", FS: "apfs", Device: "/dev/disk7s1"}, false, "virtual"},
		{"darwin", healthDisk{Mount: "/System/Volumes/Data", FS: "apfs", Device: "/dev/disk3s5"}, false, "main"},
		{"darwin", healthDisk{Mount: "/", FS: "apfs", Device: "/dev/disk3s1s1", ReadOnly: true}, false, "main"},
		{"darwin", healthDisk{Mount: "/Volumes/Installer", FS: "hfs", Device: "/dev/disk9s2", ReadOnly: true}, false, "virtual"},
		{"darwin", healthDisk{Mount: "/Volumes/Backup", FS: "apfs", Device: "/dev/disk10s1"}, false, "extra"},
		{"darwin", healthDisk{Mount: "/Volumes/dump", FS: "smbfs", Device: "//hootie@192.168.10.84/dump"}, false, "network"},
		{"linux", healthDisk{Mount: "/", FS: "ext4", Device: "/dev/sda2"}, false, "main"},
		{"linux", healthDisk{Mount: "/mnt/data", FS: "ext4", Device: "/dev/sdb1"}, false, "extra"},
		{"linux", healthDisk{Mount: "/mnt/dump", FS: "cifs", Device: "//192.168.10.84/dump"}, false, "network"},
		{"linux", healthDisk{Mount: "/mnt/media", FS: "nfs4", Device: "nas:/volume1/media"}, false, "network"},
		{"linux", healthDisk{Mount: "/mnt/iso", FS: "ext4", Device: "/dev/loop3"}, false, "virtual"},
		{"windows", healthDisk{Mount: "C:", FS: "NTFS", Device: "C:"}, false, "main"},
		{"windows", healthDisk{Mount: "D:", FS: "NTFS", Device: "D:"}, false, "extra"},
		{"windows", healthDisk{Mount: "Z:", FS: "NTFS", Device: "Z:"}, true, "network"},
	}
	for _, c := range cases {
		if got := diskKind(c.goos, c.d, c.remote); got != c.want {
			t.Errorf("%s %s: got %s, want %s", c.goos, c.d.Mount, got, c.want)
		}
	}
}
