#!/usr/bin/env python3
"""Static verification of the XV Linux build tree.

Checks the things that must hold for the promised machine:
  * armhf/Cortex-A7 (Realtek RTD1195 TV box), Debian trixie, sysvinit, armmp (multi_v7) kernel
  * no packages that blow the 128 MB / ~1 GiB budget (GNOME, KDE, LibreOffice...)
  * all mandatory low-memory components present (zram init, earlyoom, installer)
  * XML configs parse, shell scripts pass syntax check
  * estimated compressed ISO size lands in the ~1 GiB window

Exit code 0 = PASS, 1 = FAIL. Warnings are printed but do not fail the build.
"""
from __future__ import annotations

import json
import subprocess
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
INCLUDES = ROOT / "config" / "includes.chroot"
PACKAGE_LIST = ROOT / "config" / "package-lists" / "xv.list.chroot"
ESTIMATES_FILE = ROOT / "scripts" / "package-estimates.json"
AUTO_CONFIG = ROOT / "auto" / "config"

BASE_MB = 420          # minimal Debian userspace + libc + initramfs-tools etc.
DEFAULT_UNKNOWN_MB = 6
SQUASHFS_FACTOR = 0.44  # average xz ratio for the mixed binary/font payload
BOOT_OVERHEAD_MB = 14   # kernel+initrd also stored outside the squashfs

TARGET_MIN_MB = 720
TARGET_MAX_MB = 1150

REQUIRED_PACKAGES = {
    "linux-image-armmp",
    "live-boot", "live-config", "sysvinit-core", "initramfs-tools",
    "firefox-esr", "openbox", "tint2", "lxdm", "lxpolkit",
    "pcmanfm", "lxterminal", "network-manager", "network-manager-gnome",
    "pulseaudio", "squashfs-tools", "dialog", "yad",
    "earlyoom", "fonts-inter", "hunspell-ru", "locales",
}

FORBIDDEN_EXACT = {
    "gnome-shell", "gnome-session", "snapd", "flatpak",
    "libreoffice", "libreoffice-core", "systemd", "systemd-sysv",
    "xfce4-session", "xfce4-panel", "thunar", "vlc",
}
FORBIDDEN_PREFIXES = (
    "libreoffice-", "plasma-", "kde-", "gnome-shell-", "mesa-va-drivers",
    "nvidia-", "xfce4-desktop", "budgie-", "cinnamon-",
)

REQUIRED_FILES = [
    "auto/config", "auto/build", "auto/clean",
    "scripts/build-sd.sh", "scripts/make-sd-image.sh",
    "scripts/qemu-armhf-boot-test.sh", "scripts/check-packages-armhf.py",
    "scripts/build-custom-kernel.sh",
    "assets/dtb/README.txt",
    "config/package-lists/xv.list.chroot",
    "config/archives/xv-security.list.chroot",
    "config/hooks/live/0100-size-and-locales.hook.chroot",
    "config/hooks/live/0060-custom-kernel.hook.chroot",
    "config/hooks/live/0200-firefox-lowmem.hook.chroot",
    "config/hooks/live/0300-services-and-zram.hook.chroot",
    "config/hooks/live/0400-branding-locale.hook.chroot",
    "config/includes.chroot/etc/init.d/xv-zram",
    "config/includes.chroot/etc/default/xv-zram",
    "config/includes.chroot/etc/default/earlyoom",
    "config/includes.chroot/etc/sysctl.d/99-xv-lowmem.conf",
    "config/includes.chroot/etc/lxdm/lxdm.conf",
    "config/includes.chroot/etc/skel/.config/openbox/rc.xml",
    "config/includes.chroot/etc/skel/.config/openbox/menu.xml",
    "config/includes.chroot/etc/skel/.config/openbox/autostart",
    "config/includes.chroot/etc/skel/.config/tint2/xv.tint2rc",
    "config/includes.chroot/etc/skel/.config/conky/xv.conf",
    "config/includes.chroot/etc/skel/.config/mpv/mpv.conf",
    "config/includes.chroot/usr/local/lib/xv/install-to-disk.sh",
    "config/includes.chroot/usr/local/lib/xv/lowmem-report.sh",
    "config/includes.chroot/usr/share/wallpapers/xv-volga.png",
    "config/includes.chroot/usr/share/themes/XV/openbox-3/themerc",
    "config/includes.chroot/usr/share/themes/XV/openbox-3/close.png",
    "scripts/check-iso-contents.sh",
    "scripts/generate-assets.py",
]

