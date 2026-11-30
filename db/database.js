const fs = require('fs');
const path = require('path');
const initSqlJs = require('sql.js');
const {
  DEFAULT_CATEGORIES,
  DEFAULT_ITEMS,
  DEFAULT_EXTRAS,
  DEFAULT_SETTINGS,
  DEFAULT_DELIVERY_ZONES,
} = require('./seedData');

const DATA_DIR = path.join(__dirname, '..', 'data');
const DB_PATH = path.join(DATA_DIR, 'feuerstein.sqlite');
const STREETS_SEED_PATH = path.join(__dirname, 'streetsSeed.json');

let SQL = null;
let db = null;

function persist() {
  if (!db) return;
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  const binary = db.export();
  const tmpPath = `${DB_PATH}.tmp`;
  fs.writeFileSync(tmpPath, Buffer.from(binary));
  fs.renameSync(tmpPath, DB_PATH);
}

// Atomarer synchroner Bestellschreibvorgang für den EINZELINSTANZ-Betrieb.
// Bei Fehlern wird der vollständige Zustand vor dem Vorgang wiederhergestellt.
function atomicPersist(callback) {
  if (!db) throw new Error('Database not initialized');
  const before = db.export();
  try {
    db.run('BEGIN IMMEDIATE');
    const result = callback();
    if (result && typeof result.then === 'function') throw new Error('Atomic callback must be synchronous');
    db.run('COMMIT');
    persist();
    return result;
  } catch (err) {
    const failed = db;
    db = new SQL.Database(before);
    db.run('PRAGMA foreign_keys = ON;');
    try { failed.close(); } catch (_) {}
    throw err;
  }
}

function queryAll(sql, params = []) {
  const stmt = db.prepare(sql);
  stmt.bind(params);
  const rows = [];
  while (stmt.step()) {
    rows.push(stmt.getAsObject());
  }
  stmt.free();
  return rows;
}

function queryOne(sql, params = []) {
  const rows = queryAll(sql, params);
  return rows.length > 0 ? rows[0] : null;
}

function run(sql, params = []) {
  db.run(sql, params);
  const row = queryOne('SELECT last_insert_rowid() AS id');
  return row ? row.id : null;
}

