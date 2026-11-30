const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const zlib = require('zlib');
const multer = require('multer');
const archiver = require('archiver');
const dbMod = require('./db/database');
const { DEFAULT_ITEMS, DEFAULT_SETTINGS } = require('./db/seedData');
const notifyMod = require('./notifications');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

// Strenge CORS-Prüfung: Nur eigene Domain, lokale Kassen-App (localhost/Electron) oder explizit erlaubte Origins
const EXTRA_ALLOWED_ORIGINS = new Set(
  String(process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
);
app.use(
  cors((req, cb) => {
    const origin = String(req.headers.origin || '').trim();
    if (!origin || origin === 'null') {
      // Direkte Navigation, lokale Electron-App, cURL/WinOrder ohne Browser-Origin
      return cb(null, { origin: false });
    }
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    const isSameHost =
      host && (origin === `https://${host}` || origin === `http://${host}`);
    const isLocalDev = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);
    if (isSameHost || isLocalDev || EXTRA_ALLOWED_ORIGINS.has(origin)) {
      return cb(null, { origin: true, credentials: true });
    }
    return cb(null, { origin: false });
  })
);
app.use(express.json({ limit: '1mb', verify: (req, _res, buf) => { if (req.path === '/api/marketing/resend-webhook' || req.path === '/api/whatsapp/webhook') req.rawBody = Buffer.from(buf); } }));
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), payment=(self), geolocation=(self)');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; font-src 'self' data:; connect-src 'self' https:; frame-ancestors 'self'; base-uri 'self'; object-src 'none'; form-action 'self'"
  );
  if (req.secure || req.headers['x-forwarded-proto'] === 'https') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
});

// Client-IP zuverlässig über Express trust-proxy ermitteln (nicht über fälschbaren Raw-X-Forwarded-For-Header!)
function resolveExtraPriceForVariant(extra, variantLabel = '', categorySlug = '') {
  const standard = Math.max(0, Number((extra && extra.price) || 0));
  if (!extra || extra.group_key !== 'pizza_extras' || extra.price_mode !== 'sizes') return standard;
  const pizzaSizeCategories = new Set(['pizza-klassiker', 'pizza-zusammenstellen', 'pizza-calzone', 'pizza-calzone-zusammenstellen']);
  if (!pizzaSizeCategories.has(String(categorySlug || '').toLowerCase())) return standard;
  const match = String(variantLabel || '').match(/(?:^|\D)(26|32|40)(?:\D|$)/);
  if (!match) return standard;
  const raw = extra[`price_${match[1]}`];
  if (raw === null || raw === undefined || String(raw).trim() === '') return standard;
  const sizePrice = Number(raw);
  return Number.isFinite(sizePrice) && sizePrice >= 0 ? sizePrice : standard;
}


function getClientIp(req) {
  return String(req.ip || req.socket.remoteAddress || 'unknown').trim();
}

// Einfacher IP-Rate-Limiter gegen Brute-Force, Scraping, SMS-Missbrauch & Spam
function createRateLimiter({ windowMs, max, message }) {
  const hits = new Map();
  return (req, res, next) => {
    const ip = getClientIp(req);
    const now = Date.now();
    const rec = hits.get(ip);
    if (!rec || now > rec.resetAt) {
      hits.set(ip, { count: 1, resetAt: now + windowMs });
      if (hits.size > 5000) {
        for (const [k, v] of hits.entries()) {
          if (now > v.resetAt) hits.delete(k);
        }
      }
      return next();
    }
    rec.count += 1;
    if (rec.count > max) {
      return res.status(429).json({
        error: message || 'Zu viele Anfragen. Bitte kurz warten und erneut versuchen.',
      });
    }
    return next();
  };
}

const limitAdminLogin = createRateLimiter({
  windowMs: 10 * 60 * 1000,
  max: 12,
  message: 'Zu viele Anmeldeversuche. Bitte in einigen Minuten erneut versuchen.',
});
const limitWinOrderAuth = createRateLimiter({
  windowMs: 10 * 60 * 1000,
  max: 40,
  message: 'Zu viele WinOrder-Anfragen.',
});
const limitPaymentPrepare = createRateLimiter({
  windowMs: 10 * 60 * 1000,
  max: 30,
  message: 'Zu viele Zahlungsversuche. Bitte kurz warten.',
});
const limitCustomerAuth = createRateLimiter({
  windowMs: 10 * 60 * 1000,
  max: 25,
  message: 'Zu viele Versuche. Bitte kurz warten.',
});
const limitPhoneReward = createRateLimiter({
  windowMs: 60 * 1000,
  max: 15,
  message: 'Zu viele Abfragen. Bitte kurz warten.',
});
const limitOrderSubmit = createRateLimiter({
  windowMs: 10 * 60 * 1000,
  max: 20,
  message: 'Zu viele Bestellungen in kurzer Zeit. Bitte kurz warten oder anrufen.',
});
const limitOrderTrack = createRateLimiter({
  windowMs: 60 * 1000,
  max: 25,
  message: 'Zu viele Statusabfragen. Bitte kurz warten.',
});
const limitOtpSend = createRateLimiter({
  windowMs: 10 * 60 * 1000,
  max: 6,
  message: 'Zu viele SMS-Anfragen. Bitte kurz warten.',
});
const limitOtpVerify = createRateLimiter({
  windowMs: 10 * 60 * 1000,
  max: 15,
  message: 'Zu viele Code-Versuche. Bitte später erneut versuchen.',
});
const limitPublicWrite = createRateLimiter({
  windowMs: 10 * 60 * 1000,
  max: 20,
  message: 'Zu viele Anfragen. Bitte kurz warten.',
});

// Schutz vor Timing-Angriffen bei Passwort- und Token-Vergleichen
function safeStringEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function hashAdminPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

function verifyAdminPassword(inputPassword, storedValue) {
  const stored = String(storedValue || '');
  if (stored.startsWith('scrypt$')) {
    const parts = stored.split('$');
    if (parts.length !== 3) return false;
    const [, salt, expectedHex] = parts;
    const derivedBuf = crypto.scryptSync(String(inputPassword || ''), salt, 64);
    const expectedBuf = Buffer.from(expectedHex, 'hex');
    if (derivedBuf.length !== expectedBuf.length) return false;
    return crypto.timingSafeEqual(derivedBuf, expectedBuf);
  }
  return safeStringEqual(inputPassword, stored);
}

// Öffentliche Bestell-Ansicht OHNE personenbezogene Daten (kein Name, keine Straße, keine Telefonnummer, keine E-Mail!)
function sanitizePublicOrder(order) {
  if (!order) return null;
  return {
    order_number: order.order_number,
    order_type: order.order_type,
    status: order.status,
    estimated_minutes: order.estimated_minutes,
    promised_time: order.promised_time || '',
    requested_time: order.requested_time || 'sofort',
    payment_method: order.payment_method,
    payment_status: order.payment_status,
    zip_code: order.zip_code || '',
    city: order.city || '',
    subtotal: order.subtotal,
    discount_amount: order.discount_amount || 0,
    stamp_reward_applied: order.stamp_reward_applied || 0,
    stamp_reward_discount: order.stamp_reward_discount || 0,
    stamp_reward_label: order.stamp_reward_label || '',
    delivery_fee: order.delivery_fee || 0,
    total: order.total,
    created_at: order.created_at,
    updated_at: order.updated_at,
    items: Array.isArray(order.items)
      ? order.items.map((it) => ({
          item_id: it.item_id,
          item_name: it.item_name,
          variant_label: it.variant_label,
          quantity: it.quantity,
          unit_price: it.unit_price,
          line_total: it.line_total,
          extras: it.extras || [],
        }))
      : [],
  };
}

// Server-seitige Registrierung echter Zahlungsreferenzen (Schutz vor Fake-payment_ref)
const issuedPaymentRefs = new Map();
function registerIssuedPaymentRef(ref, { method, amount, configured }) {
  const now = Date.now();
  issuedPaymentRefs.set(ref, {
    method,
    amount: Number(Number(amount || 0).toFixed(2)),
    configured: Boolean(configured),
    expiresAt: now + 15 * 60 * 1000,
  });
  if (issuedPaymentRefs.size > 2000) {
    for (const [k, v] of issuedPaymentRefs.entries()) {
      if (now > v.expiresAt) issuedPaymentRefs.delete(k);
    }
  }
}

const UPLOADS_DIR = path.join(__dirname, 'data', 'uploads');
if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}
const LEGACY_UPLOADS_DIR = path.join(__dirname, 'public', 'uploads');
if (!fs.existsSync(LEGACY_UPLOADS_DIR)) {
  fs.mkdirSync(LEGACY_UPLOADS_DIR, { recursive: true });
}

// Auto-extract compact 1-file media-bundle.zip into public/images/{categories,drinks,items}
// Keeps GitHub repository well under the 100-file browser upload limit!
function ensureMediaBundleExtracted() {
  const imagesDir = path.join(__dirname, 'public', 'images');
  const bundlePath = path.join(imagesDir, 'media-bundle.zip');
  if (!fs.existsSync(bundlePath)) return;
  try {
    const buf = fs.readFileSync(bundlePath);
    const bundleHash = crypto.createHash('sha1').update(buf).digest('hex');
    const hashFile = path.join(imagesDir, '.bundle-hash');
    const prevHash = fs.existsSync(hashFile) ? fs.readFileSync(hashFile, 'utf8').trim() : '';
    const forceRefresh = prevHash !== bundleHash;

    // Find End of Central Directory (EOCD) signature 0x06054b50
    let eocdOffset = -1;
    for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65558); i--) {
      if (buf.readUInt32LE(i) === 0x06054b50) {
        eocdOffset = i;
        break;
      }
    }
    if (eocdOffset < 0) return;

    const totalEntries = buf.readUInt16LE(eocdOffset + 10);
    let offset = buf.readUInt32LE(eocdOffset + 16);
    let extracted = 0;

    for (let idx = 0; idx < totalEntries; idx++) {
      if (offset + 46 > buf.length || buf.readUInt32LE(offset) !== 0x02014b50) break;
      const compression = buf.readUInt16LE(offset + 10);
      const compSize = buf.readUInt32LE(offset + 20);
      const nameLen = buf.readUInt16LE(offset + 28);
      const extraLen = buf.readUInt16LE(offset + 30);
      const commentLen = buf.readUInt16LE(offset + 32);
      const localHeaderOffset = buf.readUInt32LE(offset + 42);
      const entryName = buf.slice(offset + 46, offset + 46 + nameLen).toString('utf8');
      offset += 46 + nameLen + extraLen + commentLen;

      if (!entryName || entryName.endsWith('/') || entryName.includes('..')) continue;
      const outPath = path.join(imagesDir, entryName);
      if (!forceRefresh && fs.existsSync(outPath)) continue;

      if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
        continue;
      }
      const lNameLen = buf.readUInt16LE(localHeaderOffset + 26);
      const lExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
      const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
      const rawData = buf.slice(dataStart, dataStart + compSize);
      const fileBytes =
        compression === 0 ? rawData : compression === 8 ? zlib.inflateRawSync(rawData) : null;
      if (!fileBytes) continue;

      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, fileBytes);
      extracted++;
    }
    if (forceRefresh || !prevHash) {
      fs.writeFileSync(hashFile, bundleHash, 'utf8');
    }
    if (extracted > 0) {
      console.log(`🖼️  ${extracted} Bilder automatisch aus media-bundle.zip entpackt.`);
    }
  } catch (err) {
    console.error('Fehler beim Entpacken von media-bundle.zip:', err.message);
  }
}
ensureMediaBundleExtracted();

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, UPLOADS_DIR),
  filename: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '.jpg').toLowerCase() || '.jpg';
    const safeExt = ['.jpg', '.jpeg', '.png', '.webp', '.gif'].includes(ext) ? ext : '.jpg';
    cb(null, `media-${Date.now()}-${crypto.randomBytes(4).toString('hex')}${safeExt}`);
  },
});
const ALLOWED_UPLOAD_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);
const upload = multer({
  storage,
  limits: { fileSize: 8 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (ALLOWED_UPLOAD_MIMES.has(String(file.mimetype || '').toLowerCase())) {
      return cb(null, true);
    }
    return cb(new Error('Nur Bilddateien (JPG, PNG, WEBP, GIF) erlaubt.'));
  },
});

// Echte Magic-Byte-Prüfung für hochgeladene Rasterbilder (schützt gegen gefälschte MIME-Typen / HTML-Uploads)
function isValidRasterImageFile(filePath) {
  try {
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(12);
    const bytesRead = fs.readSync(fd, buf, 0, 12, 0);
    fs.closeSync(fd);
    if (bytesRead < 4) return false;
    // JPEG: FF D8 FF
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return true;
    // PNG: 89 50 4E 47 0D 0A 1A 0A
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true;
    // GIF: GIF87a / GIF89a
    const head6 = buf.slice(0, 6).toString('ascii');
    if (head6 === 'GIF87a' || head6 === 'GIF89a') return true;
    // WEBP: RIFF....WEBP
    if (bytesRead >= 12 && buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') return true;
    return false;
  } catch (_e) {
    return false;
  }
}

// Static assets (persistent data/uploads first, then public/)
const safeUploadStaticOpts = {
  setHeaders: (res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', 'inline');
  },
};
app.use('/uploads', express.static(UPLOADS_DIR, safeUploadStaticOpts));
app.use('/uploads', express.static(LEGACY_UPLOADS_DIR, safeUploadStaticOpts));
app.use(express.static(path.join(__dirname, 'public')));

// Active admin tokens (in-memory mit 24-Stunden-Ablaufzeit)
const ADMIN_TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const activeTokens = new Map(); // token -> expiresAt

function isValidAdminToken(token) {
  if (!token) return false;
  const exp = activeTokens.get(token);
  if (!exp) return false;
  if (Date.now() > exp) {
    activeTokens.delete(token);
    return false;
  }
  return true;
}

function requireAdmin(req, res, next) {
  const token = String(req.headers['x-admin-token'] || req.query.token || '').trim();
  if (!isValidAdminToken(token)) {
    return res.status(401).json({ error: 'Nicht angemeldet. Bitte im Admin-Bereich einloggen.' });
  }
  next();
}

// ============================================================
// REAL-TIME SSE HUB (Push to PC Desktop App & Customer Trackers)
// ============================================================
const adminSseClients = new Set();
const publicSseClients = new Map(); // orderNumber -> Set<res>

function broadcastAdmin(event, payload) {
  const data = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of adminSseClients) {
    try {
      res.write(data);
    } catch (_e) {
      adminSseClients.delete(res);
    }
  }
}

function broadcastOrderTracker(orderNumber, orderData) {
  const clients = publicSseClients.get(orderNumber);
  if (!clients) return;
  // WICHTIG: Niemals Adressen, Namen, Telefonnummern oder E-Mails über den öffentlichen SSE-Stream senden!
  const safePayload = sanitizePublicOrder(orderData);
  const data = `event: order_updated\ndata: ${JSON.stringify(safePayload)}\n\n`;
  for (const res of clients) {
    try {
      res.write(data);
    } catch (_e) {
      clients.delete(res);
    }
  }
}

function broadcastMenuChange() {
  broadcastAdmin('menu_updated', { ts: Date.now() });
}

// Heartbeat every 25s to keep SSE connections alive through proxies
setInterval(() => {
  const ping = `: ping ${Date.now()}\n\n`;
  for (const res of adminSseClients) {
    try {
      res.write(ping);
    } catch (_e) {
      adminSseClients.delete(res);
    }
  }
  for (const set of publicSseClients.values()) {
    for (const res of set) {
      try {
        res.write(ping);
      } catch (_e) {
        set.delete(res);
      }
    }
  }
}, 25000);

// ============================================================
// PUBLIC API (Customer Ordering Website)
// ============================================================

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, service: 'Pizzeria Feuerstein Backend', ts: new Date().toISOString() });
});

function calcPromisedTimeBerlin(minutesFromNow) {
  const mins = Math.max(5, Math.min(90, parseInt(minutesFromNow, 10) || 40));
  const target = new Date(Date.now() + mins * 60 * 1000);
  try {
    return new Intl.DateTimeFormat('de-DE', {
      timeZone: 'Europe/Berlin',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(target);
  } catch (_e) {
    return `${String(target.getHours()).padStart(2, '0')}:${String(target.getMinutes()).padStart(2, '0')}`;
  }
}

app.get('/api/menu', (_req, res) => {
  const menu = dbMod.getFullMenu(false);
  const settings = dbMod.getSettings(false);
  // Kundenoberfläche zeigt nur tatsächlich verfügbare Zahlungsarten.
  for (const method of ['paypal','stripe','apple_pay','google_pay','klarna','visa_mastercard']) settings[`pay_${method}_enabled`] = 'false';
  settings.stripe_live_ready = 'false';
  const delivery_zones = dbMod.getDeliveryZones(false);
  const reviews_summary = dbMod.getReviewsSummary(50);
  const stamp_reward = resolveStampRewardConfig(settings, null);
  res.json({
    settings,
    categories: menu.categories,
    extras: menu.extras,
    delivery_zones,
    reviews_summary,
    stamp_reward,
    offers: dbMod.queryAll('SELECT * FROM offers WHERE active = 1 ORDER BY sort_order ASC, id DESC').map(parseOfferRow).filter(isOfferCurrentlyAvailable),
  });
});

// Customer Reviews (verified via Order Number)
app.get('/api/reviews', (_req, res) => {
  res.json(dbMod.getReviewsSummary(50));
});

app.post('/api/reviews', limitPublicWrite, (req, res) => {
  try {
    const { order_number, customer_name, rating, comment } = req.body || {};
    const result = dbMod.createReview({ order_number, customer_name, rating, comment });
    if (result.error) {
      return res.status(result.status || 400).json({ error: result.error });
    }
    res.status(201).json(result);
  } catch (err) {
    console.error('Review create error:', err);
    res.status(500).json({ error: 'Bewertung konnte nicht gespeichert werden.' });
  }
});

app.get('/api/admin/reviews', requireAdmin, (req, res) => {
  const q = String(req.query.q || '').trim();
  const reviews = dbMod.getAdminReviews(q);
  res.json({ reviews, count: reviews.length });
});

app.delete('/api/admin/reviews/:id', requireAdmin, (req, res) => {
  dbMod.deleteReview(Number(req.params.id));
  res.json({ ok: true });
});

app.get('/api/delivery-zones', (_req, res) => {
  res.json({ zones: dbMod.getDeliveryZones(false) });
});

app.get('/api/delivery-zones/:zip/streets', (req, res) => {
  const zip = String(req.params.zip || '').trim();
  const q = String(req.query.q || '').trim();
  const zone = dbMod.queryOne('SELECT * FROM delivery_zones WHERE zip_code = ? AND active = 1', [zip]);
  if (!zone) {
    return res.status(404).json({ error: `PLZ ${zip} gehört nicht zum Liefergebiet.`, streets: [] });
  }
  const streets = dbMod.getStreetsForZip(zip, q, false);
  res.json({
    zone: {
      ...zone,
      min_order: Number(zone.min_order),
      delivery_fee: Number(zone.delivery_fee),
    },
    streets: streets.map((s) => s.street_name),
  });
});

function normalizeStreetForMatch(str) {
  return String(str || '')
    .toLowerCase()
    .replace(/ß/g, 'ss')
    .replace(/ä/g, 'ae')
    .replace(/ö/g, 'oe')
    .replace(/ü/g, 'ue')
    .replace(/str\./g, 'strasse')
    .replace(/[^a-z0-9]/g, '');
}

app.get('/api/reverse-geocode', limitPublicWrite, async (req, res) => {
  const lat = Number(req.query.lat);
  const lon = Number(req.query.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
    return res.status(400).json({ error: 'Ungültige Koordinaten.' });
  }

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 7500);
    const url = `https://nominatim.openstreetmap.org/reverse?format=jsonv2&lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lon)}&addressdetails=1&accept-language=de`;
    const geoRes = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'PizzeriaFeuersteinBremen/1.0 (https://pizzeriafeuerstein.de)',
        Accept: 'application/json',
      },
    });
    clearTimeout(timer);

    if (!geoRes.ok) {
      return res.status(502).json({ error: 'Standortdienst derzeit nicht erreichbar.' });
    }
    const geo = await geoRes.json();
    const addr = geo.address || {};
    const zip = String(addr.postcode || '').trim();
    const streetRaw = String(
      addr.road || addr.pedestrian || addr.footway || addr.residential || addr.path || ''
    ).trim();
    const houseNumber = String(addr.house_number || '').trim();
    const city = String(addr.city || addr.town || addr.village || addr.municipality || '').trim();

    const activeZones = dbMod.getDeliveryZones(false);
    const zone = activeZones.find((z) => z.zip_code === zip) || null;
    let matchedStreet = '';

    if (zone && streetRaw) {
      const allowed = dbMod.getStreetsForZip(zip, '', false).map((s) => s.street_name);
      const exact = allowed.find((s) => s.toLowerCase() === streetRaw.toLowerCase());
      if (exact) {
        matchedStreet = exact;
      } else {
        const targetNorm = normalizeStreetForMatch(streetRaw);
        const normHit = allowed.find((s) => normalizeStreetForMatch(s) === targetNorm);
        if (normHit) {
          matchedStreet = normHit;
        } else if (targetNorm.length >= 4) {
          const partialHit = allowed.find((s) => {
            const sn = normalizeStreetForMatch(s);
            return sn.includes(targetNorm) || targetNorm.includes(sn);
          });
          if (partialHit) matchedStreet = partialHit;
        }
      }
    }

    return res.json({
      ok: true,
      zip,
      city,
      street_raw: streetRaw,
      matched_street: matchedStreet,
      house_number: houseNumber,
      display_name: geo.display_name || '',
      in_delivery_zone: Boolean(zone),
      zone: zone
        ? {
            ...zone,
            min_order: Number(zone.min_order),
            delivery_fee: Number(zone.delivery_fee),
          }
        : null,
      available_zips: activeZones.map((z) => z.zip_code),
    });
  } catch (err) {
    console.error('Reverse geocode error:', err.message || err);
    return res.status(502).json({ error: 'Standort konnte nicht aufgelöst werden. Bitte Adresse manuell wählen.' });
  }
});

const ONLINE_PAYMENT_METHODS = ['paypal', 'stripe', 'apple_pay', 'google_pay', 'klarna', 'visa_mastercard'];
const ALLOWED_PAYMENT_METHODS = ['cash', 'card_door', ...ONLINE_PAYMENT_METHODS];

function isPaymentMethodEnabled(method, settings) {
  // Sicherheitsstufe: Onlinezahlungen bis zu echter, wiederanlauffester Integration gesperrt.
  if (ONLINE_PAYMENT_METHODS.includes(method)) return false;
  const map = {
    cash: settings.pay_cash_enabled,
    card_door: settings.pay_card_door_enabled,
    paypal: settings.pay_paypal_enabled,
    stripe: settings.pay_stripe_enabled,
    apple_pay: settings.pay_apple_pay_enabled,
    google_pay: settings.pay_google_pay_enabled,
    klarna: settings.pay_klarna_enabled,
    visa_mastercard: settings.pay_visa_mastercard_enabled,
  };
  return map[method] !== 'false';
}

// Prepared Online Payment Endpoints (PayPal, Stripe, Apple Pay, Klarna Sofort, Visa/Mastercard)
app.post('/api/payments/prepare', limitPaymentPrepare, (req, res) => {
  return res.status(503).json({error:'Online-Zahlung ist vorübergehend deaktiviert. Bitte bar oder vor Ort mit Karte bezahlen.'});
  const { method, amount } = req.body || {};
  const settings = dbMod.getSettings(true);
  const numericAmount = Number(Number(amount || 0).toFixed(2));
  if (!Number.isFinite(numericAmount) || numericAmount <= 0 || numericAmount > 5000) {
    return res.status(400).json({ error: 'Ungültiger Betrag.' });
  }
  if (!ONLINE_PAYMENT_METHODS.includes(method)) {
    return res.status(400).json({ error: 'Unbekannter Zahlungsanbieter.' });
  }
  if (!isPaymentMethodEnabled(method, settings)) {
    return res.status(400).json({ error: 'Diese Zahlungsart ist aktuell deaktiviert.' });
  }

  const hasStripeKeys = Boolean(
    settings.stripe_publishable_key &&
      settings.stripe_publishable_key.trim() &&
      settings.stripe_secret_key &&
      settings.stripe_secret_key.trim()
  );

  if (method === 'paypal') {
    const hasKeys = Boolean(settings.paypal_client_id && settings.paypal_client_id.trim());
    const ref = `PP-${Date.now()}-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
    registerIssuedPaymentRef(ref, { method: 'paypal', amount: numericAmount, configured: hasKeys });
    return res.json({
      provider: 'paypal',
      mode: hasKeys ? settings.paypal_mode || 'sandbox' : 'demo',
      configured: hasKeys,
      reference: ref,
      amount: numericAmount,
      message: hasKeys
        ? 'PayPal-Checkout bereit.'
        : 'PayPal läuft aktuell im vorbereiteten Testmodus (Client-ID kann in den Admin-Einstellungen hinterlegt werden).',
    });
  }

  if (method === 'stripe') {
    const ref = `STR-${Date.now()}-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
    registerIssuedPaymentRef(ref, { method: 'stripe', amount: numericAmount, configured: hasStripeKeys });
    return res.json({
      provider: 'stripe',
      mode: hasStripeKeys ? settings.stripe_mode || 'test' : 'demo',
      configured: hasStripeKeys,
      reference: ref,
      amount: numericAmount,
      message: hasStripeKeys
        ? 'Stripe-Kartenzahlung bereit.'
        : 'Stripe läuft aktuell im vorbereiteten Testmodus (API-Keys können in den Admin-Einstellungen hinterlegt werden).',
    });
  }

  if (method === 'apple_pay') {
    const hasKeys = Boolean(
      (settings.apple_pay_merchant_id && settings.apple_pay_merchant_id.trim()) || hasStripeKeys
    );
    const ref = `AP-${Date.now()}-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
    registerIssuedPaymentRef(ref, { method: 'apple_pay', amount: numericAmount, configured: hasKeys });
    return res.json({
      provider: 'apple_pay',
      mode: hasKeys ? 'live' : 'demo',
      configured: hasKeys,
      reference: ref,
      amount: numericAmount,
      message: hasKeys
        ? 'Apple Pay bereit.'
        : 'Apple Pay läuft aktuell im Testmodus (Merchant-ID oder Stripe-Keys im Admin hinterlegen).',
    });
  }

  if (method === 'google_pay') {
    const hasKeys = Boolean(hasStripeKeys);
    const ref = `GP-${Date.now()}-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
    registerIssuedPaymentRef(ref, { method: 'google_pay', amount: numericAmount, configured: hasKeys });
    return res.json({
      provider: 'google_pay',
      mode: hasKeys ? 'live' : 'demo',
      configured: hasKeys,
      reference: ref,
      amount: numericAmount,
      message: hasKeys
        ? 'Google Pay bereit.'
        : 'Google Pay läuft aktuell im Testmodus (Stripe-Keys im Admin hinterlegen).',
    });
  }

  if (method === 'klarna') {
    const hasKeys = Boolean(
      (settings.klarna_api_username &&
        settings.klarna_api_username.trim() &&
        settings.klarna_api_password &&
        settings.klarna_api_password.trim()) ||
        hasStripeKeys
    );
    const ref = `KLR-${Date.now()}-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
    registerIssuedPaymentRef(ref, { method: 'klarna', amount: numericAmount, configured: hasKeys });
    return res.json({
      provider: 'klarna',
      mode: hasKeys ? 'live' : 'demo',
      configured: hasKeys,
      reference: ref,
      amount: numericAmount,
      message: hasKeys
        ? 'Klarna Sofort bereit.'
        : 'Klarna Sofort läuft aktuell im Testmodus (Klarna API-Daten oder Stripe-Keys im Admin hinterlegen).',
    });
  }

  if (method === 'visa_mastercard') {
    const hasKeys = Boolean(
      (settings.visa_mastercard_merchant_id && settings.visa_mastercard_merchant_id.trim()) ||
        hasStripeKeys
    );
    const ref = `VM-${Date.now()}-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
    registerIssuedPaymentRef(ref, { method: 'visa_mastercard', amount: numericAmount, configured: hasKeys });
    return res.json({
      provider: 'visa_mastercard',
      mode: hasKeys ? 'live' : 'demo',
      configured: hasKeys,
      reference: ref,
      amount: numericAmount,
      message: hasKeys
        ? 'Visa / Mastercard Zahlung bereit.'
        : 'Visa / Mastercard läuft aktuell im Testmodus (Händler-ID oder Stripe-Keys im Admin hinterlegen).',
    });
  }

  return res.status(400).json({ error: 'Unbekannter Zahlungsanbieter.' });
});

// =========================================================================
// ECHTE STRIPE LIVE CHECKOUT SESSION (Visa, Mastercard, Apple Pay, Klarna)
// =========================================================================
const pendingStripeCheckouts = new Map();
function cleanupPendingStripeCheckouts() {
  const now = Date.now();
  for (const [sid, entry] of pendingStripeCheckouts.entries()) {
    if (!entry || now > entry.expiresAt) pendingStripeCheckouts.delete(sid);
  }
}

function resolvePublicBaseUrl(req) {
  const origin = String(req.headers.origin || '').trim();
  if (/^https?:\/\/[a-zA-Z0-9.-]+(:\d+)?$/.test(origin)) {
    return origin.replace(/\/+$/, '');
  }
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || 'www.pizzeria-feuerstein.de')
    .split(',')[0]
    .trim();
  return `${proto}://${host}`.replace(/\/+$/, '');
}

