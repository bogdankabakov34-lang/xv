#!/bin/bash
# XV Linux: smoke-тест загрузки в QEMU (TCG, ровно 128 МиБ — целевое ТЗ).
# Грузит ядро+initrd напрямую из собранного binary/live, ISO — как носитель.
# После загрузки пробует войти по серийной консоли (live/root, пустой пароль)
# и снять диагностику: id пользователя, ps, /var/log/lxdm.log, Xorg.0.log.
# Это доказывает: ядро+initramfs+live-boot+squashfs+sysvinit работают на 128 МБ,
# а при чёрном экране рабочего стола — показывает причину из логов X/LXDM.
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
SOCK=/tmp/xv-serial.sock
rm -f "$LOG" "$SOCK"

echo "Booting $KERNEL + $INITRD with $ISO at 128 MiB (TCG, serial socket $SOCK)..."
timeout --signal=KILL 900 qemu-system-i386 \
	-machine pc,accel=tcg \
	-cpu pentium3 \
	-m 128 \
	-smp 2 \
	-kernel "$KERNEL" \
	-initrd "$INITRD" \
	-append "boot=live console=ttyS0 username=live hostname=xv-linux xv-diag" \
	-cdrom "$ISO" \
	-device e1000,netdev=net0 -netdev user,id=net0 \
	-display none -serial "unix:$SOCK,server,nowait" -monitor none \
	2>qemu-direct-stderr.log &
QPID=$!

# Интерактивный контроллер серийной консоли: ждёт getty, логинится,
# снимает диагностику. Весь трафик пишется в $LOG как есть.
python3 - "$LOG" "$SOCK" <<'PYEOF' || echo "(serial controller rc=$?)"
import re, select, socket, sys, time

LOG, SOCK = sys.argv[1], sys.argv[2]
logf = open(LOG, 'wb')
buf = bytearray()
s = None
for _ in range(90):
    try:
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.connect(SOCK)
        break
    except OSError:
        s = None
        time.sleep(1)
if s is None:
    log('XVCTRL: cannot connect to serial socket')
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
            del buf[:-400000]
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
            # getty печатает prompt один раз при старте; если мы подключились
            # позже, prompt потерян. Пустая строка заставляет его перепечатать.
            try:
                s.sendall(b'\n')
            except OSError:
                pass
            last_poke = time.time()
        pump(0.5)
    return 'timeout'

def log(*a):
    msg = ' '.join(str(x) for x in a)
    print(msg)
    try:
        logf.write(('[XVCTRL] ' + msg + '\n').encode())
        logf.flush()
    except Exception:
        pass

def send(line):
    s.sendall(line.encode() + b'\n')
    time.sleep(0.3)

# Фаза 1: ждём дамп xv-diag (гарантированный канал), getty-poke — только страховка
phase = wait_for(r'XV-DIAG END', 600, abort=r'Kernel panic', poke=True)
log(f'XVCTRL: xv-diag phase result={phase}')
if phase != 'ok':
    phase = wait_for(r'login:', 120, abort=r'Kernel panic', poke=True)
    log(f'XVCTRL: getty fallback phase result={phase}')

logged = False
if 'XV-DIAG END' in text():
    log('XVCTRL: xv-diag dump received over serial, skipping interactive login')
elif phase == 'ok':
    for user in ('live', 'root'):
        send(user)
        if wait_for(r'Password:', 10) == 'ok':
            send('')
        # Иначе: пустой пароль в shadow у live -> login сразу даёт шелл без Password:.
        send('echo XVSHELL$((40+2))')
        if wait_for(r'XVSHELL42', 30) == 'ok':
            logged = True
            log(f'XVCTRL: logged in as {user}')
            break
        log(f'XVCTRL: login as {user} failed (no shell marker)')
        wait_for(r'login:', 20)

if logged:
    cmds = [
        "echo ===XV-DIAG1===; id; id live; grep '^live:' /etc/passwd | cut -d: -f1,3,4,6,7; free -m | head -2; ls -ld /home/live; ls -la /dev/ttyS0; ps aux | grep -iE 'getty|agetty' | grep -v grep; grep -E '^S0|ttyS0' /etc/inittab",
        "echo ===XV-DIAG2-PS===; ps aux | grep -E 'lxdm|Xorg|openbox|tint2|conky|getty' | grep -v grep | head -30",
        "echo ===XV-DIAG3-LXDM===; tail -40 /var/log/lxdm.log 2>/dev/null",
        "echo ===XV-DIAG4-XORG===; tail -50 /var/log/Xorg.0.log 2>/dev/null",
        "echo ===XV-DIAG5===; ls /usr/share/xsessions/ 2>/dev/null; ls -la /home/live 2>/dev/null | head -15; ls /var/log | tr '\\n' ' '; echo",
        "echo ===XV-DIAG6===; dmesg | grep -iE 'out of memory|killed process' | tail -5; echo ---; ls /tmp/.X11-unix/ 2>/dev/null",
        "echo ===XV-DIAG7-XSESSION===; cat /proc/cmdline; tail -40 /home/live/.xsession-errors 2>/dev/null; ls -la /home/live/ | head -20",
    ]
    for i, c in enumerate(cmds):
        send(c + f'; echo __XV_END{i}__')
        r = wait_for(rf'__XV_END{i}__', 45)
        log(f'XVCTRL: diag cmd {i} -> {r}')
else:
    if 'XV-DIAG END' not in text():
        log('XVCTRL: interactive login failed; boot output is in the serial log')

logf.close()
PYEOF

kill "$QPID" 2>/dev/null
wait "$QPID" 2>/dev/null

cp "$LOG" qemu-direct-boot.log 2>/dev/null || true
cat qemu-direct-stderr.log >> qemu-direct-boot.log 2>/dev/null || true
{
	echo "=== marker scan (counts) ==="
	for m in "Freeing unused kernel memory" "scripts/live" "squashfs" "Entering runlevel" "login:" "Kernel panic" "XV-DIAG" "XV-DIAG END" "XVSHELL42"; do
		printf '%s: %s\n' "$m" "$(grep -c -- "$m" "$LOG" 2>/dev/null || echo 0)"
	done
} >> qemu-direct-boot.log 2>/dev/null || true

echo "===== serial log tail ====="
tail -n 80 "$LOG" 2>/dev/null
echo "==========================="

result=""
if grep -q "Entering runlevel" "$LOG" 2>/dev/null || grep -q "login:" "$LOG" 2>/dev/null; then
	result=ok
fi
if grep -qi "kernel panic" "$LOG" 2>/dev/null; then
	result=panic
fi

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
