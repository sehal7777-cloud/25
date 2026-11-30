@echo off
title Pizzeria Feuerstein - PC Bestell-App
cd /d "%~dp0desktop-app"
echo =========================================================
echo   Pizzeria Feuerstein - PC Bestell-App (Desktop)
echo =========================================================
if not exist node_modules (
  echo [1/2] Installiere Desktop-App Pakete (nur beim ersten Start)...
  call npm install
)
echo [2/2] Starte PC Bestell-App...
call npm start
pause