app.post('/api/payments/stripe/checkout', limitPaymentPrepare, async (req, res) => {
  return res.status(503).json({error:'Online-Zahlung ist vorübergehend deaktiviert. Bitte bar oder vor Ort mit Karte bezahlen.'});
  try {
    cleanupPendingStripeCheckouts();
    const settings = dbMod.getSettings(true);
    const stripeSecret = String(settings.stripe_secret_key || '').trim();
    const isRealStripe = /^sk_(live|test)_/.test(stripeSecret);
    if (!isRealStripe) {
      return res.json({ mode: 'demo' });
    }
    if (!isPaymentMethodEnabled('stripe', settings)) {
      return res.status(400).json({ error: 'Online-Zahlung (Stripe) ist aktuell deaktiviert.' });
    }
    if (settings.accepting_orders !== 'true') {
      return res.status(400).json({
        error: 'Momentan werden leider keine Online-Bestellungen angenommen. Bitte rufen Sie uns an.',
      });
    }
    const schedCheck = evaluateShopOpenStatus(settings);
    if (!schedCheck.isOpen && settings.allow_preorder_when_closed === 'false') {
      return res.status(400).json({
        error: `Wir haben aktuell geschlossen${schedCheck.nextOpenText ? ` – wieder geöffnet ${schedCheck.nextOpenText}` : ''}.`,
      });
    }

    const body = req.body || {};
    const orderType = body.order_type === 'pickup' ? 'pickup' : 'delivery';
    const customerName = String(body.customer_name || '').trim();
    const customerPhone = String(body.customer_phone || '').trim();
    const customerEmail = String(body.customer_email || '').trim();
    const rawStreetName = String(body.street_name || body.street || '').trim();
    const houseNumber = String(body.house_number || '').trim();
    const zipCode = String(body.zip_code || '').trim();
    const cartItems = Array.isArray(body.items) ? body.items : [];

    if (!customerName || !customerPhone) {
      return res.status(400).json({ error: 'Bitte geben Sie Ihren Namen und Ihre Telefonnummer an.' });
    }
    if (cartItems.length === 0) {
      return res.status(400).json({ error: 'Ihr Warenkorb ist leer.' });
    }

    let matchedZone = null;
    if (orderType === 'delivery') {
      if (!zipCode || !rawStreetName || !houseNumber) {
        return res.status(400).json({
          error: 'Für eine Lieferung wählen Sie bitte eine gültige PLZ, Straße und Hausnummer aus.',
        });
      }
      const check = dbMod.validateDeliveryAddress(zipCode, rawStreetName);
      if (!check.valid) {
        return res.status(400).json({ error: check.error });
      }
      matchedZone = check.zone;
    }

// Serverseitige Preisberechnung (100 % manipulationssicher!)
    let subtotal = 0;
    const normalizedItems = [];
    const summaryParts = [];
    for (const ci of cartItems) {
      const qty = Math.max(1, Math.min(50, Number(ci.quantity) || 1));
      if (ci && ci.offer_id) {
        let checked;
        try { checked = validateOfferCartItem(ci); } catch (err) { return res.status(400).json({ error: err.message }); }
        const lineTotal = Number((checked.unitPrice * qty).toFixed(2));
        subtotal += lineTotal;
        normalizedItems.push({ item_id: null, item_name: checked.offer.name, quantity: qty, unit_price: checked.unitPrice, extras_total: 0, line_total: lineTotal });
        summaryParts.push(`${qty}× ${checked.offer.name}`);
        continue;
      }
      const dbItem = dbMod.queryOne('SELECT * FROM menu_items WHERE id = ? AND available = 1', [
        Number(ci.item_id),
      ]);
      if (!dbItem) {
        return res.status(400).json({ error: `Artikel "${ci.item_name || ci.item_id}" ist nicht mehr verfügbar.` });
      }
      let unitPrice = Number(dbItem.base_price);
      let variantLabel = '';
      if (ci.variant_id) {
        const dbVar = dbMod.queryOne('SELECT * FROM item_variants WHERE id = ? AND item_id = ?', [
          Number(ci.variant_id),
          dbItem.id,
        ]);
        if (!dbVar) {
          return res.status(400).json({ error: `Ungültige Variante für "${dbItem.name}".` });
        }
        unitPrice = Number(dbVar.price);
        variantLabel = String(dbVar.label || '');
      }
      const extraCategory = dbMod.queryOne('SELECT slug FROM categories WHERE id = ?', [dbItem.category_id]);
      const extraCategorySlug = extraCategory ? extraCategory.slug : '';
      let extrasTotal = 0;
      const extraIds = Array.isArray(ci.extra_ids) ? ci.extra_ids : [];
      for (const eid of extraIds) {
        const dbExtra = dbMod.queryOne('SELECT * FROM extras WHERE id = ? AND available = 1', [Number(eid)]);
        if (dbExtra) extrasTotal += resolveExtraPriceForVariant(dbExtra, variantLabel, extraCategorySlug);
      }
      const lineTotal = Number(((unitPrice + extrasTotal) * qty).toFixed(2));
      subtotal += lineTotal;
      normalizedItems.push({
        item_id: dbItem.id,
        item_name: dbItem.name,
        quantity: qty,
        unit_price: unitPrice,
        extras_total: extrasTotal,
        line_total: lineTotal,
      });
      summaryParts.push(`${qty}× ${dbItem.name}`);
    }
    subtotal = Number(subtotal.toFixed(2));

    let deliveryFee = 0;
    if (orderType === 'delivery' && matchedZone) {
      if (subtotal < Number(matchedZone.min_order)) {
        return res.status(400).json({
          error: `Der Mindestbestellwert für PLZ ${zipCode} beträgt ${Number(matchedZone.min_order)
            .toFixed(2)
            .replace('.', ',')} €.`,
        });
      }
      deliveryFee = Number(matchedZone.delivery_fee);
    }

    const pickupDiscountEnabled = settings.pickup_discount_enabled !== 'false';
    const pickupDiscountPct = pickupDiscountEnabled
      ? Math.max(0, Math.min(50, Number(settings.pickup_discount_percent || 0)))
      : 0;
    const deliveryDiscountEnabled = settings.delivery_discount_enabled === 'true';
    const deliveryDiscountPct = deliveryDiscountEnabled
      ? Math.max(0, Math.min(50, Number(settings.delivery_discount_percent || 0)))
      : 0;
    const discountPercent = orderType === 'pickup' ? pickupDiscountPct : deliveryDiscountPct;
    const discountAmount =
      discountPercent > 0 ? Number(((subtotal * discountPercent) / 100).toFixed(2)) : 0;

    const loggedCustomer = getCustomerFromReq(req);
    let matchedCustomer = loggedCustomer;
    if (!matchedCustomer) {
      const candidate = findCustomerByPhoneOrEmail(customerPhone, customerEmail);
      if (candidate && String(candidate.email || '').toLowerCase().endsWith('@kunde.local')) {
        matchedCustomer = candidate;
      }
    }
    const subtotalAfterModeDisc = Number(Math.max(0, subtotal - discountAmount).toFixed(2));
    let stampRewardDiscount = 0;
    if (matchedCustomer && body.apply_stamp_reward !== false) {
      const calcStamp = computeStampDiscountForOrder(
        normalizedItems,
        subtotalAfterModeDisc,
        settings,
        matchedCustomer
      );
      if (calcStamp.applied && calcStamp.discount > 0) {
        stampRewardDiscount = calcStamp.discount;
      }
    }

    const total = Number(
      Math.max(0, subtotal - discountAmount - stampRewardDiscount + deliveryFee).toFixed(2)
    );
    const amountCents = Math.round(total * 100);
    if (amountCents < 50) {
      return res.status(400).json({
        error: 'Für Online-Kartenzahlung (Stripe) muss der Rechnungsbetrag mindestens 0,50 € betragen.',
      });
    }

    const baseUrl = resolvePublicBaseUrl(req);
    const itemDesc = summaryParts.join(', ').slice(0, 220) || 'Frische Speisen aus Bremen';
    const form = new URLSearchParams();
    form.set('mode', 'payment');
    form.set('locale', 'de');
    form.set('success_url', `${baseUrl}/?stripe_session_id={CHECKOUT_SESSION_ID}`);
    form.set('cancel_url', `${baseUrl}/?stripe_cancel=1`);
    form.set('line_items[0][price_data][currency]', 'eur');
    form.set('line_items[0][price_data][unit_amount]', String(amountCents));
    form.set('line_items[0][price_data][product_data][name]', 'Pizzeria Feuerstein – Online-Bestellung');
    form.set('line_items[0][price_data][product_data][description]', itemDesc);
    form.set('line_items[0][quantity]', '1');
    if (customerEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customerEmail)) {
      form.set('customer_email', customerEmail);
    }
    form.set('metadata[customer_name]', customerName.slice(0, 100));
    form.set('metadata[customer_phone]', customerPhone.slice(0, 40));
    form.set('metadata[order_type]', orderType);

    const stripeRes = await fetch('https://api.stripe.com/v1/checkout/sessions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${stripeSecret}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: form.toString(),
    });
    const stripeData = await stripeRes.json();
    if (!stripeRes.ok || !stripeData.url || !stripeData.id) {
      const msg =
        (stripeData && stripeData.error && stripeData.error.message) ||
        'Stripe Checkout konnte nicht gestartet werden. Bitte Stripe-Key im Admin prüfen.';
      return res.status(502).json({ error: msg });
    }

    pendingStripeCheckouts.set(stripeData.id, {
      payload: body,
      total,
      expiresAt: Date.now() + 2 * 60 * 60 * 1000,
    });

    return res.json({
      mode: 'stripe_checkout',
      sessionId: stripeData.id,
      checkoutUrl: stripeData.url,
      amount: total,
    });
  } catch (err) {
    console.error('[Stripe Checkout Error]', err);
    return res.status(500).json({ error: 'Stripe-Verbindung fehlgeschlagen. Bitte erneut versuchen.' });
  }
});

app.post('/api/payments/stripe/verify', limitPaymentPrepare, async (req, res) => {
  return res.status(503).json({error:'Online-Zahlung ist vorübergehend deaktiviert. Bitte bar oder vor Ort mit Karte bezahlen.'});
  try {
    cleanupPendingStripeCheckouts();
    const sessionId = String((req.body && req.body.session_id) || '').trim();
    if (!/^cs_(live|test)_[a-zA-Z0-9_]+$/.test(sessionId)) {
      return res.status(400).json({ error: 'Ungültige Stripe-Session-ID.' });
    }

    // Falls diese Stripe-Zahlung bereits in eine Bestellung umgewandelt wurde → bestehende Bestellung zurückgeben!
    const existingOrder = dbMod.queryOne('SELECT * FROM orders WHERE payment_ref = ? LIMIT 1', [sessionId]);
    if (existingOrder) {
      const items = dbMod.queryAll('SELECT * FROM order_items WHERE order_id = ?', [existingOrder.id]);
      return res.json({
        already_completed: true,
        order: { ...existingOrder, items },
      });
    }

    const settings = dbMod.getSettings(true);
    const stripeSecret = String(settings.stripe_secret_key || '').trim();
    if (!/^sk_(live|test)_/.test(stripeSecret)) {
      return res.status(400).json({ error: 'Stripe ist serverseitig nicht konfiguriert.' });
    }

    const stripeRes = await fetch(
      `https://api.stripe.com/v1/checkout/sessions/${encodeURIComponent(sessionId)}`,
      {
        method: 'GET',
        headers: { Authorization: `Bearer ${stripeSecret}` },
      }
    );
    const stripeData = await stripeRes.json();
    if (!stripeRes.ok || !stripeData || stripeData.id !== sessionId) {
      return res.status(400).json({ error: 'Stripe-Zahlung konnte nicht verifiziert werden.' });
    }
    if (stripeData.payment_status !== 'paid') {
      return res.status(400).json({ error: 'Die Stripe-Zahlung wurde noch nicht abgeschlossen.' });
    }

    const paidEur = Number((Number(stripeData.amount_total || 0) / 100).toFixed(2));
    registerIssuedPaymentRef(sessionId, {
      method: 'stripe',
      amount: paidEur,
      configured: true,
    });

    const pending = pendingStripeCheckouts.get(sessionId);
    if (pending) pendingStripeCheckouts.delete(sessionId);

    return res.json({
      verified: true,
      payment_ref: sessionId,
      paid_amount: paidEur,
      payload: pending ? pending.payload : null,
    });
  } catch (err) {
    console.error('[Stripe Verify Error]', err);
    return res.status(500).json({ error: 'Stripe-Verifizierung fehlgeschlagen.' });
  }
});

