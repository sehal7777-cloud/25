// Pizzeria Feuerstein Bremen – Kunden-Bestellsystem
const state = {
  settings: {},
  categories: [],
  extras: {},
  deliveryZones: [],
  offers: [],
  offerBuilder: null,
  streetsCache: {},
  quickSelectedStreet: '',
  checkoutSelectedStreet: '',
  profileSelectedStreet: '',
  customerToken: localStorage.getItem('fs_customer_token') || '',
  customerProfile: null,
  customerOrders: [],
  customerStats: { order_count: 0, total_spent: 0 },
  returnToCheckoutAfterAuth: false,
  orderMode: localStorage.getItem('fs_order_mode') || 'delivery',
  cart: JSON.parse(localStorage.getItem('fs_cart') || '[]'),
  activeItem: null,
  activeCategory: null,
  modalVariantId: null,
  modalWizardEnabled: false,
  modalWizardKind: '',
  modalWizardStep: 1,
  modalWizardScrollToIngredients: false,
  modalSelectedExtraIds: new Set(),
  modalIncludedChoiceId: null,
  modalBreadChoiceId: null,
  modalQty: 1,
  modalNote: '',
  selectedPayment: 'cash',
  trackEventSource: null,
  isFav: localStorage.getItem('fs_fav') === '1',
  reviewsSummary: { average: 0, count: 0, reviews: [] },
  reviewRating: 5,
  heroSlides: ['/images/hero-banner-bright.jpg'],
  heroSlideIdx: 0,
  heroSliderTimer: null,
  shopScheduleTimer: null,
  shopIsOpenNow: true,
};

const CATEGORY_BANNERS = {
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
  showToast._t = setTimeout(() => el.classList.remove('show'), 2400);
}

function saveCart() {
  localStorage.setItem('fs_cart', JSON.stringify(state.cart));
  localStorage.setItem('fs_order_mode', state.orderMode);
}

async function init() {
  if (!localStorage.getItem('fs_cookie_choice')) {
    document.getElementById('cookieBanner').style.display = 'block';
  }
  updateFavUI();
  await loadMenu();
  await loadCustomerSession();
  updateAddressLabel();
  renderCart();
  setupResponsiveCartClose();
  await handleStripeReturnFromUrl();
  if (
    state.orderMode === 'delivery' &&
    !hasSavedDeliveryAddress() &&
    !sessionStorage.getItem('fs_loc_ask_dismissed')
  ) {
    setTimeout(() => {
      if (state.orderMode === 'delivery' && !hasSavedDeliveryAddress()) {
        openLocationAskModal();
      }
    }, 350);
  }
}

function hasSavedDeliveryAddress() {
  try {
    const saved = JSON.parse(localStorage.getItem('fs_customer') || '{}');
    return Boolean(saved.zip && saved.street_name && saved.house_number);
  } catch (_e) {
    return false;
  }
}

function openLocationAskModal() {
  const statusEl = document.getElementById('askGeoStatus');
  if (statusEl) {
    statusEl.style.display = 'none';
    statusEl.textContent = '';
    statusEl.className = 'geo-status-box';
  }
  const el = document.getElementById('locationAskModalBackdrop');
  if (el) el.classList.add('open');
}

function dismissLocationAskModal() {
  sessionStorage.setItem('fs_loc_ask_dismissed', '1');
  closeModal('locationAskModalBackdrop');
}

function openManualAddressFromAsk() {
  sessionStorage.setItem('fs_loc_ask_dismissed', '1');
  closeModal('locationAskModalBackdrop');
  openAddressModal();
}

function switchToPickupFromAsk() {
  sessionStorage.setItem('fs_loc_ask_dismissed', '1');
  closeModal('locationAskModalBackdrop');
  setOrderMode('pickup', false);
  showToast('Abholung gewählt');
}

function setGeoStatus(context, text, type = 'info') {
  const map = {
    ask: 'askGeoStatus',
    quick: 'quickGeoStatus',
    checkout: 'checkoutGeoStatus',
  };
  const el = document.getElementById(map[context] || 'quickGeoStatus');
  if (!el) return;
  if (!text) {
    el.style.display = 'none';
    el.textContent = '';
    return;
  }
  el.style.display = 'block';
  el.className = `geo-status-box ${type}`;
  el.textContent = text;
}

async function detectLiveLocation(context = 'quick') {
  const btnMap = {
    ask: 'askUseGeoBtn',
    quick: 'quickUseGeoBtn',
    checkout: 'checkoutUseGeoBtn',
  };
  const btn = document.getElementById(btnMap[context]);
  const origHtml = btn ? btn.innerHTML : '';

  if (!navigator.geolocation) {
    setGeoStatus(context, 'Standorterkennung wird von deinem Browser leider nicht unterstützt. Bitte Adresse manuell wählen.', 'error');
    return;
  }

  if (btn) {
    btn.disabled = true;
    btn.innerHTML = '<span>Standort wird ermittelt...</span>';
  }
  setGeoStatus(context, 'Bitte Standortfreigabe im Browser bestätigen...', 'info');

  const resetBtn = () => {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = origHtml;
    }
  };

  navigator.geolocation.getCurrentPosition(
    async (pos) => {
      try {
        setGeoStatus(context, 'Adresse wird live abgeglichen...', 'info');
        const lat = pos.coords.latitude;
        const lon = pos.coords.longitude;
        const res = await fetch(`/api/reverse-geocode?lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lon)}`);
        const data = await res.json();
        if (!res.ok || !data.ok) {
          setGeoStatus(context, data.error || 'Standort konnte nicht aufgelöst werden. Bitte Adresse manuell wählen.', 'error');
          resetBtn();
          return;
        }

        if (!data.in_delivery_zone) {
          const foundParts = [
            [data.street_raw, data.house_number].filter(Boolean).join(' '),
            [data.zip, data.city].filter(Boolean).join(' '),
          ].filter(Boolean);
          const foundTxt = foundParts.length ? ` (${foundParts.join(', ')})` : '';
          const zips = (data.available_zips || []).join(', ');
          setGeoStatus(
            context,
            `Dein aktueller Standort${foundTxt} liegt außerhalb unseres Liefergebiets (${zips}). Du kannst eine andere Lieferadresse eingeben oder Abholung wählen.`,
            'error'
          );
          resetBtn();
          return;
        }

        await fetchStreetsForZip(data.zip);
        const zone = state.deliveryZones.find((z) => z.zip_code === data.zip);
        const cityName = (zone && zone.city) || data.city || 'Bremen';

        if (context === 'checkout') {
          populateZipSelect('custZip', data.zip);
          document.getElementById('custCity').value = cityName;
          if (data.matched_street) {
            state.checkoutSelectedStreet = data.matched_street;
            document.getElementById('custStreetInput').value = data.matched_street;
          } else {
            state.checkoutSelectedStreet = '';
            document.getElementById('custStreetInput').value = data.street_raw || '';
          }
          if (data.house_number) {
            document.getElementById('custHouseNo').value = data.house_number;
          }
          renderStreetDropdown('checkout', !data.matched_street);
          const { total } = getCartSummary(data.zip);
          document.getElementById('checkoutTotalDisplay').textContent = fmtPrice(total);
          setGeoStatus(
            context,
            data.matched_street
              ? data.house_number
                ? `Standort übernommen: ${data.matched_street} ${data.house_number}, ${data.zip} ${cityName}`
                : `Straße erkannt (${data.matched_street}, ${data.zip}). Bitte noch Hausnummer eintragen.`
              : `PLZ ${data.zip} erkannt. Bitte die passende Straße aus der Liste antippen.`,
            'success'
          );
          resetBtn();
          return;
        }

        // Context: 'ask' or 'quick'
        if (data.matched_street && data.house_number) {
          const saved = JSON.parse(localStorage.getItem('fs_customer') || '{}');
          saved.zip = data.zip;
          saved.city = cityName;
          saved.street_name = data.matched_street;
          saved.house_number = data.house_number;
          saved.street = `${data.matched_street} ${data.house_number}`;
          localStorage.setItem('fs_customer', JSON.stringify(saved));
          sessionStorage.setItem('fs_loc_ask_dismissed', '1');
          updateAddressLabel();
          renderCart();
          closeModal('locationAskModalBackdrop');
          closeModal('addressModalBackdrop');
          showToast(`Standort übernommen: ${data.matched_street} ${data.house_number}, ${data.zip}`);
          resetBtn();
          return;
        }

        // Partially matched (e.g., missing house number or slight street mismatch): prefill Address Modal
        sessionStorage.setItem('fs_loc_ask_dismissed', '1');
        closeModal('locationAskModalBackdrop');
        await openAddressModal();
        populateZipSelect('quickZip', data.zip);
        if (data.matched_street) {
          state.quickSelectedStreet = data.matched_street;
          document.getElementById('quickStreetInput').value = data.matched_street;
        } else {
          state.quickSelectedStreet = '';
          document.getElementById('quickStreetInput').value = data.street_raw || '';
        }
        document.getElementById('quickHouseNo').value = data.house_number || '';
        document.getElementById('quickZipHint').textContent = zone
          ? `${zone.zip_code} ${zone.city} · Mindestbestellwert: ${fmtPrice(zone.min_order)} · Lieferpauschale: ${fmtPrice(zone.delivery_fee)}`
          : '';
        renderStreetDropdown('quick', !data.matched_street);
        setGeoStatus(
          'quick',
          data.matched_street
            ? `Standort erkannt (${data.matched_street}, ${data.zip}) – bitte noch kurz die Hausnummer ergänzen.`
            : `PLZ ${data.zip} erkannt – bitte deine Straße aus der Liste wählen.`,
          'success'
        );
        if (data.matched_street && !data.house_number) {
          const hInput = document.getElementById('quickHouseNo');
          if (hInput) hInput.focus();
        }
        resetBtn();
      } catch (_err) {
        setGeoStatus(context, 'Standortabfrage fehlgeschlagen. Bitte Adresse manuell auswählen.', 'error');
        resetBtn();
      }
    },
    (geoErr) => {
      if (geoErr && geoErr.code === 1) {
        setGeoStatus(context, 'Standortfreigabe abgelehnt – wähle deine Adresse einfach manuell aus.', 'error');
      } else if (geoErr && geoErr.code === 3) {
        setGeoStatus(context, 'Standortermittlung hat zu lange gedauert. Bitte erneut versuchen oder manuell wählen.', 'error');
      } else {
        setGeoStatus(context, 'Standort konnte nicht ermittelt werden. Bitte Adresse manuell eingeben.', 'error');
      }
      resetBtn();
    },
    { enableHighAccuracy: true, timeout: 10000, maximumAge: 30000 }
  );
}

function toggleFavorite() {
  state.isFav = !state.isFav;
  localStorage.setItem('fs_fav', state.isFav ? '1' : '0');
  updateFavUI();
  showToast(state.isFav ? 'Pizzeria Feuerstein gemerkt' : 'Aus Favoriten entfernt');
}

function updateFavUI() {
  const btn = document.getElementById('favBtn');
  const svg = document.getElementById('favSvg');
  if (!btn || !svg) return;
  btn.classList.toggle('fav-active', state.isFav);
  svg.setAttribute('fill', state.isFav ? '#ea580c' : 'none');
}

function getActiveSelectedZone() {
  const saved = JSON.parse(localStorage.getItem('fs_customer') || '{}');
  if (saved.zip && state.deliveryZones.length) {
    const found = state.deliveryZones.find((z) => z.zip_code === saved.zip);
    if (found) return found;
  }
  return state.deliveryZones[0] || null;
}

function updateAddressLabel() {
  const saved = JSON.parse(localStorage.getItem('fs_customer') || '{}');
  const label = document.getElementById('selectedAddressLabel');
  if (!label) return;
  if (saved.street_name && saved.zip) {
    const st = saved.house_number ? `${saved.street_name} ${saved.house_number}` : saved.street_name;
    label.textContent = `${st}, ${saved.zip}`;
  } else if (saved.zip) {
    label.textContent = `PLZ ${saved.zip}`;
  } else {
    label.textContent = 'Deine Adresse';
  }
}

async function fetchStreetsForZip(zip) {
  if (!zip) return [];
  if (state.streetsCache[zip]) return state.streetsCache[zip];
  try {
    const res = await fetch(`/api/delivery-zones/${encodeURIComponent(zip)}/streets`);
    const data = await res.json();
    const list = Array.isArray(data.streets) ? data.streets : [];
    state.streetsCache[zip] = list;
    return list;
  } catch (_e) {
    return [];
  }
}

function populateZipSelect(selectId, selectedZip) {
  const sel = document.getElementById(selectId);
  if (!sel) return;
  if (!state.deliveryZones.length) {
    sel.innerHTML = '<option value="">Keine Liefer-PLZ aktiv</option>';
    return;
  }
  sel.innerHTML = state.deliveryZones
    .map(
      (z) =>
        `<option value="${escapeHtml(z.zip_code)}" ${z.zip_code === selectedZip ? 'selected' : ''}>${escapeHtml(z.zip_code)} ${escapeHtml(z.city)} (ab ${fmtPrice(z.min_order)} · ${fmtPrice(z.delivery_fee)} Lieferung)</option>`
    )
    .join('');
}

function getStreetPickerContext(mode) {
  if (mode === 'quick') {
    return {
      zipEl: document.getElementById('quickZip'),
      inputEl: document.getElementById('quickStreetInput'),
      dropdownEl: document.getElementById('quickStreetDropdown'),
      statusEl: document.getElementById('quickStreetStatus'),
      selectedKey: 'quickSelectedStreet',
    };
  }
  if (mode === 'profile') {
    return {
      zipEl: document.getElementById('profZip'),
      inputEl: document.getElementById('profStreetInput'),
      dropdownEl: document.getElementById('profStreetDropdown'),
      statusEl: document.getElementById('profStreetStatus'),
      selectedKey: 'profileSelectedStreet',
    };
  }
  return {
    zipEl: document.getElementById('custZip'),
    inputEl: document.getElementById('custStreetInput'),
    dropdownEl: document.getElementById('custStreetDropdown'),
    statusEl: document.getElementById('custStreetStatus'),
    selectedKey: 'checkoutSelectedStreet',
  };
}

function renderStreetDropdown(mode, showList = true) {
  const ctx = getStreetPickerContext(mode);
  if (!ctx.zipEl || !ctx.inputEl || !ctx.dropdownEl) return;
  const zip = ctx.zipEl.value;
  const streets = state.streetsCache[zip] || [];
  const q = ctx.inputEl.value.trim().toLowerCase();

  // Check exact match
  const exact = streets.find((s) => s.toLowerCase() === q);
  if (exact) {
    state[ctx.selectedKey] = exact;
    ctx.statusEl.textContent = `Lieferstraße bestätigt (${zip})`;
    ctx.statusEl.className = 'street-status-hint valid';
  } else if (!q) {
    state[ctx.selectedKey] = '';
    ctx.statusEl.textContent = `${streets.length} freigegebene Straßen in PLZ ${zip}`;
    ctx.statusEl.className = 'street-status-hint';
  } else {
    state[ctx.selectedKey] = '';
    ctx.statusEl.textContent = 'Bitte eine Straße aus der Liste anklicken';
    ctx.statusEl.className = 'street-status-hint invalid';
  }

  if (!showList) {
    ctx.dropdownEl.classList.remove('open');
    return;
  }

  const filtered = q ? streets.filter((s) => s.toLowerCase().includes(q)) : streets;
  const shown = filtered.slice(0, 60);

  if (shown.length === 0) {
    ctx.dropdownEl.innerHTML = `<div class="street-option-empty">Keine freigegebene Straße gefunden. In PLZ ${escapeHtml(zip)} liefern wir nur an Straßen aus dieser Liste.</div>`;
  } else {
    ctx.dropdownEl.innerHTML = shown
      .map(
        (st) =>
          `<div class="street-option ${state[ctx.selectedKey] === st ? 'selected' : ''}" onmousedown="event.preventDefault(); pickAllowedStreet('${mode}', '${escapeHtml(st).replace(/'/g, "\\'")}')" onclick="pickAllowedStreet('${mode}', '${escapeHtml(st).replace(/'/g, "\\'")}')">
            <span>${escapeHtml(st)}</span>
            <small style="color:#8a909b;font-size:11.5px;">${escapeHtml(zip)}</small>
          </div>`
      )
      .join('');
  }
  ctx.dropdownEl.classList.add('open');
}

function openStreetDropdown(mode) {
  renderStreetDropdown(mode, true);
}

function filterStreetDropdown(mode) {
  renderStreetDropdown(mode, true);
}

function pickAllowedStreet(mode, streetName) {
  const ctx = getStreetPickerContext(mode);
  state[ctx.selectedKey] = streetName;
  ctx.inputEl.value = streetName;
  ctx.statusEl.textContent = `Lieferstraße bestätigt (${ctx.zipEl.value})`;
  ctx.statusEl.className = 'street-status-hint valid';
  ctx.dropdownEl.classList.remove('open');
}

document.addEventListener('click', (ev) => {
  if (!ev.target.closest('.street-combobox')) {
    document.querySelectorAll('.street-dropdown.open').forEach((el) => el.classList.remove('open'));
  }
});

async function onQuickZipChange() {
  const zip = document.getElementById('quickZip').value;
  state.quickSelectedStreet = '';
  document.getElementById('quickStreetInput').value = '';
  await fetchStreetsForZip(zip);
  const zone = state.deliveryZones.find((z) => z.zip_code === zip);
  document.getElementById('quickZipHint').textContent = zone
    ? `${zone.zip_code} ${zone.city} · Mindestbestellwert: ${fmtPrice(zone.min_order)} · Lieferpauschale: ${fmtPrice(zone.delivery_fee)}`
    : '';
  renderStreetDropdown('quick', false);
}

async function openAddressModal() {
  const saved = JSON.parse(localStorage.getItem('fs_customer') || '{}');
  const defaultZip =
    (saved.zip && state.deliveryZones.some((z) => z.zip_code === saved.zip) && saved.zip) ||
    (state.deliveryZones[0] && state.deliveryZones[0].zip_code) ||
    '';
  populateZipSelect('quickZip', defaultZip);
  await fetchStreetsForZip(defaultZip);
  const allowedList = state.streetsCache[defaultZip] || [];
  const validSavedStreet = saved.street_name && allowedList.includes(saved.street_name) ? saved.street_name : '';
  state.quickSelectedStreet = validSavedStreet;
  document.getElementById('quickStreetInput').value = validSavedStreet;
  document.getElementById('quickHouseNo').value = saved.house_number || '';
  document.getElementById('quickFloor').value = saved.floor || '';
  const zone = state.deliveryZones.find((z) => z.zip_code === defaultZip);
  document.getElementById('quickZipHint').textContent = zone
    ? `${zone.zip_code} ${zone.city} · Mindestbestellwert: ${fmtPrice(zone.min_order)} · Lieferpauschale: ${fmtPrice(zone.delivery_fee)}`
    : '';
  renderStreetDropdown('quick', false);
  setGeoStatus('quick', '');
  document.getElementById('addressModalBackdrop').classList.add('open');
}

function saveQuickAddress() {
  const zip = document.getElementById('quickZip').value;
  const streets = state.streetsCache[zip] || [];
  const typed = document.getElementById('quickStreetInput').value.trim();
  const matched = streets.find((s) => s.toLowerCase() === typed.toLowerCase());
  if (!matched) {
    const stEl = document.getElementById('quickStreetStatus');
    stEl.textContent = 'Bitte wählen Sie eine freigegebene Straße aus der Liste.';
    stEl.className = 'street-status-hint invalid';
    showToast('Bitte Straße aus der Liste wählen');
    return;
  }
  const houseNo = document.getElementById('quickHouseNo').value.trim();
  if (!houseNo) {
    showToast('Bitte Hausnummer eingeben');
    return;
  }
  const zone = state.deliveryZones.find((z) => z.zip_code === zip);
  const saved = JSON.parse(localStorage.getItem('fs_customer') || '{}');
  saved.zip = zip;
  saved.city = (zone && zone.city) || 'Bremen';
  saved.street_name = matched;
  saved.house_number = houseNo;
  saved.street = `${matched} ${houseNo}`;
  saved.floor = document.getElementById('quickFloor').value.trim();
  localStorage.setItem('fs_customer', JSON.stringify(saved));
  updateAddressLabel();
  renderCart();
  closeModal('addressModalBackdrop');
  showToast('Lieferadresse übernommen');
}

function openMenuJumpModal() {
  const list = document.getElementById('menuJumpList');
  list.innerHTML = state.categories
    .filter((c) => c.items && c.items.length > 0)
    .map(
      (cat) => `
      <button type="button" class="btn-secondary" style="display:flex;justify-content:space-between;align-items:center;text-align:left;font-weight:400;" onclick="closeModal('menuJumpBackdrop'); scrollToCategory('${escapeHtml(cat.slug)}');">
        <span>${escapeHtml(cat.name)}</span>
        <span style="font-size:12px;color:#8a909b;">${cat.items.length}</span>
      </button>
    `
    )
    .join('');
  document.getElementById('menuJumpBackdrop').classList.add('open');
}

function setupResponsiveCartClose() {
  const closeBtn = document.getElementById('closeMobileCartBtn');
  if (!closeBtn) return;
  const sync = () => {
    closeBtn.style.display = window.innerWidth <= 1040 ? 'inline-flex' : 'none';
  };
  sync();
  window.addEventListener('resize', sync);
  initSheetSwipeToClose('cartSidebar', 'cartDragHandle', '.cart-header', '.cart-body', 'mobileCartBackdrop', () => toggleMobileCart(false));
  initSheetSwipeToClose('checkoutSheetCard', 'checkoutDragHandle', '.co-modal-head', '.co-modal-body', 'checkoutModalBackdrop', () => closeModal('checkoutModalBackdrop'));
  initSheetSwipeToClose('custPortalSheet', 'custPortalDragHandle', '.cust-portal-hero', '#custModalBody', 'customerModalBackdrop', () => closeCustomerAppPage());

  // Sauber im Blickfeld bleiben beim Tippen auf dem Handy (Konto & Checkout)
  ['custModalBody', 'checkoutForm'].forEach((id) => {
    const container = document.getElementById(id);
    if (!container || container.dataset.focusScrollBound === '1') return;
    container.dataset.focusScrollBound = '1';
    container.addEventListener('focusin', (ev) => {
      if (window.innerWidth > 1040) return;
      const t = ev.target;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT')) {
        setTimeout(() => {
          try {
            t.scrollIntoView({ behavior: 'smooth', block: 'center' });
          } catch (_e) {}
        }, 260);
      }
    });
  });
}

const _mobileSheetLocks = new Set();
let _savedBgScrollY = 0;

function setMobileBgScrollLock(key, lock) {
  const isMobile = window.innerWidth <= 1040;
  const html = document.documentElement;
  const body = document.body;
  if (lock) {
    if (!isMobile) return;
    if (_mobileSheetLocks.size === 0) {
      _savedBgScrollY = window.scrollY || window.pageYOffset || 0;
      body.style.top = `-${_savedBgScrollY}px`;
      html.classList.add('mobile-sheet-locked');
      body.classList.add('mobile-sheet-locked');
    }
    _mobileSheetLocks.add(key);
    if (key === 'cart') {
      html.classList.add('mobile-cart-locked');
      body.classList.add('mobile-cart-locked');
    } else if (key === 'portal') {
      html.classList.add('mobile-portal-locked');
      body.classList.add('mobile-portal-locked');
    }
  } else {
    _mobileSheetLocks.delete(key);
    if (key === 'cart') {
      html.classList.remove('mobile-cart-locked');
      body.classList.remove('mobile-cart-locked');
    } else if (key === 'portal') {
      html.classList.remove('mobile-portal-locked');
      body.classList.remove('mobile-portal-locked');
    }
    if (_mobileSheetLocks.size === 0 && body.classList.contains('mobile-sheet-locked')) {
      const prevBehavior = html.style.scrollBehavior;
      html.style.scrollBehavior = 'auto';
      html.classList.remove('mobile-sheet-locked');
      body.classList.remove('mobile-sheet-locked');
      body.style.top = '';
      window.scrollTo({ top: _savedBgScrollY, left: 0, behavior: 'instant' });
      requestAnimationFrame(() => {
        html.style.scrollBehavior = prevBehavior;
      });
    }
  }
}

function initSheetSwipeToClose(sheetId, handleId, headerSel, bodySel, backdropId, onClose) {
  const sheet = document.getElementById(sheetId);
  if (!sheet || sheet.dataset.swipeBound === '1') return;
  sheet.dataset.swipeBound = '1';

  let startY = 0;
  let startX = 0;
  let currentDy = 0;
  let dragging = false;
  let lockedAxis = false;
  let fromTopZone = false;
  let rafId = null;

  const getBackdrop = () => (backdropId ? document.getElementById(backdropId) : null);

  // Hintergrund-Scroll / Wackeln am abgedunkelten Backdrop auf iOS/Android komplett blockieren
  const initialBd = getBackdrop();
  if (initialBd && initialBd.dataset.bgTouchLocked !== '1') {
    initialBd.dataset.bgTouchLocked = '1';
    initialBd.addEventListener(
      'touchmove',
      (e) => {
        if (window.innerWidth > 1040) return;
        if (!sheet.contains(e.target) && e.cancelable) {
          e.preventDefault();
        }
      },
      { passive: false }
    );
  }

  // Überscroll-Schutz im scrollbaren Body, damit Home-Seite dahinter niemals mitwackelt
  const initialBodyEl = bodySel ? sheet.querySelector(bodySel) : null;
  if (initialBodyEl && initialBodyEl.dataset.edgeBounceLocked !== '1') {
    initialBodyEl.dataset.edgeBounceLocked = '1';
    let edgeStartY = 0;
    initialBodyEl.addEventListener(
      'touchstart',
      (e) => {
        if (e.touches.length === 1) edgeStartY = e.touches[0].clientY;
      },
      { passive: true }
    );
    initialBodyEl.addEventListener(
      'touchmove',
      (e) => {
        if (window.innerWidth > 1040 || e.touches.length !== 1) return;
        const dy = e.touches[0].clientY - edgeStartY;
        const atTop = initialBodyEl.scrollTop <= 0;
        const atBottom = initialBodyEl.scrollTop + initialBodyEl.clientHeight >= initialBodyEl.scrollHeight - 1;
        const cannotScroll = initialBodyEl.scrollHeight <= initialBodyEl.clientHeight + 1;
        if (cannotScroll || (atTop && dy > 0) || (atBottom && dy < 0)) {
          if (e.cancelable) e.preventDefault();
        }
      },
      { passive: false }
    );
  }

  const applyFrame = () => {
    rafId = null;
    const h = Math.max(260, sheet.offsetHeight || window.innerHeight * 0.85);
    const dy = Math.max(0, currentDy);
    sheet.style.transform = `translate3d(0, ${dy}px, 0)`;
    const bd = getBackdrop();
    if (bd) {
      const progress = Math.min(1, dy / h);
      const blurPx = Math.max(0, 5 * (1 - progress)).toFixed(2);
      if (backdropId === 'mobileCartBackdrop') {
        bd.style.opacity = String(Math.max(0.08, 1 - progress * 0.92));
      } else {
        bd.style.backgroundColor = `rgba(17, 19, 24, ${(0.50 * (1 - progress * 0.88)).toFixed(3)})`;
        bd.style.backdropFilter = `blur(${blurPx}px)`;
        bd.style.webkitBackdropFilter = `blur(${blurPx}px)`;
      }
    }
  };

  const resetBackdrop = () => {
    const bd = getBackdrop();
    if (!bd) return;
    bd.style.transition = '';
    bd.style.opacity = '';
    bd.style.backgroundColor = '';
    bd.style.backdropFilter = '';
    bd.style.webkitBackdropFilter = '';
  };

  const canStartDrag = (target) => {
    if (window.innerWidth > 1040) return false;
    if (target.closest('button, a, input, textarea, select, label')) return false;
    const handleEl = handleId ? document.getElementById(handleId) : null;
    const headerEl = headerSel ? sheet.querySelector(headerSel) : null;
    const bodyEl = bodySel ? sheet.querySelector(bodySel) : null;
    if (handleEl && handleEl.contains(target)) {
      fromTopZone = true;
      return true;
    }
    if (headerEl && headerEl.contains(target)) {
      fromTopZone = true;
      return true;
    }
    if (bodyEl && bodyEl.contains(target) && bodyEl.scrollTop <= 1) {
      fromTopZone = false;
      return true;
    }
    return false;
  };

  sheet.addEventListener('touchstart', (e) => {
    if (e.touches.length !== 1) return;
    if (!canStartDrag(e.target)) return;
    startY = e.touches[0].clientY;
    startX = e.touches[0].clientX;
    currentDy = 0;
    dragging = true;
    lockedAxis = fromTopZone;
    sheet.style.animation = 'none';
    sheet.style.transition = 'none';
    const bd = getBackdrop();
    if (bd) bd.style.transition = 'none';
  }, { passive: true });

  sheet.addEventListener('touchmove', (e) => {
    if (!dragging || e.touches.length !== 1) return;
    const dy = e.touches[0].clientY - startY;
    const dx = Math.abs(e.touches[0].clientX - startX);

    // Sofort ab 1px verhindern, dass iOS/Android die Home-Seite im Hintergrund mitzieht!
    if (fromTopZone && e.cancelable) {
      e.preventDefault();
    }

    if (!lockedAxis) {
      if (dy > 0) {
        const bodyElCheck = bodySel ? sheet.querySelector(bodySel) : null;
        if (!bodyElCheck || bodyElCheck.scrollTop <= 1) {
          if (e.cancelable) e.preventDefault();
        }
      }
      if (dy < 6 && dx < 6) return;
      if (dy <= 0 || dx > dy) {
        dragging = false;
        sheet.style.transition = '';
        sheet.style.transform = '';
        resetBackdrop();
        return;
      }
      const bodyEl = bodySel ? sheet.querySelector(bodySel) : null;
      if (bodyEl && bodyEl.scrollTop > 1) {
        dragging = false;
        sheet.style.transition = '';
        sheet.style.transform = '';
        resetBackdrop();
        return;
      }
      lockedAxis = true;
    }

    currentDy = Math.max(0, dy);
    if (!rafId) rafId = requestAnimationFrame(applyFrame);
    if (e.cancelable) e.preventDefault();
  }, { passive: false });

  const finishDrag = () => {
    if (!dragging) return;
    dragging = false;
    if (rafId) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    const h = Math.max(260, sheet.offsetHeight || window.innerHeight * 0.85);
    const shouldDismiss = currentDy >= h * 0.2;
    const bd = getBackdrop();

    sheet.style.transition = 'transform 0.32s cubic-bezier(0.22, 1, 0.36, 1)';
    if (bd) bd.style.transition = 'opacity 0.28s ease, background-color 0.28s ease';

    if (shouldDismiss) {
      sheet.style.transform = `translate3d(0, ${Math.ceil(h + 40)}px, 0)`;
      if (bd) {
        if (backdropId === 'mobileCartBackdrop') {
          bd.style.opacity = '0';
        } else {
          bd.style.backgroundColor = 'rgba(17, 19, 24, 0)';
          bd.style.backdropFilter = 'blur(0px)';
          bd.style.webkitBackdropFilter = 'blur(0px)';
        }
      }
      setTimeout(() => {
        onClose();
        sheet.style.transition = '';
        sheet.style.transform = '';
        sheet.style.animation = '';
        resetBackdrop();
      }, 290);
    } else {
      sheet.style.transform = 'translate3d(0, 0, 0)';
      if (bd) {
        if (backdropId === 'mobileCartBackdrop') {
          bd.style.opacity = '1';
        } else {
          bd.style.backgroundColor = 'rgba(17, 19, 24, 0.50)';
          bd.style.backdropFilter = 'blur(5px)';
          bd.style.webkitBackdropFilter = 'blur(5px)';
        }
      }
      setTimeout(() => {
        sheet.style.transition = '';
        sheet.style.transform = '';
        sheet.style.animation = '';
        resetBackdrop();
      }, 330);
    }
  };

  sheet.addEventListener('touchend', finishDrag, { passive: true });
  sheet.addEventListener('touchcancel', finishDrag, { passive: true });
}

async function loadMenu() {
  try {
    const res = await fetch('/api/menu');
    const data = await res.json();
    state.settings = data.settings || {};
    state.categories = data.categories || [];
    state.extras = data.extras || {};
    state.offers = data.offers || [];
    state.deliveryZones = data.delivery_zones || [];
    state.reviewsSummary = data.reviews_summary || { average: 0, count: 0, reviews: [] };
    applySettingsToUI();
    sanitizeCartAgainstMenu();
    renderHeaderReviews();
    renderCategoryPills();
    renderMenu();
    renderCart();
  } catch (err) {
    console.error('loadMenu error:', err);
    document.getElementById('menuContainer').innerHTML =
      '<div style="padding:40px;text-align:center;color:#b91c1c;">Fehler beim Laden der Speisekarte. Bitte Seite neu laden.</div>';
  }
}

function getModeDiscounts() {
  const pickupRaw = state.settings.pickup_discount_percent;
  const deliveryRaw = state.settings.delivery_discount_percent;
  const pickupPct = pickupRaw !== undefined && pickupRaw !== '' ? Math.max(0, Math.min(80, Number(pickupRaw) || 0)) : 10;
  const deliveryPct = deliveryRaw !== undefined && deliveryRaw !== '' ? Math.max(0, Math.min(80, Number(deliveryRaw) || 0)) : 0;
  return { pickupPct, deliveryPct };
}

function fmtPercent(p) {
  return Number.isInteger(p) ? String(p) : String(p).replace('.', ',');
}

function onPickupDiscountPillClick() {
  const { pickupPct } = getModeDiscounts();
  setOrderMode('pickup');
  showToast(
    pickupPct > 0
      ? `Selbstabholung gewählt – ${fmtPercent(pickupPct)} % Abholrabatt & keine Lieferkosten.`
      : 'Selbstabholung gewählt – keine Lieferkosten.'
  );
}

let heroBadgeDragState = null;
let suppressHeroBadgeClickUntil = 0;

function launchHeroOrderFlow(dragCompleted = false) {
  const menuEl = document.getElementById('menuContainer');
  const pill = document.getElementById('heroPreorderPill');
  const badge = document.getElementById('heroPreorderBrandBadge');
  const isNowOrder = Boolean(pill && pill.classList.contains('is-open'));
  if (pill && pill.classList.contains('is-launching')) return;
  const continueToMenu = () => {
    if (menuEl) menuEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
    showToast(state.shopIsOpenNow
      ? 'Jetzt bestellen – einfach Gerichte auswählen und in den Warenkorb legen!'
      : 'Vorbestellung möglich – einfach Gerichte auswählen und in den Warenkorb legen!');
  };

  if (isNowOrder && dragCompleted) {
    pill.classList.add('is-drag-complete');
    window.setTimeout(continueToMenu, 140);
    window.setTimeout(() => {
      pill.classList.remove('is-drag-complete');
      if (badge) badge.style.transform = '';
    }, 1400);
  } else if (isNowOrder) {
    const pillRect = pill.getBoundingClientRect();
    const badgeRect = badge.getBoundingClientRect();
    const travel = Math.max(48, pillRect.right - badgeRect.right - 8);
    pill.style.setProperty('--hero-badge-travel', `${travel}px`);
    pill.classList.add('is-launching');
    window.setTimeout(continueToMenu, 780);
    window.setTimeout(() => {
      pill.classList.remove('is-launching');
      pill.style.removeProperty('--hero-badge-travel');
    }, 1200);
  } else {
    continueToMenu();
  }
}

function onHeroPreorderPillClick() {
  launchHeroOrderFlow(false);
}

function onHeroBadgeClick(event) {
  event.stopPropagation();
  if (Date.now() < suppressHeroBadgeClickUntil) return;
  onHeroPreorderPillClick();
}

function beginHeroBadgeDrag(event) {
  const pill = document.getElementById('heroPreorderPill');
  const badge = event.currentTarget;
  if (!pill || !pill.classList.contains('is-open') || pill.classList.contains('is-launching')) return;
  event.preventDefault();
  event.stopPropagation();
  const pillRect = pill.getBoundingClientRect();
  const badgeRect = badge.getBoundingClientRect();
  const maxTravel = Math.max(48, pillRect.right - badgeRect.right - 8);
  heroBadgeDragState = { pointerId: event.pointerId, startX: event.clientX, dx: 0, maxTravel, pill, badge };
  pill.classList.add('is-dragging');
  try { badge.setPointerCapture(event.pointerId); } catch (_err) {}
}

function moveHeroBadgeDrag(event) {
  const drag = heroBadgeDragState;
  if (!drag || drag.pointerId !== event.pointerId) return;
  event.preventDefault();
  drag.dx = Math.max(0, Math.min(drag.maxTravel, event.clientX - drag.startX));
  const spin = (360 * drag.dx / drag.maxTravel).toFixed(1);
  drag.badge.style.transform = `translateX(${drag.dx}px) rotate(${spin}deg)`;
  drag.pill.style.setProperty('--hero-badge-progress', String(drag.dx / drag.maxTravel));
}

function endHeroBadgeDrag(event) {
  const drag = heroBadgeDragState;
  if (!drag || drag.pointerId !== event.pointerId) return;
  event.preventDefault();
  event.stopPropagation();
  heroBadgeDragState = null;
  drag.pill.classList.remove('is-dragging');
  drag.pill.style.removeProperty('--hero-badge-progress');
  try { drag.badge.releasePointerCapture(event.pointerId); } catch (_err) {}
  if (drag.dx > 8) suppressHeroBadgeClickUntil = Date.now() + 700;
  if (drag.dx >= drag.maxTravel * 0.92) {
    drag.badge.style.transform = `translateX(${drag.maxTravel}px) rotate(360deg)`;
    launchHeroOrderFlow(true);
  } else {
    drag.badge.style.transform = '';
  }
}

function cancelHeroBadgeDrag(event) {
  const drag = heroBadgeDragState;
  if (!drag || drag.pointerId !== event.pointerId) return;
  heroBadgeDragState = null;
  drag.pill.classList.remove('is-dragging');
  drag.pill.style.removeProperty('--hero-badge-progress');
  drag.badge.style.transform = '';
}

function parseHHMMToMin(str) {
  const m = String(str || '').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

function getBerlinClockParts() {
  const now = new Date();
  try {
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
  } catch (_e) {
    return { dow: now.getDay(), minutes: now.getHours() * 60 + now.getMinutes() };
  }
}

function fmtDurationDE(totalMins) {
  const m = Math.max(1, Math.round(totalMins));
  const hrs = Math.floor(m / 60);
  const rem = m % 60;
  if (hrs === 0) return `${rem} Min.`;
  if (rem === 0) return `${hrs} Std.`;
  return `${hrs} Std. ${rem} Min.`;
}

function computeShopTimerStatus(settings) {
  if (settings.auto_schedule_enabled === 'false') {
    return { isOpen: true, manual: true };
  }
  let schedule = [];
  try {
    schedule = JSON.parse(settings.opening_schedule || '[]');
  } catch (_e) {
    return { isOpen: true, manual: true };
  }
  if (!Array.isArray(schedule) || schedule.length === 0) {
    return { isOpen: true, manual: true };
  }

  const byDow = {};
  schedule.forEach((d) => {
    byDow[Number(d.dow)] = d;
  });

  const { dow, minutes } = getBerlinClockParts();
  const today = byDow[dow];
  if (today && !today.closed) {
    const openMin = parseHHMMToMin(today.open);
    const closeMin = parseHHMMToMin(today.close);
    if (openMin !== null && closeMin !== null && minutes >= openMin && minutes < closeMin) {
      return {
        isOpen: true,
        closeTime: today.close,
        minsUntilClose: closeMin - minutes,
      };
    }
  }

  for (let offset = 0; offset <= 7; offset++) {
    const checkDow = (dow + offset) % 7;
    const entry = byDow[checkDow];
    if (!entry || entry.closed) continue;
    const openMin = parseHHMMToMin(entry.open);
    if (openMin === null) continue;
    if (offset === 0 && minutes >= openMin) continue;
    const minsUntilOpen = offset * 1440 + (openMin - minutes);
    const shortDays = ['So', 'Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa'];
    return {
      isOpen: false,
      offsetDays: offset,
      nextDay: entry.day,
      nextDayShort: shortDays[checkDow],
      nextOpenTime: entry.open,
      minsUntilOpen,
    };
  }
  return { isOpen: false, minsUntilOpen: null };
}

function updateShopTimerUI() {
  const s = state.settings || {};
  const ribbon = document.getElementById('statusRibbon');
  const preorderPill = document.getElementById('heroPreorderPill');
  const preorderPillText = document.getElementById('heroPreorderPillText');
  const delDot = document.getElementById('deliveryLiveDot');
  const pickDot = document.getElementById('pickupLiveDot');
  const delTimer = document.getElementById('heroDeliveryTimer');
  const pickTimer = document.getElementById('heroPickupTimer');
  const tbPill = document.getElementById('topbarSchedulePill');
  const tbDot = document.getElementById('topbarScheduleDot');
  const tbText = document.getElementById('topbarScheduleText');

  const setTopbarTimer = (isOpen, text, paused = false) => {
    if (tbPill) tbPill.className = `topbar-schedule-pill ${paused ? 'paused' : isOpen ? 'open' : 'closed'}`;
    if (tbDot) tbDot.className = `tb-sched-dot ${isOpen ? 'open' : 'closed'}`;
    if (tbText) tbText.textContent = text;
  };

  if (s.accepting_orders === 'false') {
    state.shopIsOpenNow = false;
    setTopbarTimer(false, 'Pausiert', true);
    if (preorderPill) {
      preorderPill.style.display = 'none';
      preorderPill.classList.remove('is-open');
    }
    if (ribbon) {
      ribbon.className = 'status-ribbon closed paused';
      ribbon.textContent = '⏸ ONLINE-BESTELLUNG PAUSIERT';
    }
    if (delDot) delDot.className = 'live-dot closed';
    if (pickDot) pickDot.className = 'live-dot closed';
    if (delTimer) {
      delTimer.className = 'time-card-timer closed';
      delTimer.textContent = 'Aktuell pausiert';
    }
    if (pickTimer) {
      pickTimer.className = 'time-card-timer closed';
      pickTimer.textContent = 'Aktuell pausiert';
    }
    return;
  }

  const info = computeShopTimerStatus(s);
  state.shopIsOpenNow = info.isOpen;
  const allowPreorder = s.allow_preorder_when_closed !== 'false';

  if (info.isOpen) {
    if (preorderPill) {
      preorderPill.style.display = 'inline-flex';
      preorderPill.classList.add('is-open');
      if (preorderPillText) preorderPillText.textContent = 'Jetzt bestellen';
    }
    const label = info.closeTime
      ? `Geöffnet bis ${info.closeTime} Uhr`
      : 'Geöffnet · Online-Bestellung aktiv';
    const shortTimer =
      info.closeTime && info.minsUntilClose !== undefined
        ? info.minsUntilClose <= 60
          ? `Offen · noch ${info.minsUntilClose} Min.`
          : `Geöffnet bis ${info.closeTime} Uhr`
        : 'Geöffnet';

    if (ribbon) {
      ribbon.className = 'status-ribbon';
      ribbon.textContent =
        info.closeTime && info.minsUntilClose <= 60
          ? `${label} (noch ${info.minsUntilClose} Min.) · Jetzt bestellen`
          : `${label} · Online-Bestellung aktiv`;
    }
    if (delDot) delDot.className = 'live-dot open';
    if (pickDot) pickDot.className = 'live-dot open';
    if (delTimer) {
      delTimer.className = 'time-card-timer';
      delTimer.textContent = shortTimer;
    }
    if (pickTimer) {
      pickTimer.className = 'time-card-timer';
      pickTimer.textContent = shortTimer;
    }
    const tbOpenText =
      info.closeTime && info.minsUntilClose !== undefined
        ? info.minsUntilClose <= 60
          ? `Noch ${info.minsUntilClose} Min.`
          : `Offen · bis ${info.closeTime}`
        : 'Geöffnet';
    setTopbarTimer(true, tbOpenText);
  } else {
    let nextStr = 'Aktuell geschlossen';
    let cardStr = 'Geschlossen';
    if (info.nextOpenTime) {
      if (info.offsetDays === 0) {
        nextStr = `Aktuell geschlossen · Öffnet heute um ${info.nextOpenTime} Uhr (in ${fmtDurationDE(info.minsUntilOpen)})`;
        cardStr = `Öffnet in ${fmtDurationDE(info.minsUntilOpen)} (${info.nextOpenTime})`;
      } else if (info.offsetDays === 1) {
        nextStr = `Aktuell geschlossen · Öffnet morgen um ${info.nextOpenTime} Uhr (in ${fmtDurationDE(info.minsUntilOpen)})`;
        cardStr = `Öffnet morgen ${info.nextOpenTime} Uhr`;
      } else {
        nextStr = `Aktuell geschlossen · Öffnet ${info.nextDay} um ${info.nextOpenTime} Uhr`;
        cardStr = `Öffnet ${info.nextDayShort} ${info.nextOpenTime} Uhr`;
      }
    }
    if (preorderPill) {
      preorderPill.classList.remove('is-open');
      if (allowPreorder) {
        preorderPill.style.display = 'inline-flex';
        if (preorderPillText) preorderPillText.textContent = 'Vorbestellen';
      } else {
        preorderPill.style.display = 'none';
      }
    }
    if (ribbon) {
      ribbon.className = allowPreorder ? 'status-ribbon preorder' : 'status-ribbon closed';
      ribbon.textContent = allowPreorder ? `${nextStr} · Vorbestellung möglich` : nextStr;
    }
    if (delDot) delDot.className = 'live-dot closed';
    if (pickDot) pickDot.className = 'live-dot closed';
    if (delTimer) {
      delTimer.className = 'time-card-timer closed';
      delTimer.textContent = cardStr;
    }
    if (pickTimer) {
      pickTimer.className = 'time-card-timer closed';
      pickTimer.textContent = cardStr;
    }
    let tbClosedText = 'Geschlossen';
    if (info.nextOpenTime) {
      if (info.offsetDays === 0) {
        tbClosedText = `In ${fmtDurationDE(info.minsUntilOpen)}`;
      } else if (info.offsetDays === 1) {
        tbClosedText = `Morgen ${info.nextOpenTime}`;
      } else {
        tbClosedText = `${info.nextDayShort} ${info.nextOpenTime}`;
      }
    }
    setTopbarTimer(false, tbClosedText);
  }
}

function setupHeroSlider(settings) {
  if (state.heroSliderTimer) {
    clearInterval(state.heroSliderTimer);
    state.heroSliderTimer = null;
  }
  let imgs = [];
  try {
    const parsed = JSON.parse(settings.hero_images || '[]');
    if (Array.isArray(parsed)) {
      imgs = parsed.map((u) => String(u || '').trim()).filter(Boolean);
    }
  } catch (_e) {}
  if (imgs.length === 0) {
    imgs = ['/images/hero-banner-bright.jpg'];
  }

  const sliderOn = settings.hero_slider_enabled === 'true' && imgs.length > 1;
  state.heroSlides = sliderOn ? imgs : [imgs[0]];
  state.heroSlideIdx = 0;

  const container = document.getElementById('heroSlidesContainer');
  const prevBtn = document.getElementById('heroPrevBtn');
  const nextBtn = document.getElementById('heroNextBtn');
  const dotsEl = document.getElementById('heroSliderDots');
  if (!container) return;

  container.innerHTML = state.heroSlides
    .map(
      (url, idx) =>
        `<img class="hero-slide-img ${idx === 0 ? 'active' : ''}" src="${escapeHtml(url)}" alt="Pizzeria Feuerstein" />`
    )
    .join('');

  if (sliderOn) {
    if (prevBtn) prevBtn.style.display = 'inline-flex';
    if (nextBtn) nextBtn.style.display = 'inline-flex';
    if (dotsEl) {
      dotsEl.style.display = 'flex';
      dotsEl.innerHTML = state.heroSlides
        .map(
          (_u, idx) =>
            `<button type="button" class="hero-dot ${idx === 0 ? 'active' : ''}" onclick="goToHeroSlide(${idx})" aria-label="Bild ${idx + 1}"></button>`
        )
        .join('');
    }
    const sec = Math.max(2, Math.min(30, Number(settings.hero_slider_interval_sec || 5)));
    state.heroSliderTimer = setInterval(() => stepHeroSlide(1), sec * 1000);
  } else {
    if (prevBtn) prevBtn.style.display = 'none';
    if (nextBtn) nextBtn.style.display = 'none';
    if (dotsEl) dotsEl.style.display = 'none';
  }
}

function goToHeroSlide(idx) {
  if (!state.heroSlides || state.heroSlides.length <= 1) return;
  state.heroSlideIdx = ((idx % state.heroSlides.length) + state.heroSlides.length) % state.heroSlides.length;
  document.querySelectorAll('#heroSlidesContainer .hero-slide-img').forEach((img, i) => {
    img.classList.toggle('active', i === state.heroSlideIdx);
  });
  document.querySelectorAll('#heroSliderDots .hero-dot').forEach((dot, i) => {
    dot.classList.toggle('active', i === state.heroSlideIdx);
  });
}

function stepHeroSlide(delta) {
  goToHeroSlide(state.heroSlideIdx + delta);
}

function renderHeroTitleHtml(name) {
  const parts = String(name || 'Pizzeria Feuerstein').trim().split(/\s+/);
  const registeredMark = /feuerstein/i.test(parts.join(' ')) ? '<sup class="registered-mark" aria-label="eingetragene Marke">®</sup>' : '';
  if (parts.length <= 1) return `<span class="title-word-fire">${escapeHtml(parts[0] || 'Feuerstein')}${registeredMark}</span>`;
  const first = escapeHtml(parts[0]);
  const rest = escapeHtml(parts.slice(1).join(' '));
  return `<span class="title-word-main">${first}</span> <span class="title-word-fire">${rest}${registeredMark}</span>`;
}

function applySettingsToUI() {
  const s = state.settings;
  if (s.restaurant_name) {
    document.getElementById('heroTitle').innerHTML = renderHeroTitleHtml(s.restaurant_name);
    document.getElementById('footerName').textContent = `${s.restaurant_name} – Bremen`;
    document.title = `${s.restaurant_name} in Bremen – Online bestellen`;
  }

  // Dynamic topbar notice (Urlaub, Feiertag, Aktion – replaces static brand badge)
  const topNoticeEl = document.getElementById('topNoticeBar');
  if (topNoticeEl) {
    const noticeTxt = String(s.top_notice_text || '').trim();
    if (noticeTxt) {
      topNoticeEl.textContent = noticeTxt;
      topNoticeEl.style.display = 'inline-flex';
    } else {
      topNoticeEl.textContent = '';
      topNoticeEl.style.display = 'none';
    }
  }

  // Dynamic opposite note next to Lieferung | Abholung (only shown when non-empty)
  const oppNoteEl = document.getElementById('modeOppositeNote');
  if (oppNoteEl) {
    const oppTxt = String(s.mode_opposite_note || '').trim();
    if (oppTxt) {
      oppNoteEl.textContent = oppTxt;
      oppNoteEl.style.display = 'block';
    } else {
      oppNoteEl.textContent = '';
      oppNoteEl.style.display = 'none';
    }
  }

  // Configurable Logo (Topbar left, Admin mini-logo right, Category Home button) & Hero Slider
  const resolvedLogoUrl = (s.logo_url && s.logo_url.trim()) || '/images/feuerstein-logo.png';
  ['topLogoImg', 'adminLinkLogoImg', 'menuAdminLogoImg', 'catHomeLogoImg'].forEach((id) => {
    const imgEl = document.getElementById(id);
    if (imgEl) imgEl.src = resolvedLogoUrl;
  });
  setupHeroSlider(s);

  const { pickupPct } = getModeDiscounts();
  const pill = document.getElementById('pickupDiscountPill');
  if (pill) {
    if (pickupPct > 0) {
      pill.style.display = 'inline-block';
      pill.textContent = `${fmtPercent(pickupPct)} % Abholrabatt`;
    } else {
      pill.style.display = 'none';
    }
  }
  if (s.phone) {
    const cleanTel = s.phone.replace(/[^0-9+]/g, '');
    const topLink = document.getElementById('topPhoneLink');
    topLink.href = `tel:${cleanTel}`;
    const span = topLink.querySelector('span');
    if (span) span.textContent = s.phone;
    const fPhone = document.getElementById('footerPhone');
    fPhone.href = `tel:${cleanTel}`;
    fPhone.textContent = s.phone;
  }
  if (s.email) {
    const fMail = document.getElementById('footerEmail');
    fMail.href = `mailto:${s.email}`;
    fMail.textContent = s.email;
  }
  if (s.owner_name) document.getElementById('footerOwner').textContent = s.owner_name;
  if (s.street) document.getElementById('footerStreet').textContent = s.street;
  if (s.zip_city) document.getElementById('footerZipCity').textContent = s.zip_city;
  const heroAddrEl = document.getElementById('heroAddress');
  if (heroAddrEl && s.street && s.zip_city) {
    heroAddrEl.textContent = `${s.zip_city} · ${s.street}`;
  }
  if (s.delivery_zips) document.getElementById('footerZips').textContent = s.delivery_zips;

  const delMin = Number(s.estimated_delivery_min || 40);
  const pickMin = Number(s.estimated_pickup_min || 20);

  document.getElementById('heroDeliveryInfo').textContent = `ca. ${delMin} Min.`;
  document.getElementById('heroPickupInfo').textContent = `ca. ${pickMin} Min. · 0,00 € Lieferkosten`;

  // Automatic opening-hours Zeitschaltuhr
  updateShopTimerUI();
  if (state.shopScheduleTimer) clearInterval(state.shopScheduleTimer);
  state.shopScheduleTimer = setInterval(() => {
    updateShopTimerUI();
    renderCart();
  }, 30000);

  try {
    const hours = JSON.parse(s.opening_hours || '[]');
    const ul = document.getElementById('footerHours');
    ul.innerHTML = hours
      .map((h) => `<li><span>${escapeHtml(h.day)}</span><strong>${escapeHtml(h.hours)}</strong></li>`)
      .join('');
  } catch (_e) {}
}

function renderCategoryPills() {
  const container = document.getElementById('categoryPills');
  container.innerHTML = state.categories
    .filter((c) => c.items && c.items.length > 0)
    .map(
      (cat, idx) => `
      <button class="cat-pill ${idx === 0 ? 'active' : ''}" data-slug="${escapeHtml(cat.slug)}" onclick="scrollToCategory('${escapeHtml(cat.slug)}', this)">
        ${escapeHtml(cat.name)}
      </button>
    `
    )
    .join('');
}

let _catSpyLockUntil = 0;
let _catIsStuck = false;
let _catPillsUserTouchUntil = 0;
let _activeCatSlug = '';
let _catSectionAnchors = [];
let _catPillMap = new Map();
let _catBarHeight = 56;
let _catScrollSpyRaf = null;
let _catPillGlideRaf = null;
let _catMenuResizeObs = null;

function rebuildCategoryScrollCache() {
  const barEl = document.getElementById('catTabsBar');
  if (barEl && barEl.offsetHeight) _catBarHeight = barEl.offsetHeight;

  const pillsWrap = document.getElementById('categoryPills');
  _catPillMap = new Map();
  if (pillsWrap) {
    pillsWrap.querySelectorAll('.cat-pill').forEach((p) => {
      const slug = p.dataset.slug || '';
      if (slug) {
        _catPillMap.set(slug, {
          el: p,
          left: p.offsetLeft,
          width: p.offsetWidth,
        });
      }
    });
  }

  const sections = document.querySelectorAll('#menuContainer .menu-section');
  const scrollY = window.scrollY || window.pageYOffset || 0;
  _catSectionAnchors = [];
  sections.forEach((sec) => {
    const slug = sec.id.replace(/^cat-/, '');
    const top = Math.round(sec.getBoundingClientRect().top + scrollY);
    _catSectionAnchors.push({ slug, top });
  });
}

function glideCategoryPillsTo(targetLeft) {
  const pillsWrap = document.getElementById('categoryPills');
  if (!pillsWrap) return;
  const maxScroll = Math.max(0, pillsWrap.scrollWidth - pillsWrap.clientWidth);
  const clamped = Math.max(0, Math.min(maxScroll, Math.round(targetLeft)));
  if (Math.abs(pillsWrap.scrollLeft - clamped) <= 2) return;

  if (_catPillGlideRaf) {
    cancelAnimationFrame(_catPillGlideRaf);
    _catPillGlideRaf = null;
  }

  const startLeft = pillsWrap.scrollLeft;
  const delta = clamped - startLeft;
  const duration = 170;
  const startTime = performance.now();

  const step = (now) => {
    const t = Math.min(1, (now - startTime) / duration);
    const eased = 1 - (1 - t) * (1 - t) * (1 - t);
    pillsWrap.scrollLeft = startLeft + delta * eased;
    if (t < 1) {
      _catPillGlideRaf = requestAnimationFrame(step);
    } else {
      _catPillGlideRaf = null;
    }
  };
  _catPillGlideRaf = requestAnimationFrame(step);
}

function setActiveCategoryPill(slug, autoScrollBar = true) {
  if (!slug) return;
  const pillsWrap = document.getElementById('categoryPills');
  if (!pillsWrap) return;

  if (_catPillMap.size === 0) rebuildCategoryScrollCache();

  if (_activeCatSlug && _activeCatSlug !== slug) {
    const prev = _catPillMap.get(_activeCatSlug);
    if (prev && prev.el) prev.el.classList.remove('active');
  }

  let activeInfo = _catPillMap.get(slug);
  if (!activeInfo) {
    rebuildCategoryScrollCache();
    activeInfo = _catPillMap.get(slug);
  }
  if (!activeInfo || !activeInfo.el) return;

  // Fallback: sicherstellen, dass genau eine Pill aktiv ist
  if (!_activeCatSlug) {
    pillsWrap.querySelectorAll('.cat-pill.active').forEach((p) => {
      if (p !== activeInfo.el) p.classList.remove('active');
    });
  }
  activeInfo.el.classList.add('active');
  _activeCatSlug = slug;

  if (autoScrollBar && Date.now() > _catPillsUserTouchUntil) {
    const targetLeft = activeInfo.left - pillsWrap.clientWidth / 2 + activeInfo.width / 2;
    glideCategoryPillsTo(targetLeft);
  }
}

function scrollToCategory(slug, btnEl) {
  _catSpyLockUntil = Date.now() + 550;
  const target = document.getElementById(`cat-${slug}`);
  if (target) {
    const barEl = document.getElementById('catTabsBar') || document.querySelector('.cat-tabs-bar');
    const barH = barEl ? barEl.offsetHeight : 58;
    const topY = window.scrollY + target.getBoundingClientRect().top - barH - 12;
    window.scrollTo({ top: Math.max(0, topY), behavior: 'smooth' });
  }
  setActiveCategoryPill(slug, true);
  if (btnEl) btnEl.classList.add('active');
}

function syncActiveCategoryLive() {
  _catScrollSpyRaf = null;
  if (
    document.body.classList.contains('mobile-sheet-locked') ||
    document.body.classList.contains('mobile-cart-locked') ||
    document.body.classList.contains('mobile-portal-locked')
  ) {
    return;
  }
  if (Date.now() < _catSpyLockUntil) return;
  if (!_catSectionAnchors.length) rebuildCategoryScrollCache();
  if (!_catSectionAnchors.length) return;

  const probeY = (window.scrollY || window.pageYOffset || 0) + _catBarHeight + 56;

  let currentSlug = _catSectionAnchors[0].slug;
  for (let i = 0; i < _catSectionAnchors.length; i++) {
    if (_catSectionAnchors[i].top <= probeY) {
      currentSlug = _catSectionAnchors[i].slug;
    } else {
      break;
    }
  }

  if (currentSlug !== _activeCatSlug) {
    setActiveCategoryPill(currentSlug, true);
  }
}

function updateActiveCategoryAfterScrollSettle() {
  rebuildCategoryScrollCache();
  syncActiveCategoryLive();
}

function setupCategoryScrollSpy() {
  rebuildCategoryScrollCache();

  if (setupCategoryScrollSpy._bound) {
    syncActiveCategoryLive();
    return;
  }
  setupCategoryScrollSpy._bound = true;

  // 1) Reines natives CSS sticky übernimmt das Mitlaufen (100 % Butter-Scroll, 0 Vibrieren).
  //    Der IntersectionObserver wechselt NUR sanft die Farbe (Orange) ohne Position oder Höhe zu ändern!
  const sentinel = document.getElementById('catBarSentinel');
  const catBar = document.getElementById('catTabsBar') || document.querySelector('.cat-tabs-bar');
  if (sentinel && catBar && typeof IntersectionObserver !== 'undefined') {
    const obs = new IntersectionObserver(
      (entries) => {
        if (
          document.body.classList.contains('mobile-sheet-locked') ||
          document.body.classList.contains('mobile-cart-locked') ||
          document.body.classList.contains('mobile-portal-locked')
        ) {
          return;
        }
        const entry = entries[0];
        if (!entry) return;
        const nextStuck = !entry.isIntersecting && entry.boundingClientRect.top < 0;
        if (nextStuck !== _catIsStuck) {
          _catIsStuck = nextStuck;
          catBar.classList.toggle('is-stuck', nextStuck);
        }
      },
      { threshold: 0 }
    );
    obs.observe(sentinel);
  }

  const pillsWrap = document.getElementById('categoryPills');
  if (pillsWrap) {
    pillsWrap.addEventListener(
      'touchstart',
      () => {
        _catPillsUserTouchUntil = Date.now() + 2000;
        if (_catPillGlideRaf) {
          cancelAnimationFrame(_catPillGlideRaf);
          _catPillGlideRaf = null;
        }
      },
      { passive: true }
    );
  }

  // 2) LIVE-SYNCHRONISATION (0 ms Verzögerung!): Artikel & Kategorie-Leiste bewegen sich EXAKT GLEICHZEITIG!
  //    Nutzt nur gecachte Zahlen im rAF -> 0 DOM-Reflows, 0 Ruckeln, sofort auf "Snackies" wenn Snackies ins Bild kommt!
  window.addEventListener(
    'scroll',
    () => {
      if (!_catScrollSpyRaf) {
        _catScrollSpyRaf = requestAnimationFrame(syncActiveCategoryLive);
      }
    },
    { passive: true }
  );

  window.addEventListener(
    'resize',
    () => {
      rebuildCategoryScrollCache();
      syncActiveCategoryLive();
    },
    { passive: true }
  );

  window.addEventListener('load', () => {
    rebuildCategoryScrollCache();
    syncActiveCategoryLive();
  });

  // Wenn Bilder/Banner nachladen und die Seitenhöhe ändern -> Cache automatisch neu messen
  const menuCont = document.getElementById('menuContainer');
  if (menuCont && typeof ResizeObserver !== 'undefined' && !_catMenuResizeObs) {
    let resizeDebounce = null;
    _catMenuResizeObs = new ResizeObserver(() => {
      if (resizeDebounce) clearTimeout(resizeDebounce);
      resizeDebounce = setTimeout(() => {
        rebuildCategoryScrollCache();
        syncActiveCategoryLive();
      }, 120);
    });
    _catMenuResizeObs.observe(menuCont);
  }

  syncActiveCategoryLive();
}

function isNonFoodCategory(cat) {
  if (!cat) return false;
  return (
    cat.slug === 'softdrinks' ||
    cat.slug === 'biere' ||
    cat.slug === 'ben-jerrys-eis' ||
    cat.slug === 'dips-und-sossen'
  );
}

function offerCategoryBadgeText(offer) {
  return (offer.config || []).map((group) => {
    const category = (state.categories || []).find((c) => Number(c.id) === Number(group.category_id));
    const quantity = Math.max(1, Number(group.quantity || 1));
    const slug = String((category && category.slug) || '').toLowerCase();
    let label = (category && category.name) || 'Position';
    if (slug === 'pizza-klassiker') label = quantity === 1 ? 'Pizza' : 'Pizzen';
    else if (slug === 'pizza-zusammenstellen') label = quantity === 1 ? 'Wunschpizza' : 'Wunschpizzen';
    else if (slug === 'pizza-calzone') label = quantity === 1 ? 'Calzone' : 'Calzones';
    else if (slug === 'pizza-calzone-zusammenstellen') label = quantity === 1 ? 'Wunsch-Calzone' : 'Wunsch-Calzones';
    else if (slug === 'softdrinks') label = quantity === 1 ? 'Softdrink' : 'Softdrinks';
    else if (slug === 'biere') label = quantity === 1 ? 'Bier' : 'Biere';
    else if (slug === 'dips-und-sossen') label = quantity === 1 ? 'Dip / Soße' : 'Dips / Soßen';
    return `${quantity} ${label}`;
  }).join(' · ');
}

function offerCardDescription(offer) {
  const customDescription = String((offer && offer.description) || '').trim();
  if (customDescription) return customDescription;
  const categoryNames = [...new Set((offer && offer.config || []).map((group) => {
    const category = (state.categories || []).find((cat) => Number(cat.id) === Number(group.category_id));
    return category && category.name ? String(category.name).trim() : '';
  }).filter(Boolean))];
  return categoryNames.length ? `Auswahl aus ${categoryNames.join(' · ')} zum Angebotspreis` : 'Auswahl nach Wunsch zum Angebotspreis';
}

function renderOfferCardsHtml() {
  const offers = Array.isArray(state.offers) ? state.offers : [];
  if (!offers.length) return '';
  return `<section class="offer-showcase" aria-label="Angebote"><div class="offer-showcase-head"><div><span class="offer-section-badge">ANGEBOTE</span></div><span class="offer-fixed-price-note">Ein Angebotspreis · keine Einzelpreise</span></div><div class="offer-card-grid">${offers.map((o) => `<article class="offer-card"><div class="offer-card-visual">${o.image_url ? `<img class="offer-card-image" src="${escapeHtml(o.image_url)}" alt="${escapeHtml(o.name)}" loading="lazy">` : ''}<div class="offer-card-copy"><h3>${escapeHtml(o.name)}</h3><p>${escapeHtml(offerCardDescription(o))}</p><strong class="offer-card-price">${fmtPrice(o.price)}</strong></div></div><div class="offer-card-action"><button type="button" onclick="openOfferBuilder(${Number(o.id)})">Auswählen</button></div></article>`).join('')}</div></section>`;
}

function offerBaseCount(description) {
  const text = String(description || '').replace(/^mit\s+/i, '').replace(/\+\s*Beläge nach Wahl/ig, '').trim();
  return text ? text.split(/[,;]+/).map((x) => x.trim()).filter(Boolean).length : 0;
}

function offerCategoryHasIngredients(category) {
  return Boolean(category && ['pizza-klassiker','pizza-zusammenstellen','pizza-calzone','pizza-calzone-zusammenstellen','baguette','rollo'].includes(String(category.slug || '').toLowerCase()));
}
function offerGroupHasIngredientChoices(group, category) {
  return offerCategoryHasIngredients(category) && Number(group && group.max_ingredients || 0) > 0;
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
function offerFixedPizzaSizeLabel(group, category) {
  return String((group && group.variant_label) || '').trim() || offerCommonVariantLabels(category, group && group.item_ids)[0] || '';
}
function offerDisplayItemName(item, category) {
  if (!item) return 'Gericht';
  if (category && category.slug === 'pizza-zusammenstellen') return 'Wunschpizza';
  if (category && category.slug === 'pizza-calzone-zusammenstellen') return 'Wunsch-Calzone';
  return item.name;
}

function openOfferFromGift(offerId) {
  closeCustomerAppPage();
  openOfferBuilder(Number(offerId));
}

function openOfferBuilder(offerId, cartIndex = -1) {
  const offer = (state.offers || []).find((o) => Number(o.id) === Number(offerId));
  if (!offer) { showToast('Dieses Angebot ist nicht mehr verfügbar.'); return; }
  const existing = cartIndex >= 0 ? state.cart[cartIndex] : null;
  const selections = existing && Array.isArray(existing.selections) ? JSON.parse(JSON.stringify(existing.selections)) : [];
  let selectionIndex = 0;
  (offer.config || []).forEach((group, groupIndex) => {
    for (let slot = 0; slot < Number(group.quantity); slot += 1) {
      let sel = selections[selectionIndex];
      const allowed = group.item_ids.map(Number);
      const groupCategory = state.categories.find((c) => Number(c.id) === Number(group.category_id));
      const available = (groupCategory && groupCategory.items || []).filter((x) => allowed.includes(Number(x.id)) && x.available);
      const ingredientsEnabled = offerGroupHasIngredientChoices(group, groupCategory);
      let item = available[0] || null;
      if (sel && Number(sel.item_id)) item = available.find((x) => Number(x.id) === Number(sel.item_id)) || item;
      else if (!ingredientsEnabled && available.length > 1) item = null;
      if (!sel) sel = { group_index: groupIndex, item_id: item ? Number(item.id) : 0, variant_id: item && item.variants[0] ? Number(item.variants[0].id) : 0, extra_ids: [] };
      sel.group_index = groupIndex;
      if (item && Number(sel.item_id) !== Number(item.id)) { sel.item_id = Number(item.id); sel.variant_id = item.variants[0] ? Number(item.variants[0].id) : 0; sel.extra_ids = []; }
      if (!item) { sel.item_id = 0; sel.variant_id = 0; }
      if (item && !(item.variants || []).some((v) => Number(v.id) === Number(sel.variant_id))) sel.variant_id = item.variants[0] ? Number(item.variants[0].id) : 0;
      if (item && offerCategoryHasFixedPizzaSize(groupCategory)) {
        const configuredVariant = offerFixedPizzaSizeLabel(group, groupCategory);
        const fixedVariant = configuredVariant
          ? (item.variants || []).find((v) => String(v.label || '').trim() === configuredVariant)
          : (item.variants || [])[0];
        if (fixedVariant) sel.variant_id = Number(fixedVariant.id);
      }
      if (!Array.isArray(sel.extra_ids)) sel.extra_ids = [];
      if (typeof sel.extra_search !== 'string') sel.extra_search = '';
      if (!offerGroupHasIngredientChoices(group, groupCategory)) { sel.extra_ids = []; sel.extra_search = ''; }
      else {
        const allowedExtraIds = new Set(getOptionExtras('pizza_extras', groupCategory, item).map((extra) => Number(extra.id)));
        sel.extra_ids = sel.extra_ids.filter((id) => allowedExtraIds.has(Number(id)));
      }
      selections[selectionIndex] = sel;
      selectionIndex += 1;
    }
  });
  selections.length = selectionIndex;
  state.offerBuilder = { offer, selections, cartIndex };
  renderOfferBuilderModal();
}

function renderOfferBuilderModal() {
  const model = state.offerBuilder;
  if (!model) return;
  const offer = model.offer;
  let selectionIndex = 0;
  const groupsHtml = (offer.config || []).map((group, groupIndex) => {
    const category = state.categories.find((c) => Number(c.id) === Number(group.category_id));
    const allItems = (category && category.items || []).filter((it) => group.item_ids.map(Number).includes(Number(it.id)) && it.available);
    const ingredientsEnabled = offerGroupHasIngredientChoices(group, category);
    const groupCategoryName = String((category && category.name) || 'Auswahl');
    const slots = Array.from({ length: Number(group.quantity) }, (_, slotNumber) => {
      const idx = selectionIndex++;
      const sel = model.selections[idx];
      const selectedItem = allItems.find((it) => Number(it.id) === Number(sel.item_id)) || null;
      const item = selectedItem || (ingredientsEnabled || allItems.length <= 1 ? allItems[0] : null);
      const extras = ingredientsEnabled
        ? getOptionExtras('pizza_extras', category, item).slice().sort((a, b) => {
            const rank = sauceSortRank(a.name) - sauceSortRank(b.name);
            return rank || Number(a.sort_order || 0) - Number(b.sort_order || 0) || Number(a.id) - Number(b.id);
          })
        : [];
      const variants = item ? item.variants || [] : [];
      const pizzaSizeFixed = offerCategoryHasFixedPizzaSize(category);
      const configuredSize = offerFixedPizzaSizeLabel(group, category);
      const variant = pizzaSizeFixed && configuredSize
        ? variants.find((v) => String(v.label || '').trim() === configuredSize) || variants[0]
        : variants.find((v) => Number(v.id) === Number(sel.variant_id)) || variants[0];
      const base = ingredientsEnabled && group.ingredient_mode === 'all' && item ? offerBaseCount(item.description) : 0;
      const maxExtras = ingredientsEnabled ? Math.max(0, Number(group.max_ingredients) - base) : 0;
      const picked = new Set((sel.extra_ids || []).map(Number));
      const search = String(sel.extra_search || '').trim().toLowerCase();
      const visibleExtras = extras.filter((ex) => !search || String(ex.name || '').toLowerCase().includes(search));
      const categorySlug = String((category && category.slug) || '').toLowerCase();
      const itemPickerLabel = /softdrinks|biere|drink|getränk|eis/.test(`${categorySlug} ${groupCategoryName.toLowerCase()}`)
        ? 'Getränk wählen'
        : /dip|soßen|sossen|sauce/.test(`${categorySlug} ${groupCategoryName.toLowerCase()}`)
          ? 'Dip oder Soße wählen'
          : 'Artikel wählen';
      const slotPickerLabel = Number(group.quantity) > 1 ? `${slotNumber + 1}. ${itemPickerLabel}` : itemPickerLabel;
      const itemPicker = allItems.length > 1
        ? `<label class="offer-field-label">${slotPickerLabel}<select data-offer-choice-index="${idx}" data-offer-choice-control="item" onchange="setOfferChoiceItem(${idx},this.value)"><option value="0" disabled ${item ? '' : 'selected'}>Bitte auswählen …</option>${allItems.map((it) => `<option value="${it.id}" ${item && Number(it.id)===Number(item.id)?'selected':''}>${escapeHtml(offerDisplayItemName(it,category))}</option>`).join('')}</select></label>`
        : item && !ingredientsEnabled ? `<div class="offer-single-choice"><span>${slotPickerLabel.replace(' wählen','')}</span><strong>${escapeHtml(offerDisplayItemName(item,category))}</strong></div>` : '';
      const variantPicker = !pizzaSizeFixed && variants.length > 1
        ? `<div class="option-group-title offer-variant-title">Größe wählen <span>Inklusive</span></div><div class="variant-grid offer-variant-grid">${variants.map((v) => `<button type="button" class="variant-option offer-variant-option ${variant && Number(v.id)===Number(variant.id)?'selected':''}" data-offer-choice-index="${idx}" data-offer-choice-control="variant" onclick="setOfferChoiceVariant(${idx},${Number(v.id)})"><strong>${escapeHtml(v.label)}</strong><span>${variant && Number(v.id)===Number(variant.id)?'✓ Gewählt':'Auswählen'}</span></button>`).join('')}</div>`
        : '';
      const fixedSizeNote = pizzaSizeFixed && variant ? `<span class="offer-fixed-variant">Größe im Angebot: ${escapeHtml(variant.label)}</span>` : '';
      const ingredientPicker = ingredientsEnabled
        ? `<div class="offer-ingredients-section">
            <div class="option-group-title offer-ingredients-title"><strong>Beläge &amp; Saucen wählen</strong><span class="offer-ingredient-status">${group.ingredient_mode === 'all' ? `${base + picked.size} von ${Number(group.max_ingredients)} Zutaten` : `${picked.size} von ${Number(group.max_ingredients)} gewählt`}</span></div>
            <div class="modal-extras-search-wrap offer-extras-search-wrap">
              <svg class="modal-extras-search-ico" viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7.5" fill="none" stroke="currentColor" stroke-width="2"/><path d="M20 20l-3.8-3.8" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>
              <input type="search" class="modal-extras-search-input" data-offer-search-index="${idx}" placeholder="Zutat oder Sauce suchen …" value="${escapeHtml(sel.extra_search || '')}" oninput="filterOfferIngredients(${idx},this.value)" autocomplete="off" />
              <button type="button" class="modal-extras-search-clear offer-search-clear" style="display:${search ? 'flex' : 'none'};" onclick="clearOfferIngredientSearch(${idx})" aria-label="Suche löschen">×</button>
            </div>
            <div class="extras-grid offer-extras-grid">
              ${extras.map((ex) => {
                const selected = picked.has(Number(ex.id));
                const disabled = !selected && picked.size >= maxExtras;
                return `<label class="extra-item offer-extra-item ${selected ? 'selected' : ''}" data-extra-name="${escapeHtml(String(ex.name || '').toLowerCase())}" style="${search && !String(ex.name || '').toLowerCase().includes(search) ? 'display:none;' : ''}">
                  <span><input type="checkbox" data-offer-choice-index="${idx}" data-extra-id="${Number(ex.id)}" ${selected ? 'checked' : ''} ${disabled ? 'disabled' : ''} onchange="toggleOfferChoiceExtra(${idx},${Number(ex.id)},this.checked)" />${escapeHtml(ex.name)}</span>
                </label>`;
              }).join('')}
              <div class="modal-extras-empty offer-no-match" style="display:${visibleExtras.length ? 'none' : 'block'};">Keine passende Zutat gefunden.</div>
            </div>
            <p class="offer-included-note">Alle auswählbaren Beläge sind im Angebotspreis enthalten.</p>
          </div>`
        : '';
      const choiceTitle = ingredientsEnabled
        ? `${offerDisplayItemName(item,category)}${Number(group.quantity) > 1 ? ` · Auswahl ${slotNumber + 1}` : ''}`
        : '';
      const slotHeading = ingredientsEnabled
        ? `<div class="offer-choice-topline"><div><h3 class="offer-choice-title">${escapeHtml(choiceTitle)}</h3>${fixedSizeNote}</div></div>`
        : '';
      return `<article class="offer-choice-block ${ingredientsEnabled ? 'has-ingredients' : 'category-choice'}">
        ${slotHeading}${itemPicker}${variantPicker}${ingredientPicker}
      </article>`;
    }).join('');
    const groupQuantity = Number(group.quantity || 1);
    const groupCountLabel = `${groupQuantity} ${groupQuantity === 1 ? 'Auswahl' : 'Auswahlen'}`;
    const groupHeading = `<header class="offer-group-heading"><div><span class="offer-group-kicker">ANGEBOTSPOSITION ${groupIndex + 1}</span><h3>${escapeHtml(groupCategoryName)}</h3></div><span class="offer-group-count">${groupCountLabel}</span></header>`;
    return `<section class="offer-group">${groupHeading}<div class="offer-group-slots">${slots}</div></section>`;
  }).join('');
  let modal = document.getElementById('offerModalBackdrop');
  if (!modal) {
    modal = document.createElement('div'); modal.id = 'offerModalBackdrop'; modal.className = 'offer-modal-backdrop';
    modal.addEventListener('click', (e) => { if (e.target === modal) closeOfferBuilder(); }); document.body.appendChild(modal);
  }
  modal.innerHTML = `<div class="offer-modal-card modal-lg" role="dialog" aria-modal="true" aria-label="${escapeHtml(offer.name)}">
    <div class="offer-modal-head">${offer.image_url ? `<img class="offer-modal-image" src="${escapeHtml(offer.image_url)}" alt="${escapeHtml(offer.name)}">` : ''}<div class="offer-modal-heading"><h2>${escapeHtml(offer.name)}</h2><p class="offer-modal-summary">Im Angebot enthalten: ${escapeHtml(offerCategoryBadgeText(offer))}</p></div><div class="offer-head-actions"><button type="button" class="offer-modal-close" onclick="closeOfferBuilder()" aria-label="Schließen">×</button></div></div>
    <div class="offer-modal-scroll">${groupsHtml}</div>
    <div class="offer-modal-footer"><div class="offer-footer-total"><span>Gesamtpreis · Festpreis</span><strong>${fmtPrice(offer.price)}</strong></div><button type="button" class="btn-primary offer-submit-button" onclick="addOfferToCart()">${model.cartIndex >= 0 ? 'Auswahl speichern' : 'Angebot in den Warenkorb'}</button></div>
  </div>`;
  modal.classList.add('open');
}

function rerenderOfferBuilderModalPreservingPosition() {
  const previousModal = document.getElementById('offerModalBackdrop');
  const previousScroll = previousModal && previousModal.querySelector('.offer-modal-scroll');
  const scrollTop = previousScroll ? previousScroll.scrollTop : 0;
  const active = previousModal && previousModal.contains(document.activeElement) ? document.activeElement : null;
  const focusIndex = active && active.dataset ? active.dataset.offerChoiceIndex : null;
  const focusControl = active && active.dataset ? active.dataset.offerChoiceControl : null;

  renderOfferBuilderModal();

  const currentModal = document.getElementById('offerModalBackdrop');
  const currentScroll = currentModal && currentModal.querySelector('.offer-modal-scroll');
  if (currentScroll) currentScroll.scrollTop = scrollTop;
  if (focusIndex !== null && focusControl && focusControl !== 'item') {
    const selector = `[data-offer-choice-index="${Number(focusIndex)}"][data-offer-choice-control="${focusControl}"]`;
    const target = currentModal && currentModal.querySelector(selector);
    if (target) target.focus({ preventScroll: true });
  }
}

function setOfferChoiceItem(index, itemId) {
  const model = state.offerBuilder; if (!model) return;
  const sel = model.selections[index]; const item = (state.categories.flatMap((c) => c.items || [])).find((it) => Number(it.id) === Number(itemId));
  if (!sel || !item) return;
  const group = model.offer.config[Number(sel.group_index)];
  const category = state.categories.find((c) => Number(c.id) === Number(group.category_id));
  const variants = item.variants || [];
  const configuredLabel = offerFixedPizzaSizeLabel(group, category);
  const fixed = offerCategoryHasFixedPizzaSize(category);
  const pickedVariant = fixed && configuredLabel ? variants.find((v) => String(v.label || '').trim() === configuredLabel) : null;
  sel.item_id = Number(item.id);
  sel.variant_id = Number((pickedVariant || variants[0] || {}).id || 0);
  sel.extra_ids = []; sel.extra_search = '';
  rerenderOfferBuilderModalPreservingPosition();
}
function setOfferChoiceVariant(index, variantId) {
  const model = state.offerBuilder; const s = model && model.selections[index]; if (!s) return;
  const group = model.offer.config[Number(s.group_index)];
  const category = state.categories.find((c) => Number(c.id) === Number(group.category_id));
  if (offerCategoryHasFixedPizzaSize(category)) return;
  s.variant_id = Number(variantId); rerenderOfferBuilderModalPreservingPosition();
}
function filterOfferIngredients(index, value) {
  const model = state.offerBuilder; const sel = model && model.selections[index]; if (!sel) return;
  const query = String(value || '').trim().toLowerCase();
  sel.extra_search = query;
  const modal = document.getElementById('offerModalBackdrop');
  const input = modal && modal.querySelector(`[data-offer-search-index="${Number(index)}"]`);
  const block = input && input.closest('.offer-choice-block');
  if (!block) return;
  const clear = block.querySelector('.offer-search-clear');
  if (clear) clear.style.display = query ? 'flex' : 'none';
  let visible = 0;
  block.querySelectorAll('.offer-extra-item').forEach((label) => {
    const matches = !query || String(label.dataset.extraName || '').includes(query);
    label.style.display = matches ? '' : 'none';
    if (matches) visible += 1;
  });
  const empty = block.querySelector('.offer-no-match');
  if (empty) empty.style.display = visible ? 'none' : 'block';
}

function clearOfferIngredientSearch(index) {
  const modal = document.getElementById('offerModalBackdrop');
  const input = modal && modal.querySelector(`[data-offer-search-index="${Number(index)}"]`);
  if (!input) return;
  input.value = '';
  filterOfferIngredients(index, '');
  input.focus({ preventScroll: true });
}

function toggleOfferChoiceExtra(index, extraId, checked) {
  const model = state.offerBuilder; const sel = model && model.selections[index]; if (!sel) return;
  const group = model.offer.config[Number(sel.group_index)];
  const category = state.categories.find((c) => Number(c.id) === Number(group.category_id));
  if (!offerGroupHasIngredientChoices(group, category)) return;
  const item = state.categories.flatMap((c) => c.items || []).find((it) => Number(it.id) === Number(sel.item_id));
  const base = group.ingredient_mode === 'all' && item ? offerBaseCount(item.description) : 0;
  const cap = Math.max(0, Number(group.max_ingredients) - base);
  const ids = new Set((sel.extra_ids || []).map(Number));
  if (checked) {
    if (ids.size >= cap) return;
    ids.add(Number(extraId));
  } else {
    ids.delete(Number(extraId));
  }
  sel.extra_ids = Array.from(ids);

  // Update only the changed pizza slot. Rebuilding the whole modal here used to
  // replace the focused checkbox and send the customer's focus back to slot one.
  const modal = document.getElementById('offerModalBackdrop');
  const block = modal && modal.querySelector(`[data-offer-choice-index="${Number(index)}"]`)?.closest('.offer-choice-block');
  if (!block) return;
  const status = block.querySelector('.offer-ingredient-status');
  if (status) status.textContent = group.ingredient_mode === 'all'
    ? `${base + ids.size} von ${Number(group.max_ingredients)} Zutaten`
    : `${ids.size} von ${Number(group.max_ingredients)} gewählt`;
  block.querySelectorAll('input[data-offer-choice-index]').forEach((input) => {
    const id = Number(input.dataset.extraId);
    input.checked = ids.has(id);
    input.disabled = !ids.has(id) && ids.size >= cap;
    const label = input.closest('.offer-extra-item');
    if (label) label.classList.toggle('selected', ids.has(id));
  });
}
function buildOfferSelectionLines(offer, selections) {
  const extraMap = new Map((state.extras.pizza_extras || []).map((x) => [Number(x.id), x]));
  return (selections || []).flatMap((s) => {
    const group = offer.config[Number(s.group_index)];
    if (!group) return [];
    const category = state.categories.find((c) => Number(c.id) === Number(group.category_id));
    const item = state.categories.flatMap((c) => c.items || []).find((it) => Number(it.id) === Number(s.item_id));
    const variant = item && (item.variants || []).find((v) => Number(v.id) === Number(s.variant_id));
    const ingredientsAllowed = offerGroupHasIngredientChoices(group, category);
    const ingredientNames = ingredientsAllowed
      ? (s.extra_ids || []).map(Number).map((id) => extraMap.get(id)).filter(Boolean).map((x) => x.name)
      : [];
    const isPizzaCategory = Boolean(category && /^pizza-/.test(String(category.slug || '').toLowerCase()));
    const variantText = variant && item && ((item.variants || []).length > 1 || isPizzaCategory) ? ` (${variant.label})` : '';
    const name = `${offerDisplayItemName(item,category)}${variantText}`;
    if (!ingredientsAllowed) return [{ name, price: 0, is_extra: false }];
    return [
      { name, price: 0, is_extra: false },
      ...ingredientNames.map((ingredient) => ({ name: ingredient, price: 0, is_extra: true })),
    ];
  });
}

function addOfferToCart() {
  const model = state.offerBuilder; if (!model) return;
  if (model.selections.some((s) => !Number(s.item_id))) { showToast('Bitte wähle alle Gerichte aus.'); return; }
  const selections = model.selections.map((s) => ({ group_index: Number(s.group_index), item_id: Number(s.item_id), variant_id: Number(s.variant_id), extra_ids: (s.extra_ids || []).map(Number) }));
  const display = buildOfferSelectionLines(model.offer, selections);
  const cartItem = { signature: `offer:${model.offer.id}:${JSON.stringify(selections)}`, offer_id: Number(model.offer.id), item_name: model.offer.name, variant_label: '', unit_total: Number(model.offer.price), base_price: Number(model.offer.price), quantity: 1, selections, offer_selections: display, extras: display, extra_ids: [], item_note: '' };
  if (model.cartIndex >= 0 && state.cart[model.cartIndex]) state.cart[model.cartIndex] = cartItem;
  else state.cart.push(cartItem);
  saveCart(); renderCart();
  // Re-evaluate immediately after adding/updating a bundle offer, so the gift-tab marker appears.
  updateGiftsTabBadge();
  if (model.cartIndex < 0) animateCartAdd();
  closeOfferBuilder(); showToast(`${model.offer.name} zum Festpreis hinzugefügt.`);
}
function closeOfferBuilder() { const modal = document.getElementById('offerModalBackdrop'); if (modal) modal.classList.remove('open'); state.offerBuilder = null; }

function renderMenu() {
  const q = (document.getElementById('searchInput').value || '').trim().toLowerCase();
  const container = document.getElementById('menuContainer');
  let html = q ? '' : renderOfferCardsHtml();
  let totalMatches = 0;

  for (const cat of state.categories) {
    const filteredItems = (cat.items || []).filter((it) => {
      if (q) {
        const hay = `${it.name} ${it.description} ${it.note} ${cat.name}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    if (filteredItems.length === 0) continue;
    totalMatches += filteredItems.length;

    const rawBanner = cat.image_url !== undefined && cat.image_url !== null
      ? String(cat.image_url).trim()
      : (CATEGORY_BANNERS[cat.slug] || '');
    const bannerUrl = !q && rawBanner ? rawBanner : null;

    html += `
      <section class="menu-section" id="cat-${escapeHtml(cat.slug)}">
        ${bannerUrl ? `<img class="cat-banner-img" src="${escapeHtml(bannerUrl)}" alt="${escapeHtml(cat.name)}" loading="lazy" />` : ''}
        <div class="section-head">
          <h2>${escapeHtml(cat.name)}</h2>
          ${cat.description ? `<p class="section-desc">${escapeHtml(cat.description)}</p>` : ''}
        </div>
        <div class="items-stack">
          ${filteredItems.map((item) => renderItemCard(item, cat)).join('')}
        </div>
      </section>
    `;
  }

  if (totalMatches === 0) {
    html = `
      <div style="background:#fff;border-radius:18px;padding:42px 20px;text-align:center;border:1px solid #eceff4;box-shadow:0 4px 16px rgba(15,23,42,0.04);">
        <h3 style="font-weight:700;margin-bottom:6px;color:#0f172a;">Keine Gerichte gefunden</h3>
        <p style="color:#64748b;font-size:13.5px;">Bitte passen Sie Ihre Suche an.</p>
      </div>
    `;
  }

  container.innerHTML = html;
  setupCategoryScrollSpy();
  updateActiveCategoryAfterScrollSettle();
}

const MEDIA_CACHE_VER = '20261120-sucuk1';

function withMediaVer(url) {
  const u = String(url || '').trim();
  if (!u || u.startsWith('data:') || u.startsWith('http://') || u.startsWith('https://')) return u;
  return u.includes('?') ? `${u}&v=${MEDIA_CACHE_VER}` : `${u}?v=${MEDIA_CACHE_VER}`;
}

function openImageZoom(src, title) {
  const bd = document.getElementById('imgLightboxBackdrop');
  const img = document.getElementById('imgLightboxImg');
  const ttl = document.getElementById('imgLightboxTitle');
  if (!bd || !img || !src) return;
  img.src = src;
  img.alt = title || '';
  if (ttl) ttl.textContent = title || '';
  bd.classList.add('open');
}

function openModalThumbZoom() {
  const img = document.getElementById('modalItemThumb');
  const ttl = document.getElementById('modalItemName');
  if (img && img.src) {
    openImageZoom(img.src, ttl ? ttl.textContent : '');
  }
}

function closeImageZoom() {
  const bd = document.getElementById('imgLightboxBackdrop');
  if (bd) bd.classList.remove('open');
}

function getEffectiveDiscount(item, cat) {
  if (item && item.effective_discount_percent !== undefined && item.effective_discount_percent !== null) {
    return Math.max(0, Math.min(90, Number(item.effective_discount_percent) || 0));
  }
  const itemDisc = Math.max(0, Math.min(90, Number((item && item.discount_percent) || 0)));
  if (itemDisc > 0) return itemDisc;
  if (cat && cat.effective_discount_percent !== undefined && cat.effective_discount_percent !== null) {
    return Math.max(0, Math.min(90, Number(cat.effective_discount_percent) || 0));
  }
  return Math.max(0, Math.min(90, Number((cat && cat.discount_percent) || 0)));
}

function applyItemDiscount(price, discPct) {
  const p = Number(price || 0);
  const d = Math.max(0, Math.min(90, Number(discPct || 0)));
  return d > 0 ? Number((p * (1 - d / 100)).toFixed(2)) : p;
}

function renderItemCard(item, cat) {
  const variants = item.variants || [];
  const minPrice = variants.length ? Math.min(...variants.map((v) => Number(v.price))) : 0;
  const effDisc = getEffectiveDiscount(item, cat);
  const discountedMinPrice = applyItemDiscount(minPrice, effDisc);
  const hasMulti = variants.length > 1;
  const imgUrl = (item.image_url || '').trim();
  const hasImage = Boolean(imgUrl);
  const resolvedImg = hasImage ? withMediaVer(imgUrl) : '';
  const isProductThumb =
    cat &&
    (cat.slug === 'softdrinks' ||
      cat.slug === 'biere' ||
      cat.slug === 'ben-jerrys-eis' ||
      imgUrl.includes('/images/drinks/'));
  const nonFood = isNonFoodCategory(cat);

  const badges = [];
  if (effDisc > 0) {
    badges.push(`<span class="badge badge-discount">-${effDisc}%</span>`);
  }
  if (item.popular) {
    badges.push('<span class="badge badge-popular">BELIEBT</span>');
  } else if (/feuerstein|hot dog|spezial/i.test(item.name || '')) {
    badges.push('<span class="badge badge-special">SPECIAL</span>');
  }
  if (item.spicy) {
    badges.push('<span class="badge badge-spicy">SCHARF</span>');
  }
  if (item.vegetarian && !nonFood) {
    badges.push('<span class="badge badge-veg">VEGGIE</span>');
  }

  const sizeUnitLabel =
    hasMulti && variants.some((v) => /cm|klein|normal|groß|jumbo|party/i.test(v.label || ''))
      ? 'Größen'
      : 'Optionen';

  return `
    <article class="item-card${hasImage ? ' has-image' : ' no-image'}" onclick="openItemModal(${item.id}, ${cat.id})">
      ${
        hasImage
          ? `<div class="item-photo-circle" title="Ansehen" onclick="event.stopPropagation(); openImageZoom('${escapeHtml(resolvedImg).replace(/'/g, "\\'")}', '${escapeHtml(item.name).replace(/'/g, "\\'")}');">
               <img class="item-thumb-round${isProductThumb ? ' item-thumb-product' : ''}" src="${escapeHtml(resolvedImg)}" alt="${escapeHtml(item.name)}" width="96" height="96" loading="lazy" decoding="async" />
             </div>`
          : ''
      }
      <div class="item-body">
        <div class="item-body-top">
          <div class="item-title-row">
            <h3 class="item-name">${escapeHtml(item.name)}</h3>
            ${badges.join('')}
          </div>
          ${item.description ? `<p class="item-desc">${escapeHtml(item.description)}</p>` : ''}
          ${item.note ? `<p class="item-note">${escapeHtml(item.note)}</p>` : ''}
        </div>
        <div class="item-bottom-row">
          <div class="item-price-meta">
            ${
              effDisc > 0
                ? `<span class="item-price-old">${fmtPrice(minPrice)}</span><span class="item-price-discount">${hasMulti ? 'ab ' : ''}${fmtPrice(discountedMinPrice)}</span>`
                : `<span class="item-price-orange">${hasMulti ? 'ab ' : ''}${fmtPrice(minPrice)}</span>`
            }
            ${hasMulti ? `<span class="item-sizes-count">· ${variants.length} ${sizeUnitLabel}</span>` : ''}
          </div>
          <button type="button" class="item-add-circle" title="Hinzufügen" aria-label="Hinzufügen" onclick="event.stopPropagation(); openItemModal(${item.id}, ${cat.id});">+</button>
        </div>
      </div>
    </article>
  `;
}

function parseEffectiveOptionGroupString(raw) {
  const legacy = { pizza: 'pizza_extras', dip_included: 'dip_choice', dressing: 'dressing_choice' };
  return String(raw || '').split(',').map((s) => s.trim()).filter(Boolean).map((s) => legacy[s] || s);
}

function getEffectiveOptionGroups(cat, item) {
  const itemRaw = item && item.option_group != null ? String(item.option_group).trim() : '';
  const catRaw = cat && cat.option_group != null ? String(cat.option_group).trim() : '';
  const catTokens = parseEffectiveOptionGroupString(catRaw).filter((s) => s !== 'none');
  const categoryGroups = new Set(catRaw && catRaw !== 'none' ? catTokens : []);
  const slug = String((cat && cat.slug) || '').toLowerCase();
  if (cat && !catRaw && (slug === 'baguette' || /baguette/i.test(cat.name || ''))) {
    categoryGroups.add('bread_choice'); categoryGroups.add('dip_choice'); categoryGroups.add('pizza_extras');
  }
  if (cat && !catRaw && ['pizza-klassiker','pizza-zusammenstellen','pizza-calzone','pizza-calzone-zusammenstellen'].includes(slug)) categoryGroups.add('pizza_extras');
  const pizzaCanHaveCrust = Boolean(cat && slug.startsWith('pizza-') && !/calzone|br[oö]tchen/.test(slug));
  if (catTokens.includes('cheese_crust')) categoryGroups.add('cheese_crust');
  else if (catTokens.includes('cheese_crust_off')) categoryGroups.delete('cheese_crust');
  else if (pizzaCanHaveCrust && catRaw !== 'none') categoryGroups.add('cheese_crust'); // legacy default

  if (!itemRaw) return categoryGroups;
  const itemTokens = parseEffectiveOptionGroupString(itemRaw).filter((s) => s !== 'none');
  const groups = new Set(itemRaw === 'none' ? [] : itemTokens);
  // Cheese crust is a distinct optional field: a dish inherits the category setting unless explicitly switched off.
  if (itemTokens.includes('cheese_crust')) groups.add('cheese_crust');
  else if (itemTokens.includes('cheese_crust_off')) groups.delete('cheese_crust');
  else if (itemRaw !== 'none' && categoryGroups.has('cheese_crust')) groups.add('cheese_crust');
  return groups;
}

function parseOptionExtraIds(raw) {
  const value = String(raw == null ? '' : raw).trim();
  if (!value) return null;
  if (value.toLowerCase() === 'none') return new Set();
  return new Set(value.split(',').map((id) => Number(id.trim())).filter((id) => Number.isFinite(id) && id > 0));
}

function getEffectiveOptionExtraIds(cat, item) {
  const itemIds = item && parseOptionExtraIds(item.option_extra_ids);
  if (itemIds) return itemIds;
  const categoryIds = cat && parseOptionExtraIds(cat.option_extra_ids);
  return categoryIds;
}

function getOptionExtras(groupKey, cat = state.activeCategory, item = state.activeItem) {
  const list = (state.extras && state.extras[groupKey]) || [];
  const ids = getEffectiveOptionExtraIds(cat, item);
  const assigned = ids ? list.filter((extra) => ids.has(Number(extra.id))) : list;
  return groupKey === 'pizza_extras' ? assigned.filter((extra) => !/käserand/i.test(extra.name || '')) : assigned;
}

function categoryNeedsBreadChoice(cat, item = null) {
  return getEffectiveOptionGroups(cat, item || state.activeItem).has('bread_choice');
}

function categorySupportsPizzaExtras(cat, item = null) {
  return getEffectiveOptionGroups(cat, item || state.activeItem).has('pizza_extras');
}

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

// ============================================================
// ITEM CONFIGURATOR MODAL
// ============================================================
function isPizzaSizeWizardItem(category, item) {
  return Boolean(category && item && item.variants && item.variants.length > 1 && ['pizza-klassiker','pizza-zusammenstellen','pizza-calzone','pizza-calzone-zusammenstellen'].includes(String(category.slug || '').toLowerCase()));
}

function isBaguetteBreadWizardItem(category, item) {
  const groups = getEffectiveOptionGroups(category, item);
  const isBaguette = String((category && category.slug) || '').toLowerCase() === 'baguette' || /baguette/i.test(String((category && category.name) || ''));
  return Boolean(isBaguette && groups.has('bread_choice') && getOptionExtras('bread_choice', category, item).length > 1);
}

function openItemModal(itemId, catId, preselectedVariantId = null) {
  state.editingCartIndex = null;
  const cat = state.categories.find((c) => c.id === catId);
  if (!cat) return;
  const item = (cat.items || []).find((i) => i.id === itemId);
  if (!item) return;

  state.activeItem = item;
  state.activeCategory = cat;
  const matchedVariant =
    preselectedVariantId != null && item.variants
      ? item.variants.find((v) => Number(v.id) === Number(preselectedVariantId))
      : null;
  state.modalBreadChoiceId = null;
  state.modalWizardKind = isPizzaSizeWizardItem(cat, item) ? 'pizza' : (isBaguetteBreadWizardItem(cat, item) ? 'bread' : '');
  state.modalWizardEnabled = Boolean(state.modalWizardKind);
  state.modalWizardStep = state.modalWizardKind === 'pizza' && matchedVariant ? 2 : state.modalWizardEnabled ? 1 : 2;
  state.modalWizardScrollToIngredients = false;
  state.modalVariantId = matchedVariant
    ? matchedVariant.id
    : state.modalWizardKind === 'pizza'
    ? null
    : item.variants && item.variants[0]
    ? item.variants[0].id
    : null;
  state.modalSelectedExtraIds = new Set();
  state.modalIncludedChoiceId = null;
  state.modalExtrasSearch = '';
  state.modalQty = 1;
  state.modalNote = '';
  const itemModalBody = document.getElementById('modalItemBody');
  if (itemModalBody) itemModalBody.scrollTop = 0;

  const optGroups = getEffectiveOptionGroups(cat, item);
  const includedDips = getOptionExtras('dip_choice', cat, item);
  const includedDressings = getOptionExtras('dressing_choice', cat, item);
  if (optGroups.has('dip_choice') && includedDips.length) {
    state.modalIncludedChoiceId = includedDips[0].id;
  } else if (optGroups.has('dressing_choice') && includedDressings.length) {
    state.modalIncludedChoiceId = includedDressings[0].id;
  }

  document.getElementById('modalItemName').textContent = item.name;
  document.getElementById('modalItemDesc').textContent = [item.description, item.note].filter(Boolean).join(' · ');
  const modalThumb = document.getElementById('modalItemThumb');
  const modalThumbRing = document.getElementById('modalThumbRing');
  if (modalThumb) {
    if (item.image_url) {
      modalThumb.src = withMediaVer(item.image_url);
      modalThumb.alt = item.name;
      const isDrink =
        cat.slug === 'softdrinks' ||
        cat.slug === 'biere' ||
        cat.slug === 'ben-jerrys-eis' ||
        String(item.image_url).includes('/images/drinks/');
      modalThumb.className = `modal-item-thumb${isDrink ? ' item-thumb-product' : ''}`;
      if (modalThumbRing) modalThumbRing.style.display = 'flex';
      else modalThumb.style.display = 'block';
    } else {
      if (modalThumbRing) modalThumbRing.style.display = 'none';
      modalThumb.src = '';
    }
  }
  document.getElementById('modalQty').textContent = '1';

  renderItemModalBody();
  setMobileBgScrollLock('item', true);
  const mobileNav = document.getElementById('customerMobileNav');
  if (mobileNav) mobileNav.classList.add('item-modal-open');
  document.getElementById('itemModalBackdrop').classList.add('open');
}

function getSelectedVariant() {
  if (!state.activeItem || !state.activeItem.variants) return null;
  return state.activeItem.variants.find((v) => v.id === state.modalVariantId) || state.activeItem.variants[0] || null;
}

function isPizzaCategoryForCheeseCrust(category, item = state.activeItem) {
  return getEffectiveOptionGroups(category, item).has('cheese_crust');
}

function getPizzaCheeseCrustExtra(category = state.activeCategory, item = state.activeItem) {
  if (!isPizzaCategoryForCheeseCrust(category, item)) return null;
  return (state.extras.pizza_extras || []).find((extra) => /käserand/i.test(extra.name || '')) || null;
}

function getScaledExtraPrice(extra, variant, category = state.activeCategory) {
  if (!extra) return 0;
  const standard = Math.max(0, Number(extra.price || 0));
  if (extra.group_key !== 'pizza_extras' || extra.price_mode !== 'sizes') return standard;
  const pizzaSizeCategories = new Set(['pizza-klassiker', 'pizza-zusammenstellen', 'pizza-calzone', 'pizza-calzone-zusammenstellen']);
  if (!pizzaSizeCategories.has(String((category && category.slug) || '').toLowerCase())) return standard;
  const match = String((variant && variant.label) || '').match(/(?:^|\D)(26|32|40)(?:\D|$)/);
  if (!match) return standard;
  const raw = extra[`price_${match[1]}`];
  if (raw === null || raw === undefined || String(raw).trim() === '') return standard;
  const sizePrice = Number(raw);
  return Number.isFinite(sizePrice) && sizePrice >= 0 ? sizePrice : standard;
}


function renderPizzaInlineSizeControl(item, category) {
  const discount = getEffectiveDiscount(item, category);
  return `<div class="pizza-wizard-progress"><span class="is-complete"><b>✓</b> Größe gewählt</span><i></i><span class="is-current"><b>2</b> Zutaten &amp; Extras</span></div><section class="pizza-wizard-size-step pizza-wizard-size-step-inline"><div class="pizza-wizard-intro"><span class="pizza-wizard-kicker">PIZZAGRÖSSE</span><h4>Größe</h4></div><div class="pizza-size-choice-grid">${(item.variants || []).map((v) => {
    const original = Number(v.price);
    const discounted = applyItemDiscount(original, discount);
    const selected = Number(v.id) === Number(state.modalVariantId);
    return `<button type="button" class="pizza-size-choice${selected ? ' selected' : ''}" aria-pressed="${selected ? 'true' : 'false'}" onclick="selectPizzaSizeInIngredients(${Number(v.id)})"><span class="pizza-size-choice-check">${selected ? '✓' : ''}</span><span class="pizza-size-choice-name">${escapeHtml(v.label)}</span><span class="pizza-size-choice-price">${discount > 0 ? `<s>${fmtPrice(original)}</s><b>${fmtPrice(discounted)}</b>` : `<b>${fmtPrice(original)}</b>`}</span><span class="pizza-size-choice-hint">${selected ? 'Ausgewählt' : 'Tippen zum Auswählen'}</span></button>`;
  }).join('')}</div></section>`;
}

function renderBaguetteInlineBreadControl(item, category) {
  const choices = getOptionExtras('bread_choice', category, item);
  return `<div class="pizza-wizard-progress"><span class="is-complete"><b>✓</b> Brot gewählt</span><i></i><span class="is-current"><b>2</b> Zutaten &amp; Extras</span></div><section class="pizza-wizard-size-step bread-wizard-step-inline"><div class="pizza-wizard-intro"><span class="pizza-wizard-kicker">BAGUETTE</span><h4>Brotwahl</h4></div><div class="bread-wizard-choice-list">${choices.map((choice) => {
    const selected = Number(choice.id) === Number(state.modalBreadChoiceId);
    const label = /vollkorn/i.test(choice.name) ? 'Vollkorn' : /weizen/i.test(choice.name) ? 'Weizen' : choice.name;
    const sub = Number(choice.price) > 0 ? `+${fmtPrice(choice.price)}` : 'Inklusive';
    return `<button type="button" class="bread-choice-card ${selected ? 'selected' : ''}" aria-pressed="${selected ? 'true' : 'false'}" onclick="selectBreadChoiceInIngredients(${Number(choice.id)})"><span class="bread-card-title">${escapeHtml(label)}</span><span class="bread-card-sub">${escapeHtml(sub)}</span><span class="bread-wizard-check">${selected ? '✓' : '›'}</span></button>`;
  }).join('')}</div></section>`;
}

function sortIngredientOptionsAlphabetically(options) {
  return (options || []).slice().sort((a, b) =>
    String(a.name || '').localeCompare(String(b.name || ''), 'de', { sensitivity: 'base', numeric: true }) || Number(a.id) - Number(b.id)
  );
}

function scrollItemModalToIngredients(body) {
  if (!body) return;
  const baguetteDipTarget = state.modalWizardKind === 'bread' ? document.getElementById('modalBaguetteDipSection') : null;
  const pizzaCheeseCrustTarget = state.modalWizardKind === 'pizza' ? document.getElementById('modalCheeseCrustSection') : null;
  const target = baguetteDipTarget || pizzaCheeseCrustTarget || document.getElementById('modalExtrasSection') || body.querySelector('.extras-grid') || body.querySelector('.option-group-title');
  if (!target) return;
  const bodyTop = body.getBoundingClientRect().top;
  const targetTop = target.getBoundingClientRect().top;
  body.scrollTop = Math.max(0, body.scrollTop + targetTop - bodyTop - 10);
}

function renderItemModalBody() {
  const item = state.activeItem;
  const cat = state.activeCategory;
  const variant = getSelectedVariant();
  const body = document.getElementById('modalItemBody');
  const prevScrollTop = body ? body.scrollTop : 0;
  if (body) {
    body.classList.add('modal-ingredients-readable');
    body.classList.toggle('pizza-wizard-size-mode', Boolean(state.modalWizardEnabled && state.modalWizardStep === 1));
    body.classList.toggle('pizza-wizard-ingredients-mode', Boolean(state.modalWizardEnabled && state.modalWizardStep === 2));
  }
  let html = '';

  const optGroups = getEffectiveOptionGroups(cat, item);
  const breadChoices = getOptionExtras('bread_choice', cat, item);
  const includedDips = sortIngredientOptionsAlphabetically(getOptionExtras('dip_choice', cat, item));
  const includedDressings = sortIngredientOptionsAlphabetically(getOptionExtras('dressing_choice', cat, item));
  const pizzaExtras = sortIngredientOptionsAlphabetically(getOptionExtras('pizza_extras', cat, item));
  const extraDips = sortIngredientOptionsAlphabetically(getOptionExtras('dip_extra', cat, item));

  if (state.modalWizardEnabled && state.modalWizardStep === 1 && state.modalWizardKind === 'bread') {
    body.innerHTML = `
      <section class="pizza-wizard-size-step bread-wizard-step">
        <div class="pizza-wizard-progress"><span class="is-current"><b>1</b> Brot wählen</span><i></i><span><b>2</b> Zutaten</span></div>
        <div class="pizza-wizard-intro"><span class="pizza-wizard-kicker">DEIN BAGUETTE-ERLEBNIS</span><h4>Weizen oder Vollkorn?</h4><p>Wähle zuerst dein Baguette. Danach geht es automatisch weiter zu den Zutaten.</p></div>
        <div class="bread-wizard-choice-list">
          ${breadChoices.map((ex) => {
            const selected = Number(state.modalBreadChoiceId) === Number(ex.id);
            const label = /vollkorn/i.test(ex.name) ? 'Vollkorn' : /weizen/i.test(ex.name) ? 'Weizen' : ex.name;
            const sub = Number(ex.price) > 0 ? `+${fmtPrice(ex.price)}` : 'Inklusive';
            return `<button type="button" class="bread-choice-card ${selected ? 'selected' : ''}" aria-pressed="${selected ? 'true' : 'false'}" onclick="selectBreadChoice(${Number(ex.id)})"><span class="bread-card-title">${escapeHtml(label)}</span><span class="bread-card-sub">${escapeHtml(sub)}</span><span class="bread-wizard-check">${selected ? '✓' : '›'}</span></button>`;
          }).join('')}
        </div>
      </section>`;
    body.scrollTop = 0;
    updateModalAddBtn();
    return;
  }

  if (state.modalWizardEnabled && state.modalWizardStep === 1 && state.modalWizardKind === 'pizza') {
    const modalDisc = getEffectiveDiscount(item, cat);
    body.innerHTML = `
      <section class="pizza-wizard-size-step">
        <div class="pizza-wizard-progress"><span class="is-current"><b>1</b> Größe</span><i></i><span><b>2</b> Zutaten &amp; Extras</span></div>
        <div class="pizza-wizard-intro"><span class="pizza-wizard-kicker">DEIN PIZZA-ERLEBNIS</span><h4>Wähle zuerst deine Größe</h4><p>Nach deiner Auswahl geht es automatisch weiter zu Zutaten und Extras.</p></div>
        <div class="pizza-size-choice-grid">
          ${(item.variants || []).map((v) => {
            const original = Number(v.price);
            const discounted = applyItemDiscount(original, modalDisc);
            const selected = Number(v.id) === Number(state.modalVariantId);
            return `<button type="button" class="pizza-size-choice${selected ? ' selected' : ''}" onclick="selectModalVariant(${Number(v.id)})"><span class="pizza-size-choice-check">${selected ? '✓' : ''}</span><span class="pizza-size-choice-name">${escapeHtml(v.label)}</span><span class="pizza-size-choice-price">${modalDisc > 0 ? `<s>${fmtPrice(original)}</s><b>${fmtPrice(discounted)}</b>` : `<b>${fmtPrice(original)}</b>`}</span><span class="pizza-size-choice-hint">${selected ? 'Ausgewählt' : 'Tippen zum Auswählen'}</span></button>`;
          }).join('')}
        </div>
        <div class="pizza-wizard-note"><span>✦</span> Deine Größe kannst du im nächsten Schritt jederzeit ändern.</div>
      </section>`;
    body.scrollTop = 0;
    updateModalAddBtn();
    return;
  }

  if (state.modalWizardEnabled && state.modalWizardStep === 2) {
    html += state.modalWizardKind === 'bread'
      ? renderBaguetteInlineBreadControl(item, cat)
      : renderPizzaInlineSizeControl(item, cat);
  }

  // 1. BAGUETTE / BROT-AUSWAHL: Ask FIRST for Weizen or Vollkorn (Required Choice!)
  if (!(state.modalWizardEnabled && state.modalWizardKind === 'bread' && state.modalWizardStep === 2) && optGroups.has('bread_choice') && breadChoices && breadChoices.length) {
    const breadPicked = Boolean(state.modalBreadChoiceId);
    html += `
      <div class="bread-choice-box${breadPicked ? ' is-chosen' : ' needs-pick'}" id="modalBreadSection">
        <div class="option-group-title" style="margin-top: 0;">
          1. Brot wählen (Weizen oder Vollkorn)
          <span class="req-pill">${breadPicked ? 'Gewählt ✓' : 'Pflichtauswahl'}</span>
        </div>
        <div class="bread-choice-grid">
          ${breadChoices
            .map((ex) => {
              const isSel = state.modalBreadChoiceId === ex.id;
              const shortLabel = /vollkorn/i.test(ex.name) ? 'Vollkorn' : /weizen/i.test(ex.name) ? 'Weizen' : ex.name;
              const subTxt = Number(ex.price) > 0 ? `${ex.name} · +${fmtPrice(ex.price)}` : `${ex.name} · Inkl.`;
              return `
                <button type="button" class="bread-choice-card ${isSel ? 'selected' : ''}" onclick="selectBreadChoice(${ex.id})">
                  <span class="bread-card-title">${escapeHtml(shortLabel)}</span>
                  <span class="bread-card-sub">${escapeHtml(subTxt)}</span>
                </button>
              `;
            })
            .join('')}
        </div>
      </div>
    `;
  }

  // 2. Größe / Auswahl (shown prominently for multi-size or non-baguette items)
  const modalDisc = getEffectiveDiscount(item, cat);
  if ((!state.modalWizardEnabled || state.modalWizardStep !== 2) && item.variants && item.variants.length > 0 && (!optGroups.has('bread_choice') || item.variants.length > 1)) {
    html += `
      <div class="option-group-title">Größe / Auswahl <span>${modalDisc > 0 ? `inkl. -${modalDisc}% Rabatt` : 'Pflichtauswahl'}</span></div>
      <div class="variant-grid">
        ${item.variants
          .map((v) => {
            const pOrig = Number(v.price);
            const pDisc = applyItemDiscount(pOrig, modalDisc);
            return `
          <div class="variant-option ${v.id === state.modalVariantId ? 'selected' : ''}" onclick="selectModalVariant(${v.id})">
            <strong>${escapeHtml(v.label)}</strong>
            <span>${
              modalDisc > 0
                ? `<s style="color:#94a3b8;font-weight:400;margin-right:4px;font-size:11.5px;">${fmtPrice(pOrig)}</s><b style="color:#16a34a;">${fmtPrice(pDisc)}</b>`
                : fmtPrice(pOrig)
            }</span>
          </div>
        `;
          })
          .join('')}
      </div>
    `;
  }

  // Käserand ist eine eigene, größenabhängige Pizzawahl – getrennt von den Belägen.
  const cheeseCrust = isPizzaCategoryForCheeseCrust(cat) ? getPizzaCheeseCrustExtra() : null;
  if (cheeseCrust) {
    const selected = state.modalSelectedExtraIds.has(cheeseCrust.id);
    html += `
      <label id="modalCheeseCrustSection" class="pizza-cheese-crust-option ${selected ? 'selected' : ''}" for="modalCheeseCrustChoice">
        <input id="modalCheeseCrustChoice" type="checkbox" ${selected ? 'checked' : ''} onchange="togglePizzaCheeseCrust(${Number(cheeseCrust.id)},this.checked,this)" />
        <span class="pizza-cheese-crust-copy"><strong>Käserand</strong><small>Optional wählen · Preis passend zur Pizzagröße</small></span>
        <span class="pizza-cheese-crust-price">+${fmtPrice(getScaledExtraPrice(cheeseCrust, variant))}</span>
      </label>
    `;
  }

  const hasBreadFirst = optGroups.has('bread_choice') && breadChoices && breadChoices.length > 0;

  // 2. Included Dip / Dressing (bei Baguette direkt nach der Brot-Frage!)
  if (optGroups.has('dip_choice') && includedDips && includedDips.length) {
    html += `
      <div id="modalBaguetteDipSection">
      <div class="option-group-title">${hasBreadFirst ? '2. ' : ''}1 x Dip nach Wahl inklusive <span>Pflichtauswahl</span></div>
      <div class="extras-grid">
        ${includedDips
          .map(
            (ex) => `
          <label class="extra-item ${state.modalIncludedChoiceId === ex.id ? 'selected' : ''}">
            <span><input type="radio" name="incChoice" ${state.modalIncludedChoiceId === ex.id ? 'checked' : ''} onchange="selectIncludedChoice(${ex.id})" />${escapeHtml(ex.name)}</span>
            <span class="extra-price">0,00 €</span>
          </label>
        `
          )
          .join('')}
      </div>
      </div>
    `;
  }

  if (optGroups.has('dressing_choice') && includedDressings && includedDressings.length) {
    html += `
      <div class="option-group-title">Dressing nach Wahl inklusive <span>Pflichtauswahl</span></div>
      <div class="extras-grid">
        ${includedDressings
          .map(
            (ex) => `
          <label class="extra-item ${state.modalIncludedChoiceId === ex.id ? 'selected' : ''}">
            <span><input type="radio" name="incChoice" ${state.modalIncludedChoiceId === ex.id ? 'checked' : ''} onchange="selectIncludedChoice(${ex.id})" />${escapeHtml(ex.name)}</span>
            <span class="extra-price">0,00 €</span>
          </label>
        `
          )
          .join('')}
      </div>
    `;
  }

  // 3. Extra Zutaten: alle zugewiesenen Flyer-Zutaten alphabetisch; Käserand bleibt als eigenes Feld.
  if (optGroups.has('pizza_extras') && pizzaExtras && pizzaExtras.length) {
    const isCustomBuild = /zusammenstellen|wunsch/i.test(`${cat.slug} ${item.name}`);
    const list = pizzaExtras.filter((ex) => !/käserand/i.test(ex.name || ''));
    const chosenCount = list.filter((ex) => state.modalSelectedExtraIds.has(ex.id)).length;
    const stepPrefix = hasBreadFirst ? (optGroups.has('dip_choice') ? '3. ' : '2. ') : '';
    const extrasTitle = isCustomBuild ? `${stepPrefix}Wunschbeläge & Saucen wählen` : `${stepPrefix}Saucen & Extrazutaten wählen`;
    const curQ = state.modalExtrasSearch || '';
    html += `
      <div id="modalExtrasSection">
        <div class="option-group-title">
          ${extrasTitle}
          <span id="modalExtrasChosenBadge">${chosenCount > 0 ? `${chosenCount} gewählt` : 'Optional'}</span>
        </div>
        <div class="modal-extras-search-wrap">
          <svg class="modal-extras-search-ico" viewBox="0 0 24 24" aria-hidden="true"><circle cx="11" cy="11" r="7.5" fill="none" stroke="currentColor" stroke-width="2"/><path d="M20 20l-3.8-3.8" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>
          <input
            type="search"
            id="modalExtrasSearchInput"
            class="modal-extras-search-input"
            placeholder="Zutat oder Sauce suchen (z. B. Hollandaise, Curry, BBQ, Käse)..."
            value="${escapeHtml(curQ)}"
            oninput="onModalExtrasSearch(this.value)"
            autocomplete="off"
          />
          <button type="button" id="modalExtrasSearchClear" class="modal-extras-search-clear" style="display:${curQ ? 'flex' : 'none'};" onclick="clearModalExtrasSearch()" aria-label="Suche löschen">×</button>
        </div>
        <div id="modalExtrasListInner">
          ${buildModalExtrasInnerHtml(list, variant, curQ)}
        </div>
      </div>
    `;
  }

  // 4. Zusätzliche Dips (nach den Zutaten)
  if ((optGroups.has('dip_extra') || optGroups.has('dip_choice')) && extraDips && extraDips.length) {
    html += `
      <div class="option-group-title">Zusätzliche Dips <span>Optional</span></div>
      <div class="extras-grid">
        ${extraDips
          .map((ex) => {
            const checked = state.modalSelectedExtraIds.has(ex.id);
            return `
              <label class="extra-item ${checked ? 'selected' : ''}">
                <span><input type="checkbox" ${checked ? 'checked' : ''} onchange="toggleModalExtra(${ex.id})" />${escapeHtml(ex.name)}</span>
                <span class="extra-price">+${fmtPrice(ex.price)}</span>
              </label>
            `;
          })
          .join('')}
      </div>
    `;
  }

  html += `
    <div class="option-group-title">Anmerkung <span>Optional</span></div>
    <div class="form-field">
      <input type="text" id="modalNoteInput" placeholder="Anmerkung" value="${escapeHtml(state.modalNote)}" oninput="state.modalNote = this.value" />
    </div>
  `;

  body.innerHTML = html;
  body.scrollTop = prevScrollTop;
  if (state.modalWizardScrollToIngredients) {
    state.modalWizardScrollToIngredients = false;
    scrollItemModalToIngredients(body);
  }
  updateModalAddBtn();
}

function selectBreadChoiceInIngredients(extraId) {
  if (!state.modalWizardEnabled || state.modalWizardStep !== 2 || state.modalWizardKind !== 'bread') return;
  state.modalBreadChoiceId = Number(extraId);
  renderItemModalBody();
}

function selectPizzaSizeInIngredients(variantId) {
  if (!state.modalWizardEnabled || state.modalWizardStep !== 2) return;
  state.modalVariantId = Number(variantId);
  renderItemModalBody();
}

function handleItemModalPrimaryAction() {
  if (state.modalWizardEnabled && state.modalWizardStep === 1) {
    if (!state.modalVariantId) {
      showToast('Bitte zuerst eine Pizzagröße auswählen.');
      return;
    }
    state.modalWizardStep = 2;
    const body = document.getElementById('modalItemBody');
    if (body) body.scrollTop = 0;
    renderItemModalBody();
    return;
  }
  confirmAddToCart();
}

function buildModalExtrasInnerHtml(list, variant, queryStr = '') {
  const q = String(queryStr || '').trim().toLowerCase();
  const filtered = q
    ? list.filter((ex) => String(ex.name || '').toLowerCase().includes(q))
    : list;

  if (!filtered.length) {
    return `<div class="modal-extras-empty">Keine Zutat für „${escapeHtml(queryStr)}“ gefunden.</div>`;
  }

  const sorted = filtered.slice().sort((a, b) =>
    String(a.name || '').localeCompare(String(b.name || ''), 'de', { sensitivity: 'base', numeric: true }) || Number(a.id) - Number(b.id)
  );

  return `
    <div class="extras-grid">
      ${sorted.map((ex) => {
        const price = getScaledExtraPrice(ex, variant, state.activeCategory);
        const checked = state.modalSelectedExtraIds.has(ex.id);
        return `<label class="extra-item ${checked ? 'selected' : ''}"><span><input type="checkbox" ${checked ? 'checked' : ''} onchange="toggleModalExtra(${ex.id})" />${escapeHtml(ex.name)}</span><span class="extra-price">+${fmtPrice(price)}</span></label>`;
      }).join('')}
    </div>
  `;
}

function refreshModalExtrasListOnly() {
  const inner = document.getElementById('modalExtrasListInner');
  if (!inner || !state.activeItem || !state.activeCategory) return;
  const variant = getSelectedVariant();
  const list = getOptionExtras('pizza_extras', state.activeCategory, state.activeItem);
  inner.innerHTML = buildModalExtrasInnerHtml(list, variant, state.modalExtrasSearch || '');
  const badge = document.getElementById('modalExtrasChosenBadge');
  if (badge) {
    const chosenCount = list.filter((ex) => state.modalSelectedExtraIds.has(ex.id)).length;
    badge.textContent = chosenCount > 0 ? `${chosenCount} gewählt` : 'Optional';
  }
}

function onModalExtrasSearch(val) {
  state.modalExtrasSearch = String(val || '');
  const clr = document.getElementById('modalExtrasSearchClear');
  if (clr) clr.style.display = state.modalExtrasSearch ? 'flex' : 'none';
  refreshModalExtrasListOnly();
}

function clearModalExtrasSearch() {
  state.modalExtrasSearch = '';
  const inp = document.getElementById('modalExtrasSearchInput');
  if (inp) {
    inp.value = '';
    inp.focus();
  }
  const clr = document.getElementById('modalExtrasSearchClear');
  if (clr) clr.style.display = 'none';
  refreshModalExtrasListOnly();
}

function selectBreadChoice(extraId) {
  state.modalBreadChoiceId = extraId;
  if (state.modalWizardEnabled && state.modalWizardKind === 'bread' && state.modalWizardStep === 1) {
    state.modalWizardStep = 2;
    state.modalWizardScrollToIngredients = true;
    const body = document.getElementById('modalItemBody');
    if (body) body.scrollTop = 0;
  }
  renderItemModalBody();
}

function selectModalVariant(variantId) {
  state.modalVariantId = variantId;
  if (state.modalWizardEnabled && state.modalWizardStep === 1) {
    state.modalWizardStep = 2;
    state.modalWizardScrollToIngredients = true;
    const body = document.getElementById('modalItemBody');
    if (body) body.scrollTop = 0;
  }
  renderItemModalBody();
}

function selectIncludedChoice(extraId) {
  state.modalIncludedChoiceId = extraId;
  renderItemModalBody();
}

function toggleModalExtra(extraId) {
  if (state.modalSelectedExtraIds.has(extraId)) {
    state.modalSelectedExtraIds.delete(extraId);
  } else {
    state.modalSelectedExtraIds.add(extraId);
  }
  const isPizzaExtra = getOptionExtras('pizza_extras', state.activeCategory, state.activeItem).some((e) => Number(e.id) === Number(extraId));
  if (isPizzaExtra && document.getElementById('modalExtrasListInner')) {
    refreshModalExtrasListOnly();
    updateModalAddBtn();
  } else {
    renderItemModalBody();
  }
}

function togglePizzaCheeseCrust(extraId, checked, input) {
  const id = Number(extraId);
  if (checked) state.modalSelectedExtraIds.add(id);
  else state.modalSelectedExtraIds.delete(id);
  const card = input && input.closest('.pizza-cheese-crust-option');
  if (card) card.classList.toggle('selected', checked);
  updateModalAddBtn();
}

function changeModalQty(delta) {
  state.modalQty = Math.max(1, Math.min(25, state.modalQty + delta));
  document.getElementById('modalQty').textContent = String(state.modalQty);
  updateModalAddBtn();
}

function getAllExtrasFlat() {
  const groups = Object.keys(state.extras || {}).flatMap((groupKey) => getOptionExtras(groupKey, state.activeCategory, state.activeItem));
  const crust = getPizzaCheeseCrustExtra(state.activeCategory, state.activeItem);
  if (crust) groups.push(crust);
  return groups;
}

function computeModalUnitPrice() {
  const variant = getSelectedVariant();
  const effDisc = getEffectiveDiscount(state.activeItem, state.activeCategory);
  let sum = variant ? applyItemDiscount(Number(variant.price), effDisc) : 0;
  const allExtras = getAllExtrasFlat();
  if (state.modalBreadChoiceId) {
    const bread = allExtras.find((e) => e.id === state.modalBreadChoiceId);
    if (bread && Number(bread.price) > 0) sum += Number(bread.price);
  }
  for (const id of state.modalSelectedExtraIds) {
    const ex = allExtras.find((e) => e.id === id);
    if (ex) sum += getScaledExtraPrice(ex, variant);
  }
  return sum;
}

function updateModalAddBtn() {
  const btn = document.getElementById('modalAddBtn');
  if (!btn) return;
  const qtyControl = btn.parentElement && btn.parentElement.querySelector('.qty-control');
  if (state.modalWizardEnabled && state.modalWizardStep === 1) {
    if (qtyControl) qtyControl.style.display = 'none';
    btn.disabled = true;
    btn.textContent = state.modalWizardKind === 'bread' ? 'Bitte Weizen oder Vollkorn wählen' : 'Bitte Größe auswählen';
    btn.classList.add('pizza-wizard-next-button');
    return;
  }
  if (qtyControl) qtyControl.style.display = '';
  btn.disabled = false;
  btn.classList.remove('pizza-wizard-next-button');
  const total = computeModalUnitPrice() * state.modalQty;
  const isEdit = Number.isInteger(state.editingCartIndex) && state.editingCartIndex >= 0;
  btn.textContent = isEdit
    ? `Änderungen speichern · ${fmtPrice(total)}`
    : `In den Warenkorb · ${fmtPrice(total)}`;
}

function editCartItem(idx) {
  const ci = state.cart[idx];
  if (!ci) return;
  if (ci.offer_id) { openOfferBuilder(ci.offer_id, idx); return; }
  let foundCat = null;
  let foundItem = null;
  for (const cat of state.categories || []) {
    const hit = (cat.items || []).find((i) => Number(i.id) === Number(ci.item_id));
    if (hit) {
      foundCat = cat;
      foundItem = hit;
      break;
    }
  }
  if (!foundCat || !foundItem) {
    showToast('Dieses Gericht kann gerade nicht bearbeitet werden.');
    return;
  }

  toggleMobileCart(false);
  openItemModal(foundItem.id, foundCat.id, ci.variant_id);
  state.editingCartIndex = idx;
  state.modalQty = Math.max(1, Number(ci.quantity || 1));
  state.modalNote = String(ci.item_note || '');
  state.modalSelectedExtraIds = new Set();
  state.modalBreadChoiceId = null;

  const breadIds = new Set(getOptionExtras('bread_choice', foundCat, foundItem).map((e) => Number(e.id)));
  const dipIds = new Set(getOptionExtras('dip_choice', foundCat, foundItem).map((e) => Number(e.id)));
  const dressIds = new Set(getOptionExtras('dressing_choice', foundCat, foundItem).map((e) => Number(e.id)));

  let assignedInc = false;
  const allowedExtraIds = new Set(getAllExtrasFlat().map((extra) => Number(extra.id)));
  for (const rawId of ci.extra_ids || []) {
    const eid = Number(rawId);
    if (!allowedExtraIds.has(eid)) continue;
    if (breadIds.has(eid)) {
      state.modalBreadChoiceId = eid;
    } else if (!assignedInc && (dipIds.has(eid) || dressIds.has(eid))) {
      state.modalIncludedChoiceId = eid;
      assignedInc = true;
    } else {
      state.modalSelectedExtraIds.add(eid);
    }
  }

  if (state.modalWizardKind === 'bread' && state.modalBreadChoiceId) state.modalWizardStep = 2;
  document.getElementById('modalQty').textContent = String(state.modalQty);
  renderItemModalBody();
}

function updateCartItemNote(idx, rawVal) {
  const ci = state.cart[idx];
  if (!ci) return;
  const note = String(rawVal || '').slice(0, 140);
  ci.item_note = note;
  const idsPart = (ci.extra_ids || []).slice().sort().join(',');
  ci.signature = `${ci.item_id}|${ci.variant_id}|${idsPart}|${note.trim()}`;
  saveCart();
}

function confirmAddToCart() {
  if (state.modalWizardEnabled && state.modalWizardStep === 1) {
    showToast(state.modalWizardKind === 'bread' ? 'Bitte zuerst Weizen oder Vollkorn auswählen.' : 'Bitte zuerst eine Pizzagröße auswählen.');
    return;
  }
  const item = state.activeItem;
  const cat = state.activeCategory;
  const variant = getSelectedVariant();
  if (!item || !variant) return;

  // Enforce Weizen / Vollkorn choice first for Baguettes
  if (categoryNeedsBreadChoice(cat) && getOptionExtras('bread_choice', cat, item).length && !state.modalBreadChoiceId) {
    showToast('Bitte zuerst Weizen oder Vollkorn wählen!');
    const breadBox = document.getElementById('modalBreadSection');
    if (breadBox) {
      breadBox.scrollIntoView({ behavior: 'smooth', block: 'center' });
      breadBox.classList.remove('pulse-warn');
      void breadBox.offsetWidth;
      breadBox.classList.add('pulse-warn');
    }
    return;
  }

  const allExtras = getAllExtrasFlat();
  const chosenExtras = [];
  const chosenIds = [];

  if (state.modalBreadChoiceId) {
    const bread = allExtras.find((e) => e.id === state.modalBreadChoiceId);
    if (bread) {
      chosenIds.push(bread.id);
      chosenExtras.push({ id: bread.id, name: bread.name, price: Number(bread.price || 0) });
    }
  }

  if (state.modalIncludedChoiceId) {
    const inc = allExtras.find((e) => e.id === state.modalIncludedChoiceId);
    if (inc) {
      chosenIds.push(inc.id);
      chosenExtras.push({ id: inc.id, name: inc.name, price: 0 });
    }
  }

  for (const id of state.modalSelectedExtraIds) {
    const ex = allExtras.find((e) => e.id === id);
    if (ex) {
      const p = getScaledExtraPrice(ex, variant, state.activeCategory);
      chosenIds.push(ex.id);
      chosenExtras.push({ id: ex.id, name: ex.name, price: p });
    }
  }

  const unitTotal = Number(variant.price) + chosenExtras.reduce((a, b) => a + Number(b.price), 0);
  const note = (state.modalNote || '').trim();
  const signature = `${item.id}|${variant.id}|${chosenIds.slice().sort().join(',')}|${note}`;

  const updatedCartItem = {
    signature,
    item_id: item.id,
    item_name: item.name,
    variant_id: variant.id,
    variant_label: variant.label,
    base_price: Number(variant.price),
    unit_total: Number(unitTotal.toFixed(2)),
    extra_ids: chosenIds,
    extras: chosenExtras,
    item_note: note,
    quantity: state.modalQty,
  };

  if (Number.isInteger(state.editingCartIndex) && state.editingCartIndex >= 0 && state.cart[state.editingCartIndex]) {
    const editIdx = state.editingCartIndex;
    state.cart[editIdx] = updatedCartItem;
    state.editingCartIndex = null;
    saveCart();
    renderCart();
    closeModal('itemModalBackdrop');
    showToast(`${item.name} aktualisiert ✓`);
    return;
  }

  const existing = state.cart.find((c) => c.signature === signature);
  if (existing) {
    existing.quantity += state.modalQty;
  } else {
    state.cart.push(updatedCartItem);
  }

  saveCart();
  renderCart();
  const addedQty = state.modalQty || 1;
  const modalThumb = document.getElementById('modalItemThumb');
  const thumbRect = modalThumb && modalThumb.getClientRects().length ? modalThumb.getBoundingClientRect() : null;
  const imageUrl = item.image_url ? withMediaVer(item.image_url) : '';
  const imageStart = thumbRect ? { left: thumbRect.left, top: thumbRect.top, width: thumbRect.width, height: thumbRect.height } : null;
  closeModal('itemModalBackdrop');
  window.setTimeout(() => {
    if (imageUrl && imageStart && window.innerWidth <= 1040) flyAddedItemImageToCart(imageUrl, imageStart, addedQty);
    else animateCartAdd(addedQty);
  }, 240);
}

// ============================================================
// CART & ORDER MODE
// ============================================================
function flyAddedItemImageToCart(imageUrl, sourceRect, addedQty = 1) {
  const orb = document.getElementById('mobTabCartOrb');
  if (!orb || !sourceRect || !imageUrl) {
    animateCartAdd(addedQty);
    return;
  }
  const target = orb.getBoundingClientRect();
  if (!target.width || !target.height || !sourceRect.width || !sourceRect.height) {
    animateCartAdd(addedQty);
    return;
  }
  const image = document.createElement('img');
  image.src = imageUrl;
  image.alt = '';
  Object.assign(image.style, {
    position: 'fixed', left: `${sourceRect.left}px`, top: `${sourceRect.top}px`,
    width: `${sourceRect.width}px`, height: `${sourceRect.height}px`, objectFit: 'cover',
    borderRadius: '50%', zIndex: '100000', pointerEvents: 'none',
    boxShadow: '0 8px 24px rgba(0,0,0,.24)', willChange: 'transform, opacity',
  });
  document.body.appendChild(image);
  const dx = target.left + target.width / 2 - sourceRect.left - sourceRect.width / 2;
  const dy = target.top + target.height / 2 - sourceRect.top - sourceRect.height / 2;
  const controlX = dx * 0.52;
  const controlY = dy * 0.42 - 70;
  const startedAt = performance.now();
  const duration = 780;
  const requestFrame = window.requestAnimationFrame
    ? window.requestAnimationFrame.bind(window)
    : (callback) => window.setTimeout(() => callback(performance.now()), 16);
  const fly = (now) => {
    const t = Math.min(1, Math.max(0, (now - startedAt) / duration));
    const inv = 1 - t;
    const x = 2 * inv * t * controlX + t * t * dx;
    const y = 2 * inv * t * controlY + t * t * dy;
    const scale = 1 - 0.82 * t;
    image.style.transform = `translate3d(${x}px,${y}px,0) rotate(${360 * t}deg) scale(${scale})`;
    image.style.opacity = String(1 - 0.15 * t);
    if (t < 1) {
      requestFrame(fly);
      return;
    }
    image.remove();
    animateCartAdd(addedQty);
  };
  requestFrame(fly);
}

function animateCartAdd(addedQty = 1) {
  const orb = document.getElementById('mobTabCartOrb');
  if (!orb) return;
  orb.classList.remove('cart-add-pop');
  void orb.offsetWidth;
  orb.classList.add('cart-add-pop');
  orb.querySelectorAll('.cart-add-flame,.cart-inner-flame').forEach((node) => node.remove());
  // Thin, slow flames stay inside the circular cart button only.
  for (let index = 0; index < 7; index += 1) {
    const flame = document.createElement('span');
    flame.className = 'cart-inner-flame';
    flame.style.left = `${30 + index * 6.5}%`;
    flame.style.height = `${22 + (index % 3) * 2}px`;
    flame.style.animationDelay = `${index * 90}ms`;
    flame.setAttribute('aria-hidden', 'true');
    orb.appendChild(flame);
    flame.addEventListener('animationend', () => flame.remove(), { once: true });
  }
  const badge = document.getElementById('mobTabCartBadge');
  if (badge && badge.style.display !== 'none') {
    badge.classList.remove('cart-count-pop');
    void badge.offsetWidth;
    badge.classList.add('cart-count-pop');
    window.setTimeout(() => badge.classList.remove('cart-count-pop'), 550);
  }
  window.setTimeout(() => orb.classList.remove('cart-add-pop'), 620);
}

function setOrderMode(mode, askLocationIfEmpty = true) {
  const nextMode = mode === 'pickup' ? 'pickup' : 'delivery';
  state.orderMode = nextMode;
  saveCart();
  renderCart();
  if (nextMode === 'delivery' && askLocationIfEmpty && !hasSavedDeliveryAddress()) {
    openLocationAskModal();
  }
}

function updateCartItemQty(idx, delta) {
  if (!state.cart[idx]) return;
  state.cart[idx].quantity += delta;
  if (state.cart[idx].quantity <= 0) {
    state.cart.splice(idx, 1);
  }
  saveCart();
  renderCart();
}

function findMenuItemWithCategory(itemId) {
  const id = Number(itemId || 0);
  if (!id) return null;
  for (const cat of state.categories || []) {
    for (const it of cat.items || []) {
      if (Number(it.id) === id) {
        return { item: it, category: cat };
      }
    }
  }
  return null;
}

function getActiveCustomerReward() {
  if (state.customerProfile && Number(state.customerProfile.reward_vouchers || 0) > 0) {
    return {
      vouchers: Number(state.customerProfile.reward_vouchers || 0),
      reward: state.customerProfile.resolved_reward || null,
    };
  }
  if (state.phoneMatchedReward && state.phoneMatchedReward.has_reward && Number(state.phoneMatchedReward.reward_vouchers || 0) > 0) {
    return {
      vouchers: Number(state.phoneMatchedReward.reward_vouchers || 0),
      reward: state.phoneMatchedReward.resolved_reward || null,
    };
  }
  return null;
}

function computeCartStampReward(subtotalAfterModeDisc) {
  const active = getActiveCustomerReward();
  if (!active || !active.reward) {
    return { hasVoucher: false, applied: false, discount: 0, label: '', missingItem: false, reward: null };
  }
  const reward = active.reward;
  if (reward.type === 'free_item' && reward.item_id) {
    const match = state.cart.find((c) => Number(c.item_id) === Number(reward.item_id));
    if (match) {
      const disc = Number(Math.min(subtotalAfterModeDisc, Number(match.base_price || reward.default_price || 0)).toFixed(2));
      return { hasVoucher: true, applied: disc > 0, discount: disc, label: reward.label || `Gratis: ${match.item_name}`, missingItem: false, reward };
    }
    return { hasVoucher: true, applied: false, discount: 0, label: reward.label || `Gratis: ${reward.item_name}`, missingItem: true, reward };
  }
  if (reward.type === 'free_category' && reward.category_id) {
    const matches = state.cart.filter((c) => {
      const found = findMenuItemWithCategory(c.item_id);
      return found && Number(found.category.id) === Number(reward.category_id);
    });
    if (matches.length > 0) {
      matches.sort((a, b) => Number(a.base_price || 0) - Number(b.base_price || 0));
      const disc = Number(Math.min(subtotalAfterModeDisc, Number(matches[0].base_price || 0)).toFixed(2));
      return { hasVoucher: true, applied: disc > 0, discount: disc, label: `Gratis: ${matches[0].item_name}`, missingItem: false, reward };
    }
    return { hasVoucher: true, applied: false, discount: 0, label: reward.label || 'Gratis-Gericht', missingItem: true, reward };
  }
  const disc = Number(Math.min(subtotalAfterModeDisc, Number(reward.amount || 0)).toFixed(2));
  return { hasVoucher: true, applied: disc > 0, discount: disc, label: reward.label || 'Stempel-Prämie', missingItem: false, reward };
}

function addFreeRewardItemToCart() {
  const active = getActiveCustomerReward();
  if (!active || !active.reward) return;
  const r = active.reward;
  if (r.type === 'free_item' && r.item_id) {
    const found = findMenuItemWithCategory(r.item_id);
    if (!found) {
      showToast('Gratis-Artikel nicht in der Karte gefunden.');
      return;
    }
    const { item, category } = found;
    const variant = (item.variants && item.variants[0]) || null;
    if (!variant) return;
    const effDisc = getEffectiveDiscount(item, category);
    const unitPrice = applyItemDiscount(Number(variant.price), effDisc);
    const chosenExtras = [];
    const chosenIds = [];
    // Bei Baguette direkt Standard-Brotsorte (Weizenbrot) mitgeben, damit es 1-Klick-fertig ist
    const availableBreads = getOptionExtras('bread_choice', category, item);
    if (category.slug === 'baguette' && availableBreads.length) {
      const defBread = availableBreads[0];
      chosenExtras.push({ id: defBread.id, name: defBread.name, price: Number(defBread.price || 0) });
      chosenIds.push(defBread.id);
    }
    const signature = `${item.id}|${variant.id}|${chosenIds.slice().sort().join(',')}|`;
    const existing = state.cart.find((c) => c.signature === signature);
    if (existing) {
      existing.quantity += 1;
    } else {
      state.cart.push({
        signature,
        item_id: item.id,
        item_name: item.name,
        variant_id: variant.id,
        variant_label: variant.label,
        base_price: unitPrice,
        unit_total: unitPrice,
        extra_ids: chosenIds,
        extras: chosenExtras,
        item_note: '',
        quantity: 1,
      });
    }
    saveCart();
    renderCart();
    animateCartAdd();
    const zipEl = document.getElementById('custZip');
    const totalEl = document.getElementById('checkoutTotalDisplay');
    if (totalEl) {
      const { total } = getCartSummary(zipEl ? zipEl.value : '');
      totalEl.textContent = fmtPrice(total);
    }
    showToast(`🎁 ${item.name} hinzugefügt – wird automatisch abgezogen!`);
  } else if (r.type === 'free_category' && r.category_slug) {
    closeModal('customerModalBackdrop');
    closeModal('checkoutModalBackdrop');
    scrollToCategory(r.category_slug);
    showToast(`Wähle einfach ein Gratis-Gericht aus „${r.category_name || r.category_slug}“ – es wird automatisch abgezogen!`);
  }
}

function sanitizeCartAgainstMenu() {
  if (!Array.isArray(state.cart) || !state.cart.length || !Array.isArray(state.categories) || !state.categories.length) {
    return;
  }
  const extrasById = {};
  Object.values(state.extras || {}).forEach((arr) => {
    if (!Array.isArray(arr)) return;
    arr.forEach((ex) => {
      extrasById[Number(ex.id)] = ex;
    });
  });

  const clean = [];
  let changed = false;
  for (const ci of state.cart) {
    if (ci && ci.offer_id) {
      const offer = (state.offers || []).find((o) => Number(o.id) === Number(ci.offer_id));
      if (!offer) { changed = true; continue; }
      const qty = Math.max(1, Math.min(50, parseInt(ci.quantity, 10) || 1));
      const selections = Array.isArray(ci.selections) ? ci.selections.map((selection) => {
        const group = offer.config[Number(selection.group_index)];
        if (!group) return selection;
        const category = state.categories.find((c) => Number(c.id) === Number(group.category_id));
        if (!offerCategoryHasFixedPizzaSize(category)) return selection;
        const item = state.categories.flatMap((c) => c.items || []).find((it) => Number(it.id) === Number(selection.item_id));
        const fixedLabel = offerFixedPizzaSizeLabel(group, category);
        const fixedVariant = item && (item.variants || []).find((v) => String(v.label || '').trim() === fixedLabel);
        return fixedVariant ? { ...selection, variant_id: Number(fixedVariant.id) } : selection;
      }) : [];
      const offerLines = buildOfferSelectionLines(offer, selections);
      if (Number(ci.unit_total) !== Number(offer.price) || qty !== Number(ci.quantity) || JSON.stringify(ci.selections || []) !== JSON.stringify(selections) || JSON.stringify(ci.offer_selections || []) !== JSON.stringify(offerLines)) changed = true;
      clean.push({ ...ci, item_name: offer.name, variant_label: '', unit_total: Number(offer.price), base_price: Number(offer.price), quantity: qty, selections, offer_selections: offerLines, extras: offerLines });
      continue;
    }
    const found = findMenuItemWithCategory(ci && ci.item_id);
    if (!found) {
      changed = true;
      continue;
    }
    const { item, category } = found;
    const matchedVar =
      (item.variants || []).find((v) => Number(v.id) === Number(ci.variant_id)) ||
      (item.variants || []).find((v) => v.label === ci.variant_label) ||
      (item.variants && item.variants[0]);
    if (!matchedVar || Number(matchedVar.price) <= 0) {
      changed = true;
      continue;
    }
    const effDisc = getEffectiveDiscount(item, category);
    const realBase = applyItemDiscount(Number(matchedVar.price), effDisc);
    const reqIds = Array.isArray(ci.extra_ids) ? Array.from(new Set(ci.extra_ids.map(Number).filter(Boolean))) : [];
    const realExtras = [];
    let exSum = 0;
    for (const exId of reqIds) {
      const ex = extrasById[exId];
      if (!ex) continue;
      const p = getScaledExtraPrice(ex, matchedVar, category);
      exSum += p;
      realExtras.push({ id: ex.id, name: ex.name, price: p });
    }
    const realUnitTotal = Number((realBase + exSum).toFixed(2));
    const realQty = Math.max(1, Math.min(50, parseInt(ci.quantity, 10) || 1));
    if (
      Number(ci.unit_total) !== realUnitTotal ||
      Number(ci.base_price) !== realBase ||
      Number(ci.quantity) !== realQty
    ) {
      changed = true;
    }
    clean.push({
      signature:
        ci.signature ||
        `${item.id}|${matchedVar.id}|${realExtras.map((e) => e.id).sort().join(',')}|${String(ci.item_note || '').trim()}`,
      item_id: item.id,
      item_name: item.name,
      variant_id: matchedVar.id,
      variant_label: matchedVar.label,
      base_price: realBase,
      unit_total: realUnitTotal,
      extra_ids: realExtras.map((e) => e.id),
      extras: realExtras,
      item_note: String(ci.item_note || '').trim().slice(0, 200),
      quantity: realQty,
    });
  }
  if (changed) {
    state.cart = clean;
    saveCart();
  }
}

function getCartItemUnitTotal(it) {
  if (!it) return 0;
  const val = Number(it.unit_total);
  if (Number.isFinite(val) && val > 0) return val;
  const alt = Number(it.unit_price);
  if (Number.isFinite(alt) && alt > 0) return alt;
  const base = Number(it.base_price);
  if (Number.isFinite(base) && base > 0) return base;
  return 0;
}

function getCartSummary(overrideZip = '') {
  const subtotal = Number(
    state.cart.reduce((acc, it) => acc + getCartItemUnitTotal(it) * Number(it.quantity || 1), 0).toFixed(2)
  );
  const count = state.cart.reduce((acc, it) => acc + Number(it.quantity), 0);
  const zone = overrideZip
    ? state.deliveryZones.find((z) => z.zip_code === overrideZip) || getActiveSelectedZone()
    : getActiveSelectedZone();
  const deliveryFee =
    state.orderMode === 'delivery'
      ? Number(zone ? zone.delivery_fee : state.settings.delivery_fee || 1.0)
      : 0;
  const minOrder =
    state.orderMode === 'delivery'
      ? Number(zone ? zone.min_order : state.settings.min_order_delivery || 18.0)
      : 0;
  const { pickupPct, deliveryPct } = getModeDiscounts();
  const discountPercent = state.orderMode === 'pickup' ? pickupPct : deliveryPct;
  const discountAmount =
    discountPercent > 0 ? Number((subtotal * (discountPercent / 100)).toFixed(2)) : 0;
  const afterModeDisc = Number(Math.max(0, subtotal - discountAmount).toFixed(2));
  const stampReward = count > 0 ? computeCartStampReward(afterModeDisc) : computeCartStampReward(0);
  const stampRewardDiscount = count > 0 && stampReward.applied ? stampReward.discount : 0;
  const total = Number(
    Math.max(0, subtotal - discountAmount - stampRewardDiscount + (count > 0 ? deliveryFee : 0)).toFixed(2)
  );
  const minMet = state.orderMode === 'pickup' || subtotal >= minOrder;
  return {
    subtotal,
    count,
    deliveryFee,
    minOrder,
    discountPercent,
    discountAmount,
    stampReward,
    stampRewardDiscount,
    total,
    minMet,
    zone,
  };
}

function updateGiftsTabBadge(forceHidden = false) {
  const badge = document.getElementById('mobTabGiftsBadge');
  if (!badge) return;
  const portal = document.getElementById('customerModalBackdrop');
  if (forceHidden || (portal && portal.classList.contains('open') && _activePortalPage === 'gifts')) {
    badge.style.display = 'none';
    return;
  }
  const vouchers = Number((state.customerProfile && state.customerProfile.reward_vouchers) ?? (state.customerStats && state.customerStats.reward_vouchers) ?? 0);
  const resolvedReward = (state.customerStats && state.customerStats.resolved_reward) || (state.customerProfile && state.customerProfile.resolved_reward) || null;
  const hasFreeGift = vouchers > 0 || Boolean(resolvedReward && resolvedReward.has_reward);
  const hasPublishedOffer = (state.offers || []).some((offer) => offer && offer.active !== false);
  const hasActiveDiscount = (state.categories || []).some((category) =>
    Number(category.effective_discount_percent ?? category.discount_percent ?? 0) > 0 || (category.items || []).some((item) => getEffectiveDiscount(item, category) > 0)
  );
  if (hasFreeGift) {
    badge.textContent = String(Math.max(1, vouchers));
    badge.style.display = 'inline-flex';
  } else if (hasPublishedOffer || hasActiveDiscount) {
    badge.textContent = '%';
    badge.style.display = 'inline-flex';
  } else {
    badge.textContent = '';
    badge.style.display = 'none';
  }
}

function renderCart() {
  const {
    subtotal,
    count,
    deliveryFee,
    minOrder,
    discountPercent,
    discountAmount,
    stampReward,
    stampRewardDiscount,
    total,
    minMet,
  } = getCartSummary();
  const { pickupPct, deliveryPct } = getModeDiscounts();

  document.getElementById('modeDeliveryBtn').classList.toggle('active', state.orderMode === 'delivery');
  document.getElementById('modePickupBtn').classList.toggle('active', state.orderMode === 'pickup');
  const deliveryTimeCard = document.getElementById('deliveryTimeCard');
  const pickupTimeCard = document.getElementById('pickupTimeCard');
  if (deliveryTimeCard) deliveryTimeCard.style.display = state.orderMode === 'delivery' ? 'flex' : 'none';
  if (pickupTimeCard) pickupTimeCard.style.display = state.orderMode === 'pickup' ? 'flex' : 'none';
  const modeSelectionCard = document.getElementById('modeSelectionCard');
  if (modeSelectionCard) modeSelectionCard.classList.toggle('is-pickup', state.orderMode === 'pickup');
  const deliveryInfo = document.getElementById('heroDeliveryInfo');
  const pickupInfo = document.getElementById('heroPickupInfo');
  if (deliveryInfo) deliveryInfo.textContent = `ca. ${Number((state.settings || {}).estimated_delivery_min || 40)} Min.`;
  if (pickupInfo) pickupInfo.textContent = `ca. ${Number((state.settings || {}).estimated_pickup_min || 20)} Min.`;
  document.getElementById('cartCountBadge').textContent = String(count);
  updateGiftsTabBadge();

  const hintEl = document.getElementById('modeSwitchHint');
  if (hintEl) {
    if (state.orderMode === 'pickup') {
      if (pickupPct > 0) {
        hintEl.style.display = 'inline-flex';
        hintEl.innerHTML = `<span class="hint-long">${fmtPercent(pickupPct)} % Abholrabatt</span><span class="hint-short">${fmtPercent(pickupPct)} % Abholrabatt</span>`;
        hintEl.className = 'mode-switch-hint active-discount pickup-selected';
      } else {
        hintEl.style.display = 'inline-flex';
        hintEl.innerHTML = `<span class="hint-long">Selbstabholung · 0,00 € Lieferkosten</span><span class="hint-short">0,00 € Lieferung</span>`;
        hintEl.className = 'mode-switch-hint';
      }
    } else {
      if (pickupPct > 0) {
        hintEl.style.display = 'inline-flex';
        hintEl.innerHTML = `<span class="hint-long">${fmtPercent(pickupPct)} % Abholrabatt</span><span class="hint-short">${fmtPercent(pickupPct)} % Abholrabatt</span>`;
        hintEl.className = 'mode-switch-hint pickup-available';
      } else if (deliveryPct > 0) {
        hintEl.style.display = 'inline-flex';
        hintEl.innerHTML = `<span class="hint-long">${fmtPercent(deliveryPct)} % Lieferrabatt aktiv</span><span class="hint-short">${fmtPercent(deliveryPct)} % Lieferrabatt</span>`;
        hintEl.className = 'mode-switch-hint active-discount';
      } else {
        hintEl.style.display = 'none';
        hintEl.innerHTML = '';
      }
    }
  }
  if (hintEl) {
    const hintUnderPickup = state.orderMode === 'pickup' || (state.orderMode === 'delivery' && pickupPct > 0);
    hintEl.classList.toggle('under-pickup', hintUnderPickup);
    const infoColumn = document.getElementById(hintUnderPickup ? 'pickupModeInfo' : 'deliveryModeInfo');
    if (infoColumn && hintEl.parentElement !== infoColumn) infoColumn.appendChild(hintEl);
  }

  const modeMinimumOrder = document.getElementById('modeMinimumOrder');
  if (modeMinimumOrder) {
    if (state.orderMode === 'pickup') {
      modeMinimumOrder.style.display = 'none';
      modeMinimumOrder.innerHTML = '';
    } else {
      modeMinimumOrder.style.display = 'inline-flex';
      modeMinimumOrder.className = `mode-minimum-order${count > 0 && minMet ? ' is-met' : ''}`;
      modeMinimumOrder.setAttribute('aria-label', `Mindestbestellwert ${fmtPrice(minOrder)}${count > 0 && minMet ? ', erreicht' : ''}`);
      modeMinimumOrder.innerHTML = `<span>Min. ${fmtPrice(minOrder)}</span>`;
    }
  }

  const listEl = document.getElementById('cartItemsList');
  if (state.cart.length === 0) {
    listEl.innerHTML = `
      <div class="cart-empty">
        <svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="#b0b6c1" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="9" cy="21" r="1"/><circle cx="20" cy="21" r="1"/><path d="M1 1h4l2.68 13.39a2 2 0 0 0 2 1.61h9.72a2 2 0 0 0 2-1.61L23 6H6"/></svg>
        <p>Füge Gerichte aus der Speisekarte hinzu, um deine Bestellung zu starten.</p>
      </div>
    `;
  } else {
    listEl.innerHTML = state.cart
      .map(
        (it, idx) => `
      <div class="cart-item">
        <div class="cart-item-row">
          <div>
            <div class="cart-item-title-line"><div class="cart-item-name">${escapeHtml(it.item_name)}</div>${it.offer_id ? '<span class="cart-offer-badge"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 10h16v10H4zM2.5 7h19v3h-19zM12 7v13M12 7H7.5a2.5 2.5 0 1 1 2.2-3.7C10.9 4.2 12 7 12 7Zm0 0h4.5a2.5 2.5 0 1 0-2.2-3.7C13.1 4.2 12 7 12 7Z"/></svg>ANGEBOT</span>' : ''}</div>
            <div class="cart-item-sub">
              ${escapeHtml(it.variant_label)}
              ${it.offer_selections && it.offer_selections.length ? '<br/>' + it.offer_selections.map((e) => `${e.is_extra === false ? '' : '+ '}${escapeHtml(e.name)}`).join('<br/>') : ''}
              ${!it.offer_id && it.extras && it.extras.length ? '<br/>' + it.extras.map((e) => '+ ' + escapeHtml(e.name)).join('<br/>') : ''}
            </div>
          </div>
          <div class="cart-line-price">${fmtPrice(getCartItemUnitTotal(it) * Number(it.quantity || 1))}</div>
        </div>
        <div class="cart-item-controls">
          <div class="qty-control">
            <button type="button" class="qty-btn" onclick="updateCartItemQty(${idx}, -1)">−</button>
            <span class="qty-num">${it.quantity}</span>
            <button type="button" class="qty-btn" onclick="updateCartItemQty(${idx}, 1)">+</button>
          </div>
          <button type="button" class="cart-remove-link" onclick="updateCartItemQty(${idx}, -${it.quantity})">Entfernen</button>
        </div>
        <div class="cart-item-quick-row">
          <button type="button" class="cart-edit-item-btn" onclick="editCartItem(${idx})" title="Größe, Extras &amp; Dips bearbeiten">
            <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>
            <span>Bearbeiten</span>
          </button>
          <input
            type="text"
            class="cart-inline-note-input"
            maxlength="140"
            value="${escapeHtml(it.item_note || '')}"
            placeholder="Anmerkung"
            aria-label="Anmerkung für ${escapeHtml(it.item_name)}"
            oninput="updateCartItemNote(${idx}, this.value)"
          />
        </div>
      </div>
    `
      )
      .join('');
  }

  document.getElementById('cartSubtotal').textContent = fmtPrice(subtotal);
  const discRow = document.getElementById('cartDiscountRow');
  if (discRow) {
    if (discountPercent > 0 && count > 0) {
      discRow.style.display = 'flex';
      document.getElementById('cartDiscountLabel').textContent =
        state.orderMode === 'pickup'
          ? `Abholrabatt (${fmtPercent(discountPercent)} %)`
          : `Lieferrabatt (${fmtPercent(discountPercent)} %)`;
      document.getElementById('cartDiscountAmount').textContent = `-${fmtPrice(discountAmount)}`;
    } else {
      discRow.style.display = 'none';
    }
  }

  // Stempelkarte / Gratis-Prämie Banner & automatische Abzugszeile
  const stampRow = document.getElementById('cartStampRewardRow');
  const stampBanner = document.getElementById('cartStampRewardBanner');
  const chkBanner = document.getElementById('checkoutStampRewardNotice');
  if (stampRow) {
    if (stampReward && stampReward.applied && stampRewardDiscount > 0 && count > 0) {
      stampRow.style.display = 'flex';
      document.getElementById('cartStampRewardLabel').textContent = `🎁 ${stampReward.label || 'Stempel-Prämie'}`;
      document.getElementById('cartStampRewardAmount').textContent = `-${fmtPrice(stampRewardDiscount)}`;
    } else {
      stampRow.style.display = 'none';
    }
  }
  const bannerHtml =
    stampReward && stampReward.hasVoucher
      ? stampReward.applied && stampRewardDiscount > 0 && count > 0
        ? `<div class="stamp-banner-title">🎉 Gratis-Prämie automatisch abgezogen!</div>
           <div class="stamp-banner-sub">${escapeHtml(stampReward.label)} (−${fmtPrice(stampRewardDiscount)}) ist auf deiner Rechnung berücksichtigt.</div>`
        : `<div class="stamp-banner-title">🎁 Offene Gratis-Prämie: ${escapeHtml(stampReward.label)}</div>
           <div class="stamp-banner-sub">${
             stampReward.reward && stampReward.reward.type === 'free_item'
               ? `Lege <strong>${escapeHtml(stampReward.reward.item_name)}</strong> in den Warenkorb – der Preis wird automatisch abgezogen!`
               : 'Wird automatisch von deiner nächsten Rechnung abgezogen!'
           }</div>
           ${
             stampReward.reward && (stampReward.reward.type === 'free_item' || stampReward.reward.type === 'free_category')
               ? `<button type="button" class="btn-stamp-add-free" onclick="addFreeRewardItemToCart()">+ ${
                   stampReward.reward.type === 'free_item'
                     ? `${escapeHtml(stampReward.reward.item_name)} gratis hinzufügen`
                     : `Gratis-Gericht (${escapeHtml(stampReward.reward.category_name || '')}) wählen`
                 }</button>`
               : ''
           }`
      : '';
  [stampBanner, chkBanner].forEach((el) => {
    if (!el) return;
    if (bannerHtml) {
      el.style.display = 'block';
      el.innerHTML = bannerHtml;
    } else {
      el.style.display = 'none';
      el.innerHTML = '';
    }
  });

  document.getElementById('cartDeliveryRow').style.display = state.orderMode === 'delivery' ? 'flex' : 'none';
  document.getElementById('cartDeliveryFee').textContent = fmtPrice(deliveryFee);
  document.getElementById('cartTotal').textContent = fmtPrice(total);

  const accepting = state.settings.accepting_orders !== 'false';
  const closedBlocked =
    !state.shopIsOpenNow &&
    state.settings.auto_schedule_enabled !== 'false' &&
    state.settings.allow_preorder_when_closed === 'false';
  const checkoutBtn = document.getElementById('checkoutBtn');
  checkoutBtn.disabled = count === 0 || !minMet || !accepting || closedBlocked;
  checkoutBtn.textContent = !accepting
    ? 'Bestellung pausiert'
    : closedBlocked
    ? 'Aktuell geschlossen'
    : !minMet
    ? `Noch ${fmtPrice(Math.max(0, minOrder - subtotal))} hinzufügen`
    : !state.shopIsOpenNow && state.settings.auto_schedule_enabled !== 'false'
    ? 'Vorbestellen'
    : 'Zur Kasse';

  const mBar = document.getElementById('mobileCartBar');
  mBar.classList.toggle('visible', count > 0);
  document.getElementById('mobileCartCount').textContent = String(count);
  document.getElementById('mobileCartTotal').textContent = `${fmtPrice(total)} →`;

  const tabBadge = document.getElementById('mobTabCartBadge');
  if (tabBadge) {
    tabBadge.style.display = count > 0 ? 'inline-block' : 'none';
    tabBadge.textContent = String(count);
  }
  const tabOrb = document.getElementById('mobTabCartOrb');
  if (tabOrb) {
    tabOrb.classList.toggle('has-items', count > 0);
  }
  const tabCartLabel = document.getElementById('mobTabCartLabel');
  if (tabCartLabel) {
    tabCartLabel.textContent = count > 0 ? fmtPrice(total) : 'Warenkorb';
    tabCartLabel.classList.toggle('has-items', count > 0);
  }
}

function openMobileCartFromNav() {
  keepMobileNavVisibleForNavigation();
  const bd = document.getElementById('customerModalBackdrop');
  if (bd && bd.classList.contains('open')) {
    closeCustomerAppPage();
  }
  toggleMobileCart(true);
}

function toggleMobileCart(open) {
  const sidebar = document.getElementById('cartSidebar');
  const backdrop = document.getElementById('mobileCartBackdrop');
  if (!sidebar) return;
  const isMobile = window.innerWidth <= 1040;
  const mobileNav = document.getElementById('customerMobileNav');
  if (mobileNav) mobileNav.classList.toggle('cart-open', Boolean(open && isMobile));
  if (open) {
    setMobileBgScrollLock('cart', true);
    sidebar.style.transform = '';
    sidebar.classList.add('mobile-open');
    if (backdrop && isMobile) backdrop.classList.add('open');
  } else {
    sidebar.classList.remove('mobile-open');
    sidebar.style.transform = '';
    if (backdrop) backdrop.classList.remove('open');
    setMobileBgScrollLock('cart', false);
  }
}

// ============================================================
// CHECKOUT & PAYMENT
// ============================================================
async function onCheckoutZipChange() {
  const zip = document.getElementById('custZip').value;
  const zone = state.deliveryZones.find((z) => z.zip_code === zip);
  document.getElementById('custCity').value = (zone && zone.city) || 'Bremen';
  state.checkoutSelectedStreet = '';
  document.getElementById('custStreetInput').value = '';
  await fetchStreetsForZip(zip);
  renderStreetDropdown('checkout', false);
  const { total } = getCartSummary(zip);
  document.getElementById('checkoutTotalDisplay').textContent = fmtPrice(total);
}

async function openCheckoutModal() {
  toggleMobileCart(false);
  const localSaved = JSON.parse(localStorage.getItem('fs_customer') || '{}');
  const prof = state.customerProfile;
  const savedCust = prof
    ? {
        name: prof.full_name || localSaved.name || '',
        phone: prof.phone || localSaved.phone || '',
        email: prof.email || localSaved.email || '',
        street_name: prof.street_name || localSaved.street_name || '',
        house_number: prof.house_number || localSaved.house_number || '',
        zip: prof.zip_code || localSaved.zip || '',
        city: prof.city || localSaved.city || 'Bremen',
        floor: prof.floor_bell || localSaved.floor || '',
        notes: prof.delivery_notes || '',
      }
    : localSaved;

  renderCheckoutAccountBanner();

  const defaultZip =
    (savedCust.zip && state.deliveryZones.some((z) => z.zip_code === savedCust.zip) && savedCust.zip) ||
    (state.deliveryZones[0] && state.deliveryZones[0].zip_code) ||
    '';
  const { total } = getCartSummary(defaultZip);
  document.getElementById('checkoutTotalDisplay').textContent = fmtPrice(total);
  document.getElementById('checkoutModeLabel').textContent =
    state.orderMode === 'delivery'
      ? `Lieferung · ca. ${state.settings.estimated_delivery_min || 40} Min.`
      : `Selbstabholung · ca. ${state.settings.estimated_pickup_min || 20} Min.`;

  document.querySelectorAll('.delivery-only').forEach((el) => {
    el.style.display = state.orderMode === 'delivery' ? 'flex' : 'none';
  });
  document.getElementById('custZip').required = state.orderMode === 'delivery';
  document.getElementById('custStreetInput').required = state.orderMode === 'delivery';
  document.getElementById('custHouseNo').required = state.orderMode === 'delivery';

  if (savedCust.name) document.getElementById('custName').value = savedCust.name;
  if (savedCust.phone) document.getElementById('custPhone').value = savedCust.phone;
  if (savedCust.email) document.getElementById('custEmail').value = savedCust.email;
  if (savedCust.house_number) document.getElementById('custHouseNo').value = savedCust.house_number;
  if (savedCust.floor) document.getElementById('custFloor').value = savedCust.floor;
  if (savedCust.notes && !document.getElementById('custNotes').value.trim()) {
    document.getElementById('custNotes').value = savedCust.notes;
  }

  const saveWrap = document.getElementById('checkoutSaveProfileWrap');
  if (saveWrap) saveWrap.style.display = prof ? 'block' : 'none';

  if (state.orderMode === 'delivery') {
    populateZipSelect('custZip', defaultZip);
    const zone = state.deliveryZones.find((z) => z.zip_code === defaultZip);
    document.getElementById('custCity').value = (zone && zone.city) || 'Bremen';
    await fetchStreetsForZip(defaultZip);
    const allowedList = state.streetsCache[defaultZip] || [];
    const validStreet = savedCust.street_name && allowedList.includes(savedCust.street_name) ? savedCust.street_name : '';
    state.checkoutSelectedStreet = validStreet;
    document.getElementById('custStreetInput').value = validStreet;
    renderStreetDropdown('checkout', false);
    setGeoStatus('checkout', '');
  }

  // Modernes Checkout: Adresse/Kontaktstandardmäßig ausgeblendet wenn Daten da sind ODER Kunde angemeldet!
  const hasNamePhone = Boolean(
    document.getElementById('custName').value.trim() && document.getElementById('custPhone').value.trim()
  );
  const hasDelivAddr =
    state.orderMode !== 'delivery' ||
    Boolean(
      document.getElementById('custZip').value &&
        document.getElementById('custStreetInput').value.trim() &&
        document.getElementById('custHouseNo').value.trim()
    );
  const editorWrap = document.getElementById('coDetailsEditorWrap');
  if (editorWrap) {
    // Wenn angemeldet oder alles schon gespeichert → komplett sauber zugeklappt!
    editorWrap.style.display = hasNamePhone && hasDelivAddr ? 'none' : 'block';
  }
  updateCheckoutContactSummary();
  initCheckoutTimePicker();
  toggleCheckoutSummaryDrawer(false);
  togglePaymentDropdown(false);
  renderCheckoutSummaryCard();

  renderPaymentMethods();
  syncCheckoutOtpUI();
  checkCheckoutPhoneReward(true);
  document.getElementById('checkoutError').textContent = '';
  const coSheet = document.getElementById('checkoutSheetCard');
  if (coSheet) {
    coSheet.style.transition = '';
    coSheet.style.transform = '';
  }
  setMobileBgScrollLock('checkout', true);
  document.getElementById('checkoutModalBackdrop').classList.add('open');
}

function toggleCheckoutDetailsEditor(forceOpen) {
  const wrap = document.getElementById('coDetailsEditorWrap');
  const btn = document.getElementById('coEditDetailsBtn');
  if (!wrap) return;
  const shouldOpen =
    typeof forceOpen === 'boolean' ? forceOpen : wrap.style.display === 'none' || !wrap.style.display;
  wrap.style.display = shouldOpen ? 'block' : 'none';
  if (btn) btn.textContent = shouldOpen ? 'Zuklappen' : 'Ändern';
  updateCheckoutContactSummary();
  renderCheckoutSummaryCard();
}

function updateCheckoutContactSummary() {
  const titleEl = document.getElementById('coContactSummaryTitle');
  const subEl = document.getElementById('coContactSummarySub');
  const icoEl = document.getElementById('coContactSummaryIcon');
  const btnEl = document.getElementById('coEditDetailsBtn');
  const wrap = document.getElementById('coDetailsEditorWrap');
  if (!titleEl || !subEl) return;

  const name = (document.getElementById('custName') && document.getElementById('custName').value.trim()) || '';
  const phone = (document.getElementById('custPhone') && document.getElementById('custPhone').value.trim()) || '';
  const zip = (document.getElementById('custZip') && document.getElementById('custZip').value.trim()) || '';
  const city = (document.getElementById('custCity') && document.getElementById('custCity').value.trim()) || 'Bremen';
  const street = (document.getElementById('custStreetInput') && document.getElementById('custStreetInput').value.trim()) || '';
  const houseNo = (document.getElementById('custHouseNo') && document.getElementById('custHouseNo').value.trim()) || '';
  const floor = (document.getElementById('custFloor') && document.getElementById('custFloor').value.trim()) || '';
  const isDelivery = state.orderMode === 'delivery';

  if (btnEl && wrap) btnEl.textContent = wrap.style.display === 'none' ? 'Ändern' : 'Zuklappen';

  const personChips = [];
  if (name) {
    personChips.push(`<span class="co-info-chip"><svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>${escapeHtml(name)}</span>`);
  }
  if (phone) {
    personChips.push(`<span class="co-info-chip"><svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" stroke-linejoin="round"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.13.96.36 1.9.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.91.34 1.85.57 2.81.7A2 2 0 0 1 22 16.92z"/></svg>${escapeHtml(phone)}</span>`);
  }

  if (isDelivery) {
    if (street && houseNo) {
      const addrLine = `${street} ${houseNo}${zip ? `, ${zip} ${city}` : ''}${floor ? ` · ${floor}` : ''}`;
      titleEl.className = 'co-info-addr';
      titleEl.textContent = addrLine;
      subEl.className = 'co-info-person';
      subEl.innerHTML = personChips.length ? personChips.join('') : 'Name &amp; Telefonnummer eingeben';
    } else {
      titleEl.className = 'co-info-addr';
      titleEl.textContent = 'Lieferadresse eingeben';
      subEl.className = 'co-info-person';
      subEl.innerHTML = personChips.length ? personChips.join('') : 'Straße, Hausnummer, Name &amp; Telefon';
    }
  } else {
    titleEl.className = 'co-info-addr';
    titleEl.textContent = `Abholung · ${state.settings.street || 'Donnerstedterweg 2A'}, Bremen`;
    subEl.className = 'co-info-person';
    subEl.innerHTML = personChips.length ? personChips.join('') : 'Name &amp; Telefonnummer eingeben';
  }
}

function initCheckoutTimePicker() {
  const liveTag = document.getElementById('coTimeLiveTag');
  if (liveTag) {
    const mins =
      state.orderMode === 'delivery'
        ? state.settings.estimated_delivery_min || 35
        : state.settings.estimated_pickup_min || 20;
    liveTag.textContent = `ca. ${mins} Min.`;
  }

  const slotSel = document.getElementById('coPreorderSlotSelect');
  const customInp = document.getElementById('coCustomTimeInput');
  if (slotSel) {
    const now = new Date();
    const start = new Date(now.getTime() + 30 * 60 * 1000);
    const rem = start.getMinutes() % 15;
    if (rem !== 0) start.setMinutes(start.getMinutes() + (15 - rem));
    start.setSeconds(0, 0);

    const opts = [];
    const pad = (n) => String(n).padStart(2, '0');
    for (let i = 0; i < 24; i++) {
      const t = new Date(start.getTime() + i * 15 * 60 * 1000);
      const hhmm = `${pad(t.getHours())}:${pad(t.getMinutes())}`;
      const isTomorrow = t.getDate() !== now.getDate();
      const label = `${isTomorrow ? 'Morgen, ' : 'Heute, '}${hhmm} Uhr`;
      opts.push(`<option value="${hhmm}" data-label="${label}">${label}</option>`);
    }
    slotSel.innerHTML = opts.join('');
    if (customInp && !customInp.value) {
      customInp.value = `${pad(start.getHours())}:${pad(start.getMinutes())}`;
    }
  }
  setCheckoutTimeMode('asap');
}

function setCheckoutTimeMode(mode) {
  const asapBtn = document.getElementById('coTimeAsapBtn');
  const preBtn = document.getElementById('coTimePreorderBtn');
  const preWrap = document.getElementById('coPreorderPickerWrap');
  const liveTag = document.getElementById('coTimeLiveTag');
  const hiddenTime = document.getElementById('custTime');
  if (!asapBtn || !preBtn || !hiddenTime) return;

  const isPre = mode === 'preorder';
  asapBtn.classList.toggle('active', !isPre);
  preBtn.classList.toggle('active', isPre);
  if (preWrap) preWrap.style.display = isPre ? 'block' : 'none';

  if (!isPre) {
    hiddenTime.value = 'Schnellstmöglich';
    if (liveTag) {
      const mins =
        state.orderMode === 'delivery'
          ? state.settings.estimated_delivery_min || 35
          : state.settings.estimated_pickup_min || 20;
      liveTag.textContent = `ca. ${mins} Min.`;
    }
  } else {
    onCheckoutPreorderSlotChange();
  }
}

function onCheckoutPreorderSlotChange() {
  const slotSel = document.getElementById('coPreorderSlotSelect');
  const customInp = document.getElementById('coCustomTimeInput');
  const hiddenTime = document.getElementById('custTime');
  const liveTag = document.getElementById('coTimeLiveTag');
  if (!slotSel || !hiddenTime) return;
  const opt = slotSel.options[slotSel.selectedIndex];
  const val = slotSel.value;
  const label = (opt && opt.getAttribute('data-label')) || `${val} Uhr`;
  if (customInp && val) customInp.value = val;
  hiddenTime.value = `Vorbestellung: ${label}`;
  if (liveTag) liveTag.textContent = label;
}

function onCheckoutCustomTimeChange() {
  const customInp = document.getElementById('coCustomTimeInput');
  const hiddenTime = document.getElementById('custTime');
  const liveTag = document.getElementById('coTimeLiveTag');
  if (!customInp || !hiddenTime || !customInp.value) return;
  const label = `${customInp.value} Uhr`;
  hiddenTime.value = `Vorbestellung: ${label}`;
  if (liveTag) liveTag.textContent = label;
}

function toggleCheckoutSummaryDrawer(forceOpen) {
  const body = document.getElementById('coSummaryDrawerBody');
  const btn = document.getElementById('coSummaryTriggerBtn');
  const chev = document.getElementById('coSummaryChevron');
  if (!body || !btn) return;
  const open = typeof forceOpen === 'boolean' ? forceOpen : body.style.display === 'none';
  body.style.display = open ? 'block' : 'none';
  btn.setAttribute('aria-expanded', open ? 'true' : 'false');
  btn.classList.toggle('open', open);
  if (chev) chev.classList.toggle('open', open);

  if (open) {
    requestAnimationFrame(() => {
      const formEl = document.getElementById('checkoutForm');
      const cardEl = btn.closest('.co-card') || btn;
      if (!formEl || !cardEl) return;
      const cardTop = cardEl.offsetTop - 10;
      const cardBottom = cardEl.offsetTop + cardEl.offsetHeight + 16;
      const maxScroll = Math.max(0, formEl.scrollHeight - formEl.clientHeight);
      const targetTop =
        cardEl.offsetHeight <= formEl.clientHeight
          ? Math.min(maxScroll, Math.max(0, cardBottom - formEl.clientHeight))
          : Math.min(maxScroll, Math.max(0, cardTop));
      formEl.scrollTo({ top: targetTop, behavior: 'smooth' });
    });
  }
}

function renderCheckoutSummaryCard() {
  const listEl = document.getElementById('coSummaryItemsList');
  const totalsEl = document.getElementById('coSummaryTotals');
  const countEl = document.getElementById('coSummaryItemCount');
  const trigTotEl = document.getElementById('coSummaryTriggerTotal');
  if (!listEl || !totalsEl) return;

  const totalCount = state.cart.reduce((acc, ci) => acc + Number(ci.quantity || 1), 0);
  if (countEl) {
    countEl.textContent = `${totalCount} ${totalCount === 1 ? 'Artikel' : 'Artikel'} · Details anzeigen`;
  }

  listEl.innerHTML = state.cart
    .map((ci) => {
      const qty = Number(ci.quantity || 1);
      const lineTotal = getCartItemUnitTotal(ci) * qty;
      const variantHtml = ci.variant_label && !ci.offer_id
        ? `<small class="co-sum-variant-line">${escapeHtml(ci.variant_label)}</small>`
        : '';
      const noteHtml = ci.item_note ? `<small class="co-sum-note-line">„${escapeHtml(ci.item_note)}“</small>` : '';
      const offerLinesHtml = ci.offer_id && ci.offer_selections && ci.offer_selections.length
        ? `<small class="co-sum-offer-lines">${ci.offer_selections.map((e) => `${e.is_extra === false ? '' : '+ '}${escapeHtml(e.name)}`).join('<br>')}</small>`
        : '';
      const extraLinesHtml = !ci.offer_id && ci.extras && ci.extras.length
        ? `<small class="co-sum-extra-lines">${ci.extras.map((e) => `+ ${escapeHtml(e.name)}`).join('<br>')}</small>`
        : '';
      return `
        <div class="co-sum-item">
          <div class="co-sum-item-left">
            <span class="co-sum-qty">${qty}×</span>
            <div>
              <span class="co-sum-title-line"><strong>${escapeHtml(ci.item_name)}</strong>${ci.offer_id ? '<em class="cart-offer-badge">ANGEBOT</em>' : ''}</span>
              ${offerLinesHtml || `${variantHtml}${extraLinesHtml}${noteHtml}`}
            </div>
          </div>
          <span class="co-sum-price">${fmtPrice(lineTotal)}</span>
        </div>
      `;
    })
    .join('');

  const zipEl = document.getElementById('custZip');
  const sum = getCartSummary(zipEl ? zipEl.value : '');
  const totalDisp = document.getElementById('checkoutTotalDisplay');
  if (totalDisp) totalDisp.textContent = fmtPrice(sum.total);
  if (trigTotEl) trigTotEl.textContent = fmtPrice(sum.total);

  let rowsHtml = `<div class="co-tot-row"><span>Zwischensumme</span><span>${fmtPrice(sum.subtotal)}</span></div>`;
  if (sum.discountAmount > 0) {
    const discName = state.orderMode === 'pickup' ? `Abholrabatt (${sum.discountPercent} %)` : `Rabatt (${sum.discountPercent} %)`;
    rowsHtml += `<div class="co-tot-row co-tot-disc"><span>${discName}</span><span>− ${fmtPrice(sum.discountAmount)}</span></div>`;
  }
  if (sum.stampDiscount > 0) {
    rowsHtml += `<div class="co-tot-row co-tot-disc"><span>${escapeHtml(sum.stampLabel || 'Stempelprämie')}</span><span>− ${fmtPrice(sum.stampDiscount)}</span></div>`;
  }
  if (state.orderMode === 'delivery') {
    rowsHtml += `<div class="co-tot-row"><span>Liefergebühr</span><span>${sum.deliveryFee > 0 ? fmtPrice(sum.deliveryFee) : 'Kostenlos'}</span></div>`;
  }
  rowsHtml += `<div class="co-tot-row co-tot-final"><span>Gesamtbetrag</span><span>${fmtPrice(sum.total)}</span></div>`;
  totalsEl.innerHTML = rowsHtml;
  updateCheckoutSubmitButton();
}

function syncCheckoutOtpUI() {
  const box = document.getElementById('checkoutOtpBox');
  if (!box) return;
  const enabled = state.settings && state.settings.otp_enabled === 'true';
  box.style.display = enabled ? 'block' : 'none';
  if (!enabled) {
    state.otpToken = '';
    state.otpVerifiedPhone = '';
    return;
  }
  const phone = (document.getElementById('custPhone').value || '').trim();
  const statusEl = document.getElementById('checkoutOtpStatus');
  if (state.otpToken && state.otpVerifiedPhone && state.otpVerifiedPhone === phone) {
    if (statusEl) {
      statusEl.style.color = '#15803d';
      statusEl.textContent = '✓ Handynummer per SMS-Code bestätigt.';
    }
  } else {
    state.otpToken = '';
    if (statusEl) {
      statusEl.style.color = '#5c6370';
      statusEl.textContent = 'Klicken Sie auf „Code per SMS senden“ und geben Sie den 6-stelligen Code von Ihrem Handy ein.';
    }
  }
}

let phoneRewardTimer = null;
async function checkCheckoutPhoneReward(immediate = false) {
  if (state.customerProfile) return; // Logged-in profile already carries reward_vouchers
  const phoneEl = document.getElementById('custPhone');
  const emailEl = document.getElementById('custEmail');
  const phone = phoneEl ? phoneEl.value.trim() : '';
  const email = emailEl ? emailEl.value.trim() : '';
  if (phone.replace(/\D+/g, '').length < 6 && !email.includes('@')) {
    if (state.phoneMatchedReward) {
      state.phoneMatchedReward = null;
      renderCart();
      const zipEl = document.getElementById('custZip');
      const totalEl = document.getElementById('checkoutTotalDisplay');
      if (totalEl) totalEl.textContent = fmtPrice(getCartSummary(zipEl ? zipEl.value : '').total);
    }
    return;
  }
  const runLookup = async () => {
    try {
      const res = await fetch(
        `/api/customer/phone-reward?phone=${encodeURIComponent(phone)}&email=${encodeURIComponent(email)}`
      );
      const data = await res.json();
      state.phoneMatchedReward = data && data.has_reward ? data : null;
      renderCart();
      const zipEl = document.getElementById('custZip');
      const totalEl = document.getElementById('checkoutTotalDisplay');
      if (totalEl) totalEl.textContent = fmtPrice(getCartSummary(zipEl ? zipEl.value : '').total);
    } catch (_e) {}
  };
  if (immediate) {
    runLookup();
    return;
  }
  if (phoneRewardTimer) clearTimeout(phoneRewardTimer);
  phoneRewardTimer = setTimeout(runLookup, 450);
}

function onCheckoutPhoneEdited() {
  if (state.settings && state.settings.otp_enabled === 'true') {
    const phone = (document.getElementById('custPhone').value || '').trim();
    if (state.otpVerifiedPhone !== phone) {
      state.otpToken = '';
      syncCheckoutOtpUI();
    }
  }
  checkCheckoutPhoneReward(false);
}

async function requestCheckoutOtp() {
  const phone = (document.getElementById('custPhone').value || '').trim();
  const statusEl = document.getElementById('checkoutOtpStatus');
  const btn = document.getElementById('sendOtpBtn');
  if (!phone || phone.length < 7) {
    if (statusEl) {
      statusEl.style.color = '#b91c1c';
      statusEl.textContent = 'Bitte geben Sie zuerst Ihre Handynummer ein.';
    }
    return;
  }
  if (btn) btn.disabled = true;
  if (statusEl) {
    statusEl.style.color = '#5c6370';
    statusEl.textContent = 'SMS-Code wird gesendet...';
  }
  try {
    const res = await fetch('/api/otp/send', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'SMS-Code konnte nicht gesendet werden.');
    if (statusEl) {
      statusEl.style.color = '#15803d';
      statusEl.textContent = data.message || 'SMS-Code wurde an Ihr Handy gesendet.';
    }
    const codeInput = document.getElementById('custOtpCode');
    if (codeInput) codeInput.focus();
  } catch (err) {
    if (statusEl) {
      statusEl.style.color = '#b91c1c';
      statusEl.textContent = err.message;
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

async function verifyCheckoutOtp() {
  const phone = (document.getElementById('custPhone').value || '').trim();
  const code = (document.getElementById('custOtpCode').value || '').trim();
  const statusEl = document.getElementById('checkoutOtpStatus');
  const btn = document.getElementById('verifyOtpBtn');
  if (!phone || !code) {
    if (statusEl) {
      statusEl.style.color = '#b91c1c';
      statusEl.textContent = 'Bitte geben Sie den 6-stelligen Code aus der SMS ein.';
    }
    return;
  }
  if (btn) btn.disabled = true;
  try {
    const res = await fetch('/api/otp/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone, code }),
    });
    const data = await res.json();
    if (!res.ok || !data.otp_token) throw new Error(data.error || 'Code ungültig.');
    state.otpToken = data.otp_token;
    state.otpVerifiedPhone = phone;
    if (statusEl) {
      statusEl.style.color = '#15803d';
      statusEl.textContent = '✓ Handynummer erfolgreich bestätigt! Sie können jetzt bestellen.';
    }
    showToast('Handynummer bestätigt');
  } catch (err) {
    state.otpToken = '';
    if (statusEl) {
      statusEl.style.color = '#b91c1c';
      statusEl.textContent = err.message;
    }
  } finally {
    if (btn) btn.disabled = false;
  }
}

const ONLINE_PAYMENT_IDS = ['paypal', 'apple_pay', 'google_pay', 'klarna', 'visa_mastercard', 'stripe'];

function renderPaymentMethods() {
  const s = state.settings;
  const hasStripeLive = s.stripe_live_ready === 'true';
  const hasStripe = hasStripeLive || Boolean(s.stripe_publishable_key);
  const methods = [];
  if (s.pay_cash_enabled !== 'false') {
    methods.push({
      id: 'cash',
      icon: 'cash',
      title: 'Barzahlung',
      desc: state.orderMode === 'delivery' ? 'Bar bei Lieferung' : 'Bar bei Abholung',
      badges: [],
    });
  }
  if (s.pay_stripe_enabled !== 'false') {
    methods.push({
      id: 'stripe',
      icon: 'stripe',
      title: 'Online-Karte (Stripe)',
      desc: hasStripeLive ? 'Sicher online bezahlen' : 'Testmodus aktiv',
      badges: ['VISA', 'MC', ' Pay', 'G Pay', 'Klarna'],
    });
  }
  if (s.pay_card_door_enabled !== 'false') {
    methods.push({
      id: 'card_door',
      icon: 'card_door',
      title: 'EC- / Karte an der Tür',
      desc: 'Mobiles Kartenlesegerät',
      badges: ['EC', 'Girocard'],
    });
  }
  if (s.pay_paypal_enabled !== 'false') {
    methods.push({
      id: 'paypal',
      icon: 'paypal',
      title: 'PayPal',
      desc: s.paypal_client_id ? 'Online bezahlen' : 'Testmodus aktiv',
      badges: ['PayPal'],
    });
  }
  if (s.pay_apple_pay_enabled !== 'false') {
    methods.push({
      id: 'apple_pay',
      icon: 'apple_pay',
      title: 'Apple Pay',
      desc: s.apple_pay_merchant_id || hasStripe ? 'Schnell & sicher' : 'Testmodus aktiv',
      badges: [' Pay'],
    });
  }
  if (s.pay_google_pay_enabled !== 'false') {
    methods.push({
      id: 'google_pay',
      icon: 'google_pay',
      title: 'Google Pay',
      desc: hasStripe ? 'Schnell & sicher' : 'Testmodus aktiv',
      badges: ['G Pay'],
    });
  }
  if (s.pay_klarna_enabled !== 'false') {
    methods.push({
      id: 'klarna',
      icon: 'klarna',
      title: 'Klarna Sofort',
      desc: s.klarna_api_username || hasStripe ? 'Sofortüberweisung' : 'Testmodus aktiv',
      badges: ['Klarna.'],
    });
  }
  if (s.pay_visa_mastercard_enabled !== 'false') {
    methods.push({
      id: 'visa_mastercard',
      icon: 'visa_mastercard',
      title: 'Visa / Mastercard',
      desc: s.visa_mastercard_merchant_id || hasStripe ? 'Kredit- & Debitkarte' : 'Testmodus aktiv',
      badges: ['VISA', 'Mastercard'],
    });
  }

  const savedPref = localStorage.getItem('fs_preferred_payment') || '';
  if (!state._paymentPrefLoaded && savedPref && methods.some((m) => m.id === savedPref)) {
    state.selectedPayment = savedPref;
    state._paymentPrefLoaded = true;
  }
  if (!methods.some((m) => m.id === state.selectedPayment) && methods.length > 0) {
    state.selectedPayment = methods[0].id;
  }

  const iconSvg = (kind) => {
    if (kind === 'apple_pay') {
      return `
        <span class="pay-brand-mark pay-mark-apple" aria-hidden="true">
          <svg viewBox="0 0 64 38" width="60" height="36" role="img">
            <rect x="0.75" y="0.75" width="62.5" height="36.5" rx="7" fill="#000000" stroke="#262626" stroke-width="1.2"/>
            <path fill="#ffffff" d="M21.9 19.6c0-1.7 1.4-2.6 1.5-2.6-.8-1.2-2.1-1.3-2.5-1.4-1.1-.1-2.1.6-2.6.6-.6 0-1.4-.6-2.3-.6-1.2 0-2.3.7-2.9 1.7-1.2 2.1-.3 5.2.9 6.9.6.8 1.3 1.7 2.2 1.7.9 0 1.2-.5 2.3-.5 1.1 0 1.3.5 2.3.5.9 0 1.6-.8 2.1-1.7.7-.9.9-1.9.9-1.9-.1 0-1.9-.7-1.9-2.7zm-1.7-5.3c.5-.6.8-1.4.7-2.3-.8 0-1.6.5-2.1 1.1-.4.5-.8 1.3-.7 2.2.8.1 1.6-.4 2.1-1z"/>
            <text x="27.2" y="24.5" fill="#ffffff" font-family="-apple-system, BlinkMacSystemFont, 'SF Pro Display', 'Segoe UI', sans-serif" font-size="14.5" font-weight="600" letter-spacing="-0.3">Pay</text>
          </svg>
        </span>`;
    }
    if (kind === 'google_pay') {
      return `
        <span class="pay-brand-mark pay-mark-gpay" aria-hidden="true">
          <svg viewBox="0 0 64 38" width="60" height="36" role="img">
            <rect x="0.75" y="0.75" width="62.5" height="36.5" rx="7" fill="#ffffff" stroke="#dadce0" stroke-width="1.3"/>
            <g transform="translate(8.5, 11.2) scale(0.65)">
              <path fill="#4285F4" d="M21.8 12.2c0-.7-.1-1.4-.2-2H12v3.8h5.5c-.2 1.2-1 2.3-2.1 3v2.5h3.4c2-1.8 3-4.5 3-7.3z"/>
              <path fill="#34A853" d="M12 22c2.8 0 5.1-.9 6.8-2.5l-3.4-2.5c-.9.6-2.1 1-3.4 1-2.6 0-4.9-1.8-5.7-4.2H2.8v2.6C4.5 19.7 8 22 12 22z"/>
              <path fill="#FBBC05" d="M6.3 13.8c-.2-.6-.3-1.2-.3-1.8s.1-1.2.3-1.8V7.6H2.8C2.1 9 1.8 10.4 1.8 12s.3 3 1 4.4l3.5-2.6z"/>
              <path fill="#EA4335" d="M12 6c1.5 0 2.9.5 3.9 1.5l2.9-2.9C17.1 3 14.8 2 12 2 8 2 4.5 4.3 2.8 7.6l3.5 2.6C7.1 7.8 9.4 6 12 6z"/>
            </g>
            <text x="27.5" y="24.2" fill="#3c4043" font-family="'Product Sans', -apple-system, 'Segoe UI', Roboto, sans-serif" font-size="14" font-weight="600" letter-spacing="-0.2">Pay</text>
          </svg>
        </span>`;
    }
    if (kind === 'paypal') {
      return `
        <span class="pay-brand-mark pay-mark-paypal" aria-hidden="true">
          <svg viewBox="0 0 64 38" width="60" height="36" role="img">
            <rect x="0.75" y="0.75" width="62.5" height="36.5" rx="7" fill="#ffffff" stroke="#dbeafe" stroke-width="1.3"/>
            <g transform="translate(8.5, 7) scale(0.95)">
              <path fill="#003087" d="M7.6 22.4H4.4a.5.5 0 0 1-.5-.6L6.3 6.2a1.1 1.1 0 0 1 1.1-.9h6.2c3.2 0 5.1 1.4 4.7 4.4-.5 3.4-2.8 5.3-6.3 5.3H9.5l-.9 6.5a1 1 0 0 1-1 .9z"/>
              <path fill="#0070ba" d="M10.8 24.4H8.1a.5.5 0 0 1-.5-.6l2.1-13.2a1 1 0 0 1 1-.8h5.1c2.7 0 4.3 1.2 4 3.7-.4 2.8-2.3 4.4-5.2 4.4h-2l-.8 5.6a1 1 0 0 1-1 .9z"/>
              <path fill="#001c64" d="M9.6 15h2.5c2.9 0 4.8-1.4 5.4-4.1.1-.6.2-1.1.1-1.6-.6-.2-1.2-.3-2-.3h-4.7a1 1 0 0 0-1 .8L9.6 15z"/>
            </g>
            <text x="27.5" y="23.3" font-family="-apple-system, 'Segoe UI', sans-serif" font-size="11.2" font-weight="900" font-style="italic" letter-spacing="-0.4"><tspan fill="#003087">Pay</tspan><tspan fill="#0070ba">Pal</tspan></text>
          </svg>
        </span>`;
    }
    if (kind === 'klarna') {
      return `
        <span class="pay-brand-mark pay-mark-klarna" aria-hidden="true">
          <svg viewBox="0 0 64 38" width="60" height="36" role="img">
            <rect x="0.75" y="0.75" width="62.5" height="36.5" rx="7" fill="#ffb3c7" stroke="#f99ab4" stroke-width="1.2"/>
            <text x="32" y="23.8" text-anchor="middle" fill="#0b051d" font-family="-apple-system, 'Segoe UI', sans-serif" font-size="13.8" font-weight="900" letter-spacing="-0.5">Klarna.</text>
          </svg>
        </span>`;
    }
    if (kind === 'visa_mastercard') {
      return `
        <span class="pay-brand-mark pay-mark-vm" aria-hidden="true">
          <svg viewBox="0 0 64 38" width="60" height="36" role="img">
            <rect x="0.75" y="0.75" width="62.5" height="36.5" rx="7" fill="#ffffff" stroke="#e2e8f0" stroke-width="1.3"/>
            <text x="7.5" y="23.2" fill="#1a1f71" font-family="-apple-system, 'Segoe UI', sans-serif" font-size="11.5" font-weight="900" font-style="italic" letter-spacing="-0.4">VISA</text>
            <circle cx="44" cy="19" r="6.8" fill="#eb001b"/>
            <circle cx="52.4" cy="19" r="6.8" fill="#f79e1b"/>
            <path fill="#ff5f00" d="M48.2 13.7a6.8 6.8 0 0 0 0 10.6 6.8 6.8 0 0 0 0-10.6z"/>
          </svg>
        </span>`;
    }
    if (kind === 'stripe') {
      return `
        <span class="pay-brand-mark pay-mark-stripe" aria-hidden="true">
          <svg viewBox="0 0 64 38" width="60" height="36" role="img">
            <rect x="0.75" y="0.75" width="62.5" height="36.5" rx="7" fill="#635bff" stroke="#534ae8" stroke-width="1.2"/>
            <text x="32" y="24" text-anchor="middle" fill="#ffffff" font-family="-apple-system, 'Segoe UI', sans-serif" font-size="15" font-weight="800" letter-spacing="-0.5">stripe</text>
          </svg>
        </span>`;
    }
    if (kind === 'card_door') {
      return `
        <span class="pay-brand-mark pay-mark-ec" aria-hidden="true">
          <svg viewBox="0 0 64 38" width="60" height="36" role="img">
            <defs>
              <linearGradient id="ecGrad" x1="0" y1="0" x2="1" y2="1">
                <stop offset="0%" stop-color="#1e293b"/>
                <stop offset="100%" stop-color="#0f172a"/>
              </linearGradient>
            </defs>
            <rect x="0.75" y="0.75" width="62.5" height="36.5" rx="7" fill="url(#ecGrad)" stroke="#334155" stroke-width="1.2"/>
            <rect x="8.5" y="13" width="12.5" height="9.5" rx="2" fill="#fbbf24"/>
            <path d="M12.5 13v9.5M17 13v9.5M8.5 17.7h12.5" stroke="#92400e" stroke-width="0.9"/>
            <path d="M27 15.2a4.5 4.5 0 0 1 0 5.6M30 13.4a7.2 7.2 0 0 1 0 9.2" fill="none" stroke="#94a3b8" stroke-width="1.5" stroke-linecap="round"/>
            <text x="55" y="29.5" text-anchor="end" fill="#e2e8f0" font-family="-apple-system, 'Segoe UI', sans-serif" font-size="9.5" font-weight="800" letter-spacing="0.4">EC</text>
          </svg>
        </span>`;
    }
    return `
      <span class="pay-brand-mark pay-mark-cash" aria-hidden="true">
        <svg viewBox="0 0 64 38" width="60" height="36" role="img">
          <defs>
            <linearGradient id="cashGrad" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%" stop-color="#10b981"/>
              <stop offset="100%" stop-color="#059669"/>
            </linearGradient>
          </defs>
          <rect x="0.75" y="0.75" width="62.5" height="36.5" rx="7" fill="url(#cashGrad)" stroke="#047857" stroke-width="1.2"/>
          <rect x="5" y="5" width="54" height="28" rx="4" fill="none" stroke="rgba(255,255,255,0.45)" stroke-width="1.2"/>
          <circle cx="32" cy="19" r="9.5" fill="rgba(255,255,255,0.18)"/>
          <text x="32" y="24.2" text-anchor="middle" fill="#ffffff" font-family="-apple-system, 'Segoe UI', sans-serif" font-size="16" font-weight="900">€</text>
        </svg>
      </span>`;
  };

  // Ausgewählte Methode im 1-Feld-Dropdown-Trigger anzeigen
  const currentMethod = methods.find((m) => m.id === state.selectedPayment) || methods[0];
  const trigContent = document.getElementById('coPayTriggerContent');
  if (trigContent && currentMethod) {
    trigContent.innerHTML = `
      ${iconSvg(currentMethod.icon)}
      <div class="co-pay-trigger-text">
        <strong>${currentMethod.title}</strong>
        <small>${currentMethod.desc}</small>
      </div>
    `;
  }

  // Dropdown-Liste mit allen verfügbaren Methoden (sauber, ohne doppelte Mini-Text-Kapseln)
  const grid = document.getElementById('paymentMethodsGrid');
  grid.innerHTML = methods
    .map(
      (m) => `
    <button type="button" class="co-pay-option ${state.selectedPayment === m.id ? 'selected' : ''}" onclick="selectPayment('${m.id}')">
      <div class="co-pay-opt-left">
        ${iconSvg(m.icon)}
        <div class="co-pay-opt-text">
          <strong>${m.title}</strong>
          <small>${m.desc}</small>
        </div>
      </div>
      <div class="co-pay-opt-right">
        <span class="pay-radio-dot" aria-hidden="true"></span>
      </div>
    </button>
  `
    )
    .join('');

  // "Für zukünftige Bestellungen speichern" Checkbox (aktiv für Kundenkonto & Stammkunden)
  const savePayRow = document.getElementById('coSavePayRow');
  const savePayChk = document.getElementById('coSavePaymentCheck');
  if (savePayRow) {
    savePayRow.style.display = state.customerProfile || localStorage.getItem('fs_customer') ? 'flex' : 'flex';
  }
  if (savePayChk) {
    savePayChk.checked = localStorage.getItem('fs_save_payment_pref') !== 'false';
  }

  const notice = document.getElementById('onlinePayNotice');
  if (ONLINE_PAYMENT_IDS.includes(state.selectedPayment)) {
    const labelMap = {
      paypal: 'PayPal',
      apple_pay: 'Apple Pay',
      google_pay: 'Google Pay',
      klarna: 'Klarna Sofort',
      visa_mastercard: 'Visa / Mastercard',
      stripe: 'Online-Karte (Stripe)',
    };
    const configuredMap = {
      paypal: Boolean(s.paypal_client_id),
      apple_pay: Boolean(s.apple_pay_merchant_id || hasStripeLive),
      google_pay: Boolean(hasStripeLive),
      klarna: Boolean(s.klarna_api_username || hasStripeLive),
      visa_mastercard: Boolean(s.visa_mastercard_merchant_id || hasStripeLive),
      stripe: hasStripeLive,
    };
    const isConfigured = Boolean(configuredMap[state.selectedPayment]);
    notice.innerHTML = isConfigured
      ? `<div class="online-pay-box online-pay-live"><strong>${labelMap[state.selectedPayment] || 'Online-Zahlung'}</strong> · SSL-verschlüsselt &amp; sicher.</div>`
      : '';
  } else {
    notice.innerHTML = '';
  }

  updateCheckoutSubmitButton();
}

function togglePaymentDropdown(forceOpen) {
  const list = document.getElementById('paymentMethodsGrid');
  const trigger = document.getElementById('coPayTriggerBtn');
  const chev = document.getElementById('coPayChevron');
  if (!list || !trigger) return;
  const open = typeof forceOpen === 'boolean' ? forceOpen : list.style.display === 'none';
  list.style.display = open ? 'flex' : 'none';
  trigger.setAttribute('aria-expanded', open ? 'true' : 'false');
  trigger.classList.toggle('open', open);
  if (chev) chev.classList.toggle('open', open);
}

function onToggleSavePaymentPref() {
  const chk = document.getElementById('coSavePaymentCheck');
  if (!chk) return;
  localStorage.setItem('fs_save_payment_pref', chk.checked ? 'true' : 'false');
  if (chk.checked && state.selectedPayment) {
    localStorage.setItem('fs_preferred_payment', state.selectedPayment);
  } else {
    localStorage.removeItem('fs_preferred_payment');
  }
}

function updateCheckoutSubmitButton() {
  const btn = document.getElementById('placeOrderBtn');
  if (!btn) return;
  const zipEl = document.getElementById('custZip');
  const sum = getCartSummary(zipEl ? zipEl.value : '');
  const priceTxt = fmtPrice(sum.total);
  const pay = state.selectedPayment || 'cash';

  btn.className = 'btn-primary co-submit-btn';

  if (pay === 'apple_pay') {
    btn.classList.add('co-btn-apple');
    btn.innerHTML = `<span class="co-brand-btn-inner"><svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true"><path d="M16.4 12.7c0-2 1.6-3 1.7-3.1-.9-1.4-2.4-1.6-2.9-1.6-1.2-.1-2.4.7-3 .7-.6 0-1.6-.7-2.6-.7-1.3 0-2.6.8-3.3 2-1.4 2.4-.4 6 1 8 .7 1 1.5 2 2.5 2 1 0 1.4-.6 2.6-.6 1.2 0 1.5.6 2.6.6 1.1 0 1.8-1 2.4-2 .8-1.1 1.1-2.2 1.1-2.3-.1 0-2.1-.8-2.1-3zM14.4 6.5c.6-.7 1-1.7.9-2.7-.9 0-1.9.6-2.5 1.3-.5.6-1 1.6-.9 2.6 1 .1 2-.5 2.5-1.2z"/></svg><span style="font-size:17px;font-weight:700;letter-spacing:-0.02em;">Pay</span><span class="co-btn-sep">·</span><span>${priceTxt}</span></span>`;
    return;
  }

  if (pay === 'google_pay') {
    btn.classList.add('co-btn-gpay');
    btn.innerHTML = `<span class="co-brand-btn-inner"><span class="co-gpay-pill"><svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path fill="#4285F4" d="M21.8 12.2c0-.7-.1-1.4-.2-2H12v3.8h5.5c-.2 1.2-1 2.3-2.1 3v2.5h3.4c2-1.8 3-4.5 3-7.3z"/><path fill="#34A853" d="M12 22c2.8 0 5.1-.9 6.8-2.5l-3.4-2.5c-.9.6-2.1 1-3.4 1-2.6 0-4.9-1.8-5.7-4.2H2.8v2.6C4.5 19.7 8 22 12 22z"/><path fill="#FBBC05" d="M6.3 13.8c-.2-.6-.3-1.2-.3-1.8s.1-1.2.3-1.8V7.6H2.8C2.1 9 1.8 10.4 1.8 12s.3 3 1 4.4l3.5-2.6z"/><path fill="#EA4335" d="M12 6c1.5 0 2.9.5 3.9 1.5l2.9-2.9C17.1 3 14.8 2 12 2 8 2 4.5 4.3 2.8 7.6l3.5 2.6C7.1 7.8 9.4 6 12 6z"/></svg></span><span style="font-size:16px;font-weight:700;">Pay</span><span class="co-btn-sep">·</span><span>${priceTxt}</span></span>`;
    return;
  }

  if (pay === 'paypal') {
    btn.classList.add('co-btn-paypal');
    btn.innerHTML = `<span class="co-brand-btn-inner"><span class="co-pp-word"><span class="pp-dark">Pay</span><span class="pp-light">Pal</span></span><span class="co-btn-sep">·</span><span style="color:#003087;font-weight:800;">${priceTxt}</span></span>`;
    return;
  }

  if (pay === 'klarna') {
    btn.classList.add('co-btn-klarna');
    btn.innerHTML = `<span class="co-brand-btn-inner"><strong style="font-size:17px;font-weight:900;letter-spacing:-0.03em;">Klarna.</strong><span class="co-btn-sep">·</span><span>${priceTxt}</span></span>`;
    return;
  }

  if (pay === 'stripe' || pay === 'visa_mastercard') {
    btn.innerHTML = `<span class="co-brand-btn-inner"><svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg><span>Sicher bezahlen · ${priceTxt}</span></span>`;
    return;
  }

  btn.innerHTML = `<span class="co-brand-btn-inner"><span>Bestellen &amp; bezahlen · ${priceTxt}</span></span>`;
}

function selectPayment(id) {
  state.selectedPayment = id;
  const saveChk = document.getElementById('coSavePaymentCheck');
  if (!saveChk || saveChk.checked) {
    localStorage.setItem('fs_preferred_payment', id);
  }
  togglePaymentDropdown(false);
  renderPaymentMethods();
}

async function submitOrder(e) {
  e.preventDefault();
  const errEl = document.getElementById('checkoutError');
  errEl.textContent = '';

  const nameVal = document.getElementById('custName').value.trim();
  const phoneCheckVal = document.getElementById('custPhone').value.trim();
  if (!nameVal || !phoneCheckVal) {
    toggleCheckoutDetailsEditor(true);
    errEl.textContent = 'Bitte geben Sie Ihren Namen und Ihre Telefonnummer an.';
    return;
  }

  const zip = document.getElementById('custZip').value;
  const typedStreet = document.getElementById('custStreetInput').value.trim();
  const houseNo = document.getElementById('custHouseNo').value.trim();
  let matchedStreet = '';

  if (state.orderMode === 'delivery') {
    const allowedList = state.streetsCache[zip] || [];
    matchedStreet = allowedList.find((s) => s.toLowerCase() === typedStreet.toLowerCase()) || '';
    if (!zip || !matchedStreet) {
      toggleCheckoutDetailsEditor(true);
      errEl.textContent =
        'Bitte wählen Sie eine gültige PLZ und eine freigegebene Straße aus der Liste aus.';
      return;
    }
    if (!houseNo) {
      toggleCheckoutDetailsEditor(true);
      errEl.textContent = 'Bitte geben Sie Ihre Hausnummer an.';
      return;
    }
    const { subtotal, minOrder } = getCartSummary(zip);
    if (subtotal < minOrder) {
      errEl.textContent = `Der Mindestbestellwert für PLZ ${zip} beträgt ${fmtPrice(minOrder)} (aktuell ${fmtPrice(subtotal)}).`;
      return;
    }
  }

  const btn = document.getElementById('placeOrderBtn');
  btn.disabled = true;
  btn.textContent = 'Wird gesendet...';

  try {
    const phoneVal = document.getElementById('custPhone').value.trim();
    if (state.settings && state.settings.otp_enabled === 'true') {
      if (!state.otpToken || state.otpVerifiedPhone !== phoneVal) {
        errEl.textContent = 'Bitte bestätigen Sie zuerst Ihre Handynummer mit dem SMS-Code (OTP).';
        btn.disabled = false;
        btn.textContent = 'Zahlungspflichtig bestellen';
        return;
      }
    }

    const cust = {
      name: document.getElementById('custName').value.trim(),
      phone: phoneVal,
      email: document.getElementById('custEmail').value.trim(),
      street_name: matchedStreet,
      house_number: houseNo,
      street: matchedStreet ? `${matchedStreet} ${houseNo}` : '',
      zip: state.orderMode === 'delivery' ? zip : '',
      city: document.getElementById('custCity').value.trim() || 'Bremen',
      floor: document.getElementById('custFloor').value.trim(),
    };
    localStorage.setItem('fs_customer', JSON.stringify(cust));
    updateAddressLabel();

    const payload = {
      order_type: state.orderMode,
      customer_name: cust.name,
      customer_phone: cust.phone,
      customer_email: cust.email,
      street_name: cust.street_name,
      house_number: cust.house_number,
      street: cust.street,
      zip_code: cust.zip,
      city: cust.city,
      floor_bell: cust.floor,
      notes: document.getElementById('custNotes').value.trim(),
      requested_time: document.getElementById('custTime').value,
      payment_method: state.selectedPayment,
      payment_ref: '',
      otp_token: state.otpToken || '',
      save_profile: Boolean(
        state.customerProfile &&
          document.getElementById('checkoutSaveProfileCheck') &&
          document.getElementById('checkoutSaveProfileCheck').checked
      ),
      items: state.cart.map((ci) => ({
        item_id: ci.item_id,
        item_name: ci.item_name,
        variant_id: ci.variant_id,
        quantity: ci.quantity,
        extra_ids: ci.extra_ids,
        item_note: ci.item_note,
        offer_id: ci.offer_id,
        selections: ci.selections,
      })), 
    };

    const orderHeaders = { 'Content-Type': 'application/json' };
    if (state.customerToken) {
      orderHeaders['x-customer-token'] = state.customerToken;
    }

    // Echter Stripe Live Checkout (wenn im Admin ein Stripe Secret Key sk_live_ / sk_test_ hinterlegt ist)
    if (state.selectedPayment === 'stripe' && state.settings && state.settings.stripe_live_ready === 'true') {
      btn.textContent = 'Weiter zu Stripe...';
      const stripeRes = await fetch('/api/payments/stripe/checkout', {
        method: 'POST',
        headers: orderHeaders,
        body: JSON.stringify(payload),
      });
      const stripeData = await stripeRes.json();
      if (!stripeRes.ok) {
        throw new Error(stripeData.error || 'Stripe-Bezahlung konnte nicht gestartet werden.');
      }
      if (stripeData.mode === 'stripe_checkout' && stripeData.checkoutUrl) {
        try {
          sessionStorage.setItem(
            'fs_stripe_pending',
            JSON.stringify({ sessionId: stripeData.sessionId, payload })
          );
        } catch (_e) {}
        window.location.href = stripeData.checkoutUrl;
        return;
      }
    }

    let paymentRef = '';
    if (ONLINE_PAYMENT_IDS.includes(state.selectedPayment)) {
      const { total } = getCartSummary(zip);
      const payRes = await fetch('/api/payments/prepare', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ method: state.selectedPayment, amount: total }),
      });
      const payData = await payRes.json();
      if (!payRes.ok) throw new Error(payData.error || 'Zahlung fehlgeschlagen.');
      paymentRef = payData.reference || '';
    }
    payload.payment_ref = paymentRef;

    const res = await fetch('/api/orders', {
      method: 'POST',
      headers: orderHeaders,
      body: JSON.stringify(payload),
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error || 'Bestellung konnte nicht übermittelt werden.');
    }

    state.cart = [];
    state.phoneMatchedReward = null;
    saveCart();
    renderCart();
    localStorage.setItem('fs_last_order', data.order.order_number);
    closeModal('checkoutModalBackdrop');
    if (state.customerToken) {
      loadCustomerSession();
    }
    showOrderTracker(data.order);
  } catch (err) {
    errEl.textContent = err.message;
  } finally {
    btn.disabled = false;
    updateCheckoutSubmitButton();
  }
}

async function handleStripeReturnFromUrl() {
  const params = new URLSearchParams(window.location.search);
  const sessionId = params.get('stripe_session_id');
  const canceled = params.get('stripe_cancel');

  if (!sessionId && !canceled) return;

  // URL sofort sauber aufräumen
  try {
    const cleanUrl = window.location.pathname + window.location.hash;
    window.history.replaceState({}, document.title, cleanUrl);
  } catch (_e) {}

  if (canceled) {
    if (typeof showToast === 'function') {
      showToast('Online-Zahlung abgebrochen – dein Warenkorb ist weiterhin gespeichert.');
    }
    return;
  }

  if (sessionId) {
    try {
      const verRes = await fetch('/api/payments/stripe/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ session_id: sessionId }),
      });
      const verData = await verRes.json();
      if (!verRes.ok) {
        throw new Error(verData.error || 'Stripe-Zahlung konnte nicht bestätigt werden.');
      }

      if (verData.already_completed && verData.order) {
        state.cart = [];
        saveCart();
        renderCart();
        localStorage.setItem('fs_last_order', verData.order.order_number);
        showOrderTracker(verData.order);
        return;
      }

      let pendingPayload = verData.payload || null;
      if (!pendingPayload) {
        try {
          const saved = JSON.parse(sessionStorage.getItem('fs_stripe_pending') || 'null');
          if (saved && saved.payload) pendingPayload = saved.payload;
        } catch (_e) {}
      }
      if (!pendingPayload) {
        throw new Error('Bestelldaten für diese Stripe-Zahlung nicht gefunden. Bitte im Laden anrufen.');
      }

      pendingPayload.payment_method = 'stripe';
      pendingPayload.payment_ref = verData.payment_ref;

      const orderHeaders = { 'Content-Type': 'application/json' };
      if (state.customerToken) {
        orderHeaders['x-customer-token'] = state.customerToken;
      }
      const ordRes = await fetch('/api/orders', {
        method: 'POST',
        headers: orderHeaders,
        body: JSON.stringify(pendingPayload),
      });
      const ordData = await ordRes.json();
      if (!ordRes.ok) {
        throw new Error(ordData.error || 'Bestellung nach Stripe-Zahlung konnte nicht gespeichert werden.');
      }

      try {
        sessionStorage.removeItem('fs_stripe_pending');
      } catch (_e) {}
      state.cart = [];
      state.phoneMatchedReward = null;
      saveCart();
      renderCart();
      localStorage.setItem('fs_last_order', ordData.order.order_number);
      if (state.customerToken) {
        loadCustomerSession();
      }
      showOrderTracker(ordData.order);
    } catch (err) {
      if (typeof showToast === 'function') {
        showToast(err.message || 'Fehler bei Stripe-Zahlungsbestätigung.');
      } else {
        alert(err.message || 'Fehler bei Stripe-Zahlungsbestätigung.');
      }
    }
  }
}

// ============================================================
// LIVE ORDER STATUS TRACKER (SSE) – NUR FÜR ANGEMELDETE KUNDEN + FESTES FS- PREFIX
// ============================================================
function extractOrderDigits(raw) {
  return String(raw || '')
    .toUpperCase()
    .replace(/^#?\s*FS-?/i, '')
    .replace(/\D+/g, '')
    .slice(0, 10);
}

function sanitizeOrderNoInput(inp) {
  if (!inp) return;
  const clean = extractOrderDigits(inp.value);
  if (inp.value !== clean) inp.value = clean;
}

function openTrackOrderModal(prefillNo = '') {
  const body = document.getElementById('trackModalBody');
  const isLoggedIn = Boolean(state.customerToken && state.customerProfile);

  if (!isLoggedIn) {
    body.innerHTML = `
      <div class="track-login-gate">
        <div class="track-login-gate-ico">
          <svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="11" width="18" height="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/></svg>
        </div>
        <h4>Anmeldung erforderlich</h4>
        <p>Aus Datenschutzgründen können nur angemeldete Kunden ihren Live-Bestellstatus einsehen.</p>
        <div style="display:flex;gap:10px;justify-content:center;flex-wrap:wrap;">
          <button type="button" class="btn-primary" style="width:auto;padding:11px 22px;" onclick="closeTrackModal(); openCustomerModal('login');">Jetzt anmelden</button>
          <button type="button" class="btn-secondary" style="width:auto;padding:11px 18px;" onclick="closeTrackModal(); openCustomerModal('register');">Registrieren</button>
        </div>
      </div>
    `;
    document.getElementById('trackModalBackdrop').classList.add('open');
    return;
  }

  const lastDigits = extractOrderDigits(prefillNo || localStorage.getItem('fs_last_order') || '');
  body.innerHTML = `
    <div class="fs-order-search-row" style="margin-bottom:16px;">
      <div class="fs-order-input-group">
        <span class="fs-order-prefix" aria-hidden="true">FS-</span>
        <input id="trackOrderInput" type="text" inputmode="numeric" pattern="[0-9]*" maxlength="10" value="${escapeHtml(lastDigits)}" placeholder="1001" oninput="sanitizeOrderNoInput(this)" onkeydown="if(event.key==='Enter'){event.preventDefault();lookupOrder();}" />
      </div>
      <button type="button" class="btn-primary fs-order-go-btn" onclick="lookupOrder()">Status prüfen</button>
    </div>
    <div id="trackOrderResult"></div>
  `;
  document.getElementById('trackModalBackdrop').classList.add('open');
  if (lastDigits) lookupOrder();
}

async function lookupOrder() {
  const resEl = document.getElementById('trackOrderResult');
  if (!state.customerToken || !state.customerProfile) {
    openTrackOrderModal();
    return;
  }
  const digits = extractOrderDigits(document.getElementById('trackOrderInput')?.value || '');
  if (!digits) {
    if (resEl) resEl.innerHTML = '<p style="color:#b91c1c;">Bitte gib die Ziffern deiner Bestellnummer ein (z. B. 1001).</p>';
    return;
  }
  const num = `FS-${digits}`;
  try {
    const res = await fetch(`/api/orders/${encodeURIComponent(num)}`, {
      headers: { 'x-customer-token': state.customerToken },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      resEl.innerHTML = `<p style="color:#b91c1c;">${escapeHtml(data.error || 'Bestellung nicht gefunden.')}</p>`;
      return;
    }
    renderTrackerContent(data.order, resEl);
    subscribeOrderStream(data.order.order_number, resEl);
  } catch (_e) {
    resEl.innerHTML = '<p style="color:#b91c1c;">Verbindungsfehler.</p>';
  }
}

function showOrderTracker(order) {
  const body = document.getElementById('trackModalBody');
  body.innerHTML = `<div id="trackOrderResult"></div>`;
  const target = document.getElementById('trackOrderResult');
  renderTrackerContent(order, target);
  if (state.customerToken && state.customerProfile) {
    subscribeOrderStream(order.order_number, target);
  }
  document.getElementById('trackModalBackdrop').classList.add('open');
}

function subscribeOrderStream(orderNumber, targetEl) {
  if (state.trackEventSource) {
    state.trackEventSource.close();
  }
  if (!state.customerToken) return;
  const es = new EventSource(
    `/api/orders/${encodeURIComponent(orderNumber)}/stream?customer_token=${encodeURIComponent(state.customerToken)}`
  );
  es.addEventListener('order_updated', (ev) => {
    try {
      const updated = JSON.parse(ev.data);
      renderTrackerContent(updated, targetEl);
    } catch (_e) {}
  });
  state.trackEventSource = es;
}

function closeTrackModal() {
  if (state.trackEventSource) {
    state.trackEventSource.close();
    state.trackEventSource = null;
  }
  closeModal('trackModalBackdrop');
}

let _trackerBandofenUid = 0;
function buildTrackerBandofenHtml() {
  const u = `bo${++_trackerBandofenUid}_`;
  return `
    <div class="tracker-bandofen-wrap" aria-hidden="true">
      <div class="tracker-bandofen-stage">
        <svg class="bandofen-svg" viewBox="0 0 280 70" fill="none" xmlns="http://www.w3.org/2000/svg">
          <defs>
            <linearGradient id="${u}SteelBody" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color="#f1f5f9"/><stop offset="22%" stop-color="#cbd5e1"/>
              <stop offset="55%" stop-color="#94a3b8"/><stop offset="85%" stop-color="#64748b"/>
              <stop offset="100%" stop-color="#334155"/>
            </linearGradient>
            <linearGradient id="${u}FireChamber" x1="0" y1="1" x2="0" y2="0">
              <stop offset="0%" stop-color="#7c2d12"/><stop offset="45%" stop-color="#dc2626"/>
              <stop offset="80%" stop-color="#f97316"/><stop offset="100%" stop-color="#facc15"/>
            </linearGradient>
            <linearGradient id="${u}FlameGrad" x1="0" y1="1" x2="0" y2="0">
              <stop offset="0%" stop-color="#dc2626"/><stop offset="55%" stop-color="#f97316"/>
              <stop offset="100%" stop-color="#fef08a"/>
            </linearGradient>
            <pattern id="${u}BeltMesh" width="12" height="10" patternUnits="userSpaceOnUse">
              <rect width="12" height="10" fill="#334155"/>
              <path d="M0 5 L12 5 M3 0 L3 10 M9 0 L9 10" stroke="#94a3b8" stroke-width="1.3"/>
              <circle cx="6" cy="5" r="1.1" fill="#e2e8f0"/>
            </pattern>
            <clipPath id="${u}ClipIn"><rect x="6" y="12" width="84" height="44"/></clipPath>
            <clipPath id="${u}ClipOut"><rect x="190" y="10" width="86" height="46"/></clipPath>
            <clipPath id="${u}ClipWindow"><rect x="106" y="24" width="68" height="22" rx="4"/></clipPath>
            <clipPath id="${u}ClipBelt"><rect x="10" y="49" width="260" height="9" rx="4.5"/></clipPath>
          </defs>
          <ellipse cx="140" cy="63" rx="126" ry="4" fill="#0f172a" opacity="0.13"/>
          <rect x="10" y="48" width="260" height="11" rx="5.5" fill="#1e293b" stroke="#475569" stroke-width="1.2"/>
          <g clip-path="url(#${u}ClipBelt)"><rect class="belt-track" x="10" y="49.5" width="284" height="8" fill="url(#${u}BeltMesh)"/></g>
          <circle cx="16" cy="53.5" r="4.2" fill="#94a3b8" stroke="#1e293b" stroke-width="1.4"/><circle cx="16" cy="53.5" r="1.4" fill="#0f172a"/>
          <circle cx="264" cy="53.5" r="4.2" fill="#94a3b8" stroke="#1e293b" stroke-width="1.4"/><circle cx="264" cy="53.5" r="1.4" fill="#0f172a"/>
          <g clip-path="url(#${u}ClipIn)">
            <g class="pizza-in p-cycle-1"><ellipse cx="0" cy="46" rx="22" ry="6.2" fill="#fef3c7" stroke="#d6b272" stroke-width="1.2"/><ellipse cx="0" cy="45.6" rx="18.2" ry="4.5" fill="#dc2626"/><ellipse cx="-6" cy="45.2" rx="5" ry="1.8" fill="#fffbeb" opacity="0.92"/><ellipse cx="5" cy="45.8" rx="5.5" ry="1.7" fill="#fffbeb" opacity="0.92"/><ellipse cx="-9" cy="45.5" rx="3.4" ry="1.3" fill="#b91c1c"/><ellipse cx="1" cy="46.4" rx="3.5" ry="1.3" fill="#b91c1c"/><ellipse cx="10" cy="45.2" rx="3.3" ry="1.2" fill="#b91c1c"/></g>
            <g class="pizza-in p-cycle-2"><ellipse cx="0" cy="46" rx="22" ry="6.2" fill="#fef3c7" stroke="#d6b272" stroke-width="1.2"/><ellipse cx="0" cy="45.6" rx="18.2" ry="4.5" fill="#dc2626"/><ellipse cx="-5" cy="45.3" rx="5.2" ry="1.8" fill="#fffbeb" opacity="0.92"/><ellipse cx="6" cy="45.7" rx="5" ry="1.6" fill="#fffbeb" opacity="0.92"/><ellipse cx="-8" cy="45.6" rx="3.4" ry="1.3" fill="#b91c1c"/><ellipse cx="2" cy="44.8" rx="3.5" ry="1.3" fill="#b91c1c"/><ellipse cx="9" cy="46.2" rx="3.3" ry="1.2" fill="#b91c1c"/></g>
          </g>
          <g clip-path="url(#${u}ClipOut)">
            <g class="pizza-out p-cycle-1"><ellipse cx="0" cy="45" rx="26" ry="9" fill="#f97316" opacity="0.22"/><ellipse cx="0" cy="46" rx="22.5" ry="6.4" fill="#d97706" stroke="#92400e" stroke-width="1.2"/><ellipse cx="0" cy="45.4" rx="20.5" ry="5.4" fill="#f59e0b"/><ellipse cx="0" cy="45.3" rx="17.5" ry="4.2" fill="#fbbf24"/><ellipse cx="-9" cy="45.3" rx="3.5" ry="1.3" fill="#991b1b"/><ellipse cx="1" cy="46.2" rx="3.6" ry="1.3" fill="#991b1b"/><ellipse cx="10" cy="45.0" rx="3.4" ry="1.2" fill="#991b1b"/><ellipse cx="-2" cy="44.3" rx="2.2" ry="0.9" fill="#16a34a"/><ellipse cx="6" cy="45.8" rx="2.0" ry="0.8" fill="#16a34a"/><path class="hot-steam st1" d="M-8 38 C-10 32 -6 27 -8 21" stroke="#f97316" stroke-opacity="0.55" stroke-width="1.6" stroke-linecap="round"/><path class="hot-steam st2" d="M0 36 C-2 30 2 25 0 18" stroke="#ea580c" stroke-opacity="0.65" stroke-width="1.8" stroke-linecap="round"/><path class="hot-steam st3" d="M9 38 C7 32 11 27 9 21" stroke="#f97316" stroke-opacity="0.55" stroke-width="1.6" stroke-linecap="round"/></g>
            <g class="pizza-out p-cycle-2"><ellipse cx="0" cy="45" rx="26" ry="9" fill="#f97316" opacity="0.22"/><ellipse cx="0" cy="46" rx="22.5" ry="6.4" fill="#d97706" stroke="#92400e" stroke-width="1.2"/><ellipse cx="0" cy="45.4" rx="20.5" ry="5.4" fill="#f59e0b"/><ellipse cx="0" cy="45.3" rx="17.5" ry="4.2" fill="#fbbf24"/><ellipse cx="-8" cy="45.5" rx="3.5" ry="1.3" fill="#991b1b"/><ellipse cx="2" cy="44.7" rx="3.6" ry="1.3" fill="#991b1b"/><ellipse cx="9" cy="46.0" rx="3.4" ry="1.2" fill="#991b1b"/><ellipse cx="-3" cy="46.0" rx="2.1" ry="0.8" fill="#16a34a"/><ellipse cx="5" cy="44.4" rx="2.0" ry="0.8" fill="#16a34a"/><path class="hot-steam st1" d="M-8 38 C-10 32 -6 27 -8 21" stroke="#f97316" stroke-opacity="0.55" stroke-width="1.6" stroke-linecap="round"/><path class="hot-steam st2" d="M0 36 C-2 30 2 25 0 18" stroke="#ea580c" stroke-opacity="0.65" stroke-width="1.8" stroke-linecap="round"/><path class="hot-steam st3" d="M9 38 C7 32 11 27 9 21" stroke="#f97316" stroke-opacity="0.55" stroke-width="1.6" stroke-linecap="round"/></g>
          </g>
          <path d="M114 9 L166 9 L174 15 L106 15 Z" fill="#64748b" stroke="#334155" stroke-width="1.2"/>
          <rect x="86" y="14" width="108" height="40" rx="6" fill="url(#${u}SteelBody)" stroke="#334155" stroke-width="1.5"/>
          <rect x="84" y="34" width="6" height="17" rx="2" fill="#7c2d12"/><rect x="85" y="36" width="4" height="14" rx="1.5" fill="#f97316" class="heat-glow"/>
          <rect x="190" y="34" width="6" height="17" rx="2" fill="#7c2d12"/><rect x="191" y="36" width="4" height="14" rx="1.5" fill="#f97316" class="heat-glow"/>
          <rect x="163" y="17" width="26" height="9" rx="2" fill="#0f172a" stroke="#334155" stroke-width="0.8"/>
          <text x="176" y="23.8" text-anchor="middle" font-family="monospace" font-size="6.4" font-weight="700" fill="#fb923c">320°C</text>
          <circle cx="95" cy="21.5" r="2.2" fill="#ef4444" class="oven-led"/>
          <text x="101" y="23.5" font-family="system-ui, sans-serif" font-size="6.2" font-weight="800" fill="#1e293b" letter-spacing="0.4">FEUERSTEIN</text>
          <rect x="104" y="28" width="72" height="21" rx="4" fill="#1c110d" stroke="#334155" stroke-width="1.5"/>
          <g clip-path="url(#${u}ClipWindow)">
            <rect x="104" y="28" width="72" height="21" fill="url(#${u}FireChamber)" opacity="0.42" class="heat-glow"/>
            <g class="pizza-inside p-cycle-1"><ellipse cx="0" cy="45" rx="20" ry="5.2" fill="#f59e0b" stroke="#92400e" stroke-width="1"/><ellipse cx="0" cy="44.6" rx="16" ry="3.6" fill="#fbbf24"/><ellipse cx="-6" cy="44.5" rx="3" ry="1.1" fill="#b91c1c"/><ellipse cx="4" cy="44.8" rx="3" ry="1.1" fill="#b91c1c"/></g>
            <g class="pizza-inside p-cycle-2"><ellipse cx="0" cy="45" rx="20" ry="5.2" fill="#f59e0b" stroke="#92400e" stroke-width="1"/><ellipse cx="0" cy="44.6" rx="16" ry="3.6" fill="#fbbf24"/><ellipse cx="-5" cy="44.6" rx="3" ry="1.1" fill="#b91c1c"/><ellipse cx="6" cy="44.4" rx="3" ry="1.1" fill="#b91c1c"/></g>
            <path class="bo-flame fl1" d="M110 48 C108 41 112 34 116 30 C116 36 121 38 119 48 Z" fill="url(#${u}FlameGrad)"/>
            <path class="bo-flame fl2" d="M124 48 C121 39 127 31 132 27 C131 35 137 37 135 48 Z" fill="url(#${u}FlameGrad)"/>
            <path class="bo-flame fl3" d="M141 48 C138 40 144 31 149 28 C148 35 154 38 152 48 Z" fill="url(#${u}FlameGrad)"/>
            <path class="bo-flame fl4" d="M157 48 C155 41 160 33 165 30 C164 36 169 39 167 48 Z" fill="url(#${u}FlameGrad)"/>
            <rect x="108" y="29" width="64" height="2.2" rx="1" fill="#fb923c" class="heat-glow"/>
          </g>
          <path d="M108 31 L122 31 L114 46 L108 46 Z" fill="#ffffff" opacity="0.1"/>
        </svg>
      </div>
      <div class="tracker-bandofen-caption">🔥 Frisch im 320 °C Bandofen – deine Bestellung wird gerade gebacken!</div>
    </div>
  `;
}

function buildTrackerPickupWalkHtml() {
  const u = `pw${++_trackerBandofenUid}_`;
  return `
    <div class="tracker-bandofen-wrap" aria-hidden="true">
      <div class="tracker-anim-stage">
        <svg class="tracker-anim-svg" viewBox="0 0 280 74" fill="none" xmlns="http://www.w3.org/2000/svg">
          <defs>
            <linearGradient id="${u}Sky" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color="#fff7ed"/><stop offset="100%" stop-color="#ffffff"/>
            </linearGradient>
            <linearGradient id="${u}Awning" x1="0" y1="0" x2="1" y2="0">
              <stop offset="0%" stop-color="#ea580c"/><stop offset="50%" stop-color="#f97316"/><stop offset="100%" stop-color="#ea580c"/>
            </linearGradient>
            <clipPath id="${u}RoadClip"><rect x="6" y="54" width="268" height="14" rx="5"/></clipPath>
            <clipPath id="${u}StageClip"><rect x="6" y="4" width="268" height="64" rx="8"/></clipPath>
          </defs>
          <rect x="6" y="4" width="268" height="64" rx="8" fill="url(#${u}Sky)"/>
          <!-- Pizzeria Feuerstein Laden rechts -->
          <g transform="translate(194, 12)">
            <rect x="0" y="10" width="72" height="36" rx="4" fill="#ffffff" stroke="#e2e8f0" stroke-width="1.3"/>
            <rect x="-3" y="8" width="78" height="10" rx="3" fill="url(#${u}Awning)"/>
            <text x="36" y="15.2" text-anchor="middle" fill="#ffffff" font-size="6.4" font-weight="800" font-family="system-ui,sans-serif">FEUERSTEIN</text>
            <rect x="8" y="23" width="24" height="15" rx="2.5" fill="#fef3c7" stroke="#f59e0b" stroke-width="1"/>
            <rect x="40" y="22" width="19" height="24" rx="2.5" fill="#fff7ed" stroke="#ea580c" stroke-width="1.2"/>
            <circle cx="55" cy="34" r="1.4" fill="#ea580c"/>
          </g>
          <!-- Gehweg -->
          <rect x="6" y="54" width="268" height="14" rx="5" fill="#e2e8f0"/>
          <g clip-path="url(#${u}RoadClip)">
            <g class="walk-road-dashes" stroke="#cbd5e1" stroke-width="2" stroke-linecap="round">
              <line x1="0" y1="61" x2="14" y2="61"/><line x1="28" y1="61" x2="42" y2="61"/>
              <line x1="56" y1="61" x2="70" y2="61"/><line x1="84" y1="61" x2="98" y2="61"/>
              <line x1="112" y1="61" x2="126" y2="61"/><line x1="140" y1="61" x2="154" y2="61"/>
              <line x1="168" y1="61" x2="182" y2="61"/><line x1="196" y1="61" x2="210" y2="61"/>
              <line x1="224" y1="61" x2="238" y2="61"/><line x1="252" y1="61" x2="266" y2="61"/>
              <line x1="280" y1="61" x2="294" y2="61"/>
            </g>
          </g>
          <!-- Laufender Mann zum Abholen -->
          <g clip-path="url(#${u}StageClip)">
            <g class="walk-man-travel">
              <ellipse cx="46" cy="58" rx="13" ry="2.8" fill="#0f172a" opacity="0.16"/>
              <g class="walk-man-body">
                <!-- Hinteres Bein -->
                <g class="walk-leg-back">
                  <path d="M44 41 L39 55 L44 56" stroke="#1e293b" stroke-width="4.2" stroke-linecap="round" stroke-linejoin="round"/>
                </g>
                <!-- Vorderes Bein -->
                <g class="walk-leg-front">
                  <path d="M47 41 L53 55 L58 55" stroke="#0f172a" stroke-width="4.2" stroke-linecap="round" stroke-linejoin="round"/>
                </g>
                <!-- Oberkörper (Feuer-Orange Hoodie/Shirt) -->
                <rect x="40" y="24" width="11.5" height="18.5" rx="5" fill="#ea580c"/>
                <!-- Kopf & Haare -->
                <circle cx="46.5" cy="17.5" r="5.5" fill="#fdba74"/>
                <path d="M41.5 16.5 C42 11.5 51.5 11.5 52 16.2 C49 14.2 44 14.2 41.5 16.5 Z" fill="#1e293b"/>
                <circle cx="49" cy="17.3" r="0.9" fill="#0f172a"/>
                <!-- Schwingender Arm mit heißem Pizzakarton / Abholtasche -->
                <g class="walk-arm-front">
                  <path d="M46 28 L55 34 L63 32" stroke="#c2410c" stroke-width="3.4" stroke-linecap="round" stroke-linejoin="round"/>
                  <!-- Dampfender Feuerstein Pizzakarton -->
                  <rect x="57" y="27" width="18" height="4.8" rx="1.4" fill="#ffffff" stroke="#ea580c" stroke-width="1.2"/>
                  <line x1="60" y1="29.4" x2="72" y2="29.4" stroke="#f97316" stroke-width="1.1"/>
                  <path class="hot-steam st1" d="M62 25 C61 21 64 19 62 15" stroke="#f97316" stroke-width="1.2" stroke-linecap="round"/>
                  <path class="hot-steam st2" d="M69 25 C68 21 71 19 69 15" stroke="#ea580c" stroke-width="1.2" stroke-linecap="round"/>
                </g>
              </g>
            </g>
          </g>
        </svg>
      </div>
      <div class="tracker-bandofen-caption">🚶‍♂️ Deine Bestellung ist abholbereit – ab zur Pizzeria Feuerstein!</div>
    </div>
  `;
}

function buildTrackerFerrariDeliveryHtml() {
  const u = `ay${++_trackerBandofenUid}_`;
  return `
    <div class="tracker-bandofen-wrap" aria-hidden="true">
      <div class="tracker-anim-stage">
        <svg class="tracker-anim-svg" viewBox="0 0 280 74" fill="none" xmlns="http://www.w3.org/2000/svg">
          <defs>
            <linearGradient id="${u}AygoBody" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stop-color="#ffffff"/>
              <stop offset="58%" stop-color="#f8fafc"/>
              <stop offset="100%" stop-color="#e2e8f0"/>
            </linearGradient>
            <linearGradient id="${u}FireAccent" x1="0" y1="0" x2="1" y2="0">
              <stop offset="0%" stop-color="#dc2626"/>
              <stop offset="55%" stop-color="#f97316"/>
              <stop offset="100%" stop-color="#ea580c"/>
            </linearGradient>
            <linearGradient id="${u}Glass" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0%" stop-color="#334155"/><stop offset="100%" stop-color="#0f172a"/>
            </linearGradient>
            <linearGradient id="${u}Headlight" x1="0" y1="0" x2="1" y2="0">
              <stop offset="0%" stop-color="#fef08a" stop-opacity="0.88"/>
              <stop offset="100%" stop-color="#fef08a" stop-opacity="0"/>
            </linearGradient>
            <clipPath id="${u}RoadClip"><rect x="6" y="51" width="268" height="17" rx="6"/></clipPath>
            <clipPath id="${u}StageClip"><rect x="6" y="3" width="268" height="65" rx="8"/></clipPath>
          </defs>
          <!-- Straße -->
          <rect x="6" y="3" width="268" height="65" rx="8" fill="#fffaf5"/>
          <rect x="6" y="51" width="268" height="17" rx="6" fill="#1e293b"/>
          <g clip-path="url(#${u}RoadClip)">
            <g class="ferrari-road-dashes" stroke="#facc15" stroke-width="2.4" stroke-linecap="round">
              <line x1="0" y1="59.5" x2="22" y2="59.5"/><line x1="44" y1="59.5" x2="66" y2="59.5"/>
              <line x1="88" y1="59.5" x2="110" y2="59.5"/><line x1="132" y1="59.5" x2="154" y2="59.5"/>
              <line x1="176" y1="59.5" x2="198" y2="59.5"/><line x1="220" y1="59.5" x2="242" y2="59.5"/>
              <line x1="264" y1="59.5" x2="286" y2="59.5"/><line x1="308" y1="59.5" x2="330" y2="59.5"/>
            </g>
          </g>
          <!-- Kompakter Toyota Aygo Lieferwagen mit Pizzeria-Feuerstein-Logo -->
          <g clip-path="url(#${u}StageClip)">
            <g class="ferrari-car-group">
              <!-- Flotte Fahrtwind-Linien -->
              <line class="ferrari-speed-line" x1="24" y1="24" x2="54" y2="24" stroke="#f97316" stroke-width="2" stroke-linecap="round"/>
              <line class="ferrari-speed-line sl2" x1="14" y1="34" x2="50" y2="34" stroke="#ef4444" stroke-width="1.8" stroke-linecap="round"/>
              <line class="ferrari-speed-line sl3" x1="28" y1="43" x2="56" y2="43" stroke="#fb923c" stroke-width="1.6" stroke-linecap="round"/>
              <!-- Bodenschatten -->
              <ellipse cx="114" cy="54.5" rx="45" ry="3.5" fill="#0f172a" opacity="0.28"/>
              <g class="ferrari-chassis">
                <!-- Scheinwerfer-Lichtkegel -->
                <polygon points="154,39 196,32 196,49 154,44.5" fill="url(#${u}Headlight)"/>
                <!-- Beleuchtetes FEUERSTEIN Dachschild (Liefer-Topper) -->
                <rect x="92" y="10" width="38" height="9.5" rx="3" fill="url(#${u}FireAccent)" stroke="#ffffff" stroke-width="1"/>
                <text x="111" y="16.8" text-anchor="middle" fill="#ffffff" font-size="5.6" font-weight="900" font-family="system-ui,sans-serif" letter-spacing="0.2">FEUERSTEIN</text>
                <!-- Typische kompakte Toyota Aygo Steilheck-Silhouette (rundes Dach, kurze Haube, steiles Heck!) -->
                <path d="M70 48 L70 33 C70 25 76 19.5 88 19.5 L118 19.5 C127 19.5 135 24.5 141 32 L152 35 C157 36.5 159 40 159 44.5 L159 48 Z" fill="url(#${u}AygoBody)" stroke="#334155" stroke-width="1.3"/>
                <!-- Typisches schwarzes Aygo-Dach & X-Front-Stoßstange -->
                <path d="M78 21.5 C83 19.8 119 19.8 125 22 L123 24 L80 24 Z" fill="#0f172a"/>
                <path d="M148 34.5 L158 38.5 L158 47.5 L146 47.5 Z" fill="#111827"/>
                <!-- Schwarze Aygo-Fensterlinie (hinteres + vorderes Seitenfenster) -->
                <path d="M76 32.5 L77 25.5 C78 23.5 82 22.8 89 22.8 L103 22.8 L103 32.5 Z" fill="url(#${u}Glass)"/>
                <path d="M106 22.8 L119 22.8 C126 22.8 132 26.2 137 32.5 L106 32.5 Z" fill="url(#${u}Glass)"/>
                <!-- Kleiner Fenster-Glanz -->
                <path d="M111 23.8 L118 23.8 L115 31.2 L108 31.2 Z" fill="#ffffff" opacity="0.24"/>
                <!-- Feuer-Orange Renn-/Firmenstreifen unten an der Tür -->
                <rect x="72" y="44" width="76" height="3.2" rx="1.4" fill="url(#${u}FireAccent)"/>
                <!-- Großes PIZZERIA FEUERSTEIN Logo-Wappen mit Flamme auf der Aygo-Tür! -->
                <rect x="86" y="34.2" width="44" height="9.2" rx="3" fill="#fff7ed" stroke="#ea580c" stroke-width="0.9"/>
                <path d="M90.5 41.2 C89.3 39.6 90.2 37.3 91.8 36.1 C91.7 37.4 93.1 37.8 92.8 39.5 C93.5 38.9 93.8 37.9 93.5 37.2 C94.6 38.1 94.7 40.3 93.2 41.3 C92.3 41.9 91.1 41.8 90.5 41.2 Z" fill="#ea580c"/>
                <text x="112.5" y="40.5" text-anchor="middle" fill="#dc2626" font-size="5.3" font-weight="900" font-family="system-ui,sans-serif">FEUERSTEIN</text>
                <!-- Typisches Aygo-Hecklicht & LED-Scheinwerfer -->
                <path d="M70.5 27 L73 27 L73 36 L70.5 36 Z" fill="#ef4444"/>
                <path d="M148 36.2 L156 38.2 L154.5 41 L147.2 39 Z" fill="#fef08a"/>
                <!-- Kleines Toyota-Oval an der Nase -->
                <ellipse cx="156.5" cy="43" rx="2" ry="1.3" fill="none" stroke="#e2e8f0" stroke-width="0.8"/>
              </g>
              <!-- Hinterrad Aygo -->
              <g class="ferrari-wheel">
                <circle cx="85" cy="48.5" r="7.8" fill="#0f172a" stroke="#334155" stroke-width="1.3"/>
                <circle cx="85" cy="48.5" r="4.5" fill="#e2e8f0"/>
                <line x1="85" y1="44.2" x2="85" y2="52.8" stroke="#475569" stroke-width="1.2"/>
                <line x1="80.7" y1="48.5" x2="89.3" y2="48.5" stroke="#475569" stroke-width="1.2"/>
                <circle cx="85" cy="48.5" r="1.4" fill="#ea580c"/>
              </g>
              <!-- Vorderrad Aygo -->
              <g class="ferrari-wheel">
                <circle cx="139" cy="48.5" r="7.8" fill="#0f172a" stroke="#334155" stroke-width="1.3"/>
                <circle cx="139" cy="48.5" r="4.5" fill="#e2e8f0"/>
                <line x1="139" y1="44.2" x2="139" y2="52.8" stroke="#475569" stroke-width="1.2"/>
                <line x1="134.7" y1="48.5" x2="143.3" y2="48.5" stroke="#475569" stroke-width="1.2"/>
                <circle cx="139" cy="48.5" r="1.4" fill="#ea580c"/>
              </g>
            </g>
          </g>
        </svg>
      </div>
      <div class="tracker-bandofen-caption">🚗 Unser Bote ist unterwegs zu dir!</div>
    </div>
  `;
}

function buildOrderStatusAnimationHtml(order) {
  if (!order) return '';
  const st = String(order.status || '').toLowerCase();
  if (st === 'accepted' || st === 'preparing') {
    return buildTrackerBandofenHtml();
  }
  if (st === 'delivering' || st === 'ready') {
    return order.order_type === 'pickup'
      ? buildTrackerPickupWalkHtml()
      : buildTrackerFerrariDeliveryHtml();
  }
  return '';
}

function buildWhatsAppStatusUrl(orderNumber, statusLabel) {
  const s = state.settings || {};
  if (s.whatsapp_chat_enabled === 'false') return '';
  const raw = String(s.whatsapp_number || s.phone || '0421 82878735').trim();
  let digits = raw.replace(/[^\d+]/g, '');
  if (!digits) return '';
  if (digits.startsWith('+')) digits = digits.slice(1);
  else if (digits.startsWith('00')) digits = digits.slice(2);
  else if (digits.startsWith('0')) digits = '49' + digits.slice(1);
  if (digits.length < 7) return '';
  const restName = s.restaurant_name || 'Pizzeria Feuerstein';
  const msg = orderNumber
    ? `Hallo ${restName}, ich habe eine Frage zu meinem Bestellstatus für Bestellung #${orderNumber}${statusLabel ? ` (aktuell: ${statusLabel})` : ''}.`
    : `Hallo ${restName}, ich habe eine Frage zu meinem Bestellstatus.`;
  return `https://wa.me/${digits}?text=${encodeURIComponent(msg)}`;
}

const WHATSAPP_SVG_ICON = `<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M20.52 3.48A11.86 11.86 0 0 0 12.06 0C5.49 0 .14 5.35.14 11.92c0 2.1.55 4.15 1.59 5.96L0 24l6.28-1.65a11.86 11.86 0 0 0 5.77 1.47h.01c6.57 0 11.92-5.35 11.92-11.92 0-3.18-1.24-6.17-3.46-8.42zm-8.46 18.33h-.01a9.86 9.86 0 0 1-5.03-1.38l-.36-.21-3.73.98 1-3.64-.24-.37a9.86 9.86 0 0 1-1.52-5.27c0-5.45 4.44-9.89 9.9-9.89 2.64 0 5.13 1.03 7 2.9a9.82 9.82 0 0 1 2.9 7c0 5.46-4.44 9.88-9.91 9.88zm5.43-7.41c-.3-.15-1.76-.87-2.03-.97-.27-.1-.47-.15-.67.15-.2.3-.77.97-.94 1.17-.17.2-.35.22-.65.07-.3-.15-1.26-.46-2.4-1.48-.89-.79-1.49-1.77-1.66-2.07-.17-.3-.02-.46.13-.61.13-.13.3-.35.45-.52.15-.17.2-.3.3-.5.1-.2.05-.37-.02-.52-.07-.15-.67-1.61-.92-2.21-.24-.58-.49-.5-.67-.51h-.57c-.2 0-.52.07-.8.37-.27.3-1.04 1.02-1.04 2.49s1.07 2.89 1.22 3.09c.15.2 2.1 3.21 5.09 4.5.71.31 1.27.49 1.7.63.71.23 1.36.2 1.87.12.57-.09 1.76-.72 2.01-1.41.25-.7.25-1.29.17-1.41-.07-.12-.27-.2-.57-.35z"/></svg>`;

function isOrderActiveStatus(status) {
  const st = String(status || '').toLowerCase();
  return st === 'new' || st === 'accepted' || st === 'preparing' || st === 'ready' || st === 'delivering';
}

function renderTrackerContent(order, targetEl) {
  // Status live in state.customerOrders spiegeln, damit der Bestellungen-Badge sofort verschwindet, sobald abgeschlossen!
  if (order && order.order_number && Array.isArray(state.customerOrders)) {
    const idx = state.customerOrders.findIndex((o) => String(o.order_number) === String(order.order_number));
    if (idx >= 0 && state.customerOrders[idx].status !== order.status) {
      state.customerOrders[idx].status = order.status;
      updateCustomerTopbarUI();
    }
  }
  const statusMap = {
    new: { idx: 0, label: 'Bestellung eingegangen – wartet auf Bestätigung' },
    accepted: { idx: 1, label: 'Bestellung angenommen' },
    preparing: { idx: 1, label: 'Ihre Bestellung wird gerade zubereitet' },
    delivering: {
      idx: 2,
      label: order.order_type === 'pickup' ? 'Ihre Bestellung ist abholbereit' : 'Unser Fahrer ist unterwegs zu Ihnen',
    },
    completed: { idx: 3, label: 'Abgeschlossen – Guten Appetit!' },
    cancelled: { idx: -1, label: 'Bestellung wurde storniert.' },
  };
  const info = statusMap[order.status] || statusMap.new;
  const steps = [
    { name: '1. Eingegangen' },
    { name: '2. Zubereitung' },
    { name: order.order_type === 'pickup' ? '3. Abholbereit' : '3. Unterwegs' },
    { name: '4. Fertig' },
  ];

  const payNames = {
    cash: 'Barzahlung',
    card_door: 'EC-/Karte an der Tür',
    paypal: 'PayPal',
    apple_pay: 'Apple Pay',
    google_pay: 'Google Pay',
    klarna: 'Klarna Sofort',
    visa_mastercard: 'Visa / Mastercard',
    stripe: 'Online-Karte (Stripe)',
  };

  targetEl.innerHTML = `
    <div style="background:#ecfdf5;border:1px solid #a7f3d0;border-radius:9px;padding:14px 16px;margin-bottom:14px;">
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
        <div>
          <span style="font-size:11.5px;color:#047857;font-weight:500;">BESTELLNUMMER</span>
          <div style="font-size:21px;font-weight:600;color:#065f46;">#${escapeHtml(order.order_number)}</div>
        </div>
        <div style="text-align:right;">
          <div style="font-size:11.5px;color:#047857;">${order.promised_time ? (order.order_type === 'pickup' ? 'Zugesagte Abholzeit' : 'Zugesagte Lieferzeit') : 'Geschätzte Zeit'}</div>
          <strong style="font-size:16px;font-weight:600;color:#065f46;">${order.promised_time ? `${escapeHtml(order.promised_time)} Uhr` : `ca. ${order.estimated_minutes} Min.`}</strong>
        </div>
      </div>
      <div style="margin-top:6px;font-weight:500;color:#065f46;">${info.label}</div>
      ${(() => {
        const waUrl = buildWhatsAppStatusUrl(order.order_number, info.label);
        if (!waUrl) return '';
        return `
          <div class="wa-tracker-row">
            <span class="wa-tracker-hint">Frage zum Bestellstatus? Direkt live schreiben:</span>
            <a class="wa-status-btn" href="${escapeHtml(waUrl)}" target="_blank" rel="noopener noreferrer">
              <span class="wa-live-dot"></span>
              ${WHATSAPP_SVG_ICON}
              <span>WhatsApp Live-Chat</span>
            </a>
          </div>
        `;
      })()}
    </div>

    ${
      info.idx >= 0
        ? `<div class="tracker-steps">
            ${steps
              .map(
                (st, i) => `
              <div class="tracker-step ${i < info.idx ? 'done' : i === info.idx ? 'active' : ''}">
                ${st.name}
              </div>
            `
              )
              .join('')}
          </div>`
        : ''
    }

    ${buildOrderStatusAnimationHtml(order)}

    <div style="border:1px solid #e8eaed;border-radius:9px;padding:14px;font-size:13px;">
      <div style="font-weight:600;margin-bottom:8px;">Bestellübersicht (${order.order_type === 'pickup' ? 'Abholung' : 'Lieferung'} · ${payNames[order.payment_method] || order.payment_method})</div>
      ${(order.items || [])
        .map(
          (it) => `
        <div style="display:flex;justify-content:space-between;padding:5px 0;border-bottom:1px dashed #e8eaed;">
          <div>
            <span style="font-weight:500;">${it.quantity}x ${escapeHtml(it.item_name)}${it.variant_label ? ` (${escapeHtml(it.variant_label)})` : ''}</span>
            ${it.extras && it.extras.length ? `<div style="font-size:12px;color:#5c6370;">${it.extras.map((e) => `<div>${e.is_extra === false ? '' : '+ '}${escapeHtml(e.name)}</div>`).join('')}</div>` : ''}
            ${it.item_note ? `<div style="font-size:12px;color:#8a909b;font-style:italic;">„${escapeHtml(it.item_note)}“</div>` : ''}
          </div>
          <span style="font-weight:500;">${fmtPrice(it.line_total)}</span>
        </div>
      `
        )
        .join('')}
      ${
        Number(order.discount_amount || 0) > 0
          ? `<div style="display:flex;justify-content:space-between;margin-top:8px;font-size:13px;font-weight:500;color:#047857;">
              <span>${order.order_type === 'pickup' ? 'Abholrabatt' : 'Lieferrabatt'} (${fmtPercent(Number(order.discount_percent || 0))} %)</span>
              <span>-${fmtPrice(order.discount_amount)}</span>
            </div>`
          : ''
      }
      <div style="display:flex;justify-content:space-between;margin-top:10px;font-size:15.5px;font-weight:600;color:#ea580c;">
        <span>Gesamt</span>
        <span>${fmtPrice(order.total)}</span>
      </div>
    </div>

    ${
      order.status !== 'cancelled'
        ? `<div style="margin-top:12px;display:flex;justify-content:flex-end;">
            <button type="button" class="reviews-write-btn" style="padding:7px 14px;font-size:13px;" onclick="closeTrackModal(); openReviewsModal(true, '${escapeHtml(order.order_number)}');">
              Diese Bestellung bewerten
            </button>
          </div>`
        : ''
    }
  `;
}

// ============================================================
// VERIFIED CUSTOMER REVIEWS (WITH ORDER NUMBER)
// ============================================================
const STAR_LABELS = {
  1: '1 Stern – Nicht zufrieden',
  2: '2 Sterne – Verbesserungsbedarf',
  3: '3 Sterne – In Ordnung',
  4: '4 Sterne – Sehr gut',
  5: '5 Sterne – Ausgezeichnet',
};

function renderStarsSvg(value, size = 14) {
  const rounded = Math.round(Number(value || 0));
  let html = '';
  for (let i = 1; i <= 5; i++) {
    const filled = i <= rounded;
    html += `<svg class="star-svg" style="width:${size}px;height:${size}px;" viewBox="0 0 24 24" fill="${filled ? '#f97316' : 'none'}" stroke="${filled ? '#ea580c' : '#cbd5e1'}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>`;
  }
  return html;
}

function fmtGermanDate(isoStr) {
  if (!isoStr) return '';
  try {
    const d = new Date(isoStr);
    return d.toLocaleDateString('de-DE', { day: '2-digit', month: '2-digit', year: 'numeric' });
  } catch (_e) {
    return '';
  }
}

function renderHeaderReviews() {
  const { average, count } = state.reviewsSummary || { average: 0, count: 0 };
  const starsEl = document.getElementById('headerRatingStars');
  const scoreEl = document.getElementById('headerRatingScore');
  const countEl = document.getElementById('headerRatingCount');
  if (!starsEl || !scoreEl || !countEl) return;

  // Kompakter Premium-Look: genau 1 kräftiger goldener Stern + Zahl daneben (z. B. ★ 5,0 (42))
  const starColor = count > 0 ? '#f59e0b' : '#cbd5e1';
  starsEl.innerHTML = `<svg width="15" height="15" viewBox="0 0 24 24" fill="${starColor}" stroke="${starColor}" stroke-width="1.4" stroke-linejoin="round" style="display:block;"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>`;
  if (count > 0) {
    scoreEl.textContent = Number(average).toFixed(1).replace('.', ',');
    countEl.textContent = `(${count})`;
  } else {
    scoreEl.textContent = 'Neu';
    countEl.textContent = '(0)';
  }
}

async function openReviewsModal(showForm = false, prefillOrderNumber = '') {
  document.getElementById('revFormError').textContent = '';
  document.getElementById('revFormSuccess').textContent = '';
  const orderInput = document.getElementById('revOrderNumber');
  const lastOrder = prefillOrderNumber || localStorage.getItem('fs_last_order') || '';
  if (orderInput && (!orderInput.value || prefillOrderNumber)) {
    orderInput.value = lastOrder;
  }

  state.reviewRating = 5;
  renderStarPicker();
  toggleReviewForm(Boolean(showForm));
  renderReviewsModalContent();
  document.getElementById('reviewsModalBackdrop').classList.add('open');

  try {
    const res = await fetch('/api/reviews');
    if (res.ok) {
      state.reviewsSummary = await res.json();
      renderHeaderReviews();
      renderReviewsModalContent();
    }
  } catch (_e) {}
}

function toggleReviewForm(forceState) {
  const form = document.getElementById('reviewForm');
  const btn = document.getElementById('toggleReviewFormBtn');
  if (!form || !btn) return;
  const shouldOpen = typeof forceState === 'boolean' ? forceState : form.style.display === 'none';
  form.style.display = shouldOpen ? 'block' : 'none';
  btn.textContent = shouldOpen ? 'Formular schließen' : 'Bewertung abgeben';
  if (shouldOpen) {
    document.getElementById('revFormError').textContent = '';
    document.getElementById('revFormSuccess').textContent = '';
  }
}

function renderStarPicker() {
  const picker = document.getElementById('revStarPicker');
  const label = document.getElementById('revStarLabel');
  if (!picker) return;
  let html = '';
  for (let i = 1; i <= 5; i++) {
    const active = i <= state.reviewRating;
    html += `
      <button type="button" class="star-pick-btn" aria-label="${i} Sterne" onclick="setReviewRating(${i})">
        <svg viewBox="0 0 24 24" fill="${active ? '#f97316' : 'none'}" stroke="${active ? '#ea580c' : '#cbd5e1'}" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>
        </svg>
      </button>
    `;
  }
  picker.innerHTML = html;
  if (label) label.textContent = STAR_LABELS[state.reviewRating] || '';
}

function setReviewRating(val) {
  state.reviewRating = Math.max(1, Math.min(5, Number(val) || 5));
  renderStarPicker();
}

function renderReviewsModalContent() {
  const { average, count, reviews } = state.reviewsSummary || { average: 0, count: 0, reviews: [] };
  const avgEl = document.getElementById('modalRatingAvg');
  const starsEl = document.getElementById('modalRatingStars');
  const countEl = document.getElementById('modalRatingCount');
  const listEl = document.getElementById('reviewsList');
  if (!avgEl || !starsEl || !countEl || !listEl) return;

  avgEl.textContent = count > 0 ? Number(average).toFixed(1).replace('.', ',') : '–';
  starsEl.innerHTML = renderStarsSvg(count > 0 ? average : 0, 17);
  countEl.textContent =
    count > 0
      ? `${count} verifizierte ${count === 1 ? 'Bewertung' : 'Bewertungen'}`
      : 'Noch keine Bewertungen – geben Sie die erste Bewertung ab!';

  if (!reviews || reviews.length === 0) {
    listEl.innerHTML = `
      <div class="reviews-empty">
        Noch keine Kundenbewertungen vorhanden.<br/>
        Haben Sie bei uns bestellt? Geben Sie oben Ihre Bestellnummer ein und teilen Sie Ihre Erfahrung.
      </div>
    `;
    return;
  }

  listEl.innerHTML = reviews
    .map(
      (r) => `
      <article class="review-card">
        <div class="review-card-top">
          <div class="review-author-line">
            <span class="review-author-name">${escapeHtml(r.customer_name)}</span>
            <span class="review-verified-tag">Verifizierte Bestellung</span>
          </div>
          <span class="review-date">${fmtGermanDate(r.created_at)}</span>
        </div>
        <div class="reviews-stars">${renderStarsSvg(r.rating, 14)}</div>
        ${r.comment ? `<p class="review-comment">${escapeHtml(r.comment)}</p>` : ''}
      </article>
    `
    )
    .join('');
}

async function submitReview(e) {
  e.preventDefault();
  const errEl = document.getElementById('revFormError');
  const okEl = document.getElementById('revFormSuccess');
  const btn = document.getElementById('revSubmitBtn');
  errEl.textContent = '';
  okEl.textContent = '';

  const order_number = (document.getElementById('revOrderNumber').value || '').trim();
  const customer_name = (document.getElementById('revCustomerName').value || '').trim();
  const comment = (document.getElementById('revComment').value || '').trim();

  if (!order_number) {
    errEl.textContent = 'Bitte geben Sie Ihre Bestellnummer ein (z. B. FS-1001).';
    return;
  }

  btn.disabled = true;
  btn.textContent = 'Wird gesendet...';
  try {
    const res = await fetch('/api/reviews', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        order_number,
        customer_name,
        rating: state.reviewRating,
        comment,
      }),
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error || 'Bewertung konnte nicht gespeichert werden.');
    }

    state.reviewsSummary = data.summary || state.reviewsSummary;
    renderHeaderReviews();
    renderReviewsModalContent();
    document.getElementById('revOrderNumber').value = '';
    document.getElementById('revCustomerName').value = '';
    document.getElementById('revComment').value = '';
    okEl.textContent = 'Vielen Dank! Ihre Bewertung wurde veröffentlicht.';
    showToast('Vielen Dank für Ihre Bewertung!');
    setTimeout(() => toggleReviewForm(false), 1200);
  } catch (err) {
    errEl.textContent = err.message;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Bewertung absenden';
  }
}

// ============================================================
// MODALS & LEGAL & COOKIES
// ============================================================
function closeModal(id) {
  const el = document.getElementById(id);
  if (el) el.classList.remove('open');
  if (id === 'customerModalBackdrop') {
    setPortalNavigationOpen(false);
    lockMobileBodyForPortal(false);
    setMobileBottomActiveTab('home');
  } else if (id === 'checkoutModalBackdrop') {
    setMobileBgScrollLock('checkout', false);
  } else if (id === 'itemModalBackdrop') {
    const mobileNav = document.getElementById('customerMobileNav');
    if (mobileNav) mobileNav.classList.remove('item-modal-open', 'nav-scroll-hidden');
    if (typeof _mobileNavScrollTimer !== 'undefined') window.clearTimeout(_mobileNavScrollTimer);
    setMobileBgScrollLock('item', false);
  }
}

function closeModalOnBackdrop(event, id) {
  if (event.target.id === id) {
    if (id === 'trackModalBackdrop') closeTrackModal();
    else closeModal(id);
  }
}

function openLegalModal(type) {
  const s = state.settings;
  const title = document.getElementById('legalModalTitle');
  const body = document.getElementById('legalModalBody');
  if (type === 'impressum') {
    title.textContent = 'Impressum';
    body.innerHTML = `
      <p><strong style="font-weight:600;">${escapeHtml(s.restaurant_name || 'Pizzeria Feuerstein')}</strong><br/>
      ${escapeHtml(s.owner_name || 'Inh. Junaid Muhammad')}<br/>
      ${escapeHtml(s.street || 'Donnerstedter Weg 2a')}<br/>
      ${escapeHtml(s.zip_city || '28277 Bremen')}</p>
      <p style="margin-top:12px;"><strong style="font-weight:600;">Kontakt:</strong><br/>
      Telefon: ${escapeHtml(s.phone || '0421-82878735')}<br/>
      E-Mail: ${escapeHtml(s.email || 'pizzeria.feuerstein@web.de')}</p>
    `;
  } else {
    title.textContent = 'Datenschutzhinweise';
    body.innerHTML = `
      <p>Wir verarbeiten Ihre Bestelldaten (Name, Lieferadresse, Telefonnummer, Bestellinhalt) ausschließlich zur Ausführung und Lieferung Ihrer Bestellung gemäß Art. 6 Abs. 1 lit. b DSGVO.</p>
      <p style="margin-top:10px;">Alle Bestelldaten bleiben direkt auf dem eigenen Server der ${escapeHtml(s.restaurant_name || 'Pizzeria Feuerstein')}.</p>
    `;
  }
  document.getElementById('legalModalBackdrop').classList.add('open');
}

// ============================================================
// KUNDENKONTO (Login, Registrieren, Gespeicherte Daten & Bestellhistorie)
// ============================================================
function syncCustomerToLocalAddress(profile) {
  if (!profile) return;
  try {
    const existing = JSON.parse(localStorage.getItem('fs_customer') || '{}');
    const merged = {
      ...existing,
      name: profile.full_name || existing.name || '',
      phone: profile.phone || existing.phone || '',
      email: profile.email || existing.email || '',
      street_name: profile.street_name || existing.street_name || '',
      house_number: profile.house_number || existing.house_number || '',
      street:
        profile.street_name && profile.house_number
          ? `${profile.street_name} ${profile.house_number}`
          : existing.street || '',
      zip: profile.zip_code || existing.zip || '',
      city: profile.city || existing.city || 'Bremen',
      floor: profile.floor_bell || existing.floor || '',
    };
    localStorage.setItem('fs_customer', JSON.stringify(merged));
  } catch (_e) {}
}

function updateCustomerTopbarUI() {
  const btn = document.getElementById('customerAuthBtn');
  const lbl = document.getElementById('customerAuthBtnLabel');
  const mobBtn = document.getElementById('mobTabAccountBtn');
  const mobLbl = document.getElementById('mobTabAccountLabel');
  const mobBadge = document.getElementById('mobTabOrderBadge');
  const mobDot = document.getElementById('mobTabAccountDot');
  updateGiftsTabBadge();

  // WICHTIG: Auf dem Bestellungen-Icon unten NUR laufende (nicht abgeschlossene) Bestellungen zählen!
  // Sobald eine Bestellung abgeschlossen (completed) oder storniert (cancelled) ist, verschwindet die Zahl sofort.
  const activeOrdersCount = (state.customerOrders || []).filter((o) => isOrderActiveStatus(o && o.status)).length;

  if (state.customerProfile) {
    const fn = state.customerProfile.first_name || 'Konto';
    const cnt = Number(state.customerStats.order_count || 0);
    if (btn && lbl) {
      btn.classList.add('logged-in');
      lbl.textContent = activeOrdersCount > 0 ? `${fn} (${activeOrdersCount})` : fn;
      btn.title = `Eingeloggt als ${state.customerProfile.full_name || fn} · ${cnt} Bestellungen gesamt`;
    }
    if (mobBtn) mobBtn.classList.add('is-logged');
    if (mobLbl) mobLbl.textContent = fn.length > 9 ? 'Konto' : fn;
    if (mobDot) mobDot.style.display = 'block';
    if (mobBadge) {
      if (activeOrdersCount > 0) {
        mobBadge.textContent = String(activeOrdersCount);
        mobBadge.style.display = 'inline-flex';
      } else {
        mobBadge.textContent = '';
        mobBadge.style.display = 'none';
      }
    }
  } else {
    if (btn && lbl) {
      btn.classList.remove('logged-in');
      lbl.textContent = 'Anmelden';
      btn.title = 'Kundenkonto anmelden oder registrieren';
    }
    if (mobBtn) mobBtn.classList.remove('is-logged');
    if (mobLbl) mobLbl.textContent = 'Konto';
    if (mobDot) mobDot.style.display = 'none';
    if (mobBadge) {
      mobBadge.textContent = '';
      mobBadge.style.display = 'none';
    }
  }
}

async function loadCustomerSession() {
  const tok = state.customerToken || localStorage.getItem('fs_customer_token') || '';
  if (!tok) {
    state.customerProfile = null;
    state.customerOrders = [];
    state.customerStats = { order_count: 0, total_spent: 0, stamp_balance: 0, reward_vouchers: 0 };
    updateCustomerTopbarUI();
    return;
  }
  try {
    const res = await fetch('/api/customer/me', {
      headers: { 'x-customer-token': tok },
    });
    if (!res.ok) {
      localStorage.removeItem('fs_customer_token');
      state.customerToken = '';
      state.customerProfile = null;
      state.customerOrders = [];
      state.customerStats = { order_count: 0, total_spent: 0, stamp_balance: 0, reward_vouchers: 0 };
      updateCustomerTopbarUI();
      return;
    }
    const data = await res.json();
    state.customerToken = tok;
    state.customerProfile = data.customer || null;
    state.customerOrders = data.orders || [];
    state.customerStats = {
      order_count: Number(data.order_count || 0),
      total_spent: Number(data.total_spent || 0),
      stamp_count: Number(data.stamp_count || 0),
      stamp_balance: Number(data.stamp_balance ?? (data.customer && data.customer.stamp_balance) ?? 0),
      reward_vouchers: Number(data.reward_vouchers ?? (data.customer && data.customer.reward_vouchers) ?? 0),
      resolved_reward: data.resolved_reward || (data.customer && data.customer.resolved_reward) || null,
    };
    syncCustomerToLocalAddress(state.customerProfile);
    updateCustomerTopbarUI();
    updateAddressLabel();
    renderCart();
  } catch (_e) {
    updateCustomerTopbarUI();
  }
}

let _savedPortalScrollY = 0;
let _activePortalPage = 'account';

function setMobileBottomActiveTab(tab) {
  document.querySelectorAll('#customerMobileNav .m-tab[data-app-tab]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.appTab === tab);
  });
}

function setPortalNavigationOpen(open) {
  const nav = document.getElementById('customerMobileNav');
  if (nav) nav.classList.toggle('portal-open', Boolean(open));
}

function lockMobileBodyForPortal(lock) {
  setMobileBgScrollLock('portal', Boolean(lock));
}

async function openCustomerAppPage(page = 'account') {
  keepMobileNavVisibleForNavigation();
  toggleMobileCart(false);
  if (['home', 'gifts', 'orders', 'account'].includes(page)) setMobileBottomActiveTab(page);
  if (page === 'home') {
    closeCustomerAppPage();
    window.scrollTo({ top: 0, behavior: 'smooth' });
    return;
  }
  await openCustomerModal(page, false);
}

function closeCustomerAppPage() {
  keepMobileNavVisibleForNavigation();
  const bd = document.getElementById('customerModalBackdrop');
  if (bd) bd.classList.remove('open');
  setPortalNavigationOpen(false);
  lockMobileBodyForPortal(false);
  setMobileBottomActiveTab('home');
  updateGiftsTabBadge();
}

function closeCustomerAppOnBackdrop(ev) {
  if (ev && ev.target && ev.target.id === 'customerModalBackdrop') {
    closeCustomerAppPage();
  }
}

function renderCheckoutAccountBanner() {
  const el = document.getElementById('checkoutAccountBanner');
  if (!el) return;
  // Wenn ein Kundenkonto hinterlegt / angemeldet ist: KEINEN Abschlusszettel/Banner anzeigen!
  if (state.customerProfile) {
    el.style.display = 'none';
    el.innerHTML = '';
    return;
  }
  el.style.display = 'flex';
  el.className = 'checkout-account-banner';
  el.innerHTML = `
    <div>
      <strong>Kundenkonto vorhanden?</strong>
      <span>Anmelden für gespeicherte Adresse &amp; Bestellverlauf.</span>
    </div>
    <button type="button" class="checkout-acc-link" onclick="openCustomerModal('login', true)">Anmelden</button>
  `;
}

async function openCustomerModal(initialTab = '', fromCheckout = false) {
  state.returnToCheckoutAfterAuth = Boolean(fromCheckout);
  if (fromCheckout) {
    closeModal('checkoutModalBackdrop');
  }
  toggleMobileCart(false);
  if (state.customerToken) {
    await loadCustomerSession();
  }
  await renderCustomerModalContent(initialTab);
  const portalSheet = document.getElementById('custPortalSheet');
  if (portalSheet) {
    portalSheet.style.transition = '';
    portalSheet.style.transform = '';
    portalSheet.style.animation = '';
  }
  const portalBd = document.getElementById('customerModalBackdrop');
  if (portalBd) {
    portalBd.style.transition = '';
    portalBd.style.backgroundColor = '';
    portalBd.style.opacity = '';
  }
  lockMobileBodyForPortal(true);
  if (portalBd) portalBd.classList.add('open');
  setPortalNavigationOpen(true);
}

async function renderCustomerModalContent(initialTab = '') {
  const guestView = document.getElementById('custGuestView');
  const loggedView = document.getElementById('custLoggedView');
  const footer = document.getElementById('custModalFooter');
  const titleEl = document.getElementById('custModalTitle');
  const subEl = document.getElementById('custModalSubtitle');
  const avatarEl = document.getElementById('custPortalAvatar');
  const badgeEl = document.getElementById('custPortalBadge');

  if (!state.customerProfile) {
    if (guestView) guestView.style.display = 'block';
    if (loggedView) loggedView.style.display = 'none';
    if (footer) footer.style.display = 'none';
    if (titleEl) titleEl.textContent = 'Willkommen bei Feuerstein';
    if (subEl) subEl.textContent = 'Anmelden oder Konto erstellen – schneller bestellen & Vorteile sichern';
    if (badgeEl) badgeEl.textContent = 'Pizzeria Feuerstein Bremen';
    if (avatarEl) {
      avatarEl.classList.add('cust-portal-logo-badge');
      avatarEl.innerHTML = `<img src="/images/feuerstein-logo.png" alt="Pizzeria Feuerstein" />`;
    }
    switchCustomerAuthTab(initialTab === 'register' ? 'register' : 'login');
  } else {
    if (guestView) guestView.style.display = 'none';
    if (loggedView) loggedView.style.display = 'block';
    if (footer) footer.style.display = 'block';
    const p = state.customerProfile;
    const initials = `${(p.first_name || 'K')[0] || ''}${(p.last_name || '')[0] || ''}`.toUpperCase();
    const ordCnt = Number(state.customerStats.order_count || 0);
    const vouchers = Number(p.reward_vouchers ?? state.customerStats.reward_vouchers ?? 0);
    if (titleEl) titleEl.textContent = `Hallo, ${p.first_name || 'Kunde'}!`;
    if (subEl) subEl.textContent = p.email;
    if (badgeEl) badgeEl.textContent = ordCnt >= 3 ? `★ Stammkunde · ${ordCnt} Bestellungen` : 'Pizzeria Feuerstein Mitglied';
    if (avatarEl) {
      avatarEl.classList.add('cust-portal-logo-badge');
      avatarEl.innerHTML = `<img src="/images/feuerstein-logo.png" alt="Pizzeria Feuerstein" />`;
    }

    const statOrd = document.getElementById('custStatOrders');
    const statSpent = document.getElementById('custStatSpent');
    const statVouch = document.getElementById('custStatVouchers');
    const tabOrdBadge = document.getElementById('custTabOrderBadge');
    if (statOrd) statOrd.textContent = String(ordCnt);
    if (statSpent) statSpent.textContent = fmtPrice(state.customerStats.total_spent || 0);
    if (statVouch) statVouch.textContent = `${vouchers}×`;
    if (tabOrdBadge) tabOrdBadge.textContent = String((state.customerOrders || []).length);

    document.getElementById('profFirstName').value = p.first_name || '';
    document.getElementById('profLastName').value = p.last_name || '';
    document.getElementById('profPhone').value = p.phone || '';
    document.getElementById('profEmail').value = p.email || '';
    document.getElementById('profHouseNo').value = p.house_number || '';
    document.getElementById('profFloor').value = p.floor_bell || '';
    document.getElementById('profCompany').value = p.company || '';
    document.getElementById('profNotes').value = p.delivery_notes || '';
    document.getElementById('custProfileMsg').textContent = '';

    const defaultZip =
      (p.zip_code && state.deliveryZones.some((z) => z.zip_code === p.zip_code) && p.zip_code) ||
      (state.deliveryZones[0] && state.deliveryZones[0].zip_code) ||
      '';
    populateZipSelect('profZip', defaultZip);
    if (defaultZip) {
      await fetchStreetsForZip(defaultZip);
      const allowed = state.streetsCache[defaultZip] || [];
      const validStreet = p.street_name && allowed.includes(p.street_name) ? p.street_name : p.street_name || '';
      state.profileSelectedStreet = allowed.includes(validStreet) ? validStreet : '';
      document.getElementById('profStreetInput').value = validStreet;
      renderStreetDropdown('profile', false);
    }
  }

  const pageTarget = ['account', 'orders', 'gifts', 'info'].includes(initialTab)
    ? initialTab
    : 'account';
  switchCustomerPortalPage(pageTarget);
}

function switchCustomerPortalPage(page = 'account') {
  _activePortalPage = ['account', 'orders', 'gifts', 'info'].includes(page) ? page : 'account';
  if (_activePortalPage === 'gifts') updateGiftsTabBadge(true);
  const map = {
    account: 'cpPageAccount',
    orders: 'cpPageOrders',
    gifts: 'cpPageGifts',
    info: 'cpPageInfo',
  };
  Object.entries(map).forEach(([key, elId]) => {
    const el = document.getElementById(elId);
    if (el) el.classList.toggle('active', key === _activePortalPage);
  });
  document.querySelectorAll('.cp-nav-btn[data-portal-page]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.portalPage === _activePortalPage);
  });
  setMobileBottomActiveTab(_activePortalPage);

  const bodyEl = document.getElementById('custModalBody');
  if (bodyEl) bodyEl.scrollTop = 0;

  if (_activePortalPage === 'orders') renderPortalOrdersPage();
  if (_activePortalPage === 'gifts') renderPortalGiftsPage();
  if (_activePortalPage === 'info') renderPortalInfoPage();
}

function renderPortalOrdersPage() {
  const quickCard = document.getElementById('cpQuickTrackCard');
  const quickWrap = document.getElementById('cpLastOrderQuickBtnWrap');
  const guestHint = document.getElementById('cpOrdersGuestHint');
  const listWrap = document.getElementById('custOrdersListWrap');

  if (!state.customerProfile || !state.customerToken) {
    if (quickCard) quickCard.style.display = 'none';
    if (quickWrap) quickWrap.style.display = 'none';
    if (guestHint) guestHint.style.display = 'block';
    if (listWrap) listWrap.style.display = 'none';
  } else {
    if (quickCard) quickCard.style.display = 'block';
    const lastNo = localStorage.getItem('fs_last_order') || '';
    if (quickWrap) {
      if (lastNo) {
        quickWrap.style.display = 'block';
        quickWrap.innerHTML = `<button type="button" class="btn-secondary" style="width:100%;font-size:13px;" onclick="closeCustomerAppPage(); openTrackOrderModal('${escapeHtml(lastNo)}');">Letzte Bestellung verfolgen (${escapeHtml(lastNo)})</button>`;
      } else {
        quickWrap.style.display = 'none';
      }
    }
    if (guestHint) guestHint.style.display = 'none';
    if (listWrap) listWrap.style.display = 'block';
    renderCustomerOrdersList();
  }
}

function quickTrackFromPortal() {
  if (!state.customerProfile || !state.customerToken) {
    switchCustomerPortalPage('account');
    showToast('Bitte melde dich an, um den Bestellstatus zu sehen.');
    return;
  }
  const inp = document.getElementById('cpQuickTrackInput');
  const digits = extractOrderDigits(inp ? inp.value : '');
  if (!digits) {
    showToast('Bitte nur die Ziffern hinter FS- eingeben (z. B. 1001)');
    return;
  }
  closeCustomerAppPage();
  openTrackOrderModal(`FS-${digits}`);
}

function renderPortalGiftsPage() {
  renderCustomerStampCard();
  const container = document.getElementById('cpGiftsContent');
  if (!container) return;

  const s = state.settings || {};
  const pickupPct = Number(s.pickup_discount_percent ?? 10);
  const stampEnabled = s.stamp_card_enabled === 'true';
  const prof = state.customerProfile;
  const vouchers = Number((prof && prof.reward_vouchers) || 0);

  // Alle aktuell rabattierten Gerichte aus dem Admin-Rabattsystem sammeln
  const deals = [];
  (state.categories || []).forEach((cat) => {
    (cat.items || []).forEach((it) => {
      const disc = getEffectiveDiscount(it, cat);
      if (disc > 0 && it.variants && it.variants[0]) {
        deals.push({
          cat,
          it,
          disc,
          oldPrice: Number(it.variants[0].price),
          newPrice: applyItemDiscount(Number(it.variants[0].price), disc),
        });
      }
    });
  });

  const offers = (state.offers || []).filter((offer) => offer && offer.active !== false);
  const offerGiftHtml = offers.length
    ? `<section class="cp-ed-block cp-gift-block cp-gift-offers-block">
        <div class="cp-ed-block-head"><div class="cp-ed-head-left"><span class="cp-ed-sec-ico"><svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16v13H4zM2.5 7h19v4h-19zM12 7v13"/><path d="M12 7H7.5a2.5 2.5 0 1 1 2.2-3.7C10.9 4.2 12 7 12 7Zm0 0h4.5a2.5 2.5 0 1 0-2.2-3.7C13.1 4.2 12 7 12 7Z"/></svg></span><div><h4>Fixpreis-Angebote</h4><span>Mehr Lieblingsgerichte zusammen zum Angebotspreis</span></div></div></div>
        <div class="cp-offer-gift-list">${offers.map((offer) => `<article class="cp-offer-gift-card" role="button" tabindex="0" onclick="openOfferFromGift(${Number(offer.id)})" onkeydown="if(event.key==='Enter'||event.key===' '){event.preventDefault();openOfferFromGift(${Number(offer.id)});}"><div class="cp-offer-gift-copy">${offer.image_url ? `<img class="cp-offer-gift-image" src="${escapeHtml(offer.image_url)}" alt="${escapeHtml(offer.name)}" loading="lazy">` : ''}<div class="cp-offer-gift-main"><strong>${escapeHtml(offer.name)}</strong><b class="cp-offer-gift-price">${fmtPrice(offer.price)}</b></div></div><div class="cp-offer-gift-action"><button type="button" onclick="event.stopPropagation();openOfferFromGift(${Number(offer.id)});">Auswählen</button></div></article>`).join('')}</div>
      </section>`
    : '';

  const dealsHtml = deals.length
    ? `
      <section class="cp-ed-block cp-gift-block">
        <div class="cp-ed-block-head">
          <div class="cp-ed-head-left">
            <span class="cp-ed-sec-ico">
              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"/><line x1="7" y1="7" x2="7.01" y2="7"/></svg>
            </span>
            <div>
              <h4>Aktuelle Angebote</h4>
              <span>Direkt antippen &amp; sparen</span>
            </div>
          </div>
        </div>
        <div class="cp-deals-list cp-gift-deals">
          ${deals
            .slice(0, 10)
            .map(
              (d) => `
            <button type="button" class="cp-gift-deal-row" onclick="closeCustomerAppPage(); openItemModal(${d.it.id});">
              <div class="cp-gift-deal-info">
                <div class="cp-gift-deal-name">${escapeHtml(d.it.name)} <span class="cp-gift-disc-pill">−${d.disc} %</span></div>
                <div class="cp-gift-deal-cat">${escapeHtml(d.cat.name)}</div>
              </div>
              <div class="cp-gift-deal-prices">
                <span class="cp-gift-old">${fmtPrice(d.oldPrice)}</span>
                <span class="cp-gift-new">${fmtPrice(d.newPrice)}</span>
              </div>
            </button>`
            )
            .join('')}
        </div>
      </section>`
    : '';

  const giftIconSvg = `<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 12 20 22 4 22 4 12"/><rect x="2" y="7" width="20" height="5" rx="1"/><line x1="12" y1="22" x2="12" y2="7"/><path d="M12 7H7.5a2.5 2.5 0 0 1 0-5C11 2 12 7 12 7z"/><path d="M12 7h4.5a2.5 2.5 0 0 0 0-5C13 2 12 7 12 7z"/></svg>`;

  const stampTeaserHtml =
    !prof && stampEnabled
      ? `
      <section class="cp-ed-block cp-gift-banner">
        <div class="cp-gift-medallion">${giftIconSvg}</div>
        <h4>Stempel sammeln &amp; Gratis-Prämien</h4>
        <p>Melde dich kostenlos an, um deine digitale Feuerstein-Stempelkarte zu nutzen – volle Prämien werden automatisch abgezogen.</p>
        <button type="button" class="cp-gift-cta-orange" onclick="switchCustomerPortalPage('account')">Jetzt kostenlos anmelden</button>
      </section>`
      : !stampEnabled && vouchers <= 0
        ? `
      <section class="cp-ed-block cp-gift-banner">
        <div class="cp-gift-medallion">${giftIconSvg}</div>
        <h4>Geschenkkorb &amp; Vorteile</h4>
        <p>Deine persönlichen Gratis-Prämien, Treue-Vorteile und aktuelle Angebote direkt aus unserer Küche.</p>
      </section>`
        : '';

  const pickupHtml =
    pickupPct > 0
      ? `
      <section class="cp-ed-block cp-gift-pickup">
        <div class="cp-gift-pickup-top">
          <span class="cp-ed-kpi-ico green">
            <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 2 3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4z"/><line x1="3" y1="6" x2="21" y2="6"/><path d="M16 10a4 4 0 0 1-8 0"/></svg>
          </span>
          <div style="flex:1;min-width:0;">
            <div class="cp-gift-pickup-head">
              <h4>Selbstabholung lohnt sich</h4>
              <span class="cp-gift-green-pill">−${fmtPercent(pickupPct)} %</span>
            </div>
            <p class="cp-gift-pickup-sub">Frisch aus dem Bandofen am ${escapeHtml(s.street || 'Donnerstedterweg 2A')} · 0,00 € Lieferkosten.</p>
          </div>
        </div>
        <button type="button" class="cp-gift-cta-green" onclick="setOrderMode('pickup', false); closeCustomerAppPage(); showToast('${fmtPercent(pickupPct)} % Abholrabatt aktiviert!');">
          Auf Abholung wechseln (−${fmtPercent(pickupPct)} %)
        </button>
      </section>`
      : '';

  container.innerHTML = `${stampTeaserHtml}${offerGiftHtml}${dealsHtml}${pickupHtml}`;
}

function renderPortalInfoPage() {
  const container = document.getElementById('cpInfoContent');
  if (!container) return;
  const s = state.settings || {};
  const restName = s.restaurant_name || 'Pizzeria Feuerstein';
  const street = s.street || 'Donnerstedterweg 2A';
  const zipCity = s.zip_city || '28277 Bremen';
  const phone = s.phone || '0421-82878735';
  const phoneHref = phone.replace(/[^+\d]/g, '');
  const email = s.email || 'pizzeria.feuerstein@web.de';
  const openStatusHtml = state.shopIsOpenNow
    ? `<span class="cp-status-pill open">● Jetzt geöffnet</span>`
    : `<span class="cp-status-pill preorder">● Vorbestellung möglich</span>`;

  let schedule = [];
  try {
    schedule = JSON.parse(s.opening_schedule || '[]');
  } catch (_e) {}
  const todayDow = new Date().getDay();
  const shortDayMap = {
    Montag: 'Mo',
    Dienstag: 'Di',
    Mittwoch: 'Mi',
    Donnerstag: 'Do',
    Freitag: 'Fr',
    Samstag: 'Sa',
    Sonntag: 'So',
  };
  const groupedHours = [];
  for (const d of schedule) {
    const val = d.closed ? 'Ruhetag' : `${d.open} – ${d.close} Uhr`;
    const isToday = Number(d.dow) === todayDow;
    const prev = groupedHours[groupedHours.length - 1];
    if (prev && prev.val === val) {
      prev.days.push(d.day);
      if (isToday) prev.isToday = true;
    } else {
      groupedHours.push({ days: [d.day], val, isToday });
    }
  }
  const hoursHtml = groupedHours.length
    ? groupedHours
        .map((g) => {
          const label =
            g.days.length === 1
              ? g.days[0]
              : `${shortDayMap[g.days[0]] || g.days[0]} – ${shortDayMap[g.days[g.days.length - 1]] || g.days[g.days.length - 1]}`;
          return `
          <div class="cp-hour-row ${g.isToday ? 'today' : ''}">
            <span>${escapeHtml(label)}</span>
            <strong>${escapeHtml(g.val)}</strong>
          </div>`;
        })
        .join('')
    : '<div style="font-size:13px;color:#111318;">Di–So geöffnet · Montag Ruhetag</div>';

  const zonesHtml = (state.deliveryZones || []).length
    ? state.deliveryZones
        .map(
          (z) => `
          <div class="cp-zone-chip">
            <strong>${escapeHtml(z.zip_code)} ${escapeHtml(z.city || 'Bremen')}</strong>
            <span>ab ${fmtPrice(z.min_order)} · Lieferung ${fmtPrice(z.delivery_fee)}</span>
          </div>`
        )
        .join('')
    : '<div style="font-size:13px;color:#64748b;">Bremen &amp; Umgebung</div>';

  const rev = state.reviewsSummary || { count: 0, average: 0 };
  const mapsQuery = encodeURIComponent(`${restName}, ${street}, ${zipCity}`);
  const mapsUrl = `https://www.google.com/maps/search/?api=1&query=${mapsQuery}`;
  const pickupPct = Number(s.pickup_discount_percent ?? 10);

  container.innerHTML = `
    <!-- 1. ULTRA-CLEAN HEADER-BLOCK OHNE BILD: ADRESSE + GEÖFFNET-PILL -->
    <div class="cp-ed-top-card">
      <div class="cp-ed-top-info">
        <h4>${escapeHtml(restName)}</h4>
        <p class="cp-ed-top-addr">
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/></svg>
          <span>${escapeHtml(street)} · ${escapeHtml(zipCity)}</span>
        </p>
      </div>
      <div class="cp-ed-top-status">
        ${openStatusHtml}
      </div>
    </div>

    <!-- 2. SCHNELL-AKTIONEN (ANRUFEN · ROUTE/MAPS · E-MAIL) -->
    <div class="cp-ed-quick-grid">
      <a href="tel:${escapeHtml(phoneHref)}" class="cp-ed-quick-tile cp-ed-quick-primary">
        <span class="cp-ed-q-ico">
          <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72c.13.96.36 1.9.7 2.81a2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45c.91.34 1.85.57 2.81.7A2 2 0 0 1 22 16.92z"/></svg>
        </span>
        <strong>Anrufen</strong>
        <span>${escapeHtml(phone)}</span>
      </a>
      <a href="${escapeHtml(mapsUrl)}" target="_blank" rel="noopener noreferrer" class="cp-ed-quick-tile">
        <span class="cp-ed-q-ico">
          <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="3 11 22 2 13 21 11 13 3 11"/></svg>
        </span>
        <strong>Route</strong>
        <span>Google Maps</span>
      </a>
      <a href="mailto:${escapeHtml(email)}" class="cp-ed-quick-tile">
        <span class="cp-ed-q-ico">
          <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="2" y="4" width="20" height="16" rx="2"/><path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"/></svg>
        </span>
        <strong>E-Mail</strong>
        <span>Schreiben</span>
      </a>
    </div>

    <!-- 3. SERVICE-ZEITEN KACHELN (LIEFERUNG & ABHOLUNG) -->
    <div class="cp-ed-kpi-row">
      <div class="cp-ed-kpi-card">
        <span class="cp-ed-kpi-ico orange">
          <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/></svg>
        </span>
        <div>
          <span class="cp-ed-kpi-lbl">Lieferung</span>
          <strong>ca. ${escapeHtml(s.estimated_delivery_min || 35)} Min.</strong>
        </div>
      </div>
      <div class="cp-ed-kpi-card">
        <span class="cp-ed-kpi-ico green">
          <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 2 3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4z"/><line x1="3" y1="6" x2="21" y2="6"/><path d="M16 10a4 4 0 0 1-8 0"/></svg>
        </span>
        <div>
          <span class="cp-ed-kpi-lbl">Abholung${pickupPct > 0 ? ` · −${fmtPercent(pickupPct)} %` : ''}</span>
          <strong>ca. ${escapeHtml(s.estimated_pickup_min || 20)} Min.</strong>
        </div>
      </div>
    </div>

    <!-- 4. ÖFFNUNGSZEITEN BLOCK -->
    <section class="cp-ed-block">
      <div class="cp-ed-block-head">
        <div class="cp-ed-head-left">
          <span class="cp-ed-sec-ico">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="2"/><line x1="16" y1="2" x2="16" y2="6"/><line x1="8" y1="2" x2="8" y2="6"/><line x1="3" y1="10" x2="21" y2="10"/></svg>
          </span>
          <div>
            <h4>Öffnungszeiten</h4>
            <span>Frisch aus dem 320 °C Bandofen</span>
          </div>
        </div>
      </div>
      <div class="cp-hours-list cp-ed-hours">${hoursHtml}</div>
    </section>

    <!-- 5. LIEFERGEBIET & MINDESTBESTELLWERTE BLOCK -->
    <section class="cp-ed-block">
      <div class="cp-ed-block-head">
        <div class="cp-ed-head-left">
          <span class="cp-ed-sec-ico">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="1 6 1 22 8 18 16 22 23 18 23 2 16 6 8 2 1 6"/><line x1="8" y1="2" x2="8" y2="18"/><line x1="16" y1="6" x2="16" y2="22"/></svg>
          </span>
          <div>
            <h4>Liefergebiet &amp; Zonen</h4>
            <span>Bremen &amp; Umgebung</span>
          </div>
        </div>
      </div>
      <div class="cp-zones-grid cp-ed-zones">${zonesHtml}</div>
    </section>

    <!-- 6. BEWERTUNGEN BLOCK -->
    <section class="cp-ed-block">
      <div class="cp-ed-rev-wrap">
        <div class="cp-ed-head-left">
          <span class="cp-ed-sec-ico gold">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" stroke="none"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>
          </span>
          <div>
            <h4>${rev.count > 0 ? `${Number(rev.average || 0).toFixed(1).replace('.', ',')} von 5,0 Sternen` : 'Kundenbewertungen'}</h4>
            <span>${rev.count > 0 ? `${rev.count} verifizierte Bestellungen` : 'Teile deine Erfahrung mit deiner Bestellnummer'}</span>
          </div>
        </div>
        <button type="button" class="cp-ed-pill-btn" onclick="closeCustomerAppPage(); openReviewsModal();">Ansehen</button>
      </div>
    </section>

    <div class="cp-bt-legal-links">
      <button type="button" class="footer-link" onclick="closeCustomerAppPage(); openLegalModal('impressum');">Impressum</button>
      <span>·</span>
      <button type="button" class="footer-link" onclick="closeCustomerAppPage(); openLegalModal('datenschutz');">Datenschutz</button>
      <span>·</span>
      <button type="button" class="footer-link" onclick="closeCustomerAppPage(); openLegalModal('agb');">AGB</button>
    </div>
  `;
}

function toggleGuestPerksAccordion(forceOpen) {
  const drawer = document.getElementById('cpPerksDrawer');
  const btn = document.getElementById('cpPerksToggleBtn');
  const chev = document.getElementById('cpPerksChev');
  if (!drawer || !btn) return;
  const open = typeof forceOpen === 'boolean' ? forceOpen : drawer.style.display === 'none';
  drawer.style.display = open ? 'flex' : 'none';
  btn.setAttribute('aria-expanded', open ? 'true' : 'false');
  if (chev) chev.classList.toggle('open', open);
}

function togglePasswordVisibility(inputId, btn) {
  const inp = document.getElementById(inputId);
  if (!inp) return;
  const show = inp.type === 'password';
  inp.type = show ? 'text' : 'password';
  if (btn) {
    btn.setAttribute('aria-label', show ? 'Passwort verbergen' : 'Passwort anzeigen');
    btn.style.color = show ? '#ea580c' : '';
  }
}

function switchCustomerAuthTab(tab) {
  const isReg = tab === 'register';
  const btnLogin = document.getElementById('tabBtnLogin');
  const btnReg = document.getElementById('tabBtnRegister');
  const formLogin = document.getElementById('custLoginForm');
  const formReg = document.getElementById('custRegisterForm');
  const errAuth = document.getElementById('custAuthError');
  const errReg = document.getElementById('custRegError');
  if (btnLogin) {
    btnLogin.classList.toggle('active', !isReg);
    btnLogin.setAttribute('aria-selected', !isReg ? 'true' : 'false');
  }
  if (btnReg) {
    btnReg.classList.toggle('active', isReg);
    btnReg.setAttribute('aria-selected', isReg ? 'true' : 'false');
  }
  if (formLogin) formLogin.style.display = isReg ? 'none' : 'block';
  if (formReg) formReg.style.display = isReg ? 'block' : 'none';
  if (errAuth) errAuth.textContent = '';
  if (errReg) errReg.textContent = '';
}

function switchCustomerDashTab(tab) {
  switchCustomerPortalPage(tab === 'orders' ? 'orders' : 'account');
}

async function onProfileZipChange() {
  const zip = document.getElementById('profZip').value;
  state.profileSelectedStreet = '';
  document.getElementById('profStreetInput').value = '';
  await fetchStreetsForZip(zip);
  renderStreetDropdown('profile', false);
}

async function handleCustomerLogin(e) {
  e.preventDefault();
  const errEl = document.getElementById('custAuthError');
  const btn = document.getElementById('custLoginSubmitBtn');
  const email = (document.getElementById('loginEmail')?.value || '').trim().toLowerCase();
  const password = document.getElementById('loginPassword')?.value || '';
  errEl.textContent = '';

  if (!email || !email.includes('@')) {
    errEl.textContent = 'Bitte gib eine gültige E-Mail-Adresse ein.';
    return;
  }
  if (!password) {
    errEl.textContent = 'Bitte gib dein Passwort ein.';
    return;
  }

  btn.disabled = true;
  btn.textContent = 'Wird angemeldet...';
  try {
    const res = await fetch('/api/customer/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'E-Mail oder Passwort nicht korrekt.');
    state.customerToken = data.token;
    localStorage.setItem('fs_customer_token', data.token);
    state.customerProfile = data.customer;
    state.customerOrders = data.orders || [];
    state.customerStats = {
      order_count: Number(data.order_count || 0),
      total_spent: Number(data.total_spent || 0),
    };
    syncCustomerToLocalAddress(data.customer);
    updateCustomerTopbarUI();
    updateAddressLabel();
    showToast(`Willkommen zurück, ${data.customer.first_name}!`);
    if (state.returnToCheckoutAfterAuth) {
      state.returnToCheckoutAfterAuth = false;
      closeCustomerAppPage();
      openCheckoutModal();
    } else {
      renderCustomerModalContent('profile');
    }
  } catch (err) {
    errEl.textContent = err.message || 'Anmeldung fehlgeschlagen. Bitte erneut versuchen.';
  } finally {
    btn.disabled = false;
    btn.textContent = 'Anmelden';
  }
}

async function handleCustomerRegister(e) {
  e.preventDefault();
  const errEl = document.getElementById('custRegError');
  const btn = document.getElementById('custRegSubmitBtn');
  const first_name = (document.getElementById('regFirstName')?.value || '').trim();
  const last_name = (document.getElementById('regLastName')?.value || '').trim();
  const email = (document.getElementById('regEmail')?.value || '').trim().toLowerCase();
  const password = document.getElementById('regPassword')?.value || '';
  const phoneInp = (document.getElementById('regPhone')?.value || '').trim();
  errEl.textContent = '';

  if (!first_name) {
    errEl.textContent = 'Bitte gib deinen Vornamen ein.';
    return;
  }
  if (!email || !email.includes('@')) {
    errEl.textContent = 'Bitte gib eine gültige E-Mail-Adresse ein.';
    return;
  }
  if (password.length < 6) {
    errEl.textContent = 'Das Passwort muss mindestens 6 Zeichen lang sein.';
    return;
  }

  btn.disabled = true;
  btn.textContent = 'Konto wird erstellt...';
  try {
    const localSaved = JSON.parse(localStorage.getItem('fs_customer') || '{}');
    const res = await fetch('/api/customer/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        first_name,
        last_name,
        email,
        password,
        phone: phoneInp || localSaved.phone || '',
        street_name: localSaved.street_name || '',
        house_number: localSaved.house_number || '',
        zip_code: localSaved.zip || '',
        city: localSaved.city || 'Bremen',
        floor_bell: localSaved.floor || '',
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Registrierung fehlgeschlagen.');
    state.customerToken = data.token;
    localStorage.setItem('fs_customer_token', data.token);
    state.customerProfile = data.customer;
    state.customerOrders = data.orders || [];
    state.customerStats = {
      order_count: Number(data.order_count || 0),
      total_spent: Number(data.total_spent || 0),
    };
    syncCustomerToLocalAddress(data.customer);
    updateCustomerTopbarUI();
    updateAddressLabel();
    showToast(`Konto erstellt! Willkommen, ${data.customer.first_name}!`);
    if (state.returnToCheckoutAfterAuth) {
      state.returnToCheckoutAfterAuth = false;
      closeCustomerAppPage();
      openCheckoutModal();
    } else {
      renderCustomerModalContent('profile');
    }
  } catch (err) {
    errEl.textContent = err.message || 'Registrierung fehlgeschlagen. Bitte erneut versuchen.';
  } finally {
    btn.disabled = false;
    btn.textContent = 'Kostenlos registrieren';
  }
}

async function saveCustomerProfile(e) {
  e.preventDefault();
  const msgEl = document.getElementById('custProfileMsg');
  const btn = document.getElementById('saveProfileBtn');
  msgEl.textContent = '';
  btn.disabled = true;
  btn.textContent = 'Wird gespeichert...';
  try {
    const zip = document.getElementById('profZip').value;
    const typedStreet = document.getElementById('profStreetInput').value.trim();
    const allowed = state.streetsCache[zip] || [];
    const matchedStreet = allowed.find((s) => s.toLowerCase() === typedStreet.toLowerCase()) || typedStreet;
    const zone = state.deliveryZones.find((z) => z.zip_code === zip);

    const res = await fetch('/api/customer/profile', {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'x-customer-token': state.customerToken,
      },
      body: JSON.stringify({
        first_name: document.getElementById('profFirstName').value.trim(),
        last_name: document.getElementById('profLastName').value.trim(),
        phone: document.getElementById('profPhone').value.trim(),
        zip_code: zip,
        city: (zone && zone.city) || 'Bremen',
        street_name: matchedStreet,
        house_number: document.getElementById('profHouseNo').value.trim(),
        floor_bell: document.getElementById('profFloor').value.trim(),
        company: document.getElementById('profCompany').value.trim(),
        delivery_notes: document.getElementById('profNotes').value.trim(),
      }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Speichern fehlgeschlagen.');
    state.customerProfile = data.customer;
    state.customerOrders = data.orders || state.customerOrders;
    state.customerStats = {
      order_count: Number(data.order_count || 0),
      total_spent: Number(data.total_spent || 0),
    };
    syncCustomerToLocalAddress(data.customer);
    updateCustomerTopbarUI();
    updateAddressLabel();
    renderCart();
    msgEl.style.color = '#15803d';
    msgEl.textContent = '✓ Deine Daten wurden gespeichert und werden bei der nächsten Bestellung automatisch verwendet.';
    showToast('Kundendaten gespeichert!');
  } catch (err) {
    msgEl.style.color = '#b91c1c';
    msgEl.textContent = err.message;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Daten für nächste Bestellung speichern';
  }
}

function applySavedProfileAddress() {
  if (!state.customerProfile) return;
  syncCustomerToLocalAddress(state.customerProfile);
  updateAddressLabel();
  renderCart();
  closeModal('customerModalBackdrop');
  showToast('Gespeicherte Lieferadresse übernommen!');
}

async function handleCustomerLogout() {
  try {
    if (state.customerToken) {
      await fetch('/api/customer/logout', {
        method: 'POST',
        headers: { 'x-customer-token': state.customerToken },
      });
    }
  } catch (_e) {}
  localStorage.removeItem('fs_customer_token');
  state.customerToken = '';
  state.customerProfile = null;
  state.customerOrders = [];
  state.customerStats = { order_count: 0, total_spent: 0 };
  updateCustomerTopbarUI();
  closeModal('customerModalBackdrop');
  showToast('Erfolgreich abgemeldet.');
}

function renderCustomerOrdersList() {
  const wrap = document.getElementById('custOrdersList');
  if (!wrap) return;
  const orders = state.customerOrders || [];
  if (!orders.length) {
    wrap.innerHTML = `
      <div class="cust-orders-empty">
        <p>Du hast mit diesem Konto noch keine Bestellungen aufgegeben.</p>
        <p style="font-size:12.5px;color:#94a3b8;margin-top:4px;">Sobald du bestellst, siehst du hier deinen Bestellzähler und kannst mit 1 Klick erneut bestellen.</p>
      </div>
    `;
    return;
  }
  const statusLabels = {
    new: 'Neu eingegangen',
    accepted: 'Angenommen',
    preparing: 'In Zubereitung',
    delivering: 'Unterwegs',
    ready: 'Abholbereit',
    completed: 'Abgeschlossen',
    cancelled: 'Storniert',
  };
  wrap.innerHTML = orders
    .map((o) => {
      const dt = new Date(o.created_at);
      const dateStr = isNaN(dt.getTime())
        ? o.created_at
        : dt.toLocaleString('de-DE', {
            day: '2-digit',
            month: '2-digit',
            year: 'numeric',
            hour: '2-digit',
            minute: '2-digit',
          });
      const itemsHtml = (o.items || [])
        .map(
          (it) =>
            `<li>${it.quantity}× ${escapeHtml(it.item_name)}${it.variant_label ? ` <small>(${escapeHtml(it.variant_label)})</small>` : ''}</li>`
        )
        .join('');
      const stLabel = statusLabels[o.status] || o.status;
      const waOrderUrl = buildWhatsAppStatusUrl(o.order_number, stLabel);
      const animHtml = buildOrderStatusAnimationHtml(o);
      const isLiveActive = Boolean(animHtml);
      const timeHint = isLiveActive && (o.promised_time || o.estimated_minutes)
        ? `<div style="font-size:12px;font-weight:700;color:#15803d;margin-bottom:6px;">⏱️ ${o.promised_time ? `Zugesagte Zeit: ${escapeHtml(o.promised_time)} Uhr` : `Geschätzt: ca. ${Number(o.estimated_minutes)} Min.`}</div>`
        : '';
      return `
        <div class="cust-order-card">
          <div class="cust-order-top">
            <div>
              <strong>${escapeHtml(o.order_number)}</strong>
              <span class="cust-order-date">${escapeHtml(dateStr)} · ${o.order_type === 'pickup' ? 'Abholung' : 'Lieferung'}</span>
            </div>
            <div class="cust-order-status-side">
              <span class="cust-order-status st-${escapeHtml(o.status)}">${escapeHtml(stLabel)}</span>
              ${
                waOrderUrl
                  ? `<a class="wa-status-btn wa-status-pill-mini" href="${escapeHtml(waOrderUrl)}" target="_blank" rel="noopener noreferrer" title="Live über WhatsApp nach dem Bestellstatus fragen">${WHATSAPP_SVG_ICON}<span>Live-Chat</span></a>`
                  : ''
              }
            </div>
          </div>
          ${timeHint}
          ${animHtml}
          <ul class="cust-order-items">${itemsHtml}</ul>
          <div class="cust-order-bottom">
            <strong class="cust-order-total">${fmtPrice(o.total)}</strong>
            <div style="display:flex;gap:8px;">
              <button type="button" class="btn-secondary" style="padding:5px 10px;font-size:12px;" onclick="openOrderFromHistory('${escapeHtml(o.order_number)}')">Status</button>
              <button type="button" class="btn-primary" style="width:auto;padding:5px 12px;font-size:12px;" onclick="reorderFromHistory(${Number(o.id)})">Nochmal bestellen</button>
            </div>
          </div>
        </div>
      `;
    })
    .join('');
}

function openOrderFromHistory(orderNum) {
  closeModal('customerModalBackdrop');
  localStorage.setItem('fs_last_order', orderNum);
  openTrackOrderModal();
}

function reorderFromHistory(orderId) {
  const order = (state.customerOrders || []).find((o) => Number(o.id) === Number(orderId));
  if (!order || !Array.isArray(order.items)) return;
  let added = 0;
  for (const oi of order.items) {
    let foundItem = null;
    let foundCat = null;
    for (const cat of state.categories || []) {
      const hit = (cat.items || []).find((it) => Number(it.id) === Number(oi.item_id));
      if (hit) {
        foundItem = hit;
        foundCat = cat;
        break;
      }
    }
    // Fallback per Name, falls Artikel-ID neu vergeben wurde
    if (!foundItem && oi.item_name) {
      const cleanName = String(oi.item_name).replace(/\s*\(-\d+%\)\s*$/i, '').trim().toLowerCase();
      for (const cat of state.categories || []) {
        const hit = (cat.items || []).find((it) => String(it.name || '').trim().toLowerCase() === cleanName);
        if (hit) {
          foundItem = hit;
          foundCat = cat;
          break;
        }
      }
    }
    if (!foundItem) continue;
    const matchedVar =
      (foundItem.variants || []).find((v) => v.label === oi.variant_label) ||
      (foundItem.variants && foundItem.variants[0]);
    if (!matchedVar) continue;

    const effDisc = getEffectiveDiscount(foundItem, foundCat);
    const basePrice = applyItemDiscount(Number(matchedVar.price || 0), effDisc);
    const rawExtras = Array.isArray(oi.extras) ? oi.extras : [];
    const normalizedExtras = rawExtras
      .filter((ex) => ex && ex.name)
      .map((ex) => ({ id: Number(ex.id || 0), name: ex.name, price: Number(ex.price || 0) }));
    const extraIds = normalizedExtras.map((ex) => ex.id).filter(Boolean);
    const extrasSum = normalizedExtras.reduce((s, ex) => s + Number(ex.price || 0), 0);
    const unitTotal = Number((basePrice + extrasSum).toFixed(2));
    const note = String(oi.item_note || '').trim();
    const qty = Math.max(1, Number(oi.quantity || 1));
    const signature = `${foundItem.id}|${matchedVar.id}|${extraIds.slice().sort().join(',')}|${note}`;

    const existing = state.cart.find((c) => c.signature === signature);
    if (existing) {
      existing.quantity = Number(existing.quantity || 1) + qty;
      existing.base_price = basePrice;
      existing.unit_total = unitTotal;
    } else {
      state.cart.push({
        signature,
        item_id: foundItem.id,
        item_name: foundItem.name,
        variant_id: matchedVar.id,
        variant_label: matchedVar.label,
        base_price: basePrice,
        unit_total: unitTotal,
        extra_ids: extraIds,
        extras: normalizedExtras,
        item_note: note,
        quantity: qty,
      });
    }
    added += qty;
  }
  if (added > 0) {
    saveCart();
    renderCart();
    animateCartAdd();
    closeCustomerAppPage();
    showToast(`${added} ${added === 1 ? 'Gericht' : 'Gerichte'} mit aktuellem Preis in den Warenkorb gelegt!`);
  } else {
    showToast('Gerichte sind aktuell leider nicht mehr verfügbar.');
  }
}

function renderCustomerStampCard() {
  const wrap = document.getElementById('custStampCardWrap');
  if (!wrap) return;
  const s = state.settings || {};
  const prof = state.customerProfile || {};
  const vouchers = Number(prof.reward_vouchers ?? state.customerStats.reward_vouchers ?? 0);
  const stampEnabled = s.stamp_card_enabled === 'true';

  // Wenn Stempelkarte AUS ist UND der Kunde keine offene Kassen-Prämie hat -> ausblenden
  if (!stampEnabled && vouchers <= 0) {
    wrap.style.display = 'none';
    wrap.innerHTML = '';
    return;
  }

  const resolved = prof.resolved_reward || state.customerStats.resolved_reward || null;
  const goal = Math.max(2, Number((resolved && resolved.goal) || s.stamp_card_goal || 10));
  const minOrd = Math.max(0, Number(s.stamp_card_min_order || 15));
  const rewardLabel = (resolved && resolved.label) || s.stamp_card_reward_text || '1 Gratis-Baguette nach Wahl';
  const balance = Number(prof.stamp_balance ?? state.customerStats.stamp_balance ?? 0);

  const pct = Math.min(100, Math.round((balance / goal) * 100));
  let dotsHtml = '';
  for (let i = 1; i <= goal; i++) {
    const isHit = i <= balance;
    dotsHtml += `<span class="stamp-dot${isHit ? ' filled' : ''}">${
      isHit
        ? '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>'
        : i
    }</span>`;
  }

  wrap.style.display = 'block';
  wrap.innerHTML = `
    <section class="cust-stamp-card cp-vip-stamp">
      <div class="cp-vip-head">
        <div class="cp-ed-head-left">
          <span class="cp-ed-sec-ico">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 12 20 22 4 22 4 12"/><rect x="2" y="7" width="20" height="5" rx="1"/><line x1="12" y1="22" x2="12" y2="7"/><path d="M12 7H7.5a2.5 2.5 0 0 1 0-5C11 2 12 7 12 7z"/><path d="M12 7h4.5a2.5 2.5 0 0 0 0-5C13 2 12 7 12 7z"/></svg>
          </span>
          <div>
            <h4>Deine Stempelkarte</h4>
            <span>${balance} von ${goal} Stempeln${minOrd > 0 ? ` · ab ${fmtPrice(minOrd)}` : ''}</span>
          </div>
        </div>
        ${vouchers > 0 ? `<span class="cp-gift-green-pill">${vouchers}× GRATIS</span>` : `<span class="cp-vip-count">${balance}/${goal}</span>`}
      </div>
      ${stampEnabled ? `<div class="cp-vip-bar"><div class="cp-vip-bar-fill" style="width:${pct}%"></div></div><div class="stamp-circles cp-vip-dots">${dotsHtml}</div>` : ''}
      <div class="cp-vip-reward">
        ${
          vouchers > 0
            ? `Aktive Prämie: <strong>${escapeHtml(rewardLabel)}</strong> – wird automatisch abgezogen.`
            : `Prämie bei ${goal} Stempeln: <strong>${escapeHtml(rewardLabel)}</strong>`
        }
      </div>
      ${
        vouchers > 0 && resolved && (resolved.type === 'free_item' || resolved.type === 'free_category')
          ? `<button type="button" class="cp-gift-cta-orange" style="margin-top:11px;width:100%;" onclick="addFreeRewardItemToCart(); closeCustomerAppPage();">+ ${
              resolved.type === 'free_item'
                ? `${escapeHtml(resolved.item_name)} gratis hinzufügen`
                : `Gratis-Gericht (${escapeHtml(resolved.category_name || '')}) wählen`
            }</button>`
          : ''
      }
    </section>
  `;
}


function toggleHeaderMenu() {
  const menu = document.getElementById('topbarMenu');
  const toggle = document.getElementById('topMenuToggle');
  if (!menu || !toggle) return;
  const open = !menu.classList.contains('is-open');
  menu.classList.toggle('is-open', open);
  toggle.setAttribute('aria-expanded', String(open));
  toggle.setAttribute('aria-label', open ? 'Menü schließen' : 'Menü öffnen');
}

function closeHeaderMenu() {
  const menu = document.getElementById('topbarMenu');
  const toggle = document.getElementById('topMenuToggle');
  if (!menu || !toggle) return;
  menu.classList.remove('is-open');
  toggle.setAttribute('aria-expanded', 'false');
  toggle.setAttribute('aria-label', 'Menü öffnen');
}

function flipCategoryHome() {
  const badge = document.getElementById('catHomeBadge');
  window.scrollTo({ top: 0, behavior: 'smooth' });
  if (!badge) return;
  badge.classList.remove('flipping');
  void badge.offsetWidth;
  badge.classList.add('flipping');
  window.setTimeout(() => badge.classList.remove('flipping'), 950);
}

let _topLogoFallRunning = false;

async function fallTopLogo(event) {
  if (event && event.preventDefault) event.preventDefault();
  const logo = event && event.currentTarget ? event.currentTarget : document.querySelector('.topbar-logo-link');
  if (!logo || _topLogoFallRunning) return;
  const cartTarget = () => {
    const candidates = window.innerWidth <= 1040
      ? [document.getElementById('mobTabCartBtn'), document.getElementById('mobileCartBar'), document.querySelector('#cartSidebar .cart-head-brand')]
      : [document.querySelector('#cartSidebar .cart-head-brand'), document.getElementById('mobileCartBar'), document.getElementById('mobTabCartBtn')];
    return candidates.find((el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const st = window.getComputedStyle(el);
      return r.width > 0 && r.height > 0 && st.display !== 'none' && st.visibility !== 'hidden';
    }) || null;
  };

  _topLogoFallRunning = true;
  const start = logo.getBoundingClientRect();
  const clickedPosition = { left: start.left, top: start.top };
  const pausedAnimationTimes = logo.getAnimations()
    .filter((animation) => typeof animation.animationName === 'string')
    .map((animation, index) => ({ name: animation.animationName, index, currentTime: animation.currentTime }));
  let startingAngle = 0;
  try {
    const transform = window.getComputedStyle(logo).transform;
    if (transform && transform !== 'none') {
      const matrix = new DOMMatrixReadOnly(transform);
      startingAngle = Math.atan2(matrix.b, matrix.a) * (180 / Math.PI);
    }
  } catch (_err) {
    startingAngle = 0;
  }
  const returnAngle = 1440 + startingAngle;
  const layoutWidth = Number(logo.offsetWidth) || start.width;
  const layoutHeight = Number(logo.offsetHeight) || start.height;
  const badgeSize = Math.max(1, Math.round(Math.min(layoutWidth || start.width, layoutHeight || start.height)));
  const badgeLeft = clickedPosition.left + (start.width - badgeSize) / 2;
  const badgeTop = clickedPosition.top + (start.height - badgeSize) / 2;
  const clone = logo.cloneNode(true);
  clone.removeAttribute('id');
  clone.removeAttribute('href');
  clone.removeAttribute('onclick');
  clone.querySelectorAll('[id]').forEach((el) => el.removeAttribute('id'));
  clone.classList.add('top-logo-fall-clone');
  Object.assign(clone.style, {
    position: 'fixed', left: `${badgeLeft}px`, top: `${badgeTop}px`,
    width: `${badgeSize}px`, height: `${badgeSize}px`, minWidth: `${badgeSize}px`, maxWidth: `${badgeSize}px`,
    minHeight: `${badgeSize}px`, maxHeight: `${badgeSize}px`, flex: `0 0 ${badgeSize}px`, aspectRatio: '1 / 1',
    boxSizing: 'border-box', borderRadius: '50%', overflow: 'hidden', margin: '0',
    zIndex: '100000', pointerEvents: 'none', visibility: 'visible',
  });
  const cloneImage = clone.querySelector('img');
  if (cloneImage) Object.assign(cloneImage.style, { display: 'block', width: '100%', height: '100%', maxWidth: 'none', maxHeight: 'none', objectFit: 'contain', objectPosition: 'center', borderRadius: '50%', background: '#fff', padding: '0', transform: 'none' });
  logo.classList.add('top-logo-fall-hidden');
  document.body.appendChild(clone);

  try {
    const target = cartTarget();
    const targetRect = target ? target.getBoundingClientRect() : null;
    const targetDX = targetRect
      ? targetRect.left + targetRect.width / 2 - badgeLeft - badgeSize / 2
      : window.innerWidth - badgeLeft - badgeSize - 8;
    const targetDY = targetRect
      ? targetRect.top + targetRect.height / 2 - badgeTop - badgeSize / 2
      : window.innerHeight - badgeTop - badgeSize - 10;
    const controlX = targetDX * 0.5;
    const controlY = Math.max(100, targetDY * 0.72 + 110);
    const startTime = performance.now();
    const duration = 1500;
    const requestFrame = window.requestAnimationFrame
      ? window.requestAnimationFrame.bind(window)
      : (callback) => window.setTimeout(() => callback(performance.now()), 16);

    // A frame-driven quadratic path keeps the logo moving continuously, even without WAAPI.
    const moveIntoCart = (now) => {
      const t = Math.min(1, Math.max(0, (now - startTime) / duration));
      const inv = 1 - t;
      const x = 2 * inv * t * controlX + t * t * targetDX;
      const y = 2 * inv * t * controlY + t * t * targetDY;
      const scale = 1 - 0.92 * t * t;
      clone.style.transform = `translate3d(${x}px,${y}px,0) rotate(${1080 * t}deg) scale(${scale})`;
      clone.style.opacity = String(1 - 0.12 * t);
      if (t < 1) {
        requestFrame(moveIntoCart);
        return;
      }

      // It fully disappears into the cart, then re-enters from above instead of popping back.
      clone.style.transform = `translate3d(${targetDX}px,${targetDY}px,0) rotate(1080deg) scale(.035)`;
      clone.style.opacity = '0';
      window.setTimeout(() => {
        clone.style.left = `${badgeLeft}px`;
        clone.style.top = `${badgeTop}px`;
        const fromAbove = -badgeTop - badgeSize - 18;
        clone.style.transform = `translate3d(-8px,${fromAbove}px,0) rotate(1080deg) scale(.72)`;
        clone.style.opacity = '0';
        const returnStart = performance.now();
        const returnDuration = 760;
        const fallBackFromTop = (returnNow) => {
          const r = Math.min(1, Math.max(0, (returnNow - returnStart) / returnDuration));
          const y = fromAbove * (1 - r);
          const x = -8 * (1 - r);
          clone.style.transform = `translate3d(${x}px,${y}px,0) rotate(${1080 + (returnAngle - 1080) * r}deg) scale(${0.72 + 0.28 * r})`;
          clone.style.opacity = String(Math.min(1, r * 2.8));
          if (r < 1) {
            requestFrame(fallBackFromTop);
            return;
          }

          // Two small, damped 2D tennis-ball bounces before settling back into the logo spot.
          const bounceFrames = [
            { t: 0, y: 0, squash: 1 },
            { t: 0.15, y: -42, squash: 1 },
            { t: 0.33, y: 0, squash: 0.78 },
            { t: 0.43, y: 0, squash: 1 },
            { t: 0.59, y: -21, squash: 1 },
            { t: 0.78, y: 0, squash: 0.84 },
            { t: 0.9, y: 0, squash: 1 },
            { t: 1, y: 0, squash: 1 },
          ];
          const bounceStart = performance.now();
          const bounceDuration = 860;
          const settleWithBounces = (bounceNow) => {
            const b = Math.min(1, Math.max(0, (bounceNow - bounceStart) / bounceDuration));
            let i = 0;
            while (i < bounceFrames.length - 2 && b > bounceFrames[i + 1].t) i += 1;
            const a = bounceFrames[i];
            const next = bounceFrames[i + 1];
            const segment = Math.min(1, (b - a.t) / (next.t - a.t));
            const eased = segment * segment * (3 - 2 * segment);
            const bounceY = a.y + (next.y - a.y) * eased;
            const squash = a.squash + (next.squash - a.squash) * eased;
            clone.style.transform = `translate3d(0,${bounceY}px,0) rotate(${returnAngle}deg) scale(1,${squash})`;
            if (b < 1) {
              requestFrame(settleWithBounces);
              return;
            }
            // Match the paused wheel angle exactly so resuming it does not jump after landing.
            clone.style.transform = `translate3d(0,0,0) rotate(${returnAngle}deg) scale(1)`;
            // Resume the wheel from its exact click-time CSS animation phase and screen position.
            const liveAnimations = logo.getAnimations()
              .filter((animation) => typeof animation.animationName === 'string');
            pausedAnimationTimes.forEach((saved) => {
              const live = liveAnimations[saved.index];
              if (live && live.animationName === saved.name && saved.currentTime != null) live.currentTime = saved.currentTime;
            });
            logo.classList.remove('top-logo-fall-hidden');
            requestFrame(() => {
              clone.remove();
              _topLogoFallRunning = false;
            });
          };
          requestFrame(settleWithBounces);
        };
        requestFrame(fallBackFromTop);
      }, 180);
    };
    requestFrame(moveIntoCart);
  } catch (_err) {
    clone.remove();
    logo.classList.remove('top-logo-fall-hidden');
    _topLogoFallRunning = false;
  }
}

document.addEventListener('click', (event) => {
  if (!event.target.closest('.topbar-menu-wrap')) closeHeaderMenu();
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') closeHeaderMenu();
});

function dismissCookies(choice) {
  localStorage.setItem('fs_cookie_choice', choice);
  document.getElementById('cookieBanner').style.display = 'none';
}


let _mobileNavScrollTimer = 0;
let _mobileNavScrollIgnoreUntil = 0;
function keepMobileNavVisibleForNavigation() {
  if (window.innerWidth > 1040) return;
  _mobileNavScrollIgnoreUntil = performance.now() + 1400;
  window.clearTimeout(_mobileNavScrollTimer);
  const nav = document.getElementById('customerMobileNav');
  if (nav) nav.classList.remove('nav-scroll-hidden');
}
function temporarilyHideMobileNavDuringScroll(event) {
  if (window.innerWidth > 1040 || performance.now() < _mobileNavScrollIgnoreUntil) return;
  const target = event && event.target;
  if (target && target.closest && target.closest('#customerMobileNav')) return;
  const nav = document.getElementById('customerMobileNav');
  if (!nav) return;
  if (nav.classList.contains('portal-open')) {
    window.clearTimeout(_mobileNavScrollTimer);
    nav.classList.remove('nav-scroll-hidden');
    return;
  }
  nav.classList.add('nav-scroll-hidden');
  window.clearTimeout(_mobileNavScrollTimer);
  _mobileNavScrollTimer = window.setTimeout(() => {
    nav.classList.remove('nav-scroll-hidden');
  }, 430);
}
document.addEventListener('scroll', temporarilyHideMobileNavDuringScroll, { capture: true, passive: true });
window.addEventListener('scroll', temporarilyHideMobileNavDuringScroll, { passive: true });

init();
