<div align="center">

<img src="assets/xv-linux.svg" width="96" alt="XV Linux logo">

# XV Linux 1.0 «Volga»

**Лёгкий 32-битный дистрибутив для старых компьютеров: от 128 МБ RAM, образ ~1 ГБ.**

![XV Linux wallpaper](config/includes.chroot/usr/share/wallpapers/xv-volga.png)

</div>

XV Linux — дистрибутив, собранный из исходников в этом репозитории (`xv-linux/`).
Он собран на **live-build** поверх Debian 12 (`i386`), но это не «перекрашенный Ubuntu»:
свои init (sysvinit), своё рабочее окружение (Openbox + tint2 + LXDM), своя тема,
свои настройки памяти (zram + earlyoom), свой установщик на диск и русская локаль по умолчанию.

<div align="center">

| Требование ТЗ | XV Linux |
|---|---|
| RAM от **128 МБ** | Да: idle-сессия ~70–95 МБ, zram-swap 256 МБ на пресете 128 МБ |
| **32-битная** система | Да: только `i386`, ядро `686-pae` |
| CPU **1.2 ГГц × 2 ядра** | Да: нет systemd/GNOME; всё остальное подобрано под слабый CPU |
| Полная работоспособность | Браузер, почта, офис, GIMP, видео/музыка, сеть, Wi-Fi, принтеры, сканеры, Bluetooth, Geany + Python/Git |
| Визуальная красота | Своя тема XV (Openbox), Arc-Dark, Papirus-Dark, tint2, conky, фирменные обои |
| Вес ~**1 ГБ** | ISO по бюджету ~1.0–1.1 ГБ (реальный размер печатает сборка) |

</div>

> Честная оговорка про «полную работоспособность на 128 МБ»: система и обычные
> приложения работают. Современный тяжёлый веб (десятки вкладок, YouTube в 1080p)
> на 128 МБ будет тормозить у любого дистрибутива — у XV для этого есть zram,
> earlyoom и Firefox с выключенным дисковым кэшем. Для комфортного веба
> рекомендуем 256–512 МБ, но минимум из ТЗ соблюдён.

## Быстрая сборка

Нужна машина с Debian/Ubuntu и интернетом (пакеты тянутся с `deb.debian.org`).

```bash
cd xv-linux

# 1) Инструменты сборки (один раз)
sudo apt update
sudo apt install live-build syslinux squashfs-tools xorriso isolinux mbr python3

# 2) Проверка конфига без сборки ISO (секунды)
make test

# 3) Сборка ISO (~10–30 минут, нужно ~9 ГБ свободного места на время работы)
make iso
# на выходе: live-image-i386.hybrid.iso и live-image-i386.hybrid.iso.sha256
```

Или через GitHub: workflow **Build XV Linux ISO** собирает тот же образ
на GitHub Actions и кладёт его в artifacts (раздел Actions → последний запуск).

## Проверка в QEMU (ровно на целевом железе)

```bash
sudo apt install qemu-system-x86   # если ещё нет

make qemu                 # 128 МБ RAM, 2 ядра, qemu32 — честный минимум из ТЗ
XV_RAM=256 make qemu      # комфортный режим, если 128 МБ кажется тесным
XV_RAM=128 XV_CPU=pentium3 make qemu
```

В живой сессии: логин `live` без пароля (или автологин), русский язык,
раскладка US/RU по `Alt+Shift`, обои и панель — как на скриншоте выше.

## Установка на диск

Из живой сессии: меню **«Установить XV Linux на диск»**, панель XV → Настройки → «Установить на диск»,
или просто кнопка в приветственном окне.

Установщик (`install-to-disk.sh`) умеет простую и надёжную схему для старых машин:

- диск полностью стирается, разметка **MBR**: корень ext4 + swap-раздел (по умолчанию 512 МБ);
- система распаковывается из Live-образа, создаётся ваш пользователь (root закрыт, работа — через `sudo`);
- прописываются hostname, часовой пояс (по умолчанию `Europe/Samara`), язык ru/en;
- пересобирается initramfs и ставится загрузчик **Syslinux/EXTLINUX** в MBR.

⚠️ **Ставьте рядом с Windows установщик не умеет** — нужен отдельный диск или пустой диск целиком.
Резервные копии на целевом диске установщик не делает (и не обещает).

Запись ISO на флешку — обычной прошивкой образа (hybrid ISO):

```bash
sudo dd if=live-image-i386.hybrid.iso of=/dev/sdX bs=4M status=progress conv=fsync
# sdX — именно флешка целиком, не раздел. Проверьте имя дважды!
```

## Что внутри