function parseHHMMToMinutes(hhmm) {
  const m = String(hhmm || '').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

function getBerlinNowParts() {
  const now = new Date();
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Berlin',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  const parts = fmt.formatToParts(now);
  const map = {};
  parts.forEach((p) => {
    map[p.type] = p.value;
  });
  const dowMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
  const dow = dowMap[map.weekday] !== undefined ? dowMap[map.weekday] : now.getDay();
  const h = Number(map.hour) % 24;
  const m = Number(map.minute) || 0;
  return { dow, minutes: h * 60 + m };
}

function evaluateShopOpenStatus(settings) {
  if (settings.auto_schedule_enabled === 'false') {
    return { isOpen: true, nextOpenText: '' };
  }
  let schedule = [];
  try {
    schedule = JSON.parse(settings.opening_schedule || '[]');
  } catch (_e) {
    return { isOpen: true, nextOpenText: '' };
  }
  if (!Array.isArray(schedule) || schedule.length === 0) {
    return { isOpen: true, nextOpenText: '' };
  }
  const byDow = {};
  schedule.forEach((d) => {
    byDow[Number(d.dow)] = d;
  });

  const { dow, minutes } = getBerlinNowParts();
  const today = byDow[dow];
  if (today && !today.closed) {
    const openMin = parseHHMMToMinutes(today.open);
    const closeMin = parseHHMMToMinutes(today.close);
    if (openMin !== null && closeMin !== null && minutes >= openMin && minutes < closeMin) {
      return { isOpen: true, closeTime: today.close };
    }
  }
  // Find next open slot
  for (let offset = 0; offset <= 7; offset++) {
    const checkDow = (dow + offset) % 7;
    const entry = byDow[checkDow];
    if (!entry || entry.closed) continue;
    const openMin = parseHHMMToMinutes(entry.open);
    if (openMin === null) continue;
    if (offset === 0 && minutes >= openMin) continue;
    return {
      isOpen: false,
      nextOpenText: offset === 0 ? `heute ab ${entry.open} Uhr` : `${entry.day} ab ${entry.open} Uhr`,
    };
  }
  return { isOpen: false, nextOpenText: '' };
}

// Place new customer order
app.post('/api/orders', limitOrderSubmit, (req, res) => {
  try {
    const settings = dbMod.getSettings(false);
    if (settings.accepting_orders !== 'true') {
      return res.status(400).json({
        error: 'Momentan werden leider keine Online-Bestellungen angenommen. Bitte rufen Sie uns an.',
      });
    }
    const schedCheck = evaluateShopOpenStatus(settings);
    if (!schedCheck.isOpen && settings.allow_preorder_when_closed === 'false') {
      return res.status(400).json({
        error: `Wir haben aktuell geschlossen${schedCheck.nextOpenText ? ` – wieder geöffnet ${schedCheck.nextOpenText}` : ''}.`,
      });
    }

    const body = req.body || {};
    const orderType = body.order_type === 'pickup' ? 'pickup' : 'delivery';
    const customerName = String(body.customer_name || '').trim();
    const customerPhone = String(body.customer_phone || '').trim();
    const customerEmail = String(body.customer_email || '').trim();
    const rawStreetName = String(body.street_name || body.street || '').trim();
    const houseNumber = String(body.house_number || '').trim();
    const zipCode = String(body.zip_code || '').trim();
    let city = String(body.city || 'Bremen').trim();
    const floorBell = String(body.floor_bell || '').trim();
    const notes = String(body.notes || '').trim();
    const requestedTime = String(body.requested_time || 'Schnellstmöglich').trim();
    const paymentMethod = ALLOWED_PAYMENT_METHODS.includes(body.payment_method)
      ? body.payment_method
      : 'cash';
    if (!isPaymentMethodEnabled(paymentMethod, settings)) {
      return res.status(400).json({
        error: 'Die gewählte Zahlungsart ist aktuell deaktiviert. Bitte eine andere Zahlungsart wählen.',
      });
    }
    const paymentRef = String(body.payment_ref || '').trim();
    const cartItems = Array.isArray(body.items) ? body.items : [];

    if (!customerName || !customerPhone) {
      return res.status(400).json({ error: 'Bitte geben Sie Ihren Namen und Ihre Telefonnummer an.' });
    }
    if (cartItems.length === 0) {
      return res.status(400).json({ error: 'Ihr Warenkorb ist leer.' });
    }

    // Sperrlisten- & Kundenblockierungs-Prüfung (Konto, Telefonnummer oder E-Mail)
    const reqCustForBlock = getCustomerFromReq(req);
    const blockCheck = findActiveCustomerBlock({
      customerId: reqCustForBlock ? reqCustForBlock.id : 0,
      phone: customerPhone,
      email: customerEmail || (reqCustForBlock ? reqCustForBlock.email : ''),
    });
    if (blockCheck.blocked) {
      return res.status(403).json({
        error:
          'Online-Bestellungen sind für dieses Konto bzw. diese Telefonnummer derzeit gesperrt. Bei Fragen wenden Sie sich bitte telefonisch an das Restaurant.',
      });
    }

    // Optional SMS-OTP verification (ONLY enforced when otp_enabled === 'true' in Admin Settings)
    if (settings.otp_enabled === 'true') {
      const otpToken = String(body.otp_token || '').trim();
      const phoneNorm = notifyMod.normalizePhoneE164(customerPhone);
      if (!otpToken) {
        return res.status(400).json({
          error: 'Bitte bestätigen Sie zuerst Ihre Handynummer mit dem SMS-OTP-Code.',
        });
      }
      const validOtp = dbMod.queryOne(
        'SELECT * FROM otp_codes WHERE phone_norm = ? AND verify_token = ? AND verified = 1 ORDER BY id DESC LIMIT 1',
        [phoneNorm, otpToken]
      );
      if (!validOtp || new Date(validOtp.expires_at).getTime() < Date.now()) {
        return res.status(400).json({
          error: 'Ihr SMS-Bestätigungscode ist ungültig oder abgelaufen. Bitte fordern Sie einen neuen Code an.',
        });
      }
    }

    // Strict Delivery Zone (PLZ + Straße) validation!
    let matchedZone = null;
    let matchedStreetName = '';
    let finalStreet = rawStreetName;
    let finalHouseNo = houseNumber;

    if (orderType === 'delivery') {
      if (!zipCode || !rawStreetName) {
        return res.status(400).json({
          error: 'Für eine Lieferung wählen Sie bitte eine gültige PLZ und Straße aus unserem Liefergebiet.',
        });
      }
      // If street_name wasn't passed separately and street contains trailing house number, try splitting
      let streetToCheck = rawStreetName;
      if (!finalHouseNo && !body.street_name) {
        const m = rawStreetName.match(/^(.+?)\s+(\d+[a-zA-Z0-9\-\/]*)$/);
        if (m) {
          streetToCheck = m[1].trim();
          finalHouseNo = m[2].trim();
        }
      }
      if (!finalHouseNo) {
        return res.status(400).json({ error: 'Bitte geben Sie Ihre Hausnummer an.' });
      }
      const check = dbMod.validateDeliveryAddress(zipCode, streetToCheck);
      if (!check.valid) {
        return res.status(400).json({ error: check.error });
      }
      matchedZone = check.zone;
      matchedStreetName = check.matchedStreet;
      city = matchedZone.city || city;
      finalStreet = `${check.matchedStreet} ${finalHouseNo}`.trim();
    }

    // Build category slug & discount lookup
    const allCats = dbMod.queryAll('SELECT id, slug, discount_percent, discount_valid_from, discount_valid_until FROM categories');
    const catSlugById = {};
    const catDiscountById = {};
    allCats.forEach((c) => {
      catSlugById[c.id] = c.slug;
      const configured = Math.max(0, Math.min(90, Number(c.discount_percent || 0)));
      catDiscountById[c.id] = isDiscountDateRangeActive(c.discount_valid_from, c.discount_valid_until) ? configured : 0;
    });

    // Recalculate prices 100% server-side from DB (Client-Preise/Rabatte werden komplett ignoriert!)
    if (cartItems.length > 60) {
      return res.status(400).json({ error: 'Zu viele Positionen in einer Bestellung (max. 60).' });
    }
    const normalizedItems = [];
    let subtotal = 0;

    for (const ci of cartItems) {
      const rawQty = Number(ci && ci.quantity);
      if (!Number.isInteger(rawQty) || rawQty < 1 || rawQty > 50) {
        return res.status(400).json({
          error: 'Ungültige Artikelmenge im Warenkorb (nur ganze Zahlen von 1 bis 50 erlaubt).',
        });
      }
      const qty = rawQty;
      if (ci && ci.offer_id) {
        const checked = validateOfferCartItem(ci);
        const lineTotal = Number((checked.unitPrice * qty).toFixed(2));
        subtotal += lineTotal;
        normalizedItems.push({
          item_id: null,
          category_id: null,
          item_code: '',
          item_name: checked.offer.name,
          raw_item_name: checked.offer.name,
          variant_label: '',
          unit_price: checked.unitPrice,
          quantity: qty,
          extras: checked.summaries,
          item_note: String(ci.item_note || '').trim().slice(0, 200),
          tax_rate: 7,
          line_total: lineTotal,
        });
        continue;
      }
      const dbItem = dbMod.queryOne('SELECT * FROM menu_items WHERE id = ?', [Number(ci.item_id)]);
      if (!dbItem || !dbItem.available) {
        return res.status(400).json({
          error: `Ein Artikel im Warenkorb (${ci.item_name || 'Unbekannt'}) ist leider nicht mehr verfügbar.`,
        });
      }

      const catSlug = catSlugById[dbItem.category_id] || '';
      const taxRate = catSlug === 'getraenke' ? 19 : 7;

      let variantLabel = '';
      let unitPrice = 0;
      if (ci.variant_id) {
        const dbVar = dbMod.queryOne('SELECT * FROM item_variants WHERE id = ? AND item_id = ?', [
          Number(ci.variant_id),
          dbItem.id,
        ]);
        if (dbVar) {
          variantLabel = dbVar.label;
          unitPrice = Number(dbVar.price);
        }
      }
      if (!variantLabel) {
        const firstVar = dbMod.queryOne(
          'SELECT * FROM item_variants WHERE item_id = ? ORDER BY sort_order ASC, id ASC LIMIT 1',
          [dbItem.id]
        );
        if (firstVar) {
          variantLabel = firstVar.label;
          unitPrice = Number(firstVar.price);
        }
      }
      if (!Number.isFinite(unitPrice) || unitPrice <= 0) {
        return res.status(400).json({
          error: `Für „${dbItem.name}“ konnte kein gültiger Preis ermittelt werden.`,
        });
      }

      const resolvedExtras = [];
      let extrasSum = 0;
      const rawExtraIds = Array.isArray(ci.extra_ids) ? ci.extra_ids : [];
      const uniqueExtraIds = Array.from(
        new Set(rawExtraIds.map((x) => Number(x)).filter((x) => Number.isInteger(x) && x > 0))
      ).slice(0, 20);
      for (const exId of uniqueExtraIds) {
        const dbEx = dbMod.queryOne('SELECT * FROM extras WHERE id = ? AND available = 1', [exId]);
        if (dbEx) {
          const resolvedPrice = resolveExtraPriceForVariant(dbEx, variantLabel, catSlug);
          extrasSum += resolvedPrice;
          resolvedExtras.push({ id: dbEx.id, name: dbEx.name, price: resolvedPrice });
        }
      }

      const configuredItemDisc = Math.max(0, Math.min(90, Number(dbItem.discount_percent || 0)));
      const itemDisc = isDiscountDateRangeActive(dbItem.discount_valid_from, dbItem.discount_valid_until) ? configuredItemDisc : 0;
      const catDisc = catDiscountById[dbItem.category_id] || 0;
      const effDisc = itemDisc > 0 ? itemDisc : catDisc;
      const discountedUnitPrice =
        effDisc > 0 ? Number((unitPrice * (1 - effDisc / 100)).toFixed(2)) : unitPrice;
      if (!Number.isFinite(discountedUnitPrice) || discountedUnitPrice <= 0) {
        return res.status(400).json({ error: `Ungültiger Artikelpreis für „${dbItem.name}“.` });
      }

      const lineTotal = Number(((discountedUnitPrice + extrasSum) * qty).toFixed(2));
      if (!Number.isFinite(lineTotal) || lineTotal <= 0) {
        return res.status(400).json({ error: `Ungültige Zeilensumme für „${dbItem.name}“.` });
      }
      subtotal += lineTotal;

      normalizedItems.push({
        item_id: dbItem.id,
        category_id: dbItem.category_id,
        // WICHTIG für WinOrder: Niemals interne sort_order oder DB-ID als Artikelnummer senden
        // (sonst ordnet WinOrder z. B. Pizza Salami #2 falsch als Insalata Tonno #2 zu!).
        // Nur senden, wenn eine echte WinOrder-Artikelnummer beim Gericht hinterlegt ist.
        item_code: String(dbItem.winorder_article_no || '').trim(),
        item_name: effDisc > 0 ? `${dbItem.name} (-${effDisc}%)` : dbItem.name,
        raw_item_name: dbItem.name,
        variant_label: variantLabel,
        unit_price: discountedUnitPrice,
        quantity: qty,
        extras: resolvedExtras,
        item_note: String(ci.item_note || '').trim().slice(0, 200),
        tax_rate: taxRate,
        line_total: lineTotal,
      });
    }

    subtotal = Number(subtotal.toFixed(2));
    if (!Number.isFinite(subtotal) || subtotal <= 0) {
      return res.status(400).json({ error: 'Ungültige Bestellsumme. Bitte Artikel prüfen.' });
    }
    const minOrder =
      orderType === 'delivery'
        ? Number((matchedZone && matchedZone.min_order) || settings.min_order_delivery || 18)
        : 0;
    if (orderType === 'delivery' && subtotal < minOrder) {
      return res.status(400).json({
        error: `Der Mindestbestellwert für PLZ ${zipCode} beträgt ${minOrder.toFixed(2).replace('.', ',')} € (aktuell ${subtotal.toFixed(2).replace('.', ',')} €).`,
      });
    }

    const deliveryFee =
      orderType === 'delivery'
        ? Number(matchedZone ? matchedZone.delivery_fee : settings.delivery_fee || 1.0)
        : 0;
    const rawDiscountPct =
      orderType === 'pickup'
        ? Number(settings.pickup_discount_percent ?? 10)
        : Number(settings.delivery_discount_percent ?? 0);
    const discountPercent = Number.isFinite(rawDiscountPct)
      ? Math.max(0, Math.min(80, rawDiscountPct))
      : 0;
    const discountAmount =
      discountPercent > 0 ? Number((subtotal * (discountPercent / 100)).toFixed(2)) : 0;

    // Kundenkonto ermitteln:
    // - Eingeloggte Online-Kunden: immer volle Rechte
    // - Nicht eingeloggte Bestellungen: nur reine Kassenkunden (@kunde.local) dürfen per Telefonnummer zugeordnet werden
    //   (Schutz: Niemand kann per fremder Telefonnummer die Prämie eines Online-Kontos stehlen!)
    const loggedCustomer = getCustomerFromReq(req);
    let matchedCustomer = loggedCustomer;
    if (!matchedCustomer) {
      const candidate = findCustomerByPhoneOrEmail(customerPhone, customerEmail);
      if (candidate && String(candidate.email || '').toLowerCase().endsWith('@kunde.local')) {
        matchedCustomer = candidate;
      }
    }
    const linkedCustomerId = matchedCustomer ? Number(matchedCustomer.id) : 0;

    // Stempelkarten-Prämie / Gratis-Artikel automatisch von der Rechnung abziehen (nur aus echter DB!)
    const subtotalAfterModeDisc = Number(Math.max(0, subtotal - discountAmount).toFixed(2));
    let stampRewardApplied = 0;
    let stampRewardDiscount = 0;
    let stampRewardLabel = '';
    if (matchedCustomer && body.apply_stamp_reward !== false) {
      const calcStamp = computeStampDiscountForOrder(
        normalizedItems,
        subtotalAfterModeDisc,
        settings,
        matchedCustomer
      );
      if (calcStamp.applied && calcStamp.discount > 0) {
        stampRewardApplied = 1;
        stampRewardDiscount = calcStamp.discount;
        stampRewardLabel = calcStamp.label;
      }
    }

    const total = Number(
      Math.max(0, subtotal - discountAmount - stampRewardDiscount + deliveryFee).toFixed(2)
    );
    // Harte 0-Euro-Sperre: Niemals eine 0,00-€-Bestellung erlauben, außer eine echte DB-Stempelprämie deckt sie!
    if (total <= 0 && !stampRewardApplied) {
      return res.status(400).json({ error: 'Ungültiger Rechnungsbetrag (0,00 € nicht zulässig).' });
    }
    const estimatedMin =
      orderType === 'delivery'
        ? Number(settings.estimated_delivery_min || 40)
        : Number(settings.estimated_pickup_min || 20);

    // Zahlungsstatus serverseitig verifizieren (kein Fake-payment_ref möglich!)
    let paymentStatus = 'pay_on_delivery';
    let verifiedPaymentRef = '';
    if (ONLINE_PAYMENT_METHODS.includes(paymentMethod)) {
      if (paymentRef) {
        const dupOrder = dbMod.queryOne('SELECT id FROM orders WHERE payment_ref = ? LIMIT 1', [paymentRef]);
        if (dupOrder) {
          return res.status(409).json({ error: 'Diese Online-Zahlung wurde bereits einer Bestellung zugeordnet.' });
        }
      }
      const issued = paymentRef ? issuedPaymentRefs.get(paymentRef) : null;
      if (!issued || Date.now() > issued.expiresAt || issued.method !== paymentMethod) {
        return res.status(400).json({
          error: 'Ungültige oder abgelaufene Zahlungsreferenz. Bitte Zahlung erneut starten.',
        });
      }
      if (Math.abs(issued.amount - total) > 0.05) {
        return res.status(400).json({
          error: 'Der Zahlungsbetrag stimmt nicht mit der serverseitig berechneten Bestellsumme überein.',
        });
      }
      verifiedPaymentRef = paymentRef;
      paymentStatus = issued.configured ? 'paid_online' : 'paid_test';
    }

    const fullOrder = dbMod.atomicPersist(() => {
    const nowIso = new Date().toISOString();
    const orderNumber = dbMod.generateOrderNumber();
    const receiptNums = dbMod.getNextReceiptNumbers(customerPhone);

    // Stempel-Berechnung (wenn Stempelkarte aktiv & Mindestbestellwert erreicht)
    const stampEnabled = settings.stamp_card_enabled === 'true';
    const stampGoal = Math.max(2, Number(settings.stamp_card_goal || 10));
    const stampMinOrder = Math.max(0, Number(settings.stamp_card_min_order || 15));
    const shouldAwardStamp = Boolean(
      matchedCustomer && stampEnabled && subtotal >= stampMinOrder && total > 0
    );

    const orderId = dbMod.run(
      `INSERT INTO orders (
        order_number, status, order_type, customer_id, customer_name, customer_phone, customer_email,
        street, house_number, zip_code, city, floor_bell, notes, requested_time,
        payment_method, payment_status, payment_ref,
        subtotal, discount_percent, discount_amount, delivery_fee, total,
        stamp_awarded, stamp_reward_applied, stamp_reward_discount, stamp_reward_label,
        estimated_minutes, promised_time, accepted_at,
        re_number, an_number, customer_no, created_at, updated_at
      ) VALUES (?, 'new', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', ?, ?, ?, ?, ?)`,
      [
        orderNumber,
        orderType,
        linkedCustomerId,
        customerName,
        customerPhone,
        customerEmail,
        finalStreet,
        finalHouseNo,
        zipCode,
        city,
        floorBell,
        notes,
        requestedTime,
        paymentMethod,
        paymentStatus,
        verifiedPaymentRef,
        subtotal,
        discountPercent,
        discountAmount,
        deliveryFee,
        total,
        shouldAwardStamp ? 1 : 0,
        stampRewardApplied,
        stampRewardDiscount,
        stampRewardLabel,
        estimatedMin,
        receiptNums.re_number,
        receiptNums.an_number,
        receiptNums.customer_no,
        nowIso,
        nowIso,
      ]
    );

    // Stempel & Gratis-Prämien im Kundenkonto aktualisieren + protokollieren
    if (matchedCustomer && (stampRewardApplied || shouldAwardStamp)) {
      let curStamps = Number(matchedCustomer.stamp_balance || 0);
      let curVouchers = Number(matchedCustomer.reward_vouchers || 0);
      let resetCustomReward = false;

      if (stampRewardApplied) {
        curVouchers = Math.max(0, curVouchers - 1);
        if (curVouchers === 0 && Number(matchedCustomer.reward_item_id || 0) > 0) {
          resetCustomReward = true;
        }
        dbMod.run(
          `INSERT INTO stamp_logs (customer_id, delta_stamps, delta_vouchers, amount_eur, source, note, created_at)
           VALUES (?, 0, -1, ?, 'online', ?, ?)`,
          [
            matchedCustomer.id,
            stampRewardDiscount,
            `Automatisch auf Bestellung ${orderNumber} abgezogen: ${stampRewardLabel}`,
            nowIso,
          ]
        );
      }

      if (shouldAwardStamp) {
        curStamps += 1;
        let gainedVoucher = 0;
        if (curStamps >= stampGoal) {
          gainedVoucher = Math.floor(curStamps / stampGoal);
          curStamps = curStamps % stampGoal;
          curVouchers += gainedVoucher;
        }
        dbMod.run(
          `INSERT INTO stamp_logs (customer_id, delta_stamps, delta_vouchers, amount_eur, source, note, created_at)
           VALUES (?, 1, ?, ?, 'online', ?, ?)`,
          [
            matchedCustomer.id,
            gainedVoucher,
            total,
            gainedVoucher > 0
              ? `Stempel +1 durch ${orderNumber} → Karte voll! +${gainedVoucher} Gratis-Prämie freigeschaltet`
              : `Stempel +1 durch Bestellung ${orderNumber}`,
            nowIso,
          ]
        );
      }

      dbMod.run(
        `UPDATE customers
         SET stamp_balance = ?,
             reward_vouchers = ?,
             reward_item_id = CASE WHEN ? = 1 THEN 0 ELSE reward_item_id END,
             reward_item_name = CASE WHEN ? = 1 THEN '' ELSE reward_item_name END,
             reward_value_eur = CASE WHEN ? = 1 THEN 0 ELSE reward_value_eur END,
             updated_at = ?
         WHERE id = ?`,
        [
          curStamps,
          curVouchers,
          resetCustomReward ? 1 : 0,
          resetCustomReward ? 1 : 0,
          resetCustomReward ? 1 : 0,
          nowIso,
          matchedCustomer.id,
        ]
      );
    }

    // Optional: Eingeloggte Kundendaten für die nächste Bestellung automatisch aktualisieren
    if (loggedCustomer && body.save_profile !== false) {
      const nameParts = customerName.trim().split(/\s+/);
      const updFirst = nameParts[0] || loggedCustomer.first_name;
      const updLast = nameParts.length > 1 ? nameParts.slice(1).join(' ') : loggedCustomer.last_name;
      dbMod.run(
        `UPDATE customers
         SET first_name = ?,
             last_name = ?,
             phone = CASE WHEN ? != '' THEN ? ELSE phone END,
             street_name = CASE WHEN ? = 'delivery' AND ? != '' THEN ? ELSE street_name END,
             house_number = CASE WHEN ? = 'delivery' AND ? != '' THEN ? ELSE house_number END,
             zip_code = CASE WHEN ? = 'delivery' AND ? != '' THEN ? ELSE zip_code END,
             city = CASE WHEN ? = 'delivery' AND ? != '' THEN ? ELSE city END,
             floor_bell = CASE WHEN ? = 'delivery' THEN ? ELSE floor_bell END,
             delivery_notes = CASE WHEN ? != '' THEN ? ELSE delivery_notes END,
             updated_at = ?
         WHERE id = ?`,
        [
          updFirst,
          updLast,
          customerPhone,
          customerPhone,
          orderType,
          matchedStreetName || '',
          matchedStreetName || '',
          orderType,
          finalHouseNo,
          finalHouseNo,
          orderType,
          zipCode,
          zipCode,
          orderType,
          city,
          city,
          orderType,
          floorBell,
          notes,
          notes,
          nowIso,
          loggedCustomer.id,
        ]
      );
    }

    for (const item of normalizedItems) {
      dbMod.run(
        `INSERT INTO order_items (
          order_id, item_id, item_code, item_name, variant_label, unit_price, quantity, extras_json, item_note, tax_rate, line_total
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          orderId,
          item.item_id,
          item.item_code,
          item.item_name,
          item.variant_label,
          item.unit_price,
          item.quantity,
          JSON.stringify(item.extras),
          item.item_note,
          item.tax_rate,
          item.line_total,
        ]
      );
    }

    return dbMod.getOrderWithItems(dbMod.queryOne('SELECT * FROM orders WHERE id = ?', [orderId]));
    });
    if (verifiedPaymentRef) issuedPaymentRefs.delete(verifiedPaymentRef);

    // Eine gespeicherte Bestellung darf durch Fehler in Zusatzdiensten nicht als fehlgeschlagen erscheinen.
    try { broadcastAdmin('new_order', fullOrder); } catch (err) { console.error('Order broadcast error:', err.message); }
    try {
      const fullSettings = dbMod.getSettings(true);
      notifyMod.sendOrderNotifications(fullSettings, fullOrder, 'created').catch((err) => {
        console.error('Notification error (created):', err.message);
      });
    } catch (err) { console.error('Notification error (created):', err.message); }

    res.status(201).json({ order: fullOrder });
  } catch (err) {
    console.error('Order creation error:', err);
    res.status(500).json({ error: 'Bestellung konnte nicht gespeichert werden.' });
  }
});

// ============================================================
// CUSTOMER ACCOUNTS (Registrierung, Login, Gespeicherte Daten & Bestellhistorie)
// ============================================================
function hashCustomerPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function verifyCustomerPassword(password, storedHash) {
  const parts = String(storedHash || '').split(':');
  if (parts.length !== 2) return false;
  const [salt, expectedHex] = parts;
  const derivedBuf = crypto.scryptSync(String(password), salt, 64);
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (derivedBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(derivedBuf, expectedBuf);
}

function createCustomerSession(customerId) {
  const token = crypto.randomBytes(32).toString('hex');
  const nowIso = new Date().toISOString();
  const expIso = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();
  dbMod.run(
    'INSERT INTO customer_sessions (token, customer_id, expires_at, created_at) VALUES (?, ?, ?, ?)',
    [token, Number(customerId), expIso, nowIso]
  );
  dbMod.persist();
  return token;
}

function extractCustomerToken(req) {
  const h = String(req.headers['x-customer-token'] || '').trim();
  if (h) return h;
  const auth = String(req.headers.authorization || '').trim();
  if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
  const q = String((req.query && req.query.customer_token) || '').trim();
  if (q) return q;
  return '';
}

function getCustomerFromReq(req) {
  const token = extractCustomerToken(req);
  if (!token) return null;
  const sess = dbMod.queryOne('SELECT * FROM customer_sessions WHERE token = ?', [token]);
  if (!sess) return null;
  if (new Date(sess.expires_at).getTime() < Date.now()) {
    dbMod.run('DELETE FROM customer_sessions WHERE token = ?', [token]);
    dbMod.persist();
    return null;
  }
  const cust = dbMod.queryOne('SELECT * FROM customers WHERE id = ?', [sess.customer_id]) || null;
  if (!cust || Number(cust.is_blocked || 0) === 1) {
    dbMod.run('DELETE FROM customer_sessions WHERE token = ?', [token]);
    dbMod.persist();
    return null;
  }
  return cust;
}

function normalizePhoneKey(raw) {
  const digits = String(raw || '').replace(/\D+/g, '');
  if (!digits) return '';
  if (digits.startsWith('0049')) return '0' + digits.slice(4);
  if (digits.startsWith('49') && digits.length >= 10) return '0' + digits.slice(2);
  return digits;
}

function findActiveCustomerBlock({ customerId = 0, phone = '', email = '' } = {}) {
  const cid = Number(customerId || 0);
  if (cid > 0) {
    const c = dbMod.queryOne('SELECT id, is_blocked, blocked_reason FROM customers WHERE id = ?', [cid]);
    if (c && Number(c.is_blocked || 0) === 1) {
      return { blocked: true, source: 'customer', reason: c.blocked_reason || '' };
    }
  }
  const phoneNorm = normalizePhoneKey(phone);
  if (phoneNorm && phoneNorm.length >= 6) {
    const byPhone = dbMod.queryOne('SELECT id, reason FROM blocked_entries WHERE phone_norm = ?', [phoneNorm]);
    if (byPhone) {
      return { blocked: true, source: 'phone', reason: byPhone.reason || '' };
    }
  }
  const emailLow = String(email || '').trim().toLowerCase();
  if (emailLow) {
    const byEmail = dbMod.queryOne('SELECT id, reason FROM blocked_entries WHERE LOWER(email) = ?', [emailLow]);
    if (byEmail) {
      return { blocked: true, source: 'email', reason: byEmail.reason || '' };
    }
    const custByEmail = dbMod.queryOne('SELECT id, is_blocked, blocked_reason FROM customers WHERE LOWER(email) = ?', [emailLow]);
    if (custByEmail && Number(custByEmail.is_blocked || 0) === 1) {
      return { blocked: true, source: 'customer', reason: custByEmail.blocked_reason || '' };
    }
  }
  return { blocked: false };
}

function findCustomerByPhoneOrEmail(phone, email) {
  const emailLower = String(email || '').trim().toLowerCase();
  if (emailLower && !emailLower.endsWith('@kunde.local')) {
    const byMail = dbMod.queryOne('SELECT * FROM customers WHERE LOWER(TRIM(email)) = ?', [emailLower]);
    if (byMail) return byMail;
  }
  const targetPhone = normalizePhoneKey(phone);
  if (!targetPhone || targetPhone.length < 6) return null;
  const all = dbMod.queryAll("SELECT * FROM customers WHERE phone IS NOT NULL AND TRIM(phone) != ''");
  for (const c of all) {
    if (normalizePhoneKey(c.phone) === targetPhone) return c;
  }
  return null;
}

function getMenuItemWithBasePrice(itemId) {
  const id = Number(itemId || 0);
  if (!id) return null;
  const it = dbMod.queryOne('SELECT * FROM menu_items WHERE id = ?', [id]);
  if (!it) return null;
  const firstVar = dbMod.queryOne(
    'SELECT * FROM item_variants WHERE item_id = ? ORDER BY sort_order ASC, id ASC LIMIT 1',
    [it.id]
  );
  return {
    id: it.id,
    category_id: it.category_id,
    name: it.name,
    price: firstVar ? Number(firstVar.price) : 0,
    variant_id: firstVar ? firstVar.id : 0,
    variant_label: firstVar ? firstVar.label : '',
  };
}

function resolveStampRewardConfig(settings, customerRow) {
  const s = settings || dbMod.getSettings(false);
  const goal = Math.max(2, Number(s.stamp_card_goal || 10));
  const minOrder = Math.max(0, Number(s.stamp_card_min_order || 15));

  // 1) Individuelle Kunden-Prämie (z. B. vom Chef an der Kasse zugewiesen: Baguette Chicken Ananas)
  if (customerRow && Number(customerRow.reward_item_id || 0) > 0) {
    const customItem = getMenuItemWithBasePrice(customerRow.reward_item_id);
    if (customItem) {
      const val = Number(customerRow.reward_value_eur || customItem.price || 0);
      return {
        type: 'free_item',
        custom: true,
        goal,
        min_order: minOrder,
        item_id: customItem.id,
        item_name: customItem.name,
        category_id: customItem.category_id,
        variant_id: customItem.variant_id,
        variant_label: customItem.variant_label,
        default_price: Number(val.toFixed(2)),
        amount: Number(val.toFixed(2)),
        label: `Gratis: ${customItem.name}`,
      };
    }
  }
  if (customerRow && Number(customerRow.reward_value_eur || 0) > 0 && customerRow.reward_item_name) {
    const val = Number(customerRow.reward_value_eur);
    return {
      type: 'fixed_euro',
      custom: true,
      goal,
      min_order: minOrder,
      item_id: 0,
      item_name: customerRow.reward_item_name,
      default_price: Number(val.toFixed(2)),
      amount: Number(val.toFixed(2)),
      label: customerRow.reward_item_name,
    };
  }

  // 2) Globale Admin-Einstellung
  const rType = ['free_item', 'free_category', 'fixed_euro'].includes(s.stamp_card_reward_type)
    ? s.stamp_card_reward_type
    : 'free_item';

  if (rType === 'free_item') {
    let targetItem = getMenuItemWithBasePrice(s.stamp_card_reward_item_id);
    if (!targetItem) {
      const fallback = dbMod.queryOne(
        "SELECT id FROM menu_items WHERE LOWER(name) LIKE '%chicken ananas%' OR LOWER(name) LIKE '%margherita%' ORDER BY id ASC LIMIT 1"
      );
      if (fallback) targetItem = getMenuItemWithBasePrice(fallback.id);
    }
    if (targetItem) {
      return {
        type: 'free_item',
        custom: false,
        goal,
        min_order: minOrder,
        item_id: targetItem.id,
        item_name: targetItem.name,
        category_id: targetItem.category_id,
        variant_id: targetItem.variant_id,
        variant_label: targetItem.variant_label,
        default_price: Number(targetItem.price.toFixed(2)),
        amount: Number(targetItem.price.toFixed(2)),
        label: `Gratis: ${targetItem.name}`,
      };
    }
  }

  if (rType === 'free_category') {
    const slug = String(s.stamp_card_reward_category_slug || 'baguette').trim();
    const cat = dbMod.queryOne('SELECT * FROM categories WHERE slug = ?', [slug]);
    const fallbackAmount = Math.max(0, Number(s.stamp_card_reward_amount || 9.9));
    if (cat) {
      return {
        type: 'free_category',
        custom: false,
        goal,
        min_order: minOrder,
        item_id: 0,
        item_name: '',
        category_id: cat.id,
        category_slug: cat.slug,
        category_name: cat.name,
        default_price: Number(fallbackAmount.toFixed(2)),
        amount: Number(fallbackAmount.toFixed(2)),
        label: `Gratis-Artikel (${cat.name})`,
      };
    }
  }

  const fixedAmt = Math.max(0, Number(s.stamp_card_reward_amount || 10));
  return {
    type: 'fixed_euro',
    custom: false,
    goal,
    min_order: minOrder,
    item_id: 0,
    item_name: '',
    default_price: Number(fixedAmt.toFixed(2)),
    amount: Number(fixedAmt.toFixed(2)),
    label: s.stamp_card_reward_text || `${fixedAmt.toFixed(2).replace('.', ',')} € Stempel-Guthaben`,
  };
}

function computeStampDiscountForOrder(normalizedItems, subtotalAfterModeDiscount, settings, customerRow) {
  if (!customerRow) return { applied: false, discount: 0, label: '' };
  const vouchers = Number(customerRow.reward_vouchers || 0);
  if (vouchers <= 0) return { applied: false, discount: 0, label: '' };
  const reward = resolveStampRewardConfig(settings, customerRow);

  // Wenn globale Stempelkarte aus ist, aber Kunde an der Kasse manuell eine Gratis-Prämie bekommen hat (reward_vouchers > 0),
  // wird sie trotzdem automatisch abgezogen!
  if (reward.type === 'free_item' && reward.item_id) {
    const match = (normalizedItems || []).find((it) => Number(it.item_id) === Number(reward.item_id));
    if (match) {
      const disc = Number(Math.min(subtotalAfterModeDiscount, Number(match.unit_price || reward.default_price || 0)).toFixed(2));
      return { applied: disc > 0, discount: disc, label: reward.label, reward };
    }
    return { applied: false, discount: 0, label: '', reward, missing_item: true };
  }

  if (reward.type === 'free_category' && reward.category_id) {
    const matches = (normalizedItems || []).filter((it) => Number(it.category_id) === Number(reward.category_id));
    if (matches.length > 0) {
      // Günstigster passender Grundpreis aus der gewählten Kategorie
      matches.sort((a, b) => Number(a.unit_price || 0) - Number(b.unit_price || 0));
      const disc = Number(Math.min(subtotalAfterModeDiscount, Number(matches[0].unit_price || 0)).toFixed(2));
      return {
        applied: disc > 0,
        discount: disc,
        label: `Gratis: ${matches[0].raw_item_name || matches[0].item_name}`,
        reward,
      };
    }
    return { applied: false, discount: 0, label: '', reward, missing_item: true };
  }

  const disc = Number(Math.min(subtotalAfterModeDiscount, Number(reward.amount || 0)).toFixed(2));
  return { applied: disc > 0, discount: disc, label: reward.label, reward };
}

function serializeCustomer(row) {
  if (!row) return null;
  const fullName = [row.first_name, row.last_name].filter(Boolean).join(' ').trim();
  const settings = dbMod.getSettings(false);
  const resolvedReward = resolveStampRewardConfig(settings, row);
  return {
    id: row.id,
    email: row.email,
    first_name: row.first_name,
    last_name: row.last_name || '',
    full_name: fullName,
    phone: row.phone || '',
    street_name: row.street_name || '',
    house_number: row.house_number || '',
    zip_code: row.zip_code || '',
    city: row.city || 'Bremen',
    floor_bell: row.floor_bell || '',
    company: row.company || '',
    delivery_notes: row.delivery_notes || '',
    stamp_balance: Number(row.stamp_balance || 0),
    reward_vouchers: Number(row.reward_vouchers || 0),
    reward_item_id: Number(row.reward_item_id || 0),
    reward_item_name: row.reward_item_name || '',
    reward_value_eur: Number(row.reward_value_eur || 0),
    resolved_reward: resolvedReward,
    created_at: row.created_at,
  };
}

function getCustomerOrdersAndStats(customerRow) {
  if (!customerRow) {
    return {
      order_count: 0,
      total_spent: 0,
      stamp_count: 0,
      stamp_balance: 0,
      reward_vouchers: 0,
      resolved_reward: resolveStampRewardConfig(dbMod.getSettings(false), null),
      stamp_logs: [],
      orders: [],
    };
  }
  const emailLower = String(customerRow.email || '').trim().toLowerCase();
  const rows = dbMod.queryAll(
    `SELECT * FROM orders
     WHERE customer_id = ?
        OR (? != '' AND LOWER(TRIM(customer_email)) = ?)
     ORDER BY id DESC
     LIMIT 50`,
    [Number(customerRow.id), emailLower, emailLower]
  );
  const orders = rows.map((r) => dbMod.getOrderWithItems(r));
  const validOrders = orders.filter((o) => o.status !== 'cancelled');
  const totalSpent = Number(
    validOrders.reduce((acc, o) => acc + Number(o.total || 0), 0).toFixed(2)
  );
  const settings = dbMod.getSettings(false);
  const resolvedReward = resolveStampRewardConfig(settings, customerRow);
  const stampLogs = dbMod.queryAll(
    'SELECT * FROM stamp_logs WHERE customer_id = ? ORDER BY id DESC LIMIT 20',
    [Number(customerRow.id)]
  );
  const stampBalance = Number(customerRow.stamp_balance || 0);
  const rewardVouchers = Number(customerRow.reward_vouchers || 0);
  return {
    order_count: validOrders.length,
    total_orders_all: orders.length,
    total_spent: totalSpent,
    stamp_count: stampBalance,
    stamp_balance: stampBalance,
    reward_vouchers: rewardVouchers,
    stamp_goal: resolvedReward.goal,
    resolved_reward: resolvedReward,
    stamp_logs: stampLogs,
    orders,
  };
}

const marketing = require('./marketing')(app, dbMod, requireAdmin, createRateLimiter);
const whatsapp = require('./whatsapp')(app, dbMod, requireAdmin, createRateLimiter);

app.post('/api/customer/register', limitCustomerAuth, async (req, res) => {
  try {
    const b = req.body || {};
    const firstName = String(b.first_name || '').trim();
    const lastName = String(b.last_name || '').trim();
    const email = String(b.email || '').trim().toLowerCase();
    const password = String(b.password || '');
    const phone = String(b.phone || '').trim();
    const streetName = String(b.street_name || '').trim();
    const houseNo = String(b.house_number || '').trim();
    const zipCode = String(b.zip_code || '').trim();
    const city = String(b.city || 'Bremen').trim() || 'Bremen';
    const floorBell = String(b.floor_bell || '').trim();
    const deliveryNotes = String(b.delivery_notes || '').trim();

    if (b.privacy_ack !== true) return res.status(400).json({ error: 'Bitte bestätige, dass du die Datenschutzhinweise gelesen hast.' });
    if (b.whatsapp_consent === true && !whatsapp.normalisePhone(phone)) return res.status(400).json({error:'Für WhatsApp bitte eine gültige Telefonnummer angeben.'});
    if (!firstName) {
      return res.status(400).json({ error: 'Bitte geben Sie Ihren Vornamen ein.' });
    }
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'Bitte geben Sie eine gültige E-Mail-Adresse ein.' });
    }
    if (password.length < 6) {
      return res.status(400).json({ error: 'Das Passwort muss mindestens 6 Zeichen lang sein.' });
    }

    const regBlock = findActiveCustomerBlock({ phone, email });
    if (regBlock.blocked) {
      return res.status(403).json({
        error: 'Diese E-Mail-Adresse oder Telefonnummer ist für Online-Bestellungen gesperrt.',
      });
    }

    const existing = dbMod.queryOne('SELECT id FROM customers WHERE LOWER(email) = ?', [email]);
    if (existing) {
      return res.status(409).json({
        error: 'Für diese E-Mail-Adresse existiert bereits ein Konto. Bitte melden Sie sich an.',
      });
    }

    const nowIso = new Date().toISOString();
    const pwHash = hashCustomerPassword(password);
    const customerId = dbMod.run(
      `INSERT INTO customers (
        email, password_hash, first_name, last_name, phone,
        street_name, house_number, zip_code, city, floor_bell, company, delivery_notes,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?)`,
      [
        email,
        pwHash,
        firstName,
        lastName,
        phone,
        streetName,
        houseNo,
        zipCode,
        city,
        floorBell,
        deliveryNotes,
        nowIso,
        nowIso,
      ]
    );
    dbMod.run("UPDATE customers SET privacy_ack_at=?, privacy_ack_version='registration-v1' WHERE id=?", [nowIso,customerId]);
    const token = createCustomerSession(customerId);
    const whatsappSignup = b.whatsapp_consent === true ? whatsapp.subscribe(phone, 'registration') : null;
    let newsletter = 'not_requested';
    if (b.newsletter_consent === true) {
      try { await marketing.subscribe(email, 'registration', b.tracking_consent === true); newsletter = 'confirmation_requested'; }
      catch (err) { console.error('Newsletter registration error:', err.code || err.message); newsletter = 'failed'; }
    }
    const custRow = dbMod.queryOne('SELECT * FROM customers WHERE id = ?', [customerId]);
    const stats = getCustomerOrdersAndStats(custRow);
    res.status(201).json({
      token,
      customer: serializeCustomer(custRow),
      newsletter,
      whatsapp: whatsappSignup,
      ...stats,
    });
  } catch (err) {
    console.error('Customer register error:', err);
    res.status(500).json({ error: 'Registrierung fehlgeschlagen.' });
  }
});

app.post('/api/customer/login', limitCustomerAuth, (req, res) => {
  try {
    const b = req.body || {};
    const email = String(b.email || '').trim().toLowerCase();
    const password = String(b.password || '');
    if (!email || !password) {
      return res.status(400).json({ error: 'Bitte E-Mail-Adresse und Passwort eingeben.' });
    }
    const custRow = dbMod.queryOne('SELECT * FROM customers WHERE LOWER(email) = ?', [email]);
    if (!custRow || !verifyCustomerPassword(password, custRow.password_hash)) {
      return res.status(401).json({ error: 'E-Mail-Adresse oder Passwort ist falsch.' });
    }
    const loginBlock = findActiveCustomerBlock({
      customerId: custRow.id,
      phone: custRow.phone,
      email: custRow.email,
    });
    if (loginBlock.blocked) {
      return res.status(403).json({
        error: 'Dieses Kundenkonto ist derzeit gesperrt. Bei Fragen wenden Sie sich bitte telefonisch an das Restaurant.',
      });
    }
    const token = createCustomerSession(custRow.id);
    const stats = getCustomerOrdersAndStats(custRow);
    res.json({
      token,
      customer: serializeCustomer(custRow),
      ...stats,
    });
  } catch (err) {
    console.error('Customer login error:', err);
    res.status(500).json({ error: 'Anmeldung fehlgeschlagen.' });
  }
});

app.post('/api/customer/logout', (req, res) => {
  const token = extractCustomerToken(req);
  if (token) {
    dbMod.run('DELETE FROM customer_sessions WHERE token = ?', [token]);
    dbMod.persist();
  }
  res.json({ ok: true });
});

app.get('/api/customer/me', (req, res) => {
  const custRow = getCustomerFromReq(req);
  if (!custRow) {
    return res.status(401).json({ error: 'Nicht angemeldet.' });
  }
  const stats = getCustomerOrdersAndStats(custRow);
  res.json({
    customer: serializeCustomer(custRow),
    ...stats,
  });
});

app.put('/api/customer/profile', (req, res) => {
  try {
    const custRow = getCustomerFromReq(req);
    if (!custRow) {
      return res.status(401).json({ error: 'Bitte melden Sie sich zuerst an.' });
    }
    const b = req.body || {};
    const firstName = String(b.first_name || '').trim();
    const lastName = String(b.last_name || '').trim();
    const phone = String(b.phone || '').trim();
    const streetName = String(b.street_name || '').trim();
    const houseNo = String(b.house_number || '').trim();
    const zipCode = String(b.zip_code || '').trim();
    const city = String(b.city || 'Bremen').trim() || 'Bremen';
    const floorBell = String(b.floor_bell || '').trim();
    const company = String(b.company || '').trim();
    const deliveryNotes = String(b.delivery_notes || '').trim();

    if (!firstName) {
      return res.status(400).json({ error: 'Vorname darf nicht leer sein.' });
    }

    const nowIso = new Date().toISOString();
    dbMod.run(
      `UPDATE customers
       SET first_name = ?, last_name = ?, phone = ?, street_name = ?, house_number = ?,
           zip_code = ?, city = ?, floor_bell = ?, company = ?, delivery_notes = ?, updated_at = ?
       WHERE id = ?`,
      [
        firstName,
        lastName,
        phone,
        streetName,
        houseNo,
        zipCode,
        city,
        floorBell,
        company,
        deliveryNotes,
        nowIso,
        custRow.id,
      ]
    );
    dbMod.persist();
    const updated = dbMod.queryOne('SELECT * FROM customers WHERE id = ?', [custRow.id]);
    const stats = getCustomerOrdersAndStats(updated);
    res.json({
      customer: serializeCustomer(updated),
      ...stats,
    });
  } catch (err) {
    console.error('Customer profile update error:', err);
    res.status(500).json({ error: 'Daten konnten nicht gespeichert werden.' });
  }
});

app.put('/api/customer/password', (req, res) => {
  try {
    const custRow = getCustomerFromReq(req);
    if (!custRow) {
      return res.status(401).json({ error: 'Nicht angemeldet.' });
    }
    const currentPw = String((req.body && req.body.current_password) || '');
    const newPw = String((req.body && req.body.new_password) || '');
    if (!verifyCustomerPassword(currentPw, custRow.password_hash)) {
      return res.status(400).json({ error: 'Das aktuelle Passwort stimmt nicht.' });
    }
    if (newPw.length < 6) {
      return res.status(400).json({ error: 'Das neue Passwort muss mindestens 6 Zeichen haben.' });
    }
    dbMod.run('UPDATE customers SET password_hash = ?, updated_at = ? WHERE id = ?', [
      hashCustomerPassword(newPw),
      new Date().toISOString(),
      custRow.id,
    ]);
    dbMod.persist();
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Passwort konnte nicht geändert werden.' });
  }
});

// Privacy-safe reward check (eingeloggte Kunden ODER reine Kassenkunden @kunde.local per Telefonnummer)
app.get('/api/customer/phone-reward', limitPhoneReward, (req, res) => {
  try {
    const phone = String(req.query.phone || '').trim();
    const email = String(req.query.email || '').trim();
    const logged = getCustomerFromReq(req);
    let cust = logged;
    if (!cust) {
      const candidate = findCustomerByPhoneOrEmail(phone, email);
      if (candidate && String(candidate.email || '').toLowerCase().endsWith('@kunde.local')) {
        cust = candidate;
      }
    }
    if (!cust || Number(cust.reward_vouchers || 0) <= 0) {
      return res.json({ has_reward: false, reward_vouchers: 0, resolved_reward: null });
    }
    const settings = dbMod.getSettings(false);
    const resolved = resolveStampRewardConfig(settings, cust);
    res.json({
      has_reward: true,
      reward_vouchers: Number(cust.reward_vouchers || 0),
      stamp_balance: Number(cust.stamp_balance || 0),
      resolved_reward: resolved,
    });
  } catch (_e) {
    res.json({ has_reward: false, reward_vouchers: 0, resolved_reward: null });
  }
});

// ============================================================
// ADMIN / KASSE (POS) STEMPELKARTEN- & PRÄMIEN-SYSTEM
// Praktisch für Laden, Telefon & automatischen Abzug auf nächster Rechnung
// ============================================================
app.get('/api/admin/stamps/customers', requireAdmin, (req, res) => {
  try {
    const q = String(req.query.q || '').trim().toLowerCase();
    const qDigits = normalizePhoneKey(q);
    const settings = dbMod.getSettings(false);
    const goal = Math.max(2, Number(settings.stamp_card_goal || 10));
    const allRows = dbMod.queryAll('SELECT * FROM customers ORDER BY reward_vouchers DESC, stamp_balance DESC, id DESC LIMIT 300');
    const filtered = allRows.filter((c) => {
      if (!q) return true;
      const full = `${c.first_name || ''} ${c.last_name || ''}`.toLowerCase();
      const mail = String(c.email || '').toLowerCase();
      const ph = String(c.phone || '').toLowerCase();
      const phKey = normalizePhoneKey(c.phone || '');
      return (
        full.includes(q) ||
        mail.includes(q) ||
        ph.includes(q) ||
        (qDigits.length >= 3 && phKey.includes(qDigits)) ||
        String(c.id) === q
      );
    });

    const customers = filtered.slice(0, 80).map((c) => {
      const ordCountRow = dbMod.queryOne(
        "SELECT COUNT(*) AS cnt FROM orders WHERE (customer_id = ? OR (? != '' AND LOWER(TRIM(customer_email)) = ?)) AND status != 'cancelled'",
        [c.id, String(c.email || '').toLowerCase(), String(c.email || '').toLowerCase()]
      );
      const logs = dbMod.queryAll(
        'SELECT * FROM stamp_logs WHERE customer_id = ? ORDER BY id DESC LIMIT 12',
        [c.id]
      );
      return {
        ...serializeCustomer(c),
        order_count: ordCountRow ? Number(ordCountRow.cnt) : 0,
        stamp_goal: goal,
        stamp_logs: logs,
      };
    });

    res.json({
      customers,
      stamp_goal: goal,
      stamp_min_order: Number(settings.stamp_card_min_order || 15),
      stamp_enabled: settings.stamp_card_enabled === 'true',
      default_reward: resolveStampRewardConfig(settings, null),
    });
  } catch (err) {
    console.error('Admin stamps list error:', err);
    res.status(500).json({ error: 'Kundenliste konnte nicht geladen werden.' });
  }
});

// Schnell-Kunde direkt an der Kasse anlegen (Name + Telefon reicht!)
app.post('/api/admin/stamps/customers', requireAdmin, (req, res) => {
  try {
    const b = req.body || {};
    const firstName = String(b.first_name || b.name || '').trim();
    const lastName = String(b.last_name || '').trim();
    const phone = String(b.phone || '').trim();
    const rawEmail = String(b.email || '').trim().toLowerCase();
    const initialStamps = Math.max(0, Math.min(50, Number(b.initial_stamps || 0)));

    if (!firstName) {
      return res.status(400).json({ error: 'Bitte mindestens den Kundennamen eingeben.' });
    }
    if (!phone && !rawEmail) {
      return res.status(400).json({ error: 'Bitte Telefonnummer (oder E-Mail) angeben.' });
    }

    const existing = findCustomerByPhoneOrEmail(phone, rawEmail);
    if (existing) {
      return res.status(409).json({
        error: `Kunde „${existing.first_name} ${existing.last_name || ''}“ existiert bereits mit dieser Nummer/E-Mail.`,
        customer: serializeCustomer(existing),
      });
    }

    const nowIso = new Date().toISOString();
    const safePhoneDigits = normalizePhoneKey(phone) || String(Date.now());
    const email = rawEmail || `pos_${safePhoneDigits}_${Date.now().toString(36)}@kunde.local`;
    const randomPwHash = hashCustomerPassword(crypto.randomBytes(12).toString('hex'));

    const settings = dbMod.getSettings(false);
    const goal = Math.max(2, Number(settings.stamp_card_goal || 10));
    const vouchers = Math.floor(initialStamps / goal);
    const balance = initialStamps % goal;

    const newId = dbMod.run(
      `INSERT INTO customers (
        email, password_hash, first_name, last_name, phone, city,
        stamp_balance, reward_vouchers, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'Bremen', ?, ?, ?, ?)`,
      [email, randomPwHash, firstName, lastName, phone, balance, vouchers, nowIso, nowIso]
    );

    if (initialStamps > 0) {
      dbMod.run(
        `INSERT INTO stamp_logs (customer_id, delta_stamps, delta_vouchers, amount_eur, source, note, created_at)
         VALUES (?, ?, ?, 0, 'pos', ?, ?)`,
        [newId, initialStamps, vouchers, 'Kassenkunde angelegt mit Start-Stempeln', nowIso]
      );
    }
    dbMod.persist();
    const created = dbMod.queryOne('SELECT * FROM customers WHERE id = ?', [newId]);
    res.status(201).json({ customer: serializeCustomer(created) });
  } catch (err) {
    console.error('Admin create POS customer error:', err);
    res.status(500).json({ error: 'Kassenkunde konnte nicht angelegt werden.' });
  }
});

// +1 / -1 Stempel an der Kasse buchen
app.post('/api/admin/stamps/customers/:id/stamp', requireAdmin, (req, res) => {
  try {
    const id = Number(req.params.id);
    const cust = dbMod.queryOne('SELECT * FROM customers WHERE id = ?', [id]);
    if (!cust) return res.status(404).json({ error: 'Kunde nicht gefunden.' });

    const delta = Math.max(-20, Math.min(20, parseInt((req.body && req.body.delta) ?? 1, 10) || 0));
    const amountEur = Math.max(0, Number((req.body && req.body.amount_eur) || 0));
    const note = String((req.body && req.body.note) || '').trim().slice(0, 160);
    if (delta === 0) return res.status(400).json({ error: 'Ungültige Stempel-Änderung.' });

    const settings = dbMod.getSettings(false);
    const goal = Math.max(2, Number(settings.stamp_card_goal || 10));

    let curStamps = Number(cust.stamp_balance || 0) + delta;
    let curVouchers = Number(cust.reward_vouchers || 0);
    let deltaVouchers = 0;

    if (curStamps >= goal) {
      deltaVouchers = Math.floor(curStamps / goal);
      curStamps = curStamps % goal;
      curVouchers += deltaVouchers;
    } else if (curStamps < 0) {
      curStamps = 0;
    }

    const nowIso = new Date().toISOString();
    dbMod.run(
      'UPDATE customers SET stamp_balance = ?, reward_vouchers = ?, updated_at = ? WHERE id = ?',
      [curStamps, curVouchers, nowIso, id]
    );
    dbMod.run(
      `INSERT INTO stamp_logs (customer_id, delta_stamps, delta_vouchers, amount_eur, source, note, created_at)
       VALUES (?, ?, ?, ?, 'pos', ?, ?)`,
      [
        id,
        delta,
        deltaVouchers,
        amountEur,
        note ||
          (deltaVouchers > 0
            ? `Kasse: ${delta > 0 ? '+' : ''}${delta} Stempel → Karte voll! +${deltaVouchers} Gratis-Prämie`
            : `Kasse: ${delta > 0 ? '+' : ''}${delta} Stempel gebucht`),
        nowIso,
      ]
    );
    dbMod.persist();
    const updated = dbMod.queryOne('SELECT * FROM customers WHERE id = ?', [id]);
    res.json({
      ok: true,
      unlocked_voucher: deltaVouchers > 0,
      customer: serializeCustomer(updated),
      stamp_logs: dbMod.queryAll('SELECT * FROM stamp_logs WHERE customer_id = ? ORDER BY id DESC LIMIT 12', [id]),
    });
  } catch (err) {
    console.error('POS stamp error:', err);
    res.status(500).json({ error: 'Stempel konnte nicht gebucht werden.' });
  }
});

// Gratis-Prämie (z. B. Baguette Chicken Ananas) direkt auf Kundenkonto legen -> wird bei nächster Rechnung automatisch abgezogen!
app.post('/api/admin/stamps/customers/:id/grant-reward', requireAdmin, (req, res) => {
  try {
    const id = Number(req.params.id);
    const cust = dbMod.queryOne('SELECT * FROM customers WHERE id = ?', [id]);
    if (!cust) return res.status(404).json({ error: 'Kunde nicht gefunden.' });

    const b = req.body || {};
    const itemId = Number(b.item_id || 0);
    const customLabel = String(b.reward_name || '').trim();
    const customValue = Math.max(0, Number(b.reward_value_eur || 0));
    const addVoucher = b.add_voucher !== false;

    let finalItemId = 0;
    let finalItemName = '';
    let finalValue = 0;

    if (itemId > 0) {
      const mi = getMenuItemWithBasePrice(itemId);
      if (!mi) return res.status(404).json({ error: 'Ausgewähltes Gericht nicht gefunden.' });
      finalItemId = mi.id;
      finalItemName = mi.name;
      finalValue = customValue > 0 ? customValue : mi.price;
    } else if (customValue > 0) {
      finalItemName = customLabel || `${customValue.toFixed(2).replace('.', ',')} € Gutschrift`;
      finalValue = customValue;
    }

    const newVouchers = addVoucher
      ? Number(cust.reward_vouchers || 0) + 1
      : Math.max(1, Number(cust.reward_vouchers || 0));

    const nowIso = new Date().toISOString();
    dbMod.run(
      `UPDATE customers
       SET reward_vouchers = ?,
           reward_item_id = ?,
           reward_item_name = ?,
           reward_value_eur = ?,
           updated_at = ?
       WHERE id = ?`,
      [newVouchers, finalItemId, finalItemName, finalValue, nowIso, id]
    );
    dbMod.run(
      `INSERT INTO stamp_logs (customer_id, delta_stamps, delta_vouchers, amount_eur, source, note, created_at)
       VALUES (?, 0, ?, ?, 'pos', ?, ?)`,
      [
        id,
        addVoucher ? 1 : 0,
        finalValue,
        `Kasse: Gratis-Prämie hinterlegt (${finalItemName || 'Standard-Prämie'}) – wird auf nächster Rechnung automatisch abgezogen`,
        nowIso,
      ]
    );
    dbMod.persist();
    const updated = dbMod.queryOne('SELECT * FROM customers WHERE id = ?', [id]);
    res.json({
      ok: true,
      customer: serializeCustomer(updated),
      stamp_logs: dbMod.queryAll('SELECT * FROM stamp_logs WHERE customer_id = ? ORDER BY id DESC LIMIT 12', [id]),
    });
  } catch (err) {
    console.error('POS grant reward error:', err);
    res.status(500).json({ error: 'Gratis-Prämie konnte nicht gespeichert werden.' });
  }
});

// Gratis-Prämie direkt an der Kasse auf eine laufende Rechnung einlösen & abziehen
app.post('/api/admin/stamps/customers/:id/redeem', requireAdmin, (req, res) => {
  try {
    const id = Number(req.params.id);
    const cust = dbMod.queryOne('SELECT * FROM customers WHERE id = ?', [id]);
    if (!cust) return res.status(404).json({ error: 'Kunde nicht gefunden.' });

    const curVouchers = Number(cust.reward_vouchers || 0);
    if (curVouchers <= 0) {
      return res.status(400).json({ error: 'Dieser Kunde hat aktuell keine offene Gratis-Prämie.' });
    }

    const settings = dbMod.getSettings(false);
    const reward = resolveStampRewardConfig(settings, cust);
    const billAmount = Math.max(0, Number((req.body && req.body.bill_amount) || 0));
    const overrideDeduct = Math.max(0, Number((req.body && req.body.deduct_amount) || 0));
    const deductAmount = overrideDeduct > 0 ? overrideDeduct : Number(reward.default_price || reward.amount || 0);
    const effectiveDeduct = billAmount > 0 ? Number(Math.min(billAmount, deductAmount).toFixed(2)) : Number(deductAmount.toFixed(2));
    const remainingToPay = billAmount > 0 ? Number(Math.max(0, billAmount - effectiveDeduct).toFixed(2)) : 0;

    const newVouchers = Math.max(0, curVouchers - 1);
    const resetCustom = newVouchers === 0 && Number(cust.reward_item_id || 0) > 0;
    const nowIso = new Date().toISOString();

    dbMod.run(
      `UPDATE customers
       SET reward_vouchers = ?,
           reward_item_id = CASE WHEN ? = 1 THEN 0 ELSE reward_item_id END,
           reward_item_name = CASE WHEN ? = 1 THEN '' ELSE reward_item_name END,
           reward_value_eur = CASE WHEN ? = 1 THEN 0 ELSE reward_value_eur END,
           updated_at = ?
       WHERE id = ?`,
      [newVouchers, resetCustom ? 1 : 0, resetCustom ? 1 : 0, resetCustom ? 1 : 0, nowIso, id]
    );
    dbMod.run(
      `INSERT INTO stamp_logs (customer_id, delta_stamps, delta_vouchers, amount_eur, source, note, created_at)
       VALUES (?, 0, -1, ?, 'pos', ?, ?)`,
      [
        id,
        effectiveDeduct,
        billAmount > 0
          ? `Kasse eingelöst (${reward.label}): -${effectiveDeduct.toFixed(2).replace('.', ',')} € von ${billAmount.toFixed(2).replace('.', ',')} € → Rest ${remainingToPay.toFixed(2).replace('.', ',')} €`
          : `Kasse eingelöst (${reward.label}): -${effectiveDeduct.toFixed(2).replace('.', ',')} € abgezogen`,
        nowIso,
      ]
    );
    dbMod.persist();
    const updated = dbMod.queryOne('SELECT * FROM customers WHERE id = ?', [id]);
    res.json({
      ok: true,
      deducted: effectiveDeduct,
      bill_amount: billAmount,
      remaining_to_pay: remainingToPay,
      reward_label: reward.label,
      customer: serializeCustomer(updated),
      stamp_logs: dbMod.queryAll('SELECT * FROM stamp_logs WHERE customer_id = ? ORDER BY id DESC LIMIT 12', [id]),
    });
  } catch (err) {
    console.error('POS redeem error:', err);
    res.status(500).json({ error: 'Prämie konnte nicht eingelöst werden.' });
  }
});

// ============================================================
// PUBLIC SMS-OTP VERIFICATION (Handynummer per Code bestätigen)
// Nur aktiv, wenn in den Admin-Einstellungen otp_enabled = true!
// ============================================================
app.post('/api/otp/send', limitOtpSend, async (req, res) => {
  try {
    const settings = dbMod.getSettings(true);
    if (settings.otp_enabled !== 'true') {
      return res.status(400).json({ error: 'SMS-OTP ist aktuell deaktiviert.' });
    }
    const rawPhone = String((req.body && req.body.phone) || '').trim();
    const phoneNorm = notifyMod.normalizePhoneE164(rawPhone);
    if (!phoneNorm || phoneNorm.length < 9) {
      return res.status(400).json({ error: 'Bitte geben Sie eine gültige Handynummer ein.' });
    }

    // Rate-limit: max 1 SMS alle 30 Sekunden pro Nummer
    const lastOtp = dbMod.queryOne(
      'SELECT * FROM otp_codes WHERE phone_norm = ? ORDER BY id DESC LIMIT 1',
      [phoneNorm]
    );
    if (lastOtp && Date.now() - new Date(lastOtp.created_at).getTime() < 30 * 1000) {
      return res.status(429).json({
        error: 'Bitte warten Sie 30 Sekunden, bevor Sie einen neuen SMS-Code anfordern.',
      });
    }

    const code = String(crypto.randomInt(100000, 1000000));
    const expiryMin = Math.max(2, Math.min(30, Number(settings.otp_expiry_minutes || 10)));
    const nowIso = new Date().toISOString();
    const expIso = new Date(Date.now() + expiryMin * 60 * 1000).toISOString();

    dbMod.run(
      'INSERT INTO otp_codes (phone_norm, code, verify_token, verified, expires_at, created_at) VALUES (?, ?, "", 0, ?, ?)',
      [phoneNorm, code, expIso, nowIso]
    );
    dbMod.persist();

    const smsRes = await notifyMod.sendOtpSms(settings, phoneNorm, code);
    if (!smsRes.sent) {
      return res.status(500).json({
        error: smsRes.error || 'SMS-Code konnte nicht versendet werden. Bitte SMS-Zugangsdaten in den Einstellungen prüfen.',
      });
    }

    res.json({
      ok: true,
      expires_in_minutes: expiryMin,
      message: `Bestätigungs-Code per SMS an ${rawPhone} gesendet.`,
    });
  } catch (err) {
    console.error('OTP send error:', err);
    res.status(500).json({ error: 'SMS-Code konnte nicht gesendet werden.' });
  }
});

app.post('/api/otp/verify', limitOtpVerify, (req, res) => {
  try {
    const rawPhone = String((req.body && req.body.phone) || '').trim();
    const rawCode = String((req.body && req.body.code) || '').trim().replace(/\s+/g, '');
    const phoneNorm = notifyMod.normalizePhoneE164(rawPhone);
    if (!phoneNorm || !rawCode) {
      return res.status(400).json({ error: 'Bitte Handynummer und 6-stelligen SMS-Code eingeben.' });
    }
    const row = dbMod.queryOne(
      'SELECT * FROM otp_codes WHERE phone_norm = ? AND code = ? ORDER BY id DESC LIMIT 1',
      [phoneNorm, rawCode]
    );
    if (!row) {
      return res.status(400).json({ error: 'Der eingegebene SMS-Code ist nicht korrekt.' });
    }
    if (new Date(row.expires_at).getTime() < Date.now()) {
      return res.status(400).json({ error: 'Der SMS-Code ist abgelaufen. Bitte neuen Code anfordern.' });
    }

    const token = crypto.randomBytes(24).toString('hex');
    // Extend validity 30 min after verification so customer can finish checkout calmly
    const verifiedExp = new Date(Date.now() + 30 * 60 * 1000).toISOString();
    dbMod.run('UPDATE otp_codes SET verified = 1, verify_token = ?, expires_at = ? WHERE id = ?', [
      token,
      verifiedExp,
      row.id,
    ]);
    dbMod.persist();

    res.json({ ok: true, otp_token: token });
  } catch (err) {
    console.error('OTP verify error:', err);
    res.status(500).json({ error: 'Code-Prüfung fehlgeschlagen.' });
  }
});

const ORDER_NUM_RE = /^[A-Z0-9-]{2,36}$/i;
const ssePerIpCount = new Map();
let sseTotalPublic = 0;

function normalizeLookupOrderNumber(raw) {
  let s = String(raw || '').trim().replace(/^#/, '').trim().toUpperCase();
  if (!ORDER_NUM_RE.test(s)) return '';
  return s;
}

function findOrderByNumberFlexible(raw) {
  const norm = normalizeLookupOrderNumber(raw);
  if (!norm) return null;
  let row = dbMod.queryOne('SELECT * FROM orders WHERE UPPER(order_number) = ?', [norm]);
  if (!row && /^\d{3,10}$/.test(norm)) {
    row = dbMod.queryOne('SELECT * FROM orders WHERE UPPER(order_number) = ?', [`FS-${norm}`]);
  }
  return row;
}

function isOrderOwnedByCustomer(row, cust) {
  if (!row || !cust) return false;
  if (Number(row.customer_id) > 0 && Number(row.customer_id) === Number(cust.id)) return true;
  const orderEmail = String(row.customer_email || '').trim().toLowerCase();
  const custEmail = String(cust.email || '').trim().toLowerCase();
  if (orderEmail && custEmail && orderEmail === custEmail) return true;
  const orderPhone = normalizePhoneKey(row.customer_phone);
  const custPhone = normalizePhoneKey(cust.phone);
  if (orderPhone && custPhone && orderPhone === custPhone) return true;
  return false;
}

// Live order status lookup – NUR für angemeldete Kunden (eigene Bestellungen) oder Admin!
app.get('/api/orders/:orderNumber', limitOrderTrack, (req, res) => {
  const adminToken = String(req.headers['x-admin-token'] || req.query.token || '').trim();
  const isAdmin = isValidAdminToken(adminToken);
  const loggedCust = getCustomerFromReq(req);

  if (!isAdmin && !loggedCust) {
    return res.status(401).json({
      error: 'Bitte melde dich an, um deinen Bestellstatus zu sehen.',
      login_required: true,
    });
  }

  const norm = normalizeLookupOrderNumber(req.params.orderNumber);
  if (!norm) {
    return res.status(400).json({ error: 'Ungültige Bestellnummer (z. B. FS-1001).' });
  }
  const row = findOrderByNumberFlexible(norm);
  if (!row) {
    return res.status(404).json({ error: 'Bestellung nicht gefunden.' });
  }
  if (!isAdmin && !isOrderOwnedByCustomer(row, loggedCust)) {
    return res.status(403).json({
      error: 'Diese Bestellung gehört zu einem anderen Kundenkonto.',
    });
  }
  const fullOrder = dbMod.getOrderWithItems(row);
  return res.json({ order: fullOrder });
});

// Live SSE stream for a specific order's status updates – NUR für angemeldete Kunden (eigene Bestellungen) oder Admin!
app.get('/api/orders/:orderNumber/stream', limitOrderTrack, (req, res) => {
  const adminToken = String(req.headers['x-admin-token'] || req.query.token || '').trim();
  const isAdmin = isValidAdminToken(adminToken);
  const loggedCust = getCustomerFromReq(req);

  if (!isAdmin && !loggedCust) {
    return res.status(401).json({ error: 'Anmeldung erforderlich.' });
  }

  const norm = normalizeLookupOrderNumber(req.params.orderNumber);
  if (!norm) {
    return res.status(400).json({ error: 'Ungültige Bestellnummer.' });
  }
  const exists = findOrderByNumberFlexible(norm);
  if (!exists) {
    return res.status(404).json({ error: 'Bestellung nicht gefunden.' });
  }
  if (!isAdmin && !isOrderOwnedByCustomer(exists, loggedCust)) {
    return res.status(403).json({ error: 'Kein Zugriff auf diese Bestellung.' });
  }
  const orderNumber = exists.order_number;
  const ip = getClientIp(req);
  const curIp = ssePerIpCount.get(ip) || 0;
  if (curIp >= 5 || sseTotalPublic >= 300) {
    return res.status(429).json({ error: 'Zu viele offene Live-Verbindungen.' });
  }
  ssePerIpCount.set(ip, curIp + 1);
  sseTotalPublic += 1;

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  if (!publicSseClients.has(orderNumber)) {
    publicSseClients.set(orderNumber, new Set());
  }
  publicSseClients.get(orderNumber).add(res);
  res.write(`event: connected\ndata: ${JSON.stringify({ orderNumber })}\n\n`);

  req.on('close', () => {
    const set = publicSseClients.get(orderNumber);
    if (set) {
      set.delete(res);
      if (set.size === 0) publicSseClients.delete(orderNumber);
    }
    const left = Math.max(0, (ssePerIpCount.get(ip) || 1) - 1);
    if (left === 0) ssePerIpCount.delete(ip);
    else ssePerIpCount.set(ip, left);
    sseTotalPublic = Math.max(0, sseTotalPublic - 1);
  });
});

// ============================================================
// ADMIN / PC-DESKTOP-APP API
// ============================================================
// ADMIN 2FA (E-MAIL OTP) & PASSWORT-ÄNDERUNGS-OTP
// ============================================================
const admin2faChallenges = new Map(); // challengeId -> { code, email, expiresAt, attempts }
const adminPasswordChangeOtps = new Map(); // tokenKey -> { code, email, expiresAt, attempts }

function maskEmailForUi(email) {
  const s = String(email || '').trim();
  const at = s.indexOf('@');
  if (at <= 1) return s ? '***@***' : '';
  const local = s.slice(0, at);
  const domain = s.slice(at + 1);
  return `${local.slice(0, Math.min(2, local.length))}***@${domain}`;
}

function resolveAdminSecurityEmail(settings) {
  const candidates = [settings.admin_security_email, settings.email, settings.smtp_user];
  for (const c of candidates) {
    const val = String(c || '').trim();
    if (val && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(val)) return val;
  }
  return '';
}

function hasSmtpConfigured(settings) {
  return notifyMod.isEmailConfigured(settings);
}

function cleanupAdminSecurityMaps() {
  const now = Date.now();
  for (const [k, v] of admin2faChallenges.entries()) {
    if (!v || now > v.expiresAt) admin2faChallenges.delete(k);
  }
  for (const [k, v] of adminPasswordChangeOtps.entries()) {
    if (!v || now > v.expiresAt) adminPasswordChangeOtps.delete(k);
  }
}

app.post('/api/admin/login', limitAdminLogin, async (req, res) => {
  cleanupAdminSecurityMaps();
  const { password } = req.body || {};
  const settings = dbMod.getSettings(true);
  const envPass = String(process.env.ADMIN_PASSWORD || '').trim();
  const dbPass = String(settings.admin_password || '').trim();
  // Wenn in Railway ADMIN_PASSWORD gesetzt ist, hat es Vorrang (falls im Admin noch kein eigenes scrypt-Passwort gespeichert wurde oder als Master)
  const isOk =
    (dbPass && verifyAdminPassword(password, dbPass)) ||
    (envPass && safeStringEqual(String(password || ''), envPass)) ||
    (!envPass && !dbPass && safeStringEqual(String(password || ''), 'feuerstein2026'));
  if (!isOk) {
    return res.status(401).json({ error: 'Falsches Passwort.' });
  }

  // 2-Faktor-Authentifizierung per E-Mail-OTP (wenn im Admin aktiviert)
  if (settings.admin_2fa_enabled === 'true') {
    const targetEmail = resolveAdminSecurityEmail(settings);
    if (!targetEmail || !hasSmtpConfigured(settings)) {
      return res.status(500).json({
        error: '2-Faktor-Login ist aktiv, aber E-Mail/SMTP ist nicht vollständig konfiguriert. Bitte prüfen Sie Ihre SMTP-Daten.',
      });
    }
    const code = String(crypto.randomInt(100000, 1000000));
    const challengeId = crypto.randomBytes(24).toString('hex');
    const restName = settings.restaurant_name || 'Pizzeria Feuerstein';
    const mailRes = await notifyMod.sendEmail(
      settings,
      targetEmail,
      `${code} – Ihr 2FA-Anmeldecode (${restName})`,
      `Hallo,\n\nIhr 6-stelliger 2-Faktor-Bestätigungscode für das ${restName} Admin-Cockpit lautet:\n\n${code}\n\nDer Code ist 10 Minuten gültig. Falls Sie diese Anmeldung nicht gestartet haben, ändern Sie bitte sofort Ihr Passwort.`,
      `<div style="font-family:Arial,sans-serif;max-width:480px;margin:0 auto;padding:24px;border:1px solid #e2e8f0;border-radius:14px;">
        <h2 style="margin:0 0 8px;color:#0f172a;">🔐 2-Faktor-Bestätigungscode</h2>
        <p style="color:#475569;font-size:14px;">Ihr einmaliger Code für die Anmeldung im <strong>${restName} Cockpit</strong>:</p>
        <div style="font-size:32px;font-weight:900;letter-spacing:8px;color:#ea580c;background:#fff7ed;border:1px solid #fed7aa;padding:16px;text-align:center;border-radius:12px;margin:16px 0;">${code}</div>
        <p style="color:#64748b;font-size:12.5px;">Gültig für 10 Minuten. Teilen Sie diesen Code mit niemandem.</p>
      </div>`
    );
    if (!mailRes.sent) {
      return res.status(502).json({
        error: `2FA-E-Mail konnte nicht gesendet werden (${mailRes.error || 'SMTP-Fehler'}).`,
      });
    }
    admin2faChallenges.set(challengeId, {
      code,
      email: targetEmail,
      expiresAt: Date.now() + 10 * 60 * 1000,
      attempts: 0,
    });
    return res.json({
      requires_2fa: true,
      challenge_id: challengeId,
      masked_email: maskEmailForUi(targetEmail),
      message: `Bestätigungscode wurde an ${maskEmailForUi(targetEmail)} gesendet.`,
    });
  }

  const token = crypto.randomBytes(32).toString('hex');
  activeTokens.set(token, Date.now() + ADMIN_TOKEN_TTL_MS);
  if (activeTokens.size > 200) {
    const now = Date.now();
    for (const [t, exp] of activeTokens.entries()) {
      if (now > exp) activeTokens.delete(t);
    }
  }
  res.json({ token, restaurant_name: settings.restaurant_name });
});

app.post('/api/admin/login/verify-2fa', limitAdminLogin, (req, res) => {
  cleanupAdminSecurityMaps();
  const challengeId = String((req.body && req.body.challenge_id) || '').trim();
  const code = String((req.body && req.body.code) || '').replace(/\s+/g, '');
  if (!challengeId || !/^\d{6}$/.test(code)) {
    return res.status(400).json({ error: 'Bitte geben Sie den 6-stelligen Bestätigungscode ein.' });
  }
  const ch = admin2faChallenges.get(challengeId);
  if (!ch || Date.now() > ch.expiresAt) {
    admin2faChallenges.delete(challengeId);
    return res.status(401).json({ error: 'Der Bestätigungscode ist abgelaufen. Bitte erneut anmelden.' });
  }
  ch.attempts += 1;
  if (ch.attempts > 5) {
    admin2faChallenges.delete(challengeId);
    return res.status(429).json({ error: 'Zu viele Fehlversuche. Bitte Anmeldung neu starten.' });
  }
  if (!safeStringEqual(code, ch.code)) {
    return res.status(401).json({ error: 'Falscher Bestätigungscode. Bitte erneut prüfen.' });
  }
  admin2faChallenges.delete(challengeId);
  const settings = dbMod.getSettings(false);
  const token = crypto.randomBytes(32).toString('hex');
  activeTokens.set(token, Date.now() + ADMIN_TOKEN_TTL_MS);
  res.json({ token, restaurant_name: settings.restaurant_name });
});

function mergeRuntimeSmtp(settings, body) {
  const ov = body && body.smtp_override && typeof body.smtp_override === 'object' ? body.smtp_override : null;
  if (!ov) return settings;
  const merged = { ...settings };
  const ep = String(ov.email_provider || '').trim();
  const gUrl = String(ov.gmail_webapp_url || '').trim();
  const gSec = String(ov.gmail_webapp_secret || '').trim();
  const apiKey = String(ov.email_api_key || '').trim();
  const h = String(ov.smtp_host || '').trim();
  const p = String(ov.smtp_port || '').trim();
  const u = String(ov.smtp_user || '').trim();
  const pw = String(ov.smtp_pass || '').trim();
  const fe = String(ov.smtp_from_email || '').trim();
  const fn = String(ov.smtp_from_name || '').trim();
  if (ep) merged.email_provider = ep;
  if (gUrl) merged.gmail_webapp_url = gUrl;
  if (gSec && !/^•+$/.test(gSec)) merged.gmail_webapp_secret = gSec;
  if (apiKey && !/^•+$/.test(apiKey)) merged.email_api_key = apiKey;
  if (h) merged.smtp_host = h;
  if (p) merged.smtp_port = p;
  if (u) merged.smtp_user = u;
  if (pw && !/^•+$/.test(pw)) merged.smtp_pass = pw;
  if (fe) merged.smtp_from_email = fe;
  if (fn) merged.smtp_from_name = fn;
  return merged;
}

app.post('/api/admin/password-otp/send', requireAdmin, limitAdminLogin, async (req, res) => {
  cleanupAdminSecurityMaps();
  const settings = mergeRuntimeSmtp(dbMod.getSettings(true), req.body);
  const overrideEmail = String((req.body && req.body.email) || '').trim();
  const targetEmail =
    overrideEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(overrideEmail)
      ? overrideEmail
      : resolveAdminSecurityEmail(settings);
  if (!targetEmail) {
    return res.status(400).json({
      error: 'Bitte tragen Sie zuerst eine gültige Sicherheits-E-Mail-Adresse (oder Restaurant-E-Mail) ein.',
    });
  }
  if (!hasSmtpConfigured(settings)) {
    return res.status(400).json({
      error: 'Bitte zuerst unten unter „E-Mail (SMTP)“ Ihren E-Mail-Server (Host, Benutzer, Passwort) eintragen und speichern.',
    });
  }
  const code = String(crypto.randomInt(100000, 1000000));
  const restName = settings.restaurant_name || 'Pizzeria Feuerstein';
  const mailRes = await notifyMod.sendEmail(
    settings,
    targetEmail,
    `${code} – Bestätigungscode für Passwortänderung (${restName})`,
    `Hallo,\n\nSie möchten Ihr Admin-Passwort für ${restName} ändern.\nIhr 6-stelliger Bestätigungscode lautet:\n\n${code}\n\nDer Code ist 10 Minuten gültig. Falls Sie keine Passwortänderung angefordert haben, ignorieren Sie diese E-Mail.`,
    `<div style="font-family:Arial,sans-serif;max-width:480px;margin:0 auto;padding:24px;border:1px solid #e2e8f0;border-radius:14px;">
      <h2 style="margin:0 0 8px;color:#0f172a;">🔑 Passwortänderung bestätigen</h2>
      <p style="color:#475569;font-size:14px;">Geben Sie diesen 6-stelligen Code im <strong>${restName} Cockpit</strong> ein, um Ihr neues Admin-Passwort zu speichern:</p>
      <div style="font-size:32px;font-weight:900;letter-spacing:8px;color:#ea580c;background:#fff7ed;border:1px solid #fed7aa;padding:16px;text-align:center;border-radius:12px;margin:16px 0;">${code}</div>
      <p style="color:#64748b;font-size:12.5px;">Gültig für 10 Minuten.</p>
    </div>`
  );
  if (!mailRes.sent) {
    return res.status(502).json({
      error: `Bestätigungs-E-Mail konnte nicht gesendet werden (${mailRes.error || 'SMTP-Fehler'}).`,
    });
  }
  const adminTok = String(req.headers['x-admin-token'] || 'admin');
  adminPasswordChangeOtps.set(adminTok, {
    code,
    email: targetEmail,
    expiresAt: Date.now() + 10 * 60 * 1000,
    attempts: 0,
  });
  return res.json({
    ok: true,
    masked_email: maskEmailForUi(targetEmail),
    message: `Bestätigungscode wurde an ${maskEmailForUi(targetEmail)} gesendet.`,
  });
});

app.post('/api/admin/security-email/test', requireAdmin, limitAdminLogin, async (req, res) => {
  const settings = mergeRuntimeSmtp(dbMod.getSettings(true), req.body);
  const overrideEmail = String((req.body && req.body.email) || '').trim();
  const targetEmail =
    overrideEmail && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(overrideEmail)
      ? overrideEmail
      : resolveAdminSecurityEmail(settings);
  if (!targetEmail) {
    return res.status(400).json({ error: 'Bitte eine gültige Sicherheits-E-Mail eingeben.' });
  }
  if (!hasSmtpConfigured(settings)) {
    return res.status(400).json({ error: 'Bitte zuerst unten Ihre SMTP-Zugangsdaten eintragen & speichern.' });
  }
  const restName = settings.restaurant_name || 'Pizzeria Feuerstein';
  const mailRes = await notifyMod.sendEmail(
    settings,
    targetEmail,
    `✅ 2FA Test-E-Mail – ${restName}`,
    `Hallo,\n\nIhre Sicherheits-E-Mail für 2-Faktor-Login und Passwortänderungen im ${restName} Cockpit funktioniert einwandfrei!`,
    `<div style="font-family:Arial,sans-serif;padding:20px;border:1px solid #bbf7d0;background:#f0fdf4;border-radius:12px;color:#14532d;">
      <h3 style="margin:0 0 6px;">✅ Sicherheits-E-Mail funktioniert!</h3>
      <p style="margin:0;font-size:14px;">2-Faktor-Login (2FA) &amp; Passwort-OTP-Codes für <strong>${restName}</strong> können zuverlässig zugestellt werden.</p>
    </div>`
  );
  if (!mailRes.sent) {
    return res.status(502).json({ error: `Test-E-Mail fehlgeschlagen: ${mailRes.error || 'SMTP-Fehler'}` });
  }
  return res.json({ ok: true, message: `Test-E-Mail erfolgreich an ${maskEmailForUi(targetEmail)} gesendet!` });
});

app.post('/api/admin/logout', (req, res) => {
  const token = String(req.headers['x-admin-token'] || req.query.token || '').trim();
  if (token) activeTokens.delete(token);
  res.json({ ok: true });
});

app.get('/api/admin/verify', requireAdmin, (_req, res) => {
  res.json({ ok: true });
});

// SSE Stream for PC Desktop App (real-time incoming orders!)
app.get('/api/admin/stream', requireAdmin, (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  adminSseClients.add(res);
  res.write(`event: connected\ndata: ${JSON.stringify({ ts: Date.now() })}\n\n`);

  req.on('close', () => {
    adminSseClients.delete(res);
  });
});

// Orders Management
app.get('/api/admin/orders', requireAdmin, (req, res) => {
  const status = req.query.status;
  let rows;
  if (status && status !== 'all') {
    rows = dbMod.queryAll('SELECT * FROM orders WHERE status = ? ORDER BY id DESC LIMIT 200', [status]);
  } else {
    rows = dbMod.queryAll('SELECT * FROM orders ORDER BY id DESC LIMIT 200');
  }
  const orders = rows.map((r) => dbMod.getOrderWithItems(r));
  res.json({ orders });
});

app.patch('/api/admin/orders/:id/status', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const { status, estimated_minutes } = req.body || {};
  const allowed = ['new', 'accepted', 'preparing', 'delivering', 'completed', 'cancelled'];
  if (!allowed.includes(status)) {
    return res.status(400).json({ error: 'Ungültiger Bestellstatus.' });
  }
  const existing = dbMod.queryOne('SELECT * FROM orders WHERE id = ?', [id]);
  if (!existing) {
    return res.status(404).json({ error: 'Bestellung nicht gefunden.' });
  }
  const est =
    estimated_minutes !== undefined
      ? Math.max(5, Math.min(90, parseInt(estimated_minutes, 10) || 40))
      : Number(existing.estimated_minutes || 40);
  const nowIso = new Date().toISOString();

  let promisedTime = existing.promised_time || '';
  let acceptedAt = existing.accepted_at || '';

  if (status === 'accepted' || estimated_minutes !== undefined) {
    promisedTime = calcPromisedTimeBerlin(est);
    if (!acceptedAt) acceptedAt = nowIso;
  }

  dbMod.run(
    'UPDATE orders SET status = ?, estimated_minutes = ?, promised_time = ?, accepted_at = ?, updated_at = ? WHERE id = ?',
    [status, est, promisedTime, acceptedAt, nowIso, id]
  );
  dbMod.persist();

  const updated = dbMod.getOrderWithItems(dbMod.queryOne('SELECT * FROM orders WHERE id = ?', [id]));
  broadcastAdmin('order_updated', updated);
  broadcastOrderTracker(updated.order_number, updated);

  // Manuelle Testbestellungen (PP-TEST-OK) dürfen niemals Kunden-SMS oder E-Mail auslösen.
  const isManualTestOrder = String(existing.payment_ref || '') === 'PP-TEST-OK';
  // Status-Benachrichtigung per SMS + E-Mail nur für echte Bestellungen.
  if (!isManualTestOrder && (status === 'accepted' || status === 'delivering') && existing.status !== status) {
    const fullSettings = dbMod.getSettings(true);
    if (fullSettings.notify_on_accept_enabled !== 'false') {
      notifyMod.sendOrderNotifications(fullSettings, updated, status).catch((err) => {
        console.error(`Notification error (${status}):`, err.message);
      });
    }
  }

  res.json({ order: updated });
});

app.delete('/api/admin/orders/all', requireAdmin, (req, res) => {
  if (String((req.body || {}).confirmation || '') !== 'ALLE BESTELLUNGEN LÖSCHEN') {
    return res.status(400).json({ error: 'Löschen abgebrochen: Sicherheitsbestätigung fehlt.' });
  }
  const countRow = dbMod.queryOne('SELECT COUNT(*) AS count FROM orders');
  const deleted = Number((countRow && countRow.count) || 0);
  dbMod.run('DELETE FROM order_items');
  dbMod.run('DELETE FROM orders');
  dbMod.persist();
  broadcastAdmin('orders_deleted', { count: deleted });
  res.json({ ok: true, deleted });
});

app.delete('/api/admin/orders/:id', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Ungültige Bestell-ID.' });
  const order = dbMod.queryOne('SELECT id, order_number FROM orders WHERE id = ?', [id]);
  if (!order) return res.status(404).json({ error: 'Bestellung nicht gefunden.' });
  if (String((req.body || {}).confirmation || '') !== String(order.order_number)) {
    return res.status(400).json({ error: `Löschen abgebrochen: Bitte die Bestellnummer ${order.order_number} exakt bestätigen.` });
  }
  dbMod.run('DELETE FROM order_items WHERE order_id = ?', [id]);
  dbMod.run('DELETE FROM orders WHERE id = ?', [id]);
  dbMod.persist();
  broadcastAdmin('order_deleted', { id });
  res.json({ ok: true, deleted: true, order_number: order.order_number });
});

// Trigger a realistic test order right from the PC App so owner can test Feuerstein popup, alarm, Google Maps & 80mm Bon!
app.post('/api/admin/orders/test', requireAdmin, (_req, res) => {
  const nowIso = new Date().toISOString();
  const orderNumber = dbMod.generateOrderNumber();
  const receiptNums = dbMod.getNextReceiptNumbers('0421-015563070421');
  const orderId = dbMod.run(
    `INSERT INTO orders (
      order_number, status, order_type, customer_name, customer_phone, customer_email,
      street, house_number, zip_code, city, floor_bell, notes, requested_time,
      payment_method, payment_status, payment_ref,
      subtotal, delivery_fee, total, estimated_minutes, promised_time, accepted_at,
      re_number, an_number, customer_no, created_at, updated_at
    ) VALUES (?, 'new', 'delivery', 'Peggy Bartsch (Test)', '0421-015563070421', 'test@beispiel.de',
      'Rosenblumweg 88', '88', '28279', 'Bremen', '1',
      '', 'Schnellstmöglich',
      'paypal', 'paid_online', 'PP-TEST-OK', 41.70, 1.00, 42.70, 40, '', '', ?, ?, ?, ?, ?)`,
    [orderNumber, receiptNums.re_number, receiptNums.an_number, receiptNums.customer_no, nowIso, nowIso]
  );

  dbMod.run(
    `INSERT INTO order_items (order_id, item_id, item_code, item_name, variant_label, unit_price, quantity, extras_json, item_note, tax_rate, line_total)
     VALUES (?, NULL, '', 'Pizza Chicken Hollandaise', 'Groß, Ø 32cm', 18.00, 1, ?, '', 7, 23.20)`,
    [
      orderId,
      JSON.stringify([
        { name: 'mit Ananas', price: 1.5 },
        { name: 'Sauce Hollandaise', price: 1.8 },
        { name: 'Speck', price: 1.9 },
      ]),
    ]
  );
  dbMod.run(
    `INSERT INTO order_items (order_id, item_id, item_code, item_name, variant_label, unit_price, quantity, extras_json, item_note, tax_rate, line_total)
     VALUES (?, NULL, '', 'Pizza Feuerstein (scharf)', 'Groß, Ø 32cm', 16.50, 1, '[]', '', 7, 16.50)`,
    [orderId]
  );
  dbMod.run(
    `INSERT INTO order_items (order_id, item_id, item_code, item_name, variant_label, unit_price, quantity, extras_json, item_note, tax_rate, line_total)
     VALUES (?, NULL, '', 'Knoblauchcreme', '', 2.00, 1, '[]', '', 19, 2.00)`,
    [orderId]
  );
  dbMod.persist();

  const fullOrder = dbMod.getOrderWithItems(dbMod.queryOne('SELECT * FROM orders WHERE id = ?', [orderId]));
  broadcastAdmin('new_order', fullOrder);
  res.status(201).json({ order: fullOrder });
});

// ============================================================
// ADMIN DELIVERY ZONES & STREETS MANAGEMENT (PLZ + Straßen)
// ============================================================

app.get('/api/admin/delivery-zones', requireAdmin, (_req, res) => {
  res.json({ zones: dbMod.getDeliveryZones(true) });
});

app.post('/api/admin/delivery-zones', requireAdmin, (req, res) => {
  const { zip_code, city, min_order, delivery_fee, active } = req.body || {};
  const zip = String(zip_code || '').trim();
  const cityName = String(city || 'Bremen').trim();
  if (!/^\d{5}$/.test(zip)) {
    return res.status(400).json({ error: 'Bitte eine gültige 5-stellige PLZ eingeben.' });
  }
  const existing = dbMod.queryOne('SELECT id FROM delivery_zones WHERE zip_code = ?', [zip]);
  if (existing) {
    return res.status(400).json({ error: `PLZ ${zip} existiert bereits.` });
  }
  const maxOrder = dbMod.queryOne('SELECT MAX(sort_order) AS m FROM delivery_zones');
  const sortOrder = ((maxOrder && maxOrder.m) || 0) + 1;
  const id = dbMod.run(
    `INSERT INTO delivery_zones (zip_code, city, min_order, delivery_fee, active, sort_order)
     VALUES (?, ?, ?, ?, ?, ?)`,
    [zip, cityName, Number(min_order || 18), Number(delivery_fee || 1), active === false ? 0 : 1, sortOrder]
  );
  dbMod.persist();
  broadcastMenuChange();
  res.status(201).json({ id, zones: dbMod.getDeliveryZones(true) });
});

app.put('/api/admin/delivery-zones/:id', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const { city, min_order, delivery_fee, active } = req.body || {};
  const existing = dbMod.queryOne('SELECT * FROM delivery_zones WHERE id = ?', [id]);
  if (!existing) {
    return res.status(404).json({ error: 'PLZ-Zone nicht gefunden.' });
  }
  dbMod.run(
    'UPDATE delivery_zones SET city = ?, min_order = ?, delivery_fee = ?, active = ? WHERE id = ?',
    [
      city !== undefined ? String(city).trim() : existing.city,
      min_order !== undefined ? Number(min_order) : Number(existing.min_order),
      delivery_fee !== undefined ? Number(delivery_fee) : Number(existing.delivery_fee),
      active !== undefined ? (active ? 1 : 0) : existing.active,
      id,
    ]
  );
  dbMod.persist();
  broadcastMenuChange();
  res.json({ zones: dbMod.getDeliveryZones(true) });
});

app.delete('/api/admin/delivery-zones/:id', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const existing = dbMod.queryOne('SELECT * FROM delivery_zones WHERE id = ?', [id]);
  if (!existing) {
    return res.status(404).json({ error: 'PLZ-Zone nicht gefunden.' });
  }
  dbMod.run('DELETE FROM delivery_streets WHERE zip_code = ?', [existing.zip_code]);
  dbMod.run('DELETE FROM delivery_zones WHERE id = ?', [id]);
  dbMod.persist();
  broadcastMenuChange();
  res.json({ ok: true, zones: dbMod.getDeliveryZones(true) });
});

app.get('/api/admin/delivery-zones/:zip/streets', requireAdmin, (req, res) => {
  const zip = String(req.params.zip || '').trim();
  const q = String(req.query.q || '').trim();
  const streets = dbMod.getStreetsForZip(zip, q, true);
  res.json({ zip_code: zip, streets });
});

app.post('/api/admin/delivery-zones/:zip/streets', requireAdmin, (req, res) => {
  const zip = String(req.params.zip || '').trim();
  const zone = dbMod.queryOne('SELECT * FROM delivery_zones WHERE zip_code = ?', [zip]);
  if (!zone) {
    return res.status(404).json({ error: `PLZ ${zip} nicht gefunden.` });
  }
  const { street_name, streets_text } = req.body || {};
  const list = [];
  if (street_name && String(street_name).trim()) {
    list.push(String(street_name).trim());
  }
  if (streets_text && String(streets_text).trim()) {
    String(streets_text)
      .split(/[\r\n;]+/)
      .map((s) => s.trim())
      .filter(Boolean)
      .forEach((s) => list.push(s));
  }
  if (list.length === 0) {
    return res.status(400).json({ error: 'Bitte mindestens einen Straßennamen eingeben.' });
  }

  let added = 0;
  list.forEach((name) => {
    const exists = dbMod.queryOne(
      'SELECT id FROM delivery_streets WHERE zip_code = ? AND LOWER(street_name) = LOWER(?)',
      [zip, name]
    );
    if (!exists) {
      dbMod.run('INSERT INTO delivery_streets (zip_code, street_name, active) VALUES (?, ?, 1)', [
        zip,
        name,
      ]);
      added += 1;
    }
  });
  dbMod.persist();
  res.status(201).json({ added, streets: dbMod.getStreetsForZip(zip, '', true) });
});

app.delete('/api/admin/delivery-streets/:id', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  dbMod.run('DELETE FROM delivery_streets WHERE id = ?', [id]);
  dbMod.persist();
  res.json({ ok: true });
});

// Statistics & CSV Export
app.get('/api/admin/stats', requireAdmin, (_req, res) => {
  const allOrders = dbMod.queryAll("SELECT * FROM orders WHERE status != 'cancelled'");
  const todayStr = new Date().toISOString().slice(0, 10);
  const todayOrders = allOrders.filter((o) => String(o.created_at).startsWith(todayStr));

  const sumTotal = (arr) => Number(arr.reduce((acc, o) => acc + Number(o.total || 0), 0).toFixed(2));
  const todayRevenue = sumTotal(todayOrders);
  const totalRevenue = sumTotal(allOrders);
  const avgOrderValue = allOrders.length > 0 ? Number((totalRevenue / allOrders.length).toFixed(2)) : 0;

  const byPayment = {};
  allOrders.forEach((o) => {
    byPayment[o.payment_method] = (byPayment[o.payment_method] || 0) + 1;
  });

  const topItems = dbMod.queryAll(`
    SELECT oi.item_name, SUM(oi.quantity) AS total_qty, ROUND(SUM(oi.line_total), 2) AS total_sales
    FROM order_items oi
    JOIN orders o ON o.id = oi.order_id
    WHERE o.status != 'cancelled'
    GROUP BY oi.item_name
    ORDER BY total_qty DESC
    LIMIT 10
  `);

  res.json({
    today_count: todayOrders.length,
    today_revenue: todayRevenue,
    total_count: allOrders.length,
    total_revenue: totalRevenue,
    avg_order_value: avgOrderValue,
    by_payment: byPayment,
    top_items: topItems,
  });
});

// Schutz vor Excel-/CSV-Formula-Injection (=, +, -, @ am Zeilenanfang neutralisieren)
function csvSafeCell(val) {
  let s = String(val ?? '').replace(/\r?\n/g, ' ');
  if (/^[=+\-@\t\r]/.test(s)) {
    s = `'${s}`;
  }
  return `"${s.replace(/"/g, '""')}"`;
}

function roundMoney(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function fmtCsvEuro(n) {
  return roundMoney(n).toFixed(2).replace('.', ',');
}

function parseBerlinDateParts(isoStr) {
  const d = new Date(isoStr || Date.now());
  if (Number.isNaN(d.getTime())) {
    const fallback = String(isoStr || '').slice(0, 10) || '1970-01-01';
    return { dateKey: fallback, timeStr: '00:00', dateDE: fallback, dateObj: new Date() };
  }
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Europe/Berlin',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(d);
    const get = (t) => (parts.find((p) => p.type === t) || {}).value || '00';
    const y = get('year');
    const m = get('month');
    const day = get('day');
    const hh = get('hour') === '24' ? '00' : get('hour');
    const mm = get('minute');
    return {
      dateKey: `${y}-${m}-${day}`,
      timeStr: `${hh}:${mm}`,
      dateDE: `${day}.${m}.${y}`,
      dateObj: new Date(`${y}-${m}-${day}T12:00:00Z`),
    };
  } catch (_e) {
    const dk = d.toISOString().slice(0, 10);
    const [y, m, day] = dk.split('-');
    return {
      dateKey: dk,
      timeStr: d.toISOString().slice(11, 16),
      dateDE: `${day}.${m}.${y}`,
      dateObj: new Date(`${dk}T12:00:00Z`),
    };
  }
}

function getIsoWeekInfo(dateKey) {
  const [y, m, d] = String(dateKey).split('-').map(Number);
  const utc = new Date(Date.UTC(y || 2026, (m || 1) - 1, d || 1));
  const dayNum = utc.getUTCDay() || 7; // Mo=1 .. So=7
  const monday = new Date(utc);
  monday.setUTCDate(utc.getUTCDate() - (dayNum - 1));
  const sunday = new Date(monday);
  sunday.setUTCDate(monday.getUTCDate() + 6);

  const thursday = new Date(utc);
  thursday.setUTCDate(utc.getUTCDate() + (4 - dayNum));
  const isoYear = thursday.getUTCFullYear();
  const yearStart = new Date(Date.UTC(isoYear, 0, 1));
  const weekNo = Math.ceil((((thursday - yearStart) / 86400000) + 1) / 7);

  const fmtDE = (dt) => {
    const dd = String(dt.getUTCDate()).padStart(2, '0');
    const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
    const yy = dt.getUTCFullYear();
    return `${dd}.${mm}.${yy}`;
  };
  const kwStr = String(weekNo).padStart(2, '0');
  return {
    key: `${isoYear}-W${kwStr}`,
    label: `KW ${kwStr} / ${isoYear}`,
    range: `${fmtDE(monday)} – ${fmtDE(sunday)}`,
  };
}

const MONTH_NAMES_DE = [
  'Januar', 'Februar', 'März', 'April', 'Mai', 'Juni',
  'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember',
];

function getMonthInfo(dateKey) {
  const [y, m] = String(dateKey).split('-').map(Number);
  const mm = String(m || 1).padStart(2, '0');
  const mName = MONTH_NAMES_DE[(m || 1) - 1] || mm;
  return {
    key: `${y || 2026}-${mm}`,
    label: `${mName} ${y || 2026}`,
  };
}

const PAYMENT_PROVIDERS_CATALOG = [
  {
    key: 'paypal',
    aliases: ['paypal'],
    label: 'PayPal',
    category: 'online',
    enabledKey: 'pay_paypal_enabled',
    defaultPct: 2.49,
    defaultFix: 0.35,
    accent: '#0070ba',
  },
  {
    key: 'apple_pay',
    aliases: ['apple_pay', 'applepay'],
    label: 'Apple Pay',
    category: 'online',
    enabledKey: 'pay_apple_pay_enabled',
    defaultPct: 1.50,
    defaultFix: 0.25,
    accent: '#111318',
  },
  {
    key: 'google_pay',
    aliases: ['google_pay', 'googlepay'],
    label: 'Google Pay',
    category: 'online',
    enabledKey: 'pay_google_pay_enabled',
    defaultPct: 1.50,
    defaultFix: 0.25,
    accent: '#1a73e8',
  },
  {
    key: 'visa_mastercard',
    aliases: ['visa_mastercard', 'credit_card', 'card_online'],
    label: 'Visa / Mastercard',
    category: 'online',
    enabledKey: 'pay_visa_mastercard_enabled',
    defaultPct: 1.50,
    defaultFix: 0.25,
    accent: '#1d4ed8',
  },
  {
    key: 'stripe',
    aliases: ['stripe'],
    label: 'Stripe Online',
    category: 'online',
    enabledKey: 'pay_stripe_enabled',
    defaultPct: 1.50,
    defaultFix: 0.25,
    accent: '#635bff',
  },
  {
    key: 'klarna',
    aliases: ['klarna'],
    label: 'Klarna',
    category: 'online',
    enabledKey: 'pay_klarna_enabled',
    defaultPct: 2.99,
    defaultFix: 0.35,
    accent: '#0b051d',
  },
  {
    key: 'card_door',
    aliases: ['card_door', 'card_delivery', 'ec_cash', 'ec'],
    label: 'EC-/Karte an der Tür',
    category: 'terminal',
    enabledKey: 'pay_card_door_enabled',
    defaultPct: 0.95,
    defaultFix: 0.08,
    accent: '#0f766e',
  },
  {
    key: 'cash',
    aliases: ['cash', 'bar'],
    label: 'Barzahlung (Kasse)',
    category: 'cash',
    enabledKey: 'pay_cash_enabled',
    defaultPct: 0.0,
    defaultFix: 0.0,
    accent: '#15803d',
  },
];

function normalizePaymentProviderKey(method) {
  const raw = String(method || 'cash').toLowerCase().trim();
  for (const p of PAYMENT_PROVIDERS_CATALOG) {
    if (p.key === raw || p.aliases.includes(raw)) return p.key;
  }
  return raw || 'cash';
}

function getPaymentLabelDE(method) {
  const norm = normalizePaymentProviderKey(method);
  const found = PAYMENT_PROVIDERS_CATALOG.find((p) => p.key === norm);
  return found ? found.label : (method || 'Barzahlung');
}

const STATUS_LABELS_DE = {
  new: 'Neu',
  accepted: 'Angenommen',
  preparing: 'In Zubereitung',
  out_for_delivery: 'Unterwegs',
  ready: 'Abholbereit',
  completed: 'Abgeschlossen',
  cancelled: 'Storniert',
};

function createEmptyBucket(key, label, range = '') {
  return {
    key,
    label,
    range,
    orders_count: 0,
    cancelled_count: 0,
    delivery_count: 0,
    pickup_count: 0,
    cash_total: 0,
    online_card_total: 0,
    subtotal: 0,
    delivery_fee: 0,
    discount_total: 0,
    gross_7: 0,
    net_7: 0,
    vat_7: 0,
    gross_19: 0,
    net_19: 0,
    vat_19: 0,
    net_total: 0,
    vat_total: 0,
    gross_total: 0,
  };
}

function addOrderToBucket(bucket, enriched) {
  if (enriched.is_cancelled) {
    bucket.cancelled_count += 1;
    return;
  }
  bucket.orders_count += 1;
  if (enriched.order_type === 'pickup') bucket.pickup_count += 1;
  else bucket.delivery_count += 1;

  if (enriched.is_cash) bucket.cash_total = roundMoney(bucket.cash_total + enriched.total);
  else bucket.online_card_total = roundMoney(bucket.online_card_total + enriched.total);

  bucket.subtotal = roundMoney(bucket.subtotal + enriched.subtotal);
  bucket.delivery_fee = roundMoney(bucket.delivery_fee + enriched.delivery_fee);
  bucket.discount_total = roundMoney(bucket.discount_total + enriched.discount_total);

  bucket.gross_7 = roundMoney(bucket.gross_7 + enriched.gross_7);
  bucket.net_7 = roundMoney(bucket.net_7 + enriched.net_7);
  bucket.vat_7 = roundMoney(bucket.vat_7 + enriched.vat_7);

  bucket.gross_19 = roundMoney(bucket.gross_19 + enriched.gross_19);
  bucket.net_19 = roundMoney(bucket.net_19 + enriched.net_19);
  bucket.vat_19 = roundMoney(bucket.vat_19 + enriched.vat_19);

  bucket.net_total = roundMoney(bucket.net_7 + bucket.net_19);
  bucket.vat_total = roundMoney(bucket.vat_7 + bucket.vat_19);
  bucket.gross_total = roundMoney(bucket.gross_total + enriched.total);
}

function buildAccountingReport({ from = '', to = '', includeCancelled = false } = {}) {
  const fromClean = /^\d{4}-\d{2}-\d{2}$/.test(String(from).trim()) ? String(from).trim() : '';
  const toClean = /^\d{4}-\d{2}-\d{2}$/.test(String(to).trim()) ? String(to).trim() : '';

  const allOrders = dbMod.queryAll('SELECT * FROM orders ORDER BY id DESC');
  const allItems = dbMod.queryAll('SELECT order_id, item_name, variant_label, quantity, line_total, tax_rate FROM order_items ORDER BY id ASC');

  const itemsByOrder = new Map();
  for (const it of allItems) {
    const oid = Number(it.order_id);
    if (!itemsByOrder.has(oid)) itemsByOrder.set(oid, []);
    itemsByOrder.get(oid).push(it);
  }

  const dailyMap = new Map();
  const weeklyMap = new Map();
  const monthlyMap = new Map();
  const yearlyMap = new Map();
  const paymentMap = new Map();

  const summary = createEmptyBucket('total', 'Gesamt');
  summary.cancelled_total = 0;
  summary.delivery_revenue = 0;
  summary.pickup_revenue = 0;

  const enrichedOrders = [];

  for (const o of allOrders) {
    const dt = parseBerlinDateParts(o.created_at);
    if (fromClean && dt.dateKey < fromClean) continue;
    if (toClean && dt.dateKey > toClean) continue;

    const isCancelled = String(o.status) === 'cancelled';
    const items = itemsByOrder.get(Number(o.id)) || [];
    const total = roundMoney(o.total);
    const subtotal = roundMoney(o.subtotal);
    const deliveryFee = roundMoney(o.delivery_fee);
    const discountTotal = roundMoney(Number(o.discount_amount || 0) + Number(o.stamp_reward_discount || 0));

    // 7% (Speisen) vs 19% (Getränke) exakt auf Bestell-Gesamtbetrag aufteilen
    let raw7 = 0;
    let raw19 = 0;
    for (const it of items) {
      const lt = Number(it.line_total || 0);
      if (Number(it.tax_rate) === 19) raw19 += lt;
      else raw7 += lt;
    }
    if (raw7 > 0 || raw19 === 0) raw7 += deliveryFee;
    else raw19 += deliveryFee;

    const rawSum = raw7 + raw19;
    let gross19 = 0;
    let gross7 = total;
    if (rawSum > 0 && raw19 > 0) {
      gross19 = roundMoney((raw19 / rawSum) * total);
      gross7 = roundMoney(total - gross19);
    }
    const net7 = roundMoney(gross7 / 1.07);
    const vat7 = roundMoney(gross7 - net7);
    const net19 = roundMoney(gross19 / 1.19);
    const vat19 = roundMoney(gross19 - net19);

    const payKey = normalizePaymentProviderKey(o.payment_method);
    const isCash = payKey === 'cash';
    const itemsSummary = items
      .map((it) => `${it.quantity}x ${it.item_name}${it.variant_label ? ` (${it.variant_label})` : ''}`)
      .join(', ');

    const enriched = {
      id: o.id,
      order_number: o.order_number,
      re_number: o.re_number || 0,
      an_number: o.an_number || 0,
      date_key: dt.dateKey,
      date_de: dt.dateDE,
      time_str: dt.timeStr,
      created_at: o.created_at,
      status: o.status,
      status_de: STATUS_LABELS_DE[o.status] || o.status,
      is_cancelled: isCancelled,
      order_type: o.order_type === 'pickup' ? 'pickup' : 'delivery',
      order_type_de: o.order_type === 'pickup' ? 'Abholung' : 'Lieferung',
      customer_name: o.customer_name || '',
      customer_phone: o.customer_phone || '',
      address: o.order_type === 'pickup'
        ? 'Selbstabholung'
        : [o.street, o.house_number, o.zip_code, o.city].filter(Boolean).join(' ').replace(/\s+,/g, ','),
      payment_method: payKey,
      payment_label: getPaymentLabelDE(payKey),
      is_cash: isCash,
      items_summary: itemsSummary,
      items_count: items.reduce((s, it) => s + Number(it.quantity || 1), 0),
      subtotal,
      delivery_fee: deliveryFee,
      discount_total: discountTotal,
      gross_7: isCancelled ? 0 : gross7,
      net_7: isCancelled ? 0 : net7,
      vat_7: isCancelled ? 0 : vat7,
      gross_19: isCancelled ? 0 : gross19,
      net_19: isCancelled ? 0 : net19,
      vat_19: isCancelled ? 0 : vat19,
      net_total: isCancelled ? 0 : roundMoney(net7 + net19),
      vat_total: isCancelled ? 0 : roundMoney(vat7 + vat19),
      total,
    };

    if (!isCancelled || includeCancelled) {
      enrichedOrders.push(enriched);
    }

    // Gesamt & Stornos
    if (isCancelled) {
      summary.cancelled_total = roundMoney(summary.cancelled_total + total);
    } else if (enriched.order_type === 'pickup') {
      summary.pickup_revenue = roundMoney(summary.pickup_revenue + total);
    } else {
      summary.delivery_revenue = roundMoney(summary.delivery_revenue + total);
    }
    addOrderToBucket(summary, enriched);

    // Zahlungsarten (nur gültige Bestellungen)
    if (!isCancelled) {
      if (!paymentMap.has(payKey)) {
        paymentMap.set(payKey, {
          key: payKey,
          label: getPaymentLabelDE(payKey),
          is_cash: isCash,
          count: 0,
          total: 0,
        });
      }
      const pm = paymentMap.get(payKey);
      pm.count += 1;
      pm.total = roundMoney(pm.total + total);
    }

    // Tages-Bucket
    if (!dailyMap.has(dt.dateKey)) {
      dailyMap.set(dt.dateKey, createEmptyBucket(dt.dateKey, dt.dateDE));
    }
    addOrderToBucket(dailyMap.get(dt.dateKey), enriched);

    // Wochen-Bucket (ISO KW)
    const wk = getIsoWeekInfo(dt.dateKey);
    if (!weeklyMap.has(wk.key)) {
      weeklyMap.set(wk.key, createEmptyBucket(wk.key, wk.label, wk.range));
    }
    addOrderToBucket(weeklyMap.get(wk.key), enriched);

    // Monats-Bucket
    const mo = getMonthInfo(dt.dateKey);
    if (!monthlyMap.has(mo.key)) {
      monthlyMap.set(mo.key, createEmptyBucket(mo.key, mo.label));
    }
    addOrderToBucket(monthlyMap.get(mo.key), enriched);

    // Jahres-Bucket
    const yrKey = String(dt.dateKey).slice(0, 4) || '2026';
    if (!yearlyMap.has(yrKey)) {
      yearlyMap.set(yrKey, createEmptyBucket(yrKey, `Jahr ${yrKey}`, `01.01.${yrKey} – 31.12.${yrKey}`));
    }
    addOrderToBucket(yearlyMap.get(yrKey), enriched);
  }

  summary.avg_order_value = summary.orders_count > 0
    ? roundMoney(summary.gross_total / summary.orders_count)
    : 0;

  const sortDesc = (a, b) => (a.key < b.key ? 1 : a.key > b.key ? -1 : 0);
  const daily = Array.from(dailyMap.values()).sort(sortDesc);
  const weekly = Array.from(weeklyMap.values()).sort(sortDesc);
  const monthly = Array.from(monthlyMap.values()).sort(sortDesc);
  const yearly = Array.from(yearlyMap.values()).sort(sortDesc);
  const by_payment = Array.from(paymentMap.values()).sort((a, b) => b.total - a.total);

  const settings = dbMod.getSettings(false);
  const fullSettingsForSmtp = dbMod.getSettings(true);

  // Premium Einzel-Auswertung für JEDE Zahlungsart (alle aktiven + evtl. historische) inkl. Gebühren & Netto-Auszahlung
  const parseFeeNum = (val, fallback) => {
    const n = Number(String(val ?? '').replace(',', '.'));
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  };

  const payment_breakdown = PAYMENT_PROVIDERS_CATALOG.map((prov) => {
    const enabled = String(settings[prov.enabledKey] ?? 'true') === 'true';
    const pm = paymentMap.get(prov.key);
    const count = pm ? pm.count : 0;
    const gross_total = pm ? roundMoney(pm.total) : 0;
    const fee_pct = parseFeeNum(settings[`pay_fee_${prov.key}_pct`], prov.defaultPct);
    const fee_fix = parseFeeNum(settings[`pay_fee_${prov.key}_fix`], prov.defaultFix);
    const fee_total = count > 0
      ? roundMoney(gross_total * (fee_pct / 100) + count * fee_fix)
      : 0;
    const net_payout = roundMoney(Math.max(0, gross_total - fee_total));
    const effective_fee_pct = gross_total > 0 ? roundMoney((fee_total / gross_total) * 100) : 0;
    const share_pct = summary.gross_total > 0 ? roundMoney((gross_total / summary.gross_total) * 100) : 0;

    return {
      key: prov.key,
      label: prov.label,
      category: prov.category, // 'online' | 'terminal' | 'cash'
      is_cash: prov.category === 'cash',
      enabled,
      accent: prov.accent,
      count,
      gross_total,
      fee_pct,
      fee_fix,
      fee_total,
      net_payout,
      effective_fee_pct,
      share_pct,
    };
  });

  // Falls noch andere/unbekannte Zahlungsarten in alten Bestellungen vorkommen
  for (const [k, pm] of paymentMap.entries()) {
    if (!payment_breakdown.some((p) => p.key === k)) {
      const gross_total = roundMoney(pm.total);
      payment_breakdown.push({
        key: k,
        label: pm.label,
        category: pm.is_cash ? 'cash' : 'online',
        is_cash: pm.is_cash,
        enabled: false,
        accent: '#6b7280',
        count: pm.count,
        gross_total,
        fee_pct: 0,
        fee_fix: 0,
        fee_total: 0,
        net_payout: gross_total,
        effective_fee_pct: 0,
        share_pct: summary.gross_total > 0 ? roundMoney((gross_total / summary.gross_total) * 100) : 0,
      });
    }
  }

  const sumGroup = (cat) => {
    const list = payment_breakdown.filter((p) => p.category === cat);
    const count = list.reduce((a, p) => a + p.count, 0);
    const gross = roundMoney(list.reduce((a, p) => a + p.gross_total, 0));
    const fees = roundMoney(list.reduce((a, p) => a + p.fee_total, 0));
    const net_payout = roundMoney(list.reduce((a, p) => a + p.net_payout, 0));
    return { count, gross, fees, net_payout };
  };

  const gOnline = sumGroup('online');
  const gTerminal = sumGroup('terminal');
  const gCash = sumGroup('cash');
  const allFees = roundMoney(gOnline.fees + gTerminal.fees + gCash.fees);
  const allNetPayout = roundMoney(summary.gross_total - allFees);

  const payment_fees_summary = {
    online_count: gOnline.count,
    online_gross: gOnline.gross,
    online_fees: gOnline.fees,
    online_net_payout: gOnline.net_payout,
    terminal_count: gTerminal.count,
    terminal_gross: gTerminal.gross,
    terminal_fees: gTerminal.fees,
    terminal_net_payout: gTerminal.net_payout,
    cash_count: gCash.count,
    cash_gross: gCash.gross,
    cash_fees: gCash.fees,
    cash_net_payout: gCash.net_payout,
    all_gross: summary.gross_total,
    all_fees: allFees,
    all_net_payout: allNetPayout,
    all_effective_fee_pct: summary.gross_total > 0 ? roundMoney((allFees / summary.gross_total) * 100) : 0,
    active_providers_count: payment_breakdown.filter((p) => p.enabled).length,
  };

  return {
    period: {
      from: fromClean || (daily.length ? daily[daily.length - 1].key : ''),
      to: toClean || (daily.length ? daily[0].key : ''),
      from_requested: fromClean,
      to_requested: toClean,
      include_cancelled: Boolean(includeCancelled),
      generated_at: new Date().toISOString(),
    },
    business: {
      name: settings.restaurant_name || 'Pizzeria Feuerstein',
      address: settings.restaurant_address || 'Bremen',
      phone: settings.restaurant_phone || '',
      email: settings.restaurant_email || settings.email || '',
      tax_note: settings.tax_id || settings.ust_id || '',
    },
    accountant: {
      name: settings.accountant_name || '',
      email: settings.accountant_email || '',
      smtp_ready: Boolean(hasSmtpConfigured(fullSettingsForSmtp)),
    },
    summary,
    by_payment,
    payment_breakdown,
    payment_fees_summary,
    yearly,
    monthly,
    weekly,
    daily,
    orders: enrichedOrders,
  };
}

// Buchhaltungs- & Umsatzbericht (JSON für Dashboard + Druck-Zettel / PDF)
app.get('/api/admin/accounting/report', requireAdmin, (req, res) => {
  try {
    const from = String(req.query.from || '').trim();
    const to = String(req.query.to || '').trim();
    const includeCancelled = req.query.include_cancelled === '1' || req.query.include_cancelled === 'true';
    const report = buildAccountingReport({ from, to, includeCancelled });
    res.json(report);
  } catch (err) {
    res.status(500).json({ error: err.message || 'Buchhaltungsbericht konnte nicht erstellt werden.' });
  }
});

function buildPeriodBucketCsvRows(buckets, periodColLabel, includeRangeCol = false) {
  const cols = [
    periodColLabel,
    ...(includeRangeCol ? ['Zeitraum'] : []),
    'Bestellungen',
    'Stornos',
    'Lieferung',
    'Abholung',
    'Barzahlung (EUR)',
    'Karte / Online (EUR)',
    'Rabatte (EUR)',
    'Liefergebuehr (EUR)',
    'Netto 7% (EUR)',
    'MwSt 7% (EUR)',
    'Brutto 7% (EUR)',
    'Netto 19% (EUR)',
    'MwSt 19% (EUR)',
    'Brutto 19% (EUR)',
    'Gesamt Netto (EUR)',
    'Gesamt MwSt (EUR)',
    'Gesamt Brutto (EUR)',
  ];
  const header = cols.join(';');
  const tot = createEmptyBucket('sum', 'GESAMT');
  const rows = buckets.map((b) => {
    tot.orders_count += b.orders_count;
    tot.cancelled_count += b.cancelled_count;
    tot.delivery_count += b.delivery_count;
    tot.pickup_count += b.pickup_count;
    tot.cash_total = roundMoney(tot.cash_total + b.cash_total);
    tot.online_card_total = roundMoney(tot.online_card_total + b.online_card_total);
    tot.discount_total = roundMoney(tot.discount_total + b.discount_total);
    tot.delivery_fee = roundMoney(tot.delivery_fee + b.delivery_fee);
    tot.net_7 = roundMoney(tot.net_7 + b.net_7);
    tot.vat_7 = roundMoney(tot.vat_7 + b.vat_7);
    tot.gross_7 = roundMoney(tot.gross_7 + b.gross_7);
    tot.net_19 = roundMoney(tot.net_19 + b.net_19);
    tot.vat_19 = roundMoney(tot.vat_19 + b.vat_19);
    tot.gross_19 = roundMoney(tot.gross_19 + b.gross_19);
    tot.net_total = roundMoney(tot.net_total + b.net_total);
    tot.vat_total = roundMoney(tot.vat_total + b.vat_total);
    tot.gross_total = roundMoney(tot.gross_total + b.gross_total);
    return [
      csvSafeCell(b.label),
      ...(includeRangeCol ? [csvSafeCell(b.range || '')] : []),
      b.orders_count,
      b.cancelled_count,
      b.delivery_count,
      b.pickup_count,
      fmtCsvEuro(b.cash_total),
      fmtCsvEuro(b.online_card_total),
      fmtCsvEuro(b.discount_total),
      fmtCsvEuro(b.delivery_fee),
      fmtCsvEuro(b.net_7),
      fmtCsvEuro(b.vat_7),
      fmtCsvEuro(b.gross_7),
      fmtCsvEuro(b.net_19),
      fmtCsvEuro(b.vat_19),
      fmtCsvEuro(b.gross_19),
      fmtCsvEuro(b.net_total),
      fmtCsvEuro(b.vat_total),
      fmtCsvEuro(b.gross_total),
    ].join(';');
  });

  const sumRow = [
    csvSafeCell('GESAMT / SUMME'),
    ...(includeRangeCol ? [csvSafeCell('')] : []),
    tot.orders_count,
    tot.cancelled_count,
    tot.delivery_count,
    tot.pickup_count,
    fmtCsvEuro(tot.cash_total),
    fmtCsvEuro(tot.online_card_total),
    fmtCsvEuro(tot.discount_total),
    fmtCsvEuro(tot.delivery_fee),
    fmtCsvEuro(tot.net_7),
    fmtCsvEuro(tot.vat_7),
    fmtCsvEuro(tot.gross_7),
    fmtCsvEuro(tot.net_19),
    fmtCsvEuro(tot.vat_19),
    fmtCsvEuro(tot.gross_19),
    fmtCsvEuro(tot.net_total),
    fmtCsvEuro(tot.vat_total),
    fmtCsvEuro(tot.gross_total),
  ].join(';');

  return [header, ...rows, sumRow];
}

function buildOrderDetailsCsvRows(orders, summary) {
  const header = [
    'RE-Nr',
    'Bestellnummer',
    'Datum',
    'Uhrzeit',
    'Status',
    'Art',
    'Kunde',
    'Telefon',
    'Adresse',
    'Artikel',
    'Zahlungsart',
    'Zwischensumme (EUR)',
    'Rabatt (EUR)',
    'Liefergebuehr (EUR)',
    'Netto 7% (EUR)',
    'MwSt 7% (EUR)',
    'Netto 19% (EUR)',
    'MwSt 19% (EUR)',
    'Gesamt Brutto (EUR)',
  ].join(';');

  const rows = orders.map((o) => [
    csvSafeCell(o.re_number ? `RE-${o.re_number}` : ''),
    csvSafeCell(o.order_number),
    csvSafeCell(o.date_de),
    csvSafeCell(o.time_str),
    csvSafeCell(o.status_de),
    csvSafeCell(o.order_type_de),
    csvSafeCell(o.customer_name),
    csvSafeCell(o.customer_phone),
    csvSafeCell(o.address),
    csvSafeCell(o.items_summary),
    csvSafeCell(o.payment_label),
    fmtCsvEuro(o.subtotal),
    fmtCsvEuro(o.discount_total),
    fmtCsvEuro(o.delivery_fee),
    fmtCsvEuro(o.net_7),
    fmtCsvEuro(o.vat_7),
    fmtCsvEuro(o.net_19),
    fmtCsvEuro(o.vat_19),
    fmtCsvEuro(o.is_cancelled ? 0 : o.total),
  ].join(';'));

  const sumRow = [
    csvSafeCell('GESAMT (ohne Stornos)'),
    csvSafeCell(`${summary.orders_count} Bestellungen`),
    '', '', '', '', '', '', '', '', '',
    fmtCsvEuro(summary.subtotal),
    fmtCsvEuro(summary.discount_total),
    fmtCsvEuro(summary.delivery_fee),
    fmtCsvEuro(summary.net_7),
    fmtCsvEuro(summary.vat_7),
    fmtCsvEuro(summary.net_19),
    fmtCsvEuro(summary.vat_19),
    fmtCsvEuro(summary.gross_total),
  ].join(';');

  return [header, ...rows, sumRow];
}

function buildPaymentFeesCsvRows(report) {
  const header = [
    'Zahlungsart',
    'Status im Laden',
    'Kategorie',
    'Bestellungen',
    'Bezahlt Brutto (EUR)',
    'Gebuehr (%)',
    'Fixgebuehr je Best. (EUR)',
    'Gebuehren Gesamt (EUR)',
    'Netto-Auszahlung (EUR)',
    'Anteil Umsatz (%)',
  ].join(';');

  const visible = (report.payment_breakdown || []).filter((p) => p.enabled || p.count > 0);
  const rows = visible.map((p) => [
    csvSafeCell(p.label),
    csvSafeCell(p.enabled ? 'Aktiv' : 'Deaktiviert (Altbestand)'),
    csvSafeCell(p.category === 'cash' ? 'Kasse (Bar)' : p.category === 'terminal' ? 'EC-Terminal' : 'Online-Zahlung'),
    p.count,
    fmtCsvEuro(p.gross_total),
    fmtCsvEuro(p.fee_pct),
    fmtCsvEuro(p.fee_fix),
    fmtCsvEuro(p.fee_total),
    fmtCsvEuro(p.net_payout),
    fmtCsvEuro(p.share_pct),
  ].join(';'));

  const pf = report.payment_fees_summary || {};
  const onlineSum = [
    csvSafeCell('SUMME ONLINE-ZAHLUNGEN'),
    csvSafeCell(''),
    csvSafeCell('Online'),
    pf.online_count || 0,
    fmtCsvEuro(pf.online_gross || 0),
    '', '',
    fmtCsvEuro(pf.online_fees || 0),
    fmtCsvEuro(pf.online_net_payout || 0),
    '',
  ].join(';');

  const allSum = [
    csvSafeCell('GESAMT ALLE ZAHLUNGSARTEN'),
    csvSafeCell(''),
    csvSafeCell('Gesamt'),
    report.summary.orders_count,
    fmtCsvEuro(pf.all_gross || report.summary.gross_total),
    fmtCsvEuro(pf.all_effective_fee_pct || 0),
    '',
    fmtCsvEuro(pf.all_fees || 0),
    fmtCsvEuro(pf.all_net_payout || report.summary.gross_total),
    '100,00',
  ].join(';');

  return [header, ...rows, onlineSum, allSum];
}

function generateAccountingCsvPayload({ type = 'buchhalter', from = '', to = '', includeCancelled = false } = {}) {
  const cleanType = String(type || 'details').toLowerCase().trim();
  const report = buildAccountingReport({ from, to, includeCancelled });
  const rangeSlug = (from || to)
    ? `${from || 'start'}_bis_${to || 'heute'}`
    : 'gesamt';

  let csvLines = [];
  let filename = `feuerstein-bestell-details-${rangeSlug}.csv`;

  if (cleanType === 'payments') {
    filename = `feuerstein-zahlungen-gebuehren-${rangeSlug}.csv`;
    csvLines = buildPaymentFeesCsvRows(report);
  } else if (cleanType === 'yearly') {
    filename = `feuerstein-jahresumsatz-${rangeSlug}.csv`;
    csvLines = buildPeriodBucketCsvRows(report.yearly, 'Jahr', true);
  } else if (cleanType === 'monthly') {
    filename = `feuerstein-monatsumsatz-${rangeSlug}.csv`;
    csvLines = buildPeriodBucketCsvRows(report.monthly, 'Monat', false);
  } else if (cleanType === 'weekly') {
    filename = `feuerstein-wochenumsatz-${rangeSlug}.csv`;
    csvLines = buildPeriodBucketCsvRows(report.weekly, 'Kalenderwoche', true);
  } else if (cleanType === 'daily') {
    filename = `feuerstein-tagesumsatz-${rangeSlug}.csv`;
    csvLines = buildPeriodBucketCsvRows(report.daily, 'Datum', false);
  } else if (cleanType === 'buchhalter') {
    filename = `feuerstein-buchhalter-bericht-${rangeSlug}.csv`;
    const s = report.summary;
    const periodLabel = (report.period.from || report.period.to)
      ? `${report.period.from || 'Anfang'} bis ${report.period.to || 'Heute'}`
      : 'Alle Bestellungen';
    const createdDE = parseBerlinDateParts(report.period.generated_at);

    csvLines = [
      [csvSafeCell('BUCHHALTUNGS- & UMSATZBERICHT'), csvSafeCell(report.business.name)].join(';'),
      [csvSafeCell('Adresse'), csvSafeCell(report.business.address)].join(';'),
      [csvSafeCell('Zeitraum'), csvSafeCell(periodLabel)].join(';'),
      [csvSafeCell('Erstellt am'), csvSafeCell(`${createdDE.dateDE} ${createdDE.timeStr} Uhr`)].join(';'),
      '',
      csvSafeCell('1. GESAMT-UMSATZ & MWST.-AUFSCHLUESSELUNG (OHNE STORNOS)'),
      ['Steuersatz', 'Netto (EUR)', 'MwSt (EUR)', 'Brutto (EUR)'].join(';'),
      [csvSafeCell('7 % MwSt. (Speisen & Lieferung)'), fmtCsvEuro(s.net_7), fmtCsvEuro(s.vat_7), fmtCsvEuro(s.gross_7)].join(';'),
      [csvSafeCell('19 % MwSt. (Getraenke)'), fmtCsvEuro(s.net_19), fmtCsvEuro(s.vat_19), fmtCsvEuro(s.gross_19)].join(';'),
      [csvSafeCell('GESAMT'), fmtCsvEuro(s.net_total), fmtCsvEuro(s.vat_total), fmtCsvEuro(s.gross_total)].join(';'),
      '',
      ['Kennzahl', 'Wert'].join(';'),
      [csvSafeCell('Gueltige Bestellungen'), s.orders_count].join(';'),
      [csvSafeCell('Stornierte Bestellungen (nicht im Umsatz)'), `${s.cancelled_count} (${fmtCsvEuro(s.cancelled_total)} EUR)`].join(';'),
      [csvSafeCell('Durchschnittlicher Bestellwert (EUR)'), fmtCsvEuro(s.avg_order_value)].join(';'),
      [csvSafeCell('Lieferung (Anzahl / Brutto EUR)'), `${s.delivery_count} / ${fmtCsvEuro(s.delivery_revenue)}`].join(';'),
      [csvSafeCell('Abholung (Anzahl / Brutto EUR)'), `${s.pickup_count} / ${fmtCsvEuro(s.pickup_revenue)}`].join(';'),
      [csvSafeCell('Gewaehrte Rabatte gesamt (EUR)'), fmtCsvEuro(s.discount_total)].join(';'),
      [csvSafeCell('Liefergebuehren gesamt (EUR)'), fmtCsvEuro(s.delivery_fee)].join(';'),
      '',
      csvSafeCell('2. ZAHLUNGSARTEN, GEBUEHREN & NETTO-AUSZAHLUNG (ALLE AKTIVEN ANBIETER)'),
      ...buildPaymentFeesCsvRows(report),
      '',
      csvSafeCell('3. MONATLICHE UMSATZ-UEBERSICHT'),
      ...buildPeriodBucketCsvRows(report.monthly, 'Monat', false),
      '',
      csvSafeCell('4. WOECHENTLICHE UMSATZ-UEBERSICHT (KW)'),
      ...buildPeriodBucketCsvRows(report.weekly, 'Kalenderwoche', true),
      '',
      csvSafeCell('5. EINZELBELEGE / BESTELL-DETAILS'),
      ...buildOrderDetailsCsvRows(report.orders, report.summary),
    ];
  } else {
    csvLines = buildOrderDetailsCsvRows(report.orders, report.summary);
  }

  return {
    report,
    filename,
    csvText: '\uFEFF' + csvLines.join('\r\n'),
  };
}

function handleOrdersCsvExport(req, res) {
  const type = String(req.query.type || 'details').toLowerCase().trim();
  const from = String(req.query.from || '').trim();
  const to = String(req.query.to || '').trim();
  const includeCancelled = req.query.include_cancelled === '1' || req.query.include_cancelled === 'true';

  const { filename, csvText } = generateAccountingCsvPayload({ type, from, to, includeCancelled });
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
  res.send(csvText);
}

app.get('/api/admin/orders/export.csv', requireAdmin, handleOrdersCsvExport);
app.get('/api/admin/orders/export/csv', requireAdmin, handleOrdersCsvExport);

// Gebührensätze je Zahlungsanbieter speichern (PayPal, Apple Pay, Google Pay, Stripe, Klarna, EC, Bar)
app.put('/api/admin/accounting/payment-fees', requireAdmin, (req, res) => {
  try {
    const fees = req.body && typeof req.body.fees === 'object' ? req.body.fees : {};
    const updates = {};
    for (const prov of PAYMENT_PROVIDERS_CATALOG) {
      const entry = fees[prov.key];
      if (!entry || typeof entry !== 'object') continue;
      const pct = Number(String(entry.pct ?? prov.defaultPct).replace(',', '.'));
      const fix = Number(String(entry.fix ?? prov.defaultFix).replace(',', '.'));
      if (Number.isFinite(pct) && pct >= 0 && pct <= 30) {
        updates[`pay_fee_${prov.key}_pct`] = pct.toFixed(2);
      }
      if (Number.isFinite(fix) && fix >= 0 && fix <= 25) {
        updates[`pay_fee_${prov.key}_fix`] = fix.toFixed(2);
      }
    }
    if (Object.keys(updates).length > 0) {
      dbMod.updateSettings(updates);
    }
    res.json({ ok: true, updated: Object.keys(updates).length });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Gebührensätze konnten nicht gespeichert werden.' });
  }
});

// Buchhalter-Name & E-Mail dauerhaft speichern
app.put('/api/admin/accounting/accountant', requireAdmin, (req, res) => {
  try {
    const name = String(req.body?.name || '').trim().slice(0, 140);
    const email = String(req.body?.email || '').trim().slice(0, 180);
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'Bitte eine gültige Buchhalter-E-Mail-Adresse eingeben.' });
    }
    dbMod.updateSettings({
      accountant_name: name,
      accountant_email: email,
    });
    res.json({ ok: true, accountant: { name, email } });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Buchhalter-Daten konnten nicht gespeichert werden.' });
  }
});

// Buchhalter-Bericht + CSV direkt per E-Mail (SMTP) senden
app.post('/api/admin/accounting/send-email', requireAdmin, async (req, res) => {
  try {
    const fullSettings = dbMod.getSettings(true);
    const name = String(req.body?.name ?? fullSettings.accountant_name ?? '').trim().slice(0, 140);
    const email = String(req.body?.email ?? fullSettings.accountant_email ?? '').trim().slice(0, 180);
    const type = String(req.body?.type || 'buchhalter').toLowerCase().trim();
    const from = String(req.body?.from || '').trim();
    const to = String(req.body?.to || '').trim();
    const includeCancelled = Boolean(req.body?.include_cancelled);

    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'Bitte eine gültige E-Mail-Adresse für den Buchhalter eingeben.' });
    }

    // Kontakt direkt mit abspeichern
    dbMod.updateSettings({ accountant_name: name, accountant_email: email });

    if (!hasSmtpConfigured(fullSettings)) {
      return res.json({
        sent: false,
        smtp_ready: false,
        error: 'SMTP ist im Server noch nicht eingerichtet — bitte E-Mail-App / Gmail / Yahoo / Web.de oben nutzen oder SMTP unter Einstellungen hinterlegen.',
      });
    }

    const { report, filename, csvText } = generateAccountingCsvPayload({ type, from, to, includeCancelled });
    const s = report.summary;
    const periodLabel = (from || to)
      ? `${from ? from.split('-').reverse().join('.') : 'Anfang'} bis ${to ? to.split('-').reverse().join('.') : 'Heute'}`
      : 'Alle Bestellungen';
    const greeting = name ? `Guten Tag ${name},` : 'Guten Tag,';
    const typeLabels = {
      buchhalter: 'Buchhaltungs-Komplettbericht',
      monthly: 'Monats-Umsatzbericht',
      weekly: 'Wochen-Umsatzbericht',
      details: 'Bestell-Details / Einzelbelege',
    };
    const reportTitle = typeLabels[type] || 'Umsatz- & Buchhaltungsbericht';
    const subject = `${reportTitle} · ${report.business.name} · ${periodLabel}`;

    const euro = (v) => `${fmtCsvEuro(v)} EUR`;
    const textBody = [
      greeting,
      '',
      `anbei erhalten Sie den aktuellen ${reportTitle} für ${report.business.name} (${report.business.address}).`,
      `Zeitraum: ${periodLabel}`,
      '',
      '--- ZUSAMMENFASSUNG (OHNE STORNOS) ---',
      `Gültige Bestellungen: ${s.orders_count} (Stornos separat: ${s.cancelled_count})`,
      `Gesamt Brutto:        ${euro(s.gross_total)}`,
      `Gesamt Netto:         ${euro(s.net_total)}`,
      `Gesamt MwSt.:         ${euro(s.vat_total)}`,
      `  davon 7% (Speisen): Netto ${euro(s.net_7)} | MwSt. ${euro(s.vat_7)} | Brutto ${euro(s.gross_7)}`,
      `  davon 19% (Getr.):  Netto ${euro(s.net_19)} | MwSt. ${euro(s.vat_19)} | Brutto ${euro(s.gross_19)}`,
      `Kasse (Barzahlung):   ${euro(s.cash_total)}`,
      `Karte / Online:       ${euro(s.online_card_total)}`,
      `Gewährte Rabatte:     -${euro(s.discount_total)}`,
      '',
      `Die vollständige Excel-/CSV-Datei (${filename}) finden Sie im Anhang dieser E-Mail.`,
      '',
      'Mit freundlichen Grüßen',
      report.business.name,
      report.business.phone ? `Tel.: ${report.business.phone}` : '',
    ].filter((l) => l !== undefined).join('\n');

    const htmlBody = `
      <div style="font-family:Arial,Helvetica,sans-serif;color:#111;line-height:1.5;max-width:640px;">
        <h2 style="margin:0 0 6px;color:#c8102e;">${report.business.name} — ${reportTitle}</h2>
        <p style="margin:0 0 14px;color:#555;">Zeitraum: <strong>${periodLabel}</strong></p>
        <p>${greeting}<br/>anbei erhalten Sie die aktuellen Buchhaltungs- &amp; Umsatzdaten inkl. Excel-CSV im Anhang.</p>
        <table style="width:100%;border-collapse:collapse;margin:14px 0;font-size:13px;">
          <tr><td style="padding:7px;border:1px solid #e5e7eb;background:#f9fafb;"><strong>Gesamt Brutto</strong></td><td style="padding:7px;border:1px solid #e5e7eb;text-align:right;"><strong>${euro(s.gross_total)}</strong></td></tr>
          <tr><td style="padding:7px;border:1px solid #e5e7eb;">Gesamt Netto / MwSt.</td><td style="padding:7px;border:1px solid #e5e7eb;text-align:right;">${euro(s.net_total)} / ${euro(s.vat_total)}</td></tr>
          <tr><td style="padding:7px;border:1px solid #e5e7eb;">7 % MwSt. (Speisen &amp; Lieferung)</td><td style="padding:7px;border:1px solid #e5e7eb;text-align:right;">Netto ${euro(s.net_7)} · MwSt. ${euro(s.vat_7)} · Brutto ${euro(s.gross_7)}</td></tr>
          <tr><td style="padding:7px;border:1px solid #e5e7eb;">19 % MwSt. (Getränke)</td><td style="padding:7px;border:1px solid #e5e7eb;text-align:right;">Netto ${euro(s.net_19)} · MwSt. ${euro(s.vat_19)} · Brutto ${euro(s.gross_19)}</td></tr>
          <tr><td style="padding:7px;border:1px solid #e5e7eb;">Kasse (Bar) / Unbar (Karte &amp; Online)</td><td style="padding:7px;border:1px solid #e5e7eb;text-align:right;">Bar ${euro(s.cash_total)} · Karte/Online ${euro(s.online_card_total)}</td></tr>
          <tr><td style="padding:7px;border:1px solid #e5e7eb;">Bestellungen / Stornos</td><td style="padding:7px;border:1px solid #e5e7eb;text-align:right;">${s.orders_count} gültig · ${s.cancelled_count} storniert</td></tr>
        </table>
        <p style="font-size:12.5px;color:#555;">Anhang: <strong>${filename}</strong></p>
        <p style="margin-top:18px;">Mit freundlichen Grüßen<br/><strong>${report.business.name}</strong><br/>${report.business.address}</p>
      </div>
    `;

    const mailResult = await notifyMod.sendEmail(
      fullSettings,
      email,
      subject,
      textBody,
      htmlBody,
      [{ filename, content: Buffer.from(csvText, 'utf8'), contentType: 'text/csv; charset=utf-8' }]
    );

    if (!mailResult.sent) {
      return res.status(502).json({ sent: false, smtp_ready: true, error: mailResult.error || 'E-Mail-Versand fehlgeschlagen.' });
    }
    res.json({ sent: true, smtp_ready: true, to: email, filename });
  } catch (err) {
    res.status(500).json({ sent: false, error: err.message || 'E-Mail konnte nicht gesendet werden.' });
  }
});

