# xv — репозиторий проектов

## XV Linux 1.0 «Volga» — новый дистрибутив в папке [`xv-linux/`](xv-linux/README.md)

Лёгкий **32-битный** дистрибутив для старых компьютеров:

- **от 128 МБ RAM**, процессор от 1.2 ГГц × 2 ядра (i686/PAE);
- Debian 12 i386 + sysvinit + Openbox/tint2/LXDM: красиво и при этом ~70–95 МБ в простое;
- полноценный набор программ: Firefox ESR, почта, офис, GIMP, mpv, Audacious, Geany, сеть/принтеры/сканеры;
- образ ISO **~1 ГБ**, собирается одной командой: `cd xv-linux && make iso`
  (или автоматически — GitHub Actions workflow «Build XV Linux ISO»);
- проверка в QEMU ровно на 128 МБ: `make qemu`.

Подробности, сборка, установка на диск и ограничения — в [`xv-linux/README.md`](xv-linux/README.md).

## Соцсеть (существовавший проект в корне)

`server.js` + `public/` — простая соцсеть с друзьями и постами (Express/SQLite):
`npm install && npm start`.
