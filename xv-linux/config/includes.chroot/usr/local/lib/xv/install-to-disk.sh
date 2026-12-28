#!/bin/bash
# XV Linux installer: копирует живую систему на выбранный диск.
#
# Что делает установщик:
#   1. Размечает диск (MBR): корень ext4 + опциональный swap-раздел.
#   2. Распаковывает live-образ (filesystem.squashfs) в корень.
#   3. Создаёт обычного пользователя (root остаётся закрыт, работаем через sudo).
#   4. Пишет fstab, hostname, часовой пояс и локаль.
#   5. Пересобирает initramfs и ставит загрузчик Syslinux/EXTLINUX в MBR.
#
# ВАЖНО: выбранный диск будет полностью стёрт. Установщик специально не умеет
# ставить систему рядом с Windows — для 128 МБ машины и диска в несколько ГБ
# простая схема "весь диск под XV" надёжнее и не требует ломать чужие разделы.
set -euo pipefail

TARGET=/mnt/xv-target
TITLE="XV Linux — Установка на диск"

die() {
	dialog --title "$TITLE" --msgbox "Ошибка: $1" 9 70 2>/dev/null || printf 'ERROR: %s\n' "$1" >&2
	exit 1
}

msgbox() {
	dialog --title "$TITLE" --msgbox "$1" 12 72
}

cleanup() {
	# Отмонтируем bind-монты и корень в обратном порядке, если они ещё смонтированы.
	for m in "$TARGET/dev/pts" "$TARGET/dev" "$TARGET/proc" "$TARGET/sys" "$TARGET"; do
		if mountpoint -q "$m" 2>/dev/null; then
			umount "$m" 2>/dev/null || umount -l "$m" 2>/dev/null || true
		fi
	done
}
trap cleanup EXIT

inputbox() {
	# $1 — текст вопроса, $2 — значение по умолчанию; stdout — ответ.
	dialog --stdout --title "$TITLE" --inputbox "$1" 11 68 "$2"
}

passwordbox() {
	dialog --stdout --insecure --title "$TITLE" --passwordbox "$1" 10 68 "" 2>/dev/null
}

[ "$(id -u)" -eq 0 ] || die "Установщик нужно запускать от root (меню XV уже делает это через sudo)."

# Устанавливать можно только с живого носителя: в установленной системе squashfs-а нет.
session_type=$(cat /etc/xv/session-type 2>/dev/null || echo "")
if [ "$session_type" != "live" ]; then
	die "Этот установщик работает только в живой (Live) сессии XV Linux. Вставьте ISO/USB с XV Linux, загрузитесь с него и запустите установку оттуда."
fi

for cmd in dialog parted lsblk unsquashfs mkfs.ext4 mkswap blkid blockdev; do
	command -v "$cmd" >/dev/null 2>&1 || die "В живой системе не хватает команды $cmd. Должна помочь переустановка образа."
done

mkdir -p "$TARGET"

# ---------------------------------------------------------------- какой диск?
medium=""
for cand in /lib/live/mount/medium /run/live/medium; do
	if [ -d "$cand" ]; then
		medium="$cand"
		break
	fi
done
[ -n "$medium" ] || die "Не нашёл смонтированный Live-носитель. Установщик запускают из живой сессии XV Linux."

squashfs=""
for cand in "$medium/live/filesystem.squashfs" "$medium/filesystem.squashfs"; do
	if [ -f "$cand" ]; then
		squashfs="$cand"
		break
	fi
done
if [ -z "$squashfs" ]; then
	squashfs=$(find "$medium" -maxdepth 3 -name 'filesystem.squashfs' -type f 2>/dev/null | head -n 1)
fi
[ -n "$squashfs" ] && [ -f "$squashfs" ] || die "На Live-носителе нет filesystem.squashfs — образ повреждён или выбран не тот носитель."

live_disk=""
live_source=$(findmnt -n -o SOURCE --target "$medium" 2>/dev/null || true)
if [ -n "$live_source" ]; then
	src_base=$(basename "$live_source")
	parent=$(lsblk -no PKNAME "/dev/$src_base" 2>/dev/null | head -n 1 || true)
	if [ -n "${parent:-}" ]; then
		live_disk="/dev/$parent"
	elif [ "$live_source" = "/dev/sr0" ] || [ "$live_source" = "/dev/sr1" ]; then
		live_disk="$live_source"
	fi
