#!/bin/bash
# XV Linux: проверка содержимого собранного образа (binary/ + squashfs).
# Ловит весь класс "собралось, но не работает": неприменённые хуки,
# отсутствующие бинари для autostart/установщика, битый live.cfg и т.п.
#
# Использование: scripts/check-iso-contents.sh [binary-dir]
set -u

BIN="${1:-binary}"
SQ="$BIN/live/filesystem.squashfs"
fail=0
ok()   { printf '  ok   %s\n' "$*"; }
bad()  { printf '::error::ISO content check failed: %s\n' "$*"; fail=1; }
warn() { printf '::warning::ISO content: %s\n' "$*"; }

echo "== binary/ (bootloader + kernel) =="
if [ ! -f "$SQ" ]; then
	bad "squashfs not found: $SQ"
	echo "ISO content checks FAILED (no squashfs)"
	exit 1
fi
# Для ТВ-приставки загрузчик — штатный U-Boot с extlinux.conf на FAT-разделе
# SD-карты (scripts/make-sd-image.sh). Здесь проверяем только ядро+initrd
# и наличие DTB всех плат внутри squashfs (grep по листингу ниже).
if [ -f "$BIN/live/vmlinuz" ] || ls "$BIN"/live/vmlinuz-* >/dev/null 2>&1; then ok "kernel in binary/live"; else bad "kernel missing in binary/live"; fi
if [ -f "$BIN/live/initrd.img" ] || ls "$BIN"/live/initrd.img-* >/dev/null 2>&1; then ok "initrd in binary/live"; else bad "initrd missing in binary/live"; fi
initrd_file=$(ls "$BIN"/live/initrd.img "$BIN"/live/initrd.img-* 2>/dev/null | head -n 1)
if [ -n "$initrd_file" ]; then
	isz=$(stat -c%s "$initrd_file")
	initrd_out=$(python3 - "$initrd_file" <<'PYEOF' 2>/dev/null
import sys, subprocess
from collections import defaultdict
data = open(sys.argv[1], 'rb').read()

def parse_cpio(buf, off):
    entries, pos, n = [], off, len(buf)
    while pos + 110 <= n and buf[pos:pos+6] == b'070701':
        hdr = buf[pos:pos+110]
        try:
            namesize = int(hdr[94:102], 16); filesize = int(hdr[54:62], 16)
        except ValueError:
            break
        name = buf[pos+110:pos+110+max(namesize-1, 0)].decode('utf-8', 'replace')
        pos = (pos + 110 + namesize + 3) & ~3
        if name == 'TRAILER!!!':
            return entries, (pos + filesize + 3) & ~3
        entries.append((name, filesize))
        pos = (pos + filesize + 3) & ~3
    return entries, pos

def decompress(tail):
    if tail[:2] == b'\x1f\x8b': cmd = ['gzip', '-dc']
    elif tail[:4] == b'\x28\xb5\x2f\xfd': cmd = ['zstd', '-dc']
    elif tail[:6] == b'\xfd7zXZ\x00': cmd = ['xz', '-dc']
    elif tail[:4] == b'\x04\x22\x4d\x18': cmd = ['lz4', '-dc']
    else: return tail
    return subprocess.run(cmd, input=tail, capture_output=True).stdout

e1, end1 = parse_cpio(data, 0)
e2, unp2 = [], 0
magics = [b'070701', b'\x1f\x8b', b'\x28\xb5\x2f\xfd', b'\xfd7zXZ\x00', b'\x04\x22\x4d\x18']
start = None
for i in range(end1, min(len(data), end1 + 8192)):
    if any(data[i:i+len(m)] == m for m in magics):
        start = i; break
if start is not None:
    tail = data[start:]
    if tail[:6] == b'070701':
        e2, unp2 = parse_cpio(tail, 0)
    else:
        dec = decompress(tail)
        e2, _ = parse_cpio(dec, 0)
        unp2 = len(dec)
print('UNPACKED=%d' % (end1 + unp2))
print('FW=%d' % sum(1 for nm, _ in e1 + e2 if nm.startswith('lib/firmware/')))
agg = defaultdict(int)
for nm, sz in e1 + e2:
    parts = nm.split('/')
    agg['/'.join(parts[:2]) if len(parts) >= 2 else nm] += sz
for k, v in sorted(agg.items(), key=lambda kv: -kv[1])[:8]:
    print('DIR %d %s' % (v, k))
agg3 = defaultdict(int)
for nm, sz in e1 + e2:
    parts = nm.split('/')
    if len(parts) >= 3 and parts[0] == 'usr' and parts[1] == 'lib':
        agg3[parts[2]] += sz
for k, v in sorted(agg3.items(), key=lambda kv: -kv[1])[:6]:
    print('DIR3 %d usr/lib/%s' % (v, k))
PYEOF
)
	usz=$(echo "$initrd_out" | sed -n 's/^UNPACKED=//p')
	fwcount=$(echo "$initrd_out" | sed -n 's/^FW=//p')
	echo "  initrd: $initrd_file compressed=$isz unpacked=${usz:-?}"
	echo "$initrd_out" | grep '^DIR' | sed 's/^DIR /    /'
	if [ -z "${usz:-}" ] || [ "$usz" -le 0 ] 2>/dev/null; then
		bad "cannot measure unpacked initramfs size"
	elif [ "$usz" -gt 70000000 ]; then
		bad "initramfs unpacked too large for 128 MiB boot: $usz bytes (compressed $isz)"
	fi
	if [ "${fwcount:-1}" -gt 0 ]; then
		warn "$fwcount firmware files inside initramfs (should be 0 for 128 MiB boot)"
	else
		ok "no firmware inside initramfs"
	fi