// ============================================================
// ADMIN: KUNDENVERWALTUNG (LÖSCHEN, BLOCKIEREN & SPERRLISTE)
// ============================================================
app.get('/api/admin/customers', requireAdmin, (_req, res) => {
  try {
    const rawCustomers = dbMod.queryAll(
      `SELECT id, email, first_name, last_name, phone, street_name, house_number, zip_code, city,
              stamp_balance, reward_vouchers, is_blocked, blocked_reason, blocked_at, created_at
       FROM customers
       ORDER BY id DESC`
    );
    const orderStatsRows = dbMod.queryAll(
      `SELECT customer_id, COUNT(*) AS orders_count, COALESCE(SUM(total), 0) AS total_spent, MAX(created_at) AS last_order_at
       FROM orders
       WHERE customer_id > 0 AND status != 'cancelled'
       GROUP BY customer_id`
    );
    const statsMap = {};
    orderStatsRows.forEach((r) => {
      statsMap[Number(r.customer_id)] = {
        orders_count: Number(r.orders_count || 0),
        total_spent: Number(r.total_spent || 0),
        last_order_at: r.last_order_at || '',
      };
    });

    const customers = rawCustomers.map((c) => {
      const st = statsMap[Number(c.id)] || { orders_count: 0, total_spent: 0, last_order_at: '' };
      return {
        id: Number(c.id),
        email: c.email || '',
        first_name: c.first_name || '',
        last_name: c.last_name || '',
        full_name: [c.first_name, c.last_name].filter(Boolean).join(' ').trim() || c.email || 'Kunde',
        phone: c.phone || '',
        street_name: c.street_name || '',
        house_number: c.house_number || '',
        zip_code: c.zip_code || '',
        city: c.city || 'Bremen',
        address: [
          [c.street_name, c.house_number].filter(Boolean).join(' '),
          [c.zip_code, c.city].filter(Boolean).join(' '),
        ]
          .filter(Boolean)
          .join(', '),
        stamp_balance: Number(c.stamp_balance || 0),
        reward_vouchers: Number(c.reward_vouchers || 0),
        is_blocked: Boolean(Number(c.is_blocked || 0)),
        blocked_reason: c.blocked_reason || '',
        blocked_at: c.blocked_at || '',
        created_at: c.created_at || '',
        orders_count: st.orders_count,
        total_spent: st.total_spent,
        last_order_at: st.last_order_at,
      };
    });

    const blocked_entries = dbMod.queryAll(
      `SELECT id, phone, phone_norm, email, customer_name, address, reason, customer_id, created_at
       FROM blocked_entries
       ORDER BY id DESC`
    );

    res.json({
      customers,
      blocked_entries,
      summary: {
        total_customers: customers.length,
        active_customers: customers.filter((c) => !c.is_blocked).length,
        blocked_customers: customers.filter((c) => c.is_blocked).length,
        blocked_entries_count: blocked_entries.length,
      },
    });
  } catch (err) {
    console.error('Admin customers list error:', err);
    res.status(500).json({ error: 'Kundenliste konnte nicht geladen werden.' });
  }
});

