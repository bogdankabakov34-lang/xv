#!/bin/bash
# XV Linux ARM: сборка в одну команду: live-build (tar) -> проверка содержимого
# -> SD-образ для ТВ-приставки. Нужен root (live-build собирает chroot).
# Использование:  sudo ./scripts/build-sd.sh     (или: make sd)
set -euo pipefail

cd "$(dirname "$0")/.."

if [ "$(id -u)" -ne 0 ]; then
	echo "Нужны права root (live-build собирает chroot и монтирует образы). Перезапускаю через sudo..."
	exec sudo "$0" "$@"
fi

missing=""
for cmd in lb unsquashfs mcopy mmd mkfs.vfat mkfs.ext4 sfdisk xz; do
	command -v "$cmd" >/dev/null 2>&1 || missing="$missing $cmd"
done
if [ -n "$missing" ]; then
	cat >&2 <<EOF
Не хватает инструментов сборки:$missing

На Debian/Ubuntu они ставятся так:
  sudo apt update
  sudo apt install live-build squashfs-tools dosfstools mtools util-linux e2fsprogs xz-utils python3
EOF
	exit 1
fi

if [ "$(dpkg --print-architecture 2>/dev/null || echo unknown)" != "armhf" ] && [ ! -x /usr/bin/qemu-arm-static ]; then
	echo "WARNING: нет /usr/bin/qemu-arm-static — кросс-сборка armhf не пройдёт (live-build пропустит bootstrap). Поставьте: sudo apt install qemu-user-static binfmt-support" >&2
fi

if ! python3 scripts/verify.py; then
	echo "Статическая проверка не пройдена. Сначала почините конфиг (см. выше)." >&2
	exit 1
fi

# Чистый старт: убрать следы прошлой сборки.
./auto/clean >/dev/null 2>&1 || true
rm -f binary.tar binary.tar.* live-image-* xv-linux-rtd1195-armhf.img xv-linux-rtd1195-armhf.img.sha256 2>/dev/null || true
rm -rf binary

# Своё ядро с CONFIG_ARCH_REALTEK: без него в образе нет DTB для RTD1195
# (в Debian armmp платформа Realtek выключена в конфиге). Собирается один раз
# в config/includes.chroot/tmp/*.deb (ставит хук 0060); XV_SKIP_CUSTOM_KERNEL=1 — пропустить (пропадёт DTB).
if [ "${XV_SKIP_CUSTOM_KERNEL:-0}" != "1" ] && ! ls config/includes.chroot/tmp/linux-image-*_armhf.deb >/dev/null 2>&1; then
	echo "Собираю custom kernel (multi_v7 + ARCH_REALTEK) — это 15-40 минут..."
	./scripts/build-custom-kernel.sh
fi

echo "Собираю XV Linux ARM для RTD1195 (live-build, armhf)... Это займёт 15-40 минут."
./auto/config
# Стадия bootstrap отдельно: debootstrap ставит systemd-sysv как init по умолчанию,
# а установка sysvinit-core в trixie с ним мертво блокируется в apt solver 3.0
# (цикл sysvinit-core <-> systemd-sysv через sysv-rc/initscripts).
# Вычищаем systemd из chroot до install-packages; lb build пропускает готовую стадию.
lb bootstrap
if [ -f chroot/var/lib/dpkg/status ]; then
	echo "Purging systemd-sysv/systemd from bootstrap chroot (target init is sysvinit)..."
	chroot chroot /usr/bin/apt-get update || true
	chroot chroot /usr/bin/apt-get purge -y --allow-remove-essential systemd-sysv systemd || echo "WARNING: systemd purge in bootstrap chroot failed; package install may deadlock" >&2
	chroot chroot /usr/bin/dpkg -l systemd-sysv systemd sysvinit-core 2>/dev/null | tail -n 4 || true
	# apt в chroot должен переживать ротацию ключей репозиториев (иначе
	# lb_chroot_archives падает на "env: gpg: No such file"): gnupg+свежий
	# keyring в bootstrap и сниппет AllowInsecure на время сборки
	# (хук 0500 его удаляет из финального образа).
	chroot chroot /usr/bin/apt-get install -y --no-install-recommends gnupg debian-archive-keyring || true
	mkdir -p chroot/etc/apt/apt.conf.d
	printf 'Acquire::AllowInsecureRepositories "true";\nAcquire::AllowDowngradeToInsecureRepositories "true";\n' > chroot/etc/apt/apt.conf.d/99-xv-build-insecure
	# lb_bootstrap_cache restore при старте lb build откатывает chroot из кэша,
	# сделанного в конце lb bootstrap (ДО purge) — кэш сносим, чтобы не откатило.
	echo "Bootstrap cache contents before cleanup:"; ls -la cache .build 2>/dev/null | head -n 40 || true
	rm -rf cache/bootstrap
	cp -a chroot cache/bootstrap
	rm -f .build/bootstrap_cache.restore .build/bootstrap_cache.save 2>/dev/null || true
fi
./auto/build

# noble lb_binary_tar называет выход то binary.tar.xz, то binary-tar.tar.xz —
# ищем по обоим шаблонам, последним fallback'ом — любой *tar.tar.* рядом.
tarball=$(ls -t binary.tar binary.tar.gz binary.tar.xz binary.tar.bz2 binary-tar.tar.xz binary-tar.tar.gz binary-tar.tar.bz2 2>/dev/null | head -n 1 || true)
if [ -z "$tarball" ] || [ ! -f "$tarball" ]; then
	tarball=$(find . -maxdepth 2 \( -name 'binary*.tar*' -o -name '*tar.tar.*' \) 2>/dev/null | head -n 1 || true)
fi
if [ -z "$tarball" ] || [ ! -f "$tarball" ]; then
	echo "ERROR: binary.tar не найден после сборки." >&2
	find . -maxdepth 3 -name '*.tar*' 2>/dev/null | head -20 >&2
	exit 1
fi
echo "Распаковываю $tarball ..."
mkdir -p binary
tar -xf "$tarball" -C .

if ! scripts/check-iso-contents.sh binary; then
	echo "ERROR: проверка содержимого образа не пройдена (см. строки ::error:: выше)." >&2
	exit 1
fi

echo "Собираю SD-образ..."
scripts/make-sd-image.sh xv-linux-rtd1195-armhf.img

echo
echo "=========================================================="
echo "Готово: xv-linux-rtd1195-armhf.img"
ls -lh xv-linux-rtd1195-armhf.img xv-linux-rtd1195-armhf.img.sha256
echo "Запись на карту:  dd if=xv-linux-rtd1195-armhf.img of=/dev/SD bs=4M status=progress"
echo "Проверка в QEMU (arm, virt):  make qemu-arm"
echo "=========================================================="
