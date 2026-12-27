# XV Linux 1.0 (Volga) — i386, 128 МБ RAM, образ ~1 ГБ.
# Цели: make test | make assets | make iso | make qemu | make clean

SHELL := /bin/bash
PYTHON ?= python3

.PHONY: test assets iso qemu clean verify

# Быстрые проверки без сборки ISO: синтаксис, XML, бюджет размера, тесты.
test: verify
	$(PYTHON) -m unittest discover -s tests -v

verify:
	$(PYTHON) scripts/verify.py

# Перегенерировать обои, splash и кнопки темы Openbox (чистый python3, без Pillow).
assets:
	$(PYTHON) scripts/generate-assets.py

# Собрать ISO. Нужны пакеты: live-build syslinux squashfs-tools xorriso isolinux mbr.
# Сборка занимает 10-30 минут и ~9 ГБ свободного места на время работы.
iso:
	sudo ./scripts/build-iso.sh

# Запустить готовый ISO в QEMU на 128 МБ. XV_RAM=256 — комфортный вариант.
qemu:
	./scripts/qemu-test.sh

clean:
	sudo ./auto/clean || true
	rm -f live-image-*.iso live-image-*.iso.sha256
	rm -rf chroot binary bootstrap .build
