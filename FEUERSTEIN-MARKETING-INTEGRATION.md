# Feuerstein All-in-One Marketing – Integrationspaket

Dieses Paket baut einen ersten Marketing-Bereich direkt **unter Speisekarte** in das bestehende Admin-Cockpit ein.

## Enthalten
- Neuer Unterpunkt „Newsletter & Marketing“ innerhalb der Speisekarte.
- Unterbereiche: Kampagnen, Empfänger, Automationen, Anmeldeformulare, Vorlagen, Statistiken und Einstellungen.
- Orange/rote Feuerstein-Kampagnenoberfläche mit Live-Vorschau.
- Admin-geschützte API zum Speichern und Auflisten von Newsletter-Entwürfen.
- SQLite-Tabellen für Entwürfe und Newsletter-Abonnenten (mit Status-/Einwilligungsfeldern).
- Statistik-Grundlage für bestätigte und ausstehende Anmeldungen.

## Einbau
1. Vollständiges Backup des Repositorys und der Produktionsdatenbank anlegen.
2. ZIP entpacken und den Inhalt des Ordners `24-main` in das entsprechende Projektverzeichnis übernehmen.
3. Änderungen in einem neuen Git-Branch committen.
4. In Staging starten und `/admin` öffnen.
5. Unter **Speisekarte → Newsletter & Marketing** den Kampagnenentwurf testen.
6. Erst nach Tests und Datenschutzprüfung in Produktion deployen.

## Noch nicht produktiv aktiviert
Das Paket ist ein integrierter erster Funktionsumfang, aber noch kein vollständiger Brevo-Ersatz. Bewusst nicht enthalten/aktiviert sind:
- Versand an echte Empfänger / Massenversand
- öffentliches Anmeldeformular mit sicherem Double-Opt-in-Bestätigungslink
- Abmeldelinks, Suppressionsliste und Bounce-/Beschwerdeverarbeitung
- segmentierte Empfängerlisten und Import/Export
- Automations-Engine / Zeitplanung
- echte Öffnungs-/Klick- und Zustellstatistiken
- KI-Text-/Bildgenerierung
- Template-Builder mit Drag-and-drop

Diese Funktionen brauchen weitere sichere Backend- und Versanddienst-Implementierung. Keine bestehenden Kunden werden automatisch als Marketing-Abonnenten eingetragen. Bestell- und Service-E-Mails bleiben von Werbe-Newslettern getrennt.

## E-Mail-Anbieter
Die vorhandene Projektkonfiguration enthält bereits E-Mail-bezogene Anbindungen. Vor dem Kampagnenversand ist zu prüfen, welcher Provider produktiv eingerichtet ist. Gmail ist für individuelle Benachrichtigungen geeignet; für Marketingkampagnen ist ein dedizierter Versandprovider mit Abmeldung, Bounces und Versandlimits vorzuziehen.

## Sicherheitshinweis
Im Originalprojekt wurde ein vorausgefülltes Admin-Passwort im Admin-HTML festgestellt. Vor jedem öffentlichen Deployment entfernen und die Admin-Authentifizierung absichern/Passwort ändern. API-Schlüssel niemals im Browser-Code ablegen.
