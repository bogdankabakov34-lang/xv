@echo off
chcp 65001 >nul
title Сборка TwitchGrowth.exe
cd /d "%~dp0"
echo.
echo Собираю TwitchGrowth.exe (Windows x64, Node 22)...
echo Первый запуск скачает упаковщик @yao-pkg/pkg и бинарную базу Node — нужен интернет.
echo.
call npx -y @yao-pkg/pkg . --compress GZip --targets node22-win-x64 --output TwitchGrowth.exe
if errorlevel 1 (
  echo.
  echo ОШИБКА сборки. Убедитесь, что установлены Node.js 20+ и есть интернет.
  pause
  exit /b 1
)
echo.
echo Готово: %~dp0TwitchGrowth.exe
echo Просто запустите этот .exe — Node.js для работы не нужен, браузер откроется сам.
echo Настройки (ai-config.json, ai-bots.json, .env) создадутся рядом с .exe.
pause