app.post('/api/admin/customers/:id/block', requireAdmin, (req, res) => {
  try {
    const id = Number(req.params.id);
    const cust = dbMod.queryOne('SELECT * FROM customers WHERE id = ?', [id]);
    if (!cust) return res.status(404).json({ error: 'Kunde nicht gefunden.' });
    const reason = String((req.body && req.body.reason) || 'Vom Restaurant gesperrt').trim().slice(0, 200);
    const nowIso = new Date().toISOString();

    dbMod.run('UPDATE customers SET is_blocked = 1, blocked_reason = ?, blocked_at = ?, updated_at = ? WHERE id = ?', [
      reason,
      nowIso,
      nowIso,
      id,
    ]);
    dbMod.run('DELETE FROM customer_sessions WHERE customer_id = ?', [id]);

    const phone = String(cust.phone || '').trim();
    const phoneNorm = normalizePhoneKey(phone);
    const emailLow = String(cust.email || '').trim().toLowerCase();
    const fullName = [cust.first_name, cust.last_name].filter(Boolean).join(' ').trim();
    const address = [
      [cust.street_name, cust.house_number].filter(Boolean).join(' '),
      [cust.zip_code, cust.city].filter(Boolean).join(' '),
    ]
      .filter(Boolean)
      .join(', ');

    // Auch auf Sperrliste setzen, damit der Kunde nicht als Gast mit derselben Nummer/E-Mail bestellen kann
    const existingBlock = dbMod.queryOne(
      'SELECT id FROM blocked_entries WHERE customer_id = ? OR (phone_norm != \'\' AND phone_norm = ?) OR (email != \'\' AND LOWER(email) = ?)',
      [id, phoneNorm || '__NONE__', emailLow || '__NONE__']
    );
    if (!existingBlock && (phoneNorm || emailLow)) {
      dbMod.run(
        `INSERT INTO blocked_entries (phone, phone_norm, email, customer_name, address, reason, customer_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [phone, phoneNorm, emailLow, fullName, address, reason, id, nowIso]
      );
    } else if (existingBlock) {
      dbMod.run('UPDATE blocked_entries SET reason = ?, customer_id = ? WHERE id = ?', [reason, id, existingBlock.id]);
    }
    dbMod.persist();
    res.json({ ok: true, id, is_blocked: true });
  } catch (err) {
    console.error('Admin block customer error:', err);
    res.status(500).json({ error: 'Kunde konnte nicht blockiert werden.' });
  }
});

app.post('/api/admin/customers/:id/unblock', requireAdmin, (req, res) => {
  try {
    const id = Number(req.params.id);
    const cust = dbMod.queryOne('SELECT * FROM customers WHERE id = ?', [id]);
    if (!cust) return res.status(404).json({ error: 'Kunde nicht gefunden.' });
    const nowIso = new Date().toISOString();
    const phoneNorm = normalizePhoneKey(cust.phone || '');
    const emailLow = String(cust.email || '').trim().toLowerCase();

    dbMod.run('UPDATE customers SET is_blocked = 0, blocked_reason = \'\', blocked_at = \'\', updated_at = ? WHERE id = ?', [
      nowIso,
      id,
    ]);
    dbMod.run('DELETE FROM blocked_entries WHERE customer_id = ?', [id]);
    if (phoneNorm) dbMod.run('DELETE FROM blocked_entries WHERE phone_norm = ?', [phoneNorm]);
    if (emailLow) dbMod.run('DELETE FROM blocked_entries WHERE LOWER(email) = ?', [emailLow]);
    dbMod.persist();
    res.json({ ok: true, id, is_blocked: false });
  } catch (err) {
    console.error('Admin unblock customer error:', err);
    res.status(500).json({ error: 'Sperre konnte nicht aufgehoben werden.' });
  }
});

app.delete('/api/admin/customers/:id', requireAdmin, (req, res) => {
  try {
    const id = Number(req.params.id);
    const cust = dbMod.queryOne('SELECT * FROM customers WHERE id = ?', [id]);
    if (!cust) return res.status(404).json({ error: 'Kunde nicht gefunden.' });
    const alsoBlock = Boolean(
      (req.body && req.body.also_block) || String((req.query && req.query.also_block) || '') === '1'
    );
    const reason = String((req.body && req.body.reason) || 'Konto gelöscht & gesperrt').trim().slice(0, 200);
    const nowIso = new Date().toISOString();

    if (alsoBlock) {
      const phone = String(cust.phone || '').trim();
      const phoneNorm = normalizePhoneKey(phone);
      const emailLow = String(cust.email || '').trim().toLowerCase();
      const fullName = [cust.first_name, cust.last_name].filter(Boolean).join(' ').trim();
      const address = [
        [cust.street_name, cust.house_number].filter(Boolean).join(' '),
        [cust.zip_code, cust.city].filter(Boolean).join(' '),
      ]
        .filter(Boolean)
        .join(', ');
      const exists = dbMod.queryOne(
        'SELECT id FROM blocked_entries WHERE (phone_norm != \'\' AND phone_norm = ?) OR (email != \'\' AND LOWER(email) = ?)',
        [phoneNorm || '__NONE__', emailLow || '__NONE__']
      );
      if (!exists && (phoneNorm || emailLow)) {
        dbMod.run(
          `INSERT INTO blocked_entries (phone, phone_norm, email, customer_name, address, reason, customer_id, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 0, ?)`,
          [phone, phoneNorm, emailLow, fullName, address, reason, nowIso]
        );
      } else if (exists) {
        dbMod.run('UPDATE blocked_entries SET customer_id = 0, reason = ? WHERE id = ?', [reason, exists.id]);
      }
    } else {
      dbMod.run('UPDATE blocked_entries SET customer_id = 0 WHERE customer_id = ?', [id]);
    }

    // Bestell-Historie für Buchhaltung behalten, Verknüpfung lösen
    dbMod.run('UPDATE orders SET customer_id = 0 WHERE customer_id = ?', [id]);
    dbMod.run('DELETE FROM customer_sessions WHERE customer_id = ?', [id]);
    dbMod.run('DELETE FROM stamp_logs WHERE customer_id = ?', [id]);
    dbMod.run('DELETE FROM customers WHERE id = ?', [id]);
    dbMod.persist();
    res.json({ ok: true, id, also_block: alsoBlock });
  } catch (err) {
    console.error('Admin delete customer error:', err);
    res.status(500).json({ error: 'Kunde konnte nicht gelöscht werden.' });
  }
});

app.post('/api/admin/blocked', requireAdmin, (req, res) => {
  try {
    const b = req.body || {};
    const phone = String(b.phone || '').trim();
    const phoneNorm = normalizePhoneKey(phone);
    const emailLow = String(b.email || '').trim().toLowerCase();
    const customerName = String(b.customer_name || '').trim().slice(0, 120);
    const address = String(b.address || '').trim().slice(0, 200);
    const reason = String(b.reason || 'Vom Restaurant gesperrt').trim().slice(0, 200);

    if (!phoneNorm && !emailLow) {
      return res.status(400).json({ error: 'Bitte mindestens eine Telefonnummer oder E-Mail-Adresse eingeben.' });
    }
    const nowIso = new Date().toISOString();

    // Passendes Kundenkonto direkt mit sperren, falls vorhanden
    let linkedCustomerId = 0;
    const matchedCust = dbMod.queryOne(
      'SELECT * FROM customers WHERE (email != \'\' AND LOWER(email) = ?) OR id = ?',
      [emailLow || '__NONE__', Number(b.customer_id || 0)]
    );
    let custToBlock = matchedCust;
    if (!custToBlock && phoneNorm && phoneNorm.length >= 6) {
      const allCusts = dbMod.queryAll('SELECT * FROM customers WHERE phone != \'\'');
      custToBlock = allCusts.find((c) => normalizePhoneKey(c.phone) === phoneNorm) || null;
    }
    if (custToBlock) {
      linkedCustomerId = Number(custToBlock.id);
      dbMod.run('UPDATE customers SET is_blocked = 1, blocked_reason = ?, blocked_at = ?, updated_at = ? WHERE id = ?', [
        reason,
        nowIso,
        nowIso,
        linkedCustomerId,
      ]);
      dbMod.run('DELETE FROM customer_sessions WHERE customer_id = ?', [linkedCustomerId]);
    }

    const existing = dbMod.queryOne(
      'SELECT id FROM blocked_entries WHERE (phone_norm != \'\' AND phone_norm = ?) OR (email != \'\' AND LOWER(email) = ?)',
      [phoneNorm || '__NONE__', emailLow || '__NONE__']
    );
    let entryId;
    if (existing) {
      entryId = existing.id;
      dbMod.run(
        'UPDATE blocked_entries SET phone = ?, phone_norm = ?, email = ?, customer_name = ?, address = ?, reason = ?, customer_id = ? WHERE id = ?',
        [phone, phoneNorm, emailLow, customerName, address, reason, linkedCustomerId, entryId]
      );
    } else {
      entryId = dbMod.run(
        `INSERT INTO blocked_entries (phone, phone_norm, email, customer_name, address, reason, customer_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        [phone, phoneNorm, emailLow, customerName, address, reason, linkedCustomerId, nowIso]
      );
    }
    dbMod.persist();
    res.status(201).json({ ok: true, id: entryId, linked_customer_id: linkedCustomerId });
  } catch (err) {
    console.error('Admin add blocked entry error:', err);
    res.status(500).json({ error: 'Eintrag konnte nicht gesperrt werden.' });
  }
});

app.delete('/api/admin/blocked/:id', requireAdmin, (req, res) => {
  try {
    const id = Number(req.params.id);
    const entry = dbMod.queryOne('SELECT * FROM blocked_entries WHERE id = ?', [id]);
    if (!entry) return res.status(404).json({ error: 'Sperreintrag nicht gefunden.' });

    dbMod.run('DELETE FROM blocked_entries WHERE id = ?', [id]);
    if (Number(entry.customer_id || 0) > 0) {
      dbMod.run(
        'UPDATE customers SET is_blocked = 0, blocked_reason = \'\', blocked_at = \'\', updated_at = ? WHERE id = ?',
        [new Date().toISOString(), Number(entry.customer_id)]
      );
    }
    dbMod.persist();
    res.json({ ok: true, id });
  } catch (err) {
    console.error('Admin delete blocked entry error:', err);
    res.status(500).json({ error: 'Sperre konnte nicht entfernt werden.' });
  }
});

// ============================================================
// OFFERS (Admin-configured fixed-price bundles)
// ============================================================
function parseOfferRow(row) {
  if (!row) return null;
  let config = [];
  let schedule = {};
  try { config = JSON.parse(row.config_json || '[]'); } catch (_e) {}
  try { schedule = JSON.parse(row.schedule_json || '{}') || {}; } catch (_e) {}
  return { ...row, price: Number(row.price), image_url: String(row.image_url || ''), active: Boolean(row.active), config, schedule };
}

function berlinTodayISO() {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
  const part = (key) => parts.find((x) => x.type === key)?.value || '';
  return `${part('year')}-${part('month')}-${part('day')}`;
}

function berlinWeekdayNumber() {
  const day = new Intl.DateTimeFormat('en-US', { timeZone: 'Europe/Berlin', weekday: 'short' }).format(new Date());
  return ({ Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 })[day] ?? new Date().getDay();
}

function isOfferCurrentlyAvailable(offer) {
  if (!offer || offer.active === false) return false;
  const schedule = offer.schedule || {};
  const today = berlinTodayISO();
  const from = String(schedule.valid_from || '');
  const until = String(schedule.valid_until || '');
  if (from && today < from) return false;
  if (until && today > until) return false;
  const weekdays = Array.isArray(schedule.weekdays) ? schedule.weekdays.map(Number) : [];
  if (weekdays.length && !weekdays.includes(berlinWeekdayNumber())) return false;
  return true;
}

const OFFER_INGREDIENT_CATEGORY_SLUGS = new Set([
  'pizza-klassiker', 'pizza-zusammenstellen', 'pizza-calzone',
  'pizza-calzone-zusammenstellen', 'baguette', 'rollo',
]);

function offerCategoryHasIngredients(slug) {
  return OFFER_INGREDIENT_CATEGORY_SLUGS.has(String(slug || '').toLowerCase());
}

const OFFER_FIXED_PIZZA_SIZE_CATEGORY_SLUGS = new Set([
  'pizza-klassiker', 'pizza-zusammenstellen', 'pizza-calzone', 'pizza-calzone-zusammenstellen',
]);

function offerCategoryHasFixedPizzaSize(slug) {
  return OFFER_FIXED_PIZZA_SIZE_CATEGORY_SLUGS.has(String(slug || '').toLowerCase());
}

function offerCommonVariantLabels(itemIds) {
  const ids = [...new Set((itemIds || []).map(Number).filter((id) => Number.isInteger(id) && id > 0))];
  if (!ids.length) return [];
  const rows = dbMod.queryAll(`SELECT item_id, label FROM item_variants WHERE item_id IN (${ids.map(() => '?').join(',')}) ORDER BY sort_order ASC, id ASC`, ids);
  const byItem = new Map(ids.map((id) => [id, []]));
  rows.forEach((row) => {
    const label = String(row.label || '').trim();
    if (label && byItem.has(Number(row.item_id)) && !byItem.get(Number(row.item_id)).includes(label)) byItem.get(Number(row.item_id)).push(label);
  });
  const first = byItem.get(ids[0]) || [];
  return first.filter((label) => ids.every((id) => (byItem.get(id) || []).includes(label)));
}

function offerDisplayItemName(itemName, categorySlug) {
  if (categorySlug === 'pizza-zusammenstellen') return 'Wunschpizza';
  if (categorySlug === 'pizza-calzone-zusammenstellen') return 'Wunsch-Calzone';
  return itemName;
}

function offerBaseIngredientCount(description) {
  let text = String(description || '').replace(/^mit\s+/i, '').replace(/\+\s*Beläge nach Wahl/ig, '').trim();
  if (!text) return 0;
  return text.split(/[,;]+/).map((x) => x.trim()).filter(Boolean).length;
}

function validateOfferCartItem(ci) {
  const offer = dbMod.queryOne('SELECT * FROM offers WHERE id = ? AND active = 1', [Number(ci.offer_id)]);
  if (!offer) throw new Error('Dieses Angebot ist nicht mehr verfügbar.');
  const parsedOffer = parseOfferRow(offer);
  if (!isOfferCurrentlyAvailable(parsedOffer)) throw new Error('Dieses Angebot ist momentan nicht gültig.');
  const config = parsedOffer.config;
  const selections = Array.isArray(ci.selections) ? ci.selections : [];
  const required = config.reduce((n, g) => n + Number(g.quantity || 0), 0);
  if (selections.length !== required) throw new Error(`Bitte wählen Sie alle ${required} Gerichte für das Angebot „${offer.name}“.`);
  const ingredients = dbMod.queryAll("SELECT * FROM extras WHERE available = 1 AND group_key = 'pizza_extras'");
  const extrasById = Object.fromEntries(ingredients.map((x) => [Number(x.id), x]));
  const summaries = [];
  for (let groupIndex = 0; groupIndex < config.length; groupIndex += 1) {
    const group = config[groupIndex];
    const groupSelections = selections.filter((s) => Number(s.group_index) === groupIndex);
    if (groupSelections.length !== Number(group.quantity)) throw new Error('Die Angebotsauswahl passt nicht zu den eingestellten Mengen.');
    const category = dbMod.queryOne('SELECT name, slug FROM categories WHERE id = ?', [Number(group.category_id)]);
    if (!category) throw new Error('Eine Angebotskategorie ist nicht mehr vorhanden.');
    const ingredientsEnabled = offerCategoryHasIngredients(category.slug) && Number(group.max_ingredients || 0) > 0;
    const pizzaSizeOptions = offerCategoryHasFixedPizzaSize(category.slug) ? offerCommonVariantLabels(group.item_ids) : [];
    const fixedPizzaSize = offerCategoryHasFixedPizzaSize(category.slug)
      ? String(group.variant_label || '').trim() || pizzaSizeOptions[0] || ''
      : '';
    if (offerCategoryHasFixedPizzaSize(category.slug) && (!fixedPizzaSize || !pizzaSizeOptions.includes(fixedPizzaSize))) {
      throw new Error('Für dieses Angebot muss eine gemeinsame Pizzagröße im Admin festgelegt werden.');
    }
    groupSelections.forEach((selected) => {
      const itemId = Number(selected.item_id);
      if (!group.item_ids.includes(itemId)) throw new Error('Ein ausgewähltes Gericht ist für dieses Angebot nicht freigegeben.');
      const item = dbMod.queryOne('SELECT * FROM menu_items WHERE id = ? AND category_id = ? AND available = 1', [itemId, Number(group.category_id)]);
      if (!item) throw new Error('Ein ausgewähltes Gericht ist nicht mehr verfügbar.');
      let variant = null;
      if (fixedPizzaSize) {
        variant = dbMod.queryOne('SELECT * FROM item_variants WHERE item_id = ? AND label = ? ORDER BY sort_order ASC, id ASC LIMIT 1', [itemId, fixedPizzaSize]);
        if (!variant) throw new Error(`Die festgelegte Pizzagröße „${fixedPizzaSize}“ ist für „${item.name}“ nicht verfügbar.`);
        if (selected.variant_id && Number(selected.variant_id) !== Number(variant.id)) throw new Error(`Für dieses Angebot ist die Pizzagröße „${fixedPizzaSize}“ festgelegt.`);
      } else {
        if (selected.variant_id) variant = dbMod.queryOne('SELECT * FROM item_variants WHERE id = ? AND item_id = ?', [Number(selected.variant_id), itemId]);
        if (!variant) variant = dbMod.queryOne('SELECT * FROM item_variants WHERE item_id = ? ORDER BY sort_order ASC, id ASC LIMIT 1', [itemId]);
      }
      if (!variant) throw new Error(`Für „${item.name}“ gibt es keine gültige Variante.`);
      const extraIds = Array.isArray(selected.extra_ids) ? [...new Set(selected.extra_ids.map(Number).filter((x) => Number.isInteger(x) && x > 0))] : [];
      if (!ingredientsEnabled && extraIds.length) throw new Error(`Für ${category.name} können keine Beläge ausgewählt werden.`);
      if (extraIds.length > 20 || extraIds.some((id) => !extrasById[id])) throw new Error('Eine ausgewählte Zutat ist nicht mehr verfügbar.');
      const baseCount = ingredientsEnabled && group.ingredient_mode === 'all' ? offerBaseIngredientCount(item.description) : 0;
      if (baseCount + extraIds.length > Number(group.max_ingredients || 0)) throw new Error(`Für „${item.name}“ sind höchstens ${group.max_ingredients} Zutaten erlaubt.`);
      const toppings = extraIds.map((id) => extrasById[id].name);
      const variantCount = Number((dbMod.queryOne('SELECT COUNT(*) AS cnt FROM item_variants WHERE item_id = ?', [itemId]) || {}).cnt || 0);
      const variantText = variantCount > 1 ? ` (${variant.label})` : '';
      const displayName = offerDisplayItemName(item.name, category.slug);
      const detail = `${displayName}${variantText}`;
      if (ingredientsEnabled) {
        summaries.push({ name: detail, price: 0, is_extra: false });
        toppings.forEach((topping) => summaries.push({ name: topping, price: 0, is_extra: true }));
      } else {
        summaries.push({ name: detail, price: 0, is_extra: false });
      }
    });
  }
  return { offer, config, summaries, unitPrice: Number(offer.price) };
}

function normalizeOfferSchedule(raw) {
  const value = raw && typeof raw === 'object' ? raw : {};
  const validDate = (date) => {
    if (!date) return true;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
    const parsed = new Date(`${date}T00:00:00Z`);
    return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date;
  };
  const valid_from = String(value.valid_from || '').trim();
  const valid_until = String(value.valid_until || '').trim();
  if (!validDate(valid_from) || !validDate(valid_until)) throw new Error('Bitte gültige Angebotsdaten auswählen.');
  if (valid_from && valid_until && valid_until < valid_from) throw new Error('Das Enddatum darf nicht vor dem Startdatum liegen.');
  const weekdays = [...new Set((Array.isArray(value.weekdays) ? value.weekdays : []).map(Number).filter((day) => Number.isInteger(day) && day >= 0 && day <= 6))].sort((a, b) => a - b);
  return { valid_from, valid_until, weekdays };
}

function normalizeOfferPayload(body = {}) {
  const name = String(body.name || '').trim().slice(0, 100);
  const price = Number(body.price);
  const image_url = String(body.image_url || '').trim().slice(0, 500);
  if (image_url && !/^\/uploads\/[A-Za-z0-9._-]+$/.test(image_url)) throw new Error('Bitte ein gültiges Angebotsbild hochladen.');
  const rawGroups = Array.isArray(body.config) ? body.config : [];
  if (!name) throw new Error('Bitte einen Angebotsnamen eingeben.');
  if (!Number.isFinite(price) || price <= 0 || price > 1000) throw new Error('Bitte einen gültigen Angebotspreis eingeben.');
  if (!rawGroups.length || rawGroups.length > 12) throw new Error('Ein Angebot braucht 1 bis 12 Angebotspositionen.');
  const config = rawGroups.map((g) => {
    const categoryId = Number(g.category_id);
    const category = dbMod.queryOne('SELECT id, slug FROM categories WHERE id = ?', [categoryId]);
    const itemIds = Array.isArray(g.item_ids) ? [...new Set(g.item_ids.map(Number).filter((x) => Number.isInteger(x) && x > 0))] : [];
    const quantity = Number(g.quantity);
    const ingredientsEnabled = category && offerCategoryHasIngredients(category.slug);
    const maxIngredients = ingredientsEnabled ? Number(g.max_ingredients) : 0;
    const mode = ingredientsEnabled && g.ingredient_mode === 'all' ? 'all' : 'extras';
    if (!category || !itemIds.length || itemIds.length > 100) throw new Error('Bitte pro Angebotsposition eine Kategorie und mindestens ein Gericht auswählen.');
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 20) throw new Error('Die Stückzahl muss zwischen 1 und 20 liegen.');
    if (!Number.isInteger(maxIngredients) || maxIngredients < 0 || maxIngredients > 20) throw new Error('Die Zutatenbegrenzung muss zwischen 0 und 20 liegen.');
    const validCount = dbMod.queryOne(`SELECT COUNT(*) AS cnt FROM menu_items WHERE category_id = ? AND id IN (${itemIds.map(() => '?').join(',')})`, [categoryId, ...itemIds]);
    if (Number(validCount.cnt) !== itemIds.length) throw new Error('Ein ausgewähltes Gericht gehört nicht zur gewählten Kategorie.');
    let variantLabel = '';
    if (offerCategoryHasFixedPizzaSize(category.slug)) {
      const commonVariantLabels = offerCommonVariantLabels(itemIds);
      variantLabel = String(g.variant_label || '').trim() || commonVariantLabels[0] || '';
      if (!variantLabel || !commonVariantLabels.includes(variantLabel)) {
        throw new Error('Bitte eine gemeinsame Pizzagröße für alle freigegebenen Gerichte festlegen.');
      }
    }
    return { category_id: categoryId, item_ids: itemIds, quantity, max_ingredients: maxIngredients, ingredient_mode: mode, ...(variantLabel ? { variant_label: variantLabel } : {}) };
  });
  const schedule = normalizeOfferSchedule(body.schedule);
  return { name, price: Number(price.toFixed(2)), image_url, config, schedule };
}

