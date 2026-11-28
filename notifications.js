const nodemailer = require('nodemailer');

function fmtEur(val) {
  return `${Number(val || 0).toFixed(2).replace('.', ',')} €`;
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Normalisiert deutsche/internationale Handy- & Telefonnummern ins E.164-Format (z. B. +4917612345678)
 */
function normalizePhoneE164(raw) {
  let cleaned = String(raw || '').trim().replace(/[\s\-\/\(\)\.]+/g, '');
  if (!cleaned) return '';
  if (cleaned.startsWith('00')) {
    cleaned = '+' + cleaned.slice(2);
  } else if (cleaned.startsWith('0')) {
    cleaned = '+49' + cleaned.slice(1);
  } else if (!cleaned.startsWith('+')) {
    if (cleaned.startsWith('49')) {
      cleaned = '+' + cleaned;
    } else {
      cleaned = '+49' + cleaned;
    }
  }
  return cleaned;
}

function isSmsConfigured(settings = {}) {
  const provider = String(settings.sms_provider || 'seven').toLowerCase();
  if (provider === 'twilio') {
    return Boolean(
      String(settings.sms_twilio_sid || '').trim() &&
        String(settings.sms_twilio_token || '').trim() &&
        String(settings.sms_twilio_from || '').trim()
    );
  }
  return Boolean(String(settings.sms_seven_api_key || '').trim());
}

/**
 * Sendet eine SMS über seven.io (Deutschland) oder Twilio
 */
async function sendSms(settings = {}, rawToPhone, message) {
  const to = normalizePhoneE164(rawToPhone);
  if (!to || to.length < 8) {
    return { sent: false, skipped: true, error: 'Ungültige Telefonnummer.' };
  }

  const provider = String(settings.sms_provider || 'seven').toLowerCase();

  if (provider === 'twilio') {
    const sid = String(settings.sms_twilio_sid || '').trim();
    const token = String(settings.sms_twilio_token || '').trim();
    const from = String(settings.sms_twilio_from || '').trim();
    if (!sid || !token || !from) {
      return {
        sent: false,
        skipped: true,
        provider: 'twilio',
        error: 'Twilio-Zugangsdaten sind noch nicht in den Einstellungen hinterlegt.',
      };
    }
    try {
      const auth = Buffer.from(`${sid}:${token}`).toString('base64');
      const body = new URLSearchParams({ To: to, From: from, Body: String(message || '') });
      const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(sid)}/Messages.json`, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${auth}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: body.toString(),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        return {
          sent: false,
          provider: 'twilio',
          error: data.message || `Twilio HTTP ${res.status}`,
        };
      }
      return { sent: true, provider: 'twilio', id: data.sid || '' };
    } catch (err) {
      return { sent: false, provider: 'twilio', error: err.message };
    }
  }

  // Default: seven.io (deutscher SMS-Anbieter – unterstützt Absendername wie "Feuerstein")
  const apiKey = String(settings.sms_seven_api_key || '').trim();
  if (!apiKey) {
    return {
      sent: false,
      skipped: true,
      provider: 'seven',
      error: 'SMS-API-Key (seven.io) ist noch nicht in den Einstellungen hinterlegt.',
    };
  }
  const fromName = String(settings.sms_sender_name || 'Feuerstein').trim().slice(0, 11) || 'Feuerstein';
  try {
    const res = await fetch('https://gateway.seven.io/api/sms', {
      method: 'POST',
      headers: {
        'X-Api-Key': apiKey,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        to,
        text: String(message || ''),
        from: fromName,
      }),
    });
    const data = await res.json().catch(() => ({}));
    const successCode = String(data.success || '');
    if (!res.ok || (successCode && successCode !== '100' && successCode !== '101')) {
      return {
        sent: false,
        provider: 'seven',
        error: data.message || `seven.io Fehlercode ${successCode || res.status}`,
      };
    }
    return { sent: true, provider: 'seven', id: String(data.messages?.[0]?.id || '') };
  } catch (err) {
    return { sent: false, provider: 'seven', error: err.message };
  }
}

/**
 * Prüft, ob eine E-Mail-Versandmethode (Gmail Web-App HTTPS, Brevo/Resend HTTPS API oder SMTP) eingerichtet ist.
 */
function isEmailConfigured(settings = {}) {
  const provider = String(settings.email_provider || 'smtp').trim().toLowerCase();
  if (provider === 'gmail_webapp') {
    const url = String(settings.gmail_webapp_url || '').trim();
    return Boolean(url && /^https?:\/\//i.test(url));
  }
  if (provider === 'brevo' || provider === 'resend') {
    return Boolean(String(settings.email_api_key || '').trim());
  }
  return Boolean(
    String(settings.smtp_host || '').trim() &&
      String(settings.smtp_user || '').trim() &&
      String(settings.smtp_pass || '').trim()
  );
}

/**
 * Sendet eine E-Mail über:
 *  - 'gmail_webapp': Google Apps Script Web-App über HTTPS Port 443 (100% Railway-sicher, 0 €, echtes Gmail)
 *  - 'brevo': Brevo Transactional API über HTTPS Port 443 (300 Mails/Tag gratis)
 *  - 'resend': Resend API über HTTPS Port 443 (100 Mails/Tag gratis)
 *  - 'smtp': Klassisches SMTP (Port 587 / 465 / 2525)
 */
async function sendEmail(settings = {}, toEmail, subject, textBody, htmlBody, attachments = []) {
  const to = String(toEmail || '').trim();
  if (!to || !to.includes('@')) {
    return { sent: false, skipped: true, error: 'Keine gültige Empfänger-E-Mail.' };
  }

  const provider = String(settings.email_provider || 'smtp').trim().toLowerCase();
  const fromEmail = String(settings.smtp_from_email || settings.email || settings.smtp_user || 'noreply@pizzeria-feuerstein.de').trim();
  const fromName = String(settings.smtp_from_name || settings.restaurant_name || 'Pizzeria Feuerstein').trim();

  // Normalisierte Anhänge als Base64 (für HTTPS-Provider)
  const normAttachments = (Array.isArray(attachments) ? attachments : [])
    .filter((a) => a && a.filename && a.content !== undefined)
    .map((a) => {
      const buf = Buffer.isBuffer(a.content) ? a.content : Buffer.from(String(a.content), 'utf8');
      return {
        filename: String(a.filename),
        contentBase64: buf.toString('base64'),
        contentType: String(a.contentType || 'application/octet-stream'),
      };
    });

  // 1) GMAIL WEB-APP (HTTPS Port 443 — funktioniert IMMER auf Railway, 0 €!)
  if (provider === 'gmail_webapp') {
    const webAppUrl = String(settings.gmail_webapp_url || '').trim();
    const secret = String(settings.gmail_webapp_secret || '').trim();
    if (!webAppUrl || !/^https?:\/\//i.test(webAppUrl)) {
      return {
        sent: false,
        skipped: true,
        error: 'Bitte zuerst Ihre Gmail Web-App URL (https://script.google.com/macros/s/.../exec) eintragen.',
      };
    }
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 18000);
      const resp = await fetch(webAppUrl, {
        method: 'POST',
        redirect: 'follow',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          secret,
          to,
          subject,
          text: textBody || '',
          html: htmlBody || '',
          fromName,
          attachments: normAttachments,
        }),
        signal: controller.signal,
      });
      clearTimeout(timer);
      const rawText = await resp.text();
      let parsed = null;
      try {
        parsed = JSON.parse(rawText);
      } catch (_e) {}
      if (!resp.ok) {
        return { sent: false, error: `Gmail Web-App Fehler (HTTP ${resp.status}). Bitte Bereitstellung „Zugriff: Jeder“ prüfen.` };
      }
      if (parsed && parsed.ok === false) {
        return { sent: false, error: parsed.error || 'Gmail Web-App hat den Versand abgelehnt.' };
      }
      if (!parsed && /accounts\.google\.com|ServiceLogin/i.test(rawText)) {
        return {
          sent: false,
          error: 'Gmail Web-App verlangt Google-Login! Bitte bei script.google.com unter „Bereitstellen“ unbedingt „Zugriff: Jeder“ auswählen.',
        };
      }
      return { sent: true, provider: 'gmail_webapp' };
    } catch (err) {
      return { sent: false, error: `Gmail Web-App Verbindung fehlgeschlagen: ${err.message}` };
    }
  }

  // 2) BREVO HTTPS API (Port 443 — 300 Mails/Tag kostenlos, Railway-sicher!)
  if (provider === 'brevo') {
    const apiKey = String(settings.email_api_key || '').trim();
    if (!apiKey) {
      return { sent: false, skipped: true, error: 'Bitte zuerst Ihren Brevo API-Key eintragen.' };
    }
    try {
      const payload = {
        sender: { name: fromName, email: fromEmail },
        to: [{ email: to }],
        subject,
        textContent: textBody || '',
        htmlContent: htmlBody || `<p>${String(textBody || '').replace(/\n/g, '<br/>')}</p>`,
      };
      if (normAttachments.length > 0) {
        payload.attachment = normAttachments.map((a) => ({ name: a.filename, content: a.contentBase64 }));
      }
      const resp = await fetch('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: { 'api-key': apiKey, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        return { sent: false, error: `Brevo Fehler (${resp.status}): ${data.message || JSON.stringify(data)}` };
      }
      return { sent: true, provider: 'brevo', messageId: data.messageId || '' };
    } catch (err) {
      return { sent: false, error: `Brevo API Fehler: ${err.message}` };
    }
  }

  // 3) RESEND HTTPS API (Port 443 — 100 Mails/Tag kostenlos, Railway-sicher!)
  if (provider === 'resend') {
    const apiKey = String(settings.email_api_key || '').trim();
    if (!apiKey) {
      return { sent: false, skipped: true, error: 'Bitte zuerst Ihren Resend API-Key (re_...) eintragen.' };
    }
    try {
      const payload = {
        from: `${fromName.replace(/"/g, '')} <${fromEmail}>`,
        to: [to],
        subject,
        text: textBody || '',
        html: htmlBody || undefined,
      };
      if (normAttachments.length > 0) {
        payload.attachments = normAttachments.map((a) => ({ filename: a.filename, content: a.contentBase64 }));
      }
      const resp = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        return { sent: false, error: `Resend Fehler (${resp.status}): ${data.message || JSON.stringify(data)}` };
      }
      return { sent: true, provider: 'resend', messageId: data.id || '' };
    } catch (err) {
      return { sent: false, error: `Resend API Fehler: ${err.message}` };
    }
  }

  // 4) KLASSISCHES SMTP (Port 587 / 465 / 2525)
  const rawHost = String(settings.smtp_host || '').trim();
  const host = rawHost
    .replace(/^https?:\/\//i, '')
    .replace(/^smtp:\/\//i, '')
    .replace(/\/.*$/, '')
    .replace(/:\d+$/, '')
    .replace(/[\s\u200B-\u200D\uFEFF]+/g, '')
    .replace(/\.+$/, '')
    .toLowerCase();
  const port = Number(settings.smtp_port || 587);
  const user = String(settings.smtp_user || '').trim();
  let pass = String(settings.smtp_pass || '').trim();
  if (host.includes('gmail.com') || host.includes('googlemail.com')) {
    pass = pass.replace(/\s+/g, '');
  }
  if (!host || !user || !pass) {
    return {
      sent: false,
      skipped: true,
      error: 'SMTP-Zugangsdaten sind noch nicht in den Einstellungen hinterlegt.',
    };
  }

  try {
    const attemptSend = async (tryPort) => {
      const transporter = nodemailer.createTransport({
        host,
        port: tryPort,
        secure: tryPort === 465,
        family: 4,
        connectionTimeout: 10000,
        greetingTimeout: 10000,
        socketTimeout: 15000,
        auth: { user, pass },
        tls: { rejectUnauthorized: false },
      });
      const mailOptions = {
        from: `"${fromName.replace(/"/g, '')}" <${fromEmail}>`,
        to,
        subject,
        text: textBody,
        html: htmlBody,
      };
      if (Array.isArray(attachments) && attachments.length > 0) {
        mailOptions.attachments = attachments;
      }
      return transporter.sendMail(mailOptions);
    };

    let info;
    try {
      info = await attemptSend(port);
    } catch (firstErr) {
      const altPort = port === 587 ? 465 : port === 465 ? 587 : null;
      const isConnErr =
        firstErr &&
        ['ETIMEDOUT', 'ECONNREFUSED', 'ESOCKET', 'ECONNECTION'].includes(String(firstErr.code || '').toUpperCase());
      if (altPort && isConnErr) {
        info = await attemptSend(altPort);
      } else {
        throw firstErr;
      }
    }
    return { sent: true, provider: 'smtp', messageId: info.messageId || '' };
  } catch (err) {
    const rawMsg = String((err && err.message) || 'SMTP-Fehler');
    const code = String((err && err.code) || '').toUpperCase();
    let friendly = rawMsg;
    if (code === 'EAUTH' || /535|Username and Password not accepted|Invalid login/i.test(rawMsg)) {
      friendly = 'Login abgelehnt (535): Bei Gmail bitte ein 16-stelliges Google App-Passwort nutzen (nicht das normale Gmail-Passwort).';
    } else if (code === 'ENOTFOUND') {
      friendly = `SMTP-Server „${host}“ nicht gefunden. Bitte exakt z. B. smtp.gmail.com ohne http:// eintragen.`;
    } else if (code === 'ETIMEDOUT' || /timeout/i.test(rawMsg)) {
      friendly = `SMTP-Ports (${port}/465) zu ${host} werden vom Server-Netzwerk blockiert. Lösung: Oben bei „E-Mail-Versandmethode“ einfach auf „Gmail Web-App (HTTPS Port 443)“ umstellen – läuft über HTTPS und funktioniert auf Railway Pro sofort!`;
    }
    return { sent: false, error: friendly };
  }
}

function buildOrderSmsText(settings, order, eventType = 'created') {
  const restName = settings.restaurant_name || 'Pizzeria Feuerstein';
  const restPhone = settings.phone || '0421 82878735';
  const isPickup = order.order_type === 'pickup';
  const modeLabel = isPickup ? 'Abholung' : 'Lieferung';

  if (eventType === 'accepted') {
    const eta = order.promised_time
      ? `ca. ${order.promised_time} Uhr (ca. ${order.estimated_minutes || 40} Min.)`
      : `ca. ${order.estimated_minutes || 40} Min.`;
    return `${restName}: Deine Bestellung #${order.order_number} (${modeLabel}) wurde angenommen! ${
      isPickup ? 'Voraussichtliche Abholzeit:' : 'Voraussichtliche Lieferzeit:'
    } ${eta}. Gesamt: ${fmtEur(order.total)}. Tel: ${restPhone}`;
  }

  if (eventType === 'delivering') {
    return isPickup
      ? `${restName}: Deine Bestellung #${order.order_number} ist abholbereit und kann im Restaurant abgeholt werden. Guten Appetit wünscht dein ${restName}-Team.`
      : `${restName}: Deine Bestellung #${order.order_number} ist jetzt unterwegs zu dir! Guten Appetit wünscht dein ${restName}-Team.`;
  }

  return `${restName}: Vielen Dank für deine Bestellung #${order.order_number} (${modeLabel}) über ${fmtEur(
    order.total
  )}! Wir bereiten sie frisch zu. Fragen? Tel: ${restPhone}`;
}

function buildOrderEmailContent(settings, order, eventType = 'created') {
  const restName = settings.restaurant_name || 'Pizzeria Feuerstein';
  const restPhone = settings.phone || '0421 82878735';
  const restAddr = `${settings.street || 'Donnerstedterweg 2A'}, ${settings.zip_city || '28277 Bremen'}`;
  const isPickup = order.order_type === 'pickup';
  const modeLabel = isPickup ? 'Abholung' : 'Lieferung';
  const reportedTotal = Number(order.total);
  const calculatedTotal = Math.max(
    0,
    Number(order.subtotal || 0) -
      Number(order.discount_amount || 0) -
      Number(order.stamp_reward_discount || 0) +
      Number(order.delivery_fee || 0)
  );
  // Fallback protects older/malformed rows where the email has total=0 despite a payable subtotal.
  const hasStampReward = Number(order.stamp_reward_applied || 0) > 0;
  const emailTotal = Number.isFinite(reportedTotal) && (reportedTotal > 0 || calculatedTotal === 0 || hasStampReward)
    ? reportedTotal
    : Number(calculatedTotal.toFixed(2));

  let subject = `${restName} – Bestellbestätigung #${order.order_number}`;
  let headline = 'Vielen Dank für Ihre Bestellung!';
  let intro = `Ihre Bestellung <strong>#${escapeHtml(order.order_number)}</strong> (${modeLabel}) ist bei uns eingegangen.`;

  if (eventType === 'accepted') {
    const etaText = order.promised_time
      ? `ca. ${escapeHtml(order.promised_time)} Uhr (ca. ${order.estimated_minutes || 40} Min.)`
      : `ca. ${order.estimated_minutes || 40} Minuten`;
    subject = `${restName} – Bestellung #${order.order_number} angenommen (${etaText.replace(/<[^>]+>/g, '')})`;
    headline = 'Ihre Bestellung wurde angenommen!';
    intro = `Ihre Bestellung <strong>#${escapeHtml(order.order_number)}</strong> wird jetzt frisch zubereitet. Voraussichtliche ${
      isPickup ? 'Abholzeit' : 'Lieferzeit'
    }: <strong>${etaText}</strong>.`;
  } else if (eventType === 'delivering' && isPickup) {
    subject = `${restName} – Bestellung #${order.order_number} ist abholbereit!`;
    headline = 'Ihre Bestellung ist abholbereit!';
    intro = `Ihre Bestellung <strong>#${escapeHtml(order.order_number)}</strong> liegt zur Abholung im Restaurant bereit. Bitte holen Sie sie zu Ihrer vereinbarten Abholzeit ab.`;
  } else if (eventType === 'delivering') {
    subject = `${restName} – Bestellung #${order.order_number} ist unterwegs!`;
    headline = 'Ihre Lieferung ist unterwegs!';
    intro = `Unser Fahrer ist mit Ihrer Lieferung <strong>#${escapeHtml(order.order_number)}</strong> auf dem Weg zu Ihnen.`;
  }

  const itemsHtml = (order.items || [])
    .map((it) => {
      const extrasStr = (it.extras || []).length
        ? `<div style="font-size:12px;color:#6b7280;margin-top:2px;">${it.extras
            .map((e) => `<div>${e.is_extra === false ? '' : '+ '}${escapeHtml(e.name)}</div>`)
            .join('')}</div>`
        : '';
      const noteStr = it.item_note
        ? `<div style="font-size:12px;color:#b45309;margin-top:2px;">Hinweis: ${escapeHtml(it.item_note)}</div>`
        : '';
      return `
        <tr>
          <td style="padding:8px 0;border-bottom:1px solid #f1f5f9;">
            <strong>${it.quantity}× ${escapeHtml(it.item_name)}</strong>
            ${it.variant_label ? `<span style="color:#6b7280;font-size:12px;"> (${escapeHtml(it.variant_label)})</span>` : ''}
            ${extrasStr}${noteStr}
          </td>
          <td style="padding:8px 0;border-bottom:1px solid #f1f5f9;text-align:right;white-space:nowrap;font-weight:600;">
            ${fmtEur(it.line_total)}
          </td>
        </tr>
      `;
    })
    .join('');

  const discountRow =
    Number(order.discount_amount || 0) > 0
      ? `<tr><td style="padding:4px 0;color:#047857;">Rabatt (${Number(order.discount_percent || 0)} %)</td><td style="text-align:right;color:#047857;font-weight:600;">-${fmtEur(order.discount_amount)}</td></tr>`
      : '';
  const feeRow =
    !isPickup && Number(order.delivery_fee || 0) > 0
      ? `<tr><td style="padding:4px 0;color:#4b5563;">Liefergebühr</td><td style="text-align:right;">${fmtEur(order.delivery_fee)}</td></tr>`
      : '';

  const modeBadge = isPickup
    ? `<div style="display:inline-block;background:#ecfdf5;color:#047857;border:1px solid #a7f3d0;border-radius:999px;padding:6px 12px;font-size:12px;font-weight:800;letter-spacing:.04em;margin-bottom:12px;">SELBSTABHOLUNG</div>`
    : `<div style="display:inline-block;background:#fff7ed;color:#c2410c;border:1px solid #fed7aa;border-radius:999px;padding:6px 12px;font-size:12px;font-weight:800;letter-spacing:.04em;margin-bottom:12px;">LIEFERUNG</div>`;
  const addressHtml = isPickup
    ? `<strong>Abholort im Restaurant:</strong> ${escapeHtml(restAddr)}`
    : `<strong>Lieferadresse:</strong> ${escapeHtml([order.street || '', order.house_number || ''].filter(Boolean).join(' '))}, ${escapeHtml(order.zip_code || '')} ${escapeHtml(order.city || '')}`;

  const html = `
    <div style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif;max-width:560px;margin:0 auto;background:#ffffff;border:1px solid #e5e7eb;border-radius:10px;overflow:hidden;color:#1f2937;">
      <div style="background:#ea580c;color:#ffffff;padding:18px 22px;">
        <h2 style="margin:0;font-size:20px;font-weight:600;">${escapeHtml(restName)}</h2>
        <div style="font-size:13px;opacity:0.95;margin-top:3px;">Bestellnummer #${escapeHtml(order.order_number)}</div>
      </div>
      <div style="padding:20px 22px;">
        ${modeBadge}
        <h3 style="margin:0 0 8px;font-size:17px;color:#111827;">${headline}</h3>
        <p style="margin:0 0 14px;font-size:14px;line-height:1.5;color:#374151;">${intro}</p>
        <div style="background:#fff7ed;border:1px solid #fed7aa;border-radius:8px;padding:10px 12px;font-size:13px;margin-bottom:16px;">
          ${addressHtml}<br />
          <strong>Telefon:</strong> ${escapeHtml(order.customer_phone || '')}
        </div>
        <div style="font-size:14px;font-weight:700;color:#1f2937;margin:4px 0 2px;">Ihre Bestellung</div>
        <table style="width:100%;border-collapse:collapse;font-size:13.5px;">
          <tbody>${itemsHtml}</tbody>
        </table>
        <table style="width:100%;border-collapse:collapse;font-size:13.5px;margin-top:10px;">
          <tr><td style="padding:4px 0;color:#4b5563;">Zwischensumme</td><td style="text-align:right;">${fmtEur(order.subtotal)}</td></tr>
          ${discountRow}
          ${feeRow}
          <tr>
            <td style="padding:10px 0 0;font-size:16px;font-weight:700;border-top:2px solid #e5e7eb;">Gesamtbetrag inkl. MwSt.</td>
            <td style="padding:10px 0 0;font-size:16px;font-weight:700;text-align:right;color:#ea580c;border-top:2px solid #e5e7eb;">${fmtEur(emailTotal)}</td>
          </tr>
        </table>
        <p style="margin:18px 0 0;font-size:12px;color:#6b7280;border-top:1px solid #f1f5f9;padding-top:12px;">
          ${escapeHtml(restName)} · ${escapeHtml(restAddr)} · Tel.: ${escapeHtml(restPhone)}
        </p>
      </div>
    </div>
  `;

  const textLines = [
    `${restName} – Bestellung #${order.order_number} (${modeLabel})`,
    '',
    ...(order.items || []).flatMap((it) => [
      `- ${it.quantity}x ${it.item_name}${it.variant_label ? ` (${it.variant_label})` : ''} : ${fmtEur(it.line_total)}`,
      ...(it.extras || []).map((ex) => `  ${ex.is_extra === false ? '' : '+ '}${ex.name}`),
    ]),
    '',
    `Gesamtbetrag: ${fmtEur(emailTotal)}`, 
    isPickup ? `Abholung: ${restAddr}` : `Lieferadresse: ${order.street || ''}, ${order.zip_code || ''} ${order.city || ''}`,
    `Fragen? Tel.: ${restPhone}`,
  ];

  return { subject, html, text: textLines.join('\n') };
}

/**
 * Sendet automatisch SMS an Handynummer + E-Mail (falls Kunde E-Mail angegeben hat)
 */
async function sendOrderNotifications(settings = {}, order, eventType = 'created') {
  const results = { sms: null, email: null };

  // 1. SMS an Handynummer
  if (settings.sms_order_confirmation_enabled !== 'false' && order.customer_phone) {
    const smsText = buildOrderSmsText(settings, order, eventType);
    results.sms = await sendSms(settings, order.customer_phone, smsText);
    if (results.sms.sent) {
      console.log(`📱 SMS (${eventType}) an ${order.customer_phone} gesendet (#${order.order_number})`);
    } else if (!results.sms.skipped) {
      console.warn(`📱 SMS Fehler (#${order.order_number}):`, results.sms.error);
    }
  }

  // 2. E-Mail (wenn Kunde eine E-Mail eingegeben hat)
  if (settings.email_order_confirmation_enabled !== 'false' && order.customer_email && String(order.customer_email).includes('@')) {
    const mail = buildOrderEmailContent(settings, order, eventType);
    results.email = await sendEmail(settings, order.customer_email, mail.subject, mail.text, mail.html);
    if (results.email.sent) {
      console.log(`📧 E-Mail (${eventType}) an ${order.customer_email} gesendet (#${order.order_number})`);
    } else if (!results.email.skipped) {
      console.warn(`📧 E-Mail Fehler (#${order.order_number}):`, results.email.error);
    }
  }

  return results;
}

async function sendOtpSms(settings = {}, rawToPhone, code) {
  const mins = Math.max(2, Math.min(30, Number(settings.otp_expiry_minutes || 10)));
  const tpl =
    String(settings.otp_sms_template || '').trim() ||
    'Ihr Pizzeria Feuerstein Bestätigungs-Code lautet: {{CODE}} (gültig {{MIN}} Min.)';
  const msg = tpl.replace(/\{\{CODE\}\}/g, String(code)).replace(/\{\{MIN\}\}/g, String(mins));
  return sendSms(settings, rawToPhone, msg);
}

module.exports = {
  normalizePhoneE164,
  isSmsConfigured,
  isEmailConfigured,
  sendSms,
  sendEmail,
  sendOrderNotifications,
  sendOtpSms,
  buildOrderEmailContent,
  buildOrderSmsText,
};
