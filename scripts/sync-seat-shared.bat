@echo off
REM sync-seat-shared.bat - double-click to copy seat shared modules.
REM   sync-seat-shared.bat           copy
REM   sync-seat-shared.bat -Check    verify only
chcp 65001 >nul
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0sync-seat-shared.ps1" %*
echo.
pause
