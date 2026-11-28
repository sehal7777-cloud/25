// Pizzeria Feuerstein – PC-Kassenterminal & Verwaltung
const adminState = {
  token: localStorage.getItem('fs_admin_token') || '',
  orders: [],
  menu: { categories: [], extrasList: [] },
  offers: [],
  offerDraft: null,
  zones: [],
  selectedZoneZip: '',
  zoneStreets: [],
  reviews: [],
  heroImages: ['/images/hero-banner-bright.jpg'],
  openingSchedule: [],
  settings: {},
  stats: null,
  activeTab: 'orders',
  orderFilter: 'active',
  selectedCategoryId: null,
  soundEnabled: localStorage.getItem('fs_admin_sound') !== '0',
  soundProfile: (() => {
    const saved = localStorage.getItem('fs_admin_sound_profile');
    if (!saved) return 'ship_horn';
    if (saved === 'classic' && !localStorage.getItem('fs_admin_sound_v2_migrated')) {
      localStorage.setItem('fs_admin_sound_v2_migrated', '1');
      localStorage.setItem('fs_admin_sound_profile', 'ship_horn');
      return 'ship_horn';
    }
    return saved;
  })(),
  soundVolume: Math.min(100, Math.max(15, Number(localStorage.getItem('fs_admin_sound_volume') || 90))),
  soundRepeatMs: (() => {
    const raw = localStorage.getItem('fs_admin_sound_repeat');
    if (raw === null) return 4500;
    const n = Number(raw);
    return n === 4200 ? 4500 : n;
  })(),
  sse: null,
  alarmInterval: null,
  audioCtx: null,
  audioKeepAliveTimer: null,
  activeAlarmNodes: [],
  ordersPollTimer: null,
  // Feuerstein incoming order popup state
  incomingOrderId: null,
  incomingMinutes: 40,
  snoozedOrderIds: new Set(),
  accounting: {
    initialized: false,
    preset: 'this_month',
    from: '',
    to: '',
    view: 'monthly',
    report: null,
  },
  statsChart: {
    period: 'monthly',
    metric: 'gross',
    report: null,
    selectedKey: null,
  },
  // Active receipt order for preview/print
  activeReceiptOrder: null,
};

const TIME_PRESETS = [15, 20, 25, 30, 35, 40, 45, 50, 60, 75, 90];

function fmtPrice(val) {
  return `${Number(val || 0).toFixed(2).replace('.', ',')} €`;
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function showToast(msg) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(showToast._t);
  showToast._t = setTimeout(() => el.classList.remove('show'), 2600);
}

function apiHeaders(extra = {}) {
  return {
    'x-admin-token': adminState.token,
    ...extra,
  };
}

async function apiFetch(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: apiHeaders(options.headers || {}),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) {
    logout(true);
    throw new Error('Sitzung abgelaufen. Bitte neu anmelden.');
  }
  if (!res.ok) {
    throw new Error(data.error || 'Fehler bei der Anfrage.');
  }
  return data;
}

function formatDateTimeDE(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  try {
    return new Intl.DateTimeFormat('de-DE', {
      timeZone: 'Europe/Berlin',
      day: '2-digit',
      month: '2-digit',
      year: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    }).format(d);
  } catch (_e) {
    return d.toLocaleString('de-DE');
  }
}

function formatDateShortDE(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  try {
    return new Intl.DateTimeFormat('de-DE', {
      timeZone: 'Europe/Berlin',
      day: '2-digit',
      month: '2-digit',
      year: '2-digit',
    }).format(d);
  } catch (_e) {
    return d.toLocaleDateString('de-DE');
  }
}

function formatTimeDE(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  try {
    return new Intl.DateTimeFormat('de-DE', {
      timeZone: 'Europe/Berlin',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(d);
  } catch (_e) {
    return d.toTimeString().slice(0, 5);
  }
}

function calcClockFromMinutes(minutesFromNow, baseIso = null) {
  const baseMs = baseIso ? new Date(baseIso).getTime() : Date.now();
  const target = new Date(baseMs + Number(minutesFromNow || 40) * 60 * 1000);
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

function getFullDestinationAddress(order) {
  const streetLine = [order.street, order.house_number].filter(Boolean).join(' ').trim();
  return [streetLine, `${order.zip_code || ''} ${order.city || 'Bremen'}`.trim()]
    .filter(Boolean)
    .join(', ');
}

function getRestaurantOriginAddress() {
  const s = adminState.settings || {};
  return `${s.street || 'Donnerstedterweg 2A'}, ${s.zip_city || '28277 Bremen'}`;
}

function buildGoogleMapsRouteUrl(order) {
  const origin = encodeURIComponent(getRestaurantOriginAddress());
  const dest = encodeURIComponent(getFullDestinationAddress(order));
  return `https://www.google.com/maps/dir/?api=1&origin=${origin}&destination=${dest}&travelmode=driving`;
}

function buildGoogleMapsEmbedUrl(order) {
  const dest = encodeURIComponent(getFullDestinationAddress(order));
  return `https://maps.google.com/maps?q=${dest}&t=&z=15&ie=UTF8&iwloc=&output=embed`;
}

function getPaymentLabelReceipt(order) {
  if (order.payment_method === 'paypal') return 'PayPal (Online bezahlt)';
  if (order.payment_method === 'apple_pay') return 'Apple Pay (Online bezahlt)';
  if (order.payment_method === 'google_pay') return 'Google Pay (Online bezahlt)';
  if (order.payment_method === 'klarna') return 'Klarna Sofort (Online bezahlt)';
  if (order.payment_method === 'visa_mastercard') return 'Visa/Mastercard (Online bezahlt)';
  if (order.payment_method === 'stripe') return 'Online bezahlt';
  if (order.payment_method === 'card_door') {
    return 'EC-Karte an der Tür';
  }
  return 'Barzahlung';
}

function getPaymentBadgeText(order) {
  if (order.payment_method === 'paypal') return 'PayPal (Online bezahlt)';
  if (order.payment_method === 'apple_pay') return 'Apple Pay (Online bezahlt)';
  if (order.payment_method === 'google_pay') return 'Google Pay (Online bezahlt)';
  if (order.payment_method === 'klarna') return 'Klarna Sofort (Online bezahlt)';
  if (order.payment_method === 'visa_mastercard') return 'Visa / Mastercard (bezahlt)';
  if (order.payment_method === 'stripe') return 'Online-Karte (bezahlt)';
  if (order.payment_method === 'card_door') return 'EC-Karte an der Tür';
  return 'Barzahlung';
}

function getStatusLabel(status, orderType) {
  const map = {
    new: 'Neu (offen)',
    accepted: 'Angenommen',
    preparing: 'In Zubereitung',
    delivering: orderType === 'pickup' ? 'Abholbereit' : 'Unterwegs',
    completed: 'Abgeschlossen',
    cancelled: 'Storniert',
  };
  return map[status] || status;
}

// ============================================================
// ACOUSTIC ALARM (Lange Töne: Schiffshorn, Signalhorn, Sirene, Gong & mehr)
// ============================================================
const SOUND_PROFILES = [
  { id: 'ship_horn',       name: 'Schiffshorn (Lang · 2,6s)',   desc: 'Tiefes, lautes Nebelhorn — unüberhörbar im ganzen Laden' },
  { id: 'ship_double',     name: 'Schiffshorn Doppelstoß (3,4s)', desc: 'Zwei kräftige lange Hafenschiff-Stöße nacheinander' },
  { id: 'train_horn',      name: 'Signalhorn / Zug (Lang · 2,5s)', desc: 'Mächtiges 3-Klang-Horn voll durchgezogen' },
  { id: 'siren_long',      name: 'Langer Küchen-Alarm (2,8s)',  desc: 'Auf- & abschwellende Sirene für Stoßzeiten' },
  { id: 'gong_long',       name: 'Langer Gong (3,2s)',          desc: 'Tiefer, lange nachhallender Bronze-Gong' },
  { id: 'feuerstein_loud', name: 'Küche Laut (Doppel-Alarm)',   desc: 'Extra kräftiger Doppelton neben dem Bandofen' },
  { id: 'bell',            name: 'Tresen-Klingel (Ding-Dong)',  desc: 'Klare Pizzeria-Glocke mit Hall' },
  { id: 'fanfare',         name: 'Pizza-Fanfare (4-Ton)',       desc: 'Fröhlicher, unverwechselbarer Akkord' },
  { id: 'urgent',          name: 'Stoßzeit-Alarm (Schnell)',    desc: 'Schneller 3×2-Impuls für Freitagabend' },
  { id: 'melody',          name: 'Italien-Melodie',             desc: 'Angenehme 5-Ton-Melodie' },
  { id: 'classic',         name: 'Klassisch (Dreiklang)',       desc: 'Heller Feuerstein-Dreiklang' },
  { id: 'beep_cash',       name: 'Kassen-Piep (POS)',           desc: 'Knackiger Profi-Kassenton' },
  { id: 'voice_de',        name: 'Sprachansage (Deutsch)',      desc: 'Gong + „Neue Bestellung!“ Ansage' },
];

function getActiveSoundProfile() {
  return SOUND_PROFILES.find((p) => p.id === adminState.soundProfile) || SOUND_PROFILES[0];
}

function updateAudioUnlockBanner() {
  const banner = document.getElementById('audioUnlockBanner');
  if (!banner) return;
  const loggedIn = Boolean(adminState.token) && document.getElementById('appShell')?.style.display !== 'none';
  const running = Boolean(adminState.audioCtx && adminState.audioCtx.state === 'running');
  banner.style.display = loggedIn && adminState.soundEnabled && !running ? 'flex' : 'none';
}

function startAudioKeepAlive() {
  if (adminState.audioKeepAliveTimer) return;
  adminState.audioKeepAliveTimer = setInterval(() => {
    try {
      const ctx = adminState.audioCtx;
      if (!ctx || !adminState.soundEnabled) return;
      if (ctx.state === 'running') {
        const buf = ctx.createBuffer(1, 1, 22050);
        const src = ctx.createBufferSource();
        src.buffer = buf;
        src.connect(ctx.destination);
        src.start(0);
      } else {
        updateAudioUnlockBanner();
      }
    } catch (_e) {}
  }, 22000);
}

function ensureAudioUnlocked(fromUserGesture = false) {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return null;
    if (!adminState.audioCtx) {
      adminState.audioCtx = new AudioCtx();
      adminState.audioCtx.onstatechange = () => updateAudioUnlockBanner();
    }
    const ctx = adminState.audioCtx;
    if (fromUserGesture) {
      if (ctx.state !== 'running') {
        ctx.resume().then(() => {
          updateAudioUnlockBanner();
          startAudioKeepAlive();
        }).catch(() => {});
      }
      // 1-Sample-Silent-Buffer entsperrt iOS Safari & Chrome zuverlässig
      try {
        const buf = ctx.createBuffer(1, 1, 22050);
        const src = ctx.createBufferSource();
        src.buffer = buf;
        src.connect(ctx.destination);
        src.start(0);
      } catch (_e) {}
      startAudioKeepAlive();
    }
    updateAudioUnlockBanner();
    return ctx;
  } catch (_e) {
    return null;
  }
}

function unlockAudioFromBanner() {
  ensureAudioUnlocked(true);
  // Kurzer Bestätigungston oder sofort offene Bestellung melden
  setTimeout(() => {
    updateAudioUnlockBanner();
    const hasOpen = adminState.orders.some(
      (o) => o.status === 'new' && !adminState.snoozedOrderIds.has(o.id)
    );
    if (hasOpen) {
      restartAlarmIntervalIfActive();
    } else {
      playOrderChime(true);
      showToast('Bestell-Alarm aktiv — neue Bestellungen klingeln ab sofort automatisch!');
    }
  }, 80);
}

function trackAlarmNode(osc, gain) {
  adminState.activeAlarmNodes.push({ osc, gain });
  osc.onended = () => {
    adminState.activeAlarmNodes = adminState.activeAlarmNodes.filter((n) => n.osc !== osc);
  };
}

function stopActiveAlarmNodes() {
  const ctx = adminState.audioCtx;
  const nodes = adminState.activeAlarmNodes.slice();
  adminState.activeAlarmNodes = [];
  nodes.forEach(({ osc, gain }) => {
    try {
      if (ctx && gain) {
        const now = ctx.currentTime;
        gain.gain.cancelScheduledValues(now);
        gain.gain.setValueAtTime(Math.max(0.0005, gain.gain.value || 0.01), now);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.04);
      }
      osc.stop(ctx ? ctx.currentTime + 0.05 : 0);
    } catch (_e) {}
  });
  try {
    if ('speechSynthesis' in window) window.speechSynthesis.cancel();
  } catch (_e) {}
}

function playToneNote(ctx, freq, startOffset, duration, type, peakGain) {
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = type || 'sine';
  const t0 = ctx.currentTime + startOffset;
  osc.frequency.setValueAtTime(freq, t0);
  const vol = Math.max(0.01, Math.min(0.75, peakGain));
  gain.gain.setValueAtTime(0.0008, t0);
  gain.gain.exponentialRampToValueAtTime(vol, t0 + 0.018);
  gain.gain.exponentialRampToValueAtTime(0.0008, t0 + duration);
  osc.connect(gain);
  gain.connect(ctx.destination);
  trackAlarmNode(osc, gain);
  osc.start(t0);
  osc.stop(t0 + duration + 0.04);
}

function playShipHornBlast(ctx, startOffset, duration, volScale) {
  // Echtes, gewaltiges Hafenschiff- / Kreuzfahrtschiff-Nebelhorn (tiefer voller Klang)
  const t0 = ctx.currentTime + startOffset;
  const filter = ctx.createBiquadFilter();
  filter.type = 'lowpass';
  filter.frequency.setValueAtTime(460, t0);
  filter.Q.setValueAtTime(1.6, t0);

  const master = ctx.createGain();
  const peak = Math.min(0.85, 0.58 * volScale);
  master.gain.setValueAtTime(0.001, t0);
  master.gain.linearRampToValueAtTime(peak, t0 + 0.20);
  master.gain.setValueAtTime(peak * 0.96, t0 + Math.max(0.30, duration - 0.38));
  master.gain.exponentialRampToValueAtTime(0.0008, t0 + duration);

  filter.connect(master);
  master.connect(ctx.destination);

  // Mehrstimmige Schiffs-Harmonische mit feiner Schwebung (Detune)
  const voices = [
    { f: 110.0,  type: 'sawtooth', g: 0.42 },
    { f: 110.8,  type: 'sawtooth', g: 0.36 },
    { f: 138.59, type: 'sawtooth', g: 0.30 }, // große Terz
    { f: 164.81, type: 'triangle', g: 0.28 }, // Quinte
    { f: 220.0,  type: 'triangle', g: 0.18 }, // Oktave
  ];
  voices.forEach((v) => {
    const osc = ctx.createOscillator();
    const vg = ctx.createGain();
    osc.type = v.type;
    // Minimaler Luftdruck-Anstieg am Anfang wie ein echtes Dampf-/Nebelhorn
    osc.frequency.setValueAtTime(v.f * 0.975, t0);
    osc.frequency.exponentialRampToValueAtTime(v.f, t0 + 0.18);
    osc.frequency.setValueAtTime(v.f, t0 + Math.max(0.25, duration - 0.25));
    osc.frequency.exponentialRampToValueAtTime(v.f * 0.985, t0 + duration);
    vg.gain.setValueAtTime(v.g, t0);
    osc.connect(vg);
    vg.connect(filter);
    trackAlarmNode(osc, master);
    osc.start(t0);
    osc.stop(t0 + duration + 0.05);
  });
}

function playTrainHornBlast(ctx, startOffset, duration, volScale) {
  // Mächtiges 3-Klang-Signalhorn (Es-Dur / Nathan-Chord)
  const t0 = ctx.currentTime + startOffset;
  const filter = ctx.createBiquadFilter();
  filter.type = 'lowpass';
  filter.frequency.setValueAtTime(920, t0);
  const master = ctx.createGain();
  const peak = Math.min(0.75, 0.48 * volScale);
  master.gain.setValueAtTime(0.001, t0);
  master.gain.linearRampToValueAtTime(peak, t0 + 0.12);
  master.gain.setValueAtTime(peak * 0.95, t0 + Math.max(0.25, duration - 0.30));
  master.gain.exponentialRampToValueAtTime(0.0008, t0 + duration);
  filter.connect(master);
  master.connect(ctx.destination);

  [311.13, 392.0, 466.16, 155.56].forEach((f, idx) => {
    const osc = ctx.createOscillator();
    const vg = ctx.createGain();
    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(f, t0);
    vg.gain.setValueAtTime(idx === 3 ? 0.35 : 0.24, t0);
    osc.connect(vg);
    vg.connect(filter);
    trackAlarmNode(osc, master);
    osc.start(t0);
    osc.stop(t0 + duration + 0.05);
  });
}

function playLongSiren(ctx, duration, volScale) {
  const t0 = ctx.currentTime;
  const osc = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.type = 'triangle';
  osc.frequency.setValueAtTime(520, t0);
  osc.frequency.linearRampToValueAtTime(940, t0 + duration * 0.28);
  osc.frequency.linearRampToValueAtTime(520, t0 + duration * 0.56);
  osc.frequency.linearRampToValueAtTime(960, t0 + duration * 0.82);
  osc.frequency.linearRampToValueAtTime(560, t0 + duration);

  const peak = Math.min(0.65, 0.42 * volScale);
  gain.gain.setValueAtTime(0.001, t0);
  gain.gain.linearRampToValueAtTime(peak, t0 + 0.08);
  gain.gain.setValueAtTime(peak, t0 + duration - 0.18);
  gain.gain.exponentialRampToValueAtTime(0.0008, t0 + duration);

  osc.connect(gain);
  gain.connect(ctx.destination);
  trackAlarmNode(osc, gain);
  osc.start(t0);
  osc.stop(t0 + duration + 0.05);
}

function renderChimeIntoContext(ctx, profileId, volScale) {
  stopActiveAlarmNodes();
  if (profileId === 'ship_horn') {
    playShipHornBlast(ctx, 0.0, 2.6, volScale);
  } else if (profileId === 'ship_double') {
    playShipHornBlast(ctx, 0.0, 1.4, volScale);
    playShipHornBlast(ctx, 1.65, 1.75, volScale);
  } else if (profileId === 'train_horn') {
    playTrainHornBlast(ctx, 0.0, 2.5, volScale);
  } else if (profileId === 'siren_long') {
    playLongSiren(ctx, 2.8, volScale);
  } else if (profileId === 'gong_long') {
    playToneNote(ctx, 220.0, 0.0, 3.2, 'sine', 0.52 * volScale);
    playToneNote(ctx, 330.0, 0.0, 2.6, 'sine', 0.24 * volScale);
    playToneNote(ctx, 440.0, 0.0, 2.2, 'triangle', 0.20 * volScale);
    playToneNote(ctx, 660.0, 0.0, 1.4, 'sine', 0.12 * volScale);
  } else if (profileId === 'feuerstein_loud') {
    const seq = [
      [987.77, 0.00, 0.16], [1318.51, 0.14, 0.18], [1567.98, 0.29, 0.24],
      [987.77, 0.60, 0.16], [1318.51, 0.74, 0.18], [1567.98, 0.89, 0.28],
    ];
    seq.forEach(([f, off, dur]) => {
      playToneNote(ctx, f, off, dur, 'triangle', 0.42 * volScale);
      playToneNote(ctx, f * 2, off, dur * 0.7, 'sine', 0.14 * volScale);
    });
  } else if (profileId === 'bell') {
    playToneNote(ctx, 1046.5, 0.00, 0.55, 'sine', 0.34 * volScale);
    playToneNote(ctx, 2093.0, 0.00, 0.28, 'sine', 0.12 * volScale);
    playToneNote(ctx, 783.99, 0.32, 0.72, 'sine', 0.34 * volScale);
    playToneNote(ctx, 1567.98, 0.32, 0.35, 'sine', 0.11 * volScale);
  } else if (profileId === 'fanfare') {
    [
      [523.25, 0.00, 0.15],
      [659.25, 0.12, 0.15],
      [783.99, 0.24, 0.16],
      [1046.5, 0.36, 0.42],
    ].forEach(([f, off, dur]) => playToneNote(ctx, f, off, dur, 'triangle', 0.34 * volScale));
  } else if (profileId === 'urgent') {
    [0.0, 0.12, 0.34, 0.46, 0.68, 0.80].forEach((off, idx) => {
      const f = idx % 2 === 0 ? 1174.66 : 1567.98;
      playToneNote(ctx, f, off, 0.10, 'square', 0.22 * volScale);
    });
  } else if (profileId === 'melody') {
    [
      [659.25, 0.00, 0.16],
      [783.99, 0.14, 0.16],
      [880.00, 0.28, 0.16],
      [1046.5, 0.42, 0.22],
      [783.99, 0.62, 0.35],
    ].forEach(([f, off, dur]) => playToneNote(ctx, f, off, dur, 'sine', 0.30 * volScale));
  } else if (profileId === 'beep_cash') {
    playToneNote(ctx, 1760.0, 0.00, 0.09, 'sine', 0.30 * volScale);
    playToneNote(ctx, 2217.46, 0.11, 0.13, 'sine', 0.32 * volScale);
  } else if (profileId === 'voice_de') {
    playShipHornBlast(ctx, 0.0, 1.0, volScale * 0.75);
    if ('speechSynthesis' in window) {
      try {
        window.speechSynthesis.cancel();
        const u = new SpeechSynthesisUtterance('Achtung! Neue Bestellung bei Pizzeria Feuerstein!');
        u.lang = 'de-DE';
        u.rate = 1.02;
        u.volume = volScale;
        setTimeout(() => {
          try { window.speechSynthesis.speak(u); } catch (_e) {}
        }, 900);
      } catch (_e) {}
    }
  } else {
    [880, 1108.73, 1318.51].forEach((freq, i) => {
      playToneNote(ctx, freq, i * 0.14, 0.28, 'sine', 0.28 * volScale);
    });
  }
}

function playOrderChime(forcePreview = false, overrideProfile = null) {
  if (!forcePreview && !adminState.soundEnabled) return;
  const profileId = overrideProfile || adminState.soundProfile || 'ship_horn';
  const volScale = Math.max(0.15, Math.min(1, Number(adminState.soundVolume || 90) / 100));
  try {
    const ctx = ensureAudioUnlocked(forcePreview);
    if (!ctx) return;

    // WICHTIG: Niemals Töne in einen gesperrten (suspended) AudioContext aufstauen!
    // Sonst knallen sie erst verspätet los, wenn man auf eine Lieferzeit tippt!
    if (ctx.state === 'running') {
      renderChimeIntoContext(ctx, profileId, volScale);
      return;
    }

    ctx.resume()
      .then(() => {
        updateAudioUnlockBanner();
        if (ctx.state === 'running') {
          startAudioKeepAlive();
          renderChimeIntoContext(ctx, profileId, volScale);
        }
      })
      .catch(() => {
        updateAudioUnlockBanner();
      });
  } catch (_e) {}
}

function silenceCurrentIncomingAlarm() {
  if (adminState.incomingOrderId) {
    adminState.snoozedOrderIds.add(adminState.incomingOrderId);
  }
  stopActiveAlarmNodes();
  if (adminState.alarmInterval) {
    clearInterval(adminState.alarmInterval);
    adminState.alarmInterval = null;
  }
}

function restartAlarmIntervalIfActive() {
  if (adminState.alarmInterval) {
    clearInterval(adminState.alarmInterval);
    adminState.alarmInterval = null;
  }
  stopActiveAlarmNodes();
  syncAlarmState();
}

function isManualTestOrderRecord(order) {
  return String((order && order.payment_ref) || '') === 'PP-TEST-OK';
}

function syncAlarmState() {
  const hasUnaccepted = adminState.orders.some(
    (o) => o.status === 'new' && !adminState.snoozedOrderIds.has(o.id) && (!isManualTestOrderRecord(o) || Number(o.id) === Number(adminState.incomingOrderId))
  );
  if (hasUnaccepted && adminState.soundEnabled) {
    if (!adminState.alarmInterval) {
      playOrderChime();
      const repeatMs = Number(adminState.soundRepeatMs);
      if (repeatMs > 0) {
        adminState.alarmInterval = setInterval(() => {
          // Nur weiterspielen, wenn wirklich noch eine ungesehene Bestellung offen ist
          const stillOpen = adminState.orders.some(
            (o) => o.status === 'new' && !adminState.snoozedOrderIds.has(o.id) && (!isManualTestOrderRecord(o) || Number(o.id) === Number(adminState.incomingOrderId))
          );
          if (!stillOpen || !adminState.soundEnabled) {
            clearInterval(adminState.alarmInterval);
            adminState.alarmInterval = null;
            stopActiveAlarmNodes();
            return;
          }
          playOrderChime();
        }, Math.max(3000, repeatMs));
      }
    }
  } else {
    if (adminState.alarmInterval) {
      clearInterval(adminState.alarmInterval);
      adminState.alarmInterval = null;
    }
    stopActiveAlarmNodes();
  }
}

function toggleSoundMenu(ev) {
  if (ev) ev.stopPropagation();
  const wrap = document.getElementById('soundMenuWrap');
  if (!wrap) return;
  const willOpen = !wrap.classList.contains('open');
  wrap.classList.toggle('open', willOpen);
  if (willOpen) renderSoundMenuOptions();
}

function closeSoundMenu() {
  const wrap = document.getElementById('soundMenuWrap');
  if (wrap) wrap.classList.remove('open');
}

document.addEventListener('click', (e) => {
  const wrap = document.getElementById('soundMenuWrap');
  if (wrap && wrap.classList.contains('open') && !wrap.contains(e.target)) {
    wrap.classList.remove('open');
  }
});

function setSoundEnabled(enabled) {
  adminState.soundEnabled = !!enabled;
  localStorage.setItem('fs_admin_sound', adminState.soundEnabled ? '1' : '0');
  updateSoundButton();
  if (adminState.soundEnabled) playOrderChime(true);
  restartAlarmIntervalIfActive();
}

function selectSoundProfile(profileId) {
  adminState.soundProfile = profileId;
  localStorage.setItem('fs_admin_sound_profile', profileId);
  if (!adminState.soundEnabled) {
    adminState.soundEnabled = true;
    localStorage.setItem('fs_admin_sound', '1');
  }
  updateSoundButton();
  renderSoundMenuOptions();
  playOrderChime(true, profileId);
  restartAlarmIntervalIfActive();
}

function setSoundVolume(val) {
  const v = Math.min(100, Math.max(15, Number(val || 85)));
  adminState.soundVolume = v;
  localStorage.setItem('fs_admin_sound_volume', String(v));
  const lbl = document.getElementById('soundVolumeLabel');
  if (lbl) lbl.textContent = `${v} %`;
}

function setSoundRepeat(ms) {
  adminState.soundRepeatMs = Number(ms);
  localStorage.setItem('fs_admin_sound_repeat', String(adminState.soundRepeatMs));
  renderSoundMenuOptions();
  restartAlarmIntervalIfActive();
}

function toggleSound() {
  setSoundEnabled(!adminState.soundEnabled);
}

function renderSoundMenuOptions() {
  const listEl = document.getElementById('soundOptionsList');
  if (listEl) {
    listEl.innerHTML = SOUND_PROFILES.map((p) => {
      const active = p.id === adminState.soundProfile;
      return `
        <button type="button" class="sound-opt-btn ${active ? 'active' : ''}" onclick="selectSoundProfile('${p.id}')">
          <span class="sound-opt-main">
            <strong>${escapeHtml(p.name)}</strong>
            <small>${escapeHtml(p.desc)}</small>
          </span>
          <span class="sound-opt-play" title="Probehören">▶</span>
        </button>
      `;
    }).join('');
  }
  const chk = document.getElementById('soundEnabledChk');
  const txt = document.getElementById('soundEnabledTxt');
  if (chk) chk.checked = !!adminState.soundEnabled;
  if (txt) {
    txt.textContent = adminState.soundEnabled ? 'Ein' : 'Aus';
    txt.style.color = adminState.soundEnabled ? '#15803d' : '#6b7280';
  }
  const rng = document.getElementById('soundVolumeRange');
  const vLbl = document.getElementById('soundVolumeLabel');
  if (rng) rng.value = String(adminState.soundVolume);
  if (vLbl) vLbl.textContent = `${adminState.soundVolume} %`;

  document.querySelectorAll('#soundRepeatRow .sound-rep-btn').forEach((b) => {
    b.classList.toggle('active', Number(b.dataset.ms) === Number(adminState.soundRepeatMs));
  });
}

function updateSoundButton() {
  const btn = document.getElementById('soundToggleBtn');
  const lbl = document.getElementById('soundBtnLabel');
  const prof = getActiveSoundProfile();
  const shortName = prof.name.split(' (')[0];
  if (btn) btn.classList.toggle('muted', !adminState.soundEnabled);
  if (lbl) {
    lbl.textContent = adminState.soundEnabled
      ? `Ton: ${shortName}`
      : 'Ton: Aus';
  } else if (btn) {
    btn.textContent = adminState.soundEnabled ? `Ton: ${shortName}` : 'Ton: Aus';
  }
  renderSoundMenuOptions();
  updateAudioUnlockBanner();
}

// ============================================================
// AUTH & INIT
// ============================================================
async function initAdmin() {
  updateSoundButton();
  if (window.feuersteinDesktop && window.feuersteinDesktop.isDesktopApp) {
    const card = document.getElementById('electronConfigCard');
    if (card) card.style.display = 'block';
    const bridgeBox = document.getElementById('winorderBridgeBox');
    const browserHint = document.getElementById('winorderBridgeBrowserHint');
    if (bridgeBox) bridgeBox.style.display = 'block';
    if (browserHint) browserHint.style.display = 'none';
    try {
      const url = await window.feuersteinDesktop.getServerUrl();
      document.getElementById('desktopServerUrlInput').value = url || '';
    } catch (_e) {}
    await loadWinOrderBridgeUI();
  }

  if (adminState.token) {
    try {
      await apiFetch('/api/admin/verify');
      showAppShell();
      return;
    } catch (_e) {
      adminState.token = '';
    }
  }
  document.getElementById('loginScreen').style.display = 'flex';
  document.getElementById('appShell').style.display = 'none';
}

// ============================================================
// WINORDER LOCAL AUTO-BRIDGE (Windows PC-App -> EShop\Incoming)
// ============================================================
let winOrderBridgeCfg = { enabled: false, incomingDir: '', localWebserverUrl: '' };

async function loadWinOrderBridgeUI() {
  if (!window.feuersteinDesktop || !window.feuersteinDesktop.getWinOrderBridge) return;
  try {
    winOrderBridgeCfg = await window.feuersteinDesktop.getWinOrderBridge();
    const chk = document.getElementById('woBridgeEnabled');
    const dirEl = document.getElementById('woBridgeDir');
    const urlEl = document.getElementById('woBridgeLocalUrl');
    if (chk) chk.checked = Boolean(winOrderBridgeCfg.enabled);
    if (dirEl) dirEl.value = winOrderBridgeCfg.incomingDir || '';
    if (urlEl) urlEl.value = winOrderBridgeCfg.localWebserverUrl || '';
    if (!winOrderBridgeCfg.incomingDir) {
      await detectWinOrderFolderUI(true);
    }
  } catch (_e) {}
}

async function detectWinOrderFolderUI(silent = false) {
  if (!window.feuersteinDesktop || !window.feuersteinDesktop.detectWinOrderFolder) return;
  const res = await window.feuersteinDesktop.detectWinOrderFolder();
  const statusEl = document.getElementById('woBridgeStatus');
  if (res && res.best) {
    document.getElementById('woBridgeDir').value = res.best;
    if (statusEl) statusEl.textContent = `WinOrder-Ordner gefunden: ${res.best}`;
    if (!silent) showToast('WinOrder-Ordner automatisch gefunden');
  } else if (!silent) {
    if (statusEl) statusEl.textContent = 'Kein Standard-Ordner gefunden. Bitte manuell über „Ordner wählen...“ auswählen.';
    showToast('Bitte WinOrder-Ordner manuell wählen');
  }
}

async function pickWinOrderFolderUI() {
  if (!window.feuersteinDesktop || !window.feuersteinDesktop.pickWinOrderFolder) return;
  const res = await window.feuersteinDesktop.pickWinOrderFolder();
  if (res && !res.canceled && res.folder) {
    document.getElementById('woBridgeDir').value = res.folder;
    const statusEl = document.getElementById('woBridgeStatus');
    if (statusEl) statusEl.textContent = `Ausgewählt: ${res.folder}`;
  }
}

async function saveWinOrderBridgeUI() {
  if (!window.feuersteinDesktop || !window.feuersteinDesktop.setWinOrderBridge) return;
  const payload = {
    enabled: document.getElementById('woBridgeEnabled').checked,
    incomingDir: document.getElementById('woBridgeDir').value.trim(),
    localWebserverUrl: document.getElementById('woBridgeLocalUrl').value.trim(),
  };
  winOrderBridgeCfg = await window.feuersteinDesktop.setWinOrderBridge(payload);
  const statusEl = document.getElementById('woBridgeStatus');
  if (statusEl) {
    statusEl.textContent = winOrderBridgeCfg.enabled
      ? `Aktiv: Neue Bestellungen werden automatisch in ${winOrderBridgeCfg.incomingDir || winOrderBridgeCfg.localWebserverUrl} übergeben.`
      : 'Gespeichert (automatische Übergabe aktuell deaktiviert).';
  }
  showToast('WinOrder-Bridge gespeichert');
}

async function forwardOrderToWinOrderBridge(order, forceManual = false) {
  if (!window.feuersteinDesktop || !window.feuersteinDesktop.exportOrderToWinOrder) return false;
  if (!forceManual && !winOrderBridgeCfg.enabled) return false;
  try {
    const res = await fetch(
      `/api/admin/orders/${order.id}/winorder.xml?token=${encodeURIComponent(adminState.token)}`
    );
    if (!res.ok) return false;
    const xmlContent = await res.text();
    const out = await window.feuersteinDesktop.exportOrderToWinOrder({
      orderNumber: order.order_number,
      xmlContent,
      incomingDir: (document.getElementById('woBridgeDir') && document.getElementById('woBridgeDir').value.trim()) || winOrderBridgeCfg.incomingDir,
      localWebserverUrl: (document.getElementById('woBridgeLocalUrl') && document.getElementById('woBridgeLocalUrl').value.trim()) || winOrderBridgeCfg.localWebserverUrl,
    });
    if (out && out.ok) {
      showToast(`Bestellung #${order.order_number} an WinOrder übergeben`);
      const statusEl = document.getElementById('woBridgeStatus');
      if (statusEl) statusEl.textContent = `Erfolgreich übergeben: ${out.details}`;
      return true;
    } else if (forceManual && out && out.error) {
      showToast(out.error);
    }
  } catch (_e) {}
  return false;
}

async function testWinOrderBridgeUI() {
  if (!window.feuersteinDesktop || !window.feuersteinDesktop.exportOrderToWinOrder) return;
  const sampleXml = `<?xml version="1.0" encoding="UTF-8"?>
<WinOrder>
  <OrderList>
    <CreateDateTime>${new Date().toISOString()}</CreateDateTime>
    <Order>
      <OrderID>TEST-${Date.now().toString().slice(-4)}</OrderID>
      <Customer>
        <CustomerNo>13767</CustomerNo>
        <DeliveryAddress>
          <FirstName>Peggy</FirstName>
          <LastName>Bartsch (WinOrder Test)</LastName>
          <Street>Rosenblumweg</Street>
          <HouseNo>88</HouseNo>
          <AddAddress>Etage: 1</AddAddress>
          <Zip>28279</Zip>
          <City>Bremen</City>
          <Country>Deutschland</Country>
          <PhoneNo>0421 015563070421</PhoneNo>
        </DeliveryAddress>
      </Customer>
      <StoreData>
        <StoreID>1</StoreID>
        <StoreName>Pizzeria Feuerstein</StoreName>
      </StoreData>
      <AddInfo>
        <CurrencyStr>€</CurrencyStr>
        <DeliverLumpSum>1.00</DeliverLumpSum>
        <DeliverType>Lieferung</DeliverType>
        <PaymentType>Online bezahlt</PaymentType>
        <Total>17.50</Total>
      </AddInfo>
      <ArticleList>
        <Article>
          <ArticleNo>29</ArticleNo>
          <ArticleName>Pizza Feuerstein (scharf)</ArticleName>
          <ArticleSize>Groß, Ø 32cm</ArticleSize>
          <Count>1</Count>
          <Price>16.50</Price>
          <Tax>7</Tax>
        </Article>
      </ArticleList>
    </Order>
  </OrderList>
</WinOrder>`;
  const out = await window.feuersteinDesktop.exportOrderToWinOrder({
    orderNumber: 'WINORDER-TEST',
    xmlContent: sampleXml,
    incomingDir: document.getElementById('woBridgeDir').value.trim(),
    localWebserverUrl: document.getElementById('woBridgeLocalUrl').value.trim(),
  });
  const statusEl = document.getElementById('woBridgeStatus');
  if (out && out.ok) {
    if (statusEl) statusEl.textContent = `Test erfolgreich! ${out.details} – WinOrder sollte die Bestellung jetzt anzeigen.`;
    showToast('Testbestellung an WinOrder gesendet');
  } else {
    if (statusEl) statusEl.textContent = (out && out.error) || 'Fehler beim Senden.';
    showToast((out && out.error) || 'Fehler');
  }
}

let pending2faChallengeId = '';

function cancelAdmin2faStep() {
  pending2faChallengeId = '';
  const stepPw = document.getElementById('loginStepPassword');
  const step2fa = document.getElementById('loginStep2fa');
  const codeEl = document.getElementById('login2faCode');
  const btn = document.getElementById('loginSubmitBtn');
  const errEl = document.getElementById('loginError');
  if (stepPw) stepPw.style.display = 'block';
  if (step2fa) step2fa.style.display = 'none';
  if (codeEl) codeEl.value = '';
  if (btn) btn.textContent = 'Anmelden';
  if (errEl) errEl.textContent = '';
}

async function resendAdmin2faCode() {
  pending2faChallengeId = '';
  const fakeEvent = { preventDefault() {} };
  await handleLogin(fakeEvent);
}

async function handleLogin(e) {
  e.preventDefault();
  const pw = document.getElementById('loginPassword').value;
  const errEl = document.getElementById('loginError');
  const btn = document.getElementById('loginSubmitBtn');
  errEl.textContent = '';

  try {
    if (pending2faChallengeId) {
      const code = String((document.getElementById('login2faCode') && document.getElementById('login2faCode').value) || '').trim();
      if (!/^\d{6}$/.test(code)) {
        throw new Error('Bitte geben Sie den 6-stelligen Bestätigungscode aus Ihrer E-Mail ein.');
      }
      if (btn) btn.textContent = 'Code wird geprüft...';
      const res = await fetch('/api/admin/login/verify-2fa', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ challenge_id: pending2faChallengeId, code }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '2FA-Code ungültig.');
      cancelAdmin2faStep();
      adminState.token = data.token;
      localStorage.setItem('fs_admin_token', data.token);
      showAppShell();
      return;
    }

    if (btn) btn.textContent = 'Wird geprüft...';
    const res = await fetch('/api/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: pw }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Login fehlgeschlagen.');

    if (data.requires_2fa && data.challenge_id) {
      pending2faChallengeId = data.challenge_id;
      const stepPw = document.getElementById('loginStepPassword');
      const step2fa = document.getElementById('loginStep2fa');
      const maskEl = document.getElementById('login2faEmailMask');
      const codeEl = document.getElementById('login2faCode');
      if (stepPw) stepPw.style.display = 'none';
      if (step2fa) step2fa.style.display = 'block';
      if (maskEl) maskEl.textContent = data.masked_email || 'Ihre Sicherheits-E-Mail';
      if (codeEl) {
        codeEl.value = '';
        setTimeout(() => codeEl.focus(), 50);
      }
      if (btn) btn.textContent = 'Code bestätigen & anmelden';
      return;
    }

    adminState.token = data.token;
    localStorage.setItem('fs_admin_token', data.token);
    showAppShell();
  } catch (err) {
    errEl.textContent = err.message;
    if (btn) btn.textContent = pending2faChallengeId ? 'Code bestätigen & anmelden' : 'Anmelden';
  }
}

function downloadAdminZip(kind) {
  if (!adminState.token) {
    showToast('Bitte zuerst im Admin-Bereich anmelden.');
    return;
  }
  const url = `${adminState.apiBase}/api/download/${encodeURIComponent(kind)}?token=${encodeURIComponent(adminState.token)}`;
  window.location.href = url;
}

function logout(silent = false) {
  const prevToken = adminState.token;
  if (prevToken) {
    fetch(`${adminState.apiBase}/api/admin/logout`, {
      method: 'POST',
      headers: { 'x-admin-token': prevToken },
    }).catch(() => {});
  }
  adminState.token = '';
  localStorage.removeItem('fs_admin_token');
  if (adminState.sse) {
    adminState.sse.close();
    adminState.sse = null;
  }
  if (adminState.alarmInterval) {
    clearInterval(adminState.alarmInterval);
    adminState.alarmInterval = null;
  }
  stopActiveAlarmNodes();
  adminState.incomingOrderId = null;
  if (adminState.ordersPollTimer) {
    clearInterval(adminState.ordersPollTimer);
    adminState.ordersPollTimer = null;
  }
  document.getElementById('incomingOrderOverlay').classList.remove('open');
  document.getElementById('appShell').style.display = 'none';
  document.getElementById('loginScreen').style.display = 'flex';
  updateAudioUnlockBanner();
  if (!silent) showToast('Abgemeldet');
}

async function showAppShell() {
  document.getElementById('loginScreen').style.display = 'none';
  document.getElementById('appShell').style.display = 'grid';
  ensureAudioUnlocked(false);
  await Promise.all([
    loadSettings(),
    loadOrders(),
    loadAdminMenu(),
    loadDeliveryZones(),
    loadStats(),
    loadAdminReviews(),
  ]);
  connectSse();
  checkAndOpenIncomingPopup();
  updateAudioUnlockBanner();

  // Sicherheits-Backup-Poll alle 12s, falls WLAN/SSE kurz aussetzt -> Alarm klingelt sofort!
  if (adminState.ordersPollTimer) clearInterval(adminState.ordersPollTimer);
  adminState.ordersPollTimer = setInterval(async () => {
    if (!adminState.token) return;
    try {
      const prevIds = new Set(adminState.orders.map((o) => o.id));
      const data = await apiFetch('/api/admin/orders');
      const fresh = data.orders || [];
      const brandNew = fresh.find((o) => o.status === 'new' && !prevIds.has(o.id));
      adminState.orders = fresh;
      renderOrders();
      renderHistory();
      if (brandNew) {
        adminState.snoozedOrderIds.delete(brandNew.id);
        checkAndOpenIncomingPopup(brandNew.id);
      }
    } catch (_e) {}
  }, 12000);
}

// ============================================================
// REAL-TIME SSE STREAM
// ============================================================
function connectSse() {
  if (adminState.sse) adminState.sse.close();
  const es = new EventSource(`/api/admin/stream?token=${encodeURIComponent(adminState.token)}`);
  const dot = document.getElementById('connDot');
  const txt = document.getElementById('connText');

  es.addEventListener('connected', () => {
    dot.classList.remove('offline');
    txt.textContent = 'Verbunden';
  });

  es.addEventListener('new_order', (ev) => {
    try {
      const order = JSON.parse(ev.data);
      const exists = adminState.orders.some((o) => o.id === order.id);
      if (!exists) {
        adminState.orders.unshift(order);
      }
      adminState.snoozedOrderIds.delete(order.id);
      renderOrders();
      renderHistory();
      loadStats();
      checkAndOpenIncomingPopup(order.id);
      // Sofortiger Alarm-Start bei Bestelleingang (auch wenn zuvor schon eine andere Bestellung offen war)
      restartAlarmIntervalIfActive();
      if (window.feuersteinDesktop && window.feuersteinDesktop.notifyNewOrder) {
        window.feuersteinDesktop.notifyNewOrder(order);
      }
      // Automatic WinOrder EShop\Incoming Bridge when running on WinOrder PC!
      forwardOrderToWinOrderBridge(order, false);
    } catch (_e) {}
  });

  es.addEventListener('order_updated', (ev) => {
    try {
      const updated = JSON.parse(ev.data);
      const idx = adminState.orders.findIndex((o) => o.id === updated.id);
      if (idx >= 0) adminState.orders[idx] = updated;
      else adminState.orders.unshift(updated);
      renderOrders();
      renderHistory();
      loadStats();
      if (adminState.incomingOrderId === updated.id && updated.status !== 'new') {
        checkAndOpenIncomingPopup();
      }
      syncAlarmState();
    } catch (_e) {}
  });

  es.addEventListener('order_deleted', (ev) => {
    try {
      const { id } = JSON.parse(ev.data);
      adminState.orders = adminState.orders.filter((o) => o.id !== id);
      renderOrders();
      renderHistory();
      if (adminState.incomingOrderId === id) {
        checkAndOpenIncomingPopup();
      }
      syncAlarmState();
    } catch (_e) {}
  });

  es.addEventListener('orders_deleted', () => {
    adminState.orders = [];
    renderOrders();
    renderHistory();
    loadStats();
    if (adminState.incomingOrderId) checkAndOpenIncomingPopup();
    syncAlarmState();
  });

  es.onerror = () => {
    dot.classList.add('offline');
    txt.textContent = 'Verbindung getrennt...';
  };

  adminState.sse = es;
}

// ============================================================
// NAVIGATION TABS
// ============================================================
const TAB_META = {
  orders: {
    title: 'Tagesbetrieb',
    sub: 'Live-Bestellungen öffnen automatisch im Vordergrund mit Zeitwahl bis 90 Min.',
  },
  payments: {
    title: 'Zahlungen',
    sub: 'Alle 7 Zahlungsarten (Bar, EC, PayPal, Apple Pay, Klarna Sofort, Visa/Mastercard, Stripe) steuern',
  },
  menu: {
    title: 'Speisekarte',
    sub: 'Kategorien, Gerichte, Größen, Preise, Rabatte, Saucen und Brot-Optionen live verwalten',
  },
  stats: {
    title: 'Auswertung',
    sub: 'Tagesumsatz, Gesamtauswertung und meistbestellte Gerichte',
  },
  delivery: {
    title: 'Lieferung',
    sub: 'Nur hier hinterlegte Postleitzahlen und 1.633 Bremer Straßen können online bestellen',
  },
  desktop: {
    title: 'Kassen App',
    sub: 'Windows-Kassenterminal, Handy-App, WinOrder-Anbindung & Komplettpaket-Download',
  },
  settings: {
    title: 'Laden Konfiguration',
    sub: 'Restaurantdaten, Öffnungszeiten, SMS/E-Mail, Treuekarte, Bewertungen und Sicherheit',
  },
  stamps: {
    title: 'Tagesbetrieb · Treuekarte & Tresen',
    sub: 'Kunden-Stempel buchen, Gratis-Gerichte (z. B. Baguette) speichern & direkt von der Rechnung abziehen',
  },
  history: {
    title: 'Tagesbetrieb · Auftrags-Archiv',
    sub: 'Alle eingegangenen Bestellungen, 80mm-Rechnungen und CSV-Export',
  },
};

function toggleMobileDrawer(open) {
  const sidebar = document.getElementById('adminSidebar');
  const backdrop = document.getElementById('mobileNavBackdrop');
  if (sidebar) sidebar.classList.toggle('mobile-open', open);
  if (backdrop) backdrop.classList.toggle('open', open);
}

function switchTab(tab) {
  adminState.activeTab = tab;
  toggleMobileDrawer(false);
  const sidebarTab = (tab === 'stamps' || tab === 'history') ? 'orders' : tab;
  document.querySelectorAll('.nav-item').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === sidebarTab);
  });
  document.querySelectorAll('.mob-tab[data-tab]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === sidebarTab);
  });
  document.querySelectorAll('.tab-panel').forEach((panel) => {
    panel.classList.toggle('active', panel.id === `tab-${tab}`);
  });
  const opsNav = document.getElementById('opsSubnav');
  if (opsNav) {
    const isOps = tab === 'orders' || tab === 'stamps' || tab === 'history';
    opsNav.style.display = isOps ? 'flex' : 'none';
    opsNav.querySelectorAll('.ops-sub-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.sub === tab);
    });
  }
  const meta = TAB_META[tab] || TAB_META.orders;
  document.getElementById('topbarTitle').textContent = meta.title;
  document.getElementById('topbarSub').textContent = meta.sub;
  window.scrollTo({ top: 0, behavior: 'instant' });
  if (tab === 'stats') {
    switchStatsSection(adminState.statsChart.section || 'charts');
    loadStats();
  }
  if (tab === 'history') {
    switchAccountingSection(adminState.accounting.section || 'umsatz');
    initAccountingCenterIfNeeded();
  }
  if (tab === 'stamps') loadPosStampCustomers();
  if (tab === 'delivery') loadDeliveryZones();
  if (tab === 'payments') loadSettings();
  if (tab === 'menu') {
    switchMenuSubTab(adminState.menuSubTab || 'catalog');
  }
  if (tab === 'settings') {
    switchSettingsSubTab(adminState.settingsSubTab || 'general');
    loadDeliveryZones();
    loadAdminCustomers();
    loadAdminReviews();
    populateStampRewardDropdowns();
  }
}

// PWA Mobile App Install Prompt (Android Chrome / Edge)
let deferredPwaPrompt = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredPwaPrompt = e;
  const btn = document.getElementById('pwaInstallBtn');
  if (btn) btn.style.display = 'inline-flex';
});

async function installPwaApp() {
  if (!deferredPwaPrompt) return;
  deferredPwaPrompt.prompt();
  await deferredPwaPrompt.userChoice;
  deferredPwaPrompt = null;
  const btn = document.getElementById('pwaInstallBtn');
  if (btn) btn.style.display = 'none';
}

// Dauerhafter Web-Audio-Unlock (OHNE once:true!), damit iOS/Android/Chrome den Alarm niemals wieder einschlafen lassen
['pointerdown', 'touchstart', 'click', 'keydown'].forEach((evt) => {
  document.addEventListener(
    evt,
    () => {
      if (!adminState.audioCtx || adminState.audioCtx.state !== 'running') {
        ensureAudioUnlocked(true);
      }
    },
    { passive: true }
  );
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    updateAudioUnlockBanner();
  }
});

// ============================================================
// FEUERSTEIN FRONT INCOMING ORDER POPUP (UP TO 90 MIN)
// ============================================================
function checkAndOpenIncomingPopup(preferredId = null) {
  const pending = adminState.orders.filter(
    (o) => o.status === 'new' && !adminState.snoozedOrderIds.has(o.id) && (!isManualTestOrderRecord(o) || (preferredId && Number(o.id) === Number(preferredId)))
  );
  const overlay = document.getElementById('incomingOrderOverlay');
  if (pending.length === 0) {
    adminState.incomingOrderId = null;
    overlay.classList.remove('open');
    syncAlarmState();
    return;
  }

  let target = null;
  if (preferredId) {
    target = pending.find((o) => o.id === preferredId);
  }
  if (!target && adminState.incomingOrderId) {
    target = pending.find((o) => o.id === adminState.incomingOrderId);
  }
  if (!target) target = pending[0];

  adminState.incomingOrderId = target.id;
  adminState.incomingMinutes = Math.min(
    90,
    Math.max(15, Number(target.estimated_minutes || (target.order_type === 'pickup' ? 20 : 40)))
  );
  renderIncomingPopup(target, pending.length);
  overlay.classList.add('open');
  syncAlarmState();
}

function openIncomingPopupForOrder(orderId) {
  adminState.snoozedOrderIds.delete(orderId);
  checkAndOpenIncomingPopup(orderId);
}

function renderIncomingPopup(order, pendingCount) {
  const isDelivery = order.order_type !== 'pickup';
  document.getElementById('incTitle').textContent = `NEUE BESTELLUNG #${order.order_number}`;
  document.getElementById('incSub').textContent = `${isDelivery ? 'Lieferung' : 'Selbstabholung'} · ${getPaymentBadgeText(order)} · Eingegangen ${formatTimeDE(order.created_at)} Uhr`;
  document.getElementById('incQueueBadge').textContent =
    pendingCount > 1 ? `${pendingCount} offene Bestellungen` : '1 offen';

  const addrLine = isDelivery
    ? `${escapeHtml(order.street)}, ${escapeHtml(order.zip_code)} ${escapeHtml(order.city || 'Bremen')}`
    : 'Selbstabholung im Restaurant';

  document.getElementById('incCustomerBox').innerHTML = `
    <div style="font-size:15px;font-weight:600;color:#111827;">${escapeHtml(order.customer_name)}</div>
    <div style="font-size:13.5px;color:#374151;margin-top:3px;">${addrLine}</div>
    ${order.floor_bell ? `<div style="font-size:12.5px;color:#4b5563;">Etage: ${escapeHtml(order.floor_bell)}</div>` : ''}
    <div style="font-size:13px;margin-top:4px;">Tel.: <a href="tel:${escapeHtml(order.customer_phone)}" style="color:#c8102e;font-weight:500;">${escapeHtml(order.customer_phone)}</a></div>
    ${order.notes ? `<div style="margin-top:6px;padding:6px 8px;background:#fffbeb;border:1px solid #fde68a;border-radius:6px;font-size:12.5px;color:#92400e;">Hinweis: ${escapeHtml(order.notes)}</div>` : ''}
  `;

  document.getElementById('incItemsBox').innerHTML = `
    ${(order.items || [])
      .map(
        (it) => `
      <div style="display:flex;justify-content:space-between;padding:5px 0;border-bottom:1px solid #eceef2;font-size:13px;">
        <div>
          <strong style="font-weight:600;">${it.quantity}x ${escapeHtml(it.item_name)}</strong>
          ${it.variant_label ? `<span style="color:#6b7280;"> (${escapeHtml(it.variant_label)})</span>` : ''}
          ${it.extras && it.extras.length ? `<div style="font-size:12px;color:#4b5563;">${it.extras.map((e) => `<div>${e.is_extra === false ? '' : '+ '}${escapeHtml(e.name)}</div>`).join('')}</div>` : ''}
          ${it.item_note ? `<div style="font-size:12px;color:#b45309;">Hinweis: ${escapeHtml(it.item_note)}</div>` : ''}
        </div>
        <span style="white-space:nowrap;font-weight:500;">${fmtPrice(it.line_total)}</span>
      </div>
    `
      )
      .join('')}
    ${order.delivery_fee > 0 ? `<div style="display:flex;justify-content:space-between;padding-top:6px;font-size:12.5px;color:#6b7280;"><span>Lieferpauschale</span><span>${fmtPrice(order.delivery_fee)}</span></div>` : ''}
    <div style="display:flex;justify-content:space-between;padding-top:8px;margin-top:6px;border-top:1px solid #d1d5db;font-size:15px;font-weight:600;">
      <span>Gesamt (${getPaymentLabelReceipt(order)})</span>
      <span style="color:#c8102e;">${fmtPrice(order.total)}</span>
    </div>
  `;

  // Time buttons (15 to 90 minutes)
  renderIncomingTimeSelection(isDelivery);

  // Google Maps Preview inside popup for delivery orders
  const mapSec = document.getElementById('incMapSection');
  if (isDelivery && order.street) {
    mapSec.style.display = 'block';
    document.getElementById('incGoogleMapsLink').href = buildGoogleMapsRouteUrl(order);
    document.getElementById('incMapFrame').src = buildGoogleMapsEmbedUrl(order);
  } else {
    mapSec.style.display = 'none';
    document.getElementById('incMapFrame').src = 'about:blank';
  }
}

function renderIncomingTimeSelection(isDelivery = true) {
  const mins = adminState.incomingMinutes;
  const grid = document.getElementById('incTimeGrid');
  grid.innerHTML = TIME_PRESETS.map(
    (m) => `
    <button type="button" class="time-btn ${mins === m ? 'selected' : ''}" onclick="selectIncomingMinutes(${m})">
      ${m} Min.
    </button>
  `
  ).join('');

  document.getElementById('incMinutesDisplay').textContent = `${mins} Minuten`;
  document.getElementById('incPromisedLabel').textContent = isDelivery
    ? 'Zugesagte Lieferzeit'
    : 'Zugesagte Abholzeit';
  document.getElementById('incPromisedClock').textContent = `${calcClockFromMinutes(mins)} Uhr`;
}

function selectIncomingMinutes(mins) {
  // Sobald der Chef auf eine Zeit tippt, hat er die Bestellung gesehen -> laufenden Alarm sofort stummschalten!
  silenceCurrentIncomingAlarm();
  adminState.incomingMinutes = Math.max(5, Math.min(90, Number(mins)));
  const order = adminState.orders.find((o) => o.id === adminState.incomingOrderId);
  renderIncomingTimeSelection(!order || order.order_type !== 'pickup');
}

function adjustIncomingMinutes(delta) {
  selectIncomingMinutes(adminState.incomingMinutes + delta);
}

function snoozeIncomingPopup() {
  if (adminState.incomingOrderId) {
    adminState.snoozedOrderIds.add(adminState.incomingOrderId);
  }
  checkAndOpenIncomingPopup();
}

async function acceptIncomingOrder(andPrint = true) {
  const id = adminState.incomingOrderId;
  if (!id) return;
  try {
    const data = await apiFetch(`/api/admin/orders/${id}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        status: 'accepted',
        estimated_minutes: adminState.incomingMinutes,
      }),
    });
    const updated = data.order;
    const idx = adminState.orders.findIndex((o) => o.id === updated.id);
    if (idx >= 0) adminState.orders[idx] = updated;
    renderOrders();
    renderHistory();
    showToast(`Bestellung #${updated.order_number} angenommen (${updated.promised_time} Uhr)`);
    checkAndOpenIncomingPopup();
    if (andPrint) {
      printOrderReceiptDirect(updated);
    }
  } catch (err) {
    showToast(err.message);
  }
}

async function rejectIncomingOrder() {
  const id = adminState.incomingOrderId;
  if (!id) return;
  if (!confirm('Diese Bestellung wirklich ablehnen / stornieren?')) return;
  await updateOrderStatus(id, 'cancelled');
  checkAndOpenIncomingPopup();
}

// ============================================================
// EXACT 80mm THERMAL RECEIPT (1:1 PHOTO MATCH)
// ============================================================
function computeOrderVat(order) {
  let gross19 = 0;
  let gross7 = 0;

  (order.items || []).forEach((it) => {
    const line = Number(it.line_total || 0);
    if (Number(it.tax_rate) === 19) {
      gross19 += line;
    } else {
      gross7 += line;
    }
  });
  const discountAmount = Number(order.discount_amount || 0) + Number(order.stamp_reward_discount || 0);
  const itemsGross = gross19 + gross7;
  if (discountAmount > 0 && itemsGross > 0) {
    const ratio = Math.max(0, (itemsGross - discountAmount) / itemsGross);
    gross19 *= ratio;
    gross7 *= ratio;
  }
  if (Number(order.delivery_fee || 0) > 0) {
    gross7 += Number(order.delivery_fee);
  }

  const tax19 = gross19 > 0 ? gross19 - gross19 / 1.19 : 0;
  const tax7 = gross7 > 0 ? gross7 - gross7 / 1.07 : 0;

  return {
    gross19: Number(gross19.toFixed(2)),
    tax19: Number(tax19.toFixed(2)),
    gross7: Number(gross7.toFixed(2)),
    tax7: Number(tax7.toFixed(2)),
  };
}

function buildReceiptHtml(order) {
  const s = adminState.settings || {};
  const restName = s.restaurant_name || 'Pizzeria Feuerstein';
  const restStreet = s.street || 'Donnerstedterweg 2A';
  const restZipCity = s.zip_city || '28277 Bremen';
  const restPhone = (s.phone || '0421 82878735').replace(/-/g, ' ');
  const taxNumber = s.tax_number || '6025116451';

  const isDelivery = order.order_type !== 'pickup';
  const promised =
    order.promised_time || calcClockFromMinutes(order.estimated_minutes || 40, order.created_at);
  const reNr = order.re_number || 11156 + Number(order.id || 1);
  const anNr = order.an_number || Number(order.id || 1);
  const custNo = order.customer_no || 13767 + Number(order.id || 1);

  const dateShort = formatDateShortDE(order.accepted_at || order.created_at);
  const timePrinted = formatTimeDE(order.accepted_at || order.created_at);
  const timeOrdered = formatTimeDE(order.created_at);

  const vat = computeOrderVat(order);

  const itemsRows = (order.items || [])
    .map((it) => {
      const taxCode = Number(it.tax_rate) === 19 ? 'A' : 'B';
      const codePrefix = it.item_code ? `(${escapeHtml(it.item_code)}) ` : '';
      const variantRow = it.variant_label
        ? `<tr><td></td><td colspan="3" style="font-size:11.5px;">(${escapeHtml(it.variant_label)})</td></tr>`
        : '';
      const extrasRows = (it.extras || [])
        .map(
          (ex) => `
          <tr class="receipt-extra-row">
            <td></td>
            <td colspan="2" style="padding-left:10px;">${ex.is_extra === false ? '' : '+ &nbsp;&nbsp; '}${escapeHtml(ex.name)}</td>
            <td class="col-tax"></td>
          </tr>`
        )
        .join('');
      const noteRow = it.item_note
        ? `<tr><td></td><td colspan="3" style="font-size:11px;padding-left:10px;">Hinweis: ${escapeHtml(it.item_note)}</td></tr>`
        : '';

      return `
        <tr>
          <td class="col-qty">${it.quantity}</td>
          <td class="col-name">${codePrefix}${escapeHtml(it.item_name)}</td>
          <td class="col-price">${fmtPrice(it.line_total)}</td>
          <td class="col-tax">${taxCode}</td>
        </tr>
        ${variantRow}
        ${extrasRows}
        ${noteRow}
      `;
    })
    .join('');

  const deliveryFeeRow =
    isDelivery && Number(order.delivery_fee || 0) > 0
      ? `
      <tr>
        <td class="col-qty"></td>
        <td class="col-name">Lieferpauschale</td>
        <td class="col-price">${fmtPrice(order.delivery_fee)}</td>
        <td class="col-tax">B</td>
      </tr>`
      : '';

  const discountRow =
    Number(order.discount_amount || 0) > 0
      ? `
      <tr>
        <td class="col-qty"></td>
        <td class="col-name">${isDelivery ? 'Lieferrabatt' : 'Abholrabatt'} (${Number(order.discount_percent || 0)}%)</td>
        <td class="col-price">-${fmtPrice(order.discount_amount)}</td>
        <td class="col-tax">B</td>
      </tr>`
      : '';

  const stampRewardRow =
    Number(order.stamp_reward_discount || 0) > 0
      ? `
      <tr>
        <td class="col-qty"></td>
        <td class="col-name"><strong>Stempelkarte: ${escapeHtml(order.stamp_reward_label || 'Gratis-Prämie')}</strong></td>
        <td class="col-price"><strong>-${fmtPrice(order.stamp_reward_discount)}</strong></td>
        <td class="col-tax">B</td>
      </tr>`
      : '';

  return `
    <div class="receipt-paper">
      <div class="receipt-logo-wrap">
        <img src="${escapeHtml((s.logo_url && s.logo_url.trim()) || '/images/feuerstein-logo.png')}" alt="${escapeHtml(restName)}" />
      </div>
      <div class="receipt-title-main">${escapeHtml(restName)}</div>
      <hr class="receipt-rule" />
      <div class="receipt-center">
        <div>${escapeHtml(restStreet)} &nbsp; ${escapeHtml(restZipCity)}</div>
        <div>Telefon ${escapeHtml(restPhone)}</div>
      </div>

      <div class="receipt-customer">
        <div>${escapeHtml(order.customer_name)}</div>
        ${
          isDelivery
            ? `<div>${escapeHtml(order.street)}</div>
               <div>${escapeHtml(order.zip_code)} ${escapeHtml(order.city || 'Bremen')}</div>`
            : `<div>Selbstabholung</div>`
        }
        <div style="margin-top:8px;">Tel ${escapeHtml(order.customer_phone)}</div>
        <div class="receipt-kv-left">
          <span>Kunden-Nr.</span>
          <span>${escapeHtml(String(custNo))}</span>
        </div>
      </div>

      <hr class="receipt-rule" />

      <div class="receipt-promised">
        ${isDelivery ? 'Zugesagte Lieferzeit' : 'Zugesagte Abholzeit'}: ${escapeHtml(promised)} Uhr
      </div>
      <div class="receipt-kv-left">
        <span><strong>RE / AN-Nr.:</strong></span>
        <span><strong>${escapeHtml(String(reNr))} / ${escapeHtml(String(anNr))}</strong></span>
      </div>
      <div class="receipt-kv-left">
        <span>Datum:</span>
        <span>${escapeHtml(dateShort)} &nbsp;&nbsp;&nbsp; ${escapeHtml(timePrinted)} Uhr</span>
      </div>

      <div class="receipt-section-head">RECHNUNG</div>
      <div class="receipt-order-meta">
        <div><strong>Online Bestellung von ${escapeHtml(timeOrdered)}</strong></div>
        ${order.floor_bell ? `<div><strong>Etage: ${escapeHtml(order.floor_bell)}</strong></div>` : ''}
        <div><strong>Deine Bestellnummer: ${escapeHtml(order.order_number)}</strong></div>
        ${order.notes ? `<div style="margin-top:2px;">Hinweis: ${escapeHtml(order.notes)}</div>` : ''}
      </div>

      <table class="receipt-items-table">
        <tbody>
          ${itemsRows}
          ${discountRow}
          ${stampRewardRow}
          ${deliveryFeeRow}
        </tbody>
      </table>

      <hr class="receipt-rule" />

      <div class="receipt-total-row">
        <span>Rechnungsbetrag</span>
        <span>${fmtPrice(order.total)}</span>
      </div>

      <table class="receipt-vat-table">
        <tbody>
          ${
            vat.gross19 > 0
              ? `<tr>
                  <td>19% MwSt. (A)</td>
                  <td>${fmtPrice(vat.gross19)}</td>
                  <td>${fmtPrice(vat.tax19)}</td>
                </tr>`
              : ''
          }
          ${
            vat.gross7 > 0
              ? `<tr>
                  <td>7% MwSt. (B)</td>
                  <td>${fmtPrice(vat.gross7)}</td>
                  <td>${fmtPrice(vat.tax7)}</td>
                </tr>`
              : ''
          }
        </tbody>
      </table>

      <div class="receipt-payment-line">
        Zahlungsart: ${escapeHtml(getPaymentLabelReceipt(order))}
      </div>

      <hr class="receipt-rule" />

      <div class="receipt-tax-line">
        <span>Steuernummer</span>
        <span>${escapeHtml(taxNumber)}</span>
      </div>

      <div class="receipt-footer-msg">
        ${escapeHtml(restName)} wünscht Ihnen einen<br />
        guten Appetit.
      </div>
    </div>
  `;
}

function openReceiptPreview(orderId) {
  const order = adminState.orders.find((o) => o.id === orderId);
  if (!order) return;
  adminState.activeReceiptOrder = order;
  const html = buildReceiptHtml(order);
  document.getElementById('receiptPreviewBody').innerHTML = html;
  document.getElementById('receiptPrintArea').innerHTML = html;
  document.getElementById('receiptPreviewBackdrop').classList.add('open');
}

function printOrderReceiptDirect(order) {
  adminState.activeReceiptOrder = order;
  document.getElementById('receiptPrintArea').innerHTML = buildReceiptHtml(order);
  triggerReceiptPrint();
}

function triggerReceiptPrint() {
  if (window.feuersteinDesktop && window.feuersteinDesktop.printReceipt) {
    window.feuersteinDesktop.printReceipt();
  } else {
    window.print();
  }
}

// ============================================================
// GOOGLE MAPS NAVIGATION MODAL
// ============================================================
function openMapModal(orderId) {
  const order = adminState.orders.find((o) => o.id === orderId);
  if (!order) return;
  const dest = getFullDestinationAddress(order);
  document.getElementById('mapModalTitle').textContent = `Navigation – #${order.order_number}`;
  document.getElementById('mapModalAddress').textContent = `${order.customer_name} · ${dest}${order.floor_bell ? ` (Etage: ${order.floor_bell})` : ''}`;
  document.getElementById('mapModalFrame').src = buildGoogleMapsEmbedUrl(order);
  document.getElementById('mapModalRouteLink').href = buildGoogleMapsRouteUrl(order);
  document.getElementById('mapPreviewBackdrop').classList.add('open');
}

// ============================================================
// LIVE ORDERS & HISTORY
// ============================================================
async function loadOrders() {
  const data = await apiFetch('/api/admin/orders');
  adminState.orders = data.orders || [];
  renderOrders();
  renderHistory();
  syncAlarmState();
}

function setOrderFilter(filter) {
  adminState.orderFilter = filter;
  document.querySelectorAll('#orderFilterTabs .filter-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.filter === filter);
  });
  renderOrders();
}

function renderOrders() {
  const orders = adminState.orders;
  const newCount = orders.filter((o) => o.status === 'new').length;
  const activeCount = orders.filter((o) => !['completed', 'cancelled'].includes(o.status)).length;
  const todayPrefix = new Date().toISOString().slice(0, 10);
  const todayOrders = orders.filter(
    (o) => (o.created_at || '').startsWith(todayPrefix) && o.status !== 'cancelled'
  );
  const todayRev = todayOrders.reduce((acc, o) => acc + Number(o.total || 0), 0);

  const badge = document.getElementById('navNewOrdersBadge');
  badge.style.display = newCount > 0 ? 'inline-block' : 'none';
  badge.textContent = String(newCount);

  const mobBadge = document.getElementById('mobNewOrdersBadge');
  if (mobBadge) {
    mobBadge.style.display = newCount > 0 ? 'inline-block' : 'none';
    mobBadge.textContent = String(newCount);
  }

  document.getElementById('liveStatsRow').innerHTML = `
    <div class="stat-card ${newCount > 0 ? 'alert' : ''}">
      <small>Neue offene Bestellungen</small>
      <strong>${newCount}</strong>
    </div>
    <div class="stat-card">
      <small>Aktive Bestellungen</small>
      <strong>${activeCount}</strong>
    </div>
    <div class="stat-card">
      <small>Bestellungen heute</small>
      <strong>${todayOrders.length}</strong>
    </div>
    <div class="stat-card">
      <small>Tagesumsatz</small>
      <strong>${fmtPrice(todayRev)}</strong>
    </div>
  `;

  let filtered = orders;
  if (adminState.orderFilter === 'active') {
    filtered = orders.filter((o) => !['completed', 'cancelled'].includes(o.status));
  } else if (adminState.orderFilter === 'accepted') {
    filtered = orders.filter((o) => o.status === 'accepted' || o.status === 'preparing');
  } else if (adminState.orderFilter !== 'all') {
    filtered = orders.filter((o) => o.status === adminState.orderFilter);
  }

  const grid = document.getElementById('ordersGrid');
  if (filtered.length === 0) {
    grid.innerHTML = `<div class="card" style="grid-column:1/-1;text-align:center;color:#6b7280;padding:36px;">Keine Bestellungen in dieser Ansicht.</div>`;
    return;
  }

  grid.innerHTML = filtered
    .map((o) => {
      const isDelivery = o.order_type !== 'pickup';
      const promisedStr = o.promised_time
        ? `${isDelivery ? 'Zugesagt' : 'Abholzeit'}: ${escapeHtml(o.promised_time)} Uhr (${o.estimated_minutes} Min.)`
        : `ca. ${o.estimated_minutes} Min.`;

      return `
      <div class="order-card status-${escapeHtml(o.status)}">
        <div class="order-head">
          <div>
            <div class="order-no">#${escapeHtml(o.order_number)} · ${isDelivery ? 'Lieferung' : 'Abholung'}</div>
            <div class="order-meta">${formatDateTimeDE(o.created_at)} Uhr · ${promisedStr}</div>
          </div>
          <span class="status-badge ${escapeHtml(o.status)}">${escapeHtml(getStatusLabel(o.status, o.order_type))}</span>
        </div>

        <div class="order-customer">
          <div class="order-customer-top">
            <strong style="font-weight:600;">${escapeHtml(o.customer_name)}</strong>
            <a href="tel:${escapeHtml(o.customer_phone)}" style="color:#c8102e;font-size:12.5px;font-weight:500;">${escapeHtml(o.customer_phone)}</a>
          </div>
          <div class="order-address-row">
            ${
              isDelivery
                ? `${escapeHtml([o.street, o.house_number].filter(Boolean).join(' '))}, ${escapeHtml(o.zip_code)} ${escapeHtml(o.city || 'Bremen')}${o.floor_bell ? ` · Etage: ${escapeHtml(o.floor_bell)}` : ''}`
                : 'Selbstabholung im Restaurant'
            }
          </div>
          ${o.notes ? `<div style="margin-top:5px;font-size:12px;color:#92400e;">Hinweis: ${escapeHtml(o.notes)}</div>` : ''}
          ${
            isDelivery && o.street
              ? `<div class="order-nav-row">
                  <a href="${buildGoogleMapsRouteUrl(o)}" target="_blank" rel="noopener" class="btn btn-sm order-nav-primary">
                    <svg class="icon" viewBox="0 0 24 24"><polygon points="3 11 22 2 13 21 11 13 3 11"/></svg>
                    🚗 Navigation starten
                  </a>
                  <button class="btn btn-sm" onclick="openMapModal(${o.id})">Karte anzeigen</button>
                </div>`
              : ''
          }
        </div>

        <div class="order-items-list">
          ${(o.items || [])
            .map(
              (it) => `
            <div>
              <div class="order-item-line">
                <span><strong>${it.quantity}x</strong> ${escapeHtml(it.item_name)} ${it.variant_label ? `<span style="color:#6b7280;">(${escapeHtml(it.variant_label)})</span>` : ''}</span>
                <span>${fmtPrice(it.line_total)}</span>
              </div>
              ${it.extras && it.extras.length ? `<div class="order-item-sub">${it.extras.map((e) => `<div>${e.is_extra === false ? '' : '+ '}${escapeHtml(e.name)}</div>`).join('')}</div>` : ''}
              ${it.item_note ? `<div class="order-item-sub" style="color:#92400e;">Hinweis: ${escapeHtml(it.item_note)}</div>` : ''}
            </div>
          `
            )
            .join('')}
        </div>

        <div class="order-total-row">
          <span style="font-size:12.5px;color:#4b5563;">${escapeHtml(getPaymentBadgeText(o))}${Number(o.discount_amount || 0) > 0 ? ` · <span style="color:#047857;">-${fmtPrice(o.discount_amount)} Rabatt</span>` : ''}${Number(o.stamp_reward_discount || 0) > 0 ? ` · <span style="color:#15803d;font-weight:700;">🎁 -${fmtPrice(o.stamp_reward_discount)} (${escapeHtml(o.stamp_reward_label || 'Stempelkarte')})</span>` : ''}</span>
          <strong>${fmtPrice(o.total)}</strong>
        </div>

        <div class="order-actions">
          ${
            o.status === 'new'
              ? `<button class="btn btn-green btn-sm" onclick="openIncomingPopupForOrder(${o.id})">Annehmen (Zeit wählen)</button>`
              : ''
          }
          ${
            o.status === 'accepted' || o.status === 'preparing'
              ? `<button class="btn btn-blue btn-sm" onclick="updateOrderStatus(${o.id}, 'delivering')">${isDelivery ? 'Fahrer unterwegs' : 'Abholbereit'}</button>`
              : ''
          }
          ${
            o.status === 'delivering'
              ? `<button class="btn btn-green btn-sm" onclick="updateOrderStatus(${o.id}, 'completed')">Abgeschlossen</button>`
              : ''
          }
          <button class="btn btn-sm" onclick="openReceiptPreview(${o.id})">Bon / Rechnung</button>
          <button class="btn btn-danger-outline btn-sm" onclick="deleteOrder(${o.id})" title="Diese Bestellung dauerhaft löschen">Bestellung löschen</button>
          <button class="btn btn-sm order-block-cust-btn" onclick="openBlockFromOrder(${o.id})" title="Kundennummer / Telefonnummer sperren">Kunde sperren</button>
          ${
            !['completed', 'cancelled'].includes(o.status)
              ? `<button class="btn btn-danger-outline btn-sm" onclick="if(confirm('Bestellung stornieren?')) updateOrderStatus(${o.id}, 'cancelled')">Storno</button>`
              : ''
          }
        </div>
      </div>
    `;
    })
    .join('');
}

function renderHistory() {
  const tbody = document.getElementById('historyTableBody');
  if (!tbody) return;
  const fromVal = adminState.accounting?.from || '';
  const toVal = adminState.accounting?.to || '';
  const includeCancelled = Boolean(document.getElementById('accIncludeCancelled')?.checked);

  const filtered = adminState.orders.filter((o) => {
    if (!includeCancelled && o.status === 'cancelled' && adminState.accounting?.initialized) {
      // Nur ausblenden wenn Checkbox explizit aus UND Zeitraum genutzt wird? Nein: im Bestellverlauf zeigen wir Stornos mit Badge, außer der Filter sagt anders
    }
    if (fromVal || toVal) {
      const dk = getLocalDateKeyDE(o.created_at);
      if (fromVal && dk < fromVal) return false;
      if (toVal && dk > toVal) return false;
    }
    return true;
  });

  const infoEl = document.getElementById('historyFilterInfo');
  if (infoEl) {
    const rangeTxt = (fromVal || toVal)
      ? `Zeitraum ${formatIsoDateDE(fromVal) || 'Anfang'} – ${formatIsoDateDE(toVal) || 'Heute'}`
      : 'Alle gespeicherten Bestellungen';
    infoEl.textContent = `${filtered.length} Bestellungen · ${rangeTxt}`;
  }

  if (!filtered.length) {
    tbody.innerHTML = `<tr><td colspan="8" style="text-align:center;padding:24px;color:#6b7280;">Keine Bestellungen im gewählten Zeitraum gefunden.</td></tr>`;
    return;
  }

  tbody.innerHTML = filtered
    .map((o) => {
      const isDelivery = o.order_type !== 'pickup';
      return `
      <tr>
        <td>
          <strong>#${escapeHtml(o.order_number)}</strong><br />
          <small style="color:#6b7280;">RE ${o.re_number || '-'}/${o.an_number || '-'}</small>
        </td>
        <td>${formatDateTimeDE(o.created_at)}</td>
        <td>
          <strong>${escapeHtml(o.customer_name)}</strong><br />
          <small style="color:#6b7280;">${isDelivery ? `${escapeHtml(o.street)}, ${escapeHtml(o.zip_code)} ${escapeHtml(o.city)}` : 'Selbstabholung'}</small>
        </td>
        <td>
          ${isDelivery ? 'Lieferung' : 'Abholung'}<br />
          <small style="color:#6b7280;">${escapeHtml(getPaymentLabelReceipt(o))}</small>
        </td>
        <td>${o.promised_time ? `${escapeHtml(o.promised_time)} Uhr` : `${o.estimated_minutes} Min.`}</td>
        <td><strong>${fmtPrice(o.total)}</strong></td>
        <td><span class="status-badge ${escapeHtml(o.status)}">${escapeHtml(getStatusLabel(o.status, o.order_type))}</span></td>
        <td>
          <div style="display:flex;gap:5px;flex-wrap:wrap;">
            <button class="btn btn-sm" onclick="openReceiptPreview(${o.id})">Bon</button>
            <button class="btn btn-sm" onclick="downloadWinOrderXml(${o.id})" title="Als WinOrder XML herunterladen">WinOrder</button>
            ${isDelivery && (o.street || o.house_number) ? `<a href="${buildGoogleMapsRouteUrl(o)}" target="_blank" rel="noopener" class="btn btn-sm order-nav-primary">🚗 Navi starten</a>` : ''}
            <button class="btn btn-danger-outline btn-sm" onclick="deleteOrder(${o.id})">Löschen</button>
          </div>
        </td>
      </tr>
    `;
    })
    .join('');
}

async function updateOrderStatus(id, status, estimatedMinutes) {
  try {
    const payload = { status };
    if (estimatedMinutes !== undefined) payload.estimated_minutes = estimatedMinutes;
    const data = await apiFetch(`/api/admin/orders/${id}/status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const idx = adminState.orders.findIndex((o) => o.id === id);
    if (idx >= 0) adminState.orders[idx] = data.order;
    renderOrders();
    renderHistory();
    syncAlarmState();
    showToast('Status aktualisiert');
  } catch (err) {
    showToast(err.message);
  }
}

async function deleteOrder(id) {
  const order = (adminState.orders || []).find((o) => Number(o.id) === Number(id));
  if (!order) { showToast('Bestellung nicht gefunden. Bitte Bestellliste aktualisieren.'); return; }
  const orderNumber = String(order.order_number || '');
  if (!confirm(`Bestellung ${orderNumber} von ${order.customer_name} dauerhaft löschen? Dieser Schritt kann nicht rückgängig gemacht werden.`)) return;
  const typed = prompt(`Zum endgültigen Löschen bitte die Bestellnummer exakt eingeben:\n${orderNumber}`);
  if (typed !== orderNumber) { showToast('Löschen abgebrochen — Bestellnummer stimmte nicht überein.'); return; }
  try {
    await apiFetch(`/api/admin/orders/${id}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirmation: orderNumber }),
    });
    adminState.orders = adminState.orders.filter((o) => Number(o.id) !== Number(id));
    renderOrders();
    renderHistory();
    showToast(`Bestellung ${orderNumber} gelöscht`);
  } catch (err) {
    showToast(err.message);
  }
}

async function createTestOrder() {
  if (!confirm('Jetzt eine einzelne Testbestellung anlegen? Es werden keine Testbestellungen automatisch erstellt.')) return;
  try {
    const data = await apiFetch('/api/admin/orders/test', { method: 'POST' });
    showToast(`Manuelle Testbestellung #${data.order.order_number} angelegt`);
  } catch (err) {
    showToast(err.message);
  }
}

async function deleteAllOrders() {
  const confirmed = confirm('ACHTUNG: Wirklich ALLE gespeicherten Bestellungen dauerhaft löschen? Das betrifft auch echte Bestellungen, Umsatzauswertungen und den Bestellverlauf. Dieser Schritt kann nicht rückgängig gemacht werden.');
  if (!confirmed) return;
  const phrase = prompt('Zur endgültigen Bestätigung bitte exakt eingeben: ALLE BESTELLUNGEN LÖSCHEN');
  if (phrase !== 'ALLE BESTELLUNGEN LÖSCHEN') {
    showToast('Löschen abgebrochen — Bestätigung stimmte nicht überein.');
    return;
  }
  try {
    const data = await apiFetch('/api/admin/orders/all', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ confirmation: 'ALLE BESTELLUNGEN LÖSCHEN' }),
    });
    adminState.orders = [];
    renderOrders();
    renderHistory();
    await Promise.all([loadStats(), loadAccountingReport()]);
    showToast(`${Number(data.deleted || 0)} Bestellungen dauerhaft gelöscht`);
  } catch (err) {
    showToast(err.message);
  }
}

// ============================================================
// BUCHHALTUNG, MONATS-/WOCHEN-UMSÄTZE, CSV & BUCHHALTER-ZETTEL
// ============================================================
function toIsoLocalDate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function getLocalDateKeyDE(isoStr) {
  try {
    const d = new Date(isoStr);
    if (Number.isNaN(d.getTime())) return String(isoStr || '').slice(0, 10);
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Europe/Berlin',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).formatToParts(d);
    const get = (t) => (parts.find((p) => p.type === t) || {}).value || '00';
    return `${get('year')}-${get('month')}-${get('day')}`;
  } catch (_e) {
    return String(isoStr || '').slice(0, 10);
  }
}

function formatIsoDateDE(isoDate) {
  if (!isoDate || !/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return '';
  const [y, m, d] = isoDate.split('-');
  return `${d}.${m}.${y}`;
}

function getAccountingPresetRange(preset) {
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());

  if (preset === 'today') {
    const s = toIsoLocalDate(today);
    return { from: s, to: s, label: `Heute (${formatIsoDateDE(s)})` };
  }
  if (preset === 'this_week') {
    const dow = today.getDay() || 7; // Mo=1..So=7
    const mon = new Date(today);
    mon.setDate(today.getDate() - (dow - 1));
    const sun = new Date(mon);
    sun.setDate(mon.getDate() + 6);
    const f = toIsoLocalDate(mon);
    const t = toIsoLocalDate(sun);
    return { from: f, to: t, label: `Diese Woche (${formatIsoDateDE(f)} – ${formatIsoDateDE(t)})` };
  }
  if (preset === 'last_week') {
    const dow = today.getDay() || 7;
    const mon = new Date(today);
    mon.setDate(today.getDate() - (dow - 1) - 7);
    const sun = new Date(mon);
    sun.setDate(mon.getDate() + 6);
    const f = toIsoLocalDate(mon);
    const t = toIsoLocalDate(sun);
    return { from: f, to: t, label: `Letzte Woche (${formatIsoDateDE(f)} – ${formatIsoDateDE(t)})` };
  }
  if (preset === 'this_month') {
    const first = new Date(today.getFullYear(), today.getMonth(), 1);
    const last = new Date(today.getFullYear(), today.getMonth() + 1, 0);
    const f = toIsoLocalDate(first);
    const t = toIsoLocalDate(last);
    return { from: f, to: t, label: `Dieser Monat (${formatIsoDateDE(f)} – ${formatIsoDateDE(t)})` };
  }
  if (preset === 'last_month') {
    const first = new Date(today.getFullYear(), today.getMonth() - 1, 1);
    const last = new Date(today.getFullYear(), today.getMonth(), 0);
    const f = toIsoLocalDate(first);
    const t = toIsoLocalDate(last);
    return { from: f, to: t, label: `Letzter Monat (${formatIsoDateDE(f)} – ${formatIsoDateDE(t)})` };
  }
  if (preset === 'this_year') {
    const f = `${today.getFullYear()}-01-01`;
    const t = `${today.getFullYear()}-12-31`;
    return { from: f, to: t, label: `Jahr ${today.getFullYear()}` };
  }
  return { from: '', to: '', label: 'Alle Bestellungen (Gesamt)' };
}

function initAccountingCenterIfNeeded() {
  if (!adminState.accounting.initialized) {
    adminState.accounting.initialized = true;
    applyAccountingPreset('this_month');
  } else {
    loadAccountingReport();
  }
}

function applyAccountingPreset(preset) {
  if (preset === 'custom') return;
  adminState.accounting.preset = preset;
  const r = getAccountingPresetRange(preset);
  adminState.accounting.from = r.from;
  adminState.accounting.to = r.to;

  const fromEl = document.getElementById('accFromDate');
  const toEl = document.getElementById('accToDate');
  const selEl = document.getElementById('accPresetSelect');
  if (fromEl) fromEl.value = r.from;
  if (toEl) toEl.value = r.to;
  if (selEl) selEl.value = preset;

  const badge = document.getElementById('accPeriodBadge');
  if (badge) badge.textContent = r.label;

  loadAccountingReport();
}

function onAccountingDateChanged() {
  const fromVal = document.getElementById('accFromDate')?.value || '';
  const toVal = document.getElementById('accToDate')?.value || '';
  adminState.accounting.preset = 'custom';
  adminState.accounting.from = fromVal;
  adminState.accounting.to = toVal;
  const selEl = document.getElementById('accPresetSelect');
  if (selEl) selEl.value = (fromVal || toVal) ? 'custom' : 'all';
  const badge = document.getElementById('accPeriodBadge');
  if (badge) {
    badge.textContent = (fromVal || toVal)
      ? `${formatIsoDateDE(fromVal) || 'Anfang'} – ${formatIsoDateDE(toVal) || 'Heute'}`
      : 'Gesamter Zeitraum';
  }
  loadAccountingReport();
}

function switchAccountingSection(sec) {
  adminState.accounting.section = sec || 'umsatz';
  document.querySelectorAll('#accMainNavBar .clean-utab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.accSec === adminState.accounting.section);
  });
  document.querySelectorAll('#tab-history .clean-pane').forEach((pane) => {
    const show = pane.dataset.accPane === adminState.accounting.section;
    pane.style.display = show ? 'flex' : 'none';
    pane.classList.toggle('active', show);
  });
}

function switchStatsSection(sec) {
  adminState.statsChart.section = sec || 'charts';
  document.querySelectorAll('#statsMainNavBar .clean-utab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.statsSec === adminState.statsChart.section);
  });
  document.querySelectorAll('#tab-stats .clean-pane').forEach((pane) => {
    const show = pane.dataset.statsPane === adminState.statsChart.section;
    pane.style.display = show ? 'flex' : 'none';
    pane.classList.toggle('active', show);
  });
}

function switchAccountingView(view) {
  adminState.accounting.view = view;
  document.querySelectorAll('#accSubtabs [data-acc-view]').forEach((b) => {
    b.classList.toggle('active', b.dataset.accView === view);
  });
  document.querySelectorAll('#accChartTabs [data-acc-cview]').forEach((b) => {
    b.classList.toggle('active', b.dataset.accCview === view);
  });
  renderAccountingSummaryTable();
}

async function loadAccountingReport() {
  try {
    const qs = new URLSearchParams();
    if (adminState.accounting.from) qs.set('from', adminState.accounting.from);
    if (adminState.accounting.to) qs.set('to', adminState.accounting.to);
    if (document.getElementById('accIncludeCancelled')?.checked) qs.set('include_cancelled', '1');

    const report = await apiFetch(`/api/admin/accounting/report?${qs.toString()}`);
    adminState.accounting.report = report;
    syncAccountantFieldsFromReport(report);
    renderAccountingKpis();
    renderAccountingSummaryTable();
    renderHistory();
  } catch (err) {
    showToast(err.message || 'Buchhaltungsbericht konnte nicht geladen werden.', true);
  }
}

function renderAccountingKpis() {
  const grid = document.getElementById('accKpiGrid');
  const rep = adminState.accounting.report;
  if (!grid || !rep) return;
  const s = rep.summary;

  grid.innerHTML = `
    <div class="clean-kpi-card accent-red">
      <div class="clean-kpi-lbl">Umsatz gesamt (Brutto)</div>
      <div class="clean-kpi-val">${fmtPrice(s.gross_total)}</div>
      <div class="clean-kpi-sub">Netto ${fmtPrice(s.net_total)} · MwSt. ${fmtPrice(s.vat_total)}</div>
    </div>
    <div class="clean-kpi-card">
      <div class="clean-kpi-lbl">Bestellungen</div>
      <div class="clean-kpi-val">${s.orders_count} <small>Ø ${fmtPrice(s.avg_order_value)}</small></div>
      <div class="clean-kpi-sub">Lieferung ${s.delivery_count} · Abholung ${s.pickup_count}${s.cancelled_count ? ` · Storno ${s.cancelled_count}` : ''}</div>
    </div>
    <div class="clean-kpi-card">
      <div class="clean-kpi-lbl">Barzahlung (Kasse)</div>
      <div class="clean-kpi-val">${fmtPrice(s.cash_total)}</div>
      <div class="clean-kpi-sub">7 % Speisen: ${fmtPrice(s.gross_7)} · 19 % Getr.: ${fmtPrice(s.gross_19)}</div>
    </div>
    <div class="clean-kpi-card accent-green">
      <div class="clean-kpi-lbl">Online &amp; Karte</div>
      <div class="clean-kpi-val">${fmtPrice(s.online_card_total)}</div>
      <div class="clean-kpi-sub">${s.discount_total > 0 ? `Rabatte: -${fmtPrice(s.discount_total)}` : 'Gebühren siehe Tab „Online-Zahlungen“'}</div>
    </div>
  `;
}

function renderAccountingBucketTable(rows, periodHeading, showRange = false) {
  const rep = adminState.accounting.report;
  if (!rows || !rows.length) {
    return `<div style="padding:20px;text-align:center;color:#6b7280;font-size:13px;">Keine Umsätze in diesem Zeitraum vorhanden.</div>`;
  }
  const s = rep.summary;
  const bodyHtml = rows
    .map((b) => `
      <tr>
        <td>
          <strong>${escapeHtml(b.label)}</strong>
          ${showRange && b.range ? `<br /><small style="color:#6b7280;">${escapeHtml(b.range)}</small>` : ''}
        </td>
        <td>${b.orders_count}${b.cancelled_count ? ` <small style="color:#b91c1c;">(${b.cancelled_count} Storno)</small>` : ''}</td>
        <td>${fmtPrice(b.cash_total)}</td>
        <td>${fmtPrice(b.online_card_total)}</td>
        <td>${fmtPrice(b.net_7)}<br /><small style="color:#6b7280;">MwSt ${fmtPrice(b.vat_7)}</small></td>
        <td>${fmtPrice(b.net_19)}<br /><small style="color:#6b7280;">MwSt ${fmtPrice(b.vat_19)}</small></td>
        <td>${fmtPrice(b.net_total)}</td>
        <td>${fmtPrice(b.vat_total)}</td>
        <td><strong>${fmtPrice(b.gross_total)}</strong></td>
      </tr>
    `)
    .join('');

  return `
    <table class="data-table acc-table">
      <thead>
        <tr>
          <th>${escapeHtml(periodHeading)}</th>
          <th>Bestell.</th>
          <th>Bar (Kasse)</th>
          <th>Karte / Online</th>
          <th>7% Netto / MwSt</th>
          <th>19% Netto / MwSt</th>
          <th>Netto Ges.</th>
          <th>MwSt Ges.</th>
          <th>Brutto Ges.</th>
        </tr>
      </thead>
      <tbody>
        ${bodyHtml}
      </tbody>
      <tfoot>
        <tr class="acc-sum-row">
          <td><strong>GESAMT</strong></td>
          <td><strong>${s.orders_count}</strong></td>
          <td><strong>${fmtPrice(s.cash_total)}</strong></td>
          <td><strong>${fmtPrice(s.online_card_total)}</strong></td>
          <td><strong>${fmtPrice(s.net_7)}</strong><br /><small>MwSt ${fmtPrice(s.vat_7)}</small></td>
          <td><strong>${fmtPrice(s.net_19)}</strong><br /><small>MwSt ${fmtPrice(s.vat_19)}</small></td>
          <td><strong>${fmtPrice(s.net_total)}</strong></td>
          <td><strong>${fmtPrice(s.vat_total)}</strong></td>
          <td><strong>${fmtPrice(s.gross_total)}</strong></td>
        </tr>
      </tfoot>
    </table>
  `;
}

function renderAccountingSummaryTable() {
  const wrap = document.getElementById('accSummaryTableWrap');
  const rep = adminState.accounting.report;
  if (!rep) return;
  const view = adminState.accounting.view || 'monthly';

  // Bereich 1: Umsatz-Grafik & Perioden-Tabelle
  renderAccountingChartBox(rep, view);
  if (wrap) {
    if (view === 'yearly') {
      wrap.innerHTML = renderAccountingBucketTable(rep.yearly || [], 'Jahr', true);
    } else if (view === 'weekly') {
      wrap.innerHTML = renderAccountingBucketTable(rep.weekly, 'Kalenderwoche', true);
    } else if (view === 'daily') {
      wrap.innerHTML = renderAccountingBucketTable(rep.daily, 'Datum', false);
    } else {
      wrap.innerHTML = renderAccountingBucketTable(rep.monthly, 'Monat', false);
    }
  }

  // Bereich 2: Zahlungen, Gebühren & MwSt. (eigenes sauberes Feld!)
  const feesWrap = document.getElementById('accPaymentFeesWrap');
  if (feesWrap) {
    feesWrap.innerHTML = buildPremiumPaymentFeesHtml(rep, 'acc');
  }
  const donutsWrap = document.getElementById('accDonutsWrap');
  if (donutsWrap) {
    donutsWrap.innerHTML = renderDonutsPairHtml(rep);
  }
  const taxWrap = document.getElementById('accTaxTableWrap');
  if (taxWrap) {
    const s = rep.summary;
    taxWrap.innerHTML = `
      <div class="clean-surface-head">
        <div>
          <h3>Steuer-Aufschlüsselung (7 % / 19 % MwSt.)</h3>
          <p>Übersicht für die Buchhaltung im gewählten Zeitraum.</p>
        </div>
      </div>
      <div class="table-wrap">
        <table class="data-table clean-table">
          <thead>
            <tr><th>Steuersatz</th><th>Netto</th><th>MwSt.</th><th>Brutto</th></tr>
          </thead>
          <tbody>
            <tr>
              <td><strong>7 % MwSt.</strong> (Speisen &amp; Lieferung)</td>
              <td>${fmtPrice(s.net_7)}</td>
              <td>${fmtPrice(s.vat_7)}</td>
              <td><strong>${fmtPrice(s.gross_7)}</strong></td>
            </tr>
            <tr>
              <td><strong>19 % MwSt.</strong> (Getränke)</td>
              <td>${fmtPrice(s.net_19)}</td>
              <td>${fmtPrice(s.vat_19)}</td>
              <td><strong>${fmtPrice(s.gross_19)}</strong></td>
            </tr>
          </tbody>
          <tfoot>
            <tr class="acc-sum-row">
              <td><strong>Gesamt (ohne Stornos)</strong></td>
              <td><strong>${fmtPrice(s.net_total)}</strong></td>
              <td><strong>${fmtPrice(s.vat_total)}</strong></td>
              <td><strong>${fmtPrice(s.gross_total)}</strong></td>
            </tr>
          </tfoot>
        </table>
      </div>
    `;
  }
}

async function downloadCsvExport(type = 'details') {
  try {
    const qs = new URLSearchParams();
    qs.set('type', type);
    if (adminState.accounting?.from) qs.set('from', adminState.accounting.from);
    if (adminState.accounting?.to) qs.set('to', adminState.accounting.to);
    if (document.getElementById('accIncludeCancelled')?.checked) qs.set('include_cancelled', '1');

    const res = await fetch(`/api/admin/orders/export.csv?${qs.toString()}`, {
      headers: { 'x-admin-token': adminState.token },
    });
    if (!res.ok) {
      throw new Error('CSV-Download fehlgeschlagen.');
    }
    const blob = await res.blob();
    const cd = res.headers.get('Content-Disposition') || '';
    const match = cd.match(/filename="([^"]+)"/i);
    const filename = match ? match[1] : `feuerstein-${type}.csv`;

    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
    showToast(`CSV heruntergeladen: ${filename}`);
  } catch (err) {
    showToast(err.message || 'CSV-Export fehlgeschlagen.', true);
  }
}

async function printBuchhalterZettel(mode = 'full') {
  if (!adminState.accounting.report) {
    await loadAccountingReport();
  }
  const rep = adminState.accounting.report;
  if (!rep) {
    showToast('Keine Berichtsdaten geladen.', true);
    return;
  }

  const s = rep.summary;
  const fromDE = formatIsoDateDE(adminState.accounting.from || rep.period.from) || 'Anfang';
  const toDE = formatIsoDateDE(adminState.accounting.to || rep.period.to) || 'Heute';
  const createdStr = formatDateTimeDE(rep.period.generated_at);

  const buildBucketPrintRows = (rows, showRange) => {
    if (!rows || !rows.length) {
      return `<tr><td colspan="9" style="text-align:center;color:#666;">Keine Umsätze im Zeitraum</td></tr>`;
    }
    return rows
      .map(
        (b) => `
      <tr>
        <td><strong>${escapeHtml(b.label)}</strong>${showRange && b.range ? `<div class="muted">${escapeHtml(b.range)}</div>` : ''}</td>
        <td class="num">${b.orders_count}${b.cancelled_count ? ` (${b.cancelled_count} St.)` : ''}</td>
        <td class="num">${fmtPrice(b.cash_total)}</td>
        <td class="num">${fmtPrice(b.online_card_total)}</td>
        <td class="num">${fmtPrice(b.net_7)} / ${fmtPrice(b.vat_7)}</td>
        <td class="num">${fmtPrice(b.net_19)} / ${fmtPrice(b.vat_19)}</td>
        <td class="num">${fmtPrice(b.net_total)}</td>
        <td class="num">${fmtPrice(b.vat_total)}</td>
        <td class="num"><strong>${fmtPrice(b.gross_total)}</strong></td>
      </tr>`
      )
      .join('');
  };

  const pf = rep.payment_fees_summary || {};
  const visiblePayBreakdown = (rep.payment_breakdown || []).filter((p) => p.enabled || p.count > 0);
  const payRowsHtml = visiblePayBreakdown
    .map(
      (p) => `
    <tr>
      <td><strong>${escapeHtml(p.label)}</strong>${p.enabled ? '' : ' <span class="muted">(inaktiv)</span>'}</td>
      <td>${p.category === 'cash' ? 'Kasse (Bar)' : p.category === 'terminal' ? 'EC-Terminal' : 'Online'}</td>
      <td class="num">${p.count}</td>
      <td class="num"><strong>${fmtPrice(p.gross_total)}</strong></td>
      <td class="num">${Number(p.fee_pct).toFixed(2).replace('.', ',')} % + ${fmtPrice(p.fee_fix)}</td>
      <td class="num" style="color:#b91c1c;">-${fmtPrice(p.fee_total)}</td>
      <td class="num" style="color:#15803d;"><strong>${fmtPrice(p.net_payout)}</strong></td>
    </tr>`
    )
    .join('');

  const detailsSectionHtml = mode === 'full'
    ? `
      <div class="section page-break">
        <h2>5. Einzelbelege / Bestell-Details (${rep.orders.length} Einträge)</h2>
        <table>
          <thead>
            <tr>
              <th>RE-Nr. / Bestell-Nr.</th>
              <th>Datum / Zeit</th>
              <th>Kunde &amp; Art</th>
              <th>Artikel</th>
              <th>Zahlung</th>
              <th class="num">7% Brutto</th>
              <th class="num">19% Brutto</th>
              <th class="num">Gesamt</th>
              <th>Status</th>
            </tr>
          </thead>
          <tbody>
            ${
              rep.orders.length
                ? rep.orders
                    .map(
                      (o) => `
                <tr class="${o.is_cancelled ? 'cancelled-row' : ''}">
                  <td><strong>${o.re_number ? `RE-${o.re_number}` : '-'}</strong><div class="muted">#${escapeHtml(o.order_number)}</div></td>
                  <td>${escapeHtml(o.date_de)}<div class="muted">${escapeHtml(o.time_str)} Uhr</div></td>
                  <td>${escapeHtml(o.customer_name)}<div class="muted">${escapeHtml(o.order_type_de)}</div></td>
                  <td style="max-width:210px;">${escapeHtml(o.items_summary || '-')}</td>
                  <td>${escapeHtml(o.payment_label)}</td>
                  <td class="num">${fmtPrice(o.gross_7)}</td>
                  <td class="num">${fmtPrice(o.gross_19)}</td>
                  <td class="num"><strong>${o.is_cancelled ? '0,00 €' : fmtPrice(o.total)}</strong></td>
                  <td>${escapeHtml(o.status_de)}</td>
                </tr>`
                    )
                    .join('')
                : `<tr><td colspan="9" style="text-align:center;color:#666;">Keine Einzelbelege im Zeitraum</td></tr>`
            }
          </tbody>
        </table>
      </div>
    `
    : '';

  const printHtml = `<!DOCTYPE html>
<html lang="de">
<head>
  <meta charset="UTF-8" />
  <title>Buchhalter-Abschluss · ${escapeHtml(rep.business.name)} · ${escapeHtml(fromDE)} bis ${escapeHtml(toDE)}</title>
  <style>
    @page { size: A4; margin: 14mm; }
    * { box-sizing: border-box; }
    body { font-family: Arial, Helvetica, sans-serif; color: #111; margin: 0; padding: 20px; font-size: 11.5px; line-height: 1.4; }
    .toolbar { display: flex; justify-content: flex-end; gap: 10px; margin-bottom: 16px; padding-bottom: 12px; border-bottom: 1px dashed #ccc; }
    .toolbar button { padding: 8px 16px; border-radius: 8px; border: 1px solid #d1d5db; background: #fff; font-weight: 700; cursor: pointer; font-size: 13px; }
    .toolbar button.primary { background: #c8102e; color: #fff; border-color: #c8102e; }
    .doc-header { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 2px solid #111; padding-bottom: 12px; margin-bottom: 16px; }
    .doc-header h1 { margin: 0 0 4px; font-size: 20px; }
    .doc-meta { text-align: right; font-size: 11.5px; }
    .period-box { background: #f8f6f2; border: 1px solid #e5e0d8; border-radius: 6px; padding: 10px 14px; margin-bottom: 16px; display: flex; justify-content: space-between; flex-wrap: wrap; gap: 8px; }
    .kpi-strip { display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; margin-bottom: 16px; }
    .kpi { border: 1px solid #d1d5db; border-radius: 6px; padding: 9px 11px; }
    .kpi .lbl { font-size: 10px; text-transform: uppercase; color: #555; font-weight: 700; }
    .kpi .val { font-size: 16px; font-weight: 800; margin-top: 2px; }
    .kpi .sub { font-size: 10px; color: #555; margin-top: 2px; }
    .section { margin-bottom: 18px; }
    h2 { font-size: 13px; margin: 0 0 7px; padding-bottom: 4px; border-bottom: 1px solid #d1d5db; text-transform: uppercase; letter-spacing: 0.03em; }
    table { width: 100%; border-collapse: collapse; font-size: 10.5px; }
    th, td { border: 1px solid #d1d5db; padding: 5px 6px; text-align: left; vertical-align: top; }
    th { background: #f3f4f6; font-weight: 700; }
    .num { text-align: right; white-space: nowrap; }
    .sum-row td { background: #f9fafb; font-weight: 700; border-top: 2px solid #111; }
    .muted { font-size: 9.5px; color: #666; }
    .cancelled-row td { color: #888; text-decoration: line-through; }
    .sign-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 36px; margin-top: 28px; }
    .sign-line { border-top: 1px solid #333; padding-top: 5px; font-size: 10.5px; color: #444; }
    .page-break { page-break-before: always; }
    @media print {
      body { padding: 0; }
      .toolbar { display: none !important; }
    }
  </style>
</head>
<body>
  <div class="toolbar">
    <button onclick="window.close()">Schließen</button>
    <button class="primary" onclick="window.print()">Jetzt drucken / Als PDF speichern</button>
  </div>

  <div class="doc-header">
    <div>
      <h1>${escapeHtml(rep.business.name)}</h1>
      <div>${escapeHtml(rep.business.address)}</div>
      <div>${[rep.business.phone, rep.business.email].filter(Boolean).map(escapeHtml).join(' · ')}</div>
    </div>
    <div class="doc-meta">
      <strong>BUCHHALTUNGS- &amp; UMSATZBERICHT</strong><br />
      ${mode === 'full' ? 'Komplettbericht inkl. Einzelbelegen' : 'Monats- &amp; Wochen-Kurzabschluss'}<br />
      Erstellt am: ${escapeHtml(createdStr)}
    </div>
  </div>

  <div class="period-box">
    <div><strong>Abrechnungszeitraum:</strong> ${escapeHtml(fromDE)} bis ${escapeHtml(toDE)}</div>
    <div><strong>Gültige Bestellungen:</strong> ${s.orders_count} · <strong>Stornos (separat):</strong> ${s.cancelled_count} (${fmtPrice(s.cancelled_total)})</div>
  </div>

  <div class="kpi-strip">
    <div class="kpi">
      <div class="lbl">Gesamt Brutto</div>
      <div class="val">${fmtPrice(s.gross_total)}</div>
      <div class="sub">Netto ${fmtPrice(s.net_total)}</div>
    </div>
    <div class="kpi">
      <div class="lbl">MwSt. Gesamt</div>
      <div class="val">${fmtPrice(s.vat_total)}</div>
      <div class="sub">7%: ${fmtPrice(s.vat_7)} · 19%: ${fmtPrice(s.vat_19)}</div>
    </div>
    <div class="kpi">
      <div class="lbl">Kasse (Barzahlung)</div>
      <div class="val">${fmtPrice(s.cash_total)}</div>
      <div class="sub">Ø Bon: ${fmtPrice(s.avg_order_value)}</div>
    </div>
    <div class="kpi">
      <div class="lbl">Unbar (Karte / Online)</div>
      <div class="val">${fmtPrice(s.online_card_total)}</div>
      <div class="sub">Rabatte: -${fmtPrice(s.discount_total)}</div>
    </div>
  </div>

  <div class="section">
    <h2>1. Umsatzsteuer-Aufschlüsselung (DE)</h2>
    <table>
      <thead>
        <tr>
          <th>Steuersatz / Erlöskonto</th>
          <th class="num">Netto (EUR)</th>
          <th class="num">MwSt. (EUR)</th>
          <th class="num">Brutto (EUR)</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <td><strong>7 % MwSt.</strong> — Speisen (Außer-Haus / Lieferung) &amp; Liefergebühr</td>
          <td class="num">${fmtPrice(s.net_7)}</td>
          <td class="num">${fmtPrice(s.vat_7)}</td>
          <td class="num"><strong>${fmtPrice(s.gross_7)}</strong></td>
        </tr>
        <tr>
          <td><strong>19 % MwSt.</strong> — Getränke &amp; 19%-Artikel</td>
          <td class="num">${fmtPrice(s.net_19)}</td>
          <td class="num">${fmtPrice(s.vat_19)}</td>
          <td class="num"><strong>${fmtPrice(s.gross_19)}</strong></td>
        </tr>
      </tbody>
      <tfoot>
        <tr class="sum-row">
          <td>GESAMT (ohne Stornos) · Lieferung: ${s.delivery_count} (${fmtPrice(s.delivery_revenue)}) · Abholung: ${s.pickup_count} (${fmtPrice(s.pickup_revenue)})</td>
          <td class="num">${fmtPrice(s.net_total)}</td>
          <td class="num">${fmtPrice(s.vat_total)}</td>
          <td class="num">${fmtPrice(s.gross_total)}</td>
        </tr>
      </tfoot>
    </table>
  </div>

  <div class="section">
    <h2>2. Zahlungsarten, Gebühren &amp; Netto-Auszahlung (alle aktiven Anbieter einzeln)</h2>
    <table>
      <thead>
        <tr>
          <th>Zahlungsart</th>
          <th>Kategorie</th>
          <th class="num">Anzahl</th>
          <th class="num">Bezahlt (Brutto)</th>
          <th class="num">Gebühren-Satz</th>
          <th class="num">Gebühren</th>
          <th class="num">Auszahlung (Netto)</th>
        </tr>
      </thead>
      <tbody>
        ${payRowsHtml || '<tr><td colspan="7" style="text-align:center;color:#666;">Keine Zahlungen im Zeitraum</td></tr>'}
      </tbody>
      <tfoot>
        <tr class="sum-row">
          <td colspan="2">Summe Online: ${fmtPrice(pf.online_gross || 0)} (Geb. -${fmtPrice(pf.online_fees || 0)} → Ausz. ${fmtPrice(pf.online_net_payout || 0)})</td>
          <td class="num">${s.orders_count}</td>
          <td class="num">${fmtPrice(s.gross_total)}</td>
          <td class="num">${Number(pf.all_effective_fee_pct || 0).toFixed(2).replace('.', ',')} %</td>
          <td class="num" style="color:#b91c1c;">-${fmtPrice(pf.all_fees || 0)}</td>
          <td class="num" style="color:#15803d;">${fmtPrice(pf.all_net_payout ?? s.gross_total)}</td>
        </tr>
      </tfoot>
    </table>
  </div>

  <div class="section">
    <h2>3. Monatliche Umsatz-Übersicht</h2>
    <table>
      <thead>
        <tr>
          <th>Monat</th>
          <th class="num">Bestell.</th>
          <th class="num">Bar</th>
          <th class="num">Karte/Online</th>
          <th class="num">7% Netto / MwSt</th>
          <th class="num">19% Netto / MwSt</th>
          <th class="num">Netto</th>
          <th class="num">MwSt.</th>
          <th class="num">Brutto</th>
        </tr>
      </thead>
      <tbody>${buildBucketPrintRows(rep.monthly, false)}</tbody>
      <tfoot>
        <tr class="sum-row">
          <td>GESAMT</td>
          <td class="num">${s.orders_count}</td>
          <td class="num">${fmtPrice(s.cash_total)}</td>
          <td class="num">${fmtPrice(s.online_card_total)}</td>
          <td class="num">${fmtPrice(s.net_7)} / ${fmtPrice(s.vat_7)}</td>
          <td class="num">${fmtPrice(s.net_19)} / ${fmtPrice(s.vat_19)}</td>
          <td class="num">${fmtPrice(s.net_total)}</td>
          <td class="num">${fmtPrice(s.vat_total)}</td>
          <td class="num">${fmtPrice(s.gross_total)}</td>
        </tr>
      </tfoot>
    </table>
  </div>

  <div class="section">
    <h2>4. Wöchentliche Umsatz-Übersicht (Kalenderwochen)</h2>
    <table>
      <thead>
        <tr>
          <th>Kalenderwoche</th>
          <th class="num">Bestell.</th>
          <th class="num">Bar</th>
          <th class="num">Karte/Online</th>
          <th class="num">7% Netto / MwSt</th>
          <th class="num">19% Netto / MwSt</th>
          <th class="num">Netto</th>
          <th class="num">MwSt.</th>
          <th class="num">Brutto</th>
        </tr>
      </thead>
      <tbody>${buildBucketPrintRows(rep.weekly, true)}</tbody>
      <tfoot>
        <tr class="sum-row">
          <td>GESAMT</td>
          <td class="num">${s.orders_count}</td>
          <td class="num">${fmtPrice(s.cash_total)}</td>
          <td class="num">${fmtPrice(s.online_card_total)}</td>
          <td class="num">${fmtPrice(s.net_7)} / ${fmtPrice(s.vat_7)}</td>
          <td class="num">${fmtPrice(s.net_19)} / ${fmtPrice(s.vat_19)}</td>
          <td class="num">${fmtPrice(s.net_total)}</td>
          <td class="num">${fmtPrice(s.vat_total)}</td>
          <td class="num">${fmtPrice(s.gross_total)}</td>
        </tr>
      </tfoot>
    </table>
  </div>

  ${detailsSectionHtml}

  <div class="sign-grid">
    <div class="sign-line">Ort, Datum / Unterschrift Geschäftsführung (${escapeHtml(rep.business.name)})</div>
    <div class="sign-line">Geprüft / Übergeben an Steuerbüro / Buchhaltung</div>
  </div>
</body>
</html>`;

  const w = window.open('', '_blank', 'width=980,height=840');
  if (!w) {
    showToast('Popup wurde blockiert — bitte Popups für das Admin-Panel erlauben.', true);
    return;
  }
  w.document.open();
  w.document.write(printHtml);
  w.document.close();
}

function syncAccountantFieldsFromReport(report) {
  if (!report || !report.accountant) return;
  const nameEl = document.getElementById('accAccountantName');
  const emailEl = document.getElementById('accAccountantEmail');
  const pill = document.getElementById('accSmtpPill');
  if (nameEl && !nameEl.value && report.accountant.name) {
    nameEl.value = report.accountant.name;
  }
  if (emailEl && !emailEl.value && report.accountant.email) {
    emailEl.value = report.accountant.email;
  }
  if (pill) {
    if (report.accountant.smtp_ready) {
      pill.textContent = 'Direktversand inkl. CSV aktiv';
      pill.classList.add('ready');
    } else {
      pill.textContent = 'Mail-App · Gmail · Yahoo · Web.de bereit';
      pill.classList.remove('ready');
    }
  }
}

async function saveAccountantContact(silent = false) {
  const name = String(document.getElementById('accAccountantName')?.value || '').trim();
  const email = String(document.getElementById('accAccountantEmail')?.value || '').trim();
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    if (!silent) showToast('Bitte eine gültige Buchhalter-E-Mail-Adresse eingeben.', true);
    return false;
  }
  try {
    await apiFetch('/api/admin/accounting/accountant', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, email }),
    });
    if (adminState.accounting.report) {
      adminState.accounting.report.accountant = {
        ...(adminState.accounting.report.accountant || {}),
        name,
        email,
      };
    }
    if (!silent) showToast('Buchhalter-Name & E-Mail gespeichert!');
    return true;
  } catch (err) {
    if (!silent) showToast(err.message || 'Konnte nicht gespeichert werden.', true);
    return false;
  }
}

function buildAccountingEmailDraft() {
  const rep = adminState.accounting.report;
  const name = String(document.getElementById('accAccountantName')?.value || '').trim();
  const email = String(document.getElementById('accAccountantEmail')?.value || '').trim();
  const reportType = String(document.getElementById('accEmailReportType')?.value || 'buchhalter');
  const s = rep?.summary || {};
  const biz = rep?.business || { name: 'Pizzeria Feuerstein', address: 'Bremen', phone: '' };

  const fromDE = formatIsoDateDE(adminState.accounting.from || rep?.period?.from) || 'Anfang';
  const toDE = formatIsoDateDE(adminState.accounting.to || rep?.period?.to) || 'Heute';
  const periodLabel = `${fromDE} bis ${toDE}`;

  const typeLabels = {
    buchhalter: 'Buchhaltungs- & Umsatzbericht (Komplett)',
    payments: 'Online-Zahlungen & Gebühren-Auswertung',
    monthly: 'Monats-Umsatzbericht',
    weekly: 'Wochen-Umsatzbericht (KW)',
    details: 'Bestell-Details / Einzelbelege',
  };
  const title = typeLabels[reportType] || 'Buchhaltungs- & Umsatzbericht';
  const subject = `${title} · ${biz.name} · ${periodLabel}`;

  const monthLines = (rep?.monthly || [])
    .slice(0, 12)
    .map((m) => `  - ${m.label}: ${fmtPrice(m.gross_total)} Brutto (${m.orders_count} Bestell. | Bar ${fmtPrice(m.cash_total)} | Karte/Online ${fmtPrice(m.online_card_total)})`);
  const weekLines = (rep?.weekly || [])
    .slice(0, 8)
    .map((w) => `  - ${w.label} (${w.range}): ${fmtPrice(w.gross_total)} Brutto (${w.orders_count} Bestell.)`);

  const lines = [
    name ? `Guten Tag ${name},` : 'Guten Tag,',
    '',
    `hiermit übersende ich Ihnen den aktuellen ${title} für ${biz.name} (${biz.address}).`,
    `Zeitraum: ${periodLabel}`,
    '',
    '=== GESAMT-UMSATZ (OHNE STORNOS) ===',
    `Gültige Bestellungen: ${s.orders_count || 0} (Ø ${fmtPrice(s.avg_order_value || 0)} | Stornos separat: ${s.cancelled_count || 0})`,
    `Gesamt Brutto:        ${fmtPrice(s.gross_total || 0)}`,
    `Gesamt Netto:         ${fmtPrice(s.net_total || 0)}`,
    `Gesamt MwSt.:         ${fmtPrice(s.vat_total || 0)}`,
    `  7 % MwSt. (Speisen): Netto ${fmtPrice(s.net_7 || 0)} | MwSt. ${fmtPrice(s.vat_7 || 0)} | Brutto ${fmtPrice(s.gross_7 || 0)}`,
    `  19 % MwSt. (Getr.):  Netto ${fmtPrice(s.net_19 || 0)} | MwSt. ${fmtPrice(s.vat_19 || 0)} | Brutto ${fmtPrice(s.gross_19 || 0)}`,
    '',
    '=== ZAHLUNGSARTEN ===',
    `Kasse (Barzahlung):   ${fmtPrice(s.cash_total || 0)}`,
    `Karte / Online:       ${fmtPrice(s.online_card_total || 0)}`,
    `Gewährte Rabatte:     -${fmtPrice(s.discount_total || 0)}`,
  ];

  if ((reportType === 'buchhalter' || reportType === 'monthly') && monthLines.length) {
    lines.push('', '=== MONATS-ÜBERSICHT ===', ...monthLines);
  }
  if ((reportType === 'buchhalter' || reportType === 'weekly') && weekLines.length) {
    lines.push('', '=== WOCHEN-ÜBERSICHT (KW) ===', ...weekLines);
  }

  lines.push(
    '',
    'Hinweis: Die dazugehörige Excel-/CSV-Datei wurde heruntergeladen und kann direkt angehängt werden.',
    '',
    'Mit freundlichen Grüßen',
    biz.name,
    biz.phone ? `Tel.: ${biz.phone}` : ''
  );

  return {
    name,
    email,
    reportType,
    subject,
    body: lines.join('\n').trim(),
  };
}

async function sendAccountingEmail(provider = 'auto') {
  if (!adminState.accounting.report) {
    await loadAccountingReport();
  }
  const draft = buildAccountingEmailDraft();
  if (!draft.email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(draft.email)) {
    showToast('Bitte zuerst eine gültige Buchhalter-E-Mail-Adresse eingeben.', true);
    document.getElementById('accAccountantEmail')?.focus();
    return;
  }

  // Name & E-Mail direkt mit speichern
  await saveAccountantContact(true);

  // Passende CSV direkt herunterladen, damit sie sofort angehängt werden kann
  downloadCsvExport(draft.reportType);

  const encTo = encodeURIComponent(draft.email);
  const encSub = encodeURIComponent(draft.subject);
  const encBody = encodeURIComponent(draft.body);

  if (provider === 'gmail') {
    window.open(
      `https://mail.google.com/mail/?view=cm&fs=1&to=${encTo}&su=${encSub}&body=${encBody}`,
      '_blank'
    );
    showToast('Gmail geöffnet & CSV geladen — nur noch CSV anhängen & auf Senden klicken!');
    return;
  }

  if (provider === 'yahoo') {
    window.open(
      `https://compose.mail.yahoo.com/?to=${encTo}&subject=${encSub}&body=${encBody}`,
      '_blank'
    );
    showToast('Yahoo Mail geöffnet & CSV geladen — nur noch CSV anhängen & auf Senden klicken!');
    return;
  }

  if (provider === 'outlook') {
    window.open(
      `https://outlook.live.com/mail/0/deeplink/compose?to=${encTo}&subject=${encSub}&body=${encBody}`,
      '_blank'
    );
    showToast('Outlook geöffnet & CSV geladen — nur noch CSV anhängen & auf Senden klicken!');
    return;
  }

  if (provider === 'webde' || provider === 'gmx') {
    const clipText = `An: ${draft.email}\nBetreff: ${draft.subject}\n\n${draft.body}`;
    try {
      await navigator.clipboard.writeText(clipText);
    } catch (_e) {}
    const url = provider === 'webde' ? 'https://web.de/' : 'https://www.gmx.net/';
    window.open(url, '_blank');
    showToast(`${provider === 'webde' ? 'Web.de' : 'GMX'} geöffnet! E-Mail-Text ist kopiert (Strg+V / Einfügen) & CSV geladen.`);
    return;
  }

  // Standard ('auto'): öffnet sofort die Standard-Mail-App des Geräts (funktioniert mit Web.de, Gmail, Yahoo, Apple Mail, Outlook)
  window.location.href = `mailto:${draft.email}?subject=${encSub}&body=${encBody}`;
  showToast('E-Mail-Programm mit fertigem Bericht geöffnet & CSV heruntergeladen — nur noch Senden klicken!');
}

async function sendAccountingEmailDirectSmtp() {
  if (!adminState.accounting.report) {
    await loadAccountingReport();
  }
  const name = String(document.getElementById('accAccountantName')?.value || '').trim();
  const email = String(document.getElementById('accAccountantEmail')?.value || '').trim();
  const type = String(document.getElementById('accEmailReportType')?.value || 'buchhalter');

  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    showToast('Bitte zuerst eine gültige Buchhalter-E-Mail-Adresse eingeben.', true);
    document.getElementById('accAccountantEmail')?.focus();
    return;
  }

  const btn = document.getElementById('accSmtpSendBtn');
  const prevTxt = btn ? btn.textContent : '';
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Sende E-Mail...';
  }
  try {
    const data = await apiFetch('/api/admin/accounting/send-email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name,
        email,
        type,
        from: adminState.accounting.from || '',
        to: adminState.accounting.to || '',
        include_cancelled: Boolean(document.getElementById('accIncludeCancelled')?.checked),
      }),
    });
    if (data.sent) {
      showToast(`E-Mail inkl. CSV-Anhang (${data.filename}) erfolgreich an ${data.to} gesendet!`);
    } else if (data.smtp_ready === false) {
      showToast('SMTP nicht hinterlegt — öffne direkt dein E-Mail-Programm (CSV wird geladen)...');
      sendAccountingEmail('auto');
    } else {
      showToast(data.error || 'Direktversand fehlgeschlagen.', true);
    }
  } catch (err) {
    showToast(err.message || 'E-Mail konnte nicht gesendet werden.', true);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = prevTxt || 'Direkt senden (mit CSV-Anhang)';
    }
  }
}

// ============================================================
// DELIVERY ZONES & ALLOWED STREETS MANAGEMENT
// ============================================================
async function loadDeliveryZones() {
  const data = await apiFetch('/api/admin/delivery-zones');
  adminState.zones = data.zones || [];
  if (
    (!adminState.selectedZoneZip ||
      !adminState.zones.some((z) => z.zip_code === adminState.selectedZoneZip)) &&
    adminState.zones.length > 0
  ) {
    adminState.selectedZoneZip = adminState.zones[0].zip_code;
  }
  renderDeliveryZones();
  renderSettingsZonesFees();
  if (adminState.selectedZoneZip) {
    await loadZoneStreets(adminState.selectedZoneZip);
  }
}

function renderSettingsZonesFees() {
  const el = document.getElementById('settingsZonesFeesContainer');
  if (!el) return;
  if (!adminState.zones || adminState.zones.length === 0) {
    el.innerHTML = '<p style="color:#6b7280;font-size:13px;">Noch keine PLZ angelegt. Klicke oben auf „+ Neue PLZ hinzufügen“.</p>';
    return;
  }
  el.innerHTML = `
    <div style="overflow-x:auto;">
      <table class="data-table" style="width:100%;font-size:13px;">
        <thead>
          <tr>
            <th>PLZ</th>
            <th>Ort</th>
            <th>Mindestbestellwert (€)</th>
            <th>Liefergebühr (€)</th>
            <th>Status</th>
            <th style="text-align:right;">Aktion</th>
          </tr>
        </thead>
        <tbody>
          ${adminState.zones
            .map(
              (z) => `
            <tr>
              <td><strong>${escapeHtml(z.zip_code)}</strong></td>
              <td>${escapeHtml(z.city)}</td>
              <td>
                <input id="quickMin_${z.id}" type="number" step="0.5" min="0" value="${Number(z.min_order).toFixed(2)}" style="width:92px;padding:6px 8px;border:1px solid #d1d5db;border-radius:6px;font-size:13px;" />
              </td>
              <td>
                <input id="quickFee_${z.id}" type="number" step="0.1" min="0" value="${Number(z.delivery_fee).toFixed(2)}" style="width:92px;padding:6px 8px;border:1px solid #d1d5db;border-radius:6px;font-size:13px;" />
              </td>
              <td>${z.active ? '<span style="color:#047857;font-weight:500;">Aktiv</span>' : '<span style="color:#b91c1c;">Inaktiv</span>'}</td>
              <td style="text-align:right;white-space:nowrap;">
                <button type="button" class="btn btn-primary btn-sm" onclick="saveZoneFeeQuick(${z.id})">Speichern</button>
                <button type="button" class="btn btn-danger-outline btn-sm" onclick="deleteZone(${z.id})" title="PLZ löschen">×</button>
              </td>
            </tr>
          `
            )
            .join('')}
        </tbody>
      </table>
    </div>
  `;
}

async function saveZoneFeeQuick(zoneId) {
  const z = adminState.zones.find((item) => item.id === zoneId);
  if (!z) return;
  const minEl = document.getElementById(`quickMin_${zoneId}`);
  const feeEl = document.getElementById(`quickFee_${zoneId}`);
  const min_order = Number(minEl ? minEl.value : z.min_order);
  const delivery_fee = Number(feeEl ? feeEl.value : z.delivery_fee);
  try {
    await apiFetch(`/api/admin/delivery-zones/${zoneId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        city: z.city,
        min_order,
        delivery_fee,
        active: z.active,
      }),
    });
    await loadDeliveryZones();
    showToast(`Liefergebühr für PLZ ${z.zip_code} gespeichert (${fmtPrice(delivery_fee)})`);
  } catch (err) {
    showToast(err.message);
  }
}

// ============================================================
// ADMIN REVIEWS MANAGEMENT (Search by Order No, Name, Address & Delete)
// ============================================================
async function loadAdminReviews() {
  try {
    const data = await apiFetch('/api/admin/reviews');
    adminState.reviews = data.reviews || [];
    renderAdminReviews();
  } catch (_e) {}
}

function renderAdminReviews() {
  const el = document.getElementById('adminReviewsList');
  if (!el) return;
  const q = ((document.getElementById('adminReviewSearchInput') && document.getElementById('adminReviewSearchInput').value) || '')
    .trim()
    .toLowerCase();

  const filtered = q
    ? (adminState.reviews || []).filter((r) => {
        const hay = `${r.order_number} ${r.customer_name} ${r.order_customer_name} ${r.full_address} ${r.customer_phone} ${r.comment}`.toLowerCase();
        return hay.includes(q);
      })
    : adminState.reviews || [];

  if (filtered.length === 0) {
    el.innerHTML = `<div style="padding:18px;text-align:center;color:#6b7280;font-size:13px;border:1px dashed #d1d5db;border-radius:8px;">${
      q
        ? `Keine Bewertung für „${escapeHtml(q)}“ gefunden.`
        : 'Noch keine Kundenbewertungen vorhanden.'
    }</div>`;
    return;
  }

  el.innerHTML = filtered
    .map((r) => {
      const stars = '★'.repeat(Math.max(0, Math.min(5, Number(r.rating) || 0))) + '☆'.repeat(Math.max(0, 5 - (Number(r.rating) || 0)));
      return `
        <div style="border:1px solid #e5e7eb;border-radius:8px;padding:12px 14px;margin-bottom:8px;display:flex;justify-content:space-between;align-items:flex-start;gap:12px;flex-wrap:wrap;background:#fff;">
          <div style="flex:1;min-width:220px;">
            <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:4px;">
              <strong style="font-size:13.5px;color:#111827;">#${escapeHtml(r.order_number)}</strong>
              <span style="color:#ea580c;font-size:14px;letter-spacing:1px;">${stars}</span>
              <span style="font-size:12px;color:#6b7280;">${formatDateTimeDE(r.created_at)} Uhr</span>
            </div>
            <div style="font-size:13px;color:#1f2937;">
              <strong>Name:</strong> ${escapeHtml(r.customer_name)}${
                r.order_customer_name && r.order_customer_name !== r.customer_name
                  ? ` <span style="color:#6b7280;">(Besteller: ${escapeHtml(r.order_customer_name)})</span>`
                  : ''
              }
              ${r.customer_phone ? ` · <span style="color:#4b5563;">Tel: ${escapeHtml(r.customer_phone)}</span>` : ''}
            </div>
            <div style="font-size:12.5px;color:#4b5563;margin-top:2px;">
              <strong>Adresse:</strong> ${escapeHtml(r.full_address || 'Unbekannt')}
            </div>
            ${
              r.comment
                ? `<div style="margin-top:6px;padding:7px 10px;background:#f9fafb;border-radius:6px;font-size:13px;color:#374151;">„${escapeHtml(r.comment)}“</div>`
                : `<div style="margin-top:4px;font-size:12px;color:#9ca3af;font-style:italic;">(Kein Kommentar hinterlassen)</div>`
            }
          </div>
          <div>
            <button type="button" class="btn btn-danger-outline btn-sm" onclick="deleteAdminReview(${r.id}, '${escapeHtml(r.order_number)}')">
              Bewertung löschen
            </button>
          </div>
        </div>
      `;
    })
    .join('');
}

async function deleteAdminReview(id, orderNumber) {
  if (!confirm(`Bewertung zu Bestellung #${orderNumber} wirklich dauerhaft löschen?`)) return;
  try {
    await apiFetch(`/api/admin/reviews/${id}`, { method: 'DELETE' });
    adminState.reviews = (adminState.reviews || []).filter((r) => r.id !== id);
    renderAdminReviews();
    showToast(`Bewertung #${orderNumber} gelöscht`);
  } catch (err) {
    showToast(err.message);
  }
}

function renderDeliveryZones() {
  const el = document.getElementById('zonesListContainer');
  if (!el) return;
  if (adminState.zones.length === 0) {
    el.innerHTML = '<p style="color:#6b7280;font-size:13px;">Noch keine PLZ angelegt.</p>';
    return;
  }
  el.innerHTML = adminState.zones
    .map(
      (z) => `
    <div class="list-item-btn ${z.zip_code === adminState.selectedZoneZip ? 'active' : ''}" onclick="selectDeliveryZone('${escapeHtml(z.zip_code)}')">
      <div>
        <strong style="font-size:14px;">${escapeHtml(z.zip_code)} ${escapeHtml(z.city)}</strong>
        <div style="font-size:12px;color:#6b7280;">
          ab ${fmtPrice(z.min_order)} · ${fmtPrice(z.delivery_fee)} Lieferung · ${z.street_count} Straßen
          ${!z.active ? ' · <span style="color:#b91c1c;">Inaktiv</span>' : ''}
        </div>
      </div>
      <div style="display:flex;gap:4px;" onclick="event.stopPropagation()">
        <button class="btn btn-sm" onclick="openZoneModal(${z.id})">Bearbeiten</button>
        <button class="btn btn-danger-outline btn-sm" onclick="deleteZone(${z.id})">×</button>
      </div>
    </div>
  `
    )
    .join('');
}

async function selectDeliveryZone(zip) {
  adminState.selectedZoneZip = zip;
  renderDeliveryZones();
  await loadZoneStreets(zip);
}

async function loadZoneStreets(zip) {
  const data = await apiFetch(`/api/admin/delivery-zones/${encodeURIComponent(zip)}/streets`);
  adminState.zoneStreets = data.streets || [];
  const zone = adminState.zones.find((z) => z.zip_code === zip);
  document.getElementById('streetsPanelTitle').textContent = `Erlaubte Straßen in ${zip} ${zone ? zone.city : ''}`;
  document.getElementById('streetsPanelSub').textContent = `${adminState.zoneStreets.length} freigegebene Straßen`;
  renderSelectedZoneStreets();
}

function renderSelectedZoneStreets() {
  const q = (document.getElementById('streetSearchInput').value || '').trim().toLowerCase();
  const filtered = q
    ? adminState.zoneStreets.filter((s) => s.street_name.toLowerCase().includes(q))
    : adminState.zoneStreets;

  const el = document.getElementById('streetsListContainer');
  if (filtered.length === 0) {
    el.innerHTML = '<div style="padding:18px;text-align:center;color:#6b7280;font-size:13px;">Keine Straßen gefunden.</div>';
    return;
  }

  el.innerHTML = filtered
    .slice(0, 300)
    .map(
      (s) => `
    <div class="street-row">
      <span>${escapeHtml(s.street_name)}</span>
      <button class="btn btn-danger-outline btn-sm" onclick="deleteStreet(${s.id})">Entfernen</button>
    </div>
  `
    )
    .join('');
}

function openZoneModal(id = null) {
  const zone = id ? adminState.zones.find((z) => z.id === id) : null;
  document.getElementById('zoneModalTitle').textContent = zone ? `PLZ ${zone.zip_code} bearbeiten` : 'Neue Liefer-PLZ hinzufügen';
  document.getElementById('zoneId').value = zone ? zone.id : '';
  document.getElementById('zoneZip').value = zone ? zone.zip_code : '';
  document.getElementById('zoneZip').disabled = Boolean(zone);
  document.getElementById('zoneCity').value = zone ? zone.city : 'Bremen';
  document.getElementById('zoneMinOrder').value = zone ? zone.min_order : 18.0;
  document.getElementById('zoneFee').value = zone ? zone.delivery_fee : 1.0;
  document.getElementById('zoneActive').checked = zone ? zone.active : true;
  document.getElementById('zoneModalBackdrop').classList.add('open');
}

async function saveZone(e) {
  e.preventDefault();
  const id = document.getElementById('zoneId').value;
  const payload = {
    zip_code: document.getElementById('zoneZip').value.trim(),
    city: document.getElementById('zoneCity').value.trim(),
    min_order: Number(document.getElementById('zoneMinOrder').value),
    delivery_fee: Number(document.getElementById('zoneFee').value),
    active: document.getElementById('zoneActive').checked,
  };
  try {
    if (id) {
      await apiFetch(`/api/admin/delivery-zones/${id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
    } else {
      await apiFetch('/api/admin/delivery-zones', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      adminState.selectedZoneZip = payload.zip_code;
    }
    closeModal('zoneModalBackdrop');
    await loadDeliveryZones();
    showToast('Liefer-PLZ gespeichert');
  } catch (err) {
    showToast(err.message);
  }
}

async function deleteZone(id) {
  if (!confirm('Diese PLZ und alle zugehörigen Straßen wirklich löschen?')) return;
  try {
    await apiFetch(`/api/admin/delivery-zones/${id}`, { method: 'DELETE' });
    await loadDeliveryZones();
    showToast('PLZ gelöscht');
  } catch (err) {
    showToast(err.message);
  }
}

async function addSingleStreet() {
  const zip = adminState.selectedZoneZip;
  const input = document.getElementById('newSingleStreetInput');
  const name = input.value.trim();
  if (!zip || !name) return;
  try {
    await apiFetch(`/api/admin/delivery-zones/${encodeURIComponent(zip)}/streets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ street_name: name }),
    });
    input.value = '';
    await loadDeliveryZones();
    showToast(`Straße „${name}“ hinzugefügt`);
  } catch (err) {
    showToast(err.message);
  }
}

function openBulkStreetModal() {
  if (!adminState.selectedZoneZip) return;
  document.getElementById('bulkStreetTitle').textContent = `Straßen für PLZ ${adminState.selectedZoneZip} einfügen`;
  document.getElementById('bulkStreetsText').value = '';
  document.getElementById('bulkStreetModalBackdrop').classList.add('open');
}

async function saveBulkStreets() {
  const zip = adminState.selectedZoneZip;
  const text = document.getElementById('bulkStreetsText').value.trim();
  if (!zip || !text) return;
  try {
    const res = await apiFetch(`/api/admin/delivery-zones/${encodeURIComponent(zip)}/streets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ streets_text: text }),
    });
    closeModal('bulkStreetModalBackdrop');
    await loadDeliveryZones();
    showToast(`${res.added} neue Straßen hinzugefügt`);
  } catch (err) {
    showToast(err.message);
  }
}

async function deleteStreet(id) {
  try {
    await apiFetch(`/api/admin/delivery-streets/${id}`, { method: 'DELETE' });
    await loadDeliveryZones();
    showToast('Straße entfernt');
  } catch (err) {
    showToast(err.message);
  }
}

// ============================================================
// MENU MANAGEMENT (PREMIUM)
// ============================================================
function getAdminMenuCounts() {
  const cats = (adminState.menu && adminState.menu.categories) || [];
  let total = 0;
  let active = 0;
  let soldout = 0;
  let activeDiscounts = 0;
  cats.forEach((c) => {
    if (Number(c.discount_percent || 0) > 0) activeDiscounts += 1;
    (c.items || []).forEach((it) => {
      total += 1;
      if (it.available) active += 1;
      else soldout += 1;
      if (Number(it.discount_percent || 0) > 0) activeDiscounts += 1;
    });
  });
  return { total, active, soldout, activeDiscounts, catCount: cats.length };
}

async function loadAdminMenu() {
  const data = await apiFetch('/api/admin/menu');
  adminState.menu = data;
  if (!adminState.menuStatusFilter) adminState.menuStatusFilter = 'all';
  if (!adminState.menuSubTab) adminState.menuSubTab = 'catalog';
  if (!adminState.selectedCategoryId && data.categories && data.categories.length > 0) {
    adminState.selectedCategoryId = data.categories[0].id;
  }
  renderAdminMenuStats();
  renderAdminCategories();
  renderAdminMenuItems();
  renderAdminCategoryImagesManager();
  renderAdminItemImagesManager();
  await loadAdminOffers();
  if (adminState.menuSubTab === 'discounts') {
    initDiscountWorkspace();
  }
}

function switchMenuSubTab(subTab, preselectItemId = null) {
  const next = ['discounts', 'offers', 'newsletter'].includes(subTab) ? subTab : 'catalog';
  adminState.menuSubTab = next;
  const bar = document.getElementById('menuSubNavBar');
  if (bar) {
    bar.querySelectorAll('.pro-subnav-tab').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.menuSub === next);
    });
  }
  const catPanel = document.getElementById('menuSubPanelCatalog');
  const discPanel = document.getElementById('menuSubPanelDiscounts');
  const offersPanel = document.getElementById('menuSubPanelOffers');
  const newsletterPanel = document.getElementById('menuSubPanelNewsletter');
  if (catPanel) catPanel.style.display = next === 'catalog' ? 'block' : 'none';
  if (discPanel) discPanel.style.display = next === 'discounts' ? 'block' : 'none';
  if (offersPanel) offersPanel.style.display = next === 'offers' ? 'block' : 'none';
  if (newsletterPanel) newsletterPanel.style.display = next === 'newsletter' ? 'block' : 'none';
  if (next === 'discounts') initDiscountWorkspace(preselectItemId);
  if (next === 'offers') loadAdminOffers();
  if (next === 'newsletter') loadMarketingStudio();
}


let marketingView = 'campaign';
function switchMarketingView(view) {
  marketingView = view;
  document.querySelectorAll('[data-mkt-view]').forEach((b) => b.classList.toggle('active', b.dataset.mktView === view));
  document.querySelectorAll('.mkt-view').forEach((el) => { el.style.display = el.id === `mkt${view[0].toUpperCase()}${view.slice(1)}View` ? 'block' : 'none'; });
  if (view === 'campaign') loadMarketingDrafts();
  if (view === 'contacts') loadMarketingSummary();
}
function previewMarketingDraft() {
  const headline = document.getElementById('mktHeadline')?.value || 'Dein Angebot kommt hier hin';
  const body = document.getElementById('mktBody')?.value || 'Deine Nachricht erscheint hier.';
  document.getElementById('mktPreviewHeadline').textContent = headline;
  document.getElementById('mktPreviewBody').textContent = body;
}
async function loadMarketingStudio() { await loadMarketingDrafts(); await loadMarketingSummary(); }
async function loadMarketingSummary() {
  try {
    const d = await apiFetch('/api/admin/marketing/summary');
    const el = document.getElementById('mktSubscriberCount');
    if (el) el.textContent = `${d.confirmedSubscribers || 0} bestätigte Newsletter-Abonnenten · ${d.pendingSubscribers || 0} unbestätigte Anmeldungen`;
    const stats = document.getElementById('mktStats');
    if (stats) stats.textContent = `${d.drafts || 0} gespeicherte Entwürfe`;
  } catch (e) { const el=document.getElementById('mktSubscriberCount'); if(el) el.textContent=e.message; }
}
async function loadMarketingDrafts() {
  const el = document.getElementById('mktDraftList'); if (!el) return;
  try {
    const d = await apiFetch('/api/admin/marketing/drafts');
    if (!d.drafts?.length) { el.textContent = 'Noch keine Entwürfe gespeichert.'; return; }
    el.innerHTML = d.drafts.map(x => `<div style="padding:10px 0;border-bottom:1px solid #eee"><strong>${escapeHtml(x.name)}</strong><div>${escapeHtml(x.subject)}</div><small>${escapeHtml(x.status)} · ${formatDateTimeDE(x.updated_at)}</small></div>`).join('');
  } catch (e) { el.textContent = e.message; }
}
async function saveMarketingDraft() {
  const payload = {
    name: document.getElementById('mktName')?.value.trim(),
    subject: document.getElementById('mktSubject')?.value.trim(),
    headline: document.getElementById('mktHeadline')?.value.trim(),
    body: document.getElementById('mktBody')?.value.trim(),
  };
  const msg = document.getElementById('mktMessage');
  if (!payload.name || !payload.subject || !payload.body) { msg.textContent = 'Bitte Kampagnenname, Betreff und Nachricht ausfüllen.'; return; }
  try {
    await apiFetch('/api/admin/marketing/drafts', { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(payload) });
    msg.textContent = 'Entwurf sicher gespeichert. Versand bleibt bis zur Einrichtung von Double-Opt-in und Abmeldung deaktiviert.';
    await loadMarketingDrafts(); await loadMarketingSummary();
  } catch(e) { msg.textContent = e.message; }
}

async function loadAdminOffers() {
  try {
    adminState.offers = await apiFetch('/api/admin/offers');
    renderAdminOffersList();
    if (!adminState.offerDraft) newAdminOffer(false);
    renderOfferGroupsEditor();
  } catch (err) {
    const el = document.getElementById('adminOffersList');
    if (el) el.textContent = err.message;
  }
}

function newAdminOffer(render = true) {
  const first = (adminState.menu.categories || []).find((c) => c.items && c.items.length) || (adminState.menu.categories || [])[0];
  adminState.offerDraft = { id: null, name: '', price: '', image_url: '', schedule: { valid_from: '', valid_until: '', weekdays: [] }, config: [{ category_id: first ? Number(first.id) : 0, item_ids: first ? (first.items || []).filter((it) => it.available).map((it) => Number(it.id)) : [], quantity: 1, max_ingredients: 3, ingredient_mode: 'extras' }] };
  const n = document.getElementById('offerName'); const p = document.getElementById('offerPrice');
  if (n) n.value = ''; if (p) p.value = '';
  const imageFile = document.getElementById('offerImageFile'); if (imageFile) imageFile.value = '';
  updateOfferImageUI('');
  updateOfferScheduleInputs(adminState.offerDraft.schedule);
  if (render) renderOfferGroupsEditor();
}

function setOfferField(key, value) {
  if (adminState.offerDraft) adminState.offerDraft[key] = value;
}

function updateOfferImageUI(url = '') {
  const value = String(url || '').trim();
  const urlInput = document.getElementById('offerImageUrl');
  const preview = document.getElementById('offerImagePreview');
  const remove = document.getElementById('offerImageRemove');
  if (urlInput) urlInput.value = value;
  if (preview) { preview.src = value; preview.style.display = value ? 'block' : 'none'; }
  if (remove) remove.style.display = value ? 'inline-flex' : 'none';
}

function setOfferImage(url) {
  if (!adminState.offerDraft) newAdminOffer(false);
  adminState.offerDraft.image_url = String(url || '').trim();
  updateOfferImageUI(adminState.offerDraft.image_url);
}

async function uploadOfferImage() {
  const input = document.getElementById('offerImageFile');
  const file = input && input.files && input.files[0];
  if (!file) return;
  const fd = new FormData();
  fd.append('image', file);
  try {
    const res = await fetch('/api/admin/upload', { method: 'POST', headers: { 'x-admin-token': adminState.token }, body: fd });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Bild-Upload fehlgeschlagen.');
    setOfferImage(data.url);
    showToast('Angebotsbild hochgeladen');
  } catch (err) { showToast(err.message || 'Bild-Upload fehlgeschlagen.'); }
  finally { if (input) input.value = ''; }
}

function updateOfferScheduleInputs(schedule = {}) {
  const draft = adminState.offerDraft;
  if (!draft) return;
  draft.schedule = {
    valid_from: String(schedule.valid_from || ''),
    valid_until: String(schedule.valid_until || ''),
    weekdays: Array.isArray(schedule.weekdays) ? schedule.weekdays.map(Number) : [],
  };
  const from = document.getElementById('offerValidFrom');
  const until = document.getElementById('offerValidUntil');
  if (from) from.value = draft.schedule.valid_from;
  if (until) until.value = draft.schedule.valid_until;
  document.querySelectorAll('.offer-weekday-list input[type="checkbox"]').forEach((input) => {
    input.checked = draft.schedule.weekdays.includes(Number(input.value));
    input.closest('label')?.classList.toggle('selected', input.checked);
  });
}

function setOfferScheduleField(key, value) {
  if (!adminState.offerDraft) return;
  if (!adminState.offerDraft.schedule) adminState.offerDraft.schedule = { valid_from: '', valid_until: '', weekdays: [] };
  adminState.offerDraft.schedule[key] = String(value || '');
}

function toggleOfferWeekday(day, checked) {
  if (!adminState.offerDraft) return;
  if (!adminState.offerDraft.schedule) adminState.offerDraft.schedule = { valid_from: '', valid_until: '', weekdays: [] };
  const days = new Set((adminState.offerDraft.schedule.weekdays || []).map(Number));
  if (checked) days.add(Number(day)); else days.delete(Number(day));
  adminState.offerDraft.schedule.weekdays = Array.from(days).sort((a, b) => a - b);
  const input = document.querySelector(`.offer-weekday-list input[value="${Number(day)}"]`);
  if (input) input.closest('label')?.classList.toggle('selected', checked);
}

function offerScheduleSummary(schedule) {
  const days = ['So','Mo','Di','Mi','Do','Fr','Sa'];
  const parts = [];
  if (schedule && schedule.valid_from) parts.push(`ab ${schedule.valid_from}`);
  if (schedule && schedule.valid_until) parts.push(`bis ${schedule.valid_until}`);
  if (schedule && Array.isArray(schedule.weekdays) && schedule.weekdays.length) parts.push(schedule.weekdays.map((day) => days[Number(day)]).filter(Boolean).join(', '));
  return parts.join(' · ');
}

function addOfferGroup() {
  if (!adminState.offerDraft) newAdminOffer(false);
  const first = (adminState.menu.categories || []).find((c) => c.items && c.items.length) || (adminState.menu.categories || [])[0];
  adminState.offerDraft.config.push({ category_id: first ? Number(first.id) : 0, item_ids: first ? (first.items || []).filter((it) => it.available).map((it) => Number(it.id)) : [], quantity: 1, max_ingredients: 3, ingredient_mode: 'extras' });
  renderOfferGroupsEditor();
}

function offerCategoryHasIngredientChoices(category) {
  return Boolean(category && ['pizza-klassiker','pizza-zusammenstellen','pizza-calzone','pizza-calzone-zusammenstellen','baguette','rollo'].includes(String(category.slug || '').toLowerCase()));
}

function offerCategoryHasFixedPizzaSize(category) {
  return Boolean(category && ['pizza-klassiker','pizza-zusammenstellen','pizza-calzone','pizza-calzone-zusammenstellen'].includes(String(category.slug || '').toLowerCase()));
}

function offerCommonVariantLabels(category, itemIds) {
  const ids = [...new Set((itemIds || []).map(Number))];
  const selected = (category && category.items || []).filter((it) => ids.includes(Number(it.id)));
  if (!selected.length) return [];
  const firstLabels = (selected[0].variants || []).map((v) => String(v.label || '').trim()).filter(Boolean);
  return [...new Set(firstLabels)].filter((label) => selected.every((it) => (it.variants || []).some((v) => String(v.label || '').trim() === label)));
}

function setOfferGroupField(index, key, value) {
  const group = adminState.offerDraft && adminState.offerDraft.config[index];
  if (!group) return;
  if (key === 'category_id') {
    group.category_id = Number(value);
    const cat = (adminState.menu.categories || []).find((c) => Number(c.id) === Number(value));
    group.item_ids = (cat && cat.items || []).filter((it) => it.available).map((it) => Number(it.id));
    group.variant_label = offerCategoryHasFixedPizzaSize(cat) ? (offerCommonVariantLabels(cat, group.item_ids)[0] || '') : '';
    if (!offerCategoryHasIngredientChoices(cat)) { group.max_ingredients = 0; group.ingredient_mode = 'extras'; }
    else if (!Number(group.max_ingredients)) group.max_ingredients = 3;
    renderOfferGroupsEditor();
    return;
  }
  group[key] = key === 'quantity' || key === 'max_ingredients' ? Number(value) : value;
}

function toggleOfferItem(index, itemId, checked, input) {
  const group = adminState.offerDraft.config[index];
  const ids = new Set((group.item_ids || []).map(Number));
  if (checked) ids.add(Number(itemId)); else ids.delete(Number(itemId));
  group.item_ids = Array.from(ids);
  const category = (adminState.menu.categories || []).find((c) => Number(c.id) === Number(group.category_id));
  if (offerCategoryHasFixedPizzaSize(category)) {
    const labels = offerCommonVariantLabels(category, group.item_ids);
    if (!labels.includes(String(group.variant_label || '').trim())) group.variant_label = labels[0] || '';
    renderOfferGroupsEditor();
  } else if (input) {
    const card = input.closest('.offer-product-option');
    if (card) card.classList.toggle('selected', checked);
    const host = document.getElementById('offerGroupsEditor');
    const badge = host && host.querySelectorAll('.offer-config-card')[index]?.querySelector('.offer-products-count');
    if (badge) badge.textContent = `${ids.size} gewählt`;
  }
}

function renderOfferGroupsEditor() {
  const host = document.getElementById('offerGroupsEditor');
  if (!host || !adminState.offerDraft) return;
  const cats = adminState.menu.categories || [];
  host.innerHTML = adminState.offerDraft.config.map((g, idx) => {
    const cat = cats.find((c) => Number(c.id) === Number(g.category_id));
    const items = cat ? (cat.items || []) : [];
    const selectedIds = new Set((g.item_ids || []).map(Number));
    const pizzaSizeLabels = offerCategoryHasFixedPizzaSize(cat) ? offerCommonVariantLabels(cat, g.item_ids) : [];
    if (offerCategoryHasFixedPizzaSize(cat) && !pizzaSizeLabels.includes(String(g.variant_label || '').trim())) g.variant_label = pizzaSizeLabels[0] || '';
    const pizzaSizeControl = offerCategoryHasFixedPizzaSize(cat)
      ? pizzaSizeLabels.length
        ? `<label class="offer-size-control">Pizzagröße im Angebot<select class="offer-editor-select" onchange="setOfferGroupField(${idx},'variant_label',this.value)">${pizzaSizeLabels.map((label) => `<option value="${escapeHtml(label)}" ${String(g.variant_label || '')===label?'selected':''}>${escapeHtml(label)}</option>`).join('')}</select><span class="offer-size-help">Fest im Angebot enthalten – der Kunde kann die Größe nicht ändern.</span></label>`
        : `<div class="offer-size-warning">Keine gemeinsame Pizzagröße gefunden. Wähle nur Gerichte, die dieselbe Größe anbieten.</div>`
      : '';
    const ingredientControls = offerCategoryHasIngredientChoices(cat)
      ? `<label class="offer-editor-field">Maximale Zutaten (0 = keine Zutatenwahl)<select class="offer-editor-select" onchange="setOfferGroupField(${idx},'max_ingredients',this.value)">${Array.from({length:21},(_,i)=>i).map(n=>`<option value="${n}" ${Number(g.max_ingredients)===n?'selected':''}>${n}</option>`).join('')}</select></label>
         <label class="offer-editor-field">Limit zählt<select class="offer-editor-select" onchange="setOfferGroupField(${idx},'ingredient_mode',this.value)"><option value="extras" ${g.ingredient_mode!=='all'?'selected':''}>Nur gewählte Beläge</option><option value="all" ${g.ingredient_mode==='all'?'selected':''}>Inklusive Grundzutaten</option></select></label>`
      : `<div class="offer-no-ingredients-note"><span class="offer-no-ingredients-icon" aria-hidden="true"><svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8.5"/><path d="M8 12h8"/></svg></span><span>Keine Zutatenwahl für ${escapeHtml(cat ? cat.name : 'diese Position')}.</span></div>`;
    return `<section class="offer-config-card">
      <header class="offer-config-head">
        <span class="offer-config-index">${String(idx + 1).padStart(2,'0')}</span>
        <div class="offer-config-title"><strong>${escapeHtml(cat ? cat.name : 'Angebotsposition')}</strong><span>${Number(g.quantity)} ${Number(g.quantity)===1?'Position':'Positionen'} · Artikel und Regeln festlegen</span></div>
        ${adminState.offerDraft.config.length > 1 ? `<button type="button" class="offer-config-remove" onclick="removeOfferGroup(${idx})" aria-label="Position entfernen" title="Position entfernen"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3m3 0-.8 13H6.8L6 7m3 4v5m6-5v5"/></svg></button>` : ''}
      </header>
      <div class="offer-editor-controls">
        <label class="offer-editor-field">Kategorie<select class="offer-editor-select" onchange="setOfferGroupField(${idx},'category_id',this.value)">${cats.map((c) => `<option value="${c.id}" ${Number(c.id)===Number(g.category_id)?'selected':''}>${escapeHtml(c.name)}</option>`).join('')}</select></label>
        <label class="offer-editor-field">Stückzahl<select class="offer-editor-select" onchange="setOfferGroupField(${idx},'quantity',this.value)">${Array.from({length:20},(_,i)=>i+1).map(n=>`<option value="${n}" ${Number(g.quantity)===n?'selected':''}>${n}</option>`).join('')}</select></label>
        ${ingredientControls}
      </div>
      ${pizzaSizeControl}
      <div class="offer-products-head"><div><strong>Gerichte auswählen</strong><span>Mehrere Gerichte derselben Kategorie sind möglich.</span></div><span class="offer-products-count">${selectedIds.size} gewählt</span></div>
      <div class="offer-product-grid">${items.map((it) => {
        const selected = selectedIds.has(Number(it.id));
        const variant = (it.variants || [])[0];
        const thumb = it.image_url
          ? `<img class="offer-product-thumb" src="${escapeHtml(it.image_url)}" alt="" loading="lazy">`
          : `<span class="offer-product-thumb offer-product-thumb-empty" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="M4 12h16M6 12l1.3 7h9.4L18 12M8 12l2-6m6 6-2-6"/></svg></span>`;
        return `<label class="offer-product-option ${selected?'selected':''} ${!it.available?'unavailable':''}">
          <input type="checkbox" ${selected?'checked':''} ${!it.available&&!selected?'disabled':''} onchange="toggleOfferItem(${idx},${Number(it.id)},this.checked,this)">
          ${thumb}<span class="offer-product-copy"><strong>${escapeHtml(it.name)}</strong><small>${!it.available?'Derzeit ausverkauft':variant?`ab ${fmtPrice(variant.price)}`:'Variante folgt'}</small></span>
          <span class="offer-product-check" aria-hidden="true"><svg viewBox="0 0 24 24"><path d="m5 12 4 4L19 6"/></svg></span>
        </label>`;
      }).join('')}</div>
    </section>`;
  }).join('');
}

function removeOfferGroup(index) {
  if (!adminState.offerDraft || adminState.offerDraft.config.length < 2) return;
  adminState.offerDraft.config.splice(index, 1); renderOfferGroupsEditor();
}

function renderAdminOffersList() {
  const host = document.getElementById('adminOffersList');
  if (!host) return;
  const offers = adminState.offers || [];
  host.innerHTML = offers.length ? offers.map((o) => {
    const details = (o.config || []).map((g) => {
      const cat = (adminState.menu.categories || []).find((c) => Number(c.id) === Number(g.category_id));
      const quantity = Number(g.quantity || 0);
      const name = cat && cat.slug === 'pizza-zusammenstellen' ? 'Wunschpizza' : cat ? cat.name : 'Position';
      const size = g.variant_label ? ` · ${escapeHtml(g.variant_label)}` : '';
      return `${quantity} × ${escapeHtml(name)}${size}`;
    }).join(' · ');
    const scheduleText = offerScheduleSummary(o.schedule || {});
    return `<div class="offer-admin-list-row"><div class="offer-admin-list-info"><strong>${escapeHtml(o.name)} · ${fmtPrice(o.price)} <span class="offer-admin-status ${o.active?'is-live':'is-draft'}">${o.active?'Im Kundenmenü':'Entwurf'}</span></strong><small>${details}${scheduleText ? `<br>Gültigkeit: ${escapeHtml(scheduleText)}` : ''}</small></div><div class="offer-admin-list-actions"><button class="btn btn-sm" onclick="editAdminOffer(${o.id})">Bearbeiten</button>${o.active?`<button class="btn btn-sm" onclick="deactivateAdminOffer(${o.id})">Ausblenden</button>`:`<button class="btn btn-sm offer-action-preview" onclick="previewAdminOffer(${o.id})">Vorschau</button>`}<button class="btn btn-sm offer-action-delete" onclick="deleteAdminOffer(${Number(o.id)})" title="Angebot endgültig löschen">Endgültig löschen</button></div></div>`;
  }).join('') : '<p style="color:#64748b;">Noch keine Angebote gespeichert.</p>';
}

function editAdminOffer(id) {
  const offer = (adminState.offers || []).find((o) => Number(o.id) === Number(id));
  if (!offer) return;
  adminState.offerDraft = { id: offer.id, name: offer.name, price: offer.price, image_url: String(offer.image_url || ''), schedule: JSON.parse(JSON.stringify(offer.schedule || {})), config: JSON.parse(JSON.stringify(offer.config || [])) };
  document.getElementById('offerName').value = offer.name;
  document.getElementById('offerPrice').value = offer.price;
  updateOfferImageUI(adminState.offerDraft.image_url);
  const imageFile = document.getElementById('offerImageFile'); if (imageFile) imageFile.value = '';
  updateOfferScheduleInputs(offer.schedule || {});
  renderOfferGroupsEditor();
  document.getElementById('menuSubPanelOffers').scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function getOfferDraftPayload() {
  if (!adminState.offerDraft) newAdminOffer(false);
  adminState.offerDraft.name = document.getElementById('offerName').value.trim();
  adminState.offerDraft.price = Number(document.getElementById('offerPrice').value);
  adminState.offerDraft.image_url = String(document.getElementById('offerImageUrl').value || '').trim();
  return { name: adminState.offerDraft.name, price: adminState.offerDraft.price, image_url: adminState.offerDraft.image_url, config: adminState.offerDraft.config, schedule: adminState.offerDraft.schedule || { valid_from: '', valid_until: '', weekdays: [] } };
}

async function saveAdminOffer(showInMenu = false) {
  try {
    const payload = getOfferDraftPayload();
    let id = adminState.offerDraft.id;
    const response = await apiFetch(id ? `/api/admin/offers/${id}` : '/api/admin/offers', { method: id ? 'PUT' : 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    id = id || response.id;
    if (showInMenu) await apiFetch(`/api/admin/offers/${id}/preview`, { method: 'POST' });
    adminState.offerDraft.id = id;
    await loadAdminOffers();
    showToast(showInMenu ? 'Angebot ist jetzt oben im Kundenmenü sichtbar.' : 'Angebot als Entwurf gespeichert.');
  } catch (err) { showToast(err.message); }
}

async function previewAdminOffer(id) {
  try { await apiFetch(`/api/admin/offers/${id}/preview`, { method: 'POST' }); await loadAdminOffers(); showToast('Angebot ist jetzt oben im Kundenmenü sichtbar.'); }
  catch (err) { showToast(err.message); }
}

async function deactivateAdminOffer(id) {
  try { await apiFetch(`/api/admin/offers/${id}/deactivate`, { method: 'POST' }); await loadAdminOffers(); showToast('Angebot im Kundenmenü ausgeblendet.'); }
  catch (err) { showToast(err.message); }
}

async function deleteAdminOffer(id) {
  const offer = (adminState.offers || []).find((o) => Number(o.id) === Number(id));
  if (!offer) return;
  if (!confirm(`„${offer.name}“ wirklich endgültig löschen? Das kann nicht rückgängig gemacht werden.`)) return;
  try {
    await apiFetch(`/api/admin/offers/${Number(id)}`, { method: 'DELETE' });
    if (adminState.offerDraft && Number(adminState.offerDraft.id) === Number(id)) adminState.offerDraft = null;
    await loadAdminOffers();
    showToast(`„${offer.name}“ endgültig gelöscht.`);
  } catch (err) { showToast(err.message); }
}

function switchSettingsSubTab(group) {
  const next = group || 'general';
  adminState.settingsSubTab = next;
  const bar = document.getElementById('settingsSubNavBar');
  if (bar) {
    bar.querySelectorAll('.pro-subnav-tab').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.cfgTab === next);
    });
  }
  document.querySelectorAll('#tab-settings .cfg-card').forEach((card) => {
    card.style.display = card.dataset.cfgGroup === next ? '' : 'none';
  });
  const saveFooter = document.querySelector('#tab-settings .cfg-save-footer');
  if (saveFooter) {
    saveFooter.style.display = next === 'customers' ? 'none' : 'flex';
  }
  if (next === 'customers') {
    loadAdminCustomers();
  }
}

function setAdminMenuStatusFilter(filter) {
  adminState.menuStatusFilter = filter || 'all';
  const group = document.getElementById('menuStatusFilterGroup');
  if (group) {
    group.querySelectorAll('.menu-filter-pill').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.filter === adminState.menuStatusFilter);
    });
  }
  if (adminState.menuSubTab === 'discounts') {
    switchMenuSubTab('catalog');
  }
  renderAdminMenuItems();
}

function renderAdminMenuStats() {
  const counts = getAdminMenuCounts();
  const sumEl = document.getElementById('menuStatsSummary');
  if (sumEl) {
    sumEl.innerHTML = `
      <button type="button" class="menu-stat-chip" onclick="setAdminMenuStatusFilter('all')">
        <span class="menu-stat-dot neutral"></span>
        <strong>${counts.total}</strong> Gerichte
      </button>
      <button type="button" class="menu-stat-chip" onclick="setAdminMenuStatusFilter('active')">
        <span class="menu-stat-dot green"></span>
        <strong>${counts.active}</strong> aktiv
      </button>
      <button type="button" class="menu-stat-chip ${counts.soldout > 0 ? 'has-soldout' : ''}" onclick="setAdminMenuStatusFilter('soldout')">
        <span class="menu-stat-dot red"></span>
        <strong>${counts.soldout}</strong> heute aus
      </button>
      <button type="button" class="menu-stat-chip ${counts.activeDiscounts > 0 ? 'has-discount' : ''}" onclick="switchMenuSubTab('discounts')">
        <span class="menu-stat-dot orange"></span>
        <strong>${counts.activeDiscounts}</strong> Rabatte aktiv
      </button>
    `;
  }
  const soldBadge = document.getElementById('menuFilterSoldoutCount');
  if (soldBadge) {
    soldBadge.textContent = counts.soldout > 0 ? `(${counts.soldout})` : '';
  }
  const subBadge = document.getElementById('menuDiscountSubBadge');
  if (subBadge) {
    subBadge.textContent = String(counts.activeDiscounts);
    subBadge.style.display = counts.activeDiscounts > 0 ? 'inline-flex' : 'none';
  }
  const enableBtn = document.getElementById('menuEnableAllBtn');
  const enableLbl = document.getElementById('menuEnableAllLabel');
  if (enableBtn) {
    enableBtn.style.display = counts.soldout > 0 ? 'inline-flex' : 'none';
    if (enableLbl) {
      enableLbl.textContent = `Alle aktivieren (${counts.soldout})`;
    }
  }
  const catCountBadge = document.getElementById('menuCatCountBadge');
  if (catCountBadge) {
    catCountBadge.textContent = String(counts.catCount);
  }
}

function renderAdminCategories() {
  const cats = (adminState.menu && adminState.menu.categories) || [];
  const el = document.getElementById('menuCategoriesList');
  if (el) {
    el.innerHTML = cats
      .map((c) => {
        const items = c.items || [];
        const soldOutCount = items.filter((it) => !it.available).length;
        const catDisc = Number(c.discount_percent || 0);
        const isActive = c.id === adminState.selectedCategoryId;
        const thumb = c.image_url
          ? `<img src="${escapeHtml(c.image_url)}" alt="" class="menu-cat-thumb" />`
          : `<span class="menu-cat-thumb-ico" aria-hidden="true"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="8"/><path d="M12 8v8"/><path d="M8 12h8"/></svg></span>`;
        return `
      <div class="menu-cat-row ${isActive ? 'active' : ''}" onclick="selectAdminCategory(${c.id})">
        ${thumb}
        <div class="menu-cat-info">
          <div class="menu-cat-name-line">
            <strong class="menu-cat-name">${escapeHtml(c.name)}</strong>
            ${catDisc > 0 ? `<span class="menu-mini-pill green">-${catDisc}%</span>` : ''}
          </div>
          <div class="menu-cat-meta">
            <span>${items.length} Gerichte</span>
            ${soldOutCount > 0 ? `<span class="menu-mini-pill red">${soldOutCount} aus</span>` : ''}
          </div>
        </div>
        <div class="menu-cat-actions" onclick="event.stopPropagation()">
          <button type="button" class="menu-pro-icon-btn" onclick="openCategoryModal(${c.id})" title="Kategorie bearbeiten" aria-label="Kategorie bearbeiten">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z"/></svg>
          </button>
          <button type="button" class="menu-pro-icon-btn danger" onclick="deleteCategory(${c.id})" title="Kategorie löschen" aria-label="Kategorie löschen">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/></svg>
          </button>
        </div>
      </div>
    `;
      })
      .join('');
  }

  const mobBar = document.getElementById('menuCategoriesMobilePills');
  if (mobBar) {
    mobBar.innerHTML = cats
      .map((c) => {
        const items = c.items || [];
        const soldOutCount = items.filter((it) => !it.available).length;
        const isActive = c.id === adminState.selectedCategoryId;
        return `
      <button type="button" class="menu-mob-cat-pill ${isActive ? 'active' : ''}" onclick="selectAdminCategory(${c.id})">
        <span>${escapeHtml(c.name)}</span>
        <span class="menu-mob-cat-cnt">${items.length}</span>
        ${soldOutCount > 0 ? `<span class="menu-mob-cat-off">${soldOutCount} aus</span>` : ''}
      </button>`;
      })
      .join('');
  }
}

function selectAdminCategory(id) {
  adminState.selectedCategoryId = id;
  if (adminState.menuStatusFilter === 'soldout') {
    adminState.menuStatusFilter = 'all';
    const group = document.getElementById('menuStatusFilterGroup');
    if (group) {
      group.querySelectorAll('.menu-filter-pill').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.filter === 'all');
      });
    }
  }
  renderAdminCategories();
  renderAdminMenuItems();
}

function renderAdminMenuItems() {
  const cats = (adminState.menu && adminState.menu.categories) || [];
  const cat = cats.find((c) => c.id === adminState.selectedCategoryId);
  const heading = document.getElementById('menuItemsHeading');
  const wrap = document.getElementById('menuItemsTableWrap');
  const q = ((document.getElementById('adminMenuSearch') || {}).value || '').trim().toLowerCase();
  const statusFilter = adminState.menuStatusFilter || 'all';
  const showAllCategories = Boolean(q) || statusFilter === 'soldout';

  if (!showAllCategories && !cat) {
    heading.textContent = 'Gerichte';
    wrap.innerHTML = '<div class="menu-empty-state">Bitte links eine Kategorie wählen.</div>';
    return;
  }

  let rows = [];
  if (showAllCategories) {
    cats.forEach((c) => {
      const cDisc = Number(c.discount_percent || 0);
      (c.items || []).forEach((it) => {
        rows.push({ item: it, catName: c.name, catDisc: cDisc });
      });
    });
  } else {
    const cDisc = Number(cat.discount_percent || 0);
    rows = (cat.items || []).map((it) => ({ item: it, catName: cat.name, catDisc: cDisc }));
  }

  if (q) {
    rows = rows.filter(
      ({ item, catName }) =>
        item.name.toLowerCase().includes(q) ||
        (item.description || '').toLowerCase().includes(q) ||
        catName.toLowerCase().includes(q)
    );
  }
  if (statusFilter === 'active') {
    rows = rows.filter(({ item }) => Boolean(item.available));
  } else if (statusFilter === 'soldout') {
    rows = rows.filter(({ item }) => !item.available);
  }

  if (showAllCategories) {
    const label = statusFilter === 'soldout' && !q ? 'Heute ausgeschaltete Gerichte' : `Suchergebnisse (${rows.length})`;
    heading.innerHTML = `${escapeHtml(label)}`;
  } else {
    const catDisc = Number(cat.discount_percent || 0);
    heading.innerHTML = `${escapeHtml(cat.name)}${
      catDisc > 0 ? ` <span class="menu-heading-disc-pill">-${catDisc}% Kategorie</span>` : ''
    }`;
  }

  if (!rows.length) {
    const emptyMsg =
      statusFilter === 'soldout'
        ? 'Aktuell sind alle Gerichte eingeschaltet — nichts ist als „Heute aus“ markiert.'
        : 'Keine passenden Gerichte gefunden.';
    wrap.innerHTML = `<div class="menu-empty-state">${escapeHtml(emptyMsg)}</div>`;
    return;
  }

  wrap.innerHTML = `
    <div class="menu-dish-list">
      ${rows
        .map(({ item: it, catName, catDisc }) => {
          const ownDisc = Number(it.discount_percent || 0);
          const effDisc = ownDisc > 0 ? ownDisc : catDisc;
          const isAvail = Boolean(it.available);
          const isDrink = String(it.image_url || '').includes('/images/drinks/');
          const variantsHtml = (it.variants || [])
            .map((v) => {
              const p = Number(v.price || 0);
              if (effDisc > 0) {
                const newP = p * ((100 - effDisc) / 100);
                return `<span class="menu-price-pill"><span class="menu-price-lbl">${escapeHtml(v.label)}</span><del class="menu-price-old">${fmtPrice(p)}</del><strong class="menu-price-new">${fmtPrice(newP)}</strong></span>`;
              }
              return `<span class="menu-price-pill"><span class="menu-price-lbl">${escapeHtml(v.label)}</span><strong>${fmtPrice(p)}</strong></span>`;
            })
            .join('');
          return `
        <article class="menu-dish-card ${isAvail ? '' : 'is-sold-out'}" data-item-id="${it.id}">
          <label class="menu-dish-photo-wrap" title="Foto ändern (klicken zum Hochladen)">
            ${
              it.image_url
                ? `<img src="${escapeHtml(it.image_url)}" alt="${escapeHtml(it.name)}" class="menu-dish-photo ${isDrink ? 'is-drink' : ''}" />`
                : `<span class="menu-dish-photo-empty" aria-hidden="true"><svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="9" cy="10" r="1.5"/><path d="m21 15-4.5-4.5a1.5 1.5 0 0 0-2.1 0L7 18"/></svg></span>`
            }
            <span class="menu-dish-photo-badge" aria-hidden="true">
              <svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/></svg>
            </span>
            <input type="file" accept="image/*" style="display:none;" onchange="quickUploadItemImage(${it.id}, event)" />
          </label>

          <div class="menu-dish-body">
            <div class="menu-dish-title-row">
              <h4 class="menu-dish-name">${escapeHtml(it.name)}</h4>
              ${!isAvail ? '<span class="menu-status-tag soldout">Heute aus</span>' : ''}
              ${effDisc > 0 ? `<span class="menu-status-tag discount">-${effDisc}%</span>` : ''}
              ${showAllCategories ? `<span class="menu-status-tag cat">${escapeHtml(catName)}</span>` : ''}
            </div>
            ${it.description ? `<p class="menu-dish-desc">${escapeHtml(it.description)}</p>` : ''}
            <div class="menu-dish-prices">${variantsHtml}</div>
          </div>

          <div class="menu-dish-controls">
            <button
              type="button"
              class="dish-avail-toggle ${isAvail ? 'is-on' : 'is-off'}"
              role="switch"
              aria-checked="${isAvail ? 'true' : 'false'}"
              onclick="toggleItemAvailable(${it.id})"
              title="${isAvail ? 'Gericht für heute ausschalten' : 'Gericht wieder aktivieren'}"
            >
              <span class="dish-avail-track"><span class="dish-avail-thumb"></span></span>
              <span class="dish-avail-text">${isAvail ? 'Aktiv' : 'Heute aus'}</span>
            </button>

            <div class="menu-dish-subactions">
              <button type="button" class="menu-pro-icon-btn ${effDisc > 0 ? 'has-disc' : ''}" onclick="switchMenuSubTab('discounts', ${it.id})" title="Rabatt-Aktion für dieses Gericht" aria-label="Rabatt-Aktion für dieses Gericht">
                <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><line x1="19" y1="5" x2="5" y2="19"/><circle cx="6.5" cy="6.5" r="2.5"/><circle cx="17.5" cy="17.5" r="2.5"/></svg>
              </button>
              <button type="button" class="menu-pro-icon-btn" onclick="openItemModal(${it.id})" title="Gericht bearbeiten" aria-label="Gericht bearbeiten">
                <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z"/></svg>
              </button>
              <button type="button" class="menu-pro-icon-btn danger" onclick="deleteItem(${it.id})" title="Gericht löschen" aria-label="Gericht löschen">
                <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/></svg>
              </button>
            </div>
          </div>
        </article>`;
        })
        .join('')}
    </div>
  `;
}

async function saveCategoryDiscount(catId) {
  const inp = document.getElementById(`catDiscountInput_${catId}`);
  const pct = Math.max(0, Math.min(90, Number((inp && inp.value) || 0)));
  try {
    await apiFetch(`/api/admin/categories/${catId}/discount`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ discount_percent: pct }),
    });
    await loadAdminMenu();
    showToast(pct > 0 ? `Kategorie-Rabatt (-${pct}%) gespeichert` : 'Kategorie-Rabatt entfernt');
  } catch (err) {
    showToast(err.message);
  }
}

async function saveItemDiscount(itemId) {
  const inp = document.getElementById(`itemDiscountInput_${itemId}`);
  const pct = Math.max(0, Math.min(90, Number((inp && inp.value) || 0)));
  try {
    await apiFetch(`/api/admin/items/${itemId}/discount`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ discount_percent: pct }),
    });
    await loadAdminMenu();
    showToast(pct > 0 ? `Artikel-Rabatt (-${pct}%) gespeichert` : 'Artikel-Rabatt entfernt');
  } catch (err) {
    showToast(err.message);
  }
}

// ============================================================
// RABATT-AKTION MODAL (EINZELNE GERICHTE ODER GANZE KATEGORIE)
// ============================================================
const discountCampaignState = {
  scope: 'items', // 'items' | 'category'
  selectedItemIds: new Set(),
  percent: 15,
};

function openDiscountCampaignModal(preselectItemId = null) {
  switchMenuSubTab('discounts', preselectItemId);
}

function initDiscountWorkspace(preselectItemId = null) {
  const cats = (adminState.menu && adminState.menu.categories) || [];
  if (preselectItemId) {
    discountCampaignState.scope = 'items';
    discountCampaignState.selectedItemIds = new Set([Number(preselectItemId)]);
  }

  const catFilterEl = document.getElementById('discItemCategoryFilter');
  if (catFilterEl) {
    const prevVal = catFilterEl.value;
    catFilterEl.innerHTML =
      '<option value="all">Alle Kategorien</option>' +
      cats
        .map(
          (c) =>
            `<option value="${c.id}">${escapeHtml(c.name)} (${(c.items || []).length})</option>`
        )
        .join('');
    if (preselectItemId) {
      const ownerCat = cats.find((c) => (c.items || []).some((it) => Number(it.id) === Number(preselectItemId)));
      catFilterEl.value = ownerCat ? String(ownerCat.id) : 'all';
    } else if (prevVal && Array.from(catFilterEl.options).some((o) => o.value === prevVal)) {
      catFilterEl.value = prevVal;
    } else {
      catFilterEl.value = 'all';
    }
  }

  const targetCatEl = document.getElementById('discTargetCategorySelect');
  if (targetCatEl) {
    const prevTarget = targetCatEl.value;
    targetCatEl.innerHTML = cats
      .map((c) => {
        const d = Number(c.discount_percent || 0);
        return `<option value="${c.id}">${escapeHtml(c.name)} (${(c.items || []).length} Gerichte${d > 0 ? ` · aktuell -${d}%` : ''})</option>`;
      })
      .join('');
    if (prevTarget && Array.from(targetCatEl.options).some((o) => o.value === prevTarget)) {
      targetCatEl.value = prevTarget;
    } else if (adminState.selectedCategoryId) {
      targetCatEl.value = String(adminState.selectedCategoryId);
    }
  }

  const pctInput = document.getElementById('discCampaignPctInput');
  if (pctInput) pctInput.value = String(discountCampaignState.percent || 15);

  setDiscountCampaignScope(discountCampaignState.scope || 'items');
  setDiscountCampaignPct(discountCampaignState.percent || 15);
  renderActiveDiscountsList();
}

function setDiscountCampaignScope(scope) {
  discountCampaignState.scope = scope === 'category' ? 'category' : 'items';
  document.querySelectorAll('.disc-scope-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.scope === discountCampaignState.scope);
  });
  const itemsBlock = document.getElementById('discItemsSelectorBlock');
  const catBlock = document.getElementById('discCategorySelectorBlock');
  if (itemsBlock) itemsBlock.style.display = discountCampaignState.scope === 'items' ? 'block' : 'none';
  if (catBlock) catBlock.style.display = discountCampaignState.scope === 'category' ? 'block' : 'none';
  if (discountCampaignState.scope === 'items') {
    renderDiscountItemsPicker();
  }
  renderDiscountLivePreview();
}

function renderDiscountItemsPicker() {
  const listEl = document.getElementById('discItemsPickerList');
  const countEl = document.getElementById('discSelectedCountPill');
  if (countEl) {
    const n = discountCampaignState.selectedItemIds.size;
    countEl.textContent = n === 1 ? '1 ausgewählt' : `${n} ausgewählt`;
    countEl.classList.toggle('has-sel', n > 0);
  }
  if (!listEl) return;

  const cats = (adminState.menu && adminState.menu.categories) || [];
  const catFilterVal = String((document.getElementById('discItemCategoryFilter') || {}).value || 'all');
  const q = String((document.getElementById('discItemSearch') || {}).value || '').trim().toLowerCase();

  const rows = [];
  cats.forEach((c) => {
    if (catFilterVal !== 'all' && String(c.id) !== catFilterVal && !q) return;
    if (catFilterVal !== 'all' && String(c.id) !== catFilterVal && q) {
      // Bei aktiver Suche über alle Kategorien finden, wenn in gewählter Kategorie nichts passt — hier direkt nach Filter
    }
    const catDisc = Number(c.discount_percent || 0);
    (c.items || []).forEach((it) => {
      if (catFilterVal !== 'all' && String(c.id) !== catFilterVal) return;
      if (q && !it.name.toLowerCase().includes(q) && !c.name.toLowerCase().includes(q)) return;
      rows.push({ item: it, catName: c.name, catDisc });
    });
  });

  if (!rows.length) {
    listEl.innerHTML = '<div class="disc-picker-empty">Keine Gerichte gefunden. Wähle „Alle Kategorien“ oder ändere die Suche.</div>';
    return;
  }

  listEl.innerHTML = rows
    .map(({ item: it, catName, catDisc }) => {
      const checked = discountCampaignState.selectedItemIds.has(Number(it.id));
      const ownDisc = Number(it.discount_percent || 0);
      const minPrice = (it.variants || []).length
        ? Math.min(...it.variants.map((v) => Number(v.price || 0)))
        : 0;
      return `
      <label class="disc-picker-row ${checked ? 'is-selected' : ''}" onclick="toggleDiscountItemSelect(${it.id}); return false;">
        <span class="disc-picker-check ${checked ? 'checked' : ''}" aria-hidden="true">
          ${checked ? '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>' : ''}
        </span>
        ${
          it.image_url
            ? `<img src="${escapeHtml(it.image_url)}" alt="" class="disc-picker-thumb" />`
            : `<span class="disc-picker-thumb-empty"></span>`
        }
        <span class="disc-picker-info">
          <strong>${escapeHtml(it.name)}</strong>
          <small>${escapeHtml(catName)}${minPrice > 0 ? ` · ab ${fmtPrice(minPrice)}` : ''}</small>
        </span>
        <span class="disc-picker-tags">
          ${ownDisc > 0 ? `<span class="menu-mini-pill green">-${ownDisc}%</span>` : catDisc > 0 ? `<span class="menu-mini-pill" style="background:#f3efe8;color:#525866;">Kat. -${catDisc}%</span>` : ''}
        </span>
      </label>`;
    })
    .join('');
}

function toggleDiscountItemSelect(itemId) {
  const id = Number(itemId);
  if (discountCampaignState.selectedItemIds.has(id)) {
    discountCampaignState.selectedItemIds.delete(id);
  } else {
    discountCampaignState.selectedItemIds.add(id);
  }
  renderDiscountItemsPicker();
  renderDiscountLivePreview();
}

function clearDiscountSelectedItems() {
  discountCampaignState.selectedItemIds.clear();
  renderDiscountItemsPicker();
  renderDiscountLivePreview();
}

function setDiscountCampaignPct(pct) {
  const clean = Math.max(0, Math.min(90, Math.round(Number(pct || 0))));
  discountCampaignState.percent = clean;
  const inp = document.getElementById('discCampaignPctInput');
  if (inp) inp.value = String(clean);
  document.querySelectorAll('.disc-preset-pill').forEach((btn) => {
    btn.classList.toggle('active', Number(btn.dataset.pct) === clean);
  });
  renderDiscountLivePreview();
}

function onDiscountCampaignPctInput() {
  const inp = document.getElementById('discCampaignPctInput');
  const clean = Math.max(0, Math.min(90, Math.round(Number((inp && inp.value) || 0))));
  discountCampaignState.percent = clean;
  document.querySelectorAll('.disc-preset-pill').forEach((btn) => {
    btn.classList.toggle('active', Number(btn.dataset.pct) === clean);
  });
  renderDiscountLivePreview();
}

function renderDiscountLivePreview() {
  const box = document.getElementById('discLivePreviewBox');
  const applyBtn = document.getElementById('discApplyBtn');
  if (!box) return;
  const cats = (adminState.menu && adminState.menu.categories) || [];
  const pct = discountCampaignState.percent;
  const factor = (100 - pct) / 100;

  if (discountCampaignState.scope === 'category') {
    const cid = Number((document.getElementById('discTargetCategorySelect') || {}).value || 0);
    const cat = cats.find((c) => Number(c.id) === cid);
    if (!cat) {
      box.innerHTML = 'Bitte eine Kategorie wählen.';
      return;
    }
    const sample = (cat.items || [])[0];
    const sampleVar = sample && (sample.variants || [])[0];
    const sampleText =
      sample && sampleVar
        ? `Beispiel: <strong>${escapeHtml(sample.name)}</strong> (${escapeHtml(sampleVar.label)}): <del>${fmtPrice(sampleVar.price)}</del> → <strong class="disc-new-price">${fmtPrice(Number(sampleVar.price) * factor)}</strong>`
        : `${(cat.items || []).length} Gerichte betroffen`;
    box.innerHTML = `
      <div class="disc-preview-title">Kategorie „${escapeHtml(cat.name)}“ (${(cat.items || []).length} Gerichte) · <strong>${pct > 0 ? `-${pct} % Rabatt` : 'Rabatt entfernen (0 %)'}</strong></div>
      <div class="disc-preview-sub">${sampleText}</div>`;
    if (applyBtn) {
      applyBtn.textContent = pct > 0 ? `-${pct} % auf „${cat.name}“ aktivieren` : `Rabatt für „${cat.name}“ entfernen`;
    }
    return;
  }

  const selIds = Array.from(discountCampaignState.selectedItemIds);
  if (!selIds.length) {
    box.innerHTML = '<div class="disc-preview-sub">Wähle oben ein oder mehrere Gerichte aus, um die neue Preis-Vorschau zu sehen.</div>';
    if (applyBtn) applyBtn.textContent = 'Rabatt aktivieren';
    return;
  }

  const allItems = cats.flatMap((c) => c.items || []);
  const selected = selIds.map((id) => allItems.find((it) => Number(it.id) === id)).filter(Boolean);
  const examples = selected.slice(0, 3).map((it) => {
    const v = (it.variants || [])[0];
    if (!v) return `<span>${escapeHtml(it.name)}</span>`;
    return `<span><strong>${escapeHtml(it.name)}</strong> (${escapeHtml(v.label)}): <del>${fmtPrice(v.price)}</del> → <strong class="disc-new-price">${fmtPrice(Number(v.price) * factor)}</strong></span>`;
  });
  const more = selected.length > 3 ? `<span>+ ${selected.length - 3} weitere Gerichte</span>` : '';
  box.innerHTML = `
    <div class="disc-preview-title">${selected.length === 1 ? '1 Gericht' : `${selected.length} Gerichte`} ausgewählt · <strong>${pct > 0 ? `-${pct} % Rabatt` : 'Rabatt entfernen (0 %)'}</strong></div>
    <div class="disc-preview-examples">${examples.join('')}${more}</div>`;
  if (applyBtn) {
    applyBtn.textContent =
      pct > 0
        ? `-${pct} % für ${selected.length === 1 ? '1 Gericht' : `${selected.length} Gerichte`} aktivieren`
        : `Rabatt für ${selected.length} Gericht(e) entfernen`;
  }
}

async function applyDiscountCampaign() {
  const pct = discountCampaignState.percent;
  const valid_from = String((document.getElementById('discValidFrom') || {}).value || '').trim();
  const valid_until = String((document.getElementById('discValidUntil') || {}).value || '').trim();
  if (valid_from && valid_until && valid_until < valid_from) {
    showToast('Das Enddatum darf nicht vor dem Startdatum liegen.');
    return;
  }
  const period = { valid_from, valid_until };
  try {
    if (discountCampaignState.scope === 'category') {
      const cid = Number((document.getElementById('discTargetCategorySelect') || {}).value || 0);
      if (!cid) {
        showToast('Bitte zuerst eine Kategorie wählen.');
        return;
      }
      const res = await apiFetch('/api/admin/discounts/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'category', category_id: cid, discount_percent: pct, ...period }),
      });
      await loadAdminMenu();
      showToast(pct > 0 ? `-${pct} % für Kategorie „${res.name || ''}“ aktiviert` : `Rabatt für Kategorie entfernt`);
    } else {
      const ids = Array.from(discountCampaignState.selectedItemIds);
      if (!ids.length) {
        showToast('Bitte mindestens ein Gericht auswählen.');
        return;
      }
      await apiFetch('/api/admin/discounts/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'items', item_ids: ids, discount_percent: pct, ...period }),
      });
      discountCampaignState.selectedItemIds.clear();
      await loadAdminMenu();
      showToast(
        pct > 0
          ? `-${pct} % für ${ids.length === 1 ? '1 Gericht' : `${ids.length} Gerichte`} aktiviert`
          : `Rabatt für ${ids.length} Gericht(e) entfernt`
      );
    }
  } catch (err) {
    showToast(err.message || 'Rabatt konnte nicht gespeichert werden.');
  }
}

function renderActiveDiscountsList() {
  const el = document.getElementById('discActiveList');
  const clearBtn = document.getElementById('discClearAllBtn');
  if (!el) return;
  const cats = (adminState.menu && adminState.menu.categories) || [];
  const active = [];
  cats.forEach((c) => {
    const cd = Number(c.discount_percent || 0);
    if (cd > 0) {
      active.push({ type: 'category', id: c.id, name: c.name, sub: `Ganze Kategorie (${(c.items || []).length} Gerichte)`, pct: cd, valid_from: c.discount_valid_from || '', valid_until: c.discount_valid_until || '' });
    }
    (c.items || []).forEach((it) => {
      const idisc = Number(it.discount_percent || 0);
      if (idisc > 0) {
        active.push({ type: 'item', id: it.id, name: it.name, sub: `Einzelnes Gericht · ${c.name}`, pct: idisc, valid_from: it.discount_valid_from || '', valid_until: it.discount_valid_until || '' });
      }
    });
  });

  if (clearBtn) clearBtn.style.display = active.length > 0 ? 'inline-flex' : 'none';
  if (!active.length) {
    el.innerHTML = '<div class="disc-active-empty">Aktuell laufen keine Rabatt-Aktionen.</div>';
    return;
  }

  el.innerHTML = active
    .map((a) => {
      const period = [a.valid_from ? `ab ${a.valid_from}` : '', a.valid_until ? `bis ${a.valid_until}` : ''].filter(Boolean).join(' · ');
      return `
    <div class="disc-active-row">
      <div class="disc-active-info">
        <span class="disc-active-badge">-${a.pct}%</span>
        <div>
          <strong>${escapeHtml(a.name)}</strong>
          <small>${escapeHtml(a.sub)}${period ? `<br>Gültigkeit: ${escapeHtml(period)}` : ''}</small>
        </div>
      </div>
      <button type="button" class="disc-remove-btn" onclick="removeSingleDiscount('${a.type}', ${a.id})">Beenden</button>
    </div>`;
    })
    .join('');
}

async function removeSingleDiscount(type, id) {
  try {
    const url = type === 'category' ? `/api/admin/categories/${id}/discount` : `/api/admin/items/${id}/discount`;
    await apiFetch(url, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ discount_percent: 0 }),
    });
    await loadAdminMenu();
    showToast('Rabatt beendet');
  } catch (err) {
    showToast(err.message || 'Konnte Rabatt nicht beenden.');
  }
}

async function clearAllDiscounts() {
  try {
    await apiFetch('/api/admin/discounts/clear-all', { method: 'POST' });
    await loadAdminMenu();
    showToast('Alle Rabatt-Aktionen beendet');
  } catch (err) {
    showToast(err.message || 'Rabatte konnten nicht beendet werden.');
  }
}

function parseOptionGroupTokens(raw) {
  const mapLegacy = {
    pizza: 'pizza_extras',
    dip_included: 'dip_choice',
    dressing: 'dressing_choice',
  };
  return String(raw || '')
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s && s !== 'none')
    .map((s) => mapLegacy[s] || s);
}

function isCheeseCrustCategory(cat) {
  const slug = String((cat && cat.slug) || '').toLowerCase();
  return slug.startsWith('pizza-') && !/calzone|br[oö]tchen/.test(slug);
}

function isCheeseCrustEnabledForCategory(cat) {
  const tokens = parseOptionGroupTokens(cat && cat.option_group);
  if (tokens.includes('cheese_crust')) return true;
  if (tokens.includes('cheese_crust_off') || String((cat && cat.option_group) || '').trim() === 'none') return false;
  return isCheeseCrustCategory(cat); // legacy pizza default
}

function selectedAdminExtraIds(raw, fallbackToAll = false) {
  const value = String(raw == null ? '' : raw).trim();
  if (!value) return fallbackToAll ? new Set((adminState.menu.extrasList || []).filter((x) => !/käserand/i.test(x.name || '')).map((x) => Number(x.id))) : new Set();
  if (value.toLowerCase() === 'none') return new Set();
  return new Set(value.split(',').map((x) => Number(x.trim())).filter((x) => Number.isFinite(x) && x > 0));
}

function renderIngredientAssignmentList(containerId, selectedIds) {
  const host = document.getElementById(containerId);
  if (!host) return;
  const entries = (adminState.menu.extrasList || []).filter((extra) => !/käserand/i.test(extra.name || ''));
  const groups = Object.keys(EXTRA_GROUP_LABELS);
  host.innerHTML = groups.map((groupKey) => {
    const rows = entries.filter((extra) => extra.group_key === groupKey);
    if (!rows.length) return '';
    const className = containerId === 'catIngredientAssignments' ? 'cat-extra-id' : 'item-extra-id';
    return `<fieldset class="ingredient-assignment-group"><legend>${escapeHtml(EXTRA_GROUP_LABELS[groupKey])}</legend><div>${rows.map((extra) => `<label><input type="checkbox" class="${className}" value="${Number(extra.id)}" ${selectedIds.has(Number(extra.id)) ? 'checked' : ''}><span>${escapeHtml(extra.name)}${Number(extra.price || 0) > 0 ? ` <small>+${fmtPrice(extra.price)}</small>` : ''}</span></label>`).join('')}</div></fieldset>`;
  }).join('') || '<p class="ingredient-assignment-empty">Noch keine Zutaten angelegt. Lege sie zuerst oben in „Zutaten verwalten“ an.</p>';
}

function checkedAdminExtraIds(selector) {
  return Array.from(document.querySelectorAll(`${selector}:checked`)).map((input) => Number(input.value)).filter((id) => id > 0);
}

function updateCategoryCheeseCrustVisibility() {
  const box = document.querySelector('#catOptionGroupsBox + .menu-options-special-choice');
  const name = String((document.getElementById('catName') || {}).value || '').toLowerCase();
  const id = Number((document.getElementById('catId') || {}).value || 0);
  const current = (adminState.menu.categories || []).find((c) => Number(c.id) === id);
  const eligible = isCheeseCrustCategory(current) || (!id && /pizza/.test(name) && !/calzone|brotchen|brötchen/.test(name));
  if (box) box.style.display = eligible ? 'block' : 'none';
  if (!eligible) { const toggle = document.getElementById('catCheeseCrustOption'); if (toggle) toggle.checked = false; }
}

function updateItemCheeseCrustVisibility() {
  const box = document.querySelector('#itemCustomOptBox .menu-options-special-choice');
  if (!box) return;
  const catId = Number((document.getElementById('itemCategory') || {}).value || 0);
  const cat = (adminState.menu.categories || []).find((c) => Number(c.id) === catId);
  box.style.display = isCheeseCrustCategory(cat) ? 'block' : 'none';
  if (!isCheeseCrustCategory(cat)) {
    const checkbox = document.getElementById('itemCheeseCrustOption');
    if (checkbox) checkbox.checked = false;
  }
}

function openCategoryModal(id = null) {
  const cat = id ? adminState.menu.categories.find((c) => c.id === id) : null;
  document.getElementById('catModalTitle').textContent = cat ? 'Kategorie bearbeiten' : 'Neue Kategorie';
  document.getElementById('catId').value = cat ? cat.id : '';
  document.getElementById('catName').value = cat ? cat.name : '';
  document.getElementById('catDesc').value = cat ? cat.description || '' : '';
  const imgEl = document.getElementById('catImageUrl');
  if (imgEl) imgEl.value = cat ? cat.image_url || '' : '';
  const tokens = new Set(parseOptionGroupTokens(cat ? cat.option_group : ''));
  const cheeseCrustToggle = document.getElementById('catCheeseCrustOption');
  if (cheeseCrustToggle) cheeseCrustToggle.checked = isCheeseCrustEnabledForCategory(cat);
  const assignedIds = selectedAdminExtraIds(cat ? cat.option_extra_ids : '', !cat || !String(cat.option_extra_ids || '').trim());
  renderIngredientAssignmentList('catIngredientAssignments', assignedIds);
  updateCategoryCheeseCrustVisibility();
  // Abwärtskompatibilität für Baguette falls noch altes Schema
  if (cat && (cat.slug === 'baguette' || /baguette/i.test(cat.name || '')) && !cat.option_group) {
    tokens.add('bread_choice');
    tokens.add('dip_choice');
    tokens.add('pizza_extras');
  }
  document.querySelectorAll('#catOptionGroupsBox .cat-opt-chk').forEach((chk) => {
    chk.checked = tokens.has(chk.value);
  });
  document.getElementById('catSortOrder').value = cat ? cat.sort_order : adminState.menu.categories.length + 1;
  document.getElementById('categoryModalBackdrop').classList.add('open');
}

async function uploadCategoryModalImage(ev) {
  const file = ev.target && ev.target.files && ev.target.files[0];
  if (!file) return;
  try {
    const url = await uploadSingleMediaFile(file);
    const imgEl = document.getElementById('catImageUrl');
    if (imgEl) imgEl.value = url;
    showToast('Kategorie-Bild hochgeladen');
  } catch (err) {
    showToast(err.message);
  } finally {
    ev.target.value = '';
  }
}

async function saveCategory(e) {
  e.preventDefault();
  const id = document.getElementById('catId').value;
  const imgEl = document.getElementById('catImageUrl');
  const selectedOpts = Array.from(document.querySelectorAll('#catOptionGroupsBox .cat-opt-chk:checked')).map((c) => c.value);
  const currentCategory = (adminState.menu.categories || []).find((c) => Number(c.id) === Number(id));
  const cheeseCrustOn = Boolean(document.getElementById('catCheeseCrustOption') && document.getElementById('catCheeseCrustOption').checked);
  if (cheeseCrustOn) selectedOpts.push('cheese_crust');
  else if (isCheeseCrustCategory(currentCategory)) selectedOpts.push('cheese_crust_off');
  const selectedExtraIds = checkedAdminExtraIds('#catIngredientAssignments .cat-extra-id');
  const payload = {
    name: document.getElementById('catName').value.trim(),
    description: document.getElementById('catDesc').value.trim(),
    image_url: imgEl ? imgEl.value.trim() : '',
    option_group: selectedOpts.length ? selectedOpts.join(',') : 'none',
    option_extra_ids: selectedExtraIds.length ? selectedExtraIds.join(',') : 'none',
    sort_order: Number(document.getElementById('catSortOrder').value || 1),
  };
  try {
    await apiFetch(id ? `/api/admin/categories/${id}` : '/api/admin/categories', {
      method: id ? 'PUT' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    closeModal('categoryModalBackdrop');
    await loadAdminMenu();
    showToast('Kategorie gespeichert');
  } catch (err) {
    showToast(err.message);
  }
}

async function deleteCategory(id) {
  if (!confirm('Kategorie und alle enthaltenen Gerichte löschen?')) return;
  await apiFetch(`/api/admin/categories/${id}`, { method: 'DELETE' });
  adminState.selectedCategoryId = null;
  await loadAdminMenu();
  showToast('Kategorie gelöscht');
}

function openItemModal(itemId = null) {
  const catSelect = document.getElementById('itemCategory');
  catSelect.innerHTML = (adminState.menu.categories || [])
    .map((c) => `<option value="${c.id}">${escapeHtml(c.name)}</option>`)
    .join('');

  let found = null;
  if (itemId) {
    for (const c of adminState.menu.categories || []) {
      const m = (c.items || []).find((it) => it.id === itemId);
      if (m) {
        found = m;
        break;
      }
    }
  }

  document.getElementById('itemModalTitle').textContent = found ? 'Gericht bearbeiten' : 'Neues Gericht';
  document.getElementById('itemId').value = found ? found.id : '';
  catSelect.value = found ? found.category_id : adminState.selectedCategoryId || '';
  document.getElementById('itemName').value = found ? found.name : '';
  document.getElementById('itemDesc').value = found ? found.description || '' : '';
  document.getElementById('itemNote').value = found ? found.note || '' : '';
  const woEl = document.getElementById('itemWinOrderNo');
  if (woEl) woEl.value = found ? found.winorder_article_no || '' : '';
  document.getElementById('itemImageUrl').value = found ? found.image_url || '' : '';
  document.getElementById('itemPopular').checked = Boolean(found && found.popular);
  document.getElementById('itemSpicy').checked = Boolean(found && found.spicy);
  document.getElementById('itemVegetarian').checked = Boolean(found && found.vegetarian);
  document.getElementById('itemAvailable').checked = found ? Boolean(found.available) : true;

  const hasCustomOpts = Boolean(found && found.option_group && String(found.option_group).trim() !== '');
  const toggleEl = document.getElementById('itemCustomOptToggle');
  if (toggleEl) toggleEl.checked = hasCustomOpts;
  const itemTokens = new Set(parseOptionGroupTokens(found ? found.option_group : ''));
  document.querySelectorAll('#itemCustomOptBox .item-opt-chk').forEach((chk) => {
    chk.checked = itemTokens.has(chk.value);
  });
  const selectedCategory = (adminState.menu.categories || []).find((c) => Number(c.id) === Number(catSelect.value));
  const itemCheese = document.getElementById('itemCheeseCrustOption');
  if (itemCheese) {
    const explicitCheese = itemTokens.has('cheese_crust');
    const explicitOff = itemTokens.has('cheese_crust_off') || (found && String(found.option_group || '').trim() === 'none');
    itemCheese.checked = explicitCheese || (!explicitOff && isCheeseCrustEnabledForCategory(selectedCategory));
  }
  const inheritedIds = selectedAdminExtraIds(selectedCategory ? selectedCategory.option_extra_ids : '', !selectedCategory || !String(selectedCategory.option_extra_ids || '').trim());
  const chosenIds = found && String(found.option_extra_ids || '').trim()
    ? selectedAdminExtraIds(found.option_extra_ids)
    : inheritedIds;
  renderIngredientAssignmentList('itemIngredientAssignments', chosenIds);
  updateItemCheeseCrustVisibility();
  toggleItemCustomOptionsBox();

  const editor = document.getElementById('variantsEditor');
  editor.innerHTML = '';
  const variants = found && found.variants && found.variants.length ? found.variants : [{ label: 'Standard', price: 9.0 }];
  variants.forEach((v) => addVariantRow(v.label, v.price));
  document.getElementById('itemModalBackdrop').classList.add('open');
}

function toggleItemCustomOptionsBox() {
  const on = Boolean(document.getElementById('itemCustomOptToggle') && document.getElementById('itemCustomOptToggle').checked);
  const box = document.getElementById('itemCustomOptBox');
  const hint = document.getElementById('itemCustomOptHint');
  if (box) box.style.display = on ? 'flex' : 'none';
  if (hint) hint.style.display = on ? 'none' : 'block';
}

function addVariantRow(label = '', price = '') {
  const row = document.createElement('div');
  row.style.cssText = 'display:flex;gap:8px;align-items:center;';
  row.innerHTML = `
    <input class="var-label" value="${escapeHtml(label)}" placeholder="z. B. Ø 32 cm" style="flex:1;padding:7px 10px;border:1px solid #d1d5db;border-radius:7px;font-size:13px;" />
    <input class="var-price" type="number" step="0.10" value="${price}" placeholder="Preis €" style="width:110px;padding:7px 10px;border:1px solid #d1d5db;border-radius:7px;font-size:13px;" />
    <button type="button" class="btn btn-danger-outline btn-sm" onclick="this.parentElement.remove()">×</button>
  `;
  document.getElementById('variantsEditor').appendChild(row);
}

async function uploadItemImage() {
  const fileInput = document.getElementById('itemImageFile');
  if (!fileInput.files || !fileInput.files[0]) return;
  const fd = new FormData();
  fd.append('image', fileInput.files[0]);
  try {
    const res = await fetch('/api/admin/upload', {
      method: 'POST',
      headers: { 'x-admin-token': adminState.token },
      body: fd,
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Upload fehlgeschlagen');
    document.getElementById('itemImageUrl').value = data.url;
    showToast('Bild hochgeladen');
  } catch (err) {
    showToast(err.message);
  }
}

async function quickUploadItemImage(itemId, ev) {
  const file = ev.target && ev.target.files && ev.target.files[0];
  if (!file) return;
  try {
    const url = await uploadSingleMediaFile(file);
    await apiFetch(`/api/admin/items/${itemId}/image`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ image_url: url }),
    });
    await loadAdminMenu();
    showToast('Artikelbild hochgeladen & sofort aktiv');
  } catch (err) {
    showToast(err.message);
  } finally {
    ev.target.value = '';
  }
}

async function saveItem(e) {
  e.preventDefault();
  const id = document.getElementById('itemId').value;
  const variants = Array.from(document.querySelectorAll('#variantsEditor > div'))
    .map((row) => ({
      label: row.querySelector('.var-label').value.trim() || 'Standard',
      price: Number(row.querySelector('.var-price').value || 0),
    }))
    .filter((v) => v.price >= 0);

  const useCustomOpts = Boolean(
    document.getElementById('itemCustomOptToggle') && document.getElementById('itemCustomOptToggle').checked
  );
  let itemOptionGroup = '';
  let itemExtraIds = '';
  if (useCustomOpts) {
    const sel = Array.from(document.querySelectorAll('#itemCustomOptBox .item-opt-chk:checked')).map((c) => c.value);
    const selectedCategory = (adminState.menu.categories || []).find((c) => Number(c.id) === Number(document.getElementById('itemCategory').value));
    const cheeseEnabled = Boolean(document.getElementById('itemCheeseCrustOption') && document.getElementById('itemCheeseCrustOption').checked);
    if (cheeseEnabled) sel.push('cheese_crust');
    else if (isCheeseCrustCategory(selectedCategory) && isCheeseCrustEnabledForCategory(selectedCategory)) sel.push('cheese_crust_off');
    itemOptionGroup = sel.length ? sel.join(',') : 'none';
    const selectedIds = checkedAdminExtraIds('#itemIngredientAssignments .item-extra-id');
    itemExtraIds = selectedIds.length ? selectedIds.join(',') : 'none';
  }

  const payload = {
    category_id: Number(document.getElementById('itemCategory').value),
    name: document.getElementById('itemName').value.trim(),
    description: document.getElementById('itemDesc').value.trim(),
    note: document.getElementById('itemNote').value.trim(),
    winorder_article_no: (document.getElementById('itemWinOrderNo') ? document.getElementById('itemWinOrderNo').value.trim() : ''),
    image_url: document.getElementById('itemImageUrl').value.trim(),
    popular: document.getElementById('itemPopular').checked,
    spicy: document.getElementById('itemSpicy').checked,
    vegetarian: document.getElementById('itemVegetarian').checked,
    available: document.getElementById('itemAvailable').checked,
    option_group: itemOptionGroup,
    option_extra_ids: itemExtraIds,
    variants,
  };

  try {
    await apiFetch(id ? `/api/admin/items/${id}` : '/api/admin/items', {
      method: id ? 'PUT' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    closeModal('itemModalBackdrop');
    await loadAdminMenu();
    showToast('Gericht gespeichert');
  } catch (err) {
    showToast(err.message);
  }
}

async function toggleItemAvailable(id) {
  try {
    const res = await apiFetch(`/api/admin/items/${id}/toggle`, { method: 'PATCH' });
    await loadAdminMenu();
    const label = res && res.name ? `„${res.name}“` : 'Gericht';
    showToast(
      res && res.available
        ? `${label} wieder aktiv (im Shop bestellbar)`
        : `${label} für heute ausgeschaltet (Ausverkauft)`
    );
  } catch (err) {
    showToast(err.message || 'Status konnte nicht geändert werden.');
  }
}

async function enableAllMenuItems() {
  try {
    await apiFetch('/api/admin/items/enable-all', { method: 'POST' });
    await loadAdminMenu();
    showToast('Alle Gerichte wieder eingeschaltet');
  } catch (err) {
    showToast(err.message || 'Gerichte konnten nicht aktiviert werden.');
  }
}

async function deleteItem(id) {
  if (!confirm('Gericht wirklich löschen?')) return;
  await apiFetch(`/api/admin/items/${id}`, { method: 'DELETE' });
  await loadAdminMenu();
  showToast('Gericht gelöscht');
}

const EXTRA_GROUP_LABELS = {
  pizza_extras: 'Saucen & Extrazutaten',
  bread_choice: 'Brot-Auswahl (Pflicht)',
  dip_choice: 'Dip inkl. (Pflicht)',
  dip_extra: 'Extra Dip',
  dressing_choice: 'Dressing (Pflicht)',
};

function isSauceExtraName(name) {
  return /hollandaise|curry|bbq|barbecue|sauce|soße|sosse/i.test(String(name || ''));
}

function sauceSortRank(name) {
  const n = String(name || '').toLowerCase();
  if (n.includes('hollandaise')) return 1;
  if (n.includes('curry')) return 2;
  if (n.includes('bbq') || n.includes('barbecue')) return 3;
  if (isSauceExtraName(n)) return 4;
  return 10;
}

function openExtrasManagerModal() {
  const s = document.getElementById('extrasManagerSearch');
  const f = document.getElementById('extrasManagerFilter');
  if (s) s.value = '';
  if (f) f.value = 'all';
  renderExtrasManager();
  document.getElementById('extrasModalBackdrop').classList.add('open');
}

function focusCheeseCrustPrice() {
  const search = document.getElementById('extrasManagerSearch');
  const filter = document.getElementById('extrasManagerFilter');
  if (search) search.value = 'Käserand';
  if (filter) filter.value = 'all';
  renderExtrasManager();
  const row = document.querySelector('.extras-manager-row.is-cheese-crust');
  if (row) {
    row.scrollIntoView({ behavior: 'smooth', block: 'center' });
    const sizeWrap = row.querySelector('.extras-row-size-prices');
    const sizePrice = sizeWrap && getComputedStyle(sizeWrap).display !== 'none' ? sizeWrap.querySelector('input') : null;
    const price = sizePrice || row.querySelector('input[type="number"]');
    if (price) price.focus({ preventScroll: true });
  } else {
    showToast('Noch kein Käserand-Eintrag vorhanden. Bitte zuerst „Käserand“ als Pizza-Zutat anlegen.');
  }
}

function renderExtrasManager() {
  const el = document.getElementById('extrasManagerList');
  if (!el) return;
  const q = String((document.getElementById('extrasManagerSearch') || {}).value || '').trim().toLowerCase();
  const filterGrp = String((document.getElementById('extrasManagerFilter') || {}).value || 'all');

  let list = (adminState.menu.extrasList || []).slice();
  if (filterGrp !== 'all') list = list.filter((ex) => ex.group_key === filterGrp);
  if (q) {
    list = list.filter((ex) => String(ex.name || '').toLowerCase().includes(q) || String(EXTRA_GROUP_LABELS[ex.group_key] || ex.group_key).toLowerCase().includes(q));
  }

  const groupRank = { pizza_extras: 1, bread_choice: 2, dip_choice: 3, dip_extra: 4, dressing_choice: 5 };
  list.sort((a, b) => {
    const ga = groupRank[a.group_key] || 9;
    const gb = groupRank[b.group_key] || 9;
    if (ga !== gb) return ga - gb;
    if (a.group_key === 'pizza_extras') {
      const sa = sauceSortRank(a.name);
      const sb = sauceSortRank(b.name);
      if (sa !== sb) return sa - sb;
    }
    return (a.sort_order || 0) - (b.sort_order || 0) || a.id - b.id;
  });

  if (!list.length) {
    el.innerHTML = '<div style="padding:18px;text-align:center;color:#64748b;font-size:13px;">Keine passenden Einträge gefunden.</div>';
    return;
  }

  const groupOptions = Object.entries(EXTRA_GROUP_LABELS).map(([key, label]) => `<option value="${escapeHtml(key)}">${escapeHtml(label)}</option>`).join('');
  el.innerHTML = list.map((ex) => {
    const isCheeseCrust = /käserand/i.test(ex.name || '');
    const isSauce = ex.group_key === 'pizza_extras' && isSauceExtraName(ex.name);
    const isPizzaExtra = ex.group_key === 'pizza_extras';
    const mode = ex.price_mode === 'sizes' ? 'sizes' : 'standard';
    return `<article class="extras-manager-row ${isCheeseCrust ? 'is-cheese-crust' : isSauce ? 'is-sauce' : ''}">
      <div class="extras-manager-row-head"><div class="extras-manager-item-title"><strong>${escapeHtml(ex.name)}</strong><span>${escapeHtml(EXTRA_GROUP_LABELS[ex.group_key] || ex.group_key)}</span></div>${isCheeseCrust ? '<span class="extras-cheese-badge">SEPARATER KÄSERAND-PREIS</span>' : isSauce ? '<span class="extras-sauce-badge">SAUCE</span>' : ''}</div>
      <div class="extras-manager-row-controls">
        <label class="extras-row-name">Name<input id="extraName_${Number(ex.id)}" value="${escapeHtml(ex.name)}" maxlength="100"></label>
        <label class="extras-row-group">Optionstyp<select id="extraGroup_${Number(ex.id)}" onchange="toggleExtraPriceFields(${Number(ex.id)})">${groupOptions.replace(`value="${escapeHtml(ex.group_key)}"`, `value="${escapeHtml(ex.group_key)}" selected`)}</select></label>
        <label class="extras-row-mode" id="extraModeWrap_${Number(ex.id)}" style="display:${isPizzaExtra ? 'flex' : 'none'};">Preismodell<select id="extraMode_${Number(ex.id)}" onchange="toggleExtraPriceFields(${Number(ex.id)})"><option value="standard" ${mode === 'standard' ? 'selected' : ''}>Standardpreis</option><option value="sizes" ${mode === 'sizes' ? 'selected' : ''}>Pizza-Größenpreise</option></select></label>
        <label class="extras-row-price">${isPizzaExtra && mode === 'sizes' ? 'Standard / andere Gerichte (€)' : 'Preis (Standard) (€)'}<input id="extraPrice_${Number(ex.id)}" type="number" step="0.10" min="0" value="${Number(ex.price || 0).toFixed(2)}">${isCheeseCrust ? '<small class="extras-price-help">Bei Größenpreisen gilt der Standardwert für andere Gerichte.</small>' : ''}</label>
        <div class="extras-row-size-prices" id="extraSizeWrap_${Number(ex.id)}" style="display:${isPizzaExtra && mode === 'sizes' ? 'grid' : 'none'};">
          <label>26 cm (€)<input id="extraPrice26_${Number(ex.id)}" type="number" step="0.10" min="0" placeholder="Standard" value="${ex.price_26 == null ? '' : Number(ex.price_26).toFixed(2)}"></label>
          <label>32 cm (€)<input id="extraPrice32_${Number(ex.id)}" type="number" step="0.10" min="0" placeholder="Standard" value="${ex.price_32 == null ? '' : Number(ex.price_32).toFixed(2)}"></label>
          <label>40 cm (€)<input id="extraPrice40_${Number(ex.id)}" type="number" step="0.10" min="0" placeholder="Standard" value="${ex.price_40 == null ? '' : Number(ex.price_40).toFixed(2)}"></label>
        </div>
        <button type="button" class="btn btn-sm extras-save-btn" onclick="saveExtraPrice(${Number(ex.id)})" title="Änderungen speichern"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m5 12 4 4L19 6"/></svg><span>Speichern</span></button>
        <button type="button" class="btn btn-sm extras-delete-btn" onclick="deleteExtra(${Number(ex.id)})" title="Diese Auswahl löschen"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9 7V4h6v3m3 0-.8 13H6.8L6 7m3 4v5m6-5v5"/></svg><span>Löschen</span></button>
      </div>
    </article>`;
  }).join('');
}

function toggleNewExtraPriceFields() {
  const group = (document.getElementById('newExtraGroup') || {}).value || 'pizza_extras';
  const modeWrap = document.getElementById('newExtraModeWrap');
  const modeSelect = document.getElementById('newExtraPriceMode');
  const sizeWrap = document.getElementById('newExtraSizePriceFields');
  const stdLabel = document.getElementById('newExtraStandardLabel');
  const isPizza = group === 'pizza_extras';
  if (modeWrap) modeWrap.style.display = isPizza ? 'flex' : 'none';
  if (!isPizza && modeSelect) modeSelect.value = 'standard';
  if (sizeWrap) sizeWrap.style.display = isPizza && modeSelect && modeSelect.value === 'sizes' ? 'grid' : 'none';
  if (stdLabel) stdLabel.textContent = isPizza && modeSelect && modeSelect.value === 'sizes' ? 'Standardpreis / andere Gerichte (€)' : 'Preis (Standard) (€)';
}

function toggleExtraPriceFields(id) {
  const group = (document.getElementById(`extraGroup_${id}`) || {}).value || '';
  const modeWrap = document.getElementById(`extraModeWrap_${id}`);
  const mode = document.getElementById(`extraMode_${id}`);
  const sizeWrap = document.getElementById(`extraSizeWrap_${id}`);
  const priceLabel = document.querySelector(`#extraPrice_${id}`)?.closest('label');
  const isPizza = group === 'pizza_extras';
  if (modeWrap) modeWrap.style.display = isPizza ? 'flex' : 'none';
  if (sizeWrap) sizeWrap.style.display = isPizza && mode && mode.value === 'sizes' ? 'grid' : 'none';
  if (priceLabel && isPizza && mode && mode.value === 'sizes') priceLabel.firstChild.textContent = 'Standard / andere Gerichte (€)';
  else if (priceLabel) priceLabel.firstChild.textContent = 'Preis (Standard) (€)';
}

function nullableExtraPrice(id) {
  const input = document.getElementById(id);
  if (!input || String(input.value).trim() === '') return null;
  const n = Number(input.value);
  return Number.isFinite(n) ? Math.max(0, n) : null;
}

async function saveExtraPrice(id) {
  const nameEl = document.getElementById(`extraName_${id}`);
  const groupEl = document.getElementById(`extraGroup_${id}`);
  const priceEl = document.getElementById(`extraPrice_${id}`);
  const modeEl = document.getElementById(`extraMode_${id}`);
  if (!priceEl || !nameEl || !groupEl) return;
  const name = nameEl.value.trim();
  if (!name) { showToast('Bitte einen Namen für die Auswahl eingeben.'); nameEl.focus(); return; }
  const group_key = groupEl.value;
  const price = Math.max(0, Number(priceEl.value || 0));
  try {
    await apiFetch(`/api/admin/extras/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name, group_key, price,
        price_mode: group_key === 'pizza_extras' && modeEl ? modeEl.value : 'standard',
        price_26: nullableExtraPrice(`extraPrice26_${id}`),
        price_32: nullableExtraPrice(`extraPrice32_${id}`),
        price_40: nullableExtraPrice(`extraPrice40_${id}`),
      }),
    });
    await loadAdminMenu();
    renderExtrasManager();
    showToast('Name, Gruppe und Preise gespeichert');
  } catch (err) {
    showToast(err.message);
  }
}

async function addNewExtra() {
  const name = document.getElementById('newExtraName').value.trim();
  if (!name) return;
  const grp = document.getElementById('newExtraGroup').value;
  const modeEl = document.getElementById('newExtraPriceMode');
  const price = Math.max(0, Number(document.getElementById('newExtraPrice').value || 0));
  await apiFetch('/api/admin/extras', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      group_key: grp,
      name,
      price,
      price_mode: grp === 'pizza_extras' && modeEl ? modeEl.value : 'standard',
      price_26: nullableExtraPrice('newExtraPrice26'),
      price_32: nullableExtraPrice('newExtraPrice32'),
      price_40: nullableExtraPrice('newExtraPrice40'),
    }),
  });
  document.getElementById('newExtraName').value = '';
  ['newExtraPrice26','newExtraPrice32','newExtraPrice40'].forEach((id) => { const e = document.getElementById(id); if (e) e.value = ''; });
  await loadAdminMenu();
  renderExtrasManager();
  showToast('Option / Zutat hinzugefügt');
}
async function deleteExtra(id) {
  if (!confirm('Diese Zutat / Option wirklich löschen?')) return;
  await apiFetch(`/api/admin/extras/${id}`, { method: 'DELETE' });
  await loadAdminMenu();
  renderExtrasManager();
  showToast('Eintrag gelöscht');
}

async function resetDefaultMenu() {
  if (!confirm('Speisekarte auf die Standard-Karte von Pizzeria Feuerstein zurücksetzen?')) return;
  await apiFetch('/api/admin/menu/reset', { method: 'POST' });
  await loadAdminMenu();
  showToast('Standard-Speisekarte wiederhergestellt');
}

// ============================================================
// STATS & SETTINGS
// ============================================================
async function loadStats() {
  try {
    const data = await apiFetch('/api/admin/stats');
    adminState.stats = data;
    const totalCount = data.total_count ?? data.totalOrders ?? 0;
    const totalRev = data.total_revenue ?? data.totalRevenue ?? 0;
    const todayCount = data.today_count ?? data.todayOrders ?? 0;
    const todayRev = data.today_revenue ?? data.todayRevenue ?? 0;

    document.getElementById('statsSummaryRow').innerHTML = `
      <div class="clean-kpi-card accent-red">
        <div class="clean-kpi-lbl">Gesamtumsatz</div>
        <div class="clean-kpi-val">${fmtPrice(totalRev)}</div>
        <div class="clean-kpi-sub">Alle gültigen Bestellungen</div>
      </div>
      <div class="clean-kpi-card">
        <div class="clean-kpi-lbl">Bestellungen gesamt</div>
        <div class="clean-kpi-val">${totalCount}</div>
        <div class="clean-kpi-sub">Erfolgreich abgeschlossen</div>
      </div>
      <div class="clean-kpi-card accent-green">
        <div class="clean-kpi-lbl">Umsatz heute</div>
        <div class="clean-kpi-val">${fmtPrice(todayRev)}</div>
        <div class="clean-kpi-sub">Aktueller Betriebstag</div>
      </div>
      <div class="clean-kpi-card">
        <div class="clean-kpi-lbl">Bestellungen heute</div>
        <div class="clean-kpi-val">${todayCount}</div>
        <div class="clean-kpi-sub">Eingegangen heute</div>
      </div>
    `;
    const topEl = document.getElementById('topItemsList');
    const items = data.top_items || data.topItems || [];
    const maxQty = Math.max(...items.map((it) => Number(it.total_qty ?? it.qty ?? 0)), 1);
    topEl.innerHTML = items.length
      ? `<div class="ultra-top-list">${items
          .map((it, idx) => {
            const qty = Number(it.total_qty ?? it.qty ?? 0);
            const sales = Number(it.total_sales ?? it.revenue ?? 0);
            const pct = Math.max(8, Math.round((qty / maxQty) * 100));
            const rankCls = idx === 0 ? 'gold' : idx === 1 ? 'silver' : idx === 2 ? 'bronze' : '';
            return `
          <div class="ultra-top-row">
            <span class="ultra-rank ${rankCls}">${idx + 1}</span>
            <div class="ultra-top-main">
              <div class="ultra-top-line">
                <strong>${escapeHtml(it.item_name)}</strong>
                <span>${qty}× verkauft · <b>${fmtPrice(sales)}</b></span>
              </div>
              <div class="ultra-top-bar"><i style="width:${pct}%;"></i></div>
            </div>
          </div>`;
          })
          .join('')}</div>`
      : '<p style="color:#6b7280;font-size:13px;padding:12px 0;">Noch keine Bestelldaten vorhanden.</p>';
  } catch (_e) {}
  await loadStatsCharts();
}

// ============================================================
// INTERAKTIVE UMSATZ-GRAFIKEN (WÖCHENTLICH / MONATLICH / JÄHRLICH)
// ============================================================
function fmtCompactEuro(val) {
  const n = Number(val || 0);
  if (n >= 10000) return `${(n / 1000).toFixed(1).replace('.', ',')}k €`;
  return `${Math.round(n).toLocaleString('de-DE')} €`;
}

function shortPeriodLabel(bucket, mode) {
  if (mode === 'yearly') return bucket.key || bucket.label;
  if (mode === 'weekly') return (bucket.label || '').split(' / ')[0] || bucket.key;
  if (mode === 'monthly') {
    const parts = String(bucket.label || '').split(' ');
    return parts.length >= 2 ? `${parts[0].slice(0, 3)} ${parts[1].slice(2)}` : bucket.label;
  }
  return String(bucket.label || '').slice(0, 5);
}

function buildInteractiveBarChartHtml({ buckets, mode = 'monthly', metric = 'gross', selectedKey = null, targetPrefix = 'stats' }) {
  // Chronologisch (älteste links -> neueste rechts), max 14 Balken für klare Lesbarkeit
  const ordered = (buckets || []).slice(0, 14).reverse();
  if (!ordered.length) {
    return `<div class="chart-empty">Noch keine Umsätze für diese Ansicht vorhanden.</div>`;
  }

  const activeKey = selectedKey && ordered.some((b) => b.key === selectedKey)
    ? selectedKey
    : ordered[ordered.length - 1].key;

  const getVal = (b) => {
    if (metric === 'orders') return Number(b.orders_count || 0);
    return Number(b.gross_total || 0);
  };
  const maxRaw = Math.max(...ordered.map(getVal), 1);
  // Schöne Y-Achsen-Skala
  const niceMax = metric === 'orders'
    ? Math.max(4, Math.ceil(maxRaw / 4) * 4)
    : Math.max(20, Math.ceil((maxRaw * 1.15) / 10) * 10);

  const W = Math.max(660, ordered.length * 64 + 86);
  const H = 264;
  const padL = 62;
  const padR = 24;
  const padT = 26;
  const padB = 46;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const gridLines = [0, 0.25, 0.5, 0.75, 1].map((t) => {
    const y = padT + plotH * (1 - t);
    const v = niceMax * t;
    const lbl = metric === 'orders' ? `${Math.round(v)}` : fmtCompactEuro(v);
    return `
      <line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="${t === 0 ? '#d6cfc3' : '#f0ebe3'}" stroke-width="${t === 0 ? 1.4 : 1}" />
      <text x="${padL - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" font-size="11" fill="#6b7280" font-weight="600">${lbl}</text>
    `;
  }).join('');

  const slotW = plotW / ordered.length;
  const barW = Math.min(46, Math.max(22, slotW * 0.56));

  const trendPoints = [];
  const barsSvg = ordered.map((b, idx) => {
    const val = getVal(b);
    const cx = padL + slotW * idx + slotW / 2;
    const bx = cx - barW / 2;
    const barH = Math.max(val > 0 ? 4 : 0, (val / niceMax) * plotH);
    const by = padT + plotH - barH;
    const isSel = b.key === activeKey;
    trendPoints.push(`${cx.toFixed(1)},${by.toFixed(1)}`);

    let rects = '';
    if (metric === 'split' && val > 0) {
      const cashRatio = Math.min(1, Number(b.cash_total || 0) / Math.max(0.01, val));
      const cashH = barH * cashRatio;
      const cardH = Math.max(0, barH - cashH);
      rects = `
        ${cardH > 0 ? `<rect x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${barW.toFixed(1)}" height="${cardH.toFixed(1)}" rx="6" fill="#2563eb" opacity="${isSel ? '1' : '0.86'}" />` : ''}
        ${cashH > 0 ? `<rect x="${bx.toFixed(1)}" y="${(by + cardH).toFixed(1)}" width="${barW.toFixed(1)}" height="${cashH.toFixed(1)}" rx="5" fill="#16a34a" opacity="${isSel ? '1' : '0.88'}" />` : ''}
      `;
    } else {
      const fill = metric === 'orders'
        ? (isSel ? '#111318' : '#374151')
        : (isSel ? `url(#fsBarGradActive_${targetPrefix})` : `url(#fsBarGrad_${targetPrefix})`);
      rects = `<rect x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${barW.toFixed(1)}" height="${barH.toFixed(1)}" rx="7" fill="${fill}" />`;
    }

    const topLabel = metric === 'orders'
      ? `${val}`
      : (val >= 1000 ? fmtCompactEuro(val) : `${val.toFixed(0)} €`);

    const clickFn = targetPrefix === 'stats'
      ? `selectStatsChartBar('${escapeHtml(b.key)}')`
      : `selectAccChartBar('${escapeHtml(b.key)}')`;

    return `
      <g class="chart-bar-group ${isSel ? 'selected' : ''}" onclick="${clickFn}" onmouseenter="${clickFn}" style="cursor:pointer;">
        <rect x="${(padL + slotW * idx + 2).toFixed(1)}" y="${padT}" width="${(slotW - 4).toFixed(1)}" height="${plotH + padB - 6}" rx="8" fill="${isSel ? 'rgba(200,16,46,0.06)' : 'transparent'}" />
        ${rects}
        <text x="${cx.toFixed(1)}" y="${Math.max(14, by - 6).toFixed(1)}" text-anchor="middle" font-size="11" font-weight="800" fill="${isSel ? '#b91c1c' : '#1f2937'}">${topLabel}</text>
        <text x="${cx.toFixed(1)}" y="${H - 18}" text-anchor="middle" font-size="11" font-weight="${isSel ? '800' : '600'}" fill="${isSel ? '#111318' : '#6b7280'}">${escapeHtml(shortPeriodLabel(b, mode))}</text>
      </g>
    `;
  }).join('');

  const trendSvg = (metric !== 'split' && ordered.length >= 2)
    ? `<polyline fill="none" stroke="${metric === 'orders' ? '#d97706' : '#991b1b'}" stroke-width="2" stroke-dasharray="4 4" opacity="0.55" points="${trendPoints.join(' ')}" />`
    : '';

  const legendHtml = metric === 'split'
    ? `<div class="chart-legend">
         <span><i style="background:#16a34a;"></i>Barzahlung (Kasse)</span>
         <span><i style="background:#2563eb;"></i>Karte / Online (Unbar)</span>
       </div>`
    : `<div class="chart-legend">
         <span><i style="background:${metric === 'orders' ? '#111318' : '#c8102e'};"></i>${metric === 'orders' ? 'Gültige Bestellungen' : 'Gesamt-Umsatz (Brutto)'}</span>
         <span style="color:#6b7280;">Balken antippen für Details</span>
       </div>`;

  return `
    ${legendHtml}
    <div class="chart-svg-scroll">
      <svg viewBox="0 0 ${W} ${H}" class="chart-svg" role="img" aria-label="Umsatz-Diagramm">
        <defs>
          <linearGradient id="fsBarGrad_${targetPrefix}" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#dc2626" stop-opacity="0.86" />
            <stop offset="100%" stop-color="#ef4444" stop-opacity="0.62" />
          </linearGradient>
          <linearGradient id="fsBarGradActive_${targetPrefix}" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="#991b1b" />
            <stop offset="100%" stop-color="#dc2626" />
          </linearGradient>
        </defs>
        ${gridLines}
        ${trendSvg}
        ${barsSvg}
      </svg>
    </div>
  `;
}

function renderChartDetailStripHtml(bucket) {
  if (!bucket) return '';
  return `
    <div class="chart-detail-pill">
      <div class="chart-detail-title">
        <strong>${escapeHtml(bucket.label)}</strong>
        ${bucket.range ? `<span>${escapeHtml(bucket.range)}</span>` : ''}
      </div>
      <div class="chart-detail-metrics">
        <div><small>Brutto</small><strong>${fmtPrice(bucket.gross_total)}</strong></div>
        <div><small>Netto / MwSt.</small><strong>${fmtPrice(bucket.net_total)} / ${fmtPrice(bucket.vat_total)}</strong></div>
        <div><small>Bestellungen</small><strong>${bucket.orders_count}${bucket.cancelled_count ? ` (${bucket.cancelled_count} St.)` : ''}</strong></div>
        <div><small>Barzahlung</small><strong style="color:#15803d;">${fmtPrice(bucket.cash_total)}</strong></div>
        <div><small>Karte / Online</small><strong style="color:#1d4ed8;">${fmtPrice(bucket.online_card_total)}</strong></div>
      </div>
    </div>
  `;
}

function buildDonutCardHtml({ title, subtitle, slices, centerTop, centerBottom }) {
  const total = slices.reduce((acc, s) => acc + Math.max(0, Number(s.value || 0)), 0);
  const r = 46;
  const circ = 2 * Math.PI * r;
  let offset = 0;

  const arcs = total > 0
    ? slices.map((s) => {
        const frac = Math.max(0, Number(s.value || 0)) / total;
        const dash = frac * circ;
        const svg = `<circle cx="62" cy="62" r="${r}" fill="none" stroke="${s.color}" stroke-width="18" stroke-dasharray="${dash.toFixed(2)} ${circ.toFixed(2)}" stroke-dashoffset="${(-offset).toFixed(2)}" transform="rotate(-90 62 62)" />`;
        offset += dash;
        return svg;
      }).join('')
    : `<circle cx="62" cy="62" r="${r}" fill="none" stroke="#e5e7eb" stroke-width="18" />`;

  const legend = slices.map((s) => {
    const pct = total > 0 ? Math.round((Math.max(0, Number(s.value || 0)) / total) * 100) : 0;
    return `
      <div class="donut-leg-row">
        <span class="donut-leg-left"><i style="background:${s.color};"></i>${escapeHtml(s.label)}</span>
        <strong>${escapeHtml(s.display)} <small>(${pct} %)</small></strong>
      </div>
    `;
  }).join('');

  return `
    <div class="card donut-card">
      <div class="donut-card-head">
        <strong>${escapeHtml(title)}</strong>
        <span>${escapeHtml(subtitle)}</span>
      </div>
      <div class="donut-card-body">
        <svg viewBox="0 0 124 124" class="donut-svg" aria-label="${escapeHtml(title)}">
          <circle cx="62" cy="62" r="${r}" fill="none" stroke="#f3f4f6" stroke-width="18" />
          ${arcs}
          <text x="62" y="59" text-anchor="middle" font-size="13" font-weight="900" fill="#111318">${escapeHtml(centerTop)}</text>
          <text x="62" y="74" text-anchor="middle" font-size="9.5" font-weight="700" fill="#6b7280">${escapeHtml(centerBottom)}</text>
        </svg>
        <div class="donut-legend">${legend}</div>
      </div>
    </div>
  `;
}

function renderDonutsPairHtml(report) {
  if (!report || !report.summary) return '';
  const s = report.summary;
  const payDonut = buildDonutCardHtml({
    title: 'Zahlungsarten (Kasse vs. Unbar)',
    subtitle: 'Verteilung nach Umsatz (Brutto)',
    centerTop: fmtCompactEuro(s.gross_total),
    centerBottom: `${s.orders_count} Bestell.`,
    slices: [
      { label: 'Barzahlung (Kasse)', value: s.cash_total, display: fmtPrice(s.cash_total), color: '#16a34a' },
      { label: 'Karte & Online', value: s.online_card_total, display: fmtPrice(s.online_card_total), color: '#2563eb' },
    ],
  });
  const taxDonut = buildDonutCardHtml({
    title: 'Steuersätze & Bestellart',
    subtitle: `Lieferung: ${s.delivery_count} · Abholung: ${s.pickup_count}`,
    centerTop: fmtCompactEuro(s.vat_total),
    centerBottom: 'MwSt. ges.',
    slices: [
      { label: '7 % MwSt. (Speisen)', value: s.gross_7, display: fmtPrice(s.gross_7), color: '#c8102e' },
      { label: '19 % MwSt. (Getränke)', value: s.gross_19, display: fmtPrice(s.gross_19), color: '#f59e0b' },
    ],
  });
  return payDonut + taxDonut;
}

async function loadStatsCharts() {
  try {
    const rep = await apiFetch('/api/admin/accounting/report');
    adminState.statsChart.report = rep;
    renderStatsChartView();
    const donutEl = document.getElementById('statsDonutGrid');
    if (donutEl) donutEl.innerHTML = renderDonutsPairHtml(rep);
    const feeEl = document.getElementById('statsPaymentFeesSection');
    if (feeEl) feeEl.innerHTML = buildPremiumPaymentFeesHtml(rep, 'stats');
  } catch (_e) {}
}

// ============================================================
// PREMIUM ONLINE-ZAHLUNGEN & GEBÜHREN-AUSWERTUNG
// ============================================================
function getPaymentProviderBadgeHtml(key) {
  if (key === 'paypal') {
    return `<span class="pay-brand-badge pay-brand-paypal">Pay<span>Pal</span></span>`;
  }
  if (key === 'apple_pay') {
    return `<span class="pay-brand-badge pay-brand-apple">Apple Pay</span>`;
  }
  if (key === 'google_pay') {
    return `<span class="pay-brand-badge pay-brand-gpay"><b>G</b> Pay</span>`;
  }
  if (key === 'klarna') {
    return `<span class="pay-brand-badge pay-brand-klarna">Klarna.</span>`;
  }
  if (key === 'stripe') {
    return `<span class="pay-brand-badge pay-brand-stripe">stripe</span>`;
  }
  if (key === 'visa_mastercard') {
    return `<span class="pay-brand-badge pay-brand-card">VISA / MC</span>`;
  }
  if (key === 'card_door') {
    return `<span class="pay-brand-badge pay-brand-ec">EC-Terminal</span>`;
  }
  return `<span class="pay-brand-badge pay-brand-cash">BAR</span>`;
}

function buildPremiumPaymentFeesHtml(report, scopeId = 'stats') {
  if (!report) return '';
  const allProviders = report.payment_breakdown || [];
  const visible = allProviders.filter((p) => p.enabled || p.count > 0);
  const pf = report.payment_fees_summary || {};
  const s = report.summary || {};

  const cardsHtml = visible.map((p) => {
    const catLabel = p.category === 'cash'
      ? 'Kasse (Bar)'
      : p.category === 'terminal'
        ? 'EC-Terminal'
        : 'Online-Zahlung';
    const feeRateTxt = (p.fee_pct > 0 || p.fee_fix > 0)
      ? `${Number(p.fee_pct).toFixed(2).replace('.', ',')} % + ${fmtPrice(p.fee_fix)}`
      : '0,00 % (gebührenfrei)';
    const barWidth = Math.min(100, Math.max(p.gross_total > 0 ? 4 : 0, Number(p.share_pct || 0)));

    return `
      <div class="pf-provider-card ${p.count > 0 ? 'has-volume' : 'is-zero'}">
        <div class="pf-card-top">
          ${getPaymentProviderBadgeHtml(p.key)}
          <span class="pf-status-pill ${p.enabled ? 'on' : 'off'}">
            <i></i>${p.enabled ? 'Aktiv' : 'Aus'}
          </span>
        </div>

        <div class="pf-card-name-row">
          <strong>${escapeHtml(p.label)}</strong>
          <span>${catLabel} · ${p.count} Bestell.</span>
        </div>

        <div class="pf-card-numbers">
          <div class="pf-num-row">
            <span>Bezahlt (Brutto)</span>
            <strong>${fmtPrice(p.gross_total)}</strong>
          </div>
          <div class="pf-num-row pf-row-fee">
            <span>Gebühren <small>(${feeRateTxt})</small></span>
            <strong>${p.fee_total > 0 ? `-${fmtPrice(p.fee_total)}` : fmtPrice(0)}</strong>
          </div>
          <div class="pf-num-row pf-row-net">
            <span>Auszahlung (Netto)</span>
            <strong>${fmtPrice(p.net_payout)}</strong>
          </div>
        </div>

        <div class="pf-share-wrap">
          <div class="pf-share-bar">
            <div class="pf-share-fill" style="width:${barWidth}%;background:${escapeHtml(p.accent || '#c8102e')};"></div>
          </div>
          <span>${Number(p.share_pct || 0).toFixed(1).replace('.', ',')} % Anteil</span>
        </div>
      </div>
    `;
  }).join('');

  const editorRows = allProviders.map((p) => `
    <div class="pf-edit-row">
      <div class="pf-edit-name">
        ${getPaymentProviderBadgeHtml(p.key)}
        <div>
          <strong>${escapeHtml(p.label)}</strong>
          <small>${p.enabled ? 'Aktiv im Checkout' : 'Aktuell deaktiviert'}</small>
        </div>
      </div>
      <div class="pf-edit-inputs">
        <label>
          <span>Gebühr (%)</span>
          <input type="number" step="0.01" min="0" max="30" id="pfPct_${scopeId}_${escapeHtml(p.key)}" value="${Number(p.fee_pct || 0).toFixed(2)}" />
        </label>
        <label>
          <span>Fix (€ / Best.)</span>
          <input type="number" step="0.01" min="0" max="25" id="pfFix_${scopeId}_${escapeHtml(p.key)}" value="${Number(p.fee_fix || 0).toFixed(2)}" />
        </label>
      </div>
    </div>
  `).join('');

  const tableRows = visible.map((p) => `
    <tr>
      <td><strong>${escapeHtml(p.label)}</strong>${p.enabled ? '' : ' <small style="color:#9ca3af;">(aus)</small>'}</td>
      <td>${p.category === 'cash' ? 'Kasse' : p.category === 'terminal' ? 'EC-Terminal' : 'Online'}</td>
      <td>${p.count}</td>
      <td><strong>${fmtPrice(p.gross_total)}</strong></td>
      <td>${Number(p.fee_pct).toFixed(2).replace('.', ',')} % + ${fmtPrice(p.fee_fix)}</td>
      <td style="color:#b91c1c;font-weight:700;">${p.fee_total > 0 ? `-${fmtPrice(p.fee_total)}` : '0,00 €'}</td>
      <td style="color:#15803d;font-weight:800;">${fmtPrice(p.net_payout)}</td>
      <td>${Number(p.share_pct || 0).toFixed(1).replace('.', ',')} %</td>
    </tr>
  `).join('');

  return `
    <div class="clean-pay-wrap">
      <!-- 3 helle, ruhige Top-Kennzahlen (kein schweres Schwarz!) -->
      <div class="clean-kpi-row clean-kpi-3">
        <div class="clean-kpi-card">
          <div class="clean-kpi-lbl">Online bezahlt (Brutto)</div>
          <div class="clean-kpi-val">${fmtPrice(pf.online_gross || 0)}</div>
          <div class="clean-kpi-sub">${pf.online_count || 0} Online-Bestellungen · Netto-Ausz. ${fmtPrice(pf.online_net_payout || 0)}</div>
        </div>
        <div class="clean-kpi-card accent-red">
          <div class="clean-kpi-lbl">Gebühren gesamt</div>
          <div class="clean-kpi-val" style="color:#c8102e;">${(pf.all_fees || 0) > 0 ? `-${fmtPrice(pf.all_fees || 0)}` : fmtPrice(0)}</div>
          <div class="clean-kpi-sub">Online -${fmtPrice(pf.online_fees || 0)} · EC -${fmtPrice(pf.terminal_fees || 0)} (Ø ${Number(pf.all_effective_fee_pct || 0).toFixed(2).replace('.', ',')} %)</div>
        </div>
        <div class="clean-kpi-card accent-green">
          <div class="clean-kpi-lbl">Echte Auszahlung (Konto + Kasse)</div>
          <div class="clean-kpi-val" style="color:#15803d;">${fmtPrice(pf.all_net_payout ?? s.gross_total ?? 0)}</div>
          <div class="clean-kpi-sub">von ${fmtPrice(pf.all_gross ?? s.gross_total ?? 0)} Brutto · Bar ${fmtPrice(pf.cash_gross || 0)}</div>
        </div>
      </div>

      <!-- Helle Hauptkarte mit einzelnen Anbietern -->
      <div class="clean-surface">
        <div class="clean-surface-head">
          <div>
            <h3>Online-Zahlungen &amp; Gebühren je Anbieter</h3>
            <p>${pf.active_providers_count || visible.length} aktive Zahlungsarten — Brutto, Gebühren und echte Auszahlung einzeln berechnet.</p>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;">
            <button type="button" class="clean-btn-light" onclick="togglePaymentFeeEditor('${scopeId}')">Gebühren anpassen</button>
            <button type="button" class="clean-btn-outline" onclick="downloadCsvExport('payments')">CSV laden</button>
          </div>
        </div>

        <!-- Aufklappbarer Gebührensatz-Editor (hell & sauber) -->
        <div class="clean-fee-editor" id="pfFeeEditor_${scopeId}" style="display:none;">
          <div class="pf-editor-head">
            <div>
              <strong>Gebührensätze nach deinem Vertrag</strong>
              <span>Änderungen gelten sofort für alle Auswertungen, CSV-Dateien und Buchhalter-Zettel.</span>
            </div>
            <div style="display:flex;gap:8px;">
              <button type="button" class="clean-btn-light" onclick="togglePaymentFeeEditor('${scopeId}')">Schließen</button>
              <button type="button" class="clean-btn-primary" onclick="savePaymentFeesFromUi('${scopeId}')">Speichern</button>
            </div>
          </div>
          <div class="pf-editor-grid">${editorRows}</div>
        </div>

        <!-- Einzel-Karten für alle aktiven Anbieter -->
        <div class="clean-pay-grid">${cardsHtml}</div>
      </div>

      <!-- Saubere Einzel-Tabelle -->
      <div class="clean-surface">
        <div class="clean-surface-head">
          <div>
            <h3>Übersichtstabelle (Buchhaltung)</h3>
            <p>Alle aktiven Zahlungsanbieter mit Gebührensatz, Abzug und Netto-Auszahlung.</p>
          </div>
        </div>
        <div class="table-wrap">
          <table class="data-table clean-table">
            <thead>
              <tr>
                <th>Zahlungsanbieter</th>
                <th>Art</th>
                <th>Bestell.</th>
                <th>Bezahlt (Brutto)</th>
                <th>Gebühren-Satz</th>
                <th>Gebühren</th>
                <th>Auszahlung (Netto)</th>
                <th>Anteil</th>
              </tr>
            </thead>
            <tbody>${tableRows}</tbody>
            <tfoot>
              <tr class="acc-sum-row">
                <td colspan="2"><strong>Gesamt (Online: ${fmtPrice(pf.online_gross || 0)} · Geb. -${fmtPrice(pf.online_fees || 0)})</strong></td>
                <td><strong>${s.orders_count || 0}</strong></td>
                <td><strong>${fmtPrice(pf.all_gross ?? s.gross_total ?? 0)}</strong></td>
                <td><strong>Ø ${Number(pf.all_effective_fee_pct || 0).toFixed(2).replace('.', ',')} %</strong></td>
                <td style="color:#c8102e;"><strong>-${fmtPrice(pf.all_fees || 0)}</strong></td>
                <td style="color:#15803d;"><strong>${fmtPrice(pf.all_net_payout ?? s.gross_total ?? 0)}</strong></td>
                <td><strong>100 %</strong></td>
              </tr>
            </tfoot>
          </table>
        </div>
      </div>
    </div>
  `;
}

function togglePaymentFeeEditor(scopeId) {
  const el = document.getElementById(`pfFeeEditor_${scopeId}`);
  if (!el) return;
  el.style.display = el.style.display === 'none' ? 'block' : 'none';
}

async function savePaymentFeesFromUi(scopeId) {
  const keys = ['paypal', 'apple_pay', 'google_pay', 'visa_mastercard', 'stripe', 'klarna', 'card_door', 'cash'];
  const fees = {};
  for (const k of keys) {
    const pctEl = document.getElementById(`pfPct_${scopeId}_${k}`);
    const fixEl = document.getElementById(`pfFix_${scopeId}_${k}`);
    if (pctEl && fixEl) {
      fees[k] = {
        pct: Number(String(pctEl.value || '0').replace(',', '.')) || 0,
        fix: Number(String(fixEl.value || '0').replace(',', '.')) || 0,
      };
    }
  }
  try {
    await apiFetch('/api/admin/accounting/payment-fees', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fees }),
    });
    showToast('Gebührensätze gespeichert — Auswertung wird neu berechnet!');
    await Promise.all([
      loadStatsCharts(),
      adminState.accounting.initialized ? loadAccountingReport() : Promise.resolve(),
    ]);
  } catch (err) {
    showToast(err.message || 'Gebührensätze konnten nicht gespeichert werden.', true);
  }
}

function setStatsChartPeriod(period) {
  adminState.statsChart.period = period;
  adminState.statsChart.selectedKey = null;
  document.querySelectorAll('#statsChartPeriodSeg [data-cperiod]').forEach((b) => {
    b.classList.toggle('active', b.dataset.cperiod === period);
  });
  renderStatsChartView();
}

function setStatsChartMetric(metric) {
  adminState.statsChart.metric = metric;
  document.querySelectorAll('#statsChartMetricSeg [data-cmetric]').forEach((b) => {
    b.classList.toggle('active', b.dataset.cmetric === metric);
  });
  renderStatsChartView();
}

function getStatsChartBuckets() {
  const rep = adminState.statsChart.report;
  if (!rep) return [];
  const p = adminState.statsChart.period || 'monthly';
  if (p === 'yearly') return rep.yearly || [];
  if (p === 'weekly') return rep.weekly || [];
  return rep.monthly || [];
}

function selectStatsChartBar(key) {
  adminState.statsChart.selectedKey = key;
  renderStatsChartView();
}

function renderStatsChartView() {
  const box = document.getElementById('statsRevenueChartBox');
  const detail = document.getElementById('statsChartDetailBar');
  if (!box) return;
  const buckets = getStatsChartBuckets();
  const mode = adminState.statsChart.period || 'monthly';
  const metric = adminState.statsChart.metric || 'gross';

  box.innerHTML = buildInteractiveBarChartHtml({
    buckets,
    mode,
    metric,
    selectedKey: adminState.statsChart.selectedKey,
    targetPrefix: 'stats',
  });

  const ordered = buckets.slice(0, 14).reverse();
  const activeBucket = ordered.find((b) => b.key === adminState.statsChart.selectedKey) || ordered[ordered.length - 1];
  if (detail) {
    detail.innerHTML = renderChartDetailStripHtml(activeBucket);
  }
}

function selectAccChartBar(key) {
  adminState.accounting.selectedChartKey = key;
  renderAccountingChartBox(adminState.accounting.report, adminState.accounting.view || 'monthly');
}

function renderAccountingChartBox(rep, view) {
  const box = document.getElementById('accChartBox');
  if (!box || !rep) return;
  if (view === 'tax') {
    box.innerHTML = `<div class="chart-donuts-grid">${renderDonutsPairHtml(rep)}</div>`;
    return;
  }
  const buckets = view === 'yearly'
    ? (rep.yearly || [])
    : view === 'weekly'
      ? (rep.weekly || [])
      : view === 'daily'
        ? (rep.daily || [])
        : (rep.monthly || []);
  const ordered = buckets.slice(0, 14).reverse();
  const activeBucket = ordered.find((b) => b.key === adminState.accounting.selectedChartKey) || ordered[ordered.length - 1];

  box.innerHTML = `
    ${buildInteractiveBarChartHtml({
      buckets,
      mode: view,
      metric: 'gross',
      selectedKey: adminState.accounting.selectedChartKey,
      targetPrefix: 'acc',
    })}
    <div class="chart-detail-strip" style="margin-top:8px;">
      ${renderChartDetailStripHtml(activeBucket)}
    </div>
  `;
}

function applyPrintCalibrationToCss(s = {}) {
  const root = document.documentElement;
  const widthMm = Math.max(52, Math.min(78, Number(s.print_width_mm || 68)));
  const leftMm = Math.max(0, Math.min(15, Number(s.print_margin_left_mm ?? 5)));
  const rightMm = Math.max(0, Math.min(12, Number(s.print_margin_right_mm ?? 3)));
  const fontPx = Math.max(9, Math.min(14, Number(s.print_font_size_px || 11)));
  root.style.setProperty('--print-width', `${widthMm}mm`);
  root.style.setProperty('--print-pad-left', `${leftMm}mm`);
  root.style.setProperty('--print-pad-right', `${rightMm}mm`);
  root.style.setProperty('--print-font-size', `${fontPx}px`);
}

async function downloadWinOrderXml(orderId) {
  const order = adminState.orders.find((o) => o.id === orderId);
  if (
    order &&
    window.feuersteinDesktop &&
    window.feuersteinDesktop.exportOrderToWinOrder &&
    (winOrderBridgeCfg.incomingDir || winOrderBridgeCfg.localWebserverUrl)
  ) {
    await forwardOrderToWinOrderBridge(order, true);
    return;
  }
  window.open(
    `/api/admin/orders/${orderId}/winorder.xml?token=${encodeURIComponent(adminState.token)}`,
    '_blank'
  );
}

function updateWhatsAppToggleHint() {
  const chk = document.getElementById('set_whatsapp_chat_enabled');
  const badge = document.getElementById('waToggleStateBadge');
  if (!chk || !badge) return;
  const on = chk.checked;
  badge.textContent = on ? 'EIN' : 'AUS';
  badge.style.background = on ? '#16a34a' : '#64748b';
}

function testWhatsAppLinkFromAdmin() {
  const raw = String(
    (document.getElementById('set_whatsapp_number') && document.getElementById('set_whatsapp_number').value) ||
      (document.getElementById('set_phone') && document.getElementById('set_phone').value) ||
      '0421 82878735'
  ).trim();
  let digits = raw.replace(/[^\d+]/g, '');
  if (digits.startsWith('+')) digits = digits.slice(1);
  else if (digits.startsWith('00')) digits = digits.slice(2);
  else if (digits.startsWith('0')) digits = '49' + digits.slice(1);
  if (digits.length < 7) {
    showToast('Bitte zuerst eine gültige WhatsApp-Nummer eingeben.');
    return;
  }
  const msg = 'Hallo Pizzeria Feuerstein, Test-Nachricht für den Live-Bestellstatus-Chat!';
  window.open(`https://wa.me/${digits}?text=${encodeURIComponent(msg)}`, '_blank', 'noopener');
}

function generateStrongWinOrderPassword() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789!@#%';
  const arr = new Uint32Array(16);
  if (window.crypto && window.crypto.getRandomValues) {
    window.crypto.getRandomValues(arr);
  } else {
    for (let i = 0; i < arr.length; i++) arr[i] = Math.floor(Math.random() * 1e9);
  }
  const pw = Array.from(arr, (n) => chars[n % chars.length]).join('');
  const el = document.getElementById('set_winorder_password');
  const chk = document.getElementById('set_winorder_enabled');
  if (el) el.value = pw;
  if (chk) chk.checked = true;
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(pw).catch(() => {});
  }
  showToast('Sicheres WinOrder-Kennwort erzeugt & kopiert – jetzt unten speichern!');
}

function copyWinOrderUrl() {
  const el = document.getElementById('winorderEndpointDisplay');
  if (!el) return;
  navigator.clipboard
    .writeText(el.value)
    .then(() => showToast('WinOrder-URL kopiert'))
    .catch(() => {
      el.select();
      document.execCommand('copy');
      showToast('WinOrder-URL kopiert');
    });
}

const DEFAULT_OPENING_SCHEDULE = [
  { day: 'Montag', dow: 1, closed: true, open: '16:30', close: '21:50' },
  { day: 'Dienstag', dow: 2, closed: false, open: '16:30', close: '21:50' },
  { day: 'Mittwoch', dow: 3, closed: false, open: '16:30', close: '21:50' },
  { day: 'Donnerstag', dow: 4, closed: false, open: '16:30', close: '21:50' },
  { day: 'Freitag', dow: 5, closed: false, open: '16:30', close: '22:50' },
  { day: 'Samstag', dow: 6, closed: false, open: '16:30', close: '22:50' },
  { day: 'Sonntag', dow: 0, closed: false, open: '14:30', close: '21:45' },
];

function updateAdminLogoPreview() {
  const input = document.getElementById('set_logo_url');
  const img = document.getElementById('adminLogoPreview');
  if (!img) return;
  img.src = (input && input.value.trim()) || '/images/feuerstein-logo.png';
}

function resetAdminLogo() {
  const input = document.getElementById('set_logo_url');
  if (input) input.value = '/images/feuerstein-logo.png';
  updateAdminLogoPreview();
  showToast('Standard-Logo gesetzt (bitte unten auf Speichern klicken)');
}

async function uploadSingleMediaFile(file) {
  const fd = new FormData();
  fd.append('image', file);
  const res = await fetch('/api/admin/upload', {
    method: 'POST',
    headers: { 'x-admin-token': adminState.token },
    body: fd,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.url) {
    throw new Error(data.error || 'Upload fehlgeschlagen.');
  }
  return data.url;
}

async function uploadAdminLogo(ev) {
  const file = ev.target && ev.target.files && ev.target.files[0];
  if (!file) return;
  try {
    const url = await uploadSingleMediaFile(file);
    document.getElementById('set_logo_url').value = url;
    updateAdminLogoPreview();
    showToast('Logo hochgeladen – unten auf „Einstellungen speichern“ klicken');
  } catch (err) {
    showToast(err.message);
  } finally {
    ev.target.value = '';
  }
}

function renderAdminHeroImages() {
  const container = document.getElementById('adminHeroImagesList');
  if (!container) return;
  const list = adminState.heroImages || [];
  if (list.length === 0) {
    container.innerHTML =
      '<div style="grid-column:1/-1;padding:14px;border:1px dashed #d1d5db;border-radius:8px;text-align:center;color:#6b7280;font-size:12.5px;">Noch keine Hauptbilder – lade oben Bilder hoch (Standard-Bild wird verwendet).</div>';
    return;
  }
  container.innerHTML = list
    .map(
      (url, idx) => `
      <div style="border:1px solid #e5e7eb;border-radius:8px;overflow:hidden;background:#fff;display:flex;flex-direction:column;">
        <img src="${escapeHtml(url)}" alt="Hauptbild ${idx + 1}" style="width:100%;height:96px;object-fit:cover;display:block;background:#f3f4f6;" />
        <div style="padding:6px 8px;display:flex;align-items:center;justify-content:space-between;gap:4px;">
          <span style="font-size:11.5px;color:#4b5563;font-weight:500;">${idx === 0 ? 'Hauptbild' : `Bild ${idx + 1}`}</span>
          <div style="display:flex;gap:3px;">
            ${idx > 0 ? `<button type="button" class="btn btn-sm" style="padding:2px 6px;" title="Nach links" onclick="moveHeroImage(${idx}, -1)">←</button>` : ''}
            ${idx < list.length - 1 ? `<button type="button" class="btn btn-sm" style="padding:2px 6px;" title="Nach rechts" onclick="moveHeroImage(${idx}, 1)">→</button>` : ''}
            <button type="button" class="btn btn-danger-outline btn-sm" style="padding:2px 6px;" title="Entfernen" onclick="removeHeroImage(${idx})">×</button>
          </div>
        </div>
      </div>
    `
    )
    .join('');
}

async function uploadAdminHeroImages(ev) {
  const files = Array.from((ev.target && ev.target.files) || []);
  if (files.length === 0) return;
  try {
    for (const f of files) {
      const url = await uploadSingleMediaFile(f);
      adminState.heroImages.push(url);
    }
    renderAdminHeroImages();
    showToast(`${files.length} Bild(er) hinzugefügt – unten auf „Einstellungen speichern“ klicken`);
  } catch (err) {
    showToast(err.message);
  } finally {
    ev.target.value = '';
  }
}

function addHeroImageByUrl() {
  const input = document.getElementById('adminHeroUrlInput');
  const url = (input && input.value.trim()) || '';
  if (!url) return;
  adminState.heroImages.push(url);
  input.value = '';
  renderAdminHeroImages();
  showToast('Bild-URL hinzugefügt – unten auf „Einstellungen speichern“ klicken');
}

function moveHeroImage(idx, delta) {
  const target = idx + delta;
  if (target < 0 || target >= adminState.heroImages.length) return;
  const tmp = adminState.heroImages[idx];
  adminState.heroImages[idx] = adminState.heroImages[target];
  adminState.heroImages[target] = tmp;
  renderAdminHeroImages();
}

function removeHeroImage(idx) {
  adminState.heroImages.splice(idx, 1);
  renderAdminHeroImages();
}

const DEFAULT_CATEGORY_BANNERS = {
  'pizza-klassiker': '/images/categories/cat-pizza-klassiker.jpg',
  'pizza-zusammenstellen': '/images/categories/cat-pizza-zusammenstellen.jpg',
  'pizza-calzone': '/images/categories/cat-pizza-calzone.jpg',
  'pizza-calzone-zusammenstellen': '/images/categories/cat-pizza-calzone-zusammenstellen.jpg',
  'pizzabroetchen': '/images/categories/cat-pizzabroetchen.jpg',
  'salate': '/images/categories/cat-salate.jpg',
  'baguette': '/images/categories/cat-baguette.jpg',
  'rollo': '/images/categories/cat-rollo.jpg',
  'snacks': '/images/categories/cat-snacks.jpg',
  'beilagen': '/images/categories/cat-beilagen.jpg',
  'dips-und-sossen': '/images/categories/cat-dips.jpg',
  'softdrinks': '/images/categories/cat-softdrinks.jpg',
  'biere': '/images/categories/cat-biere.jpg',
  'ben-jerrys-eis': '/images/categories/cat-eis.jpg',
};

function renderAdminCategoryImagesManager() {
  const grid = document.getElementById('adminCategoryImagesGrid');
  if (!grid) return;
  const cats = (adminState.menu && adminState.menu.categories) || [];
  if (cats.length === 0) {
    grid.innerHTML =
      '<div style="grid-column:1/-1;padding:16px;text-align:center;color:#6b7280;font-size:13px;border:1px dashed #d1d5db;border-radius:8px;">Kategorien werden geladen…</div>';
    return;
  }
  grid.innerHTML = cats
    .map((c) => {
      const imgUrl = (c.image_url || '').trim();
      const hasDefault = Boolean(DEFAULT_CATEGORY_BANNERS[c.slug]);
      return `
        <div style="border:1px solid #e5e7eb;border-radius:9px;overflow:hidden;background:#ffffff;display:flex;flex-direction:column;">
          <div style="position:relative;height:96px;background:#f3f4f6;border-bottom:1px solid #e5e7eb;">
            ${
              imgUrl
                ? `<img src="${escapeHtml(imgUrl)}" alt="${escapeHtml(c.name)}" style="width:100%;height:100%;object-fit:cover;display:block;" />`
                : `<div style="width:100%;height:100%;display:flex;align-items:center;justify-content:center;font-size:12px;color:#9ca3af;">Kein Kategoriebild</div>`
            }
          </div>
          <div style="padding:10px;display:flex;flex-direction:column;gap:8px;flex:1;">
            <div style="display:flex;align-items:center;justify-content:space-between;gap:6px;">
              <strong style="font-size:13.5px;color:#111827;">${escapeHtml(c.name)}</strong>
              <span style="font-size:11px;color:#6b7280;">${(c.items || []).length} Art.</span>
            </div>
            <div style="display:flex;gap:5px;">
              <input id="catBannerUrl_${c.id}" value="${escapeHtml(imgUrl)}" placeholder="Bild-URL oder hochladen..." style="flex:1;min-width:0;padding:5px 8px;border:1px solid #d1d5db;border-radius:6px;font-size:12px;" />
              <button type="button" class="btn btn-sm" onclick="saveCategoryBannerUrl(${c.id})" title="URL übernehmen">OK</button>
            </div>
            <div style="display:flex;gap:5px;flex-wrap:wrap;margin-top:auto;">
              <label class="btn btn-primary btn-sm" style="cursor:pointer;flex:1;text-align:center;">
                Foto hochladen
                <input type="file" accept="image/*" style="display:none;" onchange="uploadCategoryBannerImage(${c.id}, event)" />
              </label>
              ${
                hasDefault
                  ? `<button type="button" class="btn btn-sm" onclick="resetCategoryBannerImage(${c.id}, '${escapeHtml(c.slug)}')" title="Standardbild wiederherstellen">Standard</button>`
                  : ''
              }
              ${
                imgUrl
                  ? `<button type="button" class="btn btn-danger-outline btn-sm" onclick="removeCategoryBannerImage(${c.id})" title="Bild entfernen">×</button>`
                  : ''
              }
            </div>
          </div>
        </div>
      `;
    })
    .join('');
}

async function persistCategoryImageUrl(catId, newUrl, toastMsg) {
  try {
    await apiFetch(`/api/admin/categories/${catId}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ image_url: String(newUrl || '').trim() }),
    });
    await loadAdminMenu();
    showToast(toastMsg || 'Kategorie-Bild gespeichert');
  } catch (err) {
    showToast(err.message);
  }
}

async function uploadCategoryBannerImage(catId, ev) {
  const file = ev.target && ev.target.files && ev.target.files[0];
  if (!file) return;
  try {
    const url = await uploadSingleMediaFile(file);
    await persistCategoryImageUrl(catId, url, 'Kategorie-Bild hochgeladen & aktiv');
  } catch (err) {
    showToast(err.message);
  } finally {
    ev.target.value = '';
  }
}

async function saveCategoryBannerUrl(catId) {
  const input = document.getElementById(`catBannerUrl_${catId}`);
  const url = (input && input.value.trim()) || '';
  await persistCategoryImageUrl(catId, url, 'Kategorie-Bild gespeichert');
}

async function resetCategoryBannerImage(catId, slug) {
  const def = DEFAULT_CATEGORY_BANNERS[slug] || '';
  await persistCategoryImageUrl(catId, def, 'Standard-Kategoriebild wiederhergestellt');
}

async function removeCategoryBannerImage(catId) {
  await persistCategoryImageUrl(catId, '', 'Kategorie-Bild entfernt');
}

// ============================================================
// ITEM IMAGES MANAGER IN SETTINGS (ALL 91 ITEMS)
// ============================================================
function renderAdminItemImagesManager() {
  const grid = document.getElementById('adminItemImagesGrid');
  const filterSel = document.getElementById('adminItemImagesCatFilter');
  const countEl = document.getElementById('adminItemImagesCount');
  if (!grid) return;

  const cats = (adminState.menu && adminState.menu.categories) || [];
  if (cats.length === 0) {
    grid.innerHTML =
      '<div style="grid-column:1/-1;padding:16px;text-align:center;color:#6b7280;font-size:13px;border:1px dashed #d1d5db;border-radius:8px;">Artikel werden geladen…</div>';
    return;
  }

  // Keep category dropdown synced while preserving user's current selection
  if (filterSel) {
    const prevVal = filterSel.value || 'all';
    const expectedLen = cats.length + 1;
    if (filterSel.options.length !== expectedLen) {
      filterSel.innerHTML =
        '<option value="all">Alle Kategorien anzeigen</option>' +
        cats
          .map((c) => `<option value="${c.id}">${escapeHtml(c.name)} (${(c.items || []).length})</option>`)
          .join('');
      if (Array.from(filterSel.options).some((o) => o.value === prevVal)) {
        filterSel.value = prevVal;
      }
    }
  }

  const selectedCatId = filterSel ? filterSel.value : 'all';
  const q = ((document.getElementById('adminItemImagesSearch') && document.getElementById('adminItemImagesSearch').value) || '')
    .trim()
    .toLowerCase();

  const flatItems = [];
  cats.forEach((c) => {
    if (selectedCatId !== 'all' && String(c.id) !== String(selectedCatId)) return;
    (c.items || []).forEach((it) => {
      if (q) {
        const hay = `${it.name} ${it.description || ''} ${c.name}`.toLowerCase();
        if (!hay.includes(q)) return;
      }
      flatItems.push({ item: it, cat: c });
    });
  });

  if (countEl) {
    countEl.textContent = `${flatItems.length} Artikel angezeigt`;
  }

  if (flatItems.length === 0) {
    grid.innerHTML =
      '<div style="grid-column:1/-1;padding:18px;text-align:center;color:#6b7280;font-size:13px;border:1px dashed #d1d5db;border-radius:8px;">Keine Artikel für diesen Filter gefunden.</div>';
    return;
  }

  grid.innerHTML = flatItems
    .map(({ item, cat }) => {
      const imgUrl = (item.image_url || '').trim();
      const isDrink =
        cat.slug === 'softdrinks' ||
        cat.slug === 'biere' ||
        cat.slug === 'ben-jerrys-eis' ||
        imgUrl.includes('/images/drinks/');
      return `
        <div style="border:1px solid #e5e7eb;border-radius:9px;overflow:hidden;background:#ffffff;display:flex;flex-direction:column;">
          <div style="display:flex;align-items:center;gap:10px;padding:10px;border-bottom:1px solid #f1f5f9;">
            ${
              imgUrl
                ? `<img src="${escapeHtml(imgUrl)}" alt="${escapeHtml(item.name)}" loading="lazy" style="width:62px;height:62px;border-radius:8px;object-fit:${isDrink ? 'contain' : 'cover'};padding:${isDrink ? '3px' : '0'};border:1px solid #e5e7eb;background:#fff;flex-shrink:0;" />`
                : `<div style="width:62px;height:62px;border-radius:8px;border:1px dashed #d1d5db;background:#f9fafb;display:flex;align-items:center;justify-content:center;font-size:11px;color:#9ca3af;flex-shrink:0;">Kein Bild</div>`
            }
            <div style="min-width:0;flex:1;">
              <div style="font-size:13px;font-weight:600;color:#111827;line-height:1.25;">${escapeHtml(item.name)}</div>
              <div style="font-size:11px;color:#6b7280;margin-top:3px;">${escapeHtml(cat.name)}</div>
            </div>
          </div>
          <div style="padding:9px 10px;display:flex;flex-direction:column;gap:7px;flex:1;">
            <div style="display:flex;gap:5px;">
              <input id="settingsItemImgUrl_${item.id}" value="${escapeHtml(imgUrl)}" placeholder="Bild-URL oder hochladen..." style="flex:1;min-width:0;padding:5px 8px;border:1px solid #d1d5db;border-radius:6px;font-size:11.5px;" />
              <button type="button" class="btn btn-sm" onclick="saveSettingsItemImageUrl(${item.id})" title="URL übernehmen">OK</button>
            </div>
            <div style="display:flex;gap:5px;flex-wrap:wrap;margin-top:auto;">
              <label class="btn btn-primary btn-sm" style="cursor:pointer;flex:1;text-align:center;">
                Foto hochladen
                <input type="file" accept="image/*" style="display:none;" onchange="uploadSettingsItemImage(${item.id}, event)" />
              </label>
              <button type="button" class="btn btn-sm" onclick="resetSettingsItemImage(${item.id})" title="Standardbild wiederherstellen">Standard</button>
              ${
                imgUrl
                  ? `<button type="button" class="btn btn-danger-outline btn-sm" onclick="removeSettingsItemImage(${item.id})" title="Bild entfernen">×</button>`
                  : ''
              }
            </div>
          </div>
        </div>
      `;
    })
    .join('');
}

async function uploadSettingsItemImage(itemId, ev) {
  await quickUploadItemImage(itemId, ev);
}

async function saveSettingsItemImageUrl(itemId) {
  const input = document.getElementById(`settingsItemImgUrl_${itemId}`);
  const url = (input && input.value.trim()) || '';
  try {
    await apiFetch(`/api/admin/items/${itemId}/image`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ image_url: url }),
    });
    await loadAdminMenu();
    showToast('Artikelbild gespeichert');
  } catch (err) {
    showToast(err.message);
  }
}

async function resetSettingsItemImage(itemId) {
  try {
    await apiFetch(`/api/admin/items/${itemId}/image`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reset: true }),
    });
    await loadAdminMenu();
    showToast('Standard-Artikelbild wiederhergestellt');
  } catch (err) {
    showToast(err.message);
  }
}

async function removeSettingsItemImage(itemId) {
  try {
    await apiFetch(`/api/admin/items/${itemId}/image`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ image_url: '' }),
    });
    await loadAdminMenu();
    showToast('Artikelbild entfernt');
  } catch (err) {
    showToast(err.message);
  }
}

function renderAdminScheduleEditor() {
  const tbody = document.getElementById('adminScheduleTableBody');
  if (!tbody) return;
  const sched =
    adminState.openingSchedule && adminState.openingSchedule.length === 7
      ? adminState.openingSchedule
      : DEFAULT_OPENING_SCHEDULE;
  tbody.innerHTML = sched
    .map(
      (d, idx) => `
      <tr>
        <td><strong>${escapeHtml(d.day)}</strong></td>
        <td>
          <label style="display:inline-flex;align-items:center;gap:6px;cursor:pointer;">
            <input type="checkbox" id="sched_closed_${idx}" ${d.closed ? 'checked' : ''} onchange="toggleScheduleDayClosed(${idx})" />
            <span>Geschlossen</span>
          </label>
        </td>
        <td>
          <input type="time" id="sched_open_${idx}" value="${escapeHtml(d.open || '16:30')}" ${d.closed ? 'disabled' : ''} style="padding:5px 8px;border:1px solid #d1d5db;border-radius:6px;font-size:13px;" />
        </td>
        <td>
          <input type="time" id="sched_close_${idx}" value="${escapeHtml(d.close || '21:50')}" ${d.closed ? 'disabled' : ''} style="padding:5px 8px;border:1px solid #d1d5db;border-radius:6px;font-size:13px;" />
        </td>
      </tr>
    `
    )
    .join('');
}

function toggleScheduleDayClosed(idx) {
  const closed = document.getElementById(`sched_closed_${idx}`).checked;
  const openEl = document.getElementById(`sched_open_${idx}`);
  const closeEl = document.getElementById(`sched_close_${idx}`);
  if (openEl) openEl.disabled = closed;
  if (closeEl) closeEl.disabled = closed;
}

function collectAdminScheduleFromUI() {
  const base =
    adminState.openingSchedule && adminState.openingSchedule.length === 7
      ? adminState.openingSchedule
      : DEFAULT_OPENING_SCHEDULE;
  return base.map((d, idx) => ({
    day: d.day,
    dow: d.dow,
    closed: Boolean(document.getElementById(`sched_closed_${idx}`) && document.getElementById(`sched_closed_${idx}`).checked),
    open: (document.getElementById(`sched_open_${idx}`) && document.getElementById(`sched_open_${idx}`).value) || d.open || '16:30',
    close: (document.getElementById(`sched_close_${idx}`) && document.getElementById(`sched_close_${idx}`).value) || d.close || '21:50',
  }));
}

async function loadSettings() {
  const data = await apiFetch('/api/admin/settings');
  adminState.settings = data.settings || {};
  const s = adminState.settings;
  const setVal = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.value = val !== undefined ? val : '';
  };
  const setChk = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.checked = val !== 'false';
  };
  setVal('set_restaurant_name', s.restaurant_name || 'Pizzeria Feuerstein');
  setVal('set_owner_name', s.owner_name || 'Inh. Junaid Muhammad');
  setVal('set_tax_number', s.tax_number || '6025116451');
  setVal('set_street', s.street || 'Donnerstedterweg 2A');
  setVal('set_zip_city', s.zip_city || '28277 Bremen');
  setVal('set_phone', s.phone || '0421 82878735');
  setVal('set_email', s.email || 'pizzeria.feuerstein@web.de');
  setVal('set_whatsapp_number', s.whatsapp_number || '');
  const waChk = document.getElementById('set_whatsapp_chat_enabled');
  if (waChk) waChk.checked = s.whatsapp_chat_enabled !== 'false';
  updateWhatsAppToggleHint();
  setVal('set_estimated_delivery_min', s.estimated_delivery_min || 40);
  setVal('set_estimated_pickup_min', s.estimated_pickup_min || 20);
  setVal('set_pickup_discount_percent', s.pickup_discount_percent !== undefined ? s.pickup_discount_percent : 10);
  setVal('set_delivery_discount_percent', s.delivery_discount_percent !== undefined ? s.delivery_discount_percent : 0);
  setVal('set_delivery_fee', s.delivery_fee !== undefined ? s.delivery_fee : '1.00');
  setVal('set_top_notice_text', s.top_notice_text || '');
  setVal('set_mode_opposite_note', s.mode_opposite_note || '');
  setVal('set_logo_url', s.logo_url || '/images/feuerstein-logo.png');
  updateAdminLogoPreview();

  const sliderChk = document.getElementById('set_hero_slider_enabled');
  if (sliderChk) sliderChk.checked = s.hero_slider_enabled === 'true';
  setVal('set_hero_slider_interval_sec', s.hero_slider_interval_sec || 5);

  try {
    const parsedImgs = JSON.parse(s.hero_images || '[]');
    adminState.heroImages =
      Array.isArray(parsedImgs) && parsedImgs.length > 0
        ? parsedImgs
        : ['/images/hero-banner-bright.jpg'];
  } catch (_e) {
    adminState.heroImages = ['/images/hero-banner-bright.jpg'];
  }
  renderAdminHeroImages();

  setChk('set_auto_schedule_enabled', s.auto_schedule_enabled);
  setChk('set_allow_preorder_when_closed', s.allow_preorder_when_closed);
  try {
    const parsedSched = JSON.parse(s.opening_schedule || '[]');
    adminState.openingSchedule =
      Array.isArray(parsedSched) && parsedSched.length === 7
        ? parsedSched
        : DEFAULT_OPENING_SCHEDULE.map((x) => ({ ...x }));
  } catch (_e) {
    adminState.openingSchedule = DEFAULT_OPENING_SCHEDULE.map((x) => ({ ...x }));
  }
  renderAdminScheduleEditor();

  setVal('set_paypal_client_id', s.paypal_client_id || '');
  setVal('set_apple_pay_merchant_id', s.apple_pay_merchant_id || '');
  setVal('set_klarna_api_username', s.klarna_api_username || '');
  setVal('set_klarna_api_password', s.klarna_api_password || '');
  setVal('set_visa_mastercard_merchant_id', s.visa_mastercard_merchant_id || '');
  setVal('set_stripe_publishable_key', s.stripe_publishable_key || '');
  setVal('set_stripe_secret_key', s.stripe_secret_key || '');
  setVal('set_admin_password', '');
  setVal('set_admin_password_otp', '');
  setVal('set_admin_security_email', s.admin_security_email || '');
  const twoFaChk = document.getElementById('set_admin_2fa_enabled');
  if (twoFaChk) twoFaChk.checked = s.admin_2fa_enabled === 'true';
  const pwOtpChk = document.getElementById('set_admin_pw_change_require_otp');
  if (pwOtpChk) pwOtpChk.checked = s.admin_pw_change_require_otp !== 'false';
  updateAdmin2faBadge();

  // Print calibration settings (safe 68mm + 5mm left inset!)
  setVal('set_print_width_mm', s.print_width_mm || 68);
  setVal('set_print_margin_left_mm', s.print_margin_left_mm !== undefined ? s.print_margin_left_mm : 5);
  setVal('set_print_margin_right_mm', s.print_margin_right_mm !== undefined ? s.print_margin_right_mm : 3);
  setVal('set_print_font_size_px', s.print_font_size_px || 11);
  applyPrintCalibrationToCss(s);

  // WinOrder REST API settings
  setChk('set_winorder_enabled', s.winorder_enabled);
  setVal('set_winorder_username', s.winorder_username || 'feuerstein');
  setVal('set_winorder_password', s.winorder_password || 'feuerstein2026');
  setVal('set_winorder_store_id', s.winorder_store_id || '1');
  const winorderBaseUrl = `${window.location.origin}/api/winorder`;
  setVal('winorderEndpointDisplay', winorderBaseUrl);
  const guideCode = document.getElementById('winorderGuideUrl');
  if (guideCode) guideCode.textContent = winorderBaseUrl;
  setVal(
    'winorderLastPollDisplay',
    s.winorder_last_poll ? formatDateTimeDE(s.winorder_last_poll) + ' Uhr' : 'Noch kein Abruf durch WinOrder'
  );

  setChk('set_pay_cash_enabled', s.pay_cash_enabled);
  setChk('set_pay_card_door_enabled', s.pay_card_door_enabled);
  setChk('set_pay_paypal_enabled', s.pay_paypal_enabled);
  setChk('set_pay_apple_pay_enabled', s.pay_apple_pay_enabled);
  setChk('set_pay_google_pay_enabled', s.pay_google_pay_enabled);
  setChk('set_pay_klarna_enabled', s.pay_klarna_enabled);
  setChk('set_pay_visa_mastercard_enabled', s.pay_visa_mastercard_enabled);
  setChk('set_pay_stripe_enabled', s.pay_stripe_enabled);

  // SMS, E-Mail & OTP Settings (OTP defaults to OFF = false!)
  setChk('set_sms_order_confirmation_enabled', s.sms_order_confirmation_enabled);
  setChk('set_email_order_confirmation_enabled', s.email_order_confirmation_enabled);
  setChk('set_notify_on_accept_enabled', s.notify_on_accept_enabled);
  const otpChk = document.getElementById('set_otp_enabled');
  if (otpChk) otpChk.checked = s.otp_enabled === 'true';
  setVal('set_otp_expiry_minutes', s.otp_expiry_minutes || 10);
  setVal(
    'set_otp_sms_template',
    s.otp_sms_template || 'Ihr Pizzeria Feuerstein Bestätigungs-Code lautet: {{CODE}} (gültig {{MIN}} Min.)'
  );
  // Stempelkarte / Treueprogramm (standardmäßig AUS = false!)
  const stampChk = document.getElementById('set_stamp_card_enabled');
  if (stampChk) stampChk.checked = s.stamp_card_enabled === 'true';
  setVal('set_stamp_card_goal', s.stamp_card_goal || 10);
  setVal('set_stamp_card_min_order', s.stamp_card_min_order || 15);
  setVal('set_stamp_card_reward_type', s.stamp_card_reward_type || 'free_item');
  setVal('set_stamp_card_reward_amount', s.stamp_card_reward_amount || '9.90');
  setVal('set_stamp_card_reward_text', s.stamp_card_reward_text || '1 Gratis-Baguette (z. B. Baguette Chicken Ananas)');
  toggleStampRewardTypeFields();
  setVal('set_sms_provider', s.sms_provider || 'seven');
  setVal('set_sms_sender_name', s.sms_sender_name || 'Feuerstein');
  setVal('set_sms_seven_api_key', s.sms_seven_api_key || '');
  setVal('set_sms_twilio_sid', s.sms_twilio_sid || '');
  setVal('set_sms_twilio_token', s.sms_twilio_token || '');
  setVal('set_sms_twilio_from', s.sms_twilio_from || '');
  setVal('set_email_provider', s.email_provider || 'smtp');
  setVal('set_gmail_webapp_url', s.gmail_webapp_url || '');
  setVal('set_gmail_webapp_secret', s.gmail_webapp_secret || '');
  setVal('set_email_api_key', s.email_api_key || '');
  setVal('set_smtp_host', s.smtp_host || 'smtp.web.de');
  setVal('set_smtp_port', s.smtp_port || 587);
  setVal('set_smtp_user', s.smtp_user || '');
  setVal('set_smtp_pass', s.smtp_pass || '');
  setVal('set_smtp_from_email', s.smtp_from_email || s.email || 'pizzeria.feuerstein@web.de');
  setVal('set_smtp_from_name', s.smtp_from_name || s.restaurant_name || 'Pizzeria Feuerstein');
  toggleEmailProviderFields();
  toggleSmsProviderFields();

  updateAcceptingButton();
  if (!adminState.menu || !adminState.menu.categories || adminState.menu.categories.length === 0) {
    await loadAdminMenu();
  } else {
    renderAdminCategoryImagesManager();
    renderAdminItemImagesManager();
  }
  populateStampRewardDropdowns();
}

function updateAcceptingButton() {
  const active = adminState.settings.accepting_orders !== 'false';
  const btn = document.getElementById('acceptingToggleBtn');
  if (btn) {
    btn.textContent = active ? 'Annahme: Aktiv' : '⏸ PAUSIERT';
    btn.className = active ? 'btn btn-sm' : 'btn btn-sm btn-paused-toggle';
    btn.setAttribute('aria-label', active ? 'Online-Bestellungen aktiv' : 'Online-Bestellungen pausiert');
  }
}

async function toggleAcceptingOrders() {
  const next = adminState.settings.accepting_orders === 'false' ? 'true' : 'false';
  await apiFetch('/api/admin/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ accepting_orders: next }),
  });
  adminState.settings.accepting_orders = next;
  updateAcceptingButton();
  showToast(next === 'true' ? 'Bestellannahme aktiviert' : 'Bestellannahme pausiert');
}

async function saveSettings(e) {
  e.preventDefault();
  const payload = {
    restaurant_name: document.getElementById('set_restaurant_name').value.trim(),
    owner_name: document.getElementById('set_owner_name').value.trim(),
    tax_number: document.getElementById('set_tax_number').value.trim(),
    street: document.getElementById('set_street').value.trim(),
    zip_city: document.getElementById('set_zip_city').value.trim(),
    phone: document.getElementById('set_phone').value.trim(),
    email: document.getElementById('set_email').value.trim(),
    whatsapp_number: (document.getElementById('set_whatsapp_number') ? document.getElementById('set_whatsapp_number').value.trim() : ''),
    whatsapp_chat_enabled: (document.getElementById('set_whatsapp_chat_enabled') && !document.getElementById('set_whatsapp_chat_enabled').checked) ? 'false' : 'true',
    estimated_delivery_min: document.getElementById('set_estimated_delivery_min').value,
    estimated_pickup_min: document.getElementById('set_estimated_pickup_min').value,
    pickup_discount_percent: document.getElementById('set_pickup_discount_percent').value,
    delivery_discount_percent: document.getElementById('set_delivery_discount_percent').value,
    delivery_fee: document.getElementById('set_delivery_fee').value,
    top_notice_text: document.getElementById('set_top_notice_text').value.trim(),
    mode_opposite_note: document.getElementById('set_mode_opposite_note').value.trim(),
    logo_url: document.getElementById('set_logo_url').value.trim() || '/images/feuerstein-logo.png',
    hero_images: JSON.stringify(
      adminState.heroImages && adminState.heroImages.length > 0
        ? adminState.heroImages
        : ['/images/hero-banner-bright.jpg']
    ),
    hero_slider_enabled: String(Boolean(document.getElementById('set_hero_slider_enabled').checked)),
    hero_slider_interval_sec: document.getElementById('set_hero_slider_interval_sec').value || '5',
    auto_schedule_enabled: String(Boolean(document.getElementById('set_auto_schedule_enabled').checked)),
    allow_preorder_when_closed: String(Boolean(document.getElementById('set_allow_preorder_when_closed').checked)),
    opening_schedule: JSON.stringify(collectAdminScheduleFromUI()),
    pay_cash_enabled: String(document.getElementById('set_pay_cash_enabled').checked),
    pay_card_door_enabled: String(document.getElementById('set_pay_card_door_enabled').checked),
    pay_paypal_enabled: String(document.getElementById('set_pay_paypal_enabled').checked),
    pay_apple_pay_enabled: String(document.getElementById('set_pay_apple_pay_enabled').checked),
    pay_google_pay_enabled: String(document.getElementById('set_pay_google_pay_enabled').checked),
    pay_klarna_enabled: String(document.getElementById('set_pay_klarna_enabled').checked),
    pay_visa_mastercard_enabled: String(document.getElementById('set_pay_visa_mastercard_enabled').checked),
    pay_stripe_enabled: String(document.getElementById('set_pay_stripe_enabled').checked),
    paypal_client_id: document.getElementById('set_paypal_client_id').value.trim(),
    apple_pay_merchant_id: document.getElementById('set_apple_pay_merchant_id').value.trim(),
    klarna_api_username: document.getElementById('set_klarna_api_username').value.trim(),
    klarna_api_password: document.getElementById('set_klarna_api_password').value.trim(),
    visa_mastercard_merchant_id: document.getElementById('set_visa_mastercard_merchant_id').value.trim(),
    stripe_publishable_key: document.getElementById('set_stripe_publishable_key').value.trim(),
    stripe_secret_key: document.getElementById('set_stripe_secret_key').value.trim(),
    admin_2fa_enabled: String(Boolean(document.getElementById('set_admin_2fa_enabled') && document.getElementById('set_admin_2fa_enabled').checked)),
    admin_security_email: (document.getElementById('set_admin_security_email') ? document.getElementById('set_admin_security_email').value.trim() : ''),
    admin_pw_change_require_otp: String(
      document.getElementById('set_admin_pw_change_require_otp')
        ? Boolean(document.getElementById('set_admin_pw_change_require_otp').checked)
        : true
    ),
    admin_password: document.getElementById('set_admin_password').value.trim(),
    password_otp_code: (document.getElementById('set_admin_password_otp') ? document.getElementById('set_admin_password_otp').value.trim() : ''),
    print_width_mm: document.getElementById('set_print_width_mm').value,
    print_margin_left_mm: document.getElementById('set_print_margin_left_mm').value,
    print_margin_right_mm: document.getElementById('set_print_margin_right_mm').value,
    print_font_size_px: document.getElementById('set_print_font_size_px').value,
    winorder_enabled: String(document.getElementById('set_winorder_enabled').checked),
    winorder_username: document.getElementById('set_winorder_username').value.trim() || 'feuerstein',
    winorder_password: document.getElementById('set_winorder_password').value.trim() || 'feuerstein2026',
    winorder_store_id: document.getElementById('set_winorder_store_id').value.trim() || '1',
    sms_order_confirmation_enabled: String(Boolean(document.getElementById('set_sms_order_confirmation_enabled').checked)),
    email_order_confirmation_enabled: String(Boolean(document.getElementById('set_email_order_confirmation_enabled').checked)),
    notify_on_accept_enabled: String(Boolean(document.getElementById('set_notify_on_accept_enabled').checked)),
    otp_enabled: String(Boolean(document.getElementById('set_otp_enabled').checked)),
    otp_expiry_minutes: document.getElementById('set_otp_expiry_minutes').value || '10',
    otp_sms_template: document.getElementById('set_otp_sms_template').value.trim(),
    stamp_card_enabled: String(Boolean(document.getElementById('set_stamp_card_enabled') && document.getElementById('set_stamp_card_enabled').checked)),
    stamp_card_goal: (document.getElementById('set_stamp_card_goal') && document.getElementById('set_stamp_card_goal').value) || '10',
    stamp_card_min_order: (document.getElementById('set_stamp_card_min_order') && document.getElementById('set_stamp_card_min_order').value) || '15',
    stamp_card_reward_type: (document.getElementById('set_stamp_card_reward_type') && document.getElementById('set_stamp_card_reward_type').value) || 'free_item',
    stamp_card_reward_item_id: (document.getElementById('set_stamp_card_reward_item_id') && document.getElementById('set_stamp_card_reward_item_id').value) || '',
    stamp_card_reward_category_slug: (document.getElementById('set_stamp_card_reward_category_slug') && document.getElementById('set_stamp_card_reward_category_slug').value) || 'baguette',
    stamp_card_reward_amount: (document.getElementById('set_stamp_card_reward_amount') && document.getElementById('set_stamp_card_reward_amount').value) || '9.90',
    stamp_card_reward_text: (document.getElementById('set_stamp_card_reward_text') && document.getElementById('set_stamp_card_reward_text').value.trim()) || '1 Gratis-Baguette (z. B. Baguette Chicken Ananas)',
    sms_provider: document.getElementById('set_sms_provider').value || 'seven',
    sms_sender_name: document.getElementById('set_sms_sender_name').value.trim() || 'Feuerstein',
    sms_seven_api_key: document.getElementById('set_sms_seven_api_key').value.trim(),
    sms_twilio_sid: document.getElementById('set_sms_twilio_sid').value.trim(),
    sms_twilio_token: document.getElementById('set_sms_twilio_token').value.trim(),
    sms_twilio_from: document.getElementById('set_sms_twilio_from').value.trim(),
    email_provider: (document.getElementById('set_email_provider') && document.getElementById('set_email_provider').value) || 'smtp',
    gmail_webapp_url: (document.getElementById('set_gmail_webapp_url') && document.getElementById('set_gmail_webapp_url').value.trim()) || '',
    gmail_webapp_secret: (document.getElementById('set_gmail_webapp_secret') && document.getElementById('set_gmail_webapp_secret').value.trim()) || '',
    email_api_key: (document.getElementById('set_email_api_key') && document.getElementById('set_email_api_key').value.trim()) || '',
    smtp_host: document.getElementById('set_smtp_host').value.trim(),
    smtp_port: document.getElementById('set_smtp_port').value || '587',
    smtp_user: document.getElementById('set_smtp_user').value.trim(),
    smtp_pass: document.getElementById('set_smtp_pass').value.trim(),
    smtp_from_email: document.getElementById('set_smtp_from_email').value.trim(),
    smtp_from_name: document.getElementById('set_smtp_from_name').value.trim(),
  };
  try {
    const data = await apiFetch('/api/admin/settings', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    adminState.settings = { ...adminState.settings, ...payload, ...(data.settings || {}) };
    applyPrintCalibrationToCss(adminState.settings);
    document.getElementById('set_admin_password').value = '';
    if (document.getElementById('set_admin_password_otp')) {
      document.getElementById('set_admin_password_otp').value = '';
    }
    showToast('Einstellungen gespeichert');
  } catch (err) {
    showToast(err.message);
  }
}

function updateAdmin2faBadge() {
  const chk = document.getElementById('set_admin_2fa_enabled');
  const badge = document.getElementById('admin2faStateBadge');
  if (!chk || !badge) return;
  const on = chk.checked;
  badge.textContent = on ? 'AKTIV (2FA)' : 'AUS';
  badge.style.background = on ? '#16a34a' : '#64748b';
}

function toggleEmailProviderFields() {
  const sel = document.getElementById('set_email_provider');
  const prov = (sel && sel.value) || 'smtp';
  const gmailBox = document.querySelector('.email-prov-gmail_webapp');
  const apiBox = document.querySelector('.email-prov-api');
  const smtpBox = document.querySelector('.email-prov-smtp');
  const apiLbl = document.getElementById('emailApiKeyLabel');
  if (gmailBox) gmailBox.style.display = prov === 'gmail_webapp' ? '' : 'none';
  if (apiBox) apiBox.style.display = prov === 'brevo' || prov === 'resend' ? '' : 'none';
  if (smtpBox) smtpBox.style.display = prov === 'smtp' ? '' : 'none';
  if (apiLbl) {
    apiLbl.textContent =
      prov === 'brevo'
        ? 'Brevo API-Key (xkeysib-... · HTTPS Port 443)'
        : 'Resend API-Key (re_... · HTTPS Port 443)';
  }
}

function copyGmailWebAppScript() {
  const secVal = (document.getElementById('set_gmail_webapp_secret') && document.getElementById('set_gmail_webapp_secret').value.trim()) || '';
  const safeSecret = secVal && !/^•+$/.test(secVal) ? secVal.replace(/"/g, '\\"') : '';
  const scriptCode = `function doPost(e) {
  try {
    var data = JSON.parse(e.postData.contents || "{}");
    var SECRET = "${safeSecret}";
    if (SECRET && data.secret !== SECRET) {
      return ContentService.createTextOutput(JSON.stringify({ ok: false, error: "Ungültiger Schlüssel" })).setMimeType(ContentService.MimeType.JSON);
    }
    var opts = { name: data.fromName || "Pizzeria Feuerstein" };
    if (data.html) opts.htmlBody = data.html;
    if (data.attachments && data.attachments.length) {
      opts.attachments = data.attachments.map(function(a) {
        return Utilities.newBlob(Utilities.base64Decode(a.contentBase64), a.contentType || "application/octet-stream", a.filename);
      });
    }
    GmailApp.sendEmail(data.to, data.subject || "Nachricht", data.text || "", opts);
    return ContentService.createTextOutput(JSON.stringify({ ok: true })).setMimeType(ContentService.MimeType.JSON);
  } catch (err) {
    return ContentService.createTextOutput(JSON.stringify({ ok: false, error: String(err) })).setMimeType(ContentService.MimeType.JSON);
  }
}`;
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(scriptCode).then(
      () => showToast('Google Apps Script kopiert! Jetzt bei script.google.com einfügen.'),
      () => prompt('Bitte Skript kopieren:', scriptCode)
    );
  } else {
    prompt('Bitte Skript kopieren:', scriptCode);
  }
}

function collectCurrentSmtpOverride() {
  const val = (id) => {
    const el = document.getElementById(id);
    return el ? String(el.value || '').trim() : '';
  };
  return {
    email_provider: val('set_email_provider') || 'smtp',
    gmail_webapp_url: val('set_gmail_webapp_url'),
    gmail_webapp_secret: val('set_gmail_webapp_secret'),
    email_api_key: val('set_email_api_key'),
    smtp_host: val('set_smtp_host'),
    smtp_port: val('set_smtp_port'),
    smtp_user: val('set_smtp_user'),
    smtp_pass: val('set_smtp_pass'),
    smtp_from_email: val('set_smtp_from_email'),
    smtp_from_name: val('set_smtp_from_name'),
  };
}

async function sendAdminPasswordOtp() {
  const btn = document.getElementById('btnSendPwOtp');
  const hint = document.getElementById('adminPwOtpHint');
  const secEmail = (document.getElementById('set_admin_security_email') ? document.getElementById('set_admin_security_email').value.trim() : '') ||
    (document.getElementById('set_email') ? document.getElementById('set_email').value.trim() : '');
  const prevText = btn ? btn.textContent : '';
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Sende...';
  }
  if (hint) {
    hint.style.color = '#475569';
    hint.textContent = '⏳ Sende 6-stelligen Bestätigungscode...';
  }
  try {
    const data = await apiFetch('/api/admin/password-otp/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: secEmail, smtp_override: collectCurrentSmtpOverride() }),
    });
    if (hint) {
      hint.style.color = '#15803d';
      hint.textContent = `✅ ${data.message || '6-stelliger Code wurde per E-Mail gesendet!'}`;
    }
    showToast(data.message || 'Bestätigungscode per E-Mail gesendet!');
  } catch (err) {
    if (hint) {
      hint.style.color = '#b91c1c';
      hint.textContent = `⚠️ ${err.message}`;
    }
    showToast(err.message);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = prevText || 'Code senden';
    }
  }
}

async function testAdminSecurityEmail() {
  const btn = document.getElementById('btnTestSecEmail');
  const statusEl = document.getElementById('secEmailTestStatus');
  const secEmail = (document.getElementById('set_admin_security_email') ? document.getElementById('set_admin_security_email').value.trim() : '') ||
    (document.getElementById('set_email') ? document.getElementById('set_email').value.trim() : '');
  const prevText = btn ? btn.textContent : '';
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Sende...';
  }
  if (statusEl) {
    statusEl.style.color = '#475569';
    statusEl.textContent = '⏳ Test-E-Mail wird gesendet...';
  }
  showToast('Test-E-Mail wird gesendet...');
  try {
    const data = await apiFetch('/api/admin/security-email/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: secEmail, smtp_override: collectCurrentSmtpOverride() }),
    });
    if (statusEl) {
      statusEl.style.color = '#15803d';
      statusEl.textContent = `✅ ${data.message || 'Test-E-Mail erfolgreich gesendet!'}`;
    }
    showToast(data.message || 'Test-E-Mail erfolgreich gesendet!');
  } catch (err) {
    if (statusEl) {
      statusEl.style.color = '#b91c1c';
      statusEl.textContent = `⚠️ ${err.message}`;
    }
    showToast(err.message);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = prevText || 'Test-E-Mail senden';
    }
  }
}

async function saveDesktopServerUrl() {
  const url = document.getElementById('desktopServerUrlInput').value.trim();
  if (!url || !window.feuersteinDesktop) return;
  await window.feuersteinDesktop.setServerUrl(url);
}

function toggleSmsProviderFields() {
  const sel = document.getElementById('set_sms_provider');
  const provider = (sel && sel.value) || 'seven';
  document.querySelectorAll('.sms-seven-field').forEach((el) => {
    el.style.display = provider === 'seven' ? '' : 'none';
  });
  document.querySelectorAll('.sms-twilio-field').forEach((el) => {
    el.style.display = provider === 'twilio' ? '' : 'none';
  });
}

async function sendAdminTestSms() {
  const phone = (document.getElementById('testSmsPhoneInput') && document.getElementById('testSmsPhoneInput').value.trim()) || '';
  if (!phone) {
    showToast('Bitte zuerst eine Test-Handynummer eingeben');
    return;
  }
  try {
    const data = await apiFetch('/api/admin/notifications/test-sms', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone }),
    });
    showToast(data.message || 'Test-SMS gesendet!');
  } catch (err) {
    showToast(err.message);
  }
}

async function sendAdminTestEmail() {
  const btn = document.getElementById('btnSendSmtpTestEmail');
  const statusEl = document.getElementById('smtpTestEmailStatus');
  const email = (document.getElementById('testEmailAddrInput') && document.getElementById('testEmailAddrInput').value.trim()) || '';
  if (!email) {
    showToast('Bitte zuerst eine Test-E-Mail-Adresse eingeben');
    if (statusEl) {
      statusEl.style.color = '#b91c1c';
      statusEl.textContent = '⚠️ Bitte zuerst eine Test-E-Mail-Adresse eingeben.';
    }
    return;
  }
  const prevText = btn ? btn.textContent : '';
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Sende...';
  }
  if (statusEl) {
    statusEl.style.color = '#475569';
    statusEl.textContent = '⏳ Verbinde mit SMTP-Server...';
  }
  showToast('Test-E-Mail wird gesendet...');
  try {
    const data = await apiFetch('/api/admin/notifications/test-email', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, smtp_override: collectCurrentSmtpOverride() }),
    });
    if (statusEl) {
      statusEl.style.color = '#15803d';
      statusEl.textContent = `✅ ${data.message || 'Test-E-Mail erfolgreich gesendet!'}`;
    }
    showToast(data.message || 'Test-E-Mail gesendet!');
  } catch (err) {
    if (statusEl) {
      statusEl.style.color = '#b91c1c';
      statusEl.textContent = `⚠️ ${err.message}`;
    }
    showToast(err.message);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = prevText || 'Test-E-Mail senden';
    }
  }
}

// ============================================================
// STEMPEL & KASSE (POS-TREUEPROGRAMM + AUTOMATISCHER RECHNUNGSABZUG)
// ============================================================
const posStampState = {
  customers: [],
  selectedId: null,
  goal: 10,
  minOrder: 15,
  defaultReward: null,
  searchTimer: null,
};

function toggleStampRewardTypeFields() {
  const typeEl = document.getElementById('set_stamp_card_reward_type');
  if (!typeEl) return;
  const val = typeEl.value || 'free_item';
  const itemF = document.getElementById('stampRewardItemField');
  const catF = document.getElementById('stampRewardCatField');
  const euroF = document.getElementById('stampRewardEuroField');
  if (itemF) itemF.style.display = val === 'free_item' ? 'block' : 'none';
  if (catF) catF.style.display = val === 'free_category' ? 'block' : 'none';
  if (euroF) euroF.style.display = val === 'fixed_euro' ? 'block' : 'none';
}

function getAllMenuItemsFlat() {
  const list = [];
  const cats = (adminState.menu && adminState.menu.categories) || [];
  cats.forEach((c) => {
    (c.items || []).forEach((it) => {
      const firstVar = it.variants && it.variants[0];
      list.push({
        id: it.id,
        name: it.name,
        category_name: c.name,
        category_slug: c.slug,
        price: firstVar ? Number(firstVar.price) : 0,
      });
    });
  });
  return list;
}

function populateStampRewardDropdowns() {
  const itemSel = document.getElementById('set_stamp_card_reward_item_id');
  const catSel = document.getElementById('set_stamp_card_reward_category_slug');
  const s = adminState.settings || {};
  const cats = (adminState.menu && adminState.menu.categories) || [];

  if (itemSel && cats.length) {
    const items = getAllMenuItemsFlat();
    let defaultId = String(s.stamp_card_reward_item_id || '');
    if (!defaultId) {
      const chAn = items.find((i) => i.name.toLowerCase().includes('chicken ananas'));
      if (chAn) defaultId = String(chAn.id);
    }
    itemSel.innerHTML = items
      .map(
        (it) =>
          `<option value="${it.id}" ${String(it.id) === defaultId ? 'selected' : ''}>${escapeHtml(it.category_name)} · ${escapeHtml(it.name)} (${fmtPrice(it.price)})</option>`
      )
      .join('');
  }

  if (catSel && cats.length) {
    const savedSlug = s.stamp_card_reward_category_slug || 'baguette';
    catSel.innerHTML = cats
      .map(
        (c) =>
          `<option value="${escapeHtml(c.slug)}" ${c.slug === savedSlug ? 'selected' : ''}>${escapeHtml(c.name)}</option>`
      )
      .join('');
  }
  toggleStampRewardTypeFields();
}

function togglePosNewCustomerForm() {
  const box = document.getElementById('posNewCustomerBox');
  if (!box) return;
  box.style.display = box.style.display === 'none' ? 'block' : 'none';
}

function debouncedLoadPosStamps() {
  if (posStampState.searchTimer) clearTimeout(posStampState.searchTimer);
  posStampState.searchTimer = setTimeout(() => loadPosStampCustomers(), 220);
}

async function loadPosStampCustomers(selectAfterId = null) {
  try {
    if (!adminState.menu || !adminState.menu.categories || adminState.menu.categories.length === 0) {
      await loadAdminMenu();
    }
    const q = (document.getElementById('posStampSearchInput') && document.getElementById('posStampSearchInput').value.trim()) || '';
    const data = await apiFetch(`/api/admin/stamps/customers?q=${encodeURIComponent(q)}`);
    posStampState.customers = data.customers || [];
    posStampState.goal = Number(data.stamp_goal || 10);
    posStampState.minOrder = Number(data.stamp_min_order || 15);
    posStampState.defaultReward = data.default_reward || null;
    if (selectAfterId) {
      posStampState.selectedId = Number(selectAfterId);
    } else if (
      posStampState.selectedId &&
      !posStampState.customers.some((c) => Number(c.id) === Number(posStampState.selectedId))
    ) {
      posStampState.selectedId = posStampState.customers[0] ? Number(posStampState.customers[0].id) : null;
    } else if (!posStampState.selectedId && posStampState.customers.length > 0) {
      posStampState.selectedId = Number(posStampState.customers[0].id);
    }
    renderPosStampCustomerList();
    renderPosStampTerminal();
  } catch (err) {
    showToast(err.message || 'Stempel-Kunden konnten nicht geladen werden.');
  }
}

function renderPosStampCustomerList() {
  const listEl = document.getElementById('posStampCustomerList');
  const cntEl = document.getElementById('posStampCount');
  if (cntEl) cntEl.textContent = String(posStampState.customers.length);
  if (!listEl) return;

  if (!posStampState.customers.length) {
    listEl.innerHTML = `<div style="padding:18px;text-align:center;color:#64748b;font-size:13px;">Noch kein Kunde gefunden. Klicke oben auf <strong>„+ Neuer Kassenkunde“</strong>!</div>`;
    return;
  }

  listEl.innerHTML = posStampState.customers
    .map((c) => {
      const active = Number(c.id) === Number(posStampState.selectedId);
      const hasVoucher = Number(c.reward_vouchers || 0) > 0;
      const rewLabel = (c.resolved_reward && c.resolved_reward.label) || 'Gratis-Prämie';
      return `
        <button type="button" onclick="selectPosStampCustomer(${c.id})" style="text-align:left;width:100%;padding:10px 12px;border-radius:10px;cursor:pointer;border:1.5px solid ${active ? '#ea580c' : hasVoucher ? '#86efac' : '#e2e8f0'};background:${active ? '#fff7ed' : hasVoucher ? '#f0fdf4' : '#ffffff'};display:flex;flex-direction:column;gap:4px;">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
            <strong style="font-size:13.5px;color:#0f172a;">${escapeHtml(c.full_name || c.first_name)}</strong>
            <span style="font-size:11.5px;font-weight:700;padding:2px 8px;border-radius:999px;background:${hasVoucher ? '#16a34a' : '#f1f5f9'};color:${hasVoucher ? '#ffffff' : '#334155'};">
              ${hasVoucher ? `🎁 ${c.reward_vouchers}× GRATIS` : `${c.stamp_balance}/${posStampState.goal}`}
            </span>
          </div>
          <div style="font-size:12px;color:#64748b;">
            ${c.phone ? `📞 ${escapeHtml(c.phone)}` : ''}${c.phone && c.email && !c.email.endsWith('@kunde.local') ? ' · ' : ''}${c.email && !c.email.endsWith('@kunde.local') ? escapeHtml(c.email) : ''}
          </div>
          ${hasVoucher ? `<div style="font-size:11.5px;font-weight:600;color:#15803d;">Nächste Rechnung: ${escapeHtml(rewLabel)}</div>` : ''}
        </button>
      `;
    })
    .join('');
}

function selectPosStampCustomer(id) {
  posStampState.selectedId = Number(id);
  renderPosStampCustomerList();
  renderPosStampTerminal();
}

function renderPosStampTerminal() {
  const card = document.getElementById('posStampTerminalCard');
  if (!card) return;
  const cust = posStampState.customers.find((c) => Number(c.id) === Number(posStampState.selectedId));
  if (!cust) {
    card.innerHTML = `<div style="text-align:center;color:#64748b;padding:36px 14px;font-size:13.5px;">Wähle links einen Kunden aus oder lege oben einen neuen Kassenkunden an.</div>`;
    return;
  }

  const goal = Number(cust.stamp_goal || posStampState.goal || 10);
  const balance = Number(cust.stamp_balance || 0);
  const vouchers = Number(cust.reward_vouchers || 0);
  const reward = cust.resolved_reward || posStampState.defaultReward || { label: 'Gratis-Prämie', default_price: 9.9 };
  const deductVal = Number(reward.default_price || reward.amount || 0);

  let dotsHtml = '';
  for (let i = 1; i <= goal; i++) {
    const hit = i <= balance;
    dotsHtml += `<span style="width:28px;height:28px;border-radius:50%;display:inline-flex;align-items:center;justify-content:center;font-size:12px;font-weight:800;background:${hit ? '#16a34a' : '#f1f5f9'};color:${hit ? '#ffffff' : '#64748b'};border:1.5px solid ${hit ? '#15803d' : '#cbd5e1'};">${hit ? '✓' : i}</span>`;
  }

  const allItems = getAllMenuItemsFlat();
  const preferredItemId =
    Number(cust.reward_item_id || 0) ||
    (reward.item_id ? Number(reward.item_id) : 0) ||
    ((allItems.find((i) => i.name.toLowerCase().includes('chicken ananas')) || allItems[0] || {}).id || 0);

  const itemOptionsHtml = allItems
    .map(
      (it) =>
        `<option value="${it.id}" ${Number(it.id) === Number(preferredItemId) ? 'selected' : ''}>${escapeHtml(it.name)} (${fmtPrice(it.price)})</option>`
    )
    .join('');

  const logsHtml = (cust.stamp_logs || []).length
    ? cust.stamp_logs
        .map(
          (l) => `
          <div style="display:flex;justify-content:space-between;gap:8px;padding:6px 0;border-bottom:1px solid #f1f5f9;font-size:12px;">
            <span style="color:#334155;">${escapeHtml(l.note || 'Buchung')}</span>
            <span style="color:#94a3b8;white-space:nowrap;">${formatDateShortDE(l.created_at)} ${formatTimeDE(l.created_at)}</span>
          </div>`
        )
        .join('')
    : '<div style="font-size:12px;color:#94a3b8;">Noch keine Stempel-Buchungen.</div>';

  card.innerHTML = `
    <div style="display:flex;justify-content:space-between;align-items:flex-start;flex-wrap:wrap;gap:10px;padding-bottom:12px;border-bottom:1px solid #e2e8f0;margin-bottom:14px;">
      <div>
        <h3 style="margin:0;font-size:18px;color:#0f172a;">${escapeHtml(cust.full_name || cust.first_name)}</h3>
        <div style="font-size:13px;color:#64748b;margin-top:2px;">
          ${cust.phone ? `📞 ${escapeHtml(cust.phone)}` : 'Keine Telefonnummer'} · ${cust.order_count || 0} Online-Bestellungen
        </div>
      </div>
      <div style="text-align:right;">
        <div style="font-size:11.5px;color:#64748b;">Offene Gratis-Prämien</div>
        <div style="font-size:20px;font-weight:800;color:${vouchers > 0 ? '#15803d' : '#64748b'};">${vouchers}×</div>
      </div>
    </div>

    <!-- 1) STEMPEL BUCHEN -->
    <div style="background:#f8fafc;border:1px solid #e2e8f0;border-radius:12px;padding:12px 14px;margin-bottom:14px;">
      <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;flex-wrap:wrap;gap:8px;">
        <strong style="font-size:13.5px;color:#0f172a;">Stempelstand: ${balance} von ${goal}</strong>
        <div style="display:flex;gap:8px;">
          <button type="button" class="btn btn-sm" onclick="posAddStamp(${cust.id}, -1)" title="1 Stempel abziehen">−1 Korrektur</button>
          <button type="button" class="btn btn-green btn-sm" style="font-size:13.5px;padding:7px 14px;" onclick="posAddStamp(${cust.id}, 1)">+1 Stempel buchen</button>
        </div>
      </div>
      <div style="display:flex;flex-wrap:wrap;gap:6px;">${dotsHtml}</div>
    </div>

    <!-- 2) GRATIS-GERICHT (z. B. BAGUETTE CHICKEN ANANAS) FÜR NÄCHSTE RECHNUNG HINTERLEGEN -->
    <div style="background:#fff7ed;border:1px solid #fdba74;border-radius:12px;padding:12px 14px;margin-bottom:14px;">
      <strong style="display:block;font-size:13.5px;color:#9a3412;margin-bottom:4px;">🎁 Gratis-Artikel für die nächste Rechnung festlegen</strong>
      <p style="font-size:12px;color:#7c2d12;margin:0 0 8px;">
        z. B. Kunde bekommt <strong>Baguette Chicken Ananas</strong> gratis → einfach hier speichern, dann wird der Preis auf seiner <strong>nächsten Rechnung automatisch abgezogen</strong> (online &amp; an der Kasse)!
      </p>
      <div style="display:flex;gap:8px;flex-wrap:wrap;">
        <select id="posGrantItemSelect" style="flex:1;min-width:200px;padding:8px 10px;border:1px solid #fdba74;border-radius:8px;font-size:13px;background:#ffffff;">
          ${itemOptionsHtml}
        </select>
        <button type="button" class="btn btn-primary btn-sm" onclick="posGrantFreeItem(${cust.id})">Für nächste Rechnung speichern</button>
      </div>
    </div>

    <!-- 3) LIVE KASSEN-ABZUG (SOFORT EINLÖSEN BEI BAR / TELEFON) -->
    <div style="background:${vouchers > 0 ? '#f0fdf4' : '#f8fafc'};border:1.5px solid ${vouchers > 0 ? '#4ade80' : '#e2e8f0'};border-radius:12px;padding:14px;margin-bottom:14px;">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px;flex-wrap:wrap;">
        <strong style="font-size:14px;color:${vouchers > 0 ? '#166534' : '#64748b'};">
          ${vouchers > 0 ? `✅ Aktiv: ${escapeHtml(reward.label)} (-${fmtPrice(deductVal)})` : 'Aktuell keine offene Gratis-Prämie zum Abziehen'}
        </strong>
      </div>
      ${
        vouchers > 0
          ? `
        <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-bottom:10px;">
          <div style="flex:1;min-width:160px;">
            <label style="display:block;font-size:11.5px;color:#15803d;font-weight:600;margin-bottom:3px;">Aktuelle Rechnung (€) eintippen:</label>
            <input id="posBillAmountInput" type="number" min="0" step="0.1" placeholder="z. B. 24,50" oninput="updatePosRedeemPreview(${deductVal})" style="width:100%;padding:8px 10px;border:1.5px solid #86efac;border-radius:8px;font-size:14px;font-weight:700;" />
          </div>
          <div style="flex:1;min-width:180px;background:#ffffff;border:1px solid #bbf7d0;border-radius:8px;padding:8px 12px;">
            <div style="font-size:11.5px;color:#15803d;">Automatischer Abzug: <strong>-${fmtPrice(deductVal)}</strong></div>
            <div id="posRedeemRestDisplay" style="font-size:16px;font-weight:800;color:#0f172a;margin-top:2px;">Restbetrag: —</div>
          </div>
        </div>
        <button type="button" class="btn btn-green" style="width:100%;font-size:14px;padding:10px;" onclick="posRedeemNow(${cust.id}, ${deductVal})">
          🎁 Jetzt an der Kasse abziehen &amp; einlösen (-${fmtPrice(deductVal)})
        </button>
      `
          : `<div style="font-size:12px;color:#64748b;">Sobald der Kunde ${goal} Stempel erreicht ODER du oben ein Gratis-Gericht speicherst, kannst du es hier direkt von der Kassen-Rechnung abziehen (oder es wird bei seiner nächsten Online-Bestellung automatisch abgezogen).</div>`
      }
    </div>

    <!-- 4) VERLAUF -->
    <div>
      <strong style="display:block;font-size:12.5px;color:#475569;margin-bottom:6px;">Letzte Stempel- &amp; Prämien-Buchungen</strong>
      ${logsHtml}
    </div>
  `;
}

function updatePosRedeemPreview(deductVal) {
  const inp = document.getElementById('posBillAmountInput');
  const out = document.getElementById('posRedeemRestDisplay');
  if (!inp || !out) return;
  const bill = Number(inp.value || 0);
  if (bill <= 0) {
    out.textContent = 'Restbetrag: —';
    return;
  }
  const rest = Math.max(0, bill - Number(deductVal || 0));
  out.textContent = `Noch zu zahlen: ${fmtPrice(rest)}`;
}

async function createPosCustomer() {
  const rawName = (document.getElementById('posNewFirstName').value || '').trim();
  const phone = (document.getElementById('posNewPhone').value || '').trim();
  const email = (document.getElementById('posNewEmail').value || '').trim();
  const initStamps = Number(document.getElementById('posNewInitStamps').value || 0);
  if (!rawName || (!phone && !email)) {
    showToast('Bitte Name und Telefonnummer angeben.');
    return;
  }
  const parts = rawName.split(/\s+/);
  try {
    const res = await apiFetch('/api/admin/stamps/customers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        first_name: parts[0],
        last_name: parts.slice(1).join(' '),
        phone,
        email,
        initial_stamps: initStamps,
      }),
    });
    document.getElementById('posNewFirstName').value = '';
    document.getElementById('posNewPhone').value = '';
    document.getElementById('posNewEmail').value = '';
    document.getElementById('posNewCustomerBox').style.display = 'none';
    showToast(`Kassenkunde „${rawName}“ angelegt!`);
    await loadPosStampCustomers(res.customer && res.customer.id);
  } catch (err) {
    showToast(err.message);
  }
}

async function posAddStamp(customerId, delta) {
  try {
    const res = await apiFetch(`/api/admin/stamps/customers/${customerId}/stamp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ delta }),
    });
    showToast(
      res.unlocked_voucher
        ? '🎉 Stempelkarte voll! Gratis-Prämie für die nächste Rechnung freigeschaltet!'
        : delta > 0
          ? '+1 Stempel gebucht'
          : '1 Stempel abgezogen'
    );
    await loadPosStampCustomers(customerId);
  } catch (err) {
    showToast(err.message);
  }
}

async function posGrantFreeItem(customerId) {
  const sel = document.getElementById('posGrantItemSelect');
  const itemId = sel ? Number(sel.value) : 0;
  if (!itemId) return;
  try {
    await apiFetch(`/api/admin/stamps/customers/${customerId}/grant-reward`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ item_id: itemId, add_voucher: true }),
    });
    showToast('🎁 Gratis-Gericht gespeichert! Wird automatisch von der nächsten Rechnung abgezogen.');
    await loadPosStampCustomers(customerId);
  } catch (err) {
    showToast(err.message);
  }
}

async function posRedeemNow(customerId, deductVal) {
  const billInp = document.getElementById('posBillAmountInput');
  const billAmount = billInp ? Number(billInp.value || 0) : 0;
  try {
    const res = await apiFetch(`/api/admin/stamps/customers/${customerId}/redeem`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ bill_amount: billAmount, deduct_amount: deductVal }),
    });
    showToast(
      billAmount > 0
        ? `✅ Abgezogen: -${fmtPrice(res.deducted)} · Noch zu zahlen: ${fmtPrice(res.remaining_to_pay)}`
        : `✅ Gratis-Prämie (-${fmtPrice(res.deducted)}) an der Kasse eingelöst!`
    );
    await loadPosStampCustomers(customerId);
  } catch (err) {
    showToast(err.message);
  }
}

// ============================================================
// KUNDENVERWALTUNG: LÖSCHEN, BLOCKIEREN & SPERRLISTE
// ============================================================
const adminCustState = {
  customers: [],
  blockedEntries: [],
  summary: { total_customers: 0, active_customers: 0, blocked_customers: 0, blocked_entries_count: 0 },
  filter: 'all',
  pendingAction: null, // { mode: 'block_customer'|'delete_customer'|'block_order', ... }
};

async function loadAdminCustomers() {
  try {
    const data = await apiFetch('/api/admin/customers');
    adminCustState.customers = data.customers || [];
    adminCustState.blockedEntries = data.blocked_entries || [];
    adminCustState.summary = data.summary || adminCustState.summary;
    renderAdminCustomersStats();
    renderAdminCustomersList();
    renderAdminBlockedList();
  } catch (err) {
    console.error('loadAdminCustomers error:', err);
  }
}

function setAdminCustFilter(f) {
  adminCustState.filter = f || 'all';
  const grp = document.getElementById('adminCustStatusFilter');
  if (grp) {
    grp.querySelectorAll('.menu-filter-pill').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.custFilter === adminCustState.filter);
    });
  }
  renderAdminCustomersList();
}

function renderAdminCustomersStats() {
  const s = adminCustState.summary || {};
  const blockedTotal = Number(s.blocked_entries_count || 0);
  const badge = document.getElementById('cfgBlockedBadge');
  if (badge) {
    badge.textContent = String(blockedTotal);
    badge.style.display = blockedTotal > 0 ? 'inline-flex' : 'none';
  }
  const el = document.getElementById('adminCustomersStats');
  if (!el) return;
  el.innerHTML = `
    <button type="button" class="menu-stat-chip" onclick="setAdminCustFilter('all')">
      <span class="menu-stat-dot neutral"></span>
      <strong>${s.total_customers || 0}</strong> Konten
    </button>
    <button type="button" class="menu-stat-chip" onclick="setAdminCustFilter('active')">
      <span class="menu-stat-dot green"></span>
      <strong>${s.active_customers || 0}</strong> aktiv
    </button>
    <button type="button" class="menu-stat-chip ${(s.blocked_customers || 0) > 0 ? 'has-soldout' : ''}" onclick="setAdminCustFilter('blocked')">
      <span class="menu-stat-dot red"></span>
      <strong>${s.blocked_customers || 0}</strong> gesperrt
    </button>
    <span class="menu-stat-chip ${blockedTotal > 0 ? 'has-soldout' : ''}">
      <span class="menu-stat-dot red"></span>
      <strong>${blockedTotal}</strong> auf Sperrliste
    </span>
  `;
}

function renderAdminCustomersList() {
  const wrap = document.getElementById('adminCustomersList');
  if (!wrap) return;
  const q = String((document.getElementById('adminCustSearchInput') || {}).value || '').trim().toLowerCase();
  let list = adminCustState.customers.slice();
  if (adminCustState.filter === 'active') list = list.filter((c) => !c.is_blocked);
  if (adminCustState.filter === 'blocked') list = list.filter((c) => c.is_blocked);
  if (q) {
    list = list.filter((c) =>
      [c.full_name, c.email, c.phone, c.address, c.blocked_reason]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
        .includes(q)
    );
  }

  if (!list.length) {
    wrap.innerHTML = `<div class="menu-empty-state">${
      adminCustState.customers.length === 0
        ? 'Noch keine registrierten Kundenkonten vorhanden.'
        : 'Keine passenden Kunden gefunden.'
    }</div>`;
    return;
  }

  wrap.innerHTML = list
    .map(
      (c) => `
    <article class="cust-row-card ${c.is_blocked ? 'is-blocked' : ''}">
      <div class="cust-row-main">
        <div class="cust-row-title-line">
          <strong class="cust-row-name">${escapeHtml(c.full_name)}</strong>
          ${
            c.is_blocked
              ? '<span class="menu-status-tag soldout">Gesperrt</span>'
              : '<span class="menu-status-tag" style="background:#dcfce7;color:#15803d;">Aktiv</span>'
          }
          <span class="cust-row-orders">${c.orders_count} Bestellungen · ${fmtPrice(c.total_spent)}</span>
        </div>
        <div class="cust-row-meta">
          ${c.phone ? `<span>Tel: <strong>${escapeHtml(c.phone)}</strong></span>` : ''}
          ${c.email ? `<span>${escapeHtml(c.email)}</span>` : ''}
          ${c.address ? `<span>${escapeHtml(c.address)}</span>` : ''}
        </div>
        ${
          c.is_blocked && c.blocked_reason
            ? `<div class="cust-row-reason">Sperrgrund: ${escapeHtml(c.blocked_reason)}</div>`
            : ''
        }
      </div>
      <div class="cust-row-actions">
        ${
          c.is_blocked
            ? `<button type="button" class="btn btn-sm cust-unblock-btn" onclick="unblockCustomerById(${c.id})">Entsperren</button>`
            : `<button type="button" class="btn btn-sm cust-block-btn" onclick="openBlockCustomerModal(${c.id})">Blockieren</button>`
        }
        <button type="button" class="menu-pro-icon-btn danger" onclick="openDeleteCustomerModal(${c.id})" title="Kundenkonto löschen" aria-label="Kundenkonto löschen">
          <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6"/><path d="M14 11v6"/></svg>
        </button>
      </div>
    </article>`
    )
    .join('');
}

function renderAdminBlockedList() {
  const wrap = document.getElementById('adminBlockedList');
  if (!wrap) return;
  const list = adminCustState.blockedEntries || [];
  if (!list.length) {
    wrap.innerHTML = '<div class="menu-empty-state">Die Sperrliste ist aktuell leer — keine gesperrten Telefonnummern oder E-Mails.</div>';
    return;
  }

  wrap.innerHTML = list
    .map(
      (b) => `
    <article class="cust-row-card is-blocked">
      <div class="cust-row-main">
        <div class="cust-row-title-line">
          <span class="menu-status-tag soldout">Gesperrt</span>
          <strong class="cust-row-name">${escapeHtml(b.phone || b.email || 'Eintrag')}</strong>
          ${b.customer_name ? `<span class="cust-row-orders">${escapeHtml(b.customer_name)}</span>` : ''}
        </div>
        <div class="cust-row-meta">
          ${b.phone && b.email ? `<span>${escapeHtml(b.email)}</span>` : ''}
          ${b.address ? `<span>${escapeHtml(b.address)}</span>` : ''}
          ${b.created_at ? `<span>Seit ${formatDateTimeDE(b.created_at)}</span>` : ''}
        </div>
        ${b.reason ? `<div class="cust-row-reason">Grund: ${escapeHtml(b.reason)}</div>` : ''}
      </div>
      <div class="cust-row-actions">
        <button type="button" class="btn btn-sm cust-unblock-btn" onclick="removeBlockedEntry(${b.id})">Entsperren</button>
      </div>
    </article>`
    )
    .join('');
}

function setCustActionReason(text) {
  const inp = document.getElementById('custActionReasonInput');
  if (inp) inp.value = text;
}

function openBlockCustomerModal(customerId) {
  const c = adminCustState.customers.find((x) => Number(x.id) === Number(customerId));
  if (!c) return;
  adminCustState.pendingAction = { mode: 'block_customer', customer: c };
  document.getElementById('custActionModalTitle').textContent = 'Kunde blockieren';
  document.getElementById('custActionTargetSummary').innerHTML = `
    <strong>${escapeHtml(c.full_name)}</strong>
    <div>${escapeHtml([c.phone, c.email].filter(Boolean).join(' · '))}</div>
    ${c.address ? `<div style="font-size:12px;color:#64748b;">${escapeHtml(c.address)}</div>` : ''}
  `;
  document.getElementById('custActionReasonBlock').style.display = 'block';
  document.getElementById('custActionDeleteWarn').style.display = 'none';
  document.getElementById('custActionReasonInput').value = 'Spaßbestellung / Fake-Bestellung';
  document.getElementById('custActionModalFooter').innerHTML = `
    <button type="button" class="btn" onclick="closeModal('customerActionModalBackdrop')">Abbrechen</button>
    <button type="button" class="btn cust-block-btn" onclick="executePendingCustomerAction(false)">Kunde jetzt sperren</button>
  `;
  document.getElementById('customerActionModalBackdrop').classList.add('open');
}

function openDeleteCustomerModal(customerId) {
  const c = adminCustState.customers.find((x) => Number(x.id) === Number(customerId));
  if (!c) return;
  adminCustState.pendingAction = { mode: 'delete_customer', customer: c };
  document.getElementById('custActionModalTitle').textContent = 'Kundenkonto löschen';
  document.getElementById('custActionTargetSummary').innerHTML = `
    <strong>${escapeHtml(c.full_name)}</strong>
    <div>${escapeHtml([c.phone, c.email].filter(Boolean).join(' · '))}</div>
    ${c.address ? `<div style="font-size:12px;color:#64748b;">${escapeHtml(c.address)}</div>` : ''}
  `;
  document.getElementById('custActionReasonBlock').style.display = 'none';
  document.getElementById('custActionDeleteWarn').style.display = 'block';
  document.getElementById('custActionModalFooter').innerHTML = `
    <button type="button" class="btn" onclick="closeModal('customerActionModalBackdrop')">Abbrechen</button>
    <button type="button" class="btn btn-danger-outline" onclick="executePendingCustomerAction(false)">Nur Konto löschen</button>
    <button type="button" class="btn cust-block-btn" onclick="executePendingCustomerAction(true)">Löschen &amp; Nummer sperren</button>
  `;
  document.getElementById('customerActionModalBackdrop').classList.add('open');
}

function openBlockFromOrder(orderId) {
  const o = (adminState.orders || []).find((x) => Number(x.id) === Number(orderId));
  if (!o) return;
  const addr = [o.street, o.house_number, o.zip_code, o.city].filter(Boolean).join(' ').trim();
  adminCustState.pendingAction = {
    mode: 'block_order',
    order: o,
    address: addr,
  };
  document.getElementById('custActionModalTitle').textContent = 'Besteller blockieren';
  document.getElementById('custActionTargetSummary').innerHTML = `
    <strong>${escapeHtml(o.customer_name || 'Gast')}</strong> <span style="color:#64748b;font-size:12px;">(#${escapeHtml(o.order_number || '')})</span>
    <div>${escapeHtml([o.customer_phone, o.customer_email].filter(Boolean).join(' · '))}</div>
    ${addr ? `<div style="font-size:12px;color:#64748b;">${escapeHtml(addr)}</div>` : ''}
  `;
  document.getElementById('custActionReasonBlock').style.display = 'block';
  document.getElementById('custActionDeleteWarn').style.display = 'none';
  document.getElementById('custActionReasonInput').value = 'Spaßbestellung / Fake-Bestellung';
  document.getElementById('custActionModalFooter').innerHTML = `
    <button type="button" class="btn" onclick="closeModal('customerActionModalBackdrop')">Abbrechen</button>
    <button type="button" class="btn cust-block-btn" onclick="executePendingCustomerAction(false)">Nummer &amp; Kunde sperren</button>
  `;
  document.getElementById('customerActionModalBackdrop').classList.add('open');
}

async function executePendingCustomerAction(alsoBlock) {
  const act = adminCustState.pendingAction;
  if (!act) return;
  const reason = String((document.getElementById('custActionReasonInput') || {}).value || '').trim();
  try {
    if (act.mode === 'block_customer') {
      await apiFetch(`/api/admin/customers/${act.customer.id}/block`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ reason: reason || 'Vom Restaurant gesperrt' }),
      });
      closeModal('customerActionModalBackdrop');
      await loadAdminCustomers();
      showToast(`„${act.customer.full_name}“ wurde blockiert`);
    } else if (act.mode === 'delete_customer') {
      await apiFetch(`/api/admin/customers/${act.customer.id}`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          also_block: Boolean(alsoBlock),
          reason: 'Konto gelöscht & dauerhaft gesperrt',
        }),
      });
      closeModal('customerActionModalBackdrop');
      await loadAdminCustomers();
      showToast(
        alsoBlock
          ? `„${act.customer.full_name}“ gelöscht & dauerhaft gesperrt`
          : `Kundenkonto „${act.customer.full_name}“ gelöscht`
      );
    } else if (act.mode === 'block_order') {
      const o = act.order;
      await apiFetch('/api/admin/blocked', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          phone: o.customer_phone || '',
          email: o.customer_email || '',
          customer_name: o.customer_name || '',
          address: act.address || '',
          customer_id: o.customer_id || 0,
          reason: reason || 'Vom Restaurant gesperrt',
        }),
      });
      closeModal('customerActionModalBackdrop');
      await loadAdminCustomers();
      showToast(`Besteller „${o.customer_name || o.customer_phone}“ wurde gesperrt`);
    }
  } catch (err) {
    showToast(err.message || 'Aktion fehlgeschlagen.');
  }
}

async function unblockCustomerById(customerId) {
  try {
    await apiFetch(`/api/admin/customers/${customerId}/unblock`, { method: 'POST' });
    await loadAdminCustomers();
    showToast('Sperre aufgehoben — Kunde ist wieder aktiv');
  } catch (err) {
    showToast(err.message || 'Sperre konnte nicht aufgehoben werden.');
  }
}

async function addManualBlockEntry() {
  const phone = String((document.getElementById('blockNewPhone') || {}).value || '').trim();
  const email = String((document.getElementById('blockNewEmail') || {}).value || '').trim();
  const customer_name = String((document.getElementById('blockNewName') || {}).value || '').trim();
  const reason = String((document.getElementById('blockNewReason') || {}).value || '').trim();
  if (!phone && !email) {
    showToast('Bitte mindestens Telefonnummer oder E-Mail eingeben.');
    return;
  }
  try {
    await apiFetch('/api/admin/blocked', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone, email, customer_name, reason: reason || 'Vom Restaurant gesperrt' }),
    });
    ['blockNewPhone', 'blockNewEmail', 'blockNewName', 'blockNewReason'].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.value = '';
    });
    await loadAdminCustomers();
    showToast('Auf die Sperrliste gesetzt');
  } catch (err) {
    showToast(err.message || 'Konnte nicht gesperrt werden.');
  }
}

async function removeBlockedEntry(entryId) {
  try {
    await apiFetch(`/api/admin/blocked/${entryId}`, { method: 'DELETE' });
    await loadAdminCustomers();
    showToast('Eintrag von Sperrliste entfernt');
  } catch (err) {
    showToast(err.message || 'Konnte nicht entsperrt werden.');
  }
}

// ============================================================
// MODALS
// ============================================================
function closeModal(id) {
  document.getElementById(id).classList.remove('open');
}

function closeBackdrop(ev, id) {
  if (ev.target.id === id) closeModal(id);
}

initAdmin();