app.get('/api/offers', (_req, res) => {
  const rows = dbMod.queryAll('SELECT * FROM offers WHERE active = 1 ORDER BY sort_order ASC, id DESC');
  res.json(rows.map(parseOfferRow).filter(isOfferCurrentlyAvailable));
});

app.get('/api/admin/offers', requireAdmin, (_req, res) => {
  res.json(dbMod.queryAll('SELECT * FROM offers ORDER BY sort_order ASC, id DESC').map(parseOfferRow));
});

app.post('/api/admin/offers', requireAdmin, (req, res) => {
  try {
    const value = normalizeOfferPayload(req.body || {});
    const now = new Date().toISOString();
    const id = dbMod.run('INSERT INTO offers (name, price, image_url, config_json, schedule_json, active, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)', [value.name, value.price, value.image_url, JSON.stringify(value.config), JSON.stringify(value.schedule), Date.now(), now, now]);
    dbMod.persist();
    res.status(201).json({ id, ok: true });
  } catch (err) { res.status(400).json({ error: err.message || 'Angebot konnte nicht gespeichert werden.' }); }
});

app.put('/api/admin/offers/:id', requireAdmin, (req, res) => {
  try {
    const id = Number(req.params.id);
    const existing = dbMod.queryOne('SELECT id, active, sort_order FROM offers WHERE id = ?', [id]);
    if (!existing) return res.status(404).json({ error: 'Angebot nicht gefunden.' });
    const value = normalizeOfferPayload(req.body || {});
    const active = req.body && req.body.active === true ? 1 : 0;
    dbMod.run('UPDATE offers SET name = ?, price = ?, image_url = ?, config_json = ?, schedule_json = ?, active = ?, updated_at = ? WHERE id = ?', [value.name, value.price, value.image_url, JSON.stringify(value.config), JSON.stringify(value.schedule), active, new Date().toISOString(), id]);
    dbMod.persist();
    res.json({ ok: true, id });
  } catch (err) { res.status(400).json({ error: err.message || 'Angebot konnte nicht gespeichert werden.' }); }
});

