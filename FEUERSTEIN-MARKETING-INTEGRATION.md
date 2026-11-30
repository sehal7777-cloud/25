# Feuerstein Marketing Studio – Resend-Integration

## Navigation
Im Cockpit links auf **Newsletter & Marketing** klicken. Der Bereich liegt direkt zwischen Auswertung und Lieferung und nicht mehr unter Speisekarte. Auf kleinen Bildschirmen ist er über das Menü-Symbol oben links erreichbar.

## Premium-Oberfläche
Die Oberfläche nutzt das bestehende Feuerstein-Logo sowie Weiß und das Orange der Admin-Oberfläche. WhatsApp ist grün gekennzeichnet; E-Mail mit einem blauen Briefumschlag (E-Mail hat keine einheitliche Markenfarbe). Kampagnen-E-Mails laden das Logo über die öffentliche Website, sofern das E-Mail-Programm externe Bilder zulässt. Dabei können wie bei allen Bildabrufen Server-Zugriffsprotokolle entstehen. Die Marketing-Bereiche sind über breitere orangefarbene Schaltflächen wie beim Testbestellungs-Button erreichbar. Kampagneneditor, Uploads, Live-Vorschau und gespeicherte Kampagnen stehen übersichtlich untereinander. Die Statistikgrafik zeigt vorhandene erfasste Werte; ohne erfasste Daten werden keine Demo-Zahlen angezeigt. Auf Mobilgeräten ist die Bereichsnavigation seitlich scrollbar. Die 12 E-Mail-Vorlagen und 12 WhatsApp-Textideen bleiben erhalten.

## Funktionsumfang
- Die Kontaktansicht zeigt jeweils 100 Einträge pro Seite und sucht in der gesamten Datenbank. Der CSV-Export enthält alle Kontakte, nicht nur die sichtbare Seite. Bei sehr umfangreichen oder gleichzeitig veränderten Listen ist der Export kein konsistenter Datenbank-Snapshot.
- Eigenes Cockpit mit Entwürfen, Bild, Button, PDF-Anhang (max. 5 MB), Vorschau, Vorlagen und Testversand. Kampagnen können sofort oder geplant an bis zu 500 bestätigte Kontakte verschickt werden.
- Kundenregistrierung mit Pflichtbestätigung der Datenschutzhinweise und freiwilligem Newsletter-Häkchen (nicht vorausgewählt). Double-Opt-in per E-Mail; Kunden ohne bestätigten Newsletter erhalten keine Werbung. Bestehende Kunden werden nicht automatisch zum Newsletter angemeldet.
- Zusätzlich freiwilliges, getrenntes Häkchen für die Messung von Öffnungen und Klicks. Ohne diese Zustimmung wird keine eigene Messung in die Kampagnenmail eingebaut. Die Zustimmung kann unabhängig vom Newsletter widerrufen werden; ein Link dazu steht in der Bestätigungsnachricht und den entsprechenden Kampagnen. Bestands-Abonnenten aus älteren Versionen haben standardmäßig keine Tracking-Einwilligung.
- Das Cockpit zählt erste Öffnungen und erste Klicks je Kampagnenmail. Die Werte sind Näherungen: blockierte Bilder, Datenschutz-Proxys und automatische Sicherheitsprüfungen können Zahlen verringern oder erhöhen. Die App speichert keine IP-Adresse oder User-Agent zu diesen Ereignissen; Infrastruktur kann Zugriffsdaten protokollieren.
- HTTPS-Versand über Resend. Signierte Webhooks erfassen Zustellungen, Bounces und Beschwerden; dauerhafte Bounces, Suppressions und Beschwerden sperren die Adresse für weitere Newsletter. Temporäre Bounces werden angezeigt, aber nicht dauerhaft gesperrt. Es gibt noch keine Oberfläche zum Entsperren oder Löschen von Sperren; diese müssen fachkundig geprüft werden.
- Willkommensmail nach neuer Bestätigung optional. Versandplanung mit gespeicherter Warteschlange; bei Neustart während eines Versands wird pausiert, nicht automatisch doppelt versendet.

