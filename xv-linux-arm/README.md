# XV Linux 1.0 ARM — Realtek RTD1195 (ТВ-приставка)

Лёгкая живая Linux-система для ТВ-приставки на **Realtek RTD1195**
(**ARM Cortex-A7, 32 бита, ARMv7-A**). Это отдельный вариант XV Linux:
x86-образ для обычных ПК сюда не подходит в принципе.

| Параметр | Значение |
|---|---|
| Железо | Realtek RTD1195, Cortex-A7 (ARMv7-A, hard-float) |
| Архитектура Debian | **armhf** (не arm64! ядро RTD1195 — только 32-битное multi_v7) |
| Ядро | `linux-image-armmp` — multi_v7, `CONFIG_ARCH_REALTEK`, zImage |
| Загрузка | microSD: FAT-раздел (zImage/initrd/DTB/extlinux.conf) + ext4 с живой системой |
| Среда | sysvinit + Openbox + tint2, zram + earlyoom (как в x86 XV) |
| Логин в живой сессии | `live` без пароля |

## Запись на карту и загрузка

```bash
sudo dd if=xv-linux-rtd1195-armhf.img of=/dev/sdX bs=4M status=progress conv=fsync
# sdX — именно вся microSD целиком, проверьте имя дважды!
```

Карту в приставку, при включении зажмите reset (отверстие pinhole,
часто — «зубочисткой») до появления логотипа: штатный U-Boot найдёт
`extlinux.conf` на FAT-разделе и загрузит ядро с SD.

По умолчанию в `extlinux.conf` стоит DTB **MeLE X1000**
(`rtd1195-mele-x1000.dtb`, ТВ-бокс на этом же чипе из мейнлайнового ядра).
Если экран чёрный, а по серийной консоли (ttyS0, 115200n8) ядро видно —
вашей плате нужен другой DTB: в `/dtb/` на FAT-разделе лежат все DTB ядра
(есть `rtd1195-horseradish.dtb` для евборды), просто поменяйте строку `FDT`
в `extlinux.conf` любым текстовым редактором. Если не подошёл ни один —
положите DTB своей платы в `assets/dtb/` перед сборкой (см. `assets/dtb/README.txt`):
платы RTD1195 различаются картой памяти в DTB, «универсального» файла не существует.

⚠️ Честная оговорка: в мейнлайновом ядре RTD1195 — базовая поддержка
(ядро/upstream-драйверы, SMP — частично). Дисплей/HDMI зависит от того,
что отдаст загрузчик (simplefb/fbdev) и от DTB вашей платы. Серийная
консоль — главный инструмент диагностики: она уже прописана в загрузке.

## Установка во внутреннюю память

Система и так работает с SD. Чтобы перенести на eMMC приставки,
загрузитесь с SD и выполните от root (имена устройств уточните `lsblk`!):

```bash
dd if=/dev/mmcblk1 of=/dev/mmcblk0 bs=4M status=progress && sync
```

## Сборка

```bash
cd xv-linux-arm
make test    # статическая проверка + юнит-тесты (секунды)

# На x86-хосте для armhf-chroot нужен binfmt:
sudo apt install live-build squashfs-tools dosfstools mtools e2fsprogs \
                 util-linux xz-utils qemu-user-static binfmt-support \
                 gcc-arm-linux-gnueabihf bc flex bison libssl-dev dpkg-dev wget
make sd      # сначала своё ядро (15-40 мин, один раз), потом образ -> xv-linux-rtd1195-armhf.img
```

Или через GitHub Actions: workflow **Build XV Linux ARM (RTD1195)**
собирает образ и кладёт его в artifacts запуска.

## Проверка в QEMU

`make qemu-arm` — smoke-тест на `qemu-system-arm -machine virt -cpu cortex-a15`
(A15 — ближайший эмулируемый к Cortex-A7; сам RTD1195 QEMU не эмулирует).
Тест проверяет, что armhf zImage + live-boot доходят до sysvinit.
Загрузку именно вашей приставки он не гарантирует — только реальное железо.

## Что внутри

sysvinit, Openbox + tint2 + LXDM, Firefox ESR (lowmem-профиль), mpv,
NetworkManager, PulseAudio, zram-swap, earlyoom, русская локаль.
Полный список: `config/package-lists/xv.list.chroot` (~150 пакетов).
Подробности и компромиссы: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Лицензия

Скрипты и конфиги XV Linux — MIT (`LICENSE`). Пакеты Debian — по своим лицензиям.