app.post('/api/admin/offers/:id/preview', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const offer = dbMod.queryOne('SELECT id FROM offers WHERE id = ?', [id]);
  if (!offer) return res.status(404).json({ error: 'Angebot nicht gefunden.' });
  dbMod.run('UPDATE offers SET active = 1, updated_at = ? WHERE id = ?', [new Date().toISOString(), id]);
  dbMod.persist();
  res.json({ ok: true, id, visible_before_pizza: true });
});

app.post('/api/admin/offers/:id/deactivate', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const offer = dbMod.queryOne('SELECT id FROM offers WHERE id = ?', [id]);
  if (!offer) return res.status(404).json({ error: 'Angebot nicht gefunden.' });
  dbMod.run('UPDATE offers SET active = 0, updated_at = ? WHERE id = ?', [new Date().toISOString(), id]);
  dbMod.persist();
  res.json({ ok: true, id });
});

app.delete('/api/admin/offers/:id', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id <= 0) return res.status(400).json({ error: 'Ungültige Angebots-ID.' });
  const offer = dbMod.queryOne('SELECT id, name FROM offers WHERE id = ?', [id]);
  if (!offer) return res.status(404).json({ error: 'Angebot nicht gefunden.' });
  dbMod.run('DELETE FROM offers WHERE id = ?', [id]);
  dbMod.persist();
  res.json({ ok: true, id, deleted: true });
});

// ============================================================
// ADMIN MENU MANAGEMENT (Full CRUD: Categories, Items, Extras)
// ============================================================

app.get('/api/admin/menu', requireAdmin, (_req, res) => {
  const menu = dbMod.getFullMenu(true);
  res.json(menu);
});

app.post('/api/admin/upload', requireAdmin, upload.single('image'), (req, res) => {
  if (!req.file) {
    return res.status(400).json({ error: 'Keine Bilddatei erhalten.' });
  }
  if (!isValidRasterImageFile(req.file.path)) {
    try { fs.unlinkSync(req.file.path); } catch (_e) {}
    return res.status(400).json({ error: 'Ungültiger Dateiinhalt – nur echte JPG-, PNG-, WEBP- oder GIF-Bilder erlaubt.' });
  }
  res.json({ url: `/uploads/${req.file.filename}` });
});

// Categories CRUD
app.post('/api/admin/categories', requireAdmin, (req, res) => {
  const { name, description, image_url, option_group, option_extra_ids, sort_order } = req.body || {};
  if (!name || !String(name).trim()) {
    return res.status(400).json({ error: 'Kategoriename erforderlich.' });
  }
  const cleanName = String(name).trim();
  const baseSlug = cleanName
    .toLowerCase()
    .replace(/ä/g, 'ae')
    .replace(/ö/g, 'oe')
    .replace(/ü/g, 'ue')
    .replace(/ß/g, 'ss')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  const slug = `${baseSlug || 'kat'}-${Date.now().toString(36).slice(-4)}`;
  const maxOrder = dbMod.queryOne('SELECT COALESCE(MAX(sort_order), 0) AS m FROM categories').m;
  const id = dbMod.run(
    `INSERT INTO categories (slug, name, description, image_url, option_group, option_extra_ids, sort_order, active)
     VALUES (?, ?, ?, ?, ?, ?, ?, 1)`, 
    [
      slug,
      cleanName,
      String(description || '').trim(),
      String(image_url || '').trim(),
      option_group || 'none',
      option_extra_ids !== undefined ? String(option_extra_ids || '') : '',
      sort_order !== undefined ? Number(sort_order) : maxOrder + 1,
    ]
  );
  dbMod.persist();
  broadcastMenuChange();
  res.status(201).json({ category: dbMod.queryOne('SELECT * FROM categories WHERE id = ?', [id]) });
});

app.put('/api/admin/categories/:id', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const { name, description, image_url, option_group, option_extra_ids, sort_order, active, discount_percent } = req.body || {};
  const existing = dbMod.queryOne('SELECT * FROM categories WHERE id = ?', [id]);
  if (!existing) return res.status(404).json({ error: 'Kategorie nicht gefunden.' });
  const cleanDisc =
    discount_percent !== undefined
      ? Math.max(0, Math.min(90, Number(discount_percent) || 0))
      : Number(existing.discount_percent || 0);
  dbMod.run(
    `UPDATE categories SET name = ?, description = ?, image_url = ?, option_group = ?, option_extra_ids = ?, sort_order = ?, active = ?, discount_percent = ? WHERE id = ?`, 
    [
      name !== undefined ? String(name).trim() : existing.name,
      description !== undefined ? String(description).trim() : existing.description,
      image_url !== undefined ? String(image_url || '').trim() : (existing.image_url || ''),
      option_group !== undefined ? option_group : existing.option_group,
      option_extra_ids !== undefined ? String(option_extra_ids || '') : (existing.option_extra_ids || ''),
      sort_order !== undefined ? Number(sort_order) : existing.sort_order,
      active !== undefined ? (active ? 1 : 0) : existing.active,
      cleanDisc,
      id,
    ]
  );
  dbMod.persist();
  broadcastMenuChange();
  res.json({ category: dbMod.queryOne('SELECT * FROM categories WHERE id = ?', [id]) });
});

function normalizeDiscountPeriod(body = {}) {
  const valid_from = String(body.valid_from || '').trim();
  const valid_until = String(body.valid_until || '').trim();
  const validDate = (value) => {
    if (!value) return true;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const date = new Date(`${value}T00:00:00Z`);
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
  };
  if (!validDate(valid_from) || !validDate(valid_until)) throw new Error('Bitte gültige Rabatt-Zeiträume auswählen.');
  if (valid_from && valid_until && valid_until < valid_from) throw new Error('Das Enddatum darf nicht vor dem Startdatum liegen.');
  return { valid_from, valid_until };
}

function isDiscountDateRangeActive(validFrom, validUntil) {
  const today = berlinTodayISO();
  const from = String(validFrom || '').trim();
  const until = String(validUntil || '').trim();
  return !(from && today < from) && !(until && today > until);
}

app.patch('/api/admin/categories/:id/discount', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const existing = dbMod.queryOne('SELECT * FROM categories WHERE id = ?', [id]);
  if (!existing) return res.status(404).json({ error: 'Kategorie nicht gefunden.' });
  const pct = Math.max(0, Math.min(90, Number((req.body && req.body.discount_percent) || 0)));
  let period;
  try { period = normalizeDiscountPeriod(req.body || {}); } catch (err) { return res.status(400).json({ error: err.message }); }
  dbMod.run('UPDATE categories SET discount_percent = ?, discount_valid_from = ?, discount_valid_until = ? WHERE id = ?', [pct, pct > 0 ? period.valid_from : '', pct > 0 ? period.valid_until : '', id]);
  dbMod.persist();
  broadcastMenuChange();
  res.json({ ok: true, id, discount_percent: pct, ...period });
});

app.delete('/api/admin/categories/:id', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const items = dbMod.queryAll('SELECT id FROM menu_items WHERE category_id = ?', [id]);
  for (const it of items) {
    dbMod.run('DELETE FROM item_variants WHERE item_id = ?', [it.id]);
  }
  dbMod.run('DELETE FROM menu_items WHERE category_id = ?', [id]);
  dbMod.run('DELETE FROM categories WHERE id = ?', [id]);
  dbMod.persist();
  broadcastMenuChange();
  res.json({ ok: true });
});

