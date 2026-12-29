#!/bin/bash
# XV Linux ARM (Realtek RTD1195, Cortex-A7/armhf): SD-образ из собранного binary/
# (live-build tar: binary/live/{filesystem.squashfs,vmlinuz*,initrd.img*}).
#
# Разметка образа (DOS/MBR):
#   p1: FAT32 "XVBOOT"  — zImage (ядро armhf), initrd, DTB плат rtd1195-*,
#                         extlinux.conf для штатного загрузчика приставки
#                         (U-Boot distro-boot читает /extlinux/extlinux.conf
#                         или /extlinux.conf) и README.txt;
#   p2: ext4  "XVLIVE"  — живая система: live/filesystem.squashfs
#                         (live-boot находит её поиском по разделам).
#
# Загрузка на приставке: SD вставлена, при включении зажат reset (pinhole),
# штатный загрузчик ищет extlinux.conf на FAT-разделе. Если приставка не
# грузится — в extlinux.conf нужно поменять FDT на DTB своей платы
# (все DTB из ядра лежат в /dtb/, свой DTB можно положить в assets/dtb/).
#
# Переопределения окружения:
#   XV_KERNEL=/path/zImage-...   своё ядро вместо binary/live/vmlinuz
#   XV_INITRD=/path/initrd.img   свой initrd
#   XV_DTB=/path/myboard.dtb     свой DTB платы RTD1195 (станет DEFAULT)
set -euo pipefail

cd "$(dirname "$0")/.."

IMG="${1:-xv-linux-rtd1195-armhf.img}"
SQ=$(ls binary/live/filesystem.squashfs 2>/dev/null || true)
KERNEL="${XV_KERNEL:-$(ls binary/live/vmlinuz binary/live/vmlinuz-* 2>/dev/null | head -n 1 || true)}"
INITRD="${XV_INITRD:-$(ls binary/live/initrd.img binary/live/initrd.img-* 2>/dev/null | head -n 1 || true)}"
[ -n "$SQ" ] && [ -f "$SQ" ] || { echo "ERROR: binary/live/filesystem.squashfs not found (сначала сборка: scripts/build-sd.sh)" >&2; exit 1; }
[ -n "$KERNEL" ] && [ -f "$KERNEL" ] || { echo "ERROR: kernel not found (XV_KERNEL=$KERNEL)" >&2; exit 1; }
[ -n "$INITRD" ] && [ -f "$INITRD" ] || { echo "ERROR: initrd not found (XV_INITRD=$INITRD)" >&2; exit 1; }
for cmd in mkfs.vfat mkfs.ext4 mcopy mmd sfdisk unsquashfs; do
	command -v "$cmd" >/dev/null 2>&1 || { echo "ERROR: missing tool: $cmd" >&2; exit 1; }
done

WORK=$(mktemp -d)
trap 'rm -rf "$WORK"' EXIT
FATROOT="$WORK/fatroot"
mkdir -p "$FATROOT/extlinux" "$FATROOT/dtb"
# armhf-ядро грузится как zImage (bootz в U-Boot); имя Image не используем.
cp "$KERNEL" "$FATROOT/zImage"
cp "$INITRD" "$FATROOT/initrd.img"
echo "Kernel: $KERNEL -> zImage"
echo "Initrd: $INITRD -> initrd.img"

# --- DTB из squashfs: Debian armmp везёт деревья всех multi_v7 плат внутрь.
# Для RTD1195 relevant: realtek/rtd1195-mele-x1000.dtb (MeLE X1000, ТВ-бокс)
# и rtd1195-horseradish.dtb (евборд). Ищем по подстроке имени, путь не важен. ---
IMGDIRS=$(unsquashfs -l "$SQ" 2>/dev/null | grep -oE 'usr/lib/linux-image-[^/]+' | sort -u || true)
[ -n "$IMGDIRS" ] || { echo "ERROR: linux-image dir not found in squashfs" >&2; exit 1; }
for d in $IMGDIRS; do
	unsquashfs -d "$WORK/rootfs" "$SQ" "$d" >/dev/null 2>&1 || true
done
found_dtb=0
for vf in "$WORK"/rootfs/usr/lib/linux-image-*/; do
	[ -d "$vf" ] || continue
	while IFS= read -r dtb; do
		[ -n "$dtb" ] && [ -f "$dtb" ] || continue
		rel="${dtb#$vf}"
		# Debian кладёт DTB под dtb-<версия>/... — обёртку убираем,
		# чтобы в образе было dtb/<vendor>/*.dtb (как в extlinux.conf/README).
		rel="${rel#dtb-*/}"
		mkdir -p "$FATROOT/dtb/$(dirname "$rel")"
		cp "$dtb" "$FATROOT/dtb/$rel"
		found_dtb=1
	done <<EOFDTB
