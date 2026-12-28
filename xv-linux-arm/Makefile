# XV Linux 1.0 ARM — Realtek RTD1195 (Cortex-A7, armhf), SD-образ для ТВ-приставки.
# Цели: make test | make assets | make sd | make qemu-arm | make clean

SHELL := /bin/bash
PYTHON ?= python3

.PHONY: test assets sd qemu-arm clean verify

# Быстрые проверки без сборки: синтаксис, XML, бюджет размера, тесты.
test: verify
	$(PYTHON) -m unittest discover -s tests -v

verify:
	$(PYTHON) scripts/verify.py

# Перегенерировать обои и кнопки темы Openbox (чистый python3, без Pillow).
assets:
	$(PYTHON) scripts/generate-assets.py

# Собрать SD-образ. Нужны пакеты: live-build squashfs-tools dosfstools mtools
# util-linux e2fsprogs xz-utils + binfmt/qemu-user для armhf-chroot на не-ARM хосте.
# Сборка занимает 15-40 минут и ~9 ГБ свободного места на время работы.
sd:
	sudo ./scripts/build-sd.sh

# Проверить образ в QEMU arm (virt, cortex-a15 ≈ A7): zImage + initrd + SD.
qemu-arm:
	./scripts/qemu-armhf-boot-test.sh

clean:
	sudo ./auto/clean || true
	rm -f xv-linux-rtd1195-armhf.img xv-linux-rtd1195-armhf.img.sha256 binary.tar*
	rm -rf chroot binary bootstrap .build