fi
sqsize=$(stat -c%s "$SQ")
if [ "$sqsize" -gt 400000000 ]; then ok "squashfs size: $sqsize bytes"; else bad "squashfs suspiciously small: $sqsize"; fi
# virtio_mmio обязан грузиться в initramfs: без него virtio-mmio диск
# (QEMU virt) не появляется как /dev/vda и live-boot падает с
# "Unable to find a medium containing a live file system" (run 52422237366).
if unsquashfs -cat "$SQ" etc/initramfs-tools/modules 2>/dev/null | grep -qx 'virtio_mmio'; then
	ok "initramfs autoloads virtio_mmio (virtio-mmio transport)"
else
	bad "initramfs modules list lacks virtio_mmio - virtio-mmio disk will not appear at boot"
fi

echo "== squashfs contents =="
LIST=$(mktemp)
unsquashfs -ll "$SQ" > "$LIST" 2>/dev/null || { bad "cannot list squashfs"; exit 1; }
dtb_count=$(grep -c '\.dtb$' "$LIST" 2>/dev/null || echo 0)
if [ "${dtb_count:-0}" -ge 50 ]; then ok "armhf (multi_v7) device trees in squashfs: $dtb_count dtbs"; else bad "too few .dtb files in squashfs: ${dtb_count} (need >=50 for multi_v7)"; fi
if grep -q 'rtd1195-mele-x1000\.dtb' "$LIST" 2>/dev/null; then ok "RTD1195 DTB present: rtd1195-mele-x1000.dtb (MeLE X1000)"; else bad "no RTD1195 DTB in kernel (rtd1195-mele-x1000.dtb missing) - put your board .dtb into assets/dtb/ and rebuild"; fi
if grep -q 'rtd1195-horseradish\.dtb' "$LIST" 2>/dev/null; then ok "RTD1195 DTB present: rtd1195-horseradish.dtb (EVB)"; fi

