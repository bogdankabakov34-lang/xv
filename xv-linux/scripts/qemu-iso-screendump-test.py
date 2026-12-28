#!/usr/bin/env python3
"""XV Linux: загрузка готового ISO в QEMU (128 МиБ, TCG) + screendump-тест.

Грузим ISO как CD (El Torito -> syslinux -> ядро -> live -> LXDM/Openbox),
периодически снимаем VGA-кадр через монитор QEMU и смотрим на картинку:
  - ранний кадр = меню syslinux (статичная картинка splash);
  - поздний кадр должен быть непохожим на меню (рабочий стол/логин LXDM).
Финальный кадр сохраняем в xv-boot-screenshot.png — его можно посмотреть
как артефакт запуска в GitHub Actions.
"""
import os
import re
import socket
import struct
import subprocess
import sys
import time
import zlib

ISO_CANDIDATES = ["live-image-i386.hybrid.iso", "binary.hybrid.iso"]
MON = "/tmp/xv-qemu-mon.sock"
SHOT = "/tmp/xv-shot.ppm"
OUT_PNG = "xv-boot-screenshot.png"
DEADLINE_S = 900          # общий бюджет теста, секунд (TCG на 128 МиБ тормозит в разы)
EARLY_DEADLINE_S = 90     # к этому времени меню загрузчика обязано появиться
DESKTOP_MIN_T = 150       # раньше этого рабочий стол ещё не критерий
NONBLACK_MIN = 0.20       # доля нечёрных пикселей для "картинка есть"
DIFF_MIN = 6.0            # средняя попиксельная разница кадр_меню vs кадр_поздний


def find_iso():
    for cand in ISO_CANDIDATES:
        if os.path.isfile(cand):
            return cand
    return None


def read_ppm(path):
    """P6 PPM -> (w, h, bytes RGB). Возвращает None при ошибке."""
    try:
        with open(path, "rb") as fh:
            data = fh.read()
    except OSError:
        return None
    tokens = []
    i = 0
    while len(tokens) < 4:
        # пропускаем пробелы и комментарии
        while i < len(data) and chr(data[i]) in " \t\r\n":
            i += 1
        if i < len(data) and data[i:i + 1] == b"#":
            while i < len(data) and data[i:i + 1] != b"\n":
                i += 1
            continue
        j = i
        while j < len(data) and chr(data[j]) not in " \t\r\n":
            j += 1
        tokens.append(data[i:j])
        i = j
    i += 1  # один пробельный разделитель перед растром
    if tokens[0] != b"P6":
        return None
    try:
        w, h = int(tokens[1]), int(tokens[2])
    except ValueError:
        return None
    return w, h, data[i:i + w * h * 3]


