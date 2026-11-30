# Planung für mehr als 10.000 Empfänger

Aktueller Status: **nicht implementiert oder lastgetestet**. Die vorhandenen Funktionen begrenzen E-Mail und WhatsApp auf 500 bestätigte Kontakte pro Kampagne. Die SQL.js-Dateidatenbank darf nicht allein durch Entfernen dieser Grenze für 10.000+ genutzt werden.

Benötigte nächste Schritte:
1. Marketing-Kontakte, Kanal-Einwilligungen, Sperren, Vorlagen, Kampagnen und Zustellungs-/Webhook-Ereignisse nach PostgreSQL migrieren; bestehende Kundendaten vorher sichern. Bestands-E-Mail-Abonnenten und STOP-/Bounce-Sperren dürfen nicht verloren gehen oder wieder aktiviert werden.
2. Dauerhafte, transaktionale Queue mit atomarem Claim, Einzelzustellung, Rate-Limits, Backoff, sicheren Deduplizierungs-/Idempotenzregeln und eindeutiger Behandlung unklarer Sendungen (insbesondere Meta) entwickeln. Bei jedem Sendeversuch Einwilligung und Sperrstatus erneut prüfen.
3. Versandkontingente und Zahlungsmodell von Resend und Meta, Meta-Vorlagengenehmigungen, Qualität und Opt-out sicherstellen. WhatsApp-Marketing benötigt eigenständige Einwilligung und STOP-Verarbeitung. Pro Anbieter eigene Drosselung und Webhook-Prüfung.
4. Zuverlässige Verarbeitung signierter Webhooks inkl. Duplikaten, ungeordneter und früh eintreffender Ereignisse; dauerhafte Suppression, Aufbewahrung und Löschung.
5. Staging mit realer PostgreSQL-Instanz, Ausfall-/Wiederanlauf- und Lasttests mit mindestens der tatsächlichen Empfängerzahl; anschließend kontrollierter Pilot und Monitoring. Keine echten Kunden für Lasttests verwenden.
6. Railway-Datenbank, Volume/Backup, Netzwerk und laufende Kosten planen; Datenschutztexte, Auftragsverarbeitung und Betriebsverantwortung rechtlich prüfen.