$(find "$vf" -name '*.dtb' 2>/dev/null)
EOFDTB
done
[ "$found_dtb" = 1 ] || { echo "ERROR: no .dtb files found in squashfs" >&2; exit 1; }
echo "DTB boards collected: $(find "$FATROOT/dtb" -name '*.dtb' | wc -l)"

# Fallback: DTB могли лечь вне usr/lib/linux-image-* (например, /boot/dtb-* в bindeb-pkg).
# Забираем все rtd1195-*.dtb из листинга squashfs по точным путям.
unsquashfs -l "$SQ" 2>/dev/null | grep -E 'rtd1195[^ ]*\.dtb$' | while IFS= read -r fpath; do
	[ -n "$fpath" ] || continue
	unsquashfs -d "$WORK/rootfs" "$SQ" "$fpath" >/dev/null 2>&1 || true
done
while IFS= read -r f; do
	[ -n "$f" ] || continue
	cp "$f" "$FATROOT/dtb/$(basename "$f")" 2>/dev/null || true
done <<EOFRTD
$(find "$WORK/rootfs" -name 'rtd1195*.dtb' 2>/dev/null)
EOFRTD

# --- Свой DTB платы (assets/dtb/*.dtb или XV_DTB) ---
CUSTOM_DTB=""
if [ -n "${XV_DTB:-}" ]; then
	[ -f "$XV_DTB" ] || { echo "ERROR: XV_DTB not found: $XV_DTB" >&2; exit 1; }
	cp "$XV_DTB" "$FATROOT/dtb/$(basename "$XV_DTB")"
	CUSTOM_DTB="$(basename "$XV_DTB")"
