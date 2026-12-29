#!/bin/bash
# XV Linux ARM (RTD1195/armhf): smoke-тест SD-образа в QEMU arm (virt, TCG).
# QEMU virt не эмулирует RTD1195: берём cortex-a15 как ближайший к Cortex-A7
# (A15/A7 — оба ARMv7-A NEON/VFPv4). Тест проверяет, что zImage+initrd+live-boot
# доходят до sysvinit на armhf; железо RTD1195 здесь не моделируется.
# Грузит ядро+initrd напрямую, SD-образ — как virtio-диск с живой системой.
# Серийная консоль — ttyAMA0 (PL011 у virt-машины), диагностика — xv-diag.
set -uo pipefail

cd "$(dirname "$0")/.."

SDIMG="${1:-xv-linux-rtd1195-armhf.img}"
[ -f "$SDIMG" ] || { echo "::error::SD image not found: $SDIMG (сначала scripts/make-sd-image.sh)" >&2; exit 1; }

# QEMU открывает raw-образ на запись. После сборки под sudo файл обычно
# принадлежит root (644) — пользователю теста запись запрещена
# ("Could not open ... Permission denied"). Плюс QEMU/live-boot могут
# писать в образ, а оригинал нужен как чистый артефакт. Работаем с копией.
IMG_COPY=$(mktemp --suffix=.img /tmp/xv-sdimg.XXXXXX)
cp "$SDIMG" "$IMG_COPY"
SDIMG="$IMG_COPY"
trap 'rm -f "$IMG_COPY"' EXIT

KERNEL=$(ls binary/live/vmlinuz binary/live/vmlinuz-* 2>/dev/null | head -n 1)
INITRD=$(ls binary/live/initrd.img binary/live/initrd.img-* 2>/dev/null | head -n 1)
[ -n "$KERNEL" ] && [ -n "$INITRD" ] || { echo "::error::kernel/initrd not found in binary/live" >&2; exit 1; }

LOG=/tmp/xv-arm-boot.log
SOCK=/tmp/xv-arm-serial.sock
rm -f "$LOG" "$SOCK"

echo "Booting $KERNEL + $INITRD with $SDIMG on QEMU virt arm (cortex-a15) (serial -> $LOG)..."
# Диск подключаем явным virtio-blk-device (virtio-mmio), а не if=virtio:
# на virt-машине QEMU может завести if=virtio на PCIe, а pci-host-generic
# в этом ядре не поднялся (probe failed -75) — диск тогда не виден ядру.
timeout --signal=KILL 1800 qemu-system-arm \
	-machine virt \
	-cpu cortex-a15 \
	-m 1024 \
	-smp 2 \
	-kernel "$KERNEL" \
	-initrd "$INITRD" \
	-append "boot=live console=ttyAMA0 username=live hostname=xv-linux xv-diag" \
	-drive "file=$SDIMG,format=raw,if=none,id=xv0" \
	-device virtio-blk-device,drive=xv0 \
	-device virtio-gpu-pci \
	-display none -serial "unix:$SOCK,server,nowait" -monitor none \
	2>qemu-armhf-stderr.log &
QPID=$!

# Интерактивный контроллер серийной консоли (как в x86 direct-boot тесте):
# ждёт дамп xv-diag, иначе пробует логин. Трафик — в $LOG как есть.
python3 - "$LOG" "$SOCK" <<'PYEOF' || echo "(serial controller rc=$?)"
import re, select, socket, sys, time

LOG, SOCK = sys.argv[1], sys.argv[2]
logf = open(LOG, 'wb')
buf = bytearray()
s = None
for _ in range(120):
    try:
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.connect(SOCK)
        break
    except OSError:
        s = None
        time.sleep(1)
if s is None:
    print('XVCTRL: cannot connect to serial socket', flush=True)
    sys.exit(2)
s.setblocking(False)

def pump(timeout=0.5):
    r, _, _ = select.select([s], [], [], timeout)
    if r:
        try:
            data = s.recv(65536)
        except OSError:
            data = b''
        if data:
            logf.write(data); logf.flush()
            buf.extend(data)
            del buf[:-600000]
    return bool(r)

def text():
    return buf.decode('utf-8', 'replace')

