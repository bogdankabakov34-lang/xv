#!/bin/sh
# XV Linux: отчёт "кто съел память" для машины на 128 МБ.
# Запускается из меню в терминале; в конце ждёт нажатия Enter, чтобы успеть прочитать.
set -u

section() {
	printf '\n================ %s ================\n' "$1"
}

section "Система"
printf 'XV Linux: '; . /etc/os-release 2>/dev/null; echo "${PRETTY_NAME:-unknown}"
uname -a
uptime
printf 'Видимая ядром память:\n'
grep -E '^(MemTotal|MemFree|MemAvailable|SwapTotal|SwapFree):' /proc/meminfo || true

section "Память сейчас"
if command -v free >/dev/null 2>&1; then
	free -h
fi
printf '\nАктивная подкачка:\n'
cat /proc/swaps 2>/dev/null || true
if [ -r /etc/default/xv-zram ]; then
	printf '\nНастройка zram (/etc/default/xv-zram):\n'
	cat /etc/default/xv-zram
fi

section "Топ процессов по RSS"
ps -eo pid,user,%cpu,%mem,rss,comm --sort=-rss 2>/dev/null | head -n 21 || true

section "Диск"
df -hT / /home 2>/dev/null || df -hT || true

section "Сервисы памяти"
for svc in xv-zram earlyoom NetworkManager lxdm chrony; do
	if [ -x "/etc/init.d/$svc" ]; then
		if pidof "$svc" >/dev/null 2>&1 || pgrep -f "/etc/init.d/$svc" >/dev/null 2>&1; then
			printf '%-18s работает\n' "$svc"
		else
			printf '%-18s НЕ найден в процессах (проверьте: service %s status)\n' "$svc" "$svc"
		fi
	fi
done

section "Подсказки под 128 МБ"
cat <<'EOF'
1. Один браузерный таб вместо десяти: Firefox настроен на 1 процесс и без дискового кэша.
2. Не запускайте GIMP + Firefox + LibreOffice-альтернативы одновременно без swap-раздела.
3. Если система начала "дышать" диском — смотрите верхние строки RSS выше и Закрывайте лишнее.
4. earlyoom убивает самый прожорливый процесс раньше, чем ядро заморозит весь стол.
5. Норма для idle-сессии XV: Xorg+Openbox+tint2+conky обычно укладываются в 70-95 МБ.
EOF

if [ -t 0 ]; then
	printf '\nНажмите Enter, чтобы закрыть... '
	read -r _ < /dev/tty 2>/dev/null || read -r _ || true
fi
exit 0