## Vor dem Deployment: Kunden- und Bestelldaten schützen
Das ursprüngliche öffentliche GitHub-Repository enthält `data/feuerstein.sqlite` mit Kunden- und Bestelldaten und einer Passwort-Einstellung. Die Datei ist aus diesem ZIP bewusst entfernt. `.gitignore` verhindert neue versehentliche Commits. Das entfernt die Datei **nicht** automatisch aus einem bestehenden Repository oder seiner Historie. Repository und Historie absichern/bereinigen, Passwort ändern und prüfen, ob Datenschutzvorfälle zu melden sind. Alte Klone und Downloads bleiben bestehen.

Vor dem Update externe Backups der laufenden SQLite-Datenbank und Uploads erstellen. Ohne vorhandene Datenbank legt der Server eine neue Datenbank mit Standarddaten an; bisherige Menüs und Bestellungen sind dann nicht automatisch vorhanden. Für echte Daten ein Railway Volume auf `/app/data` einrichten und bestehende Datenbank, Bilder `data/uploads` und PDFs `data/marketing-pdfs` nach Backup sicher migrieren. Ein neues Volume verdeckt den bisherigen Inhalt unter `/app/data`, es kopiert ihn nicht automatisch. Ein Volume ersetzt keine Backups. Diese SQLite/SQL.js-Lösung nur mit **einer** Instanz betreiben.

## Resend und Railway einrichten
1. ZIP entpacken und Dateien im Repository aktualisieren. Entferne die bisher getrackte `data/feuerstein.sqlite` zusätzlich aus GitHub und seiner Historie; `.gitignore` alleine entfernt bereits getrackte Dateien nicht. Produktions-Backups niemals öffentlich hochladen.
2. Bei Resend ein Konto erstellen. Eigene Absenderdomain hinzufügen und die dort angezeigten DNS-Einträge beim Domainanbieter setzen, bis die Domain verifiziert ist. SPF, DKIM und DMARC prüfen. Eine Absenderadresse dieser verifizierten Domain verwenden. Resend-Kosten, Tageslimits und die Nutzungsbedingungen für Werbemails vorab prüfen.
3. **Wichtig:** In Resend für diese Absenderdomain die Resend-eigene Öffnungs- und Klickmessung ausgeschaltet lassen. Sie wirkt laut Resend domainweit und würde sonst auch E-Mails ohne gesonderte Tracking-Zustimmung messen. Dieses Projekt setzt eigene Pixel/Links ausschließlich bei freiwilliger Zustimmung ein. Für weitere Dienste mit derselben Domain deren Tracking-Einstellungen ebenfalls prüfen.
4. Unter Resend → Webhooks einen HTTPS-Webhook anlegen:
   `https://DEINE-WEBSITE-DOMAIN/api/marketing/resend-webhook`
   Ereignisse wählen: `email.delivered`, `email.bounced`, `email.complained` und `email.suppressed`. Danach den Signing Secret des Webhooks bereithalten. Nur eingehende Ereignisse mit gültiger Svix-Signatur werden akzeptiert. Ohne tatsächlich im Resend-Dashboard eingerichteten Webhook kommen keine Rückmeldungen an; das Hinterlegen des Secrets allein genügt nicht.
5. Im Railway-Service → Variables diese Werte sicher setzen (keine Schlüssel ins Repository oder den Chat schreiben):

   MARKETING_RESEND_API_KEY=dein_Resend_API_Key
   MARKETING_RESEND_WEBHOOK_SECRET=whsec_dein_Signing_Secret
   MARKETING_FROM_EMAIL=newsletter@deine-verifizierte-domain.de
   MARKETING_FROM_NAME=Pizzeria Feuerstein
   MARKETING_PUBLIC_URL=https://deine-website-domain.de
   MARKETING_IMPRINT=Vollständiger Anbietername und ladungsfähige Postanschrift
   ADMIN_PASSWORD=ein_langes_zufaelliges_Passwort

   `MARKETING_PUBLIC_URL` ist die öffentliche HTTPS-Website-URL ohne Pfad. Die Website-Domain für Links und die verifizierte Absenderdomain können unterschiedlich sein. Die Marketing-Variablen sind unabhängig von vorhandenen Bestell-E-Mail-Einstellungen. Diese Version nutzt KEINE bisherigen MARKETING_SMTP_*-Werte mehr. Das bestehende Admin-Passwort in der Datenbank kann ebenfalls gültig bleiben: ändern und prüfen. Ohne konfiguriertes Passwort hat die Bestandsanwendung einen unsicheren Standard-Fallback.
