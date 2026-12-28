#!/bin/sh
# XV Linux ARM (Realtek RTD1195 TV box): система уже установлена на SD-образе и загружается
# прямо с карты. Для переноса на внутреннюю память (eMMC) приставки
# загрузитесь с SD и выполните в терминале от root:
#     dd if=/dev/mmcblk1 of=/dev/mmcblk0 bs=4M status=progress && sync
# (имена устройств уточните через lsblk — SD-карта та, с которой загрузились;
#  eMMC приставки обычно mmcblk0, SD — mmcblk1. Не перепутайте!)
if [ -z "${DISPLAY:-}" ]; then
	cat <<'EOF'
XV Linux ARM уже установлена на SD-карте и загружается с неё.
Перенос на внутреннюю память приставки (выполнять от root из загруженной системы):
  lsblk   # уточнить имена устройств: SD и eMMC
  dd if=/dev/mmcblk1 of=/dev/mmcblk0 bs=4M status=progress
  sync
EOF
	exit 0
fi

if command -v dialog >/dev/null 2>&1; then
	dialog --title "XV Linux ARM" --msgbox "Система уже установлена на SD-карте и загружается прямо с неё.\n\nЧтобы перенести на внутреннюю память приставки, в терминале от root выполните:\n  dd if=/dev/mmcblk1 of=/dev/mmcblk0 bs=4M status=progress\n  sync\n\nИмена устройств проверьте командой lsblk (не перепутайте!)." 14 72 || true
else
	echo "XV Linux ARM: install = dd SD -> eMMC (см. README.txt на FAT-разделе карты)"
fi
