@echo off
title Pizzeria Feuerstein - Komplettstart
echo Starte Pizzeria Feuerstein Server und PC-App...
start "Pizzeria Feuerstein Server" cmd /k "cd /d "%~dp0" && call 1-Server-Starten.bat"
timeout /t 4 /nobreak >nul
start "Pizzeria Feuerstein PC-App" cmd /k "cd /d "%~dp0" && call 2-PC-App-Starten.bat"