6. Neu deployen. Im Cockpit unter Versand eine Test-E-Mail an dich selbst senden. Eine Annahme bedeutet noch keine Zustellung. Danach das öffentliche Newsletter-Formular mit eigener Adresse testen: anmelden, E-Mail bestätigen, Kampagne testen, Tracking mit und ohne Zustimmung und getrennten Widerruf prüfen. Über Resend-Testadressen/Events und signierten Webhook in einer Testumgebung Bounce und Beschwerde prüfen. Nicht verifizierte Domains oder fehlender Webhook verhindern einen zuverlässigen Betrieb.
7. Vor echtem Marketing Einwilligungstexte, Impressum, Datenschutzerklärung (inkl. Resend, Datenübermittlung und Speicherdauer), Auftragsverarbeitung, Tracking und Löschkonzept rechtlich prüfen lassen. Die mitgelieferte Datenschutzerklärung ist nur ein Ausgangspunkt, keine rechtliche Freigabe.

## Planung und Grenzen
Empfänger werden bei Planung eingefroren. Später bestätigte Kontakte sind nicht dabei; Abmeldungen und Sperren vor dem jeweiligen Versand werden beachtet. Das Eingabefeld verwendet die lokale Browser-Zeitzone. Geplante Sendungen starten, wenn der Server läuft; nach Ausfall wird bei erneutem Start nachgeholt. Bei Fehler oder Neustart während des Versands pausiert die Warteschlange. „Fortsetzen“ verschickt nur noch nicht versuchte Nachrichten; unklare Sendungen werden nicht automatisch wiederholt. Eine API-Annahme bedeutet keine bestätigte Zustellung.

Dies ist kein vollständiger Brevo-Ersatz. Es fehlen unter anderem Drag-and-drop-HTML-Builder, frei gestaltbare Automations-Flows, Segmentierung, mehrstufige Automationsserien, CRM, A/B-Tests, professionelle Hochskalierung und eine vollumfängliche Sperrlistenverwaltung. Die Willkommensmail ist nicht Teil der dauerhaften Kampagnen-Warteschlange. Für zuverlässigen Live-Betrieb sind Resend-Konto, Domain, Webhook, Tests, Monitoring und juristische Prüfung erforderlich. PDF-Anhänge können die Zustellbarkeit beeinträchtigen.

## Erweiterung: WhatsApp Marketing – erste Version
Unter Newsletter & Marketing → **WhatsApp** gibt es eine Kampagnenoberfläche, 12 Textideen und die Liste unterstützter, bei Meta bereits genehmigter Vorlagen. Der E-Mail-Bereich enthält 12 Textvorlagen. WhatsApp-Textideen sind keine automatisch von Meta genehmigten Vorlagen. Sie müssen in Meta als Marketingvorlagen angelegt und vor dem Einsatz genehmigt werden. Aktuell unterstützt das System nur genehmigte Marketing-Vorlagen ohne Platzhalter, ohne Medien-Header und mit dem Wort STOP im Nachrichtentext. Es lädt maximal die ersten 100 Meta-Vorlagen.

WhatsApp ist eine eigene, freiwillige Einwilligung: Kunden wählen sie bei Registrierung oder unter `/whatsapp.html` und senden anschließend selbst `START` von derselben Telefonnummer. Erst dann ist die Nummer als Empfänger aktiv. Mit `STOP` oder `ABMELDEN` kann jederzeit per WhatsApp abgemeldet werden. Nach STOP ist eine erneute Anmeldung mit neuer Einwilligung und erneutem START nötig. Die E-Mail-Einwilligung ist getrennt davon. Als Voreinstellung wird keine Werbenachricht versendet.