// Menu Items CRUD
app.post('/api/admin/items', requireAdmin, (req, res) => {
  const {
    category_id,
    name,
    description,
    note,
    image_url,
    popular,
    spicy,
    vegetarian,
    available,
    option_group,
    option_extra_ids,
    winorder_article_no,
    variants,
  } = req.body || {};

  if (!category_id || !name || !String(name).trim()) {
    return res.status(400).json({ error: 'Kategorie und Gerichtname sind Pflichtfelder.' });
  }
  const cleanVariants = Array.isArray(variants) && variants.length > 0
    ? variants.filter((v) => v.label && !isNaN(Number(v.price)))
    : [{ label: 'Standard', price: 0 }];

  const maxSort = dbMod.queryOne('SELECT COALESCE(MAX(sort_order), 0) AS m FROM menu_items WHERE category_id = ?', [
    Number(category_id),
  ]).m;

  const itemId = dbMod.run(
    `INSERT INTO menu_items (category_id, name, description, note, image_url, popular, spicy, vegetarian, available, option_group, option_extra_ids, winorder_article_no, sort_order)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      Number(category_id),
      String(name).trim(),
      String(description || '').trim(),
      String(note || '').trim(),
      String(image_url || '').trim(),
      popular ? 1 : 0,
      spicy ? 1 : 0,
      vegetarian ? 1 : 0,
      available === false ? 0 : 1,
      String(option_group || '').trim(),
      option_extra_ids !== undefined ? String(option_extra_ids || '') : '',
      String(winorder_article_no || '').trim(),
      maxSort + 1,
    ]
  );

  cleanVariants.forEach((v, idx) => {
    dbMod.run(
      'INSERT INTO item_variants (item_id, label, price, sort_order) VALUES (?, ?, ?, ?)',
      [itemId, String(v.label).trim(), Number(v.price), idx + 1]
    );
  });

  dbMod.persist();
  broadcastMenuChange();
  res.status(201).json({ id: itemId, ok: true });
});

app.put('/api/admin/items/:id', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const existing = dbMod.queryOne('SELECT * FROM menu_items WHERE id = ?', [id]);
  if (!existing) return res.status(404).json({ error: 'Gericht nicht gefunden.' });

  const {
    category_id,
    name,
    description,
    note,
    image_url,
    popular,
    spicy,
    vegetarian,
    available,
    discount_percent,
    option_group,
    option_extra_ids,
    winorder_article_no,
    variants,
  } = req.body || {};

  const cleanDisc =
    discount_percent !== undefined
      ? Math.max(0, Math.min(90, Number(discount_percent) || 0))
      : Number(existing.discount_percent || 0);

  dbMod.run(
    `UPDATE menu_items SET
      category_id = ?, name = ?, description = ?, note = ?, image_url = ?,
      popular = ?, spicy = ?, vegetarian = ?, available = ?, discount_percent = ?, option_group = ?, option_extra_ids = ?, winorder_article_no = ?
     WHERE id = ?`,
    [
      category_id !== undefined ? Number(category_id) : existing.category_id,
      name !== undefined ? String(name).trim() : existing.name,
      description !== undefined ? String(description).trim() : existing.description,
      note !== undefined ? String(note).trim() : existing.note,
      image_url !== undefined ? String(image_url || '').trim() : existing.image_url,
      popular !== undefined ? (popular ? 1 : 0) : existing.popular,
      spicy !== undefined ? (spicy ? 1 : 0) : existing.spicy,
      vegetarian !== undefined ? (vegetarian ? 1 : 0) : existing.vegetarian,
      available !== undefined ? (available ? 1 : 0) : existing.available,
      cleanDisc,
      option_group !== undefined ? String(option_group || '').trim() : (existing.option_group || ''),
      option_extra_ids !== undefined ? String(option_extra_ids || '') : (existing.option_extra_ids || ''),
      winorder_article_no !== undefined ? String(winorder_article_no || '').trim() : (existing.winorder_article_no || ''),
      id,
    ]
  );

  if (Array.isArray(variants) && variants.length > 0) {
    dbMod.run('DELETE FROM item_variants WHERE item_id = ?', [id]);
    variants.forEach((v, idx) => {
      if (!v.label || isNaN(Number(v.price))) return;
      dbMod.run(
        'INSERT INTO item_variants (item_id, label, price, sort_order) VALUES (?, ?, ?, ?)',
        [id, String(v.label).trim(), Number(v.price), idx + 1]
      );
    });
  }

  dbMod.persist();
  broadcastMenuChange();
  res.json({ ok: true });
});

app.patch('/api/admin/items/:id/toggle', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const existing = dbMod.queryOne('SELECT * FROM menu_items WHERE id = ?', [id]);
  if (!existing) return res.status(404).json({ error: 'Gericht nicht gefunden.' });
  const hasExplicit = req.body && typeof req.body.available === 'boolean';
  const nextVal = hasExplicit ? (req.body.available ? 1 : 0) : existing.available ? 0 : 1;
  dbMod.run('UPDATE menu_items SET available = ? WHERE id = ?', [nextVal, id]);
  dbMod.persist();
  broadcastMenuChange();
  res.json({ ok: true, id, name: existing.name, available: Boolean(nextVal) });
});

app.post('/api/admin/items/enable-all', requireAdmin, (req, res) => {
  const catId = req.body && req.body.category_id ? Number(req.body.category_id) : null;
  if (catId) {
    dbMod.run('UPDATE menu_items SET available = 1 WHERE category_id = ? AND available = 0', [catId]);
  } else {
    dbMod.run('UPDATE menu_items SET available = 1 WHERE available = 0');
  }
  dbMod.persist();
  broadcastMenuChange();
  res.json({ ok: true });
});

app.patch('/api/admin/items/:id/discount', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const existing = dbMod.queryOne('SELECT * FROM menu_items WHERE id = ?', [id]);
  if (!existing) return res.status(404).json({ error: 'Gericht nicht gefunden.' });
  const pct = Math.max(0, Math.min(90, Number((req.body && req.body.discount_percent) || 0)));
  let period;
  try { period = normalizeDiscountPeriod(req.body || {}); } catch (err) { return res.status(400).json({ error: err.message }); }
  dbMod.run('UPDATE menu_items SET discount_percent = ?, discount_valid_from = ?, discount_valid_until = ? WHERE id = ?', [pct, pct > 0 ? period.valid_from : '', pct > 0 ? period.valid_until : '', id]);
  dbMod.persist();
  broadcastMenuChange();
  res.json({ ok: true, id, discount_percent: pct, ...period });
});

app.post('/api/admin/discounts/apply', requireAdmin, (req, res) => {
  const { scope, category_id, item_ids, discount_percent } = req.body || {};
  const pct = Math.max(0, Math.min(90, Math.round(Number(discount_percent || 0))));
  let period;
  try { period = normalizeDiscountPeriod(req.body || {}); } catch (err) { return res.status(400).json({ error: err.message }); }
  if (pct <= 0) period = { valid_from: '', valid_until: '' };
  if (scope === 'category') {
    const cid = Number(category_id);
    const cat = dbMod.queryOne('SELECT * FROM categories WHERE id = ?', [cid]);
    if (!cat) return res.status(404).json({ error: 'Kategorie nicht gefunden.' });
    dbMod.run('UPDATE categories SET discount_percent = ?, discount_valid_from = ?, discount_valid_until = ? WHERE id = ?', [pct, period.valid_from, period.valid_until, cid]);
    dbMod.persist();
    broadcastMenuChange();
    return res.json({ ok: true, scope: 'category', category_id: cid, name: cat.name, discount_percent: pct, ...period });
  }
  if (scope === 'items') {
    const ids = Array.isArray(item_ids)
      ? Array.from(new Set(item_ids.map((x) => Number(x)).filter((n) => Number.isFinite(n) && n > 0)))
      : [];
    if (!ids.length) {
      return res.status(400).json({ error: 'Bitte mindestens ein Gericht auswählen.' });
    }
    let updated = 0;
    for (const id of ids) {
      const existing = dbMod.queryOne('SELECT id FROM menu_items WHERE id = ?', [id]);
      if (existing) {
        dbMod.run('UPDATE menu_items SET discount_percent = ?, discount_valid_from = ?, discount_valid_until = ? WHERE id = ?', [pct, period.valid_from, period.valid_until, id]);
        updated += 1;
      }
    }
    dbMod.persist();
    broadcastMenuChange();
    return res.json({ ok: true, scope: 'items', updated, discount_percent: pct, ...period });
  }
  return res.status(400).json({ error: 'Ungültiger Rabatt-Modus.' });
});

app.post('/api/admin/discounts/clear-all', requireAdmin, (_req, res) => {
  dbMod.run("UPDATE categories SET discount_percent = 0, discount_valid_from = '', discount_valid_until = '' WHERE discount_percent != 0 OR discount_valid_from != '' OR discount_valid_until != ''");
  dbMod.run("UPDATE menu_items SET discount_percent = 0, discount_valid_from = '', discount_valid_until = '' WHERE discount_percent != 0 OR discount_valid_from != '' OR discount_valid_until != ''");
  dbMod.persist();
  broadcastMenuChange();
  res.json({ ok: true });
});

app.patch('/api/admin/items/:id/image', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const existing = dbMod.queryOne('SELECT * FROM menu_items WHERE id = ?', [id]);
  if (!existing) return res.status(404).json({ error: 'Gericht nicht gefunden.' });
  const { image_url, reset } = req.body || {};
  let nextUrl = String(image_url || '').trim();
  if (reset) {
    const def = DEFAULT_ITEMS.find((d) => d.name === existing.name);
    nextUrl = (def && def.image_url) || '';
  }
  dbMod.run('UPDATE menu_items SET image_url = ? WHERE id = ?', [nextUrl, id]);
  dbMod.persist();
  broadcastMenuChange();
  res.json({ ok: true, image_url: nextUrl });
});

app.delete('/api/admin/items/:id', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  dbMod.run('DELETE FROM item_variants WHERE item_id = ?', [id]);
  dbMod.run('DELETE FROM menu_items WHERE id = ?', [id]);
  dbMod.persist();
  broadcastMenuChange();
  res.json({ ok: true });
});

// Extras CRUD
app.post('/api/admin/extras', requireAdmin, (req, res) => {
  const { group_key, name, price, price_mode, price_26, price_32, price_40 } = req.body || {};
  if (!group_key || !name) {
    return res.status(400).json({ error: 'Gruppe und Name erforderlich.' });
  }
  const group = String(group_key);
  const mode = group === 'pizza_extras' && price_mode === 'sizes' ? 'sizes' : 'standard';
  const numberOrNull = (value) => value === null || value === undefined || String(value).trim() === '' ? null : Math.max(0, Number(value));
  const id = dbMod.run(
    'INSERT INTO extras (group_key, name, price, available, sort_order, price_mode, price_26, price_32, price_40) VALUES (?, ?, ?, 1, 99, ?, ?, ?, ?)',
    [group, String(name).trim(), Math.max(0, Number(price || 0)), mode, numberOrNull(price_26), numberOrNull(price_32), numberOrNull(price_40)]
  );
  dbMod.persist();
  broadcastMenuChange();
  res.status(201).json({ id, ok: true });
});

app.put('/api/admin/extras/:id', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const existing = dbMod.queryOne('SELECT * FROM extras WHERE id = ?', [id]);
  if (!existing) return res.status(404).json({ error: 'Extra nicht gefunden.' });
  const { name, price, available, group_key, price_mode, price_26, price_32, price_40 } = req.body || {};
  const nextGroup = group_key !== undefined ? String(group_key) : existing.group_key;
  const nextMode = nextGroup === 'pizza_extras'
    ? (price_mode !== undefined ? (price_mode === 'sizes' ? 'sizes' : 'standard') : (existing.price_mode || 'standard'))
    : 'standard';
  const numberOrExisting = (value, previous) => value === undefined ? previous : (value === null || String(value).trim() === '' ? null : Math.max(0, Number(value)));
  dbMod.run('UPDATE extras SET group_key = ?, name = ?, price = ?, available = ?, price_mode = ?, price_26 = ?, price_32 = ?, price_40 = ? WHERE id = ?', [
    nextGroup,
    name !== undefined ? String(name).trim() : existing.name,
    price !== undefined ? Math.max(0, Number(price)) : existing.price,
    available !== undefined ? (available ? 1 : 0) : existing.available,
    nextMode,
    numberOrExisting(price_26, existing.price_26),
    numberOrExisting(price_32, existing.price_32),
    numberOrExisting(price_40, existing.price_40),
    id,
  ]);
  dbMod.persist();
  broadcastMenuChange();
  res.json({ ok: true });
});

app.delete('/api/admin/extras/:id', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  dbMod.run('DELETE FROM extras WHERE id = ?', [id]);
  dbMod.persist();
  broadcastMenuChange();
  res.json({ ok: true });
});

// Reset menu to default Pizzeria Feuerstein flyer
app.post('/api/admin/menu/reset', requireAdmin, (_req, res) => {
  dbMod.seedMenuIfEmpty(true);
  broadcastMenuChange();
  res.json({ ok: true });
});

const ALLOWED_SETTINGS_KEYS = new Set(Object.keys(DEFAULT_SETTINGS));

// Settings Management
app.get('/api/admin/settings', requireAdmin, (_req, res) => {
  const settings = dbMod.getSettings(true);
  // Mask sensitive credentials when returning
  res.json({
    settings: {
      ...settings,
      admin_password: '',
      winorder_password: settings.winorder_password ? '••••••••' : '',
      stripe_secret_key: settings.stripe_secret_key ? '••••••••' : '',
      klarna_api_password: settings.klarna_api_password ? '••••••••' : '',
      sms_seven_api_key: settings.sms_seven_api_key ? '••••••••' : '',
      sms_twilio_token: settings.sms_twilio_token ? '••••••••' : '',
      smtp_pass: settings.smtp_pass ? '••••••••' : '',
      gmail_webapp_secret: settings.gmail_webapp_secret ? '••••••••' : '',
      email_api_key: settings.email_api_key ? '••••••••' : '',
    },
  });
});

app.put('/api/admin/settings', requireAdmin, (req, res) => {
  const rawBody = req.body && typeof req.body === 'object' ? req.body : {};
  // Mass-Assignment-Schutz: nur explizit erlaubte Einstellungs-Schlüssel übernehmen
  const updates = {};
  for (const [k, v] of Object.entries(rawBody)) {
    if (ALLOWED_SETTINGS_KEYS.has(k)) {
      updates[k] = v;
    }
  }
  const currentSettings = dbMod.getSettings(true);
  const mergedForCheck = { ...currentSettings, ...updates };
  for (const secretKey of [
    'winorder_password',
    'stripe_secret_key',
    'klarna_api_password',
    'sms_seven_api_key',
    'sms_twilio_token',
    'smtp_pass',
    'gmail_webapp_secret',
    'email_api_key',
  ]) {
    if (!updates[secretKey] || updates[secretKey] === '••••••••') {
      delete updates[secretKey];
      mergedForCheck[secretKey] = currentSettings[secretKey];
    }
  }

  // Anti-Lockout-Schutz: 2FA darf nur eingeschaltet werden, wenn E-Mail + SMTP hinterlegt sind
  if (updates.admin_2fa_enabled === 'true') {
    const secEmail = resolveAdminSecurityEmail(mergedForCheck);
    if (!secEmail || !hasSmtpConfigured(mergedForCheck)) {
      return res.status(400).json({
        error:
          'Um 2-Faktor-Authentifizierung (2FA) zu aktivieren, tragen Sie bitte zuerst eine Sicherheits-E-Mail und unten Ihre SMTP-E-Mail-Daten ein (Schutz vor Aussperren).',
      });
    }
  }

  let passwordChanged = false;
  if (!updates.admin_password || !String(updates.admin_password).trim()) {
    delete updates.admin_password;
  } else {
    const newPw = String(updates.admin_password).trim();
    if (newPw.length < 8) {
      return res.status(400).json({ error: 'Das neue Admin-Passwort muss mindestens 8 Zeichen lang sein.' });
    }
    const requirePwOtp = mergedForCheck.admin_pw_change_require_otp !== 'false';
    if (requirePwOtp) {
      cleanupAdminSecurityMaps();
      const otpCode = String(rawBody.password_otp_code || '').replace(/\s+/g, '');
      const adminTok = String(req.headers['x-admin-token'] || 'admin');
      const pendingOtp = adminPasswordChangeOtps.get(adminTok);
      if (!otpCode || !/^\d{6}$/.test(otpCode)) {
        return res.status(400).json({
          error:
            'Für die Passwortänderung bitte zuerst auf „Code an E-Mail senden“ klicken und den 6-stelligen Bestätigungscode eingeben.',
        });
      }
      if (!pendingOtp || Date.now() > pendingOtp.expiresAt) {
        adminPasswordChangeOtps.delete(adminTok);
        return res.status(400).json({
          error: 'Der Bestätigungscode für die Passwortänderung ist abgelaufen. Bitte neuen Code anfordern.',
        });
      }
      pendingOtp.attempts += 1;
      if (pendingOtp.attempts > 5) {
        adminPasswordChangeOtps.delete(adminTok);
        return res.status(429).json({ error: 'Zu viele falsche Code-Eingaben. Bitte neuen Code anfordern.' });
      }
      if (!safeStringEqual(otpCode, pendingOtp.code)) {
        return res.status(400).json({ error: 'Der eingegebene 6-stellige E-Mail-Bestätigungscode ist falsch.' });
      }
      adminPasswordChangeOtps.delete(adminTok);
    }
    updates.admin_password = hashAdminPassword(newPw);
    passwordChanged = true;
  }
  if (updates.opening_schedule) {
    try {
      const parsed =
        typeof updates.opening_schedule === 'string'
          ? JSON.parse(updates.opening_schedule)
          : updates.opening_schedule;
      if (Array.isArray(parsed) && parsed.length > 0) {
        updates.opening_schedule = JSON.stringify(parsed);
        updates.opening_hours = JSON.stringify(
          parsed.map((d) => ({
            day: d.day,
            hours: d.closed ? 'Geschlossen' : `${d.open} – ${d.close} Uhr`,
          }))
        );
      }
    } catch (_e) {}
  }
  if (Array.isArray(updates.hero_images)) {
    updates.hero_images = JSON.stringify(updates.hero_images);
  }
  dbMod.updateSettings(updates);
  // Bei Passwortänderung alle ANDEREN Admin-Sessions sofort widerrufen + Bestätigungs-E-Mail senden
  if (passwordChanged) {
    const currentTok = String(req.headers['x-admin-token'] || req.query.token || '').trim();
    for (const tok of Array.from(activeTokens.keys())) {
      if (tok !== currentTok) activeTokens.delete(tok);
    }
    const freshSettings = dbMod.getSettings(true);
    const secEmail = resolveAdminSecurityEmail(freshSettings);
    if (secEmail && hasSmtpConfigured(freshSettings)) {
      const restName = freshSettings.restaurant_name || 'Pizzeria Feuerstein';
      notifyMod
        .sendEmail(
          freshSettings,
          secEmail,
          `🔐 Admin-Passwort geändert – ${restName}`,
          `Hallo,\n\nIhr Admin-Passwort für das ${restName} Cockpit wurde soeben erfolgreich geändert. Alle anderen angemeldeten Geräte wurden automatisch abgemeldet.`,
          `<div style="font-family:Arial,sans-serif;padding:20px;border:1px solid #fed7aa;background:#fff7ed;border-radius:12px;">
            <h3 style="margin:0 0 8px;color:#9a3412;">🔐 Admin-Passwort erfolgreich geändert</h3>
            <p style="margin:0;font-size:14px;color:#334155;">Ihr Passwort im <strong>${restName} Cockpit</strong> wurde soeben geändert. Alle anderen Geräte wurden aus Sicherheitsgründen abgemeldet.</p>
          </div>`
        )
        .catch(() => {});
    }
  }
  broadcastAdmin('settings_updated', dbMod.getSettings(false));
  res.json({ ok: true, settings: dbMod.getSettings(false) });
});

// Test-SMS & Test-E-Mail direkt aus den Admin-Einstellungen
app.post('/api/admin/notifications/test-sms', requireAdmin, async (req, res) => {
  const phone = String((req.body && req.body.phone) || '').trim();
  if (!phone) return res.status(400).json({ error: 'Bitte eine Test-Handynummer eingeben.' });
  const settings = dbMod.getSettings(true);
  const restName = settings.restaurant_name || 'Pizzeria Feuerstein';
  const result = await notifyMod.sendSms(
    settings,
    phone,
    `${restName}: Test-SMS erfolgreich! Ihre automatischen Bestellbenachrichtigungen per SMS funktionieren.`
  );
  if (!result.sent) {
    return res.status(400).json({ error: result.error || 'SMS-Versand fehlgeschlagen.' });
  }
  res.json({ ok: true, provider: result.provider, message: `Test-SMS an ${phone} gesendet!` });
});

app.post('/api/admin/notifications/test-email', requireAdmin, async (req, res) => {
  const email = String((req.body && req.body.email) || '').trim();
  if (!email || !email.includes('@')) {
    return res.status(400).json({ error: 'Bitte eine gültige Test-E-Mail-Adresse eingeben.' });
  }
  const settings = mergeRuntimeSmtp(dbMod.getSettings(true), req.body);
  const restName = settings.restaurant_name || 'Pizzeria Feuerstein';
  const result = await notifyMod.sendEmail(
    settings,
    email,
    `${restName} – Test-E-Mail`,
    `${restName}: Test-E-Mail erfolgreich! Ihre automatischen Bestellbestätigungen per E-Mail funktionieren.`,
    `<div style="font-family:Arial,sans-serif;padding:18px;border:1px solid #e5e7eb;border-radius:8px;"><h3 style="color:#ea580c;margin-top:0;">${restName}</h3><p>Test-E-Mail erfolgreich! Automatische Bestellbestätigungen per E-Mail sind korrekt eingerichtet.</p></div>`
  );
  if (!result.sent) {
    return res.status(400).json({ error: result.error || 'E-Mail-Versand fehlgeschlagen.' });
  }
  res.json({ ok: true, message: `Test-E-Mail an ${email} gesendet!` });
});

// ============================================================
// WINORDER OFFICIAL ESHOP REST-API (v1.8.15 – XML & JSON)
// ============================================================
function xmlEsc(str) {
  return String(str === undefined || str === null ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function splitNameParts(fullName) {
  const clean = String(fullName || '').trim();
  const parts = clean.split(/\s+/);
  if (parts.length <= 1) return { firstName: '', lastName: clean };
  return {
    firstName: parts.slice(0, -1).join(' '),
    lastName: parts[parts.length - 1],
  };
}

function splitStreetParts(order) {
  const house = String(order.house_number || '').trim();
  const rawStreet = String(order.street || '').trim();
  if (house) {
    const streetOnly = rawStreet.endsWith(` ${house}`)
      ? rawStreet.slice(0, -(house.length + 1)).trim()
      : rawStreet;
    return { streetOnly, houseNo: house };
  }
  const m = rawStreet.match(/^(.+?)\s+(\d+[a-zA-Z0-9\-\/]*)$/);
  if (m) return { streetOnly: m[1].trim(), houseNo: m[2].trim() };
  return { streetOnly: rawStreet, houseNo: '' };
}

function getWinOrderPaymentType(order) {
  if (ONLINE_PAYMENT_METHODS.includes(order.payment_method)) return 'Online bezahlt';
  if (order.payment_method === 'card_door') return 'EC-Karte';
  return 'Barzahlung';
}

function formatWinOrderIso(iso) {
  const d = iso ? new Date(iso) : new Date();
  return d.toISOString();
}

function buildWinOrderJsonOrder(order, settings) {
  const { firstName, lastName } = splitNameParts(order.customer_name);
  const { streetOnly, houseNo } = splitStreetParts(order);
  const isDelivery = order.order_type !== 'pickup';

  const articles = (order.items || []).map((it) => {
    const subArticles = (it.extras || []).map((ex) => ({
      ArticleNo: '',
      ArticleName: String(ex.name || ''),
      Count: '1',
      Price: Number(ex.price || 0).toFixed(2),
      Tax: String(it.tax_rate || 7),
    }));
    const art = {
      ArticleNo: String(it.item_code || '').trim(),
      ArticleName: String(it.item_name || ''),
      ArticleSize: String(it.variant_label || ''),
      Count: String(it.quantity || 1),
      Price: Number(it.unit_price || 0).toFixed(2),
      Tax: String(it.tax_rate || 7),
      Comment: String(it.item_note || ''),
    };
    if (subArticles.length > 0) {
      art.SubArticleList = { SubArticle: subArticles };
    }
    return art;
  });

  return {
    OrderID: String(order.order_number),
    Customer: {
      CustomerNo: String(order.customer_no || -1),
      DeliveryAddress: {
        FirstName: firstName,
        LastName: lastName || order.customer_name,
        Street: isDelivery ? streetOnly : '',
        HouseNo: isDelivery ? houseNo : '',
        AddAddress: order.floor_bell ? `Etage: ${order.floor_bell}` : '',
        Zip: isDelivery ? String(order.zip_code || '') : '',
        City: isDelivery ? String(order.city || 'Bremen') : '',
        Country: 'Deutschland',
        EMail: String(order.customer_email || ''),
        PhoneNo: String(order.customer_phone || ''),
      },
    },
    ServerData: {
      Agent: 'Pizzeria-Feuerstein-Webshop',
      CreateDateTime: formatWinOrderIso(order.created_at),
    },
    StoreData: {
      StoreId: String(settings.winorder_store_id || '1'),
      StoreName: String(settings.restaurant_name || 'Pizzeria Feuerstein'),
    },
    AddInfo: {
      CurrencyStr: '€',
      DeliverLumpSum: Number(order.delivery_fee || 0).toFixed(2),
      DeliverType: isDelivery ? 'Lieferung' : 'Abholung',
      Comment: [order.notes, order.floor_bell ? `Etage: ${order.floor_bell}` : ''].filter(Boolean).join(' | '),
      PaymentType: getWinOrderPaymentType(order),
      TransactionID: String(order.payment_ref || ''),
      Total: Number(order.total || 0).toFixed(2),
      Cancellation: order.status === 'cancelled',
    },
    ArticleList: {
      Article: articles,
    },
  };
}

function buildWinOrderXml(orders, settings) {
  const nowIso = new Date().toISOString();
  const orderXmlBlocks = orders
    .map((order) => {
      const { firstName, lastName } = splitNameParts(order.customer_name);
      const { streetOnly, houseNo } = splitStreetParts(order);
      const isDelivery = order.order_type !== 'pickup';

      const articlesXml = (order.items || [])
        .map((it) => {
          const subsXml = (it.extras || [])
            .map(
              (ex) => `
          <SubArticle>
            <ArticleNo></ArticleNo>
            <ArticleName>${xmlEsc(ex.name || '')}</ArticleName>
            <Count>1</Count>
            <Price>${Number(ex.price || 0).toFixed(2)}</Price>
            <Tax>${xmlEsc(it.tax_rate || 7)}</Tax>
          </SubArticle>`
            )
            .join('');

          return `
        <Article>
          <ArticleNo>${xmlEsc(String(it.item_code || '').trim())}</ArticleNo>
          <ArticleName>${xmlEsc(it.item_name || '')}</ArticleName>
          <ArticleSize>${xmlEsc(it.variant_label || '')}</ArticleSize>
          <Count>${xmlEsc(it.quantity || 1)}</Count>
          <Price>${Number(it.unit_price || 0).toFixed(2)}</Price>
          <Tax>${xmlEsc(it.tax_rate || 7)}</Tax>
          <Comment>${xmlEsc(it.item_note || '')}</Comment>${
            subsXml
              ? `
          <SubArticleList>${subsXml}
          </SubArticleList>`
              : ''
          }
        </Article>`;
        })
        .join('');

      return `
    <Order>
      <OrderID>${xmlEsc(order.order_number)}</OrderID>
      <Customer>
        <CustomerNo>${xmlEsc(order.customer_no || -1)}</CustomerNo>
        <DeliveryAddress>
          <FirstName>${xmlEsc(firstName)}</FirstName>
          <LastName>${xmlEsc(lastName || order.customer_name)}</LastName>
          <Street>${xmlEsc(isDelivery ? streetOnly : '')}</Street>
          <HouseNo>${xmlEsc(isDelivery ? houseNo : '')}</HouseNo>
          <AddAddress>${xmlEsc(order.floor_bell ? `Etage: ${order.floor_bell}` : '')}</AddAddress>
          <Zip>${xmlEsc(isDelivery ? order.zip_code || '' : '')}</Zip>
          <City>${xmlEsc(isDelivery ? order.city || 'Bremen' : '')}</City>
          <Country>Deutschland</Country>
          <EMail>${xmlEsc(order.customer_email || '')}</EMail>
          <PhoneNo>${xmlEsc(order.customer_phone || '')}</PhoneNo>
        </DeliveryAddress>
      </Customer>
      <ServerData>
        <Agent>Pizzeria-Feuerstein-Webshop</Agent>
        <CreateDateTime>${xmlEsc(formatWinOrderIso(order.created_at))}</CreateDateTime>
      </ServerData>
      <StoreData>
        <StoreID>${xmlEsc(settings.winorder_store_id || '1')}</StoreID>
        <StoreName>${xmlEsc(settings.restaurant_name || 'Pizzeria Feuerstein')}</StoreName>
      </StoreData>
      <AddInfo>
        <CurrencyStr>€</CurrencyStr>
        <DeliverLumpSum>${Number(order.delivery_fee || 0).toFixed(2)}</DeliverLumpSum>
        ${Number(order.discount_percent || 0) > 0 ? `<DiscountPercent>${Number(order.discount_percent).toFixed(2)}</DiscountPercent>` : ''}
        ${Number(order.discount_amount || 0) + Number(order.stamp_reward_discount || 0) > 0 ? `<DiscountValue>${(Number(order.discount_amount || 0) + Number(order.stamp_reward_discount || 0)).toFixed(2)}</DiscountValue>` : ''}
        <DeliverType>${xmlEsc(isDelivery ? 'Lieferung' : 'Abholung')}</DeliverType>
        <Comment>${xmlEsc([order.stamp_reward_label ? `Stempelkarte: ${order.stamp_reward_label} (-${Number(order.stamp_reward_discount || 0).toFixed(2)} €)` : '', order.notes || ''].filter(Boolean).join(' | '))}</Comment>
        <PaymentType>${xmlEsc(getWinOrderPaymentType(order))}</PaymentType>
        <TransactionID>${xmlEsc(order.payment_ref || '')}</TransactionID>
        <Total>${Number(order.total || 0).toFixed(2)}</Total>
      </AddInfo>
      <ArticleList>${articlesXml}
      </ArticleList>
    </Order>`;
    })
    .join('');

  return `<?xml version="1.0" encoding="UTF-8"?>
<WinOrder>
  <OrderList>
    <CreateDateTime>${xmlEsc(nowIso)}</CreateDateTime>${orderXmlBlocks}
  </OrderList>
</WinOrder>`;
}

function requireWinOrderAuth(req, res, next) {
  const settings = dbMod.getSettings(true);
  if (settings.winorder_enabled !== 'true') {
    return res.status(403).json({ status: 'error', message: 'WinOrder-Schnittstelle deaktiviert.' });
  }
  const expectedUser = String(settings.winorder_username || '').trim();
  const expectedPass = String(settings.winorder_password || '').trim();
  if (!expectedUser || !expectedPass || expectedPass.length < 8) {
    return res.status(403).json({ status: 'error', message: 'WinOrder-Zugangsdaten nicht sicher konfiguriert.' });
  }

  let user = req.headers['username'] || req.query.username || '';
  let pass = req.headers['password'] || req.query.password || '';

  const authHeader = req.headers['authorization'] || '';
  if (authHeader.startsWith('Basic ')) {
    try {
      const decoded = Buffer.from(authHeader.slice(6).trim(), 'base64').toString('utf8');
      const idx = decoded.indexOf(':');
      if (idx >= 0) {
        user = decoded.slice(0, idx);
        pass = decoded.slice(idx + 1);
      }
    } catch (_e) {}
  }

  if (!safeStringEqual(String(user), expectedUser) || !safeStringEqual(String(pass), expectedPass)) {
    res.setHeader('WWW-Authenticate', 'Basic realm="WinOrder EShop API"');
    return res.status(401).json({ status: 'error', message: 'Unauthorized' });
  }
  next();
}

// WinOrder REST Endpoint 1: GET /api/winorder/GetNewOrders
app.get('/api/winorder/GetNewOrders', limitWinOrderAuth, requireWinOrderAuth, (req, res) => {
  const settings = dbMod.getSettings(true);
  dbMod.updateSettings({ winorder_last_poll: new Date().toISOString() });

  const rows = dbMod.queryAll(
    "SELECT * FROM orders WHERE COALESCE(winorder_synced, 0) = 0 AND status != 'cancelled' ORDER BY id ASC LIMIT 25"
  );
  const orders = rows.map((r) => dbMod.getOrderWithItems(r));

  const wantsJson =
    String(req.query.format || '').toLowerCase() === 'json' ||
    (req.headers['accept'] || '').includes('application/json');

  if (wantsJson) {
    return res.json({
      OrderList: {
        CreateDateTime: new Date().toISOString(),
        Order: orders.map((o) => buildWinOrderJsonOrder(o, settings)),
      },
    });
  }

  res.setHeader('Content-Type', 'application/xml; charset=utf-8');
  return res.send(buildWinOrderXml(orders, settings));
});

// WinOrder REST Endpoint 2: POST /api/winorder/SendTrackingStatus
app.post('/api/winorder/SendTrackingStatus', limitWinOrderAuth, requireWinOrderAuth, (req, res) => {
  const body = req.body || {};
  const orderIdStr = String(body.ordersid || body.OrderID || body.order_id || '').trim();
  const trackStatus = String(body.trackingstatus ?? body.TrackingStatus ?? '').trim();
  const deliverMinutes = body.deliver_minutes ? parseInt(body.deliver_minutes, 10) : null;
  const deliverEta = String(body.deliver_eta || '').trim();

  if (orderIdStr) {
    const existing = dbMod.queryOne('SELECT * FROM orders WHERE order_number = ?', [orderIdStr]);
    if (existing) {
      let nextStatus = existing.status;
      let synced = Number(existing.winorder_synced || 0);
      let estMin = Number(existing.estimated_minutes || 40);
      let promised = existing.promised_time || '';
      let acceptedAt = existing.accepted_at || '';

      if (trackStatus === '0' || trackStatus.toUpperCase() === 'OK') {
        synced = 1;
      } else if (trackStatus === '1' || trackStatus === '2') {
        synced = 1;
        nextStatus = 'accepted';
        if (!acceptedAt) acceptedAt = new Date().toISOString();
      } else if (trackStatus === '5') {
        synced = 1;
        nextStatus = 'delivering';
      } else if (trackStatus === '6') {
        synced = 1;
        nextStatus = 'completed';
      } else if (trackStatus === '7' || trackStatus === '10') {
        synced = 1;
        nextStatus = 'cancelled';
      }

      if (deliverMinutes && deliverMinutes >= 5 && deliverMinutes <= 180) {
        estMin = deliverMinutes;
        promised = calcPromisedTimeBerlin(deliverMinutes);
      } else if (deliverEta) {
        const m = deliverEta.match(/(\d{2}:\d{2})/);
        if (m) promised = m[1];
      }

      dbMod.run(
        `UPDATE orders
         SET status = ?, winorder_synced = ?, winorder_status = ?, estimated_minutes = ?,
             promised_time = ?, accepted_at = ?, updated_at = ?
         WHERE id = ?`,
        [nextStatus, synced, trackStatus, estMin, promised, acceptedAt, new Date().toISOString(), existing.id]
      );
      dbMod.persist();

      const updated = dbMod.getOrderWithItems(
        dbMod.queryOne('SELECT * FROM orders WHERE id = ?', [existing.id])
      );
      broadcastAdmin('order_updated', updated);
      broadcastOrderTracker(updated.order_number, updated);
    }
  }

  return res.status(200).json({ status: 'success', data: null, message: 'OK' });
});

// Admin helper: Download any single order as official WinOrder .xml (for EShop\Incoming folder!)
app.get('/api/admin/orders/:id/winorder.xml', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const row = dbMod.queryOne('SELECT * FROM orders WHERE id = ?', [id]);
  if (!row) return res.status(404).json({ error: 'Bestellung nicht gefunden.' });
  const order = dbMod.getOrderWithItems(row);
  const settings = dbMod.getSettings(true);
  const xml = buildWinOrderXml([order], settings);
  res.setHeader('Content-Type', 'application/xml; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="WinOrder-${order.order_number}.xml"`);
  res.send(xml);
});

app.post('/api/admin/orders/:id/winorder-resync', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  dbMod.run("UPDATE orders SET winorder_synced = 0, winorder_status = '' WHERE id = ?", [id]);
  dbMod.persist();
  res.json({ ok: true });
});

// ============================================================
// DOWNLOAD BUNDLED PC DESKTOP APP & FULL PACKAGE (ZIP)
// Works BOTH locally AND when deployed standalone on Railway!
// ============================================================
function getPublicBaseUrl(req) {
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
  const host = req.get('host') || `localhost:${PORT}`;
  return `${proto}://${host}`;
}

app.get('/api/download/komplettpaket', requireAdmin, (req, res) => {
  const fullRepoRoot = path.join(__dirname, '..');
  const hasFullRepo = fs.existsSync(path.join(fullRepoRoot, 'START-ALLES.bat'));
  const sourceDir = hasFullRepo ? fullRepoRoot : __dirname;

  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', 'attachment; filename="Pizzeria-Feuerstein-Komplettpaket.zip"');

  const archive = archiver('zip', { zlib: { level: 9 } });
  archive.on('error', (err) => {
    console.error('ZIP error:', err);
    if (!res.headersSent) res.status(500).end();
  });
  archive.pipe(res);
  archive.glob('**/*', {
    cwd: sourceDir,
    ignore: ['**/node_modules/**', '**/dist/**', '**/*.tmp', '**/data/*.sqlite*', '**/data/*.db*', '**/.env*'],
  }, { prefix: 'Pizzeria-Feuerstein' });
  archive.finalize();
});

app.get('/api/download/desktop-app', requireAdmin, (req, res) => {
  const bundledDir = path.join(__dirname, 'bundled-desktop-app');
  const siblingDir = path.join(__dirname, '..', 'desktop-app');
  const desktopDir = fs.existsSync(bundledDir) ? bundledDir : siblingDir;

  if (!fs.existsSync(desktopDir)) {
    return res.status(404).json({ error: 'Desktop-App Dateien nicht gefunden.' });
  }

  const liveServerUrl = getPublicBaseUrl(req);
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', 'attachment; filename="Pizzeria-Feuerstein-PC-App.zip"');

  const archive = archiver('zip', { zlib: { level: 9 } });
  archive.on('error', (err) => {
    console.error('ZIP error:', err);
    if (!res.headersSent) res.status(500).end();
  });
  archive.pipe(res);
  archive.glob('**/*', {
    cwd: desktopDir,
    ignore: ['node_modules/**', 'dist/**'],
  }, { prefix: 'Pizzeria-Feuerstein-PC-App' });

  // Auto-configure downloaded PC App to connect directly to THIS live server (Railway / GoDaddy)!
  archive.append(JSON.stringify({ serverUrl: liveServerUrl }, null, 2), {
    name: 'Pizzeria-Feuerstein-PC-App/server-config.json',
  });
  archive.finalize();
});

// Route /admin -> admin.html

app.get('/admin', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'admin.html'));
});

app.get('/', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Globaler Error-Handler: Niemals Stack-Traces oder Server-Dateipfade an Clients leaken
app.use((err, _req, res, _next) => {
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Anfrage ist zu groß.' });
  }
  if (err && err.message && err.message.includes('Nur Bilddateien')) {
    return res.status(400).json({ error: err.message });
  }
  console.error('Unhandled server error:', err && err.message ? err.message : err);
  return res.status(500).json({ error: 'Interner Serverfehler. Bitte kurz erneut versuchen.' });
});

async function start() {
  await dbMod.initDatabase();
  marketing.start();
  whatsapp.start();
  app.listen(PORT, HOST, () => {
    console.log(`🔥 Pizzeria Feuerstein Server läuft auf http://${HOST}:${PORT}`);
    console.log(`🍕 Kunden-Website:     http://localhost:${PORT}/`);
    console.log(`💻 PC-App / Admin:     http://localhost:${PORT}/admin`);
  });
}

start().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
