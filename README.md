# 🔥 Pizzeria Feuerstein Bremen – Bestell-Website, Backend & PC-Desktop-App

Komplettes Online-Bestellsystem für **Pizzeria Feuerstein (Donnerstedter Weg 2a, 28277 Bremen)** mit:

1. **Kunden-Bestellwebsite (`/`)** – gestaltet im Stil von `pizzeriafeuerstein.de` mit der kompletten Original-Speisekarte (91 Gerichte in 14 Kategorien, Pizza Ø 26/32/40 cm, Calzone, Baguettes, Rollos, Snackies, Salate, Dips, Getränke inkl. Pfandhinweise), Extra-Belägen, Inklusiv-Dips/-Dressings, Lieferung & Abholung, Bar/EC-Karte/PayPal/Stripe und Live-Bestellverfolgung.
2. **Backend + SQLite-Datenbank (`backend/`)** – speichert alle Bestellungen, Gerichte, Kategorien, Extras und Einstellungen dauerhaft in `backend/data/feuerstein.sqlite` und sendet neue Bestellungen per Echtzeit-Stream (SSE) sofort an die PC-App.
3. **Installierbare PC-Desktop-App (`desktop-app/`)** – echte Electron-App für Windows, macOS & Linux mit akustischem Bestellalarm, System-Tray-Hintergrundbetrieb, Windows-/Mac-Desktop-Benachrichtigungen, 80mm Thermobondrucker-Unterstützung und kompletter Speisekarten-Verwaltung (Gerichte/Kategorien/Extras hinzufügen, bearbeiten, ausverkauft schalten & entfernen).

---

## 🚀 Schnellstart (Lokal oder auf eigenem Server)

### 1. Backend & Bestell-Website starten
```bash
cd backend
npm install
npm start
```
- **Kunden-Website:** `http://localhost:3000/`
- **PC-App / Admin-Oberfläche im Browser:** `http://localhost:3000/admin`
- **Standard Admin-Passwort:** `feuerstein2026` *(jederzeit unter „Einstellungen“ änderbar)*

### 2. PC-Desktop-App auf Windows / Mac / Linux starten
```bash
cd desktop-app
npm install
npm start
```
Auf Windows reicht alternativ ein Doppelklick auf **`Start-Pizzeria-App.bat`**.

### 3. Eigenständige Windows `.exe` Installationsdatei bauen
```bash
cd desktop-app
npm install
npm run build:win
```
Die fertige `Pizzeria-Feuerstein-Bestell-App Setup.exe` sowie eine portable `.exe` werden in `desktop-app/dist/` erstellt.

---

## 💳 Online-Zahlungen (PayPal & Stripe) freischalten
1. Melden Sie sich in der PC-App unter **⚙️ Einstellungen & Zahlung** an.
2. Tragen Sie Ihre **PayPal Client-ID** und/oder Ihre **Stripe Publishable & Secret Keys** ein.
3. Solange keine Live-Keys eingetragen sind, laufen PayPal & Stripe sicher im vorbereiteten Testmodus.

## 🖨️ 80mm Thermobondrucker einrichten
- Installieren Sie Ihren 80mm Kassen-/Bondrucker (z. B. Epson TM-T20, Star TSP100) als Standarddrucker in Windows.
- Aktivieren Sie in der PC-App im Menü oben links **„Direkter Bon-Druck (ohne Dialog)“** – danach druckt jeder Klick auf **🖨️ Bon drucken** sofort ohne Umwege.