| Категория | Чем заменено «тяжёлое» |
|---|---|
| Init | **sysvinit** вместо systemd (−десятки МБ RAM на старте) |
| Стол | Openbox + tint2 + LXDM + pcmanfm (idle ~70–95 МБ) |
| Браузер | Firefox ESR + lowmem-профиль: без дискового кэша, 1 процесс, софт-рендер |
| Почта | Claws Mail (лёгкий IMAP-клиент) |
| Офис | AbiWord (тексты) + Gnumeric (таблицы) — LibreOffice не влезал в 1 ГБ |
| Графика | GIMP (+ mtPaint для быстрых правок), Ristretto — фото |
| Видео/музыка | mpv/Celluloid, Audacious; ffmpeg и GStreamer кодеки |
| Разработка | Geany, Python 3 + pip, Git, терминал, tmux, mc |
| Сеть | NetworkManager + nm-applet, OpenVPN, SSH/SMB/NFS через Файлы |
| Периферия | CUPS/Foomatic (принтеры), Simple Scan (сканеры), Bluetooth, вебкамеры |
| Система | GParted, GNOME Disks, Synaptic, gufw, Baobab, отчёт по памяти (`xv-lowmem-report`) |
| Память | **zram-swap** (свой init-скрипт), **earlyoom**, sysctl-тюнинг под zram |

Полный список пакетов — `config/package-lists/xv.list.chroot` (148 пакетов),
смета размера по каждому — `scripts/package-estimates.json`,
проверка бюджета — `make test` (оценка ISO сейчас ~1.07 ГБ).

## Как XV влезает в 128 МБ

Подробно — в [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). Коротко:

1. **sysvinit, а не systemd** — нет журналов-монстров, нет параллельных демонов по умолчанию.
2. **Стек лёгких демонов**: службы печати/Bluetooth/Avahi/ModemManager выключены до первого востребования (хук `0300`).
3. **zram-swap**: на 128 МБ поднимается 256 МБ сжатой подкачки быстрым `lzo-r4`; страницы уезжают в RAM, а не на душистый HDD.
4. **earlyoom**: убивает самый прожорливый процесс до того, как машина уйдёт в своп-шторм.
5. **Firefox прикручен политиками**: дисковый кэш выключен, один дочерний процесс, программный рендер, редкое сохранение сессии.
6. **Ограничение `/tmp` в 64 МБ** и вырезанные чужие локали/docs в образе — это уже про размер ISO, а не RAM.

## Горячие клавиши

| Клавиши | Что |
|---|---|
| `Win+B` | Браузер |
| `Win+E` | Файлы |
| `Win+T` | Терминал |
| `Win+R`, `Win+Space` | Поиск программ (rofi) / меню |
| `Win+S` | Скриншот области · `Print` — весь экран |
| `Win+1` / `Win+2` | Рабочие столы «Основной» / «Сеть» |
| `Alt+Shift` | Раскладка US ↔ RU |
| Медиа-клавиши | Громкость (pactl + OSD), яркость (xbacklight) |

## Структура проекта

```text
xv-linux/
├── auto/                      # live-build: config / build / clean
├── config/
│   ├── package-lists/         # 148 пакетов системы
│   ├── hooks/live/            # сборка: чистка локалей, Firefox lowmem, сервисы, брендинг
│   └── includes.chroot/       # файлы, попадающие в систему как есть
│       ├── etc/init.d/xv-zram             # zram-swap под sysvinit
│       ├── etc/lxdm/, etc/sysctl.d/, etc/fonts/, etc/X11/, etc/NetworkManager/
│       ├── etc/skel/.config/              # Openbox, tint2, conky, GTK — весь вид системы
│       ├── usr/local/{bin,lib/xv}/        # welcome, настройки, установщик, отчёт по памяти
│       └── usr/share/{themes/XV,wallpapers,applications,pixmaps}/
├── scripts/
│   ├── build-iso.sh           # make iso: проверки + lb build + sha256 + размер
│   ├── verify.py              # бюджет ~1 ГБ, запрет тяжёлых пакетов, синтаксис
│   ├── generate-assets.py     # обои + кнопки темы (чистый python3, без Pillow)
│   └── qemu-test.sh           # make qemu — тест на 128 МБ
├── tests/                     # unittest: verify работает, конфиги валидны
└── docs/ARCHITECTURE.md       # почему так, а не иначе; бюджет RAM; компромиссы
```

## Ограничения (честно)

- Только BIOS/MBR-загрузка и установка «всем диском»: без UEFI, без LUKS-корня, без dual-boot помощника.
- Современные сайты и HD-видео на 128 МБ — через zram и с тормозами; для веба лучше 256 МБ+.
- На 64-битной машине i386-система заведётся, но это пустая трата железа — там нужен 64-битный дистрибутив.
- `snap`/`flatpak` сознательно отсутствуют: они не сочетаются с 128 МБ и 1 ГБ.
- В репозитории лежит **исходная сборка**, а не готовый ISO: образ собирается командой `make iso` или в GitHub Actions (1 ГБ в git не храним).

## Лицензия

Кастомные скрипты и конфиги XV Linux — MIT (см. `LICENSE`).
Пакеты Debian и их оформление имеют свои собственные лицензии (GPL/LGPL и др. — в `/usr/share/doc/*/copyright` установленной системы).

---

*XV Linux 1.0 «Volga» · i386 · 128 МБ RAM · 1.2 ГГц × 2 · ~1 ГБ*