XML_FILES = [
    INCLUDES / "etc/skel/.config/openbox/rc.xml",
    INCLUDES / "etc/skel/.config/openbox/menu.xml",
    INCLUDES / "etc/fonts/conf.d/60-xv-ui-fonts.conf",
]

SH_SCRIPTS = [
    ROOT / "auto/config", ROOT / "auto/build", ROOT / "auto/clean",
    ROOT / "scripts/build-sd.sh", ROOT / "scripts/make-sd-image.sh",
    ROOT / "scripts/qemu-armhf-boot-test.sh",
    ROOT / "config/hooks/live/0100-size-and-locales.hook.chroot",
    ROOT / "config/hooks/live/0060-custom-kernel.hook.chroot",
    ROOT / "config/hooks/live/0200-firefox-lowmem.hook.chroot",
    ROOT / "config/hooks/live/0300-services-and-zram.hook.chroot",
    ROOT / "config/hooks/live/0400-branding-locale.hook.chroot",
    ROOT / "config/hooks/live/0500-cleanup.hook.chroot",
    INCLUDES / "etc/init.d/xv-zram",
    INCLUDES / "etc/skel/.config/openbox/autostart",
    INCLUDES / "usr/local/bin/xv-launch-browser",
    INCLUDES / "usr/local/bin/xv-screenshot",
    INCLUDES / "usr/local/bin/xv-welcome",
    INCLUDES / "usr/local/bin/xv-settings",
    INCLUDES / "usr/local/bin/xv-wifi",
    INCLUDES / "usr/local/bin/xv-install",
    INCLUDES / "usr/local/bin/xv-lowmem-report",
    INCLUDES / "usr/local/lib/xv/lowmem-report.sh",
]

BASH_SCRIPTS = [
    INCLUDES / "usr/local/lib/xv/install-to-disk.sh",
    ROOT / "scripts/check-iso-contents.sh",
    ROOT / "scripts/qemu-armhf-boot-test.sh", ROOT / "scripts/build-custom-kernel.sh",
]


def parse_packages(path: Path) -> list[str]:
    packages: list[str] = []
    for raw in path.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        packages.append(line.split()[0])
    return packages


def load_estimates(path: Path = ESTIMATES_FILE) -> dict[str, int]:
    data = json.loads(path.read_text(encoding="utf-8"))
    return {k: int(v) for k, v in data.items() if not k.startswith("_")}


def estimate_image_mb(packages, estimates, base_mb=BASE_MB,
                        factor=SQUASHFS_FACTOR, overhead_mb=BOOT_OVERHEAD_MB,
                        default_unknown_mb=DEFAULT_UNKNOWN_MB):
    installed = base_mb + sum(estimates.get(p, default_unknown_mb) for p in packages)
    return installed * factor + overhead_mb, installed


def forbidden_packages(packages) -> list[str]:
    bad = []
    for pkg in packages:
        if pkg in FORBIDDEN_EXACT or pkg.startswith(FORBIDDEN_PREFIXES):
            bad.append(pkg)
    return bad


def check_auto_config(text: str) -> list[str]:
    problems = []
    expectations = [
        ("--architecture armhf", "RTD1195 is 32-bit Cortex-A7 (ARMv7-A): Debian armhf, NOT arm64"),
        ("--distribution trixie", "base must be Debian trixie (kernel 6.12 armmp)"),
        ("--mode debian", "must build debian mode even on Ubuntu hosts (else security mirror becomes security.ubuntu.com)"),
        ("--security false", "live-build security suite template (<dist>/updates) is gone in current Debian; security comes from config/archives"),
        ("--initsystem sysvinit", "must use sysvinit, not systemd"),
        ("--debian-installer false", "Ubuntu live-build rejects debian-installer flavour 'none'"),
        ("--linux-flavours armmp", "multi_v7 kernel with CONFIG_ARCH_REALTEK (RTD1195)"),
        ("--firmware-chroot false", "no Contents-<arch>.gz firmware auto-discovery (removed from current Debian); firmware packages are explicit"),
        ("--apt-recommends false", "recommends must stay off to fit ~1 GiB"),
        ("--compression xz", "squashfs must use xz"),
        ("username=live", "live user should be 'live' (via bootappend; --username is not accepted by all live-build versions)"),
        ("--bootstrap-qemu-arch armhf", "foreign bootstrap on non-armhf hosts needs qemu flags or live-build silently skips bootstrap"),
        ("--bootstrap-qemu-static /usr/bin/qemu-arm-static", "qemu-user-static binary for armhf chroot execution during cross-build"),
    ]
    for needle, why in expectations:
        if needle not in text:
            problems.append(f"auto/config missing '{needle}' ({why})")
    if "--build-with-chroot false" in text:
        problems.append("auto/config must not use --build-with-chroot false: lb_chroot_package-lists then needs grep-aptavail inside the chroot before packages install; with chroot=true, hooks run inside the chroot normally")
    if "--debootstrap-options" in text:
        problems.append("auto/config must not use --debootstrap-options: Ubuntu noble lb_config rejects it as unrecognized")
    return problems


