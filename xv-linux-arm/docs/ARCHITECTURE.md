# Архитектура XV Linux ARM (Realtek RTD1195)

## Целевое железо и выбор архитектуры

| Параметр | Значение |
|---|---|
| SoC | Realtek RTD1195 |
| CPU | ARM Cortex-A7 — **32 бита**, ARMv7-A, NEON + VFPv4 |
| RAM у приставок | обычно 1–2 ГБ |
| Архитектура Debian | **armhf** — hard-float билд под ARMv7-A, Cortex-A7 его полностью удовлетворяет |
| Ядро | `linux-image-armmp` (multi_v7, zImage) |

Почему не arm64: ветка `arm64` мейнлайнового ядра содержит только
64-битные Realtek (RTD1295 и новее). RTD1195 живёт в 32-битной ветке:
`CONFIG_ARCH_MULTI_V7` + `CONFIG_ARCH_REALTEK` (arch/arm), поддержка
добавлена в ядро 5.8. Почему не armel: armel — soft-float baseline
ARMv4T/ARMv5, для Cortex-A7 он медленнее и не нужен; armhf — родной порт.

## Ядро и DTB: главная оговорка

Эмпирически проверено сборкой: `CONFIG_ARCH_REALTEK` выключен в конфиге
ядра Debian **и в bookworm (6.1), и в trixie (6.12)** — DTB плат rtd1195-*
в пакете `linux-image-armmp` нет (898 других DTB multiplatform есть).
Поэтому ядро для RTD1195 собирается отдельно: `scripts/build-custom-kernel.sh`
берёт версию и .config у штатного trixie `linux-image-armmp`, включает
`CONFIG_ARCH_REALTEK=y` и собирает .deb с теми же Package/Version, что у
Debian — хук `0060` переустанавливает его поверх зеркального пакета
той же версии, и в образ попадают наши zImage/DTB/модули.

В ядре есть две платы на RTD1195:

- `rtd1195-mele-x1000.dtb` — MeLE X1000, ТВ-приставка (стоит по умолчанию);
- `rtd1195-horseradish.dtb` — референсная евборда Realtek.

DTB платы описывает карту памяти и бортовую периферию. У разных приставок
на RTD1195 RAM и обвязка разные, поэтому «правильный» DTB — от вашей платы
(из прошивки или собранный из dts мейнлайна вручную). Порядок действий
при чёрном экране:

1. Серийная консоль ttyS0 115200n8: есть лог ядра → ядро живое, дело в DTB/дисплее.
2. Поменять `FDT` в `extlinux.conf` на FAT-разделе на horseradish.
3. Положить свой `.dtb` в `assets/dtb/` и пересобрать (`make sd`) —
   он станет DTB по умолчанию.
4. Если нет даже UART-лога: ядру Debian armmp может не хватить опций
   именно под ваш чип — тогда собирать своё multi_v7-ядро с
   `CONFIG_ARCH_REALTEK=y` и ставить его через `XV_KERNEL=` в
   `scripts/make-sd-image.sh` (образ это поддерживает).

`scripts/make-sd-image.sh` специально падает с понятной ошибкой, если
DTB RTD1195 в собранном ядре нет (и нет своего в `assets/dtb/`), —
лучше честный отказ сборки, чем SD-карта, которая молча не загрузится.

## Загрузочная цепочка

Штатный загрузчик приставки (U-Boot, режим distro/extlinux-boot)
→ `extlinux.conf` с FAT-раздела → `zImage` + `initrd.img` + `FDT`
→ live-boot находит squashfs на ext4-разделе → sysvinit → LXDM/getty →
Openbox. ARM-ядро грузится как **zImage** (bootz); имя `Image` —
это arm64, здесь оно не используется.

Серийные консоли в APPEND обе: `console=tty0 console=ttyS0,115200n8` —
на самой приставке работает ttyS0, в QEMU-тесте (virt, PL011) — ttyAMA0
добавлен в командной строке теста.

## Графика

Дисплейный контроллер RTD1195 в ядре 6.12 (Debian trixie) полноценного полноценного KMS-драйвера не имеет; ставка на то, что загрузчик отдаст simple-framebuffer,
а Xorg подхватит его драйверами `fbdev`/`modesetting` (оба явно в списке).
Если HDMI чёрный при живом UART — это ограничение ядра/DTB, а не системы.

## Повторное использование x86 XV

Стек низкого потребления памяти переехал как есть: sysvinit, zram-init
с автоподбором размера, earlyoom, sysctl-тюнинг, lowmem-профиль Firefox,
хуки чистки локалей/документации. На 1–2 ГБ RAM приставки это даёт
комфортный запас, а не борьбу за выживание, как на 128 МБ x86-минимуме.

## Проверка

- `make test` — статическая проверка дерева (архитектура armhf, flavour armmp,
  бюджет размера, запрет тяжёлых пакетов, синтаксис скриптов).
- `scripts/check-packages-armhf.py` — все пакеты существуют в индексах
  trixie для armhf (работает на любом хосте, без эмуляции).
- `scripts/check-iso-contents.sh binary` — в squashfs есть ≥50 DTB multiplatform
  и именно `rtd1195-mele-x1000.dtb`.
- `make qemu-arm` — QEMU virt/cortex-a15 smoke-тест до sysvinit.
  Это тест armhf-ядра и live-boot, а не эмуляция RTD1195.