fi

disk_entries=()
while IFS= read -r line; do
	# shellcheck disable=SC2086
	set -- $line
	[ "${3:-}" = "disk" ] || continue
	model="${4:-}"
	[ -n "$model" ] || model="${5:-}"
	disk_entries+=("/dev/$1" "$1  $2  $model")
done < <(lsblk -dn -o NAME,SIZE,TYPE,MODEL 2>/dev/null)

[ "${#disk_entries[@]}" -ge 2 ] || die "Не нашёл ни одного жёсткого диска или USB-накопителя, пригодного для установки."

DISK=$(dialog --stdout --title "$TITLE" --menu \
	"Выберите диск для установки. ВСЕ ДАННЫЕ на нём будут удалены!" 14 76 6 "${disk_entries[@]}") \
	|| die "Выбор диска отменён."

case "$DISK" in
	/dev/*) : ;;
	*) die "Выбран некорректный диск: $DISK" ;;
esac

if [ -n "$live_disk" ] && [ "$DISK" = "$live_disk" ]; then
	die "Нельзя ставить систему на тот же диск, с которого загрузилась Live-сессия ($DISK). Выберите другой диск или отключите Live-носитель после загрузки на USB."
fi

# Диск не должен быть смонтирован кем-то ещё (кроме самой Live-сессии, уже отсечённой выше).
mounted_here=$(findmnt -rn -o SOURCE 2>/dev/null | while IFS= read -r src; do
	case "$src" in
		"$DISK"*) printf '%s\n' "$src" ;;
	esac
done | head -n 1)
[ -z "$mounted_here" ] || die "Часть диска $DISK сейчас смонтирована ($mounted_here). Размонтируйте всё на нём (закрыть Файлы/диски) и запустите установку снова."

disk_bytes=$(blockdev --getsize64 "$DISK" 2>/dev/null || echo 0)
min_bytes=$((4 * 1024 * 1024 * 1024))
[ "$disk_bytes" -ge "$min_bytes" ] || die "Диск $DISK меньше 4 ГБ. Для XV Linux нужно минимум 4 ГБ, лучше 8 ГБ и больше."

# ---------------------------------------------------------------- параметры
swap_choice=$(dialog --stdout --title "$TITLE" --menu \
	"Размер swap-раздела. На 128 МБ RAM swap — обязательная страховка; zram при этом работает всё равно." 13 72 4 \
	512 "512 МБ (рекомендуется)" \
	256 "256 МБ" \
	1024 "1024 МБ (если диск большой)" \
	0 "Без swap-раздела") || die "Установка отменена."
case "$swap_choice" in
	0|256|512|1024) SWAP_MB=$swap_choice ;;
	*) die "Некорректный размер swap: $swap_choice" ;;
esac

USERNAME=""
while :; do
	USERNAME=$(inputbox "Имя пользователя для новой системы (латиница, строчные буквы, цифры, '-', '_'):" "xvuser") \
		|| die "Установка отменена."
	if printf '%s' "$USERNAME" | grep -Eq '^[a-z_][a-z0-9_-]{0,31}$'; then
		break
	fi
	dialog --title "$TITLE" --msgbox "Некорректное имя пользователя. Разрешены строчные латинские буквы, цифры, '-' и '_', начинать с буквы или '_'." 10 70
done

REALNAME=$(inputbox "Полное имя пользователя (для экрана входа, можно по-русски):" "$USERNAME") || die "Установка отменена."
[ -n "$REALNAME" ] || REALNAME="$USERNAME"

PASS1=$(passwordbox "Пароль пользователя $USERNAME:") || die "Установка отменена."
PASS2=$(passwordbox "Повторите пароль:") || die "Установка отменена."
[ -n "$PASS1" ] || die "Пустой пароль запрещён (иначе sudo и вход в систему небезопасны)."
[ "$PASS1" = "$PASS2" ] || die "Пароли не совпадают."
unset PASS2

HOSTNAME_XV=""
while :; do
	HOSTNAME_XV=$(inputbox "Имя компьютера (hostname):" "xv-pc") || die "Установка отменена."
	if printf '%s' "$HOSTNAME_XV" | grep -Eq '^[a-z0-9]([a-z0-9-]*[a-z0-9])?$'; then
		break
	fi
	dialog --title "$TITLE" --msgbox "Некорректный hostname. Только строчные буквы, цифры и дефис, без пробелов." 9 70
done

TZNAME=$(inputbox "Часовой пояс (формат Europe/Samara, Europe/Moscow, Asia/Yekaterinburg...):" "Europe/Samara") \
	|| die "Установка отменена."
[ -f "/usr/share/zoneinfo/$TZNAME" ] || die "Не знаю такой часовой пояс: $TZNAME. Пример правильного формата: Europe/Samara"

locale_choice=$(dialog --stdout --title "$TITLE" --menu \
	"Основной язык системы (вторая раскладка клавиатуры RU/US сохраняется в обоих случаях):" 12 72 2 \
	ru "Русский (ru_RU.UTF-8)" \
	en "English (en_US.UTF-8)") || die "Установка отменена."
case "$locale_choice" in
	ru|en) LOCALE_CHOICE=$locale_choice ;;
	*) die "Некорректный язык: $locale_choice" ;;
esac

disk_label=$(lsblk -dn -o NAME,SIZE,MODEL "$DISK" 2>/dev/null | head -n 1)
if ! dialog --title "$TITLE" --yesno \
	"ВСЕ ДАННЫЕ на диске будут безвозвратно удалены!

Диск:      $DISK  ($disk_label)
Swap:      ${SWAP_MB} МБ
Пользователь: $USERNAME ($REALNAME)
Hostname:  $HOSTNAME_XV
Часовой пояс: $TZNAME
Язык:      $LOCALE_CHOICE

Продолжить установку?" 17 74; then
	die "Установка отменена пользователем. Ничего не изменено."
fi

# ---------------------------------------------------------------- разметка
partpath() {
	# $1 — диск, $2 — номер раздела; учитывает nvme/mmcblk (p1, p2).
	case "$1" in
		*nvme*|*mmcblk*|*loop*) printf '%sp%s' "$1" "$2" ;;
		*) printf '%s%s' "$1" "$2" ;;
	esac
}
P1=$(partpath "$DISK" 1)
P2=$(partpath "$DISK" 2)

swap_text="без swap-раздела"
if [ "$SWAP_MB" -gt 0 ]; then swap_text="swap ${SWAP_MB} МБ"; fi
msgbox "Размечаю диск $DISK (MBR): корень ext4, $swap_text. Следующий экран покажет ход копирования."

parted -s "$DISK" mklabel msdos
if [ "$SWAP_MB" -gt 0 ]; then
	disk_mib=$((disk_bytes / 1024 / 1024))
	root_end_mib=$((disk_mib - SWAP_MB))
	[ "$root_end_mib" -gt 2048 ] || die "После вычета swap на корневой раздел остаётся слишком мало места."
	parted -s "$DISK" \
		mkpart primary ext4 1MiB "${root_end_mib}MiB" \
		mkpart primary linux-swap "${root_end_mib}MiB" 100%
else
	parted -s "$DISK" mkpart primary ext4 1MiB 100%
	P2=""
fi
parted -s "$DISK" set 1 boot on

partprobe "$DISK" 2>/dev/null || true
udevadm settle 2>/dev/null || true
sleep 1

[ -b "$P1" ] || die "Не появился первый раздел $P1 после разметки."
if [ -n "$P2" ] && [ ! -b "$P2" ]; then
	udevadm settle 2>/dev/null || true
	sleep 1
	[ -b "$P2" ] || die "Не появился раздел swap $P2 после разметки."
fi

mkfs.ext4 -q -F -L XVROOT "$P1"
if [ -n "$P2" ]; then
	mkswap -L XVSWAP "$P2" >/dev/null
fi

ROOT_UUID=$(blkid -s UUID -o value "$P1")
SWAP_UUID=""
[ -n "$P2" ] && SWAP_UUID=$(blkid -s UUID -o value "$P2")

mount -t ext4 "$P1" "$TARGET"

msgbox "Копирую систему на $P1. Это самый долгий шаг: распаковка Live-образа (~1 ГБ на носителе, ~2.5 ГБ на диске) может занять несколько минут на старом железе."

printf '\nXV Linux installer: распаковываю %s -> %s\n' "$squashfs" "$TARGET"
unsquashfs -f -d "$TARGET" "$squashfs"

# Bind-монты для работы chroot.
mount --bind /proc "$TARGET/proc"
mount --bind /sys "$TARGET/sys"
mount --rbind /dev "$TARGET/dev"
mount --bind /dev/pts "$TARGET/dev/pts" 2>/dev/null || true
if [ -f /etc/resolv.conf ]; then
	cp -L /etc/resolv.conf "$TARGET/etc/resolv.conf" 2>/dev/null || true
fi

# ---------------------------------------------------------------- базовая конфигурация
printf 'UUID=%s  /  ext4  defaults,errors=remount-ro  0 1\n' "$ROOT_UUID" > "$TARGET/etc/fstab"
if [ -n "$P2" ] && [ -n "$SWAP_UUID" ]; then
	printf 'UUID=%s  none  swap  sw,pri=10  0 0\n' "$SWAP_UUID" >> "$TARGET/etc/fstab"
fi
printf 'tmpfs  /tmp  tmpfs  mode=1777,nosuid,nodev,size=64M  0 0\n' >> "$TARGET/etc/fstab"

printf '%s\n' "$HOSTNAME_XV" > "$TARGET/etc/hostname"
ln -sf "/usr/share/zoneinfo/$TZNAME" "$TARGET/etc/localtime"
printf '%s\n' "$TZNAME" > "$TARGET/etc/timezone"

if [ "$LOCALE_CHOICE" = "ru" ]; then
	cat > "$TARGET/etc/default/locale" <<'EOF'
LANG=ru_RU.UTF-8
LANGUAGE=ru:ru_RU:en
LC_ALL=ru_RU.UTF-8
EOF
else
	cat > "$TARGET/etc/default/locale" <<'EOF'
LANG=en_US.UTF-8
LANGUAGE=en_US:en
LC_ALL=en_US.UTF-8
EOF
fi

cat > "$TARGET/etc/default/keyboard" <<'EOF'
XKBMODEL="pc105"
XKBLAYOUT="us,ru"
XKBVARIANT=""
XKBOPTIONS="grp:alt_shift_toggle"
BACKSPACE="guess"
EOF

# Убираем следы живой сессии, чтобы установленная система не притворялась Live-носителем.
printf 'installed\n' > "$TARGET/etc/xv/session-type"
rm -rf "$TARGET/lib/live" "$TARGET/usr/lib/live" "$TARGET/etc/live" \
       "$TARGET/run/live" "$TARGET/home/live" 2>/dev/null || true
rm -f "$TARGET/etc/sudoers.d/live"* 2>/dev/null || true
# Автологин был только у живой сессии: установленной системе он не нужен и небезопасен.
sed -i '/^autologin=/d' "$TARGET/etc/lxdm/lxdm.conf" 2>/dev/null || true
# tty7-автологин живой сессии на установленной системе не нужен: вход — через greeter LXDM.
sed -i '/^7:2345:respawn:.*autologin/d' "$TARGET/etc/inittab" 2>/dev/null || true
# В живой сессии lxdm отключён (X стартует через agetty+xinit); для greeter включаем обратно.
chroot "$TARGET" update-rc.d lxdm defaults >/dev/null 2>&1 || true
: > "$TARGET/etc/machine-id"

# ---------------------------------------------------------------- пользователь
chroot "$TARGET" groupadd -f shutdown

# shellcheck disable=SC2086
chroot "$TARGET" useradd -m -c "$REALNAME" -G sudo,audio,video,plugdev,dialout,netdev,shutdown "$USERNAME"

# Пароль передаём в chroot отдельным аргументом, чтобы он не светился в командной строке ps.
chroot "$TARGET" sh -c 'printf "%s:%s\n" "$1" "$2" | chpasswd' sh "$USERNAME" "$PASS1"
unset PASS1
chroot "$TARGET" sh -c 'passwd -l root >/dev/null 2>&1 || usermod -p "!" root' sh || true

# В установленной системе welcome-окно должно показаться один раз в новом домашнем каталоге.
rm -f "$TARGET/home/$USERNAME/.config/xv/welcomed"

# ---------------------------------------------------------------- локали и initramfs
chroot "$TARGET" sh -c '
	if [ "$1" = "ru" ]; then
		locale-gen ru_RU.UTF-8 en_US.UTF-8 >/dev/null 2>&1 || true
	else
		locale-gen en_US.UTF-8 ru_RU.UTF-8 >/dev/null 2>&1 || true
	fi
' sh "$LOCALE_CHOICE"

msgbox "Пересобираю initramfs для установленной системы и ставлю загрузчик. Не выключайте машину."

chroot "$TARGET" sh -c '
	printf "MODULES=most\nCOMPRESS=zstd\n" > /etc/initramfs-tools/conf.d/xv
	update-initramfs -u -k all
' || die "Не удалось пересобрать initramfs (update-initramfs). Установка прервана до записи загрузчика; раздел с корнем можно посмотреть в GParted."

# ---------------------------------------------------------------- загрузчик Syslinux
mkdir -p "$TARGET/boot/syslinux"

extlinux_bin=""
for cand in "$TARGET/usr/bin/extlinux" "$TARGET/bin/extlinux" "$(command -v extlinux || true)"; do
	if [ -n "$cand" ] && [ -x "$cand" ]; then
		extlinux_bin="$cand"
		break
	fi
done
[ -n "$extlinux_bin" ] || die "Не нашёл extlinux для установки загрузчика."

if [ "$extlinux_bin" = "$TARGET/usr/bin/extlinux" ] || [ "$extlinux_bin" = "$TARGET/bin/extlinux" ]; then
	chroot "$TARGET" extlinux --install /boot/syslinux
else
	"$extlinux_bin" --install "$TARGET/boot/syslinux"
fi

mbr_bin=""
for cand in \
	"$TARGET/usr/lib/syslinux/mbr/mbr.bin" \
	"$TARGET/usr/share/syslinux/mbr.bin" \
	"$TARGET/usr/lib/syslinux/mbr.bin" \
	/usr/share/syslinux/mbr.bin \
	/usr/lib/syslinux/mbr.bin; do
	if [ -f "$cand" ]; then
		mbr_bin="$cand"
		break
	fi
done
[ -n "$mbr_bin" ] || die "Не нашёл MBR-запись Syslinux (mbr.bin), чтобы записать её в $DISK."
dd if="$mbr_bin" of="$DISK" bs=440 count=1 conv=notrunc status=none

KERNEL_FILE=$(basename "$(ls "$TARGET/boot/vmlinuz-"* 2>/dev/null | sort -V | tail -n 1)")
INITRD_FILE=$(basename "$(ls "$TARGET/boot/initrd.img-"* 2>/dev/null | sort -V | tail -n 1)")
[ -n "$KERNEL_FILE" ] && [ -n "$INITRD_FILE" ] || die "После распаковки не нашёл ядро/initrd в /boot — образ повреждён."
RESUME_LINE=""
[ -n "$SWAP_UUID" ] && RESUME_LINE="resume=UUID=$SWAP_UUID"
cat > "$TARGET/boot/syslinux/syslinux.cfg" <<EOF
DEFAULT xv
PROMPT 0
TIMEOUT 50
MENU TITLE XV Linux 1.0

LABEL xv
  MENU LABEL XV Linux
  LINUX /boot/$KERNEL_FILE
  APPEND root=UUID=$ROOT_UUID ro quiet $RESUME_LINE
  INITRD /boot/$INITRD_FILE
EOF

sync

# Размонтируем в обратном порядке (trap cleanup подстрахует при выходе).
umount "$TARGET/dev/pts" 2>/dev/null || true
umount "$TARGET/dev" 2>/dev/null || true
umount "$TARGET/proc" 2>/dev/null || true
umount "$TARGET/sys" 2>/dev/null || true
umount "$TARGET" 2>/dev/null || true
trap - EXIT

dialog --title "$TITLE" --msgbox \
"XV Linux установлена на $DISK.

Пользователь: $USERNAME
Hostname: $HOSTNAME_XV

 root-учётная запись закрыта: вся администрация — через sudo вашим паролем.
 Первый вход встретит окно приветствия XV Linux.

Флешку/Live-диск можно извлечь после перезагрузки." 16 72

if dialog --title "$TITLE" --yesno "Перезагрузить компьютер сейчас?" 7 50; then
	printf '\nXV Linux installer: перезагрузка...\n'
	sync
	shutdown -r now || reboot || true
fi

exit 0