def run_syntax_checks() -> list[str]:
    problems = []
    for script in SH_SCRIPTS:
        if not script.exists():
            continue
        result = subprocess.run(["sh", "-n", str(script)], capture_output=True, text=True)
        if result.returncode != 0:
            problems.append(f"sh -n failed for {script.relative_to(ROOT)}: {result.stderr.strip()}")
    for script in BASH_SCRIPTS:
        if not script.exists():
            continue
        result = subprocess.run(["bash", "-n", str(script)], capture_output=True, text=True)
        if result.returncode != 0:
            problems.append(f"bash -n failed for {script.relative_to(ROOT)}: {result.stderr.strip()}")
    return problems


def main() -> int:
    problems: list[str] = []
    warnings: list[str] = []

    if not PACKAGE_LIST.exists():
        print(f"FAIL: missing {PACKAGE_LIST}")
        return 1

    packages = parse_packages(PACKAGE_LIST)
    if len(packages) != len(set(packages)):
        dupes = sorted({p for p in packages if packages.count(p) > 1})
        problems.append(f"duplicate packages in list: {', '.join(dupes)}")

    missing_required = sorted(REQUIRED_PACKAGES - set(packages))
    if missing_required:
        problems.append(f"required packages missing: {', '.join(missing_required)}")

    bad = forbidden_packages(packages)
    if bad:
        problems.append(f"forbidden heavy packages present: {', '.join(bad)}")

    for rel in REQUIRED_FILES:
        if not (ROOT / rel).exists():
            problems.append(f"required file missing: {rel}")

    if AUTO_CONFIG.exists():
        problems.extend(check_auto_config(AUTO_CONFIG.read_text(encoding="utf-8")))
    else:
        problems.append("auto/config missing")

    for xml_file in XML_FILES:
        if not xml_file.exists():
            problems.append(f"XML file missing: {xml_file}")
            continue
        try:
            ET.parse(xml_file)
        except ET.ParseError as exc:
            problems.append(f"XML parse error in {xml_file.relative_to(ROOT)}: {exc}")

    problems.extend(run_syntax_checks())

    estimates = load_estimates()
    unknown = [p for p in packages if p not in estimates]
    if unknown:
        warnings.append(
            f"{len(unknown)} packages have no size estimate and were counted at "
            f"{DEFAULT_UNKNOWN_MB} MiB each: {', '.join(sorted(unknown))}"
        )
    est_iso_mb, est_installed_mb = estimate_image_mb(packages, estimates)
    if not (TARGET_MIN_MB <= est_iso_mb <= TARGET_MAX_MB):
        problems.append(
            f"estimated ISO size {est_iso_mb:.0f} MiB outside target "
            f"{TARGET_MIN_MB}-{TARGET_MAX_MB} MiB"
        )

    print("XV Linux 1.0 — static verification")
    print(f"  packages listed      : {len(packages)}")
    print(f"  estimated installed  : ~{est_installed_mb} MiB")
    print(f"  estimated ISO (xz)   : ~{est_iso_mb:.0f} MiB  (target {TARGET_MIN_MB}-{TARGET_MAX_MB} MiB)")
    top = sorted(((estimates.get(p, DEFAULT_UNKNOWN_MB), p) for p in packages), reverse=True)[:10]
    print("  biggest contributors : " + ", ".join(f"{name} ({size} MiB)" for size, name in top))
    for warning in warnings:
        print(f"  WARN: {warning}")

    if problems:
        print(f"FAIL ({len(problems)} problem(s)):")
        for problem in problems:
            print(f"  - {problem}")
        return 1

    print("PASS")
    return 0


if __name__ == "__main__":
    sys.exit(main())
