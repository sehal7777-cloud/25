@echo off
title Pizzeria Feuerstein - Server & Website
cd /d "%~dp0backend"
echo =========================================================
echo   Pizzeria Feuerstein - Website & Backend Server
echo =========================================================
if not exist node_modules (
  echo [1/2] Installiere Server-Pakete (nur beim ersten Start)...
  call npm install
)
echo [2/2] Starte Server auf http://localhost:3000 ...
echo.
echo   Kunden-Website: http://localhost:3000/
echo   Admin / PC-App: http://localhost:3000/admin
echo   Standard-Passwort: feuerstein2026
echo.
call npm start
pause
