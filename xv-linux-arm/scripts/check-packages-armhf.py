#!/usr/bin/env python3
# XV Linux ARM: проверка, что все пакеты из списка существуют в Debian
# trixie для armhf. Скачивает Packages-индексы с зеркал Debian и ищет
# имена там (работает на хосте любой архитектуры, без эмуляции).
# Виртуальные пакеты (Provides:) учитываются отдельной таблицей ниже —
# она дополняется по мере находок из CI.
import gzip
import sys
import urllib.request
from pathlib import Path

BASE = "http://deb.debian.org/debian/dists/trixie"
SECBASE = "http://deb.debian.org/debian-security/dists/trixie-security/updates"
COMPONENTS = ["main", "contrib", "non-free-firmware"]

# Пакеты, отсутствующие как реальные имена в индексах armhf, но
# предоставляемые другими (Provides). Заполняется по логам CI.
VIRTUAL_OK = {
    # пример: "some-virtual": "real-provider",
}


def fetch_packages(base: str, comp: str) -> set[str]:
    url = f"{base}/{comp}/binary-armhf/Packages.gz"
    with urllib.request.urlopen(url, timeout=180) as r:
        data = gzip.decompress(r.read()).decode("utf-8", "replace")
    names = set()
    for line in data.splitlines():
        if line.startswith("Package: "):
            names.add(line[len("Package: "):].strip())
        elif line.startswith("Provides: "):
            for prov in line[len("Provides: "):].split(","):
                prov = prov.strip()
                if not prov:
                    continue
                # "name (= version)" -> name
                name = prov.split(" ")[0].strip()
                if name:
                    names.add(name)
    return names


def main() -> int:
    if len(sys.argv) < 2:
        print("usage: check-packages-armhf.py <package-list-file>", file=sys.stderr)
        return 2
    wanted = []
    for line in Path(sys.argv[1]).read_text().splitlines():
        line = line.strip()
        if line and not line.startswith("#") and not line.startswith("!"):
            wanted.append(line)
    avail: set[str] = set()
    for comp in COMPONENTS:
        avail |= fetch_packages(BASE, comp)
        print(f"index {comp}: cumulative {len(avail)} packages")
    try:
        avail |= fetch_packages(SECBASE, "main")
    except Exception as exc:  # security index is a bonus; names duplicate main
        print(f"warning: security index unavailable ({exc}), continuing with main indexes")
    missing = [p for p in wanted if p not in avail]
    print(f"checked {len(wanted)} packages for armhf")
    if missing:
        print(f"MISSING ({len(missing)}): {', '.join(missing)}")
        return 1
    print("all packages present in trixie armhf indexes")
    return 0


if __name__ == "__main__":
    sys.exit(main())
