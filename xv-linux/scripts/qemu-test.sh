#!/bin/bash
# XV Linux: тест ISO в QEMU ровно на целевом железе.
#   make qemu                      -> 128 МБ RAM (честный минимум ТЗ)
#   XV_RAM=256 make qemu           -> 256 МБ (комфортный режим)
#   XV_ISO=path/to.iso make qemu   -> конкретный образ
set -euo pipefail

cd "$(dirname "$0")/.."

ISO="${XV_ISO:-}"
if [ -z "$ISO" ]; then
	for cand in live-image-i386.hybrid.iso live-image-i386.iso; do
		[ -f "$cand" ] && ISO="$cand" && break
	done
fi
if [ -z "$ISO" ] || [ ! -f "$ISO" ]; then
	ISO=$(ls -t live-image-*.iso 2>/dev/null | head -n 1 || true)
fi
[ -n "$ISO" ] && [ -f "$ISO" ] || {
	echo "ISO не найден. Сначала соберите его:  make iso" >&2
	exit 1
}

QEMU="${XV_QEMU:-qemu-system-i386}"
command -v "$QEMU" >/dev/null 2>&1 || {
	echo "Не найден $QEMU. Установка: sudo apt install qemu-system-x86" >&2
	exit 1
}

RAM="${XV_RAM:-128}"
CPUS="${XV_CPUS:-2}"
CPU_MODEL="${XV_CPU:-pentium3}"
ACCEL="tcg"
if [ -r /dev/kvm ] && [ -w /dev/kvm ]; then
	ACCEL="kvm:tcg"
fi

echo "XV Linux QEMU test"
echo "  ISO : $ISO"
echo "  RAM : ${RAM} MiB"
echo "  CPU : $CPU_MODEL x$CPUS, accel=$ACCEL"
echo "  В госте логин live / без пароля, либо автологин Live-сессии."
echo "  Ctrl+Alt+G — курсор гостя, Ctrl+Alt+F — фото на весь экран (SDL)."

exec "$QEMU" \
	-machine pc,accel="$ACCEL" \
	-cpu "$CPU_MODEL" \
	-m "$RAM" \
	-smp "$CPUS" \
	-vga std \
	-device e1000,netdev=net0 \
	-netdev user,id=net0 \
	-audiodev none,id=snd0 \
	-device AC97,audiodev=snd0 \
	-boot order=d \
	-cdrom "$ISO"
