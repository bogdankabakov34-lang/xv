#!/bin/bash
# XV Linux: сборка ISO в одну команду (нужен root: live-build собирает chroot).
# Использование:  sudo ./scripts/build-iso.sh        (или просто: make iso)
set -euo pipefail

cd "$(dirname "$0")/.."

if [ "$(id -u)" -ne 0 ]; then
	echo "Нужны права root (live-build монтирует chroot). Перезапускаю через sudo..."
	exec sudo "$0" "$@"
fi

missing=""
for cmd in lb xorriso; do
	command -v "$cmd" >/dev/null 2>&1 || missing="$missing $cmd"
done
if [ -n "$missing" ]; then
	cat >&2 <<EOF
Не хватает инструментов сборки:$missing

На Debian/Ubuntu они ставятся так:
  sudo apt update
  sudo apt install live-build syslinux squashfs-tools xorriso isolinux mbr python3
EOF
	exit 1
fi

free_kb=$(df -Pk . | awk 'NR==2 {print $4}')
need_kb=$((9 * 1024 * 1024))
if [ "$free_kb" -lt "$need_kb" ]; then
	echo "ВНИМАНИЕ: свободного места осталось меньше 9 ГБ. Сборка может не влезть." >&2
	echo "  df -h .  — текущее место" >&2
fi

if ! python3 scripts/verify.py; then
	echo "Статическая проверка не пройдена. Сначала почините конфиг (см. выше)." >&2
	exit 1
fi

# Ubuntu-версия lb_binary_syslinux ищет isolinux.bin и vesamenu.c32
# в $HOME/isolinux хоста сборки (под sudo это /root/isolinux) и без них
# падает на binary-стадии. Стейджим файлы явно из хостового syslinux-common
# (или из шаблонов самого live-build, если пакет-бэкенд другой).
stage_isolinux_host() {
	# isolinux.bin и *.c32 могут лежать в разных местах хоста:
	# Ubuntu: /usr/lib/ISOLINUX/isolinux.bin + /usr/lib/syslinux/modules/bios/*.c32
	# Debian: /usr/lib/syslinux/modules/bios/isolinux.bin
	find_host_file() {
		for d in /usr/lib/ISOLINUX /usr/lib/syslinux/modules/bios \
		         /usr/share/live/build/bootloaders/isolinux /usr/lib/syslinux; do
			if [ -e "$d/$1" ]; then
				printf '%s/%s' "$d" "$1"
				return 0
			fi
		done
		return 1
	}
	bin=$(find_host_file isolinux.bin) || bin=""
	if [ -z "$bin" ]; then
		echo "WARNING: не нашёл isolinux.bin на хосте сборки; binary_syslinux может упасть." >&2
		return 0
	fi
	for dest in /root "${HOME:-/root}"; do
		mkdir -p "$dest/isolinux" 2>/dev/null || continue
		cp -aL "$bin" "$dest/isolinux/" 2>/dev/null || true
		for c32 in vesamenu.c32 ldlinux.c32 libcom32.c32 libutil.c32; do
			src=$(find_host_file "$c32") || src=""
			[ -n "$src" ] && cp -aL "$src" "$dest/isolinux/" 2>/dev/null || true
		done
	done
	echo "Staged isolinux.bin ($bin) -> /root/isolinux/"
}
stage_isolinux_host


# Чистый старт: убрать следы прошлой сборки, которые могли остаться от lb.
./auto/clean >/dev/null 2>&1 || true
rm -f live-image-*.iso live-image-*.iso.sha256

echo "Собираю XV Linux 1.0 i386 (live-build)... Это займёт 10-30 минут."
./auto/config
./auto/build

iso=""
for cand in live-image-i386.hybrid.iso live-image-i386.iso binary.hybrid.iso binary.iso; do
	if [ -f "$cand" ]; then
		iso="$cand"
		break
	fi
done
if [ -z "$iso" ]; then
	iso=$(ls -t live-image-*.iso 2>/dev/null | head -n 1 || true)
fi
if [ -z "$iso" ]; then
	# noble lb_binary_iso при --build-with-chroot собирает ISO внутри chroot
	# (genisoimage), файл лежит где-то под chroot/ — находим и выносим.
	found=$(find chroot -name 'live-image-*.iso' 2>/dev/null | head -n 1)
	[ -n "$found" ] || found=$(find chroot -name '*.iso' 2>/dev/null | head -n 1)
	if [ -n "$found" ]; then
		echo "ISO найден внутри chroot: $found (>=890 МБ genisoimage)"
		mv "$found" live-image-i386.hybrid.iso
		iso=live-image-i386.hybrid.iso
	fi
fi
if [ -z "$iso" ] || [ ! -f "$iso" ]; then
	echo "ERROR: ISO не найден после сборки. Поиск дал:" >&2
	find . -maxdepth 3 -name '*.iso' 2>/dev/null | head -20 >&2
	exit 1
fi
if [ "$iso" != "live-image-i386.hybrid.iso" ]; then
	mv "$iso" live-image-i386.hybrid.iso
	iso=live-image-i386.hybrid.iso
fi
echo "ISO: $iso"
file "$iso" || true
python3 - "$iso" <<'PYEOF' || true
import sys
d = open(sys.argv[1], "rb").read(512)
print("MBR signature 55AA:", d[510:512] == b"\x55\xaa", "| partition1 type: 0x%02x" % d[450])
PYEOF

if ! scripts/check-iso-contents.sh binary; then
	echo "ERROR: проверка содержимого ISO не пройдена (см. строки ::error:: выше)." >&2
	exit 1
fi

size_bytes=$(stat -c%s "$iso")
size_mb=$((size_bytes / 1024 / 1024))
sha256sum "$iso" > "$iso.sha256"

echo
echo "=========================================================="
echo "Готово: $iso"
echo "Размер: ${size_mb} МиБ ($size_bytes байт)"
if [ "$size_mb" -ge 1150 ]; then
	echo "ВНИМАНИЕ: образ заметно больше целевого ~1 ГБ. Проверьте scripts/package-estimates.json и список пакетов."
elif [ "$size_mb" -lt 650 ]; then
	echo "ВНИМАНИЕ: образ сильно меньше ожидаемого. Что-то не вошло в сборку? Проверьте config/package-lists/xv.list.chroot."
fi
echo "SHA256: $iso.sha256"
echo "Проверить ISO в QEMU:  make qemu            (XV_RAM=128 по умолчанию)"
echo "=========================================================="