elif ls assets/dtb/*.dtb >/dev/null 2>&1; then
	for f in assets/dtb/*.dtb; do
		cp "$f" "$FATROOT/dtb/$(basename "$f")"
		CUSTOM_DTB="$(basename "$f")"
	done
fi

# --- Выбор DEFAULT DTB: свой > rtd1195-mele-x1000 > любой rtd1195-* > первый ---
if [ -n "$CUSTOM_DTB" ]; then
	DEFAULT_DTB="$CUSTOM_DTB"
else
	DEFAULT_DTB=$(find "$FATROOT/dtb" -name 'rtd1195-mele-x1000.dtb' | head -n 1 | sed "s|$FATROOT/dtb/||" || true)
	if [ -z "$DEFAULT_DTB" ]; then
		DEFAULT_DTB=$(find "$FATROOT/dtb" -name 'rtd1195-*.dtb' | head -n 1 | sed "s|$FATROOT/dtb/||" || true)
	fi
fi
if [ -z "$DEFAULT_DTB" ]; then
	cat >&2 <<'EOFDTBHELP'
ERROR: в ядре Debian armmp нет DTB для Realtek RTD1195 (rtd1195-*.dtb).

Что делать:
  1) Положите DTB своей платы в assets/dtb/ (см. assets/dtb/README.txt)
     или укажите XV_DTB=/path/to/board.dtb — образ соберётся с ним.
  2) Если DTB есть, а драйверов RTD1195 в ядре Debian нет (паника на
     ранних стадиях / нет UART), нужно пересобрать ядро multi_v7 с
     CONFIG_ARCH_REALTEK=y и указать XV_KERNEL=... — см. docs/ARCHITECTURE.md.
EOFDTBHELP
	exit 1
fi
echo "Default DTB (RTD1195): dtb/$DEFAULT_DTB"

cat > "$FATROOT/extlinux/extlinux.conf" <<EOF
LABEL xv
  KERNEL /zImage
  INITRD /initrd.img
  FDT /dtb/$DEFAULT_DTB
  APPEND boot=live console=tty0 console=ttyS0,115200n8 username=live hostname=xv-linux rootwait
EOF
cp "$FATROOT/extlinux/extlinux.conf" "$FATROOT/extlinux.conf"

cat > "$FATROOT/README.txt" <<EOF
XV Linux ARM - Realtek RTD1195 (Cortex-A7, armhf) - microSD image
================================================================
Boot: insert SD, power on while holding the reset pinhole button
(toothpick method) until the logo appears. Stock U-Boot then reads
extlinux.conf from this FAT partition.

Black screen / no boot? Your box needs its own device tree (DTB):
all DTBs from the Debian armmp kernel are in /dtb/. Open
extlinux.conf in any text editor and change the FDT line, e.g.:
  FDT /dtb/realtek/rtd1195-mele-x1000.dtb
RTD1195 boards in the kernel:
  MeLE X1000 (TV box)  rtd1195-mele-x1000.dtb
  Horseradish EVB      rtd1195-horseradish.dtb
Default in this image: $DEFAULT_DTB
NOTE: board DTBs carry their own RAM map. If your box has a different
RAM size/layout than MeLE X1000, put your own .dtb next to this file
(assets/dtb/ at build time) and rebuild, or just replace the FDT file.

Serial console: ttyS0 115200n8 (UART0). Login: live (no password).
EOF

# --- FAT-образ ---
FATMB=320
dd if=/dev/zero of="$WORK/p1.img" bs=1M count=$FATMB status=none
mkfs.vfat -F 32 -n XVBOOT "$WORK/p1.img" >/dev/null
mcopy -i "$WORK/p1.img" "$FATROOT/zImage" ::zImage
mcopy -i "$WORK/p1.img" "$FATROOT/initrd.img" ::initrd.img
mcopy -i "$WORK/p1.img" "$FATROOT/extlinux.conf" ::extlinux.conf
mcopy -i "$WORK/p1.img" "$FATROOT/README.txt" ::README.txt
mmd -i "$WORK/p1.img" ::extlinux ::dtb 2>/dev/null || true
mcopy -i "$WORK/p1.img" "$FATROOT/extlinux/extlinux.conf" ::extlinux/extlinux.conf
# mcopy НЕ создаёт промежуточные каталоги для целевых путей файлов
# ("Bad target ::dtb/.../<vendor>/file") — создаём всё дерево каталогов
# заранее. find печатает каталог раньше его содержимого (parent-first),
# поэтому mmd ниже создаёт уровни в правильном порядке.
find "$FATROOT/dtb" -type d | while IFS= read -r d; do
	mmd -i "$WORK/p1.img" "::${d#$FATROOT/}" 2>/dev/null || true
done
copied_default=""
while IFS= read -r f; do
	[ -n "$f" ] || continue
	rel="${f#$FATROOT/dtb/}"
	mcopy -i "$WORK/p1.img" "$f" "::dtb/$rel" || echo "WARN: не удалось скопировать $f в FAT-образ" >&2
	if [ "$rel" = "$DEFAULT_DTB" ]; then copied_default=1; fi
done <<EOFDTB2
$(find "$FATROOT/dtb" -name '*.dtb' 2>/dev/null)
EOFDTB2
[ -n "$copied_default" ] || { echo "ERROR: default DTB dtb/$DEFAULT_DTB не попал в FAT-образ" >&2; exit 1; }

# --- ext4-образ с живой системой ---
SQMB=$(( $(stat -c%s "$SQ") / 1048576 + 1 ))
P2MB=$(( SQMB * 5 / 4 + 150 ))
mkdir -p "$WORK/root/live"
cp "$SQ" "$WORK/root/live/filesystem.squashfs"
dd if=/dev/zero of="$WORK/p2.img" bs=1M count=$P2MB status=none
mkfs.ext4 -q -L XVLIVE -d "$WORK/root" "$WORK/p2.img"

# --- единый образ с таблицей разделов ---
SECTOR=512
START1=2048
P1SEC=$(( FATMB * 1048576 / SECTOR ))
P2SEC=$(( P2MB * 1048576 / SECTOR ))
TOTAL=$(( (START1 + P1SEC + P2SEC + 2048) * SECTOR ))
truncate -s "$TOTAL" "$IMG"
printf 'label: dos\nlabel-id: 0x58564c4d\nunit: sectors\nstart=%s, size=%s, type=c, bootable\nstart=%s, size=%s, type=83\n' \
	"$START1" "$P1SEC" "$((START1 + P1SEC))" "$P2SEC" | sfdisk "$IMG" >/dev/null
dd if="$WORK/p1.img" of="$IMG" bs=512 seek="$START1" conv=notrunc status=none
dd if="$WORK/p2.img" of="$IMG" bs=512 seek="$((START1 + P1SEC))" conv=notrunc status=none
sync
sha256sum "$IMG" > "$IMG.sha256"
echo "SD image: $IMG ($(stat -c%s "$IMG") bytes)"
echo "Default DTB: $DEFAULT_DTB"
echo "SHA256: $IMG.sha256"
