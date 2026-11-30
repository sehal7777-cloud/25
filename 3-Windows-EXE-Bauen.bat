@echo off
title Pizzeria Feuerstein - Windows EXE Installer bauen
cd /d "%~dp0desktop-app"
echo =========================================================
echo   Baue eigenstaendige Windows .EXE Installationsdatei
echo =========================================================
if not exist node_modules (
  echo Installiere Pakete...
  call npm install
)
echo Erstelle Setup.exe und Portable.exe im Ordner desktop-app\dist ...
call npm run build:win
echo.
echo FERTIG! Die .exe Dateien liegen jetzt im Ordner: desktop-app\dist\
pause