function ensureColumn(table, column, definition) {
  const cols = queryAll(`PRAGMA table_info(${table})`);
  const exists = cols.some((c) => c.name === column);
  if (!exists) {
    db.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

function createSchema() {
  db.run(`
    CREATE TABLE IF NOT EXISTS categories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      slug TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      description TEXT DEFAULT '',
      image_url TEXT DEFAULT '',
      option_group TEXT DEFAULT 'none',
      sort_order INTEGER DEFAULT 0,
      active INTEGER DEFAULT 1
    );

    CREATE TABLE IF NOT EXISTS menu_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      category_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      description TEXT DEFAULT '',
      note TEXT DEFAULT '',
      image_url TEXT DEFAULT '',
      popular INTEGER DEFAULT 0,
      spicy INTEGER DEFAULT 0,
      vegetarian INTEGER DEFAULT 0,
      available INTEGER DEFAULT 1,
      sort_order INTEGER DEFAULT 0,
      FOREIGN KEY (category_id) REFERENCES categories(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS item_variants (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      item_id INTEGER NOT NULL,
      label TEXT NOT NULL,
      price REAL NOT NULL,
      sort_order INTEGER DEFAULT 0,
      FOREIGN KEY (item_id) REFERENCES menu_items(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS extras (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_key TEXT NOT NULL,
      name TEXT NOT NULL,
      price REAL NOT NULL DEFAULT 0,
      available INTEGER DEFAULT 1,
      sort_order INTEGER DEFAULT 0
    );


    CREATE TABLE IF NOT EXISTS delivery_zones (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      zip_code TEXT UNIQUE NOT NULL,
      city TEXT NOT NULL DEFAULT 'Bremen',
      min_order REAL NOT NULL DEFAULT 18.0,
      delivery_fee REAL NOT NULL DEFAULT 1.0,
      active INTEGER DEFAULT 1,
      sort_order INTEGER DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS delivery_streets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      zip_code TEXT NOT NULL,
      street_name TEXT NOT NULL,
      active INTEGER DEFAULT 1,
      UNIQUE(zip_code, street_name)
    );

    CREATE INDEX IF NOT EXISTS idx_delivery_streets_zip ON delivery_streets(zip_code);

    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_number TEXT UNIQUE NOT NULL,
      status TEXT NOT NULL DEFAULT 'new',
      order_type TEXT NOT NULL DEFAULT 'delivery',
      customer_name TEXT NOT NULL,
      customer_phone TEXT NOT NULL,
      customer_email TEXT DEFAULT '',
      street TEXT DEFAULT '',
      house_number TEXT DEFAULT '',
      zip_code TEXT DEFAULT '',
      city TEXT DEFAULT 'Bremen',
      floor_bell TEXT DEFAULT '',
      notes TEXT DEFAULT '',
      requested_time TEXT DEFAULT 'Schnellstmöglich',
      payment_method TEXT NOT NULL DEFAULT 'cash',
      payment_status TEXT NOT NULL DEFAULT 'pending',
      payment_ref TEXT DEFAULT '',
      subtotal REAL NOT NULL DEFAULT 0,
      delivery_fee REAL NOT NULL DEFAULT 0,
      total REAL NOT NULL DEFAULT 0,
      estimated_minutes INTEGER DEFAULT 40,
      promised_time TEXT DEFAULT '',
      accepted_at TEXT DEFAULT '',
      re_number INTEGER DEFAULT 0,
      an_number INTEGER DEFAULT 0,
      customer_no INTEGER DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS order_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL,
      item_id INTEGER,
      item_code TEXT DEFAULT '',
      item_name TEXT NOT NULL,
      variant_label TEXT DEFAULT '',
      unit_price REAL NOT NULL,
      quantity INTEGER NOT NULL DEFAULT 1,
      extras_json TEXT DEFAULT '[]',
      item_note TEXT DEFAULT '',
      tax_rate INTEGER DEFAULT 7,
      line_total REAL NOT NULL,
      FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS offers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      price REAL NOT NULL DEFAULT 0,
      image_url TEXT NOT NULL DEFAULT '',
      config_json TEXT NOT NULL DEFAULT '[]',
      schedule_json TEXT NOT NULL DEFAULT '{}',
      active INTEGER NOT NULL DEFAULT 0,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS reviews (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_number TEXT UNIQUE NOT NULL,
      customer_name TEXT NOT NULL,
      rating INTEGER NOT NULL,
      comment TEXT DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS otp_codes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      phone_norm TEXT NOT NULL,
      code TEXT NOT NULL,
      verify_token TEXT DEFAULT '',
      verified INTEGER DEFAULT 0,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_otp_phone ON otp_codes(phone_norm);

    CREATE TABLE IF NOT EXISTS customers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL UNIQUE,
      password_hash TEXT NOT NULL,
      first_name TEXT NOT NULL,
      last_name TEXT NOT NULL DEFAULT '',
      phone TEXT DEFAULT '',
      street_name TEXT DEFAULT '',
      house_number TEXT DEFAULT '',
      zip_code TEXT DEFAULT '',
      city TEXT DEFAULT 'Bremen',
      floor_bell TEXT DEFAULT '',
      company TEXT DEFAULT '',
      delivery_notes TEXT DEFAULT '',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS customer_sessions (
      token TEXT PRIMARY KEY,
      customer_id INTEGER NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_customer_sessions_cid ON customer_sessions(customer_id);

    CREATE TABLE IF NOT EXISTS stamp_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id INTEGER NOT NULL,
      delta_stamps INTEGER DEFAULT 0,
      delta_vouchers INTEGER DEFAULT 0,
      amount_eur REAL DEFAULT 0,
      source TEXT DEFAULT 'pos',
      note TEXT DEFAULT '',
      created_at TEXT NOT NULL,
      FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_stamp_logs_cid ON stamp_logs(customer_id);

    CREATE TABLE IF NOT EXISTS blocked_entries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      phone TEXT NOT NULL DEFAULT '',
      phone_norm TEXT NOT NULL DEFAULT '',
      email TEXT NOT NULL DEFAULT '',
      customer_name TEXT NOT NULL DEFAULT '',
      address TEXT NOT NULL DEFAULT '',
      reason TEXT NOT NULL DEFAULT '',
      customer_id INTEGER DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_blocked_phone_norm ON blocked_entries(phone_norm);
    CREATE INDEX IF NOT EXISTS idx_blocked_email ON blocked_entries(email);
  `);

  // Safe migrations for existing DB files
  ensureColumn('categories', 'image_url', "TEXT DEFAULT ''");
  ensureColumn('categories', 'discount_percent', 'REAL DEFAULT 0');
  ensureColumn('categories', 'discount_valid_from', "TEXT DEFAULT ''");
  ensureColumn('categories', 'discount_valid_until', "TEXT DEFAULT ''");
  ensureColumn('menu_items', 'discount_percent', 'REAL DEFAULT 0');
  ensureColumn('menu_items', 'discount_valid_from', "TEXT DEFAULT ''");
  ensureColumn('menu_items', 'discount_valid_until', "TEXT DEFAULT ''");
  ensureColumn('menu_items', 'option_group', "TEXT DEFAULT ''");
  ensureColumn('categories', 'option_extra_ids', "TEXT DEFAULT ''");
  ensureColumn('extras', 'price_mode', "TEXT DEFAULT 'standard'");
  ensureColumn('extras', 'price_26', 'REAL DEFAULT NULL');
  ensureColumn('extras', 'price_32', 'REAL DEFAULT NULL');
  ensureColumn('extras', 'price_40', 'REAL DEFAULT NULL');
  ensureColumn('menu_items', 'option_extra_ids', "TEXT DEFAULT ''");
  ensureColumn('menu_items', 'winorder_article_no', "TEXT DEFAULT ''");
  ensureColumn('offers', 'schedule_json', "TEXT DEFAULT '{}'");
  ensureColumn('offers', 'image_url', "TEXT DEFAULT ''");
  ensureColumn('customers', 'stamp_balance', 'INTEGER DEFAULT 0');
  ensureColumn('customers', 'reward_vouchers', 'INTEGER DEFAULT 0');
  ensureColumn('customers', 'reward_item_id', 'INTEGER DEFAULT 0');
  ensureColumn('customers', 'reward_item_name', "TEXT DEFAULT ''");
  ensureColumn('customers', 'reward_value_eur', 'REAL DEFAULT 0');
  ensureColumn('customers', 'is_blocked', 'INTEGER DEFAULT 0');
  ensureColumn('customers', 'blocked_reason', "TEXT DEFAULT ''");
  ensureColumn('customers', 'blocked_at', "TEXT DEFAULT ''");
  ensureColumn('orders', 'customer_id', 'INTEGER DEFAULT 0');
  ensureColumn('orders', 'house_number', "TEXT DEFAULT ''");
  ensureColumn('orders', 'promised_time', "TEXT DEFAULT ''");
  ensureColumn('orders', 'accepted_at', "TEXT DEFAULT ''");
  ensureColumn('orders', 're_number', 'INTEGER DEFAULT 0');
  ensureColumn('orders', 'an_number', 'INTEGER DEFAULT 0');
  ensureColumn('orders', 'customer_no', 'INTEGER DEFAULT 0');
  ensureColumn('orders', 'winorder_synced', 'INTEGER DEFAULT 0');
  ensureColumn('orders', 'winorder_status', "TEXT DEFAULT ''");
  ensureColumn('orders', 'discount_percent', 'REAL DEFAULT 0');
  ensureColumn('orders', 'discount_amount', 'REAL DEFAULT 0');
  ensureColumn('orders', 'stamp_awarded', 'INTEGER DEFAULT 0');
  ensureColumn('orders', 'stamp_reward_applied', 'INTEGER DEFAULT 0');
  ensureColumn('orders', 'stamp_reward_discount', 'REAL DEFAULT 0');
  ensureColumn('orders', 'stamp_reward_label', "TEXT DEFAULT ''");
  ensureColumn('order_items', 'tax_rate', 'INTEGER DEFAULT 7');
  ensureColumn('order_items', 'item_code', "TEXT DEFAULT ''");

  db.run(`
    CREATE TABLE IF NOT EXISTS marketing_drafts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      subject TEXT NOT NULL,
      headline TEXT DEFAULT '',
      body TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'draft',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS marketing_subscribers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL DEFAULT 'pending',
      consent_source TEXT DEFAULT 'website',
      consent_at TEXT DEFAULT '',
      confirmed_at TEXT DEFAULT '',
      confirm_token_hash TEXT DEFAULT '',
      unsubscribe_token_hash TEXT DEFAULT '',
      unsubscribed_at TEXT DEFAULT '',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_marketing_subscribers_status ON marketing_subscribers(status);
    CREATE TABLE IF NOT EXISTS wa_contacts (id INTEGER PRIMARY KEY AUTOINCREMENT, phone TEXT NOT NULL UNIQUE, status TEXT NOT NULL, consent_at TEXT NOT NULL, confirmed_at TEXT DEFAULT '', stopped_at TEXT DEFAULT '', consent_version TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS wa_campaigns (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, template_name TEXT NOT NULL, language TEXT NOT NULL, status TEXT NOT NULL, target_count INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS wa_deliveries (id INTEGER PRIMARY KEY AUTOINCREMENT, campaign_id INTEGER NOT NULL, contact_id INTEGER NOT NULL, status TEXT NOT NULL, provider_id TEXT DEFAULT '', created_at TEXT NOT NULL, sent_at TEXT DEFAULT '', delivered_at TEXT DEFAULT '', read_at TEXT DEFAULT '', failed_at TEXT DEFAULT '', UNIQUE(campaign_id,contact_id));
    CREATE TABLE IF NOT EXISTS wa_webhook_events (event_key TEXT PRIMARY KEY, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS marketing_suppressions (email TEXT PRIMARY KEY, reason TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS marketing_webhook_events (event_id TEXT PRIMARY KEY, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS marketing_options (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS marketing_unsubscribe_tokens (token_hash TEXT PRIMARY KEY, subscriber_id INTEGER NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS marketing_deliveries (id INTEGER PRIMARY KEY AUTOINCREMENT, draft_id INTEGER NOT NULL, subscriber_id INTEGER NOT NULL, status TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(draft_id, subscriber_id));
  `);
  ensureColumn('customers', 'privacy_ack_at', "TEXT DEFAULT ''");
  ensureColumn('customers', 'privacy_ack_version', "TEXT DEFAULT ''");
  ensureColumn('marketing_subscribers', 'tracking_consent', 'INTEGER DEFAULT 0');
  ensureColumn('marketing_subscribers', 'tracking_consent_at', "TEXT DEFAULT ''");
  ensureColumn('marketing_deliveries', 'provider_message_id', "TEXT DEFAULT ''");
  ensureColumn('marketing_deliveries', 'tracking_token_hash', "TEXT DEFAULT ''");
  ensureColumn('marketing_deliveries', 'opened_at', "TEXT DEFAULT ''");
  ensureColumn('marketing_deliveries', 'clicked_at', "TEXT DEFAULT ''");
  ensureColumn('marketing_deliveries', 'delivered_at', "TEXT DEFAULT ''");
  ensureColumn('marketing_deliveries', 'bounced_at', "TEXT DEFAULT ''");
  ensureColumn('marketing_deliveries', 'complained_at', "TEXT DEFAULT ''");
  ensureColumn('marketing_subscribers', 'consent_version', "TEXT DEFAULT ''");
  ensureColumn('marketing_drafts', 'target_count', 'INTEGER DEFAULT 0');
  ensureColumn('marketing_drafts', 'image_url', "TEXT DEFAULT ''");
  ensureColumn('marketing_drafts', 'pdf_file', "TEXT DEFAULT ''");
  ensureColumn('marketing_drafts', 'button_text', "TEXT DEFAULT ''");
  ensureColumn('marketing_drafts', 'button_url', "TEXT DEFAULT ''");
  ensureColumn('marketing_drafts', 'scheduled_at', "TEXT DEFAULT ''");
  ensureColumn('marketing_subscribers', 'confirm_expires_at', "TEXT DEFAULT ''");
  ensureColumn('marketing_subscribers', 'confirm_sent_at', "TEXT DEFAULT ''");
}

function seedDeliveryZonesIfEmpty() {
  const zoneCount = queryOne('SELECT COUNT(*) AS cnt FROM delivery_zones').cnt;
  if (zoneCount === 0) {
    DEFAULT_DELIVERY_ZONES.forEach((z) => {
      run(
        `INSERT OR IGNORE INTO delivery_zones (zip_code, city, min_order, delivery_fee, active, sort_order)
         VALUES (?, ?, ?, ?, 1, ?)`,
        [z.zip_code, z.city, Number(z.min_order), Number(z.delivery_fee), z.sort_order]
      );
    });
  }

  const streetCount = queryOne('SELECT COUNT(*) AS cnt FROM delivery_streets').cnt;
  if (streetCount === 0 && fs.existsSync(STREETS_SEED_PATH)) {
    try {
      const streetMap = JSON.parse(fs.readFileSync(STREETS_SEED_PATH, 'utf8'));
      db.run('BEGIN TRANSACTION');
      const stmt = db.prepare(
        'INSERT OR IGNORE INTO delivery_streets (zip_code, street_name, active) VALUES (?, ?, 1)'
      );
      Object.entries(streetMap).forEach(([zip, streets]) => {
        if (!Array.isArray(streets)) return;
        streets.forEach((street) => {
          const clean = String(street || '').trim();
          if (clean) {
            stmt.run([String(zip).trim(), clean]);
          }
        });
      });
      stmt.free();
      db.run('COMMIT');
    } catch (e) {
      try {
        db.run('ROLLBACK');
      } catch (_) {}
      console.error('Failed to seed delivery streets:', e);
    }
  }
}

function migrateMenuCategoryNamesV1() {
  const done = queryOne("SELECT value FROM settings WHERE key = 'menu_names_v1_applied'");
  if (done) return;

  const categoryNames = {
    'pizza-klassiker': 'Pizza',
    'pizza-zusammenstellen': 'Wunschpizza',
    'pizza-calzone': 'Calzone',
    'pizza-calzone-zusammenstellen': 'Wunsch-Calzone',
  };
  Object.entries(categoryNames).forEach(([slug, name]) => {
    db.run('UPDATE categories SET name = ? WHERE slug = ? AND name IN (?, ?)', [
      name, slug,
      slug === 'pizza-klassiker' ? 'Pizza Klassiker' :
        slug === 'pizza-zusammenstellen' ? 'Pizza zusammenstellen' :
        slug === 'pizza-calzone' ? 'Pizza Calzone' : 'Pizza Calzone zusammenstellen',
      name,
    ]);
  });

  const calzoneNames = [
    ['Pizza Calzone Mista, Ø 26 cm', 'Calzone Mista'],
    ['Pizza Calzone Gyros, Ø 26 cm', 'Calzone Gyros'],
    ['Pizza Calzone Tonno, Ø 26 cm', 'Calzone Tonno'],
    ['Pizza Calzone Hawaii, Ø 26 cm', 'Calzone Hawaii'],
    ['Pizza Calzone Chicken Tsatsiki, Ø 26 cm', 'Calzone Chicken Tsatsiki'],
    ['Pizza Calzone Mexico, Ø 26 cm', 'Calzone Mexico'],
    ['Pizza Calzone Döner (Drehspieß), Ø 26 cm', 'Calzone Döner (Drehspieß)'],
    ['Pizza Calzone Chicken Curry, Ø 26 cm', 'Calzone Chicken Curry'],
    ['Pizza Calzone zusammenstellen, Ø 26 cm', 'Wunsch-Calzone'],
  ];
  calzoneNames.forEach(([oldName, newName]) => {
    const oldItem = queryOne('SELECT id FROM menu_items WHERE name = ?', [oldName]);
    if (!oldItem) return;
    db.run('UPDATE menu_items SET name = ? WHERE id = ?', [newName, oldItem.id]);
    db.run("UPDATE item_variants SET label = 'Einheitsgröße' WHERE item_id = ? AND label = 'Ø 26 cm'", [oldItem.id]);
  });
  run("INSERT OR REPLACE INTO settings (key, value) VALUES ('menu_names_v1_applied', 'true')");
}

function insertDefaultExtra(extra, sortOrder) {
  const base = Math.max(0, Number(extra.price || 0));
  const isPizzaExtra = extra.group_key === 'pizza_extras';
  return run(
    `INSERT INTO extras (group_key, name, price, available, sort_order, price_mode, price_26, price_32, price_40)
     VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?)`,
    [
      extra.group_key,
      extra.name,
      base,
      sortOrder,
      isPizzaExtra ? 'sizes' : 'standard',
      isPizzaExtra ? base : null,
      isPizzaExtra ? Math.round(base * 1.2 * 10) / 10 : null,
      isPizzaExtra ? Math.round(base * 1.5 * 10) / 10 : null,
    ]
  );
}

function seedMenuIfEmpty(forceReset = false) {
  // Remove the retired A/B/C group feature while preserving each ingredient's own size prices.
  const retiredGroupTable = queryOne("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'ingredient_groups'");
  if (retiredGroupTable) {
    const extraColumns = new Set(queryAll('PRAGMA table_info(extras)').map((column) => column.name));
    if (extraColumns.has('ingredient_group_id') && extraColumns.has('use_group_price')) {
      db.run('UPDATE extras SET ingredient_group_id = NULL, use_group_price = 0');
    }
    db.run('DROP TABLE ingredient_groups');
  }
  if (forceReset) {
    db.run('DELETE FROM item_variants');
    db.run('DELETE FROM menu_items');
    db.run('DELETE FROM categories');
    db.run('DELETE FROM extras');
  }

  const catCount = queryOne('SELECT COUNT(*) AS cnt FROM categories').cnt;
  if (catCount === 0) {
    const slugToId = {};
    DEFAULT_CATEGORIES.forEach((cat) => {
      const catId = run(
        `INSERT INTO categories (slug, name, description, image_url, option_group, sort_order, active)
         VALUES (?, ?, ?, ?, ?, ?, 1)`,
        [
          cat.slug,
          cat.name,
          cat.description,
          cat.image_url || '',
          cat.option_group || 'none',
          cat.sort_order,
        ]
      );
      slugToId[cat.slug] = catId;
    });

    DEFAULT_ITEMS.forEach((item, idx) => {
      const catId = slugToId[item.category_slug];
      if (!catId) return;
      const itemId = run(
        `INSERT INTO menu_items (category_id, name, description, note, image_url, popular, spicy, vegetarian, available, sort_order)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
        [
          catId,
          item.name,
          item.description || '',
          item.note || '',
          item.image_url || '',
          item.popular ? 1 : 0,
          item.spicy ? 1 : 0,
          item.vegetarian ? 1 : 0,
          idx + 1,
        ]
      );
      (item.variants || []).forEach((v, vIdx) => {
        run(
          `INSERT INTO item_variants (item_id, label, price, sort_order)
           VALUES (?, ?, ?, ?)`,
          [itemId, v.label, Number(v.price), vIdx + 1]
        );
      });
    });
  }

  migrateMenuCategoryNamesV1();

  // One-time safe backfill of default category banners & all 91 item product images for existing databases
  const mediaFlag = queryOne("SELECT value FROM settings WHERE key = 'media_items_v2_applied'");
  if (!mediaFlag || forceReset) {
    DEFAULT_CATEGORIES.forEach((cat) => {
      if (!cat.image_url) return;
      db.run(
        "UPDATE categories SET image_url = ? WHERE slug = ? AND (image_url IS NULL OR TRIM(image_url) = '')",
        [cat.image_url, cat.slug]
      );
    });
    DEFAULT_ITEMS.forEach((item) => {
      if (!item.image_url) return;
      db.run(
        "UPDATE menu_items SET image_url = ? WHERE name = ? AND (image_url IS NULL OR TRIM(image_url) = '')",
        [item.image_url, item.name]
      );
    });
    if (mediaFlag) {
      db.run("UPDATE settings SET value = 'true' WHERE key = 'media_items_v2_applied'");
    } else {
      run("INSERT INTO settings (key, value) VALUES ('media_items_v2_applied', 'true')");
    }
  }

  const extrasCount = queryOne('SELECT COUNT(*) AS cnt FROM extras').cnt;
  if (extrasCount === 0) {
    DEFAULT_EXTRAS.forEach((ex, idx) => insertDefaultExtra(ex, idx + 1));
  } else {
    // Ensure bread_choice extras (Weizen / Vollkorn for Baguettes) exist on existing DBs
    const breadCount = queryOne("SELECT COUNT(*) AS cnt FROM extras WHERE group_key = 'bread_choice'").cnt;
    if (breadCount === 0) {
      DEFAULT_EXTRAS.filter((ex) => ex.group_key === 'bread_choice').forEach((ex, idx) => insertDefaultExtra(ex, idx + 1));
    }
    // One-time migration: ensure Top-Saucen (Hollandaise, Curry-Sauce, BBQ-Sauce) & Baguette option_group exist
    const saucesMigrated = queryOne("SELECT value FROM settings WHERE key = 'sauces_extras_v1_applied'");
    if (!saucesMigrated) {
      const topSauces = [
        { name: 'Sauce hollandaise', price: 1.5, sort: 1 },
        { name: 'Curry-Sauce', price: 1.5, sort: 2 },
        { name: 'BBQ-Sauce', price: 1.5, sort: 3 },
      ];
      topSauces.forEach((s) => {
        const exists = queryOne(
          "SELECT id FROM extras WHERE group_key = 'pizza_extras' AND LOWER(name) = LOWER(?)",
          [s.name]
        );
        if (!exists) {
          run(
            "INSERT INTO extras (group_key, name, price, available, sort_order) VALUES ('pizza_extras', ?, ?, 1, ?)",
            [s.name, s.price, s.sort]
          );
        } else {
          run('UPDATE extras SET sort_order = ? WHERE id = ?', [s.sort, exists.id]);
        }
      });
      const bagCat = queryOne("SELECT id, option_group FROM categories WHERE slug = 'baguette'");
      if (bagCat && (!bagCat.option_group || bagCat.option_group === 'dip_choice')) {
        run("UPDATE categories SET option_group = 'bread_choice,dip_choice,pizza_extras' WHERE id = ?", [bagCat.id]);
      }
      run("INSERT OR REPLACE INTO settings (key, value) VALUES ('sauces_extras_v1_applied', 'true')");
    }
    // One-time migration: ensure 'Ohne Dip' option exists for all included dip choices
    const ohneDipMigrated = queryOne("SELECT value FROM settings WHERE key = 'ohne_dip_v1_applied'");
    if (!ohneDipMigrated) {
      const hasOhne = queryOne(
        "SELECT id FROM extras WHERE group_key = 'dip_choice' AND LOWER(name) LIKE '%ohne dip%'"
      );
      if (!hasOhne) {
        const maxSort = queryOne("SELECT COALESCE(MAX(sort_order), 0) AS m FROM extras WHERE group_key = 'dip_choice'").m;
        run(
          "INSERT INTO extras (group_key, name, price, available, sort_order) VALUES ('dip_choice', 'Ohne Dip', 0, 1, ?)",
          [maxSort + 1]
        );
      }
      run("INSERT OR REPLACE INTO settings (key, value) VALUES ('ohne_dip_v1_applied', 'true')");
    }
    // One-time security migration: disable default WinOrder credentials unless owner configured a custom password
    const winHardened = queryOne("SELECT value FROM settings WHERE key = 'winorder_hardening_v1_applied'");
    if (!winHardened) {
      const wpRow = queryOne("SELECT value FROM settings WHERE key = 'winorder_password'");
      if (!wpRow || String(wpRow.value || '') === 'feuerstein2026') {
        run("INSERT OR REPLACE INTO settings (key, value) VALUES ('winorder_enabled', 'false')");
        run("INSERT OR REPLACE INTO settings (key, value) VALUES ('winorder_password', '')");
      }
      run("INSERT OR REPLACE INTO settings (key, value) VALUES ('winorder_hardening_v1_applied', 'true')");
    }
  }

  // Flyer-Zutaten nachtragen, ohne bestehende Preise oder manuelle Änderungen anzutasten.
  const flyerIngredientsMigrated = queryOne("SELECT value FROM settings WHERE key = 'flyer_ingredients_v1_applied'");
  if (!flyerIngredientsMigrated) {
    const flyerExtras = [
      { name: 'Scharf (kostenlos)', price: 0.0 },
      { name: 'Oliven', price: 1.2 },
      { name: 'Scharfe Peperoni', price: 1.2 },
      { name: 'Frische Tomaten', price: 1.2 },
      { name: 'Gekochtes Ei', price: 1.5 },
      { name: 'Artischocken', price: 1.2 },
      { name: 'Röstzwiebeln', price: 1.2 },
      { name: 'Kapern', price: 1.2 },
      { name: 'Sardellen', price: 1.8 },
      { name: 'Spinat', price: 1.2 },
      { name: 'Tzatziki-Sauce', price: 1.5 },
      { name: 'Meeresfrüchte', price: 2.5 },
      { name: 'Hackfleisch', price: 2.0 },
      { name: 'Shrimps', price: 2.5 },
      { name: 'Speck', price: 2.0 },
      { name: 'Geflügelwurst', price: 1.8 },
      { name: 'Gorgonzola', price: 1.8 },
      { name: 'Truthahnschinken', price: 1.8 },
    ];
    let nextFlyerSort = queryOne("SELECT COALESCE(MAX(sort_order), 0) AS m FROM extras WHERE group_key = 'pizza_extras'").m;
    flyerExtras.forEach((extra) => {
      const exists = queryOne(
        "SELECT id FROM extras WHERE group_key = 'pizza_extras' AND LOWER(name) = LOWER(?)",
        [extra.name]
      );
      if (!exists) {
        nextFlyerSort += 1;
        run(
          "INSERT INTO extras (group_key, name, price, available, sort_order) VALUES ('pizza_extras', ?, ?, 1, ?)",
          [extra.name, extra.price, nextFlyerSort]
        );
      }
    });
    run("INSERT OR REPLACE INTO settings (key, value) VALUES ('flyer_ingredients_v1_applied', 'true')");
  }

  // Der Flyer führt neben Gouda, Hirtenkäse und Mozzarella auch eine eigene Auswahl „Käse“ auf.
  const flyerCheeseMigrated = queryOne("SELECT value FROM settings WHERE key = 'flyer_cheese_extra_v1_applied'");
  if (!flyerCheeseMigrated) {
    const cheeseExists = queryOne(
      "SELECT id FROM extras WHERE group_key = 'pizza_extras' AND LOWER(name) = LOWER(?)",
      ['Käse']
    );
    if (!cheeseExists) {
      const nextSort = queryOne("SELECT COALESCE(MAX(sort_order), 0) AS m FROM extras WHERE group_key = 'pizza_extras'").m + 1;
      run(
        "INSERT INTO extras (group_key, name, price, available, sort_order) VALUES ('pizza_extras', 'Käse', 1.5, 1, ?)",
        [nextSort]
      );
    }
    run("INSERT OR REPLACE INTO settings (key, value) VALUES ('flyer_cheese_extra_v1_applied', 'true')");
  }

  // Preserve the existing pizza-size price behavior in explicit editable 26/32/40 fields.
  const extraSizePricesMigrated = queryOne("SELECT value FROM settings WHERE key = 'extra_size_prices_v1_applied'");
  if (!extraSizePricesMigrated) {
    queryAll("SELECT id, price FROM extras WHERE group_key = 'pizza_extras'").forEach((extra) => {
      const base = Math.max(0, Number(extra.price || 0));
      run(
        "UPDATE extras SET price_mode = 'sizes', price_26 = ?, price_32 = ?, price_40 = ? WHERE id = ?",
        [base, Math.round(base * 1.2 * 10) / 10, Math.round(base * 1.5 * 10) / 10, extra.id]
      );
    });
    run("INSERT OR REPLACE INTO settings (key, value) VALUES ('extra_size_prices_v1_applied', 'true')");
  }

  Object.entries(DEFAULT_SETTINGS).forEach(([key, value]) => {
    const existing = queryOne('SELECT key FROM settings WHERE key = ?', [key]);
    if (!existing) {
      run('INSERT INTO settings (key, value) VALUES (?, ?)', [key, String(value)]);
    }
  });

  seedDeliveryZonesIfEmpty();
  persist();
}

async function initDatabase() {
  SQL = await initSqlJs();
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  if (fs.existsSync(DB_PATH)) {
    const fileBuffer = fs.readFileSync(DB_PATH);
    db = new SQL.Database(fileBuffer);
  } else {
    db = new SQL.Database();
  }
  db.run('PRAGMA foreign_keys = ON;');
  createSchema();
  seedMenuIfEmpty(false);
  return db;
}

function getSettings(includeSecrets = false) {
  const rows = queryAll('SELECT key, value FROM settings');
  const secretKeys = new Set([
    'admin_password',
    'stripe_secret_key',
    'klarna_api_password',
    'winorder_password',
    'sms_seven_api_key',
    'sms_twilio_token',
    'smtp_pass',
  ]);
  const map = {};
  let hasRealStripeSecret = false;
  rows.forEach((r) => {
    if (r.key === 'stripe_secret_key' && /^sk_(live|test)_/.test(String(r.value || '').trim())) {
      hasRealStripeSecret = true;
    }
    if (!includeSecrets && secretKeys.has(r.key)) {
      return;
    }
    map[r.key] = r.value;
  });
  map.stripe_live_ready = hasRealStripeSecret ? 'true' : 'false';
  return map;
}

function updateSettings(updates) {
  Object.entries(updates).forEach(([key, value]) => {
    if (value === undefined || value === null) return;
    const strVal = typeof value === 'object' ? JSON.stringify(value) : String(value);
    const existing = queryOne('SELECT key FROM settings WHERE key = ?', [key]);
    if (existing) {
      db.run('UPDATE settings SET value = ? WHERE key = ?', [strVal, key]);
    } else {
      db.run('INSERT INTO settings (key, value) VALUES (?, ?)', [key, strVal]);
    }
  });
  persist();
}

function getDeliveryZones(includeInactive = false) {
  const zones = queryAll(
    includeInactive
      ? 'SELECT * FROM delivery_zones ORDER BY sort_order ASC, zip_code ASC'
      : 'SELECT * FROM delivery_zones WHERE active = 1 ORDER BY sort_order ASC, zip_code ASC'
  );
  const counts = queryAll(
    'SELECT zip_code, COUNT(*) AS cnt FROM delivery_streets WHERE active = 1 GROUP BY zip_code'
  );
  const countMap = {};
  counts.forEach((c) => {
    countMap[c.zip_code] = Number(c.cnt);
  });
  return zones.map((z) => ({
    ...z,
    active: Boolean(z.active),
    min_order: Number(z.min_order),
    delivery_fee: Number(z.delivery_fee),
    street_count: countMap[z.zip_code] || 0,
  }));
}

function getStreetsForZip(zipCode, search = '', includeInactive = false) {
  const zip = String(zipCode || '').trim();
  const q = String(search || '').trim();
  let sql = 'SELECT * FROM delivery_streets WHERE zip_code = ?';
  const params = [zip];
  if (!includeInactive) {
    sql += ' AND active = 1';
  }
  if (q) {
    sql += ' AND LOWER(street_name) LIKE ?';
    params.push(`%${q.toLowerCase()}%`);
  }
  sql += ' ORDER BY street_name ASC';
  return queryAll(sql, params).map((s) => ({
    ...s,
    active: Boolean(s.active),
  }));
}

function normalizeStreetKey(str) {
  return String(str || '')
    .trim()
    .toLowerCase()
    .replace(/straße/g, 'str.')
    .replace(/strasse/g, 'str.')
    .replace(/\s+/g, ' ');
}

function validateDeliveryAddress(zipCode, streetName) {
  const zip = String(zipCode || '').trim();
  const rawStreet = String(streetName || '').trim();
  if (!zip) {
    return { valid: false, error: 'Bitte wählen Sie eine gültige Liefer-PLZ aus.' };
  }
  const zone = queryOne('SELECT * FROM delivery_zones WHERE zip_code = ? AND active = 1', [zip]);
  if (!zone) {
    return {
      valid: false,
      error: `Leider liefern wir nicht in die PLZ ${zip}. Bitte wählen Sie eine unserer Liefer-PLZ aus.`,
    };
  }
  if (!rawStreet) {
    return { valid: false, error: 'Bitte wählen Sie Ihre Straße aus der Liste aus.' };
  }
  const activeStreets = queryAll(
    'SELECT * FROM delivery_streets WHERE zip_code = ? AND active = 1',
    [zip]
  );
  // Strict check: only listed streets for this PLZ are allowed!
  const targetNorm = normalizeStreetKey(rawStreet);
  const matched = activeStreets.find(
    (s) =>
      s.street_name.trim().toLowerCase() === rawStreet.toLowerCase() ||
      normalizeStreetKey(s.street_name) === targetNorm
  );
  if (!matched) {
    return {
      valid: false,
      error: `Die Straße „${rawStreet}“ ist in PLZ ${zip} leider nicht für die Lieferung freigegeben. Bitte wählen Sie eine Straße aus der Liste.`,
    };
  }
  return {
    valid: true,
    zone: {
      ...zone,
      min_order: Number(zone.min_order),
      delivery_fee: Number(zone.delivery_fee),
    },
    matchedStreet: matched.street_name,
  };
}

function isDiscountDateRangeActive(validFrom, validUntil) {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Berlin', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date());
  const part = (key) => parts.find((x) => x.type === key)?.value || '';
  const today = `${part('year')}-${part('month')}-${part('day')}`;
  const from = String(validFrom || '').trim();
  const until = String(validUntil || '').trim();
  return !(from && today < from) && !(until && today > until);
}

function getFullMenu(includeUnavailable = false) {
  const categories = queryAll(
    includeUnavailable
      ? 'SELECT * FROM categories ORDER BY sort_order ASC, id ASC'
      : 'SELECT * FROM categories WHERE active = 1 ORDER BY sort_order ASC, id ASC'
  );
  const items = queryAll(
    includeUnavailable
      ? 'SELECT * FROM menu_items ORDER BY sort_order ASC, id ASC'
      : 'SELECT * FROM menu_items WHERE available = 1 ORDER BY sort_order ASC, id ASC'
  );
  const variants = queryAll('SELECT * FROM item_variants ORDER BY sort_order ASC, id ASC');
  const extras = queryAll(
    includeUnavailable
      ? 'SELECT * FROM extras ORDER BY group_key ASC, sort_order ASC, id ASC'
      : 'SELECT * FROM extras WHERE available = 1 ORDER BY group_key ASC, sort_order ASC, id ASC'
  );

  const variantsByItem = {};
  variants.forEach((v) => {
    if (!variantsByItem[v.item_id]) variantsByItem[v.item_id] = [];
    variantsByItem[v.item_id].push(v);
  });

  const catDiscountMap = {};
  categories.forEach((c) => {
    const configured = Math.max(0, Math.min(90, Number(c.discount_percent || 0)));
    catDiscountMap[c.id] = isDiscountDateRangeActive(c.discount_valid_from, c.discount_valid_until) ? configured : 0;
  });

  const itemsByCategory = {};
  items.forEach((it) => {
    const configuredItemDisc = Math.max(0, Math.min(90, Number(it.discount_percent || 0)));
    const itemDisc = isDiscountDateRangeActive(it.discount_valid_from, it.discount_valid_until) ? configuredItemDisc : 0;
    const catDisc = catDiscountMap[it.category_id] || 0;
    const effDisc = itemDisc > 0 ? itemDisc : catDisc;
    const enriched = {
      ...it,
      discount_percent: configuredItemDisc,
      effective_discount_percent: effDisc,
      popular: Boolean(it.popular),
      spicy: Boolean(it.spicy),
      vegetarian: Boolean(it.vegetarian),
      available: Boolean(it.available),
      variants: variantsByItem[it.id] || [],
    };
    if (!itemsByCategory[it.category_id]) itemsByCategory[it.category_id] = [];
    itemsByCategory[it.category_id].push(enriched);
  });

  const fullCategories = categories.map((cat) => ({
    ...cat,
    effective_discount_percent: catDiscountMap[cat.id] || 0,
    active: Boolean(cat.active),
    items: itemsByCategory[cat.id] || [],
  }));

  const extrasByGroup = {};
  extras.forEach((ex) => {
    if (!extrasByGroup[ex.group_key]) extrasByGroup[ex.group_key] = [];
    extrasByGroup[ex.group_key].push({
      ...ex,
      available: Boolean(ex.available),
    });
  });

  return {
    categories: fullCategories,
    extras: extrasByGroup,
    extrasList: extras.map((ex) => ({ ...ex, available: Boolean(ex.available) })),
  };
}

function getOrderWithItems(orderRow) {
  if (!orderRow) return null;
  const items = queryAll('SELECT * FROM order_items WHERE order_id = ? ORDER BY id ASC', [
    orderRow.id,
  ]).map((it) => ({
    ...it,
    tax_rate: Number(it.tax_rate || 7),
    extras: JSON.parse(it.extras_json || '[]'),
  }));
  return {
    ...orderRow,
    items,
  };
}

function generateOrderNumber() {
  const row = queryOne('SELECT MAX(id) AS maxId FROM orders');
  const nextNum = 1001 + (row && row.maxId ? Number(row.maxId) : 0);
  return `FS-${nextNum}`;
}

function getNextReceiptNumbers(customerPhone) {
  const maxReRow = queryOne('SELECT MAX(re_number) AS maxRe FROM orders');
  const reNumber = Math.max(11156, Number((maxReRow && maxReRow.maxRe) || 0)) + 1;

  const todayPrefix = new Date().toISOString().slice(0, 10);
  const todayCountRow = queryOne(
    'SELECT COUNT(*) AS cnt FROM orders WHERE created_at LIKE ?',
    [`${todayPrefix}%`]
  );
  const anNumber = Number((todayCountRow && todayCountRow.cnt) || 0) + 1;

  const cleanPhone = String(customerPhone || '').replace(/\s+/g, '');
  let customerNo = 0;
  if (cleanPhone) {
    const prev = queryOne(
      "SELECT customer_no FROM orders WHERE REPLACE(customer_phone, ' ', '') = ? AND customer_no > 0 ORDER BY id DESC LIMIT 1",
      [cleanPhone]
    );
    if (prev && prev.customer_no) {
      customerNo = Number(prev.customer_no);
    }
  }
  if (!customerNo) {
    const maxCust = queryOne('SELECT MAX(customer_no) AS maxCust FROM orders');
    customerNo = Math.max(13767, Number((maxCust && maxCust.maxCust) || 0)) + 1;
  }

  return { re_number: reNumber, an_number: anNumber, customer_no: customerNo };
}

function getReviewsSummary(limit = 50) {
  const stats = queryOne(
    'SELECT COUNT(*) AS cnt, COALESCE(AVG(rating), 0) AS avg_rating FROM reviews'
  );
  const rows = queryAll(
    'SELECT id, order_number, customer_name, rating, comment, created_at FROM reviews ORDER BY id DESC LIMIT ?',
    [Number(limit) || 50]
  );
  const count = Number((stats && stats.cnt) || 0);
  const average = count > 0 ? Math.round(Number(stats.avg_rating) * 10) / 10 : 0;
  return {
    average,
    count,
    reviews: rows.map((r) => ({
      id: r.id,
      order_number: r.order_number,
      customer_name: r.customer_name,
      rating: Number(r.rating),
      comment: r.comment || '',
      created_at: r.created_at,
    })),
  };
}

function createReview({ order_number, customer_name, rating, comment }) {
  const cleanOrderNo = String(order_number || '')
    .trim()
    .replace(/^#/, '')
    .toUpperCase();
  if (!cleanOrderNo) {
    return { error: 'Bitte geben Sie Ihre Bestellnummer an (z. B. FS-1001).', status: 400 };
  }

  const numRating = Math.round(Number(rating));
  if (!Number.isFinite(numRating) || numRating < 1 || numRating > 5) {
    return { error: 'Bitte wählen Sie 1 bis 5 Sterne aus.', status: 400 };
  }

  const order = queryOne(
    'SELECT id, order_number, customer_name, status FROM orders WHERE UPPER(order_number) = ?',
    [cleanOrderNo]
  );
  if (!order) {
    return {
      error: `Bestellnummer „${cleanOrderNo}“ wurde nicht gefunden. Bitte prüfen Sie Ihre Bestellnummer (z. B. FS-1001).`,
      status: 404,
    };
  }
  if (order.status === 'cancelled') {
    return {
      error: 'Stornierte Bestellungen können leider nicht bewertet werden.',
      status: 400,
    };
  }

  const existing = queryOne(
    'SELECT id FROM reviews WHERE UPPER(order_number) = ?',
    [order.order_number.toUpperCase()]
  );
  if (existing) {
    return {
      error: `Für die Bestellnummer ${order.order_number} wurde bereits eine Bewertung abgegeben.`,
      status: 409,
    };
  }

  // Default to first name from order for privacy if customer left name empty
  let displayName = String(customer_name || '').trim().slice(0, 60);
  if (!displayName) {
    const rawName = String(order.customer_name || 'Kunde').trim();
    const parts = rawName.split(/\s+/);
    displayName = parts.length > 1 ? `${parts[0]} ${parts[1][0]}.` : parts[0] || 'Kunde';
  }
  const cleanComment = String(comment || '').trim().slice(0, 600);
  const now = new Date().toISOString();

  const id = run(
    'INSERT INTO reviews (order_number, customer_name, rating, comment, created_at) VALUES (?, ?, ?, ?, ?)',
    [order.order_number, displayName, numRating, cleanComment, now]
  );
  persist();

  return {
    review: {
      id,
      order_number: order.order_number,
      customer_name: displayName,
      rating: numRating,
      comment: cleanComment,
      created_at: now,
    },
    summary: getReviewsSummary(50),
  };
}

function deleteReview(id) {
  run('DELETE FROM reviews WHERE id = ?', [Number(id)]);
  persist();
}

function getAdminReviews(query = '') {
  const rows = queryAll(
    `SELECT
       r.id,
       r.order_number,
       r.customer_name,
       r.rating,
       r.comment,
       r.created_at,
       COALESCE(o.customer_name, '') AS order_customer_name,
       COALESCE(o.customer_phone, '') AS customer_phone,
       COALESCE(o.order_type, 'delivery') AS order_type,
       COALESCE(o.street, '') AS street,
       COALESCE(o.zip_code, '') AS zip_code,
       COALESCE(o.city, '') AS city
     FROM reviews r
     LEFT JOIN orders o ON UPPER(o.order_number) = UPPER(r.order_number)
     ORDER BY r.id DESC
     LIMIT 300`
  );

  const q = String(query || '').trim().toLowerCase();
  const mapped = rows.map((r) => {
    const fullAddress =
      r.order_type === 'pickup'
        ? 'Selbstabholung'
        : [r.street, [r.zip_code, r.city].filter(Boolean).join(' ')].filter(Boolean).join(', ');
    return {
      id: r.id,
      order_number: r.order_number,
      customer_name: r.customer_name,
      order_customer_name: r.order_customer_name,
      customer_phone: r.customer_phone,
      order_type: r.order_type,
      street: r.street,
      zip_code: r.zip_code,
      city: r.city,
      full_address: fullAddress,
      rating: Number(r.rating),
      comment: r.comment || '',
      created_at: r.created_at,
    };
  });

  if (!q) return mapped;
  return mapped.filter((r) => {
    const hay = `${r.order_number} ${r.customer_name} ${r.order_customer_name} ${r.full_address} ${r.customer_phone} ${r.comment}`.toLowerCase();
    return hay.includes(q);
  });
}

module.exports = {
  initDatabase,
  persist,
  atomicPersist,
  queryAll,
  queryOne,
  run,
  getSettings,
  updateSettings,
  getDeliveryZones,
  getStreetsForZip,
  validateDeliveryAddress,
  getFullMenu,
  getOrderWithItems,
  generateOrderNumber,
  getNextReceiptNumbers,
  getReviewsSummary,
  getAdminReviews,
  createReview,
  deleteReview,
  seedMenuIfEmpty,
};
