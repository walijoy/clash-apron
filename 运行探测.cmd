@echo off
chcp 65001 >nul
cd /d "%~dp0"
node "%~dp0clash-apron-probe.mjs" %*
node "%~dp0clash-apron-probe.mjs" --cleanup
echo.
pause
