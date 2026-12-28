# ~/.profile: выполняется login-оболочками (в т.ч. при входе через agetty).

if [ -n "$BASH_VERSION" ]; then
	if [ -f "$HOME/.bashrc" ]; then
		. "$HOME/.bashrc"
	fi
fi

if [ -d "$HOME/bin" ]; then
	PATH="$HOME/bin:$PATH"
fi

# XV Linux: в живой сессии X стартует сразу при входе на tty7
# (agetty --autologin live в /etc/inittab, см. хук 0300). LXDM-автологин
# в этой сборке падает с segfault в lxdm_do_auto_login, поэтому сессию
# поднимает xinit напрямую. На установленной системе session-type другой —
# блок не срабатывает, вход — через greeter LXDM как обычно.
if [ -z "$DISPLAY" ] && [ "$(tty 2>/dev/null)" = "/dev/tty7" ] \
   && [ "$(cat /etc/xv/session-type 2>/dev/null)" = "live" ]; then
	exec xinit /usr/bin/openbox-session -- /usr/bin/X vt7 -nolisten tcp
fi
