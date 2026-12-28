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
for f in isolinux.bin vesamenu.c32 ldlinux.c32 libcom32.c32 libutil.c32 isolinux.cfg menu.cfg live.cfg; do
	if [ -s "$BIN/isolinux/$f" ]; then ok "binary/isolinux/$f"; else bad "binary/isolinux/$f missing or empty"; fi
done
livecfg="$BIN/isolinux/live.cfg"
if grep -q "boot=live" "$livecfg" 2>/dev/null && grep -q "username=live" "$livecfg" 2>/dev/null \
   && grep -q "/live/vmlinuz" "$livecfg" 2>/dev/null; then
	ok "live.cfg: boot=live + username=live + kernel path"
else
	bad "live.cfg lacks boot=live / username=live / /live/vmlinuz path"
fi
if [ -f "$BIN/live/vmlinuz" ] || ls "$BIN"/live/vmlinuz-* >/dev/null 2>&1; then ok "kernel in binary/live"; else bad "kernel missing in binary/live"; fi
if [ -f "$BIN/live/initrd.img" ] || ls "$BIN"/live/initrd.img-* >/dev/null 2>&1; then ok "initrd in binary/live"; else bad "initrd missing in binary/live"; fi
initrd_file=$(ls "$BIN"/live/initrd.img "$BIN"/live/initrd.img-* 2>/dev/null | head -n 1)
if [ -n "$initrd_file" ]; then
	isz=$(stat -c%s "$initrd_file")
	magic=$(head -c 4 "$initrd_file" | od -An -tx1 | tr -d ' \n')
	case "$magic" in
		1f8b*) decomp="zcat" ;;
		28b552fd*) decomp="zstd -dc" ;;
		fd377a58*) decomp="xz -dc" ;;
		04224d18*) decomp="lz4 -dc" ;;
		*) decomp="cat" ;;
	esac
	usz=$($decomp "$initrd_file" 2>/dev/null | wc -c)
	echo "  initrd: $initrd_file compressed=$isz unpacked=${usz:-?} (magic=$magic via=$decomp)"
	if [ -z "${usz:-}" ] || [ "$usz" = "0" ]; then
		bad "cannot decompress initramfs to measure it (magic=$magic)"
	elif [ "$usz" -gt 80000000 ]; then
		bad "initramfs unpacked too large for 128 MiB boot: $usz bytes (compressed $isz)"
	fi
	fwcount=$($decomp "$initrd_file" 2>/dev/null | cpio -t 2>/dev/null | grep -c "^lib/firmware" || true)
	echo "initramfs biggest dirs:"
	$decomp "$initrd_file" 2>/dev/null | cpio -t 2>/dev/null | awk -F/ '{print $1"/"$2}' | sort | uniq -c | sort -rn | head -8
	if [ "${fwcount:-0}" -gt 0 ]; then
		warn "$fwcount firmware files inside initramfs (should be 0 for 128 MiB boot)"
	else
		ok "no firmware inside initramfs"
	fi
fi
sqsize=$(stat -c%s "$SQ")
if [ "$sqsize" -gt 400000000 ]; then ok "squashfs size: $sqsize bytes"; else bad "squashfs suspiciously small: $sqsize"; fi

echo "== squashfs contents =="
LIST=$(mktemp)
unsquashfs -ll "$SQ" > "$LIST" 2>/dev/null || { bad "cannot list squashfs"; exit 1; }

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
has_content etc/lxdm/lxdm.conf "^autologin=live" "LXDM autologin for live user"
hasx etc/init.d/xv-zram "xv-zram init script"
has_re "etc/rc2.d/S[0-9]+xv-zram" "xv-zram registered in rc2.d (hook 0300)"
has_content etc/default/locale "LANG=ru_RU.UTF-8" "default locale ru_RU (hook 0400)"
has usr/lib/firefox-esr/defaults/pref/xv-lowmem.js "Firefox lowmem prefs (hook 0200)"
has_content usr/lib/firefox-esr/distribution/policies.json "DisableTelemetry" "Firefox policies (hook 0200)"
has etc/sudoers.d/xv-power "sudoers xv-power (hook 0300)"
# NB: passwordless sudo для live-пользователя создаёт live-config при загрузке
# живой сессии (/etc/sudoers.d/live) — в squashfs его быть не должно.

for s in xv-welcome xv-install xv-launch-browser xv-settings xv-about xv-screenshot xv-lowmem-report; do
	hasx "usr/local/bin/$s" "$s"
done

has usr/bin/extlinux "extlinux binary (installer bootloader step)"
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
