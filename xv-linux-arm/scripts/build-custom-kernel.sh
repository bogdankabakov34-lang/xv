#!/bin/bash
# XV Linux ARM (RTD1195): собирает СВОЁ ядро multi_v7 с CONFIG_ARCH_REALTEK=y.
#
# Зачем: ни в Debian bookworm (6.1), ни в trixie (6.12) ядро armmp не включает
# платформу Realtek — DTB плат rtd1195-* в пакете просто нет, загрузиться
# на RTD1195 нечем. Проверено сборкой (чекер падает на отсутствии
# rtd1195-mele-x1000.dtb при 898 прочих DTB).
#
# Что делает:
#   1) качает штатный linux-image-armmp из trixie (armhf) во временный apt-state,
#      берёт из него точную версию (KERNELRELEASE/PKGVER) и готовый .config;
#   2) качает апстрим-тарбол того же апстрим-номера с kernel.org;
#   3) включает ARCH_REALTEK, отключает подпись модулей/BTF/WERROR под кросс;
#   4) собирает zImage+DTB+модули и пакует .deb вручную (control/postinst — от оригинала)
#      с ТЕМИ ЖЕ Package/Version/KERNELRELEASE, что у Debian
#      (+deb13-armmp и т.п.), Architecture=armhf;
#   5) кладёт .deb в config/includes.chroot/tmp/ — хук 0060 переустанавливает его
#      поверх зеркального пакета той же версии (dpkg reinstall), поэтому lb_binary
#      копирует именно наши vmlinuz/initrd/DTB. (В config/packages.chroot/ нельзя:
#      live-build строит для локальных .deb подписанный репозиторий и падает на GPG.)
#
# Использование:  scripts/build-custom-kernel.sh [--force]
# Пересборка пропускается, если .deb уже лежит в config/includes.chroot/tmp/.
# Нужны: gcc-arm-linux-gnueabihf (на не-armhf хосте), bc flex bison libssl-dev
#        dpkg-dev wget xz-utils. На нативном armhf-хосте кросс не нужен.
set -euo pipefail

cd "$(dirname "$0")/.."
REPO_DIR="$(pwd)"

OUTDIR="config/includes.chroot/tmp"
FORCE=0
[ "${1:-}" = "--force" ] && FORCE=1

existing=$(ls "$OUTDIR"/linux-image-*_armhf.deb 2>/dev/null | head -n 1 || true)
if [ -n "$existing" ] && [ "$FORCE" != 1 ]; then
	echo "Custom kernel .deb already present: $existing (use --force to rebuild)"
	exit 0
fi

# --- инструменты ------------------------------------------------------------
need=""
for c in wget xz tar dpkg-deb make bc flex bison depmod; do
	command -v "$c" >/dev/null 2>&1 || need="$need $c"
done
HOST_ARCH=$(dpkg --print-architecture 2>/dev/null || echo unknown)
if [ "$HOST_ARCH" != "armhf" ]; then
	command -v arm-linux-gnueabihf-gcc >/dev/null 2>&1 || need="$need arm-linux-gnueabihf-gcc"
fi
if [ -n "$need" ]; then
	cat >&2 <<EOF
Не хватает инструментов сборки ядра:$need

sudo apt install gcc-arm-linux-gnueabihf bc flex bison libssl-dev kmod wget xz-utils
EOF
	exit 1
fi
CROSS_COMPILE=""
[ "$HOST_ARCH" != "armhf" ] && CROSS_COMPILE="arm-linux-gnueabihf-"

WORK="${XV_KERNEL_WORK:-/tmp/xv-custom-kernel}"
mkdir -p "$WORK" "$OUTDIR"
cd "$WORK"

