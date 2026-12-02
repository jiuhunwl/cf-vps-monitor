package main

import (
	"strings"
	"testing"
)

// 加速镜像只应承载二进制下载；校验清单必须来自 GitHub 源站，否则镜像可以
// 同时替换二进制与 SHA256SUMS，使校验形同虚设。
func TestUpgradeChecksumsIgnoreGhProxyOrigin(t *testing.T) {
	options := upgradeOptions{
		repository: "example/repo",
		ghProxy:    "https://ghproxy.example.org",
	}
	base := "https://ghproxy.example.org/https://github.com/example/repo/releases/download/v9.9.9"
	got := upgradeChecksumsURL(options, "v9.9.9", base)

	want := "https://github.com/example/repo/releases/download/v9.9.9/SHA256SUMS"
	if got != want {
		t.Fatalf("checksums URL = %q, want %q", got, want)
	}
	if strings.Contains(got, "ghproxy.example.org") {
		t.Fatalf("checksums must not be fetched through the accelerator: %q", got)
	}
}

func TestUpgradeChecksumsUseOperatorBaseWithoutGhProxy(t *testing.T) {
	options := upgradeOptions{repository: "example/repo"}
	base := "https://mirror.example.test/releases/download/v1.2.3"
	got := upgradeChecksumsURL(options, "v1.2.3", base)

	want := "https://mirror.example.test/releases/download/v1.2.3/SHA256SUMS"
	if got != want {
		t.Fatalf("checksums URL = %q, want %q", got, want)
	}
}