def frame_stats(w, h, rgb):
    """Доля нечёрных пикселей, выборка для сравнения и зоны кадра.

    Зоны помогают отличить рабочий стол (панель tint2 внизу) от
    greeter/login-окна LXDM (активность по центру) и от чёрного экрана,
    когда скриншот нельзя показать человеку (CI без артефактов)."""
    step = 7
    pts = []
    nonblack = 0
    total = 0
    ctr = bot = top = 0
    ctr_n = bot_n = top_n = 0
    colors = set()
    expected = w * h * 3
    if len(rgb) < expected:
        return 0.0, [], {"ctr": 0.0, "bot": 0.0, "top": 0.0, "cols": 0}
    x0, x1 = w * 3 // 10, w * 7 // 10
    y0, y1 = h * 3 // 10, h * 7 // 10
    y_bot = h * 94 // 100
    y_top = h * 6 // 100
    for p in range(0, expected, step * 3):
        r, g, b = rgb[p], rgb[p + 1], rgb[p + 2]
        total += 1
        nb = 1 if (r > 12 or g > 12 or b > 12) else 0
        nonblack += nb
        pts.append((r + g + b) // 3)
        if len(colors) < 200000:
            colors.add((r, g, b))
        idx = p // 3
        y, x = divmod(idx, w)
        if x0 <= x <= x1 and y0 <= y <= y1:
            ctr_n += 1; ctr += nb
        elif y >= y_bot:
            bot_n += 1; bot += nb
        elif y < y_top:
            top_n += 1; top += nb
    def frac(a, n):
        return a / n if n else 0.0
    zones = {"ctr": frac(ctr, ctr_n), "bot": frac(bot, bot_n),
             "top": frac(top, top_n), "cols": len(colors)}
    return (nonblack / total if total else 0.0), pts, zones


def mean_diff(a, b):
    n = min(len(a), len(b))
    if n == 0:
        return 0.0
    return sum(abs(a[i] - b[i]) for i in range(n)) / n


def render_ascii(w, h, rgb, cols=96, rows=30):
    """Грубая ASCII-картинка кадра для лога: видно панель/диалог/обои."""
    chars = " .:-=+*#%@"
    out = []
    for ry in range(rows):
        y0 = ry * h // rows
        y1 = max(y0 + 1, (ry + 1) * h // rows)
        line = []
        for rx in range(cols):
            x0 = rx * w // cols
            x1 = max(x0 + 1, (rx + 1) * w // cols)
            acc = 0
            cnt = 0
            for yy in range(y0, y1, 4):
                base = yy * w * 3
                for xx in range(x0, x1, 4):
                    i = base + xx * 3
                    if i + 2 < len(rgb):
                        acc += rgb[i] + rgb[i + 1] + rgb[i + 2]
                        cnt += 1
            lum = acc / cnt / 3 if cnt else 0
            line.append(chars[min(len(chars) - 1, int(lum / 256 * len(chars)))])
        out.append("".join(line))
    return "\n".join(out)


def write_png(path, w, h, rgb):
    """Минимальный PNG-энкодер на stdlib (фильтр 0, один проход)."""
    def chunk(tag, payload):
        out = struct.pack(">I", len(payload)) + tag + payload
        out += struct.pack(">I", zlib.crc32(tag + payload) & 0xFFFFFFFF)
        return out
    ihdr = struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)
    raw = bytearray()
    stride = w * 3
    for y in range(h):
        raw.append(0)
        raw += rgb[y * stride:(y + 1) * stride]
    png = b"\x89PNG\r\n\x1a\n"
    png += chunk(b"IHDR", ihdr)
    png += chunk(b"IDAT", zlib.compress(bytes(raw), 6))
    png += chunk(b"IEND", b"")
    with open(path, "wb") as fh:
        fh.write(png)


def read_text_screen(mon):
    """Текстовый буфер VGA (0xB8000, 80x25) через монитор QEMU -> строки экрана."""
    try:
        out = mon.cmd("xp /2000bx 0xb8000").decode("utf-8", "ignore")
    except Exception:
        return ""
    vals = []
    for line in out.splitlines():
        line = line.strip()
        if re.match(r"^[0-9a-fA-F]{6,}:", line):
            vals += [int(x, 16) for x in re.findall(r"0x([0-9a-fA-F]{2})\b", line)]
    if len(vals) < 4000:
        vals += [0] * (4000 - len(vals))
    rows = []
    for r in range(25):
        chars = []
        for c in range(80):
            v = vals[(r * 80 + c) * 2]
            chars.append(chr(v) if 32 <= v < 127 else " ")
        rows.append("".join(chars).rstrip())
    while rows and not rows[-1]:
        rows.pop()
    return "\n".join(rows)


class Monitor:
    def __init__(self, path):
        self.path = path

    def cmd(self, command):
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.settimeout(15)
        s.connect(self.path)
        time.sleep(0.2)
        try:
            s.recv(65536)
        except OSError:
            pass
        s.sendall((command + "\n").encode())
        out = b""
        try:
            while True:
                chunk = s.recv(65536)
                if not chunk:
                    break
                out += chunk
                if b"(qemu)" in chunk[-16:]:
                    break
        except socket.timeout:
            pass
        s.close()
        return out


def main():
    iso = find_iso()
    if not iso:
        print("::error::ISO not found for screendump test")
        return 1
    try:
        os.unlink(MON)
    except FileNotFoundError:
        pass

    proc = subprocess.Popen(
        [
            "qemu-system-i386",
            "-machine", "pc,accel=tcg",
            "-cpu", "pentium3",
            "-m", "128",
            "-smp", "2",
            "-vga", "std",
            "-boot", "order=d",
            "-cdrom", iso,
            "-device", "e1000,netdev=net0",
            "-netdev", "user,id=net0",
            "-display", "none",
            "-monitor", f"unix:{MON},server,nowait",
            "-serial", "none",
        ],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )
    mon = Monitor(MON)
    start = time.time()
    menu_pts = None
    last_frame = None
    result = "timeout"
    last_text = ""
    getty_since = None
    sample_no = 0
    try:
        # ждём, пока монитор поднимется
        for _ in range(20):
            if os.path.exists(MON):
                break
            time.sleep(0.5)

        while time.time() - start < DEADLINE_S:
            t = int(time.time() - start)
            try:
                mon.cmd(f"screendump {SHOT}")
            except Exception as exc:  # монитор ещё не готов / QEMU умер
                print(f"[{t}s] monitor: {exc}")
                if proc.poll() is not None:
                    result = "qemu-exited"
                    break
                time.sleep(5)
                continue

            parsed = read_ppm(SHOT)
            if not parsed:
                time.sleep(5)
                continue
            w, h, rgb = parsed
            ratio, pts, regions = frame_stats(w, h, rgb)
            last_frame = (w, h, rgb)
            print(f"[{t}s] frame {w}x{h} non-black={ratio:.2f} ctr={regions['ctr']:.2f} bot={regions['bot']:.2f} top={regions['top']:.2f} cols={regions['cols']}")
            sample_no += 1
            if w >= 800 and sample_no % 8 == 1:
                print(f"[{t}s] --- frame ascii ---")
                print(render_ascii(w, h, rgb))
                print(f"[{t}s] --- end ascii ---")
            if ratio >= NONBLACK_MIN:
                if menu_pts is None:
                    menu_pts = pts
                    print(f"[{t}s] bootloader screen detected")
                if t >= DESKTOP_MIN_T and menu_pts is not None:
                    diff = mean_diff(menu_pts, pts)
                    print(f"[{t}s] diff vs bootloader frame: {diff:.1f}")
                    if diff >= DIFF_MIN:
                        result = "desktop"
                        break
            # Тёмная тема может не набирать 20% нечёрных на исправной системе.
            # Подпись настоящего десктопа: разрешение >=800, сотни цветов и
            # активность по центру (диалог) или внизу (панель tint2).
            # Загрузчик (640x480) сюда не попадает; чёрный корень X без
            # сессии даёт cols<=20 при зонах 0.
            if w >= 800 and regions["cols"] >= 300 and (regions["ctr"] >= 0.35 or regions["bot"] >= 0.60):
                print(f"[{t}s] desktop zone signature: ctr={regions['ctr']:.2f} bot={regions['bot']:.2f} cols={regions['cols']}")
                result = "desktop"
                break
            if w == 720 and h == 400:
                text = read_text_screen(mon)
                if text and text != last_text:
                    last_text = text
                    print(f"[{t}s] --- VGA text screen ---")
                    print(text)
                    print(f"[{t}s] --- end text screen ---")
                if "Kernel panic" in text or "unpacking failed" in text:
                    print(f"[{t}s] fatal boot text detected, stopping early")
                    result = "panic"
                    break
                if "login:" in text:
                    if getty_since is None:
                        getty_since = t
                        print(f"[{t}s] getty login prompt detected")
                    elif t - getty_since > 120:
                        result = "getty"
                        print(f"[{t}s] still at getty after 120s, desktop did not start")
                        break
            if t > EARLY_DEADLINE_S and menu_pts is None and result == "timeout":
                # меню так и не появилось — загрузчик/ISO, скорее всего, сломаны;
                # но даём шанс долгой TCG-загрузке дойти хотя бы до меню
                pass
            time.sleep(10)
        # Финальный дамп текстового буфера: если X умер/завершился, VT может
        # снова показать текст getty или ошибки; в графике будет мусор.
        try:
            print("--- final VGA text screen attempt ---")
            print(read_text_screen(mon))
            print("--- end final text screen ---")
        except Exception:
            pass
    finally:
        try:
            mon.cmd("quit")
        except Exception:
            pass
        try:
            proc.wait(timeout=10)
        except Exception:
            proc.kill()

    if last_frame and last_frame[0] >= 800:
        try:
            print("--- final frame ascii ---")
            print(render_ascii(last_frame[0], last_frame[1], last_frame[2]))
            print("--- end final frame ascii ---")
        except Exception:
            pass

    if last_frame:
        w, h, rgb = last_frame
        try:
            write_png(OUT_PNG, w, h, rgb)
            print(f"screenshot saved: {OUT_PNG} ({w}x{h})")
        except Exception as exc:
            print(f"::warning::could not save screenshot png: {exc}")

    if result == "desktop":
        print("QEMU ISO boot PASSED: reached a desktop-like screen different from the bootloader menu")
        return 0
    if result == "getty":
        print("::error::QEMU ISO boot: kernel+initramfs+sysvinit OK (getty login prompt), but LXDM/Xorg desktop did not start")
    elif menu_pts is not None:
        print(f"::error::QEMU ISO boot: bootloader screen seen, but desktop-like screen not reached (result={result})")
    else:
        print(f"::error::QEMU ISO boot: no graphical bootloader screen seen (result={result})")
    return 1


if __name__ == "__main__":
    sys.exit(main())