### Meta einrichten
1. Meta Developer App, WhatsApp Business Account und WhatsApp-Business-Nummer mit Cloud API und erforderlichen Berechtigungen einrichten. Kosten, Meta-Kontolimits und ggf. Business-Verifizierung beachten.
2. In Railway-Variablen sicher hinterlegen (nie in GitHub oder im Chat):
   - `WA_ACCESS_TOKEN`: Zugriffstoken mit benötigten WhatsApp-Berechtigungen
   - `WA_PHONE_NUMBER_ID`: numerische Telefon-ID aus Meta
   - `WA_BUSINESS_ACCOUNT_ID`: numerische WhatsApp-Business-Account-ID
   - `WA_PUBLIC_PHONE`: öffentliche WhatsApp-Geschäftsnummer im internationalen Format, z. B. `+491...` (nicht Kunden-Telefonnummer)
   - `WA_APP_SECRET`: App-Secret für Signaturprüfung eingehender Webhooks
   - `WA_VERIFY_TOKEN`: selbst erzeugtes langes zufälliges Geheimnis für die Webhook-Verifikation
   - `WA_GRAPH_VERSION`: unterstützte Graph-API-Version, z. B. `v24.0`; Meta-Version vor Einrichtung prüfen
3. In Meta einen Webhook `https://DEINE-WEBSITE-DOMAIN/api/whatsapp/webhook` mit exakt demselben Verify-Token registrieren und für WhatsApp-Business-Account-Ereignis **messages** abonnieren. Das App-Secret und die passende Telefonnummer-ID müssen stimmen. Das System prüft die Meta-HMAC-Signatur vor jeder Verarbeitung. Der gesetzte Verify-Token allein beweist nicht, dass der Webhook korrekt aktiviert ist.
4. Meta-Vorlagen anlegen und genehmigen lassen. Die Vorlagen müssen STOP enthalten und dürfen keine Variablen/Medienheader benötigen. Danach im WhatsApp-Cockpit „Genehmigte Vorlagen laden“ klicken. Testergebnis, START, STOP und Zustell-/Lesestatus vor echtem Einsatz mit eigenen Testnummern prüfen.
5. Datenschutzerklärung, WhatsApp-Einwilligung, Datenweitergabe an Meta, Verträge und Löschfristen rechtlich prüfen lassen. Die beigelegte Erklärung ist nicht abschließend.

### Wichtige Grenzen / nicht für mehr als 10.000 freigegeben
E-Mail und WhatsApp bleiben in dieser Version auf **maximal 500 bestätigte Kontakte pro Kampagne** begrenzt. Die vorhandene SQL.js-Datenbank exportiert Daten auf Dateisystem und ist nicht für zuverlässige Massenkampagnen mit mehr als 10.000 Kontakten ausgelegt. Die Grenze wurde ausdrücklich nicht entfernt. Für das gewünschte Volumen ist eine neue Architektur mit transaktionaler PostgreSQL-Datenbank, einer dauerhaften Versandwarteschlange, kontrollierten Anbieterraten, Wiederanlauf/Deduplizierung, Monitoring und Lasttests erforderlich.

Die WhatsApp-Warteschlange ist noch nicht für großen Dauerbetrieb freigegeben: Bei Ausfall oder unbekanntem Versandstatus pausiert die Kampagne; keine automatische Wiederholung und keine Wiederaufnahme-Oberfläche. Meta-Statusereignisse können bei Timing-Problemen fehlen. Es gibt keine WhatsApp-Inbox, keine Planung, keine Variablen/Medien in Meta-Vorlagen und keine automatische Template-Einreichung. SMTP/Resend/Meta-Konten und Versandlimits müssen extern eingerichtet werden. Alle Tests dieser Version erfolgten gegen simulierte Meta- und Resend-Dienste, nicht mit echten Konten.