def wait_for(pat, timeout, abort=None, poke=False):
    rx = re.compile(pat)
    end = time.time() + timeout
    last_poke = -1e9
    while time.time() < end:
        t = text()
        if rx.search(t):
            return 'ok'
        if abort and re.search(abort, t):
            return 'abort'
        if poke and time.time() - last_poke >= 5:
            try:
                s.sendall(b'\n')
            except OSError:
                pass
            last_poke = time.time()
        pump(0.5)
    return 'timeout'

def log(*a):
    msg = ' '.join(str(x) for x in a)
    print(msg, flush=True)
    try:
        logf.write(('[XVCTRL] ' + msg + '\n').encode())
        logf.flush()
    except Exception:
        pass

def send(line):
    s.sendall(line.encode() + b'\n')
    time.sleep(0.3)

phase = wait_for(r'XV-DIAG END', 900, abort=r'Kernel panic', poke=True)
log(f'XVCTRL: xv-diag phase result={phase}')
if phase != 'ok':
    phase = wait_for(r'login:', 180, abort=r'Kernel panic', poke=True)
    log(f'XVCTRL: getty fallback phase result={phase}')

logged = False
if 'XV-DIAG END' in text():
    log('XVCTRL: xv-diag dump received over serial, skipping interactive login')
elif phase == 'ok':
    for user in ('live', 'root'):
        send(user)
        if wait_for(r'Password:', 10) == 'ok':
            send('')
        send('echo XVSHELL$((40+2))')
        if wait_for(r'XVSHELL42', 30) == 'ok':
            logged = True
            log(f'XVCTRL: logged in as {user}')
            break
        log(f'XVCTRL: login as {user} failed (no shell marker)')
        wait_for(r'login:', 20, poke=True)

if logged:
    cmds = [
        "echo ===XV-DIAG1===; id; id live; free -m | head -2",
        "echo ===XV-DIAG2-PS===; ps aux | grep -E 'lxdm|Xorg|openbox|tint2|conky|getty' | grep -v grep | head -30",
        "echo ===XV-DIAG3===; tail -30 /home/live/.local/share/xorg/Xorg.0.log 2>/dev/null; tail -20 /home/live/.xsession-errors 2>/dev/null",
    ]
    for i, c in enumerate(cmds):
        send(c + f'; echo __XV_END{i}__')
        r = wait_for(rf'__XV_END{i}__', 60)
        log(f'XVCTRL: diag cmd {i} -> {r}')
else:
    if 'XV-DIAG END' not in text():
        log('XVCTRL: interactive login failed; boot output is in the serial log')

logf.close()
PYEOF

kill "$QPID" 2>/dev/null
wait "$QPID" 2>/dev/null

cp "$LOG" qemu-armhf-boot.log 2>/dev/null || true
cat qemu-armhf-stderr.log >> qemu-armhf-boot.log 2>/dev/null || true
{
	echo "=== marker scan (counts) ==="
	for m in "Freeing unused kernel memory" "scripts/live" "squashfs" "Entering runlevel" "login:" "Kernel panic" "XV-DIAG START" "XV-DIAG END" "XVSHELL42"; do
		printf '%s: %s\n' "$m" "$(grep -c -- "$m" "$LOG" 2>/dev/null || true)"
	done
} >> qemu-armhf-boot.log 2>/dev/null || true

echo "===== serial log tail ====="
tail -n 80 "$LOG" 2>/dev/null
echo "==========================="

result=""
if grep -q "Entering runlevel" "$LOG" 2>/dev/null || grep -q "XV-DIAG END" "$LOG" 2>/dev/null || grep -q "login:" "$LOG" 2>/dev/null; then
	result=ok
fi
if grep -qi "kernel panic" "$LOG" 2>/dev/null; then
	result=panic
fi

case "$result" in
	ok)
		echo "QEMU armhf boot PASSED: sysvinit reached runlevel on virt arm (cortex-a15)"
		;;
	panic)
		echo "::error::QEMU armhf boot: KERNEL PANIC before runlevel"
		exit 1
		;;
	*)
		echo "::error::QEMU armhf boot: runlevel not reached in time"
		exit 1
		;;
esac
