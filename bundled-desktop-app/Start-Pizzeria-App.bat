@echo off
title Pizzeria Feuerstein - PC Bestell-App
echo ===================================================
echo   Pizzeria Feuerstein - PC Bestell-App wird gestartet
echo ===================================================
if not exist node_modules (
  echo Installiere benoetigte Pakete (nur beim ersten Start)...
  call npm install
)
call npm start
pause
