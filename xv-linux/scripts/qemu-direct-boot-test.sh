#!/bin/bash
# XV Linux: smoke-тест загрузки в QEMU (TCG, ровно 128 МиБ — целевое ТЗ).
# Грузит ядро+initrd напрямую из собранного binary/live и ISO как носитель,
# серийный лог проверяем на дохождение sysvinit до runlevel (или login-промпт).
# Это доказывает: ядро+initramfs+live-boot+squashfs+sysvinit работают на 128 МБ.
set -uo pipefail

cd "$(dirname "$0")/.."

ISO=""
for cand in live-image-i386.hybrid.iso binary.hybrid.iso; do
	[ -f "$cand" ] && ISO="$cand" && break
done
[ -n "$ISO" ] || { echo "::error::ISO not found for QEMU test" >&2; exit 1; }

KERNEL=$(ls binary/live/vmlinuz binary/live/vmlinuz-* 2>/dev/null | head -n 1)
INITRD=$(ls binary/live/initrd.img binary/live/initrd.img-* 2>/dev/null | head -n 1)
[ -n "$KERNEL" ] && [ -n "$INITRD" ] || { echo "::error::kernel/initrd not found in binary/live" >&2; exit 1; }

LOG=/tmp/xv-boot.log
rm -f "$LOG"

echo "Booting $KERNEL + $INITRD with $ISO at 128 MiB (TCG, serial log -> $LOG)..."
timeout --signal=KILL 420 qemu-system-i386 \
	-machine pc,accel=tcg \
	-cpu pentium3 \
	-m 128 \
	-smp 2 \
	-kernel "$KERNEL" \
	-initrd "$INITRD" \
	-append "boot=live console=ttyS0 username=live hostname=xv-linux" \
	-drive file="$ISO",format=raw,if=ide,index=2,readonly=on \
	-device e1000,netdev=net0 -netdev user,id=net0 \
	-display none -serial "file:$LOG" -monitor none 2>qemu-direct-stderr.log &
QPID=$!

result=""
deadline=$(( $(date +%s) + 390 ))
while [ "$(date +%s)" -lt "$deadline" ]; do
	if [ -f "$LOG" ]; then
		if grep -q "Entering runlevel" "$LOG" 2>/dev/null || grep -q "^xv-linux login:" "$LOG" 2>/dev/null; then
			result=ok
			break
		fi
		if grep -qi "kernel panic" "$LOG" 2>/dev/null; then
			result=panic
			break
		fi
	fi
	kill -0 "$QPID" 2>/dev/null || break
	sleep 5
done
kill "$QPID" 2>/dev/null
wait "$QPID" 2>/dev/null

cp "$LOG" qemu-direct-boot.log 2>/dev/null || true
cat qemu-direct-stderr.log >> qemu-direct-boot.log 2>/dev/null || true
{
	echo "=== marker scan (counts) ==="
	for m in "Freeing unused kernel memory" "scripts/live" "squashfs" "Entering runlevel" "login:" "Kernel panic" "PAE"; do
		printf '%s: %s\n' "$m" "$(grep -c -- "$m" "$LOG" 2>/dev/null || echo 0)"
	done
} >> qemu-direct-boot.log 2>/dev/null || true

echo "===== serial log tail ====="
tail -n 60 "$LOG" 2>/dev/null
echo "==========================="

case "$result" in
	ok)
		echo "QEMU direct boot PASSED: sysvinit reached runlevel at 128 MiB"
		;;
	panic)
		echo "::error::QEMU direct boot: KERNEL PANIC before runlevel"
		exit 1
		;;
	*)
		echo "::error::QEMU direct boot: runlevel not reached in time at 128 MiB"
		exit 1
		;;
esac
