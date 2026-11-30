# Newsletter – aktueller Entwicklungsstand

## Neu in diesem Zwischenstand
- Kontaktliste mit serverseitiger Suche und Seitenwechsel statt einer stillen Begrenzung auf die ersten 5.000 Einträge.
- Authentifizierter CSV-Export aller Kontakte (nicht nur der aktuellen Seite). Tabellenkalkulations-Formeln werden entschärft. Ein Export ist kein Datenbank-Backup und bei gleichzeitigen Änderungen kein konsistenter Snapshot.
- Das Anlegen einer E-Mail-Kampagnenwarteschlange und die Verarbeitung eines signierten Resend-Webhooks werden bei einem Fehler während der Speicherung im Arbeitsspeicher zurückgesetzt. Die bisherige Eininstanz-Dateidatenbank bleibt bestehen und ersetzt keine transaktionale Produktionsdatenbank oder Backups.
- Eindeutiger Hinweis in der Oberfläche, dass pro Kampagne weiterhin maximal 500 bestätigte Kontakte versendet werden können.

## Lokale Tests
- 6.007 synthetische Kontakte: Seitenwechsel, Suche, vollständiger CSV-Export einschließlich ältester Einträge, Formel-Abwehr und Authentifizierung getestet; Browserprüfung mit denselben synthetischen Daten.
- Registrierung/Double-Opt-in, Kampagne, getrenntes Tracking, Bounce/Beschwerde und signierte Webhooks mit simuliertem Resend getestet. Kein echter Resend-Versand; keine echte Meta-Anbindung getestet.

## Nicht fertig / nicht live freigegeben
- Der Wunsch nach 6.000 bzw. über 10.000 Newsletter-Empfängern pro Kampagne ist **nicht erfüllt**; die Sicherheitsgrenze bleibt bei 500. Die bloße Kontaktverwaltung mit mehr Einträgen macht den Versand nicht skalierbar.
- Vor größerem Versand sind PostgreSQL oder eine vergleichbar belastbare transaktionale Datenbank, Migration, persistente Worker-Queue, Wiederanlauf, angemessene Raten und Limits, Webhooks, Monitoring sowie Last- und Ausfalltests erforderlich. Siehe SKALIERUNG-MEHR-ALS-10000.md. Keine automatischen Wiederholungen von unklaren Sendungen ohne sichere Anbieter-Idempotenz.
- Für echte E-Mails fehlen die externe Einrichtung und Prüfung von Resend, Absenderdomain, Webhook, DNS und Einwilligung/Datenschutz. Nur tatsächlich bestätigte, nicht gesperrte Newsletter-Abonnenten dürfen angeschrieben werden. Kundenkonto und Newsletter-Einwilligung sind nicht dasselbe.
- Diese ZIP-Datei ist weiterhin ein Entwicklungsstand: Bestellung, Stripe/PayPal, Sicherung und produktives Deployment sind nicht fertig. Alle Online-Zahlarten bleiben in dieser Variante serverseitig deaktiviert. Details in 00-ENTWICKLUNGSSTAND-BESTELLUNGEN.md.