# --- 1) штатный .deb Debian trixie armhf -> версия + .config ----------------
APTOPT="-o Dir::State=$WORK/apt-state -o Dir::Cache=$WORK/apt-cache -o Dir::Etc::sourcelist=$WORK/sources.list -o Dir::Etc::sourceparts=- -o APT::Architecture=armhf"
mkdir -p "$WORK/apt-state/lists/partial" "$WORK/apt-cache/archives/partial"
# [trusted=yes]: во временном apt-state нет keyring Debian (хост — Ubuntu/CI);
# репозиторий только для скачивания версии/.config/.deb, ходим по https.
printf 'deb [trusted=yes] https://deb.debian.org/debian trixie main contrib non-free-firmware\ndeb [trusted=yes] https://deb.debian.org/debian-security trixie-security main contrib non-free-firmware\n' > "$WORK/sources.list"
apt-get $APTOPT update -qq
# Мета-пакет linux-image-armmp зависит от версионного linux-image-<KREL> — качаем именно его.
apt-get $APTOPT download linux-image-armmp
metadeb=$(ls linux-image-armmp_*_armhf.deb 2>/dev/null | head -n 1 || true)
[ -n "$metadeb" ] && [ -f "$metadeb" ] || { echo "ERROR: не удалось скачать мета-пакет linux-image-armmp" >&2; exit 1; }
versioned=$(dpkg-deb -f "$metadeb" Depends | sed -n 's/^\([a-z0-9][a-z0-9.+-]*\) .*/\1/p' | head -n 1)
[ -n "$versioned" ] || { echo "ERROR: в $metadeb нет зависимости вида linux-image-..." >&2; dpkg-deb -f "$metadeb" Depends >&2; exit 1; }
echo "linux-image-armmp depends on: $versioned"
apt-get $APTOPT download "$versioned"
debfile=$(ls ${versioned}_*_armhf.deb 2>/dev/null | head -n 1 || true)
[ -n "$debfile" ] && [ -f "$debfile" ] || { echo "ERROR: не удалось скачать $versioned из trixie" >&2; exit 1; }