has() { # path desc
	if grep -qF "squashfs-root/$1" "$LIST"; then ok "$2"; else bad "missing $2: $1"; fi
}
has_re() { # regex desc
	if grep -qE "$1" "$LIST"; then ok "$2"; else bad "missing $2 (/$1/)"; fi
}
hasx() { # path desc — existence + executable bit from -ll listing
	if grep -F "squashfs-root/$1" "$LIST" | grep -q "^-rwx"; then ok "$2 (executable)"; else bad "missing or not executable: $2 ($1)"; fi
}
has_content() { # path pattern desc
	if unsquashfs -cat "$SQ" "$1" 2>/dev/null | grep -q -- "$2"; then ok "$3"; else bad "$3 (pattern '$2' not found in $1)"; fi
}

has_content etc/os-release "XV Linux" "os-release branding (hook 0400)"
has_content etc/xv/session-type "^live$" "session-type marker = live (hook 0400)"
if unsquashfs -cat "$SQ" etc/lxdm/lxdm.conf 2>/dev/null | grep -q '^autologin='; then bad "lxdm.conf must NOT contain autologin (LXDM autologin crashes; tty7 agetty is used)"; else ok "no lxdm autologin (tty7 agetty instead)"; fi
has_content etc/inittab "autologin live" "tty7 agetty autologin for live session (hook 0300)"
has_content etc/skel/.profile "xinit" "skel .profile starts X on tty7 in live session"
hasx usr/bin/xinit "xinit binary (tty7 session launcher)"
hasx etc/init.d/xv-zram "xv-zram init script"
hasx etc/init.d/xv-diag "xv-diag init script"
has_re "etc/rc2.d/S[0-9]+xv-zram" "xv-zram registered in rc2.d (hook 0300)"
has_content etc/default/locale "LANG=ru_RU.UTF-8" "default locale ru_RU (hook 0400)"
has usr/lib/firefox-esr/defaults/pref/xv-lowmem.js "Firefox lowmem prefs (hook 0200)"
has_content usr/lib/firefox-esr/distribution/policies.json "DisableTelemetry" "Firefox policies (hook 0200)"
has etc/sudoers.d/xv-power "sudoers xv-power (hook 0300)"
has_content etc/passwd "^live:" "live user in /etc/passwd (hook 0300)"
has_content etc/inittab "ttyS0" "serial getty S0 in /etc/inittab (hook 0300)"
# NB: passwordless sudo для live-пользователя создаёт live-config при загрузке
# живой сессии (/etc/sudoers.d/live) — в squashfs его быть не должно.

for s in xv-welcome xv-install xv-launch-browser xv-settings xv-wifi xv-about xv-screenshot xv-lowmem-report; do
	hasx "usr/local/bin/$s" "$s"
done

has usr/bin/mkimage "mkimage (u-boot-tools, ARM bootloader tooling)"
has_re "(usr/|)sbin/parted" "parted (installer partitioning)"
has_re "(usr/|)sbin/mkfs.ext4" "mkfs.ext4 (installer formatting)"

for b in nitrogen tint2 conky nm-applet pasystray xfce4-power-manager lxpolkit blueman-applet pcmanfm lxterminal; do
	has "usr/bin/$b" "autostart binary $b"
done

has usr/share/wallpapers/xv-volga.png "XV wallpaper"
has usr/lib/locale/locale-archive "compiled locales (hook 0400 locale-gen)"
has etc/skel/.config/openbox/autostart "skel openbox autostart"
has_re "boot/vmlinuz-" "kernel image in /boot"

# Чистота образа: apt-списки в squashfs — мусор (hook 0100/0500 их чистит).
if grep -E "var/lib/apt/lists/[^ ]+" "$LIST" | grep -vE "lists/(lock|partial/?)$" | grep -q .; then
	warn "apt package lists shipped inside the image (stale)"
else
	ok "no apt lists inside image"
fi
mid_size=$(unsquashfs -cat "$SQ" etc/machine-id 2>/dev/null | wc -c)
if [ "${mid_size:-1}" -eq 0 ]; then ok "machine-id empty in image"; else warn "machine-id non-empty in image ($mid_size bytes)"; fi

rm -f "$LIST"
if [ "$fail" -ne 0 ]; then
	echo "ISO content checks FAILED"
	exit 1
fi
echo "ISO content checks passed"