fname=$(basename "$debfile")
KREL=${fname#linux-image-}; KREL=${KREL%%_*}              # 6.12.41+deb13-armmp
PKGVER=${fname#*_}; PKGVER=${PKGVER%%_*}                   # 6.12.41-1
UPSTREAM=${KREL%%+*}                                       # 6.12.41
LOCALVER=${KREL#"$UPSTREAM"}                               # +deb13-armmp
echo "Debian kernel: KERNELRELEASE=$KREL PKGVER=$PKGVER upstream=$UPSTREAM localver=$LOCALVER"

dpkg-deb --fsys-tarfile "$debfile" | tar -x ./boot/config-"$KREL" -O > .config-base 2>/dev/null \
	|| dpkg-deb --fsys-tarfile "$debfile" | tar -tf - | grep "config-$KREL" >&2
[ -s .config-base ] || { echo "ERROR: /boot/config-$KREL не найден в $debfile" >&2; exit 1; }

# --- 2) апстрим-исходник той же версии --------------------------------------
SRC="linux-$UPSTREAM"
if [ ! -d "$SRC" ]; then
	tarball="$SRC.tar.xz"
	if [ ! -f "$tarball" ]; then
		wget -q "https://cdn.kernel.org/pub/linux/kernel/v6.x/$tarball" \
			|| wget -q "https://mirrors.edge.kernel.org/pub/linux/kernel/v6.x/$tarball" \
			|| { echo "ERROR: не удалось скачать $tarball с kernel.org" >&2; exit 1; }
	fi
	tar -xf "$tarball"
fi
cd "$SRC"

# --- 3) конфиг: Debian base + Realtek ---------------------------------------
cp "$WORK/.config-base" .config
scripts/config --enable ARCH_REALTEK \
	--disable MODULE_SIG --disable DEBUG_INFO_BTF --disable WERROR \
	--set-str LOCALVERSION "$LOCALVER" \
	--set-str SYSTEM_TRUSTED_KEYS "" --set-str SYSTEM_REVOCATION_KEYS ""
make ARCH=arm ${CROSS_COMPILE:+CROSS_COMPILE=$CROSS_COMPILE} olddefconfig
grep -q '^CONFIG_ARCH_REALTEK=y' .config || { echo "ERROR: CONFIG_ARCH_REALTEK не включился" >&2; exit 1; }
echo "CONFIG_ARCH_REALTEK=y OK"

# --- 4) сборка ядра и ручная упаковка .deb ----------------------------------
# bindeb-pkg в 6.12 требует libssl-dev:armhf + debhelper-compat на хосте сборки
# (dpkg-checkbuilddeps) — обходим: собираем обычным make и пакуем .deb сами,
# переиспользуя control и postinst от штатного .deb той же версии (версия
# KERNELRELEASE совпадает байт-в-байт, postinst генерический).
# LOCALVERSION только из .config (scripts/config выше): и .config, и аргумент make — kbuild сложит оба.
MAKE_ARGS="ARCH=arm"
[ -n "$CROSS_COMPILE" ] && MAKE_ARGS="$MAKE_ARGS CROSS_COMPILE=$CROSS_COMPILE"
echo "Building kernel zImage+dtbs+modules (15-40 minutes on CI)..."
make -j"$(nproc)" $MAKE_ARGS zImage dtbs modules
REL=$(make -s $MAKE_ARGS kernelrelease)
[ "$REL" = "$KREL" ] || { echo "ERROR: kernelrelease=$REL, expected $KREL (LOCALVERSION=$LOCALVER)" >&2; exit 1; }
grep -q '^CONFIG_ARCH_REALTEK=y' .config || { echo "ERROR: ARCH_REALTEK lost during build" >&2; exit 1; }

STAGE="$WORK/kernel-stage"
rm -rf "$STAGE"
mkdir -p "$STAGE/boot" "$STAGE/usr/lib/linux-image-$KREL/dtb-$KREL"
make -j"$(nproc)" $MAKE_ARGS modules_install INSTALL_MOD_PATH="$STAGE"
cp arch/arm/boot/zImage "$STAGE/boot/vmlinuz-$KREL"
cp .config "$STAGE/boot/config-$KREL"
cp System.map "$STAGE/boot/System.map-$KREL"
[ -f "$STAGE/boot/vmlinuz-$KREL" ] && [ -f "$STAGE/boot/System.map-$KREL" ] || { echo "ERROR: kernel boot files not staged" >&2; exit 1; }
(cd arch/arm/boot/dts && find . -name '*.dtb' -exec cp --parents {} "$STAGE/usr/lib/linux-image-$KREL/dtb-$KREL/" \;)
find "$STAGE/usr/lib/linux-image-$KREL/dtb-$KREL" -name 'rtd1195*.dtb' | grep -q . || { echo "ERROR: no rtd1195 dtb produced by dtbs build" >&2; exit 1; }
echo "RTD1195 DTBs built:"; find "$STAGE/usr/lib/linux-image-$KREL/dtb-$KREL" -name 'rtd1195*.dtb'

# control + maintainer scripts от оригинала Debian
dpkg-deb -e "$WORK/$debfile" "$STAGE/DEBIAN"
dpkg-deb -f "$WORK/$debfile" Package Version Architecture Maintainer Depends Description > "$STAGE/DEBIAN/control"
rm -f "$STAGE/DEBIAN/md5sums" "$STAGE/DEBIAN/conffiles"
chmod 755 "$STAGE/DEBIAN/postinst" "$STAGE/DEBIAN/prerm" "$STAGE/DEBIAN/postrm" 2>/dev/null || true
SIZE_KB=$(du -sk "$STAGE" | cut -f1)
grep -q '^Installed-Size:' "$STAGE/DEBIAN/control" || echo "Installed-Size: $SIZE_KB" >> "$STAGE/DEBIAN/control"
sed -i "s/^Installed-Size:.*/Installed-Size: $SIZE_KB/" "$STAGE/DEBIAN/control"

built="$WORK/${versioned}_${PKGVER}_armhf.deb"
rm -f "$built"
dpkg-deb --build --root-owner-group "$STAGE" "$built"
echo "Built custom kernel package: $built"

# --- 5) в includes.chroot для хука 0060 --------------------------------------------------
cp "$built" "$REPO_DIR/$OUTDIR/"
echo "Custom RTD1195 kernel .deb: $OUTDIR/$(basename "$built")"
dpkg-deb -f "$REPO_DIR/$OUTDIR/$(basename "$built")" Package Version Architecture || true
