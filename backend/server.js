require('dotenv').config();
const express = require('express');
const cors = require('cors');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const nodemailer = require('nodemailer');
const fs = require('fs');
const path = require('path');
const { getDb, initDb } = require('./db');

// Weapon model-count overrides: some units have weapons that only a subset of
// models carry (champion weapons, companion creatures, upgrade options).
// Override file maps unitName → { weaponName: modelCount }.
const WEAPON_OVERRIDES_PATH = path.join(__dirname, 'weaponModelOverrides.json');
let weaponModelOverrides = {};
try {
  const raw = JSON.parse(fs.readFileSync(WEAPON_OVERRIDES_PATH, 'utf8'));
  for (const [unit, weapons] of Object.entries(raw)) {
    if (unit !== '_comment') weaponModelOverrides[unit] = weapons;
  }
} catch { /* file missing or malformed — overrides silently skipped */ }

function applyWeaponOverrides(unitName, weaponsJson) {
  if (!weaponsJson) return weaponsJson;
  const overrides = weaponModelOverrides[unitName];
  if (!overrides) return weaponsJson;
  try {
    const weapons = JSON.parse(weaponsJson);
    const patched = weapons.map(w => {
      const mc = overrides[w.name];
      return mc != null ? { ...w, model_count: mc } : w;
    });
    return JSON.stringify(patched);
  } catch { return weaponsJson; }
}

const IMAGE_DIR = process.env.IMAGE_DIR ||
  (process.env.DB_PATH
    ? path.join(path.dirname(process.env.DB_PATH), 'unit-images')
    : path.join(__dirname, 'unit-images'));

// When images live on a volume (DB_PATH/IMAGE_DIR set, i.e. Railway), copy
// any picture that's committed in the repo (backend/unit-images/**) but
// missing on the volume. Existing volume files are never overwritten, so
// uploads via PUT /api/unit-image stay as they are. Runs once at startup.
function syncBundledImages() {
  const bundled = path.join(__dirname, 'unit-images');
  if (path.resolve(bundled) === path.resolve(IMAGE_DIR) || !fs.existsSync(bundled)) return;
  let copied = 0;
  const walk = rel => {
    const src = path.join(bundled, rel);
    for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
      const r = path.join(rel, entry.name);
      if (entry.isDirectory()) { walk(r); continue; }
      if (!/\.jpe?g$/i.test(entry.name)) continue;
      const dest = path.join(IMAGE_DIR, r);
      if (fs.existsSync(dest)) continue;
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(path.join(bundled, r), dest);
      copied++;
    }
  };
  try {
    walk('');
    if (copied) console.log(`Copied ${copied} bundled unit image(s) to ${IMAGE_DIR}`);
  } catch (e) {
    console.error('Bundled image sync failed:', e.message);
  }
}
syncBundledImages();

// Seasonal/title prefixes prepended to unit names — strip these to find the base unit image
const TITLE_PREFIXES = [
  'Scourge of Aqshy',
  // Army of Renown copies of other factions' units (same models/picture).
  'Legion of the First Prince',
  'Allies of the Free Cities',
];

// Convert a unit name to a stable filename slug (survives re-scrapes)
function nameSlug(name) {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

// Image source preference: 'warhammer' tries Warhammer/ first, falls back to Lexicanum/
// Change IMAGE_SOURCE env var to 'lexicanum' to flip the order.
// Custom/ is always checked first regardless of IMAGE_SOURCE.
const IMAGE_SOURCE = process.env.IMAGE_SOURCE || 'warhammer';
const SOURCE_ORDER = IMAGE_SOURCE === 'lexicanum'
  ? ['Lexicanum', 'Warhammer']
  : ['Warhammer', 'Lexicanum'];

function resolveBySlug(slug, subdir) {
  const dir = path.join(IMAGE_DIR, subdir);
  const primary = path.join(dir, `${slug}.jpg`);
  if (!fs.existsSync(primary)) return [];
  const paths = [primary];
  for (let slot = 1; slot <= 4; slot++) {
    const p = path.join(dir, `${slug}_${slot}.jpg`);
    if (fs.existsSync(p)) paths.push(p); else break;
  }
  return paths;
}

// Search Custom/ and all its subfolders for "slug.jpg"
function resolveCustom(slug) {
  const customDir = path.join(IMAGE_DIR, 'Custom');
  if (!fs.existsSync(customDir)) return [];
  const found = [];
  function scan(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) { scan(path.join(dir, entry.name)); continue; }
      if (entry.name === `${slug}.jpg`) found.push(path.join(dir, entry.name));
      else if (entry.name.match(new RegExp(`^${slug}_\\d+\\.jpg$`))) found.push(path.join(dir, entry.name));
    }
  }
  scan(customDir);
  return found.sort();
}

// ─── Email transporter ───────────────────────────────────────────────────────
function createTransporter() {
  return nodemailer.createTransport({
    host:   process.env.SMTP_HOST,
    port:   parseInt(process.env.SMTP_PORT || '587'),
    secure: process.env.SMTP_PORT === '465',
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS,
    },
  });
}

// Sends one email: through SMTP when that's configured, else through the
// Google Apps Script hook (BUG_HOOK_URL — the same web app bug reports use;
// its doPost sends `kind: 'mail'` requests with MailApp). Returns how it
// went out ('smtp' | 'hook'), or throws with the reason it couldn't.
async function sendSiteEmail({ to, subject, html, text }) {
  if (process.env.SMTP_HOST) {
    await createTransporter().sendMail({ from: process.env.SMTP_FROM || process.env.SMTP_USER, to, subject, html, text });
    return 'smtp';
  }
  if (process.env.BUG_HOOK_URL) {
    const resp = await fetch(process.env.BUG_HOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify({ secret: process.env.BUG_HOOK_SECRET || '', kind: 'mail', to, subject, text, html }),
      redirect: 'follow',
    });
    const body = await resp.text();
    let j = {}; try { j = JSON.parse(body); } catch {}
    if (resp.ok && j.ok && j.mailed) return 'hook';
    throw new Error(`mail hook refused (${resp.status}): ${body.slice(0, 160)}`);
  }
  throw new Error('no email sender configured (set SMTP_* or BUG_HOOK_URL on Railway)');
}

const APP_URL = () => process.env.APP_URL || 'https://aoswarscrolls.com';
const ADMIN_USERNAMES = (process.env.ADMIN_USERNAMES || 'undertone_dj').split(',').map(s => s.trim().toLowerCase()).filter(Boolean);

// A fresh 1-hour reset link for a user (any older ones stop working).
function issueResetLink(db, userId, hours = 1) {
  db.prepare('DELETE FROM password_resets WHERE user_id = ?').run(userId);
  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = Date.now() + hours * 60 * 60 * 1000;
  db.prepare('INSERT INTO password_resets (user_id, token, expires_at) VALUES (?, ?, ?)').run(userId, token, expiresAt);
  return { url: `${APP_URL()}/reset-password?token=${token}`, expiresAt };
}

async function sendResetEmail(toEmail, resetUrl) {
  return sendSiteEmail({
    to: toEmail,
    subject: 'AoS Warscrolls — Password Reset',
    html: `
      <p>A password reset was requested for your AoS Warscrolls account.</p>
      <p><a href="${resetUrl}" style="font-size:1.1rem">Click here to reset your password</a></p>
      <p>This link expires in 1 hour. If you didn't request this, you can ignore this email.</p>
    `,
    text: `Reset your AoS Warscrolls password here: ${resetUrl}\n\nExpires in 1 hour.`,
  });
}

const app = express();
const PORT = process.env.PORT || 3001;
const JWT_SECRET = process.env.JWT_SECRET || 'change-me-in-production-use-a-long-random-string';

// ─── Middleware ──────────────────────────────────────────────────────────────

app.use(cors());
app.use(express.json({ limit: '5mb' })); // (Oracle uploads are ~1 MB)

// Initialize DB on startup
initDb();

// Sync warscroll data from the bundled git DB to the volume DB on startup,
// whenever the bundled copy is newer. Preserves user/auth data on the volume.
// Freshness is the MAX(scraped_at) across ALL FOUR synced tables, not just
// warscrolls — warscrolls.js and scrapeRules.js are two independent
// scrapers that don't run together, so a scrapeRules-only update (new
// faction_extra_rules/battle_traits/formations data, e.g. the Scourge of
// Aqshy enhancement-table fix) left warscrolls' own timestamp untouched and
// this gate, checking only that one table, silently skipped syncing
// anything at all — the live site kept serving the stale rules tables no
// matter how many times the bundled DB was updated and redeployed.
const SYNCED_TABLES = [
  'warscrolls', 'faction_battle_traits', 'faction_battle_formations', 'faction_extra_rules',
  'faction_apotheosis_steps', 'faction_apotheosis_options',
];
{
  const Database = require('better-sqlite3');
  const bundledPath = path.join(__dirname, 'warscrolls.db');
  const volumePath  = process.env.DB_PATH;
  if (volumePath && bundledPath !== volumePath && fs.existsSync(bundledPath)) {
    try {
      const maxScrapedAt = (db) => SYNCED_TABLES
        .map(tbl => (db.prepare(`SELECT MAX(scraped_at) as ts FROM ${tbl}`).get() || {}).ts)
        .filter(Boolean)
        .sort()
        .pop();

      const bdb = new Database(bundledPath, { readonly: true });
      const bundledTs = maxScrapedAt(bdb);
      bdb.close();

      const vdb = getDb();
      const volumeTs = maxScrapedAt(vdb);

      if (!volumeTs || (bundledTs && bundledTs > volumeTs)) {
        console.log(`Syncing warscroll data: bundled=${bundledTs} volume=${volumeTs}`);
        vdb.exec(`ATTACH DATABASE '${bundledPath}' AS src`);
        for (const tbl of SYNCED_TABLES) {
          vdb.exec(`DELETE FROM ${tbl}`);
          vdb.exec(`INSERT INTO ${tbl} SELECT * FROM src.${tbl}`);
        }
        vdb.exec('DETACH DATABASE src');
        console.log('Warscroll data sync complete.');
      } else {
        console.log('Volume DB warscrolls are up to date, skipping sync.');
      }
      vdb.close();
    } catch (err) {
      console.error('Warscroll sync error:', err.message);
    }
  }
}

// Auto-scrape warscrolls if table is empty
{
  const { scrapeAll } = require('./scraper');
  const _db2 = getDb();
  const wsCount = _db2.prepare('SELECT COUNT(*) as n FROM warscrolls').get().n;
  _db2.close();
  if (wsCount === 0) {
    console.log('Warscrolls table empty — running scrapeAll in background...');
    scrapeAll().catch(err => console.error('scrapeAll failed:', err));
  }
}

// Auto-scrape faction rules if either table is empty (e.g. fresh Railway deploy or new sections added)
{
  const { scrapeAllRules } = require('./scrapeRules');
  const _db = getDb();
  const traitsCount = _db.prepare('SELECT COUNT(*) as n FROM faction_battle_traits').get().n;
  const extraCount  = _db.prepare('SELECT COUNT(*) as n FROM faction_extra_rules').get().n;
  _db.close();
  if (traitsCount === 0 || extraCount === 0) {
    console.log('Faction rules tables incomplete — running scrapeAllRules in background...');
    scrapeAllRules().catch(err => console.error('scrapeAllRules failed:', err));
  }
}

// Auto-scrape Core Rules Command abilities if empty (universal, not
// faction-specific — same "seed once on a fresh volume" pattern as above).
{
  const { scrapeCommandAbilities } = require('./scrapeCommandAbilities');
  const _db3 = getDb();
  const cmdCount = _db3.prepare('SELECT COUNT(*) as n FROM core_command_abilities').get().n;
  _db3.close();
  if (cmdCount === 0) {
    console.log('Core command abilities table empty — running scrapeCommandAbilities in background...');
    scrapeCommandAbilities().catch(err => console.error('scrapeCommandAbilities failed:', err));
  }
}

// Auto-scrape Anvil of Apotheosis (Path to Glory warlord creation) data if
// empty — this table has no other seeding path (unlike warscrolls/faction
// rules/command abilities, it was only ever populated by a one-off manual
// scrape), so if a volume ever loses it (e.g. a fresh/recreated volume) it
// stays empty forever with no self-heal, even though the bundled DB sync
// above now also carries it. Confirmed missing for Idoneth Deepkin in
// production despite the bundled DB having it — same "seed once on a fresh
// volume" pattern as above catches that case.
{
  const { scrapeAllApotheosis } = require('./scrapePathToGlory');
  const _db4 = getDb();
  const apoCount = _db4.prepare('SELECT COUNT(*) as n FROM faction_apotheosis_steps').get().n;
  _db4.close();
  if (apoCount === 0) {
    console.log('Apotheosis steps table empty — running scrapeAllApotheosis in background...');
    scrapeAllApotheosis().catch(err => console.error('scrapeAllApotheosis failed:', err));
  }
}

// Always re-seed spearhead data to keep names/assignments current
{
  console.log('Seeding spearhead data…');
  try {
    const { run: seedSpearheads } = require('./scrapeSpearheads');
    seedSpearheads();
  } catch (e) {
    console.error('Spearhead seeding failed:', e.message);
  }
}

// ─── Auth Middleware ─────────────────────────────────────────────────────────

// Reference-data reads (factions, warscrolls, the Anvil of Apotheosis
// tables, faction rules) that a signed-out preview needs in order to draw
// the sheets. A valid preview token stands in for an account on THESE ROUTES
// ONLY — it is checked against shared_lists on every request, so revoking a
// share revokes the access with it, and it never sets req.user, so nothing
// downstream can mistake a preview reader for a logged-in account or write
// anything. Everything to do with a user's own data still needs requireAuth.
function previewTokenIsValid(token) {
  if (!token) return false;
  const db = getDb();
  try {
    return !!db.prepare('SELECT 1 FROM shared_lists WHERE token = ?').get(String(token));
  } catch {
    return false;
  } finally {
    db.close();
  }
}

function requireAuthOrPreview(req, res, next) {
  if (!req.headers.authorization && previewTokenIsValid(req.headers['x-preview-token'])) {
    req.preview = true;
    return next();
  }
  return requireAuth(req, res, next);
}

function requireAuth(req, res, next) {
  const auth = req.headers.authorization;
  if (!auth || !auth.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  const token = auth.slice(7);
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    // Signature/expiry alone isn't enough — a token stays cryptographically
    // valid for its full 7-day life even after the account behind it is
    // deleted (e.g. test-account cleanup), so confirm the user still exists.
    const db = getDb();
    let stillExists;
    try {
      stillExists = db.prepare('SELECT id FROM users WHERE id = ?').get(payload.id);
    } finally {
      db.close();
    }
    if (!stillExists) {
      return res.status(401).json({ error: 'Invalid or expired token' });
    }
    req.user = payload;
    next();
  } catch {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

// ─── Auth Routes ─────────────────────────────────────────────────────────────

// POST /api/auth/register
app.post('/api/auth/register', async (req, res) => {
  const { username, email, password } = req.body;
  if (!username || !email || !password) {
    return res.status(400).json({ error: 'Username, email and password are required.' });
  }
  if (password.length < 8) {
    return res.status(400).json({ error: 'Password must be at least 8 characters.' });
  }

  const db = getDb();
  try {
    const existing = db.prepare('SELECT id FROM users WHERE username = ? OR email = ?').get(username, email);
    if (existing) {
      return res.status(409).json({ error: 'Username or email already in use.' });
    }

    const hash = await bcrypt.hash(password, 12);
    const result = db.prepare(
      'INSERT INTO users (username, email, password_hash) VALUES (?, ?, ?)'
    ).run(username, email, hash);

    const token = jwt.sign({ id: result.lastInsertRowid, username }, JWT_SECRET, { expiresIn: '7d' });
    res.status(201).json({ token, username });
  } finally {
    db.close();
  }
});

// POST /api/auth/login
app.post('/api/auth/login', async (req, res) => {
  const { login, password } = req.body; // login = username or email
  if (!login || !password) {
    return res.status(400).json({ error: 'Login and password are required.' });
  }

  const db = getDb();
  try {
    const user = db.prepare('SELECT * FROM users WHERE username = ? OR email = ?').get(login, login)
      || db.prepare('SELECT * FROM users WHERE lower(username) = lower(?) OR lower(email) = lower(?)').get(login, login);
    if (!user) {
      return res.status(401).json({ error: 'Invalid credentials.' });
    }

    const valid = await bcrypt.compare(password, user.password_hash);
    if (!valid) {
      return res.status(401).json({ error: 'Invalid credentials.' });
    }

    const token = jwt.sign({ id: user.id, username: user.username }, JWT_SECRET, { expiresIn: '7d' });
    res.json({ token, username: user.username });
  } finally {
    db.close();
  }
});

// GET /api/auth/me
app.get('/api/auth/me', requireAuth, (req, res) => {
  const db = getDb();
  try {
    const row = db.prepare('SELECT commander_name FROM users WHERE id = ?').get(req.user.id);
    res.json({ username: req.user.username, commander_name: row?.commander_name ?? null });
  } finally {
    db.close();
  }
});

// PUT /api/auth/commander-name — the account-level default Commander name
// used on new/blank Army Rosters, set the first time the user overrides the
// username-default in the Commander field on any roster.
app.put('/api/auth/commander-name', requireAuth, (req, res) => {
  const { commander_name } = req.body;
  if (typeof commander_name !== 'string' || !commander_name.trim()) {
    return res.status(400).json({ error: 'commander_name is required' });
  }
  const db = getDb();
  try {
    db.prepare('UPDATE users SET commander_name = ? WHERE id = ?').run(commander_name.trim(), req.user.id);
    res.json({ ok: true });
  } finally {
    db.close();
  }
});

// POST /api/auth/forgot-password
// Takes an email or a username, either in any letter case. Always answers ok
// (so it can't be used to find out who has an account). Every attempt is
// logged in password_reset_log; one whose email couldn't be sent is also
// filed as a bug report, so dj hears about it and can send a link by hand
// (Settings → Password Reset Link).
app.post('/api/auth/forgot-password', async (req, res) => {
  const login = String(req.body?.email || req.body?.login || '').trim();
  if (!login) return res.status(400).json({ error: 'Email is required.' });

  const db = getDb();
  let user, link;
  try {
    user = db.prepare('SELECT id, username, email FROM users WHERE lower(email) = lower(?) OR lower(username) = lower(?)').get(login, login);
    if (!user) {
      db.prepare('INSERT INTO password_reset_log (login, user_id, result) VALUES (?, NULL, ?)').run(login.slice(0, 200), 'no such account');
      return res.json({ ok: true });
    }
    link = issueResetLink(db, user.id);
  } finally {
    db.close();
  }
  let result;
  try {
    result = `sent via ${await sendResetEmail(user.email, link.url)}`;
  } catch (e) {
    result = `NOT sent: ${e.message}`;
    console.error(`[password-reset] ${user.username}: ${e.message}`);
  }
  const db2 = getDb();
  try {
    db2.prepare('INSERT INTO password_reset_log (login, user_id, result) VALUES (?, ?, ?)').run(login.slice(0, 200), user.id, result.slice(0, 500));
    if (result.startsWith('NOT')) {
      db2.prepare('INSERT INTO bug_reports (user_id, username, text, page, url, context) VALUES (?, ?, ?, ?, ?, ?)').run(
        user.id, user.username,
        `Password reset email for ${user.username} couldn't be sent (${result.slice(10)}). Send them a link from Settings → Password Reset Link.`,
        'Forgot Password', '', '{}');
    }
  } finally { db2.close(); }
  syncBugReports().catch(() => {});
  res.json({ ok: true });
});

// POST /api/admin/reset-link { login } — admins only (ADMIN_USERNAMES):
// makes a 24-hour reset link for any account to pass on by hand, plus that
// account's recent reset attempts.
app.post('/api/admin/reset-link', requireAuth, (req, res) => {
  const db = getDb();
  try {
    const me = db.prepare('SELECT username FROM users WHERE id = ?').get(req.user.id);
    if (!me || !ADMIN_USERNAMES.includes(String(me.username).toLowerCase())) return res.status(403).json({ error: 'Admins only.' });
    const login = String(req.body?.login || '').trim();
    if (!login) return res.status(400).json({ error: 'Enter a username or email.' });
    const user = db.prepare('SELECT id, username, email FROM users WHERE lower(email) = lower(?) OR lower(username) = lower(?)').get(login, login);
    if (!user) return res.status(404).json({ error: `No account with username or email "${login}".` });
    const link = issueResetLink(db, user.id, 24);
    const attempts = db.prepare('SELECT login, result, created_at FROM password_reset_log WHERE user_id = ? ORDER BY id DESC LIMIT 5').all(user.id);
    res.json({ username: user.username, email: user.email, url: link.url, expiresAt: link.expiresAt, attempts });
  } finally {
    db.close();
  }
});

// ── Consult the Oracle (rules reference) ─────────────────────────────────
// GET /api/oracle — the library: books with their tables of contents.
// GET /api/oracle/:slug — one book's HTML.
// PUT /api/admin/oracle { pages: { slug: { html } } } — admins only; the
// pages are cleaned in the browser from Wahapedia and re-sanitised here.
const oracle = require('./oracle');
try { const db = getDb(); try { const n = oracle.resanitizeAll(db); if (n) console.log(`Oracle: re-sanitised ${n} page(s).`); } finally { db.close(); } }
catch (e) { console.warn('Oracle re-sanitise skipped:', e.message); }
app.get('/api/oracle', requireAuth, (req, res) => {
  const db = getDb();
  try { res.json({ books: oracle.BOOKS, pages: oracle.listPages(db) }); }
  catch (e) { res.status(500).json({ error: e.message }); }
  finally { db.close(); }
});
app.get('/api/oracle/:slug', requireAuth, (req, res) => {
  const db = getDb();
  try {
    const p = oracle.getPage(db, req.params.slug);
    if (!p) return res.status(404).json({ error: 'Not found' });
    res.set('Cache-Control', 'private, max-age=300');
    res.json(p);
  } catch (e) { res.status(500).json({ error: e.message }); }
  finally { db.close(); }
});
app.put('/api/admin/oracle', requireAuth, (req, res) => {
  const db = getDb();
  try {
    const me = db.prepare('SELECT username FROM users WHERE id = ?').get(req.user.id);
    if (!me || !ADMIN_USERNAMES.includes(String(me.username).toLowerCase())) return res.status(403).json({ error: 'Admins only.' });
    const saved = oracle.savePages(db, (req.body || {}).pages);
    res.json({ saved });
  } catch (e) { res.status(500).json({ error: e.message }); }
  finally { db.close(); }
});

// GET /api/admin/me — whether the signed-in account is an admin.
app.get('/api/admin/me', requireAuth, (req, res) => {
  const db = getDb();
  try {
    const me = db.prepare('SELECT username FROM users WHERE id = ?').get(req.user.id);
    res.json({ admin: !!me && ADMIN_USERNAMES.includes(String(me.username).toLowerCase()) });
  } finally { db.close(); }
});

// POST /api/auth/reset-password
app.post('/api/auth/reset-password', async (req, res) => {
  const { token, password } = req.body;
  if (!token || !password) return res.status(400).json({ error: 'Token and password are required.' });
  if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters.' });

  const db = getDb();
  try {
    const reset = db.prepare('SELECT * FROM password_resets WHERE token = ? AND used = 0').get(token);
    if (!reset) return res.status(400).json({ error: 'Invalid or expired reset link.' });
    if (Date.now() > reset.expires_at) return res.status(400).json({ error: 'Reset link has expired. Please request a new one.' });

    const hash = await bcrypt.hash(password, 12);
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hash, reset.user_id);
    db.prepare('UPDATE password_resets SET used = 1 WHERE id = ?').run(reset.id);

    res.json({ ok: true });
  } finally {
    db.close();
  }
});

// ─── Warscrolls Routes ────────────────────────────────────────────────────────

// GET /api/user-units — returns this user's friendly/enemy flags
app.get('/api/user-units', requireAuth, (req, res) => {
  const db = getDb();
  try {
    // JOIN warscrolls to automatically exclude stale marks pointing to
    // deleted warscroll IDs (e.g. after the scraper re-runs and re-numbers IDs)
    const rows = db.prepare(
      `SELECT uu.warscroll_id, uu.is_friendly, uu.is_enemy, uu.friendly_ally_faction, uu.enemy_ally_faction
       FROM user_units uu
       JOIN warscrolls w ON w.id = uu.warscroll_id
       WHERE uu.user_id = ?`
    ).all(req.user.id);
    res.json(rows);
  } finally {
    db.close();
  }
});

// POST /api/user-units/clear-flag — bulk-clear either the friendly or enemy
// marks across every unit for this user (right-click on the Friendly/Enemy
// filter checkbox triggers this from the frontend). Must be registered before
// the /:warscrollId route below, or Express matches "clear-flag" as an id.
app.post('/api/user-units/clear-flag', requireAuth, (req, res) => {
  const { flag } = req.body;
  if (flag !== 'is_friendly' && flag !== 'is_enemy') {
    return res.status(400).json({ error: 'Invalid flag' });
  }
  const db = getDb();
  try {
    const allyCol = flag === 'is_friendly' ? 'friendly_ally_faction' : 'enemy_ally_faction';
    db.prepare(`UPDATE user_units SET ${flag} = 0, ${allyCol} = NULL WHERE user_id = ?`).run(req.user.id);
    res.json({ ok: true });
  } finally {
    db.close();
  }
});

// POST /api/user-units/:warscrollId — set friendly/enemy flags
app.post('/api/user-units/:warscrollId', requireAuth, (req, res) => {
  const { is_friendly, is_enemy } = req.body;
  const warscrollId = parseInt(req.params.warscrollId);
  const db = getDb();
  try {
    // Ally assignment ("+ Add unit" from another faction): only changed when
    // the body includes the key; always cleared when that side's mark is off.
    const prev = db.prepare('SELECT friendly_ally_faction, enemy_ally_faction FROM user_units WHERE user_id = ? AND warscroll_id = ?').get(req.user.id, warscrollId) || {};
    const pick = (key, on) => !on ? null : (key in req.body) ? (req.body[key] || null) : (prev[key] ?? null);
    const fAlly = pick('friendly_ally_faction', !!is_friendly);
    const eAlly = pick('enemy_ally_faction', !!is_enemy);
    db.prepare(`
      INSERT INTO user_units (user_id, warscroll_id, is_friendly, is_enemy, friendly_ally_faction, enemy_ally_faction)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id, warscroll_id) DO UPDATE SET
        is_friendly = excluded.is_friendly,
        is_enemy = excluded.is_enemy,
        friendly_ally_faction = excluded.friendly_ally_faction,
        enemy_ally_faction = excluded.enemy_ally_faction
    `).run(req.user.id, warscrollId, is_friendly ? 1 : 0, is_enemy ? 1 : 0, fAlly, eAlly);
    res.json({ ok: true });
  } finally {
    db.close();
  }
});

// GET /api/warscrolls
app.get('/api/warscrolls', requireAuthOrPreview, (req, res) => {
  const {
    faction, enemyFaction, alliance, search, ids,
    sortBy = 'faction', sortDir = 'asc',
    page = 1, pageSize = 50,
    isHero, isMonster, isInfantry, isCavalry, isBeast, isWarMachine, isTerrain, isManifestation, isLegends,
    hideScourgeOfGhyran,
    showFriendly, showEnemy, hideOtherFactions, hideRoR,
  } = req.query;

  const allowedSort = ['name', 'faction', 'grand_alliance', 'move', 'health', 'control', 'save', 'ward', 'unit_size', 'points'];
  const col = allowedSort.includes(sortBy) ? sortBy : 'faction';
  const dir = sortDir === 'desc' ? 'DESC' : 'ASC';

  const conditions = [];
  const params = [];

  // Direct ID lookup — used by split-pane view to fetch full data for a
  // specific set of flagged units, independent of faction/search/checkbox
  // filters (which only affect what's currently displayed in the main table).
  if (ids) {
    const idList = String(ids).split(',').map(s => parseInt(s.trim(), 10)).filter(Number.isInteger);
    conditions.push(idList.length > 0 ? `w.id IN (${idList.map(() => '?').join(',')})` : '1 = 0');
    params.push(...idList);
  }

  // Units added with "+ Add unit" from another faction carry a temporary
  // assignment to the faction that was selected at the time (user_units
  // friendly_/enemy_ally_faction). When showing marked units, such a unit also
  // passes the faction filters — but only for that side and only while that
  // same faction is selected (e.g. Gobsprakk added to an Ogor enemy list
  // shows with Enemy Faction = Ogor Mawtribes, not with any other faction).
  const markJoin = showFriendly === '1' || showEnemy === '1';
  const allyParts = [];
  const allyParams = [];
  if (markJoin) {
    if (faction && showFriendly === '1')      { allyParts.push('(uu.is_friendly = 1 AND uu.friendly_ally_faction = ?)'); allyParams.push(faction); }
    if (enemyFaction && showEnemy === '1')    { allyParts.push('(uu.is_enemy = 1 AND uu.enemy_ally_faction = ?)');       allyParams.push(enemyFaction); }
  }
  const orAlly = cond => allyParts.length ? `(${cond} OR ${allyParts.join(' OR ')})` : cond;

  // Faction slug filter — frontend has already computed which slugs to send
  // based on whether friendly/enemy marks exist (byFaction vs byMark logic).
  if (faction && enemyFaction) {
    conditions.push(orAlly('(w.faction_slug = ? OR w.faction_slug = ?)'));
    params.push(faction, enemyFaction, ...allyParams);
  } else if (faction) {
    conditions.push(orAlly('w.faction_slug = ?')); params.push(faction, ...allyParams);
  } else if (enemyFaction) {
    conditions.push(orAlly('w.faction_slug = ?')); params.push(enemyFaction, ...allyParams);
  }

  if (alliance) { conditions.push('w.grand_alliance = ?'); params.push(alliance); }
  if (search) {
    conditions.push('(w.name LIKE ? OR w.keywords LIKE ? OR w.faction LIKE ?)');
    const q = `%${search}%`;
    params.push(q, q, q);
  }
  if (isHero            === '1')  { conditions.push('w.is_hero = 1'); }
  if (isHero            === '-1') { conditions.push('w.is_hero = 0'); }
  if (isMonster         === '1')  { conditions.push('w.is_monster = 1'); }
  if (isMonster         === '-1') { conditions.push('w.is_monster = 0'); }
  if (isInfantry        === '1')  { conditions.push('w.is_infantry = 1'); }
  if (isInfantry        === '-1') { conditions.push('w.is_infantry = 0'); }
  if (isCavalry         === '1')  { conditions.push('w.is_cavalry = 1'); }
  if (isCavalry         === '-1') { conditions.push('w.is_cavalry = 0'); }
  if (isBeast           === '1')  { conditions.push('w.is_beast = 1'); }
  if (isBeast           === '-1') { conditions.push('w.is_beast = 0'); }
  if (isWarMachine      === '1')  { conditions.push('w.is_war_machine = 1'); }
  if (isWarMachine      === '-1') { conditions.push('w.is_war_machine = 0'); }
  if (isTerrain         === '1')  { conditions.push('w.is_terrain = 1'); }
  if (isTerrain         === '-1') { conditions.push('w.is_terrain = 0'); }
  if (isManifestation   === '1')  { conditions.push('w.is_manifestation = 1'); }
  if (isManifestation   === '-1') { conditions.push('w.is_manifestation = 0'); }
  if (isLegends           === '0') { conditions.push('w.is_legends = 0'); }
  // "Scourge of X" names a seasonal variant (Scourge of Ghyran, Scourge of Aqshy, …).
  // dj (2026-10-14): the Hide: Scourge checkbox hides every season's Scourge units,
  // not only Ghyran's — the query param keeps its old name for saved filters.
  if (hideScourgeOfGhyran === '1') { conditions.push("w.name NOT LIKE 'Scourge of %'"); }
  if (req.query.hideRoR   === '1') { conditions.push("(w.keywords IS NOT NULL AND w.keywords != '')"); }
  if (req.query.spearheadOnly === '1') { conditions.push('w.spearhead IS NOT NULL'); }

  if (hideOtherFactions === '1') {
    // Always exclude RoR/cross-faction units (they have empty keywords).
    // When a faction IS selected, the faction_slug filter already restricts the set;
    // this condition removes the RoR units stored under that faction_slug.
    // (Units added to this faction with "+ Add unit" still pass.)
    conditions.push(orAlly("(w.keywords IS NOT NULL AND w.keywords != '')")); params.push(...allyParams);
    // Additionally, when a faction is selected, exclude units whose keywords
    // don't include the selected faction's identifier (catches any non-RoR guests).
    if (faction || enemyFaction) {
      const skipWords = new Set(['of', 'the', 'to', 'and']);
      const getDistinctWord = (slug) => slug
        .split('-')
        .filter(w => !skipWords.has(w) && w.length > 2)
        .map(w => w.toUpperCase())[0];
      const words = [faction, enemyFaction]
        .filter(Boolean)
        .map(getDistinctWord)
        .filter(Boolean);
      if (words.length === 1) {
        conditions.push(orAlly('instr(UPPER(w.keywords), ?) > 0'));
        params.push(words[0], ...allyParams);
      } else if (words.length === 2) {
        conditions.push(orAlly('(instr(UPPER(w.keywords), ?) > 0 OR instr(UPPER(w.keywords), ?) > 0)'));
        params.push(words[0], words[1], ...allyParams);
      }
    }
  }

  // Mark-based JOIN — only active when frontend sends showFriendly/showEnemy,
  // which it only does when the user actually has marked units.
  let join = '';
  if (markJoin) {
    join = `JOIN user_units uu ON uu.warscroll_id = w.id AND uu.user_id = ?`;
    params.unshift(req.user.id);
    const flags = [];
    if (showFriendly === '1') flags.push('uu.is_friendly = 1');
    if (showEnemy    === '1') flags.push('uu.is_enemy = 1');
    conditions.push(`(${flags.join(' OR ')})`);
  }

  const where = conditions.length ? 'WHERE ' + conditions.join(' AND ') : '';

  const db = getDb();
  try {
    const total = db.prepare(
      `SELECT COUNT(*) as count FROM warscrolls w ${join} ${where}`
    ).get(...params).count;

    const offset = (parseInt(page) - 1) * parseInt(pageSize);
    const typeOrder = `CASE
      WHEN w.is_hero=1 THEN 1
      WHEN w.is_infantry=1 THEN 2
      WHEN w.is_cavalry=1 THEN 3
      WHEN w.is_beast=1 THEN 4
      WHEN w.is_monster=1 THEN 5
      WHEN w.is_war_machine=1 THEN 6
      WHEN w.is_terrain=1 THEN 7
      WHEN w.is_manifestation=1 THEN 8
      ELSE 7 END`;
    // Nulls/dashes always sort last regardless of direction via a null-flag prefix.
    // Columns with unit suffixes ("+" or '"') need CAST(col AS INTEGER) for numeric order.
    const nullFlag = c => `CASE WHEN w.${c} IS NULL OR w.${c} = '' OR w.${c} = '-' THEN 1 ELSE 0 END`;
    const castCols = new Set(['save', 'ward', 'move', 'unit_size', 'health', 'points']);
    const intCols  = new Set([]);
    const colExpr = castCols.has(col)
      ? `${nullFlag(col)} ASC, CAST(w.${col} AS INTEGER) ${dir}`
      : col === 'control'
        ? `w.is_manifestation ASC, ${nullFlag(col)} ASC, w.${col} ${dir}`
        : intCols.has(col)
          ? `${nullFlag(col)} ASC, w.${col} ${dir}`
          : `w.${col} ${dir}`;
    const rows = db.prepare(`
      SELECT w.* FROM warscrolls w ${join} ${where}
      ORDER BY ${colExpr}, ${typeOrder}, w.name ASC
      LIMIT ? OFFSET ?
    `).all(...params, parseInt(pageSize), offset);

    res.json({
      total, page: parseInt(page), pageSize: parseInt(pageSize),
      totalPages: Math.ceil(total / pageSize),
      data: rows.map(r => ({ ...r, weapons: applyWeaponOverrides(r.name, r.weapons) })),
    });
  } finally {
    db.close();
  }
});

const IMAGE_CACHE_SECONDS = parseInt(process.env.IMAGE_CACHE_SECONDS || '86400');

function serveImage(imgPath, res) {
  res.setHeader('Content-Type', 'image/jpeg');
  res.setHeader('Cache-Control', `public, max-age=${IMAGE_CACHE_SECONDS}`);
  fs.createReadStream(imgPath).pipe(res);
}

function resolveImagePaths(id, db) {
  // Returns array of existing image paths for a unit (slot 0, 1, 2…)
  // Checks SOURCE_ORDER subdirs (Warhammer, Lexicanum) and picks the first hit.
  if (!db) return [];
  const ws = db.prepare('SELECT name FROM warscrolls WHERE id = ?').get(id);
  if (!ws) return [];

  const slug = nameSlug(ws.name);

  // Custom/ always wins — checked before Warhammer or Lexicanum
  const custom = resolveCustom(slug);
  if (custom.length > 0) return custom;

  for (const subdir of SOURCE_ORDER) {
    const found = resolveBySlug(slug, subdir);
    if (found.length > 0) return found;
  }

  // Fallback: strip title prefixes and try the base unit slug
  for (const prefix of TITLE_PREFIXES) {
    // Case-insensitive: warscroll names are stored lowercase.
    if (ws.name.toLowerCase().startsWith(prefix.toLowerCase() + ' ')) {
      const baseSlug = nameSlug(ws.name.slice(prefix.length + 1));
      const customBase = resolveCustom(baseSlug);
      if (customBase.length > 0) return customBase;
      for (const subdir of SOURCE_ORDER) {
        const found = resolveBySlug(baseSlug, subdir);
        if (found.length > 0) return found;
      }
    }
  }
  return [];
}

// GET /api/unit-images/:id — return JSON list of relative image paths for a unit
app.get('/api/unit-images/:id', (req, res) => {
  const id = parseInt(req.params.id);
  if (!id) return res.status(400).json({ error: 'Invalid id' });
  const db = getDb();
  try {
    const paths = resolveImagePaths(id, db);
    const urls = paths.map((_, i) =>
      i === 0 ? `/api/unit-image/${id}` : `/api/unit-image/${id}?slot=${i}`
    );
    res.json(urls);
  } finally {
    db.close();
  }
});

// GET /api/unit-image/:id — serve unit image (slot 0 by default, or ?slot=N)
app.get('/api/unit-image/:id', (req, res) => {
  const id = parseInt(req.params.id);
  const slot = parseInt(req.query.slot || '0');
  if (!id) return res.status(400).json({ error: 'Invalid id' });

  const db = getDb();
  try {
    if (slot > 0) {
      const ws = db.prepare('SELECT name FROM warscrolls WHERE id = ?').get(id);
      if (ws) {
        const slug = nameSlug(ws.name);
        for (const subdir of SOURCE_ORDER) {
          const imgPath = path.join(IMAGE_DIR, subdir, `${slug}_${slot}.jpg`);
          if (fs.existsSync(imgPath)) return serveImage(imgPath, res);
        }
      }
      return res.status(404).json({ error: 'No image' });
    }

    const paths = resolveImagePaths(id, db);
    if (paths.length > 0) return serveImage(paths[0], res);
    return res.status(404).json({ error: 'No image' });
  } finally {
    db.close();
  }
});

// POST /api/unit-images-exist — bulk check which of the given ids have a resolvable
// image, so the frontend image lightbox can skip units with no image while paging.
app.post('/api/unit-images-exist', requireAuth, (req, res) => {
  const ids = Array.isArray(req.body?.ids) ? req.body.ids.map(Number).filter(Boolean) : [];
  const db = getDb();
  try {
    const existing = ids.filter(id => resolveImagePaths(id, db).length > 0);
    res.json({ ids: existing });
  } finally {
    db.close();
  }
});

// POST /api/admin/rescrape — trigger a full warscroll rescrape; protected by UPLOAD_SECRET
app.post('/api/admin/rescrape', (req, res) => {
  const secret = process.env.UPLOAD_SECRET;
  if (!secret || req.headers['x-upload-secret'] !== secret) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  const { scrapeAll } = require('./scraper');
  const faction = req.query.faction || null; // ?faction=slaves-to-darkness for patch mode
  res.json({ message: `Rescrape started${faction ? ` for ${faction}` : ' (all factions)'}` });
  scrapeAll(faction).catch(err => console.error('Rescrape failed:', err));
});

// PUT /api/unit-image/:id — upload image from local scraper script
// Optional ?slot=N for multi-image units (slot 0 = primary, 1 = secondary, etc.)
// Protected by UPLOAD_SECRET env var (not user JWT)
app.put('/api/unit-image/:id', express.raw({ type: 'image/jpeg', limit: '2mb' }), (req, res) => {
  const secret = process.env.UPLOAD_SECRET;
  if (!secret || req.headers['x-upload-secret'] !== secret) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  const id = parseInt(req.params.id);
  const slot = parseInt(req.query.slot || '0');
  if (!id || !req.body || !req.body.length) {
    return res.status(400).json({ error: 'Invalid request' });
  }

  const db = getDb();
  try {
    const ws = db.prepare('SELECT name FROM warscrolls WHERE id = ?').get(id);
    if (!ws) return res.status(404).json({ error: 'Unit not found' });

    const src = req.query.source;
    const subdir = src === 'warhammer' ? 'Warhammer' : src === 'custom' ? 'Custom' : 'Lexicanum';
    const dir = path.join(IMAGE_DIR, subdir);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });

    const slug = nameSlug(ws.name);
    const filename = slot === 0 ? `${slug}.jpg` : `${slug}_${slot}.jpg`;
    const imgPath = path.join(dir, filename);
    fs.writeFileSync(imgPath, req.body);

    if (slot === 0) db.prepare('UPDATE warscrolls SET image_path = ? WHERE id = ?').run(imgPath, id);
    res.json({ ok: true });
  } finally {
    db.close();
  }
});

// DELETE /api/warscrolls/no-stats — remove warscrolls with no move/health/keywords (Warcry ally entries)
// Protected by UPLOAD_SECRET (not user JWT)
app.delete('/api/warscrolls/no-stats', (req, res) => {
  const secret = process.env.UPLOAD_SECRET;
  if (!secret || req.headers['x-upload-secret'] !== secret) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  const db = getDb();
  try {
    const toDelete = db.prepare(
      `SELECT id FROM warscrolls WHERE (move IS NULL OR move = '') AND (health IS NULL OR health = '') AND (keywords IS NULL OR keywords = '')`
    ).all();
    if (toDelete.length === 0) return res.json({ deleted: 0 });
    const ids = toDelete.map(r => r.id);
    const placeholders = ids.map(() => '?').join(',');
    db.prepare(`DELETE FROM user_units WHERE warscroll_id IN (${placeholders})`).run(...ids);
    const result = db.prepare(`DELETE FROM warscrolls WHERE id IN (${placeholders})`).run(...ids);
    res.json({ deleted: result.changes });
  } finally {
    db.close();
  }
});

// GET /api/warscrolls/:id
app.get('/api/warscrolls/:id', requireAuth, (req, res) => {
  const db = getDb();
  try {
    const row = db.prepare('SELECT * FROM warscrolls WHERE id = ?').get(req.params.id);
    if (!row) return res.status(404).json({ error: 'Not found' });
    res.json({ ...row, weapons: applyWeaponOverrides(row.name, row.weapons) });
  } finally {
    db.close();
  }
});

// GET /api/factions
app.get('/api/factions', requireAuthOrPreview, (req, res) => {
  const db = getDb();
  try {
    const rows = db.prepare(`
      SELECT faction, faction_slug, grand_alliance, COUNT(*) as unit_count
      FROM warscrolls
      GROUP BY faction_slug
      ORDER BY grand_alliance, faction
    `).all();
    res.json(rows);
  } finally {
    db.close();
  }
});

// GET /api/manifestation-lores — every faction's manifestation lore spells
// (Path to Glory's "Other manifestations" list on the Lores step).
app.get('/api/manifestation-lores', requireAuthOrPreview, (req, res) => {
  const db = getDb();
  try {
    const rows = db.prepare(
      "SELECT id, faction_slug, faction_name, group_name, name, timing, declare, effect, bullets, keywords, lore_text, casting_value, phase_key FROM faction_extra_rules WHERE section = 'manifestation_lore' ORDER BY faction_name, id"
    ).all();
    res.json(rows);
  } finally {
    db.close();
  }
});

// Armies of Renown (AoS 4), scraped from each faction's Wahapedia page
// (h2 sections with "ROSTER OPTIONS") into backend/data/armies-of-renown.json.
// Served with the faction's rules; the Army Builder swaps in an AoR's
// Heroic Traits / Artefacts / lores when the list's formation is that AoR.
const AOR_SECTION_KEYS = {
  'Battle Traits': 'traits', 'Heroic Traits': 'heroic_traits', 'Artefacts of Power': 'artefacts',
  'Spell Lore': 'spell_lore', 'Prayer Lore': 'prayer_lore', 'Manifestation Lore': 'manifestation_lore',
};
let AOR_BY_FACTION = null;
function armiesOfRenownFor(slug) {
  if (!AOR_BY_FACTION) {
    AOR_BY_FACTION = {};
    try {
      const raw = JSON.parse(require('fs').readFileSync(require('path').join(__dirname, 'data', 'armies-of-renown.json'), 'utf8'));
      raw.forEach((aor, ai) => {
        const entry = { name: aor.name, intro: aor.intro || '', roster_lines: aor.roster_lines || [], errata: aor.errata || null,
          traits: [], heroic_traits: [], artefacts: [], spell_lore: [], prayer_lore: [], manifestation_lore: [], other: [] };
        for (const [secName, rows] of Object.entries(aor.sections || {})) {
          if (/^(warscrolls|faq)/i.test(secName)) continue;
          const key = AOR_SECTION_KEYS[secName] || 'other';
          rows.forEach((r, ri) => entry[key].push({
            id: `aor-${ai}-${key}-${ri}`, section: key, name: r.name, timing: r.timing || '', declare: r.declare || '',
            effect: r.effect || '', bullets: JSON.stringify(r.bullets || []), keywords: r.keywords || '',
            lore_text: r.lore_text || null, casting_value: r.casting_value || null,
            group_name: key === 'other' ? secName : null, source_note: `Army of Renown: ${aor.name}`,
            formation_name: aor.name, phase_key: null,
          }));
        }
        (AOR_BY_FACTION[aor.faction_slug] ||= []).push(entry);
      });
    } catch (e) { console.warn('[aor] could not load armies-of-renown.json:', e.message); }
  }
  return AOR_BY_FACTION[slug] || [];
}

// GET /api/faction-rules/:slug — all faction info slides for one faction
app.get('/api/faction-rules/:slug', requireAuthOrPreview, (req, res) => {
  const db = getDb();
  try {
    const slug = req.params.slug;
    const traits = db.prepare(
      'SELECT id, name, timing, declare, effect, bullets, keywords, lore_text, group_name, source_note, phase_key FROM faction_battle_traits WHERE faction_slug = ? ORDER BY id'
    ).all(slug);
    const formations = db.prepare(
      'SELECT id, formation_name, name, timing, declare, effect, bullets, keywords, lore_text, source_note, phase_key FROM faction_battle_formations WHERE faction_slug = ? ORDER BY id'
    ).all(slug);
    const extra = db.prepare(
      'SELECT id, section, group_name, name, timing, declare, effect, bullets, keywords, lore_text, casting_value, source_note, phase_key FROM faction_extra_rules WHERE faction_slug = ? ORDER BY id'
    ).all(slug);

    // Partition extra rules by section
    const bySection = s => extra.filter(r => r.section === s);
    res.json({
      traits,
      formations,
      heroic_traits:      bySection('heroic_traits'),
      artefacts:          bySection('artefacts'),
      spell_lore:         bySection('spell_lore'),
      prayer_lore:        bySection('prayer_lore'),
      manifestation_lore: bySection('manifestation_lore'),
      // Faction/supplement-specific tables under their own printed heading
      // (group_name) that don't fit the 5 fixed categories above — e.g. a
      // Scourge of Aqshy/Ghyran non-Hero enhancement table, or a battletome-
      // unique mechanic. See scrapeRules.js's findExtraSectionTitles.
      other:              bySection('other'),
      armies_of_renown:   armiesOfRenownFor(slug),
    });
  } finally {
    db.close();
  }
});

// GET /api/command-abilities — Core Rules "Commands" (Command Point
// abilities) — universal, not faction-specific, so no :slug param. See
// backend/scrapeCommandAbilities.js.
app.get('/api/command-abilities', requireAuthOrPreview, (req, res) => {
  const db = getDb();
  try {
    const rows = db.prepare(
      'SELECT id, section, name, timing, declare, effect, bullets, keywords, lore_text, cp_cost, phase_key FROM core_command_abilities ORDER BY id'
    ).all();
    res.json(rows);
  } finally {
    db.close();
  }
});

// GET /api/battle-buddy-state — the user's last-used Battle Buddy matchup,
// so returning to the page (even from a different device) can resume
// straight into the Fight step. Returns null fields when nothing's saved yet.
app.get('/api/battle-buddy-state', requireAuth, (req, res) => {
  const db = getDb();
  try {
    const row = db.prepare('SELECT stage, friendly, enemy, phase_key, view_mode FROM battle_buddy_state WHERE user_id = ?').get(req.user.id);
    if (!row) return res.json({ stage: 'select', friendly: null, enemy: null, phase_key: null, view_mode: null });
    res.json({
      stage: row.stage,
      friendly: row.friendly ? JSON.parse(row.friendly) : null,
      enemy: row.enemy ? JSON.parse(row.enemy) : null,
      phase_key: row.phase_key,
      view_mode: row.view_mode,
    });
  } finally {
    db.close();
  }
});

// PUT /api/battle-buddy-state — upsert the current matchup snapshot.
app.put('/api/battle-buddy-state', requireAuth, (req, res) => {
  const { stage, friendly, enemy, phase_key, view_mode } = req.body;
  const db = getDb();
  try {
    db.prepare(`
      INSERT INTO battle_buddy_state (user_id, stage, friendly, enemy, phase_key, view_mode, updated_at)
      VALUES (@user_id, @stage, @friendly, @enemy, @phase_key, @view_mode, CURRENT_TIMESTAMP)
      ON CONFLICT(user_id) DO UPDATE SET
        stage = excluded.stage, friendly = excluded.friendly, enemy = excluded.enemy,
        phase_key = excluded.phase_key, view_mode = excluded.view_mode, updated_at = CURRENT_TIMESTAMP
    `).run({
      user_id: req.user.id,
      stage: stage || 'select',
      friendly: friendly ? JSON.stringify(friendly) : null,
      enemy: enemy ? JSON.stringify(enemy) : null,
      phase_key: phase_key || null,
      view_mode: view_mode || null,
    });
    res.json({ ok: true });
  } finally {
    db.close();
  }
});

// GET /api/apotheosis/:slug — Path to Glory "Anvil of Apotheosis" warlord-
// creation steps for one faction. Empty steps array means this faction has
// no such section published on the source yet (battletome-dependent, AoS 4e-only).
app.get('/api/apotheosis/:slug', requireAuthOrPreview, (req, res) => {
  const db = getDb();
  try {
    const slug = req.params.slug;
    const steps = db.prepare(
      'SELECT step_number, step_title, intro_text, starting_weapon, starting_keywords FROM faction_apotheosis_steps WHERE faction_slug = ? ORDER BY step_number'
    ).all(slug);
    const options = db.prepare(
      'SELECT step_number, option_group, name, cost, timing, declare, effect, bullets, keywords, lore_text, sort_order, sub_abilities, phase_key FROM faction_apotheosis_options WHERE faction_slug = ? ORDER BY step_number, sort_order'
    ).all(slug);
    res.json({
      steps: steps.map(s => ({
        ...s,
        starting_weapon: s.starting_weapon ? JSON.parse(s.starting_weapon) : null,
        starting_keywords: s.starting_keywords ? JSON.parse(s.starting_keywords) : null,
        options: options.filter(o => o.step_number === s.step_number),
      })),
    });
  } finally {
    db.close();
  }
});

// ── Path to Glory saved rosters ──────────────────────────────────────────
// One shared pool per user — a saved build isn't intrinsically "mine" or
// "the enemy's", it's just whichever roster dropdown picks it. `data` is
// the wizard's full localStorage-shaped state blob, opaque to the server.

// GET /api/ptg-rosters — lightweight list (no `data` blob) for the roster dropdowns
app.get('/api/ptg-rosters', requireAuth, (req, res) => {
  const db = getDb();
  try {
    const rows = db.prepare(
      'SELECT id, name, faction_slug, faction_name, is_enemy, updated_at FROM ptg_rosters WHERE user_id = ? ORDER BY updated_at DESC'
    ).all(req.user.id);
    res.json(rows);
  } finally {
    db.close();
  }
});

// GET /api/ptg-rosters/:id — full record, including the state blob, for loading into the wizard
app.get('/api/ptg-rosters/:id', requireAuth, (req, res) => {
  const db = getDb();
  try {
    const row = db.prepare('SELECT * FROM ptg_rosters WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id);
    if (!row) return res.status(404).json({ error: 'Roster not found' });
    res.json({ ...row, data: JSON.parse(row.data) });
  } finally {
    db.close();
  }
});

// POST /api/ptg-rosters — save a new roster
app.post('/api/ptg-rosters', requireAuth, (req, res) => {
  const { name, faction_slug, faction_name, data } = req.body;
  if (!name || !data) return res.status(400).json({ error: 'name and data are required' });
  const db = getDb();
  try {
    const info = db.prepare(
      'INSERT INTO ptg_rosters (user_id, name, faction_slug, faction_name, data) VALUES (?, ?, ?, ?, ?)'
    ).run(req.user.id, name, faction_slug || null, faction_name || null, JSON.stringify(data));
    res.json({ id: info.lastInsertRowid });
  } finally {
    db.close();
  }
});

// PUT /api/ptg-rosters/:id — partial update: only the fields present in the
// body are changed, mirroring /api/army-builder-lists/:id. A rename sends
// just { name }; the enemy-roster autosave sends only the build fields, so a
// stale in-flight save can never clobber a rename that landed in between.
app.put('/api/ptg-rosters/:id', requireAuth, (req, res) => {
  const { name, faction_slug, faction_name, data } = req.body;
  const db = getDb();
  try {
    const existing = db.prepare('SELECT id FROM ptg_rosters WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id);
    if (!existing) return res.status(404).json({ error: 'Roster not found' });
    const sets = [];
    const params = [];
    if (name !== undefined)         { sets.push('name = ?');         params.push(name); }
    if (faction_slug !== undefined) { sets.push('faction_slug = ?'); params.push(faction_slug || null); }
    if (faction_name !== undefined) { sets.push('faction_name = ?'); params.push(faction_name || null); }
    if (data !== undefined)         { sets.push('data = ?');         params.push(JSON.stringify(data)); }
    if (sets.length === 0) return res.status(400).json({ error: 'No fields to update' });
    sets.push('updated_at = CURRENT_TIMESTAMP');
    params.push(req.params.id);
    db.prepare(`UPDATE ptg_rosters SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    res.json({ ok: true });
  } finally {
    db.close();
  }
});

// PUT /api/ptg-enemy — set (body { id }) or clear (body { id: null }) the
// account's Enemy Roster.
app.put('/api/ptg-enemy', requireAuth, (req, res) => {
  const { id } = req.body || {};
  const db = getDb();
  try {
    if (id != null) {
      const row = db.prepare('SELECT id FROM ptg_rosters WHERE id = ? AND user_id = ?').get(id, req.user.id);
      if (!row) return res.status(404).json({ error: 'Roster not found' });
    }
    db.prepare('UPDATE ptg_rosters SET is_enemy = 0 WHERE user_id = ?').run(req.user.id);
    if (id != null) db.prepare('UPDATE ptg_rosters SET is_enemy = 1 WHERE id = ?').run(id);
    res.json({ ok: true });
  } finally {
    db.close();
  }
});

// POST /api/ptg-rosters/:id/duplicate — clone a saved roster so the user can branch off variants.
// An optional `name` lets the caller name the copy at the point of
// duplicating (the UI prompts for one, same as "Save as a Copy" does);
// without it the copy falls back to "<original> (Copy)".
app.post('/api/ptg-rosters/:id/duplicate', requireAuth, (req, res) => {
  const db = getDb();
  try {
    const row = db.prepare('SELECT * FROM ptg_rosters WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id);
    if (!row) return res.status(404).json({ error: 'Roster not found' });
    const name = (req.body?.name || '').trim() || `${row.name} (Copy)`;
    const info = db.prepare(
      'INSERT INTO ptg_rosters (user_id, name, faction_slug, faction_name, data) VALUES (?, ?, ?, ?, ?)'
    ).run(req.user.id, name, row.faction_slug, row.faction_name, row.data);
    res.json({ id: info.lastInsertRowid, name });
  } finally {
    db.close();
  }
});

// DELETE /api/ptg-rosters/:id
app.delete('/api/ptg-rosters/:id', requireAuth, (req, res) => {
  const db = getDb();
  try {
    const info = db.prepare('DELETE FROM ptg_rosters WHERE id = ? AND user_id = ?').run(req.params.id, req.user.id);
    if (info.changes === 0) return res.status(404).json({ error: 'Roster not found' });
    res.json({ ok: true });
  } finally {
    db.close();
  }
});

// ── Army Builder saved lists ────────────────────────────────────────────────
// Same shape as ptg_rosters (opaque `data` blob = the page's full working
// state), but the PUT below supports partial updates — Army Builder autosaves
// continuously as the user edits (no explicit "Save" step) and also needs a
// cheap rename-only call, so requiring the full blob on every write like
// ptg_rosters does would be wasteful and would force fetching a non-active
// list's data just to rename it.

// ── Live sync (SSE) ─────────────────────────────────────────────────────────
// One-directional server→client push so an edit made on one device shows up
// on another within a second or two, without polling. Writes still go
// through the REST endpoints below as normal; broadcastListChange just
// notifies this account's OTHER connected devices after a write lands.
// In-memory only — correct for this app's single Railway instance, but a
// broadcast from one process won't reach clients connected to a different
// instance if this is ever scaled horizontally (would need Redis pub/sub or
// similar at that point).
const sseClients = new Map(); // userId -> Map<clientId, res>

function broadcastListChange(userId, originClientId, event, payload) {
  const conns = sseClients.get(userId);
  if (!conns) return;
  for (const [clientId, res] of conns) {
    if (clientId === originClientId) continue; // the device that made the change already has this state
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`);
    } catch {
      // Connection is dead but the server hasn't noticed via 'close' yet
      // (can lag behind a real disconnect, e.g. a hard page reload that
      // never runs cleanup) — drop it now rather than waiting.
      conns.delete(clientId);
    }
  }
}

// GET /api/army-builder-lists/stream — SSE push channel for the account's
// list changes. EventSource can't set custom headers, so auth comes from a
// ?token= query param (the same JWT, just relocated) instead of the usual
// Authorization header requireAuth expects.
app.get('/api/army-builder-lists/stream', (req, res) => {
  let user;
  try {
    user = jwt.verify(req.query.token, JWT_SECRET);
  } catch {
    return res.status(401).end();
  }
  // Same existence check as requireAuth — the token stays valid for its full
  // 7-day life even after the account is deleted, and this route can't reuse
  // requireAuth directly since it authenticates via ?token= instead of the
  // Authorization header.
  const authDb = getDb();
  let stillExists;
  try {
    stillExists = authDb.prepare('SELECT id FROM users WHERE id = ?').get(user.id);
  } finally {
    authDb.close();
  }
  if (!stillExists) return res.status(401).end();
  const clientId = req.query.clientId || crypto.randomUUID();

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(': connected\n\n');

  if (!sseClients.has(user.id)) sseClients.set(user.id, new Map());
  sseClients.get(user.id).set(clientId, res);

  // Keep the connection alive through idle-timeout proxies between real events.
  const heartbeat = setInterval(() => res.write(': ping\n\n'), 25000);

  req.on('close', () => {
    clearInterval(heartbeat);
    const conns = sseClients.get(user.id);
    if (conns) {
      conns.delete(clientId);
      if (conns.size === 0) sseClients.delete(user.id);
    }
  });
});

// GET /api/army-builder-lists — lightweight list (no `data` blob) for the
// List selector dropdown. Ordered by id (creation order) — unlike
// ptg-rosters' "most recently used" ordering, this list is a persistent set
// of named slots the user expects to stay in a stable, predictable order.
app.get('/api/army-builder-lists', requireAuth, (req, res) => {
  const db = getDb();
  try {
    const rows = db.prepare(
      'SELECT id, name, faction_slug, faction_name, list_type, updated_at FROM army_builder_lists WHERE user_id = ? ORDER BY id ASC'
    ).all(req.user.id);
    res.json(rows);
  } finally {
    db.close();
  }
});

// GET /api/army-builder-lists/:id — full record including the state blob
app.get('/api/army-builder-lists/:id', requireAuth, (req, res) => {
  const db = getDb();
  try {
    const row = db.prepare('SELECT * FROM army_builder_lists WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id);
    if (!row) return res.status(404).json({ error: 'List not found' });
    res.json({ ...row, data: JSON.parse(row.data) });
  } finally {
    db.close();
  }
});

// POST /api/army-builder-lists — create a new list
app.post('/api/army-builder-lists', requireAuth, (req, res) => {
  const { name, faction_slug, faction_name, data, list_type } = req.body;
  if (!name || !data) return res.status(400).json({ error: 'name and data are required' });
  const type = list_type === 'enemy' ? 'enemy' : 'own';
  const db = getDb();
  try {
    const info = db.prepare(
      'INSERT INTO army_builder_lists (user_id, name, faction_slug, faction_name, data, list_type) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(req.user.id, name, faction_slug || null, faction_name || null, JSON.stringify(data), type);
    res.json({ id: info.lastInsertRowid });
    broadcastListChange(req.user.id, req.headers['x-client-id'], 'list-upsert', {
      id: info.lastInsertRowid, name, faction_slug: faction_slug || null, faction_name: faction_name || null, data, list_type: type,
    });
  } finally {
    db.close();
  }
});

// PUT /api/army-builder-lists/:id — partial update: only the fields present
// in the body are changed (rename sends just { name }, autosave sends
// { faction_slug, faction_name, data }, etc).
app.put('/api/army-builder-lists/:id', requireAuth, (req, res) => {
  const { name, faction_slug, faction_name, data } = req.body;
  const db = getDb();
  try {
    const existing = db.prepare('SELECT id FROM army_builder_lists WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id);
    if (!existing) return res.status(404).json({ error: 'List not found' });
    const sets = [];
    const params = [];
    if (name !== undefined)         { sets.push('name = ?');         params.push(name); }
    if (faction_slug !== undefined) { sets.push('faction_slug = ?'); params.push(faction_slug || null); }
    if (faction_name !== undefined) { sets.push('faction_name = ?'); params.push(faction_name || null); }
    if (data !== undefined)         { sets.push('data = ?');         params.push(JSON.stringify(data)); }
    if (sets.length === 0) return res.status(400).json({ error: 'No fields to update' });
    sets.push('updated_at = CURRENT_TIMESTAMP');
    params.push(req.params.id);
    db.prepare(`UPDATE army_builder_lists SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    res.json({ ok: true });
    // Broadcast the full row, not just the (possibly partial) request body —
    // other devices need the complete current state, e.g. a rename-only PUT
    // still needs its data field so a device viewing this list doesn't lose it.
    const updated = db.prepare('SELECT * FROM army_builder_lists WHERE id = ?').get(req.params.id);
    broadcastListChange(req.user.id, req.headers['x-client-id'], 'list-upsert', { ...updated, data: JSON.parse(updated.data) });
  } finally {
    db.close();
  }
});

// POST /api/army-builder-lists/:id/duplicate
app.post('/api/army-builder-lists/:id/duplicate', requireAuth, (req, res) => {
  const db = getDb();
  try {
    const row = db.prepare('SELECT * FROM army_builder_lists WHERE id = ? AND user_id = ?').get(req.params.id, req.user.id);
    if (!row) return res.status(404).json({ error: 'List not found' });
    // Optional `name` — the UI prompts for one when you duplicate, so the
    // copy can be named there instead of having to be renamed afterwards.
    const name = (req.body?.name || '').trim() || `${row.name} (Copy)`;
    const info = db.prepare(
      'INSERT INTO army_builder_lists (user_id, name, faction_slug, faction_name, data, list_type) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(req.user.id, name, row.faction_slug, row.faction_name, row.data, row.list_type);
    res.json({ id: info.lastInsertRowid, name });
    broadcastListChange(req.user.id, req.headers['x-client-id'], 'list-upsert', {
      id: info.lastInsertRowid, name, faction_slug: row.faction_slug, faction_name: row.faction_name, data: JSON.parse(row.data), list_type: row.list_type,
    });
  } finally {
    db.close();
  }
});

// DELETE /api/army-builder-lists/:id
app.delete('/api/army-builder-lists/:id', requireAuth, (req, res) => {
  const db = getDb();
  try {
    const info = db.prepare('DELETE FROM army_builder_lists WHERE id = ? AND user_id = ?').run(req.params.id, req.user.id);
    if (info.changes === 0) return res.status(404).json({ error: 'List not found' });
    res.json({ ok: true });
    broadcastListChange(req.user.id, req.headers['x-client-id'], 'list-delete', { id: Number(req.params.id) });
  } finally {
    db.close();
  }
});

// ── Matched Play saved game ─────────────────────────────────────────────────
app.get('/api/matched-play-state', requireAuth, (req, res) => {
  const db = getDb();
  try {
    const row = db.prepare('SELECT data, updated_at FROM matched_play_state WHERE user_id = ?').get(req.user.id);
    res.json(row ? { data: JSON.parse(row.data), updated_at: row.updated_at } : { data: null });
  } finally {
    db.close();
  }
});
app.put('/api/matched-play-state', requireAuth, (req, res) => {
  const { data } = req.body || {};
  if (!data || typeof data !== 'object') return res.status(400).json({ error: 'data is required' });
  const db = getDb();
  try {
    db.prepare(`INSERT INTO matched_play_state (user_id, data, updated_at) VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(user_id) DO UPDATE SET data = excluded.data, updated_at = CURRENT_TIMESTAMP`).run(req.user.id, JSON.stringify(data));
    res.json({ ok: true });
  } finally {
    db.close();
  }
});

// ── Shared list links ───────────────────────────────────────────────────────
// POST /api/share — snapshot the sender's current list and return a token.
// Body: { kind: 'army'|'ptg', source_key, name, faction_slug, faction_name, data }.
// The client sends its live state (not a list id), so a share never misses an
// edit the debounced autosave hasn't flushed yet. Re-sharing the same
// source_key keeps the same token and refreshes the snapshot.
// ─── Bug reports ("File Bug" in Settings) ───────────────────────────────────
// Stored in bug_reports, then forwarded to a Google Apps Script web app
// (BUG_HOOK_URL + BUG_HOOK_SECRET; tools/aos-bugs-hook.gs) that adds the report
// to the top of the "AoS Warscrolls Bugs" Google Doc and, for the first
// BUG_EMAILS_PER_DAY reports of the day (America/New_York), emails BUG_EMAIL_TO.
// Without the hook, the email goes through SMTP if that's configured. Reports
// the hook hasn't taken yet are retried every 10 minutes.
const BUG_EMAIL_TO = process.env.BUG_EMAIL_TO || 'dj@undertonefx.com';
const BUG_EMAILS_PER_DAY = parseInt(process.env.BUG_EMAILS_PER_DAY || '5', 10);
const BUGS_PER_USER_PER_DAY = 30;

// 'YYYY-MM-DD' in New York for a SQLite UTC timestamp (or now).
function nyDay(ts) {
  const d = ts ? new Date(String(ts).replace(' ', 'T') + 'Z') : new Date();
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d);
}
function bugReportText(r) {
  let ctx = {}; try { ctx = JSON.parse(r.context || '{}'); } catch {}
  const lines = [
    `Bug #${r.id} — ${r.username || 'unknown user'} — ${r.created_at} UTC`,
    `Page: ${r.page || ''}  ${r.url || ''}`,
    '',
    r.text,
    '',
  ];
  for (const [k, v] of Object.entries(ctx)) {
    if (v == null || v === '' || (Array.isArray(v) && !v.length)) continue;
    lines.push(`${k}: ${Array.isArray(v) ? '\n  ' + v.join('\n  ') : (typeof v === 'object' ? JSON.stringify(v) : v)}`);
  }
  return lines.join('\n');
}
async function sendBugEmail(r) {
  if (!process.env.SMTP_HOST) return false;
  await createTransporter().sendMail({
    from: process.env.SMTP_FROM || process.env.SMTP_USER,
    to: BUG_EMAIL_TO,
    subject: `AoS Warscrolls bug #${r.id}: ${String(r.text).split('\n')[0].slice(0, 70)}`,
    text: bugReportText(r),
  });
  return true;
}
let bugSyncRunning = false;
async function syncBugReports() {
  if (bugSyncRunning) return;
  bugSyncRunning = true;
  try {
    const db = getDb();
    let pending;
    try { pending = db.prepare('SELECT * FROM bug_reports WHERE synced = 0 ORDER BY id').all(); } finally { db.close(); }
    for (const r of pending) {
      // Email only while today's quota lasts, and only for today's reports
      // (a backlog retried tomorrow goes to the doc without an email).
      const db2 = getDb();
      let sentToday;
      try {
        sentToday = db2.prepare('SELECT created_at FROM bug_reports WHERE emailed = 1').all()
          .filter(x => nyDay(x.created_at) === nyDay()).length;
      } finally { db2.close(); }
      const wantEmail = sentToday < BUG_EMAILS_PER_DAY && nyDay(r.created_at) === nyDay();
      let synced = false, emailed = false;
      if (process.env.BUG_HOOK_URL) {
        try {
          const resp = await fetch(process.env.BUG_HOOK_URL, {
            method: 'POST',
            headers: { 'Content-Type': 'text/plain;charset=utf-8' },
            body: JSON.stringify({
              secret: process.env.BUG_HOOK_SECRET || '',
              id: r.id,
              subject: `AoS Warscrolls bug #${r.id}: ${String(r.text).split('\n')[0].slice(0, 70)}`,
              text: bugReportText(r),
              email: wantEmail ? BUG_EMAIL_TO : '',
            }),
            redirect: 'follow',
          });
          const body = await resp.text();
          let j = {}; try { j = JSON.parse(body); } catch {}
          if (resp.ok && j.ok) { synced = true; emailed = !!j.emailed; }
          else console.error('[bugs] hook refused', r.id, resp.status, body.slice(0, 200));
        } catch (e) { console.error('[bugs] hook failed', r.id, e.message); }
      } else {
        synced = true; // nothing to sync to
        if (wantEmail) { try { emailed = await sendBugEmail(r); } catch (e) { console.error('[bugs] email failed', e.message); } }
      }
      if (synced) {
        const db3 = getDb();
        try { db3.prepare('UPDATE bug_reports SET synced = 1, emailed = ? WHERE id = ?').run(emailed ? 1 : 0, r.id); } finally { db3.close(); }
      } else break; // hook down: keep order, retry later
    }
  } finally { bugSyncRunning = false; }
}
setInterval(() => { syncBugReports().catch(e => console.error('[bugs] sync', e.message)); }, 10 * 60 * 1000);

// POST /api/bugs { text, page, url, context } — file a bug.
app.post('/api/bugs', requireAuth, async (req, res) => {
  const text = String(req.body?.text || '').trim();
  if (!text) return res.status(400).json({ error: 'Describe the bug first.' });
  const db = getDb();
  let id;
  try {
    const mine = db.prepare('SELECT created_at FROM bug_reports WHERE user_id = ?').all(req.user.id)
      .filter(x => nyDay(x.created_at) === nyDay()).length;
    if (mine >= BUGS_PER_USER_PER_DAY) return res.status(429).json({ error: 'That\'s a lot of bugs for one day — try again tomorrow.' });
    const user = db.prepare('SELECT username FROM users WHERE id = ?').get(req.user.id);
    const ctx = req.body?.context && typeof req.body.context === 'object' ? req.body.context : {};
    id = db.prepare('INSERT INTO bug_reports (user_id, username, text, page, url, context) VALUES (?, ?, ?, ?, ?, ?)')
      .run(req.user.id, user?.username || req.user.username || null, text.slice(0, 8000),
        String(req.body?.page || '').slice(0, 200), String(req.body?.url || '').slice(0, 1000),
        JSON.stringify(ctx).slice(0, 20000)).lastInsertRowid;
  } finally {
    db.close();
  }
  res.json({ ok: true, id });
  syncBugReports().catch(e => console.error('[bugs] sync', e.message));
});

// ── Preview links (public, no auth) ─────────────────────────────────────
// "Share preview" hands someone a read-only look at a roster without an
// account. That deliberately puts the shared roster outside the site's
// invite wall, so the exposure is kept as narrow as it can be while still
// working: the token is the only key (72 bits of randomness, not guessable),
// nothing here reveals who shared it, and the warscroll lookup below is
// scoped to the roster's own Grand Alliance rather than opening the whole
// table. Full-detail shares are unchanged and still require an account.
app.get('/api/preview/:token', (req, res) => {
  const db = getDb();
  try {
    const share = db.prepare('SELECT token, kind, name, faction_slug, faction_name, data, updated_at FROM shared_lists WHERE token = ?').get(req.params.token);
    if (!share) return res.status(404).json({ error: 'This preview link is invalid or has been removed.' });
    res.json({ ...share, data: JSON.parse(share.data) });
  } finally {
    db.close();
  }
});

// Warscrolls a preview is allowed to show: everything in the shared roster's
// Grand Alliance, which is the same pool the importer matches against (Path
// to Glory allows allies from anywhere in the alliance). Requires a valid
// token — there is no way to call this without one.
app.get('/api/preview/:token/warscrolls', (req, res) => {
  const db = getDb();
  try {
    const share = db.prepare('SELECT kind, faction_slug, data FROM shared_lists WHERE token = ?').get(req.params.token);
    if (!share) return res.status(404).json({ error: 'This preview link is invalid or has been removed.' });
    // A shared Battle Buddy matchup: exactly the two sides' units.
    if (share.kind === 'battle') {
      let ids = [];
      try {
        const d = JSON.parse(share.data);
        ids = [...(d.friendly?.unitIds || []), ...(d.enemy?.unitIds || [])].map(Number).filter(Number.isFinite);
      } catch { ids = []; }
      const rows = ids.length ? db.prepare(`SELECT * FROM warscrolls WHERE id IN (${ids.map(() => '?').join(',')})`).all(...ids) : [];
      return res.json({ data: rows, total: rows.length });
    }
    const alliance = share.faction_slug
      ? db.prepare('SELECT grand_alliance FROM warscrolls WHERE faction_slug = ? LIMIT 1').get(share.faction_slug)?.grand_alliance
      : null;
    const rows = alliance
      ? db.prepare('SELECT * FROM warscrolls WHERE grand_alliance = ?').all(alliance)
      : [];
    res.json({ data: rows, total: rows.length });
  } finally {
    db.close();
  }
});

// Warscroll-card printouts (New Recruit's card view printed to PDF): the
// browser OCRs the pages and sends their text here; this identifies each
// card against the database and answers with the plain-text list the
// import dialog already reads, for the user to check before importing.
app.post('/api/import/cards', requireAuth, (req, res) => {
  const pages = Array.isArray(req.body?.pages) ? req.body.pages.map(p => String(p || '')).slice(0, 200) : [];
  if (!pages.some(p => p.trim())) return res.status(400).json({ error: 'No text to read.' });
  try {
    res.json(require('./cardImport').cardsToList(getDb(), { pages, title: String(req.body?.title || '') }));
  } catch (e) {
    console.error('card import failed', e);
    res.status(500).json({ error: 'Could not read those cards.' });
  }
});

app.post('/api/share', requireAuth, (req, res) => {
  const { kind, source_key, name, faction_slug, faction_name, data } = req.body || {};
  if (kind !== 'army' && kind !== 'ptg' && kind !== 'battle') return res.status(400).json({ error: 'kind must be army, ptg or battle' });
  if (!data) return res.status(400).json({ error: 'data is required' });
  const key = String(source_key ?? name ?? 'default').slice(0, 200);
  const listName = String(name || (kind === 'army' ? 'Army List' : kind === 'battle' ? 'Battle Buddy' : 'Path to Glory Roster')).slice(0, 200);
  const db = getDb();
  try {
    const existing = db.prepare('SELECT token FROM shared_lists WHERE user_id = ? AND kind = ? AND source_key = ?').get(req.user.id, kind, key);
    let token;
    if (existing) {
      token = existing.token;
      db.prepare(
        'UPDATE shared_lists SET name = ?, faction_slug = ?, faction_name = ?, data = ?, updated_at = CURRENT_TIMESTAMP WHERE token = ?'
      ).run(listName, faction_slug || null, faction_name || null, JSON.stringify(data), token);
    } else {
      token = crypto.randomBytes(9).toString('base64url');
      db.prepare(
        'INSERT INTO shared_lists (token, kind, user_id, source_key, name, faction_slug, faction_name, data) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      ).run(token, kind, req.user.id, key, listName, faction_slug || null, faction_name || null, JSON.stringify(data));
    }
    res.json({ token, kind });
  } finally {
    db.close();
  }
});

// POST /api/share/:token/open — copy a shared list into the caller's account
// as an enemy list (Army Builder: list_type 'enemy'; Path to Glory: a saved
// roster prefixed "Enemy:"). Opening the same link again re-uses the copy
// made last time, refreshing it if the sender has re-shared since.
app.post('/api/share/:token/open', requireAuth, (req, res) => {
  const db = getDb();
  try {
    const share = db.prepare('SELECT * FROM shared_lists WHERE token = ?').get(req.params.token);
    if (!share) return res.status(404).json({ error: 'This shared list link is invalid or has been removed.' });
    const sender = db.prepare('SELECT username, commander_name FROM users WHERE id = ?').get(share.user_id);
    const senderName = sender ? (sender.commander_name || sender.username) : 'unknown';
    // A Battle Buddy matchup isn't copied anywhere: the opener's Battle Buddy
    // loads both sides from it (and saves that as its own session).
    if (share.kind === 'battle') {
      return res.json({ kind: 'battle', name: share.name, sender: senderName, data: JSON.parse(share.data) });
    }
    const table = share.kind === 'army' ? 'army_builder_lists' : 'ptg_rosters';
    const copyName = share.kind === 'army'
      ? `${share.name} (${senderName})`
      : `Enemy: ${share.name} (${senderName})`;

    const prior = db.prepare('SELECT target_id, imported_at FROM shared_list_imports WHERE token = ? AND user_id = ?').get(share.token, req.user.id);
    const priorRow = prior && db.prepare(`SELECT id FROM ${table} WHERE id = ? AND user_id = ?`).get(prior.target_id, req.user.id);

    let id;
    let refreshed = false;
    if (priorRow) {
      id = priorRow.id;
      if (share.updated_at > prior.imported_at) {
        db.prepare(`UPDATE ${table} SET faction_slug = ?, faction_name = ?, data = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`)
          .run(share.faction_slug, share.faction_name, share.data, id);
        db.prepare('UPDATE shared_list_imports SET imported_at = CURRENT_TIMESTAMP WHERE token = ? AND user_id = ?').run(share.token, req.user.id);
        refreshed = true;
      }
    } else {
      const info = share.kind === 'army'
        ? db.prepare("INSERT INTO army_builder_lists (user_id, name, faction_slug, faction_name, data, list_type) VALUES (?, ?, ?, ?, ?, 'enemy')")
            .run(req.user.id, copyName, share.faction_slug, share.faction_name, share.data)
        : db.prepare('INSERT INTO ptg_rosters (user_id, name, faction_slug, faction_name, data) VALUES (?, ?, ?, ?, ?)')
            .run(req.user.id, copyName, share.faction_slug, share.faction_name, share.data);
      id = Number(info.lastInsertRowid);
      db.prepare(
        'INSERT INTO shared_list_imports (token, user_id, target_id) VALUES (?, ?, ?) ON CONFLICT(token, user_id) DO UPDATE SET target_id = excluded.target_id, imported_at = CURRENT_TIMESTAMP'
      ).run(share.token, req.user.id, id);
    }

    if (share.kind === 'ptg') {
      db.prepare('UPDATE ptg_rosters SET is_enemy = 0 WHERE user_id = ?').run(req.user.id);
      db.prepare('UPDATE ptg_rosters SET is_enemy = 1 WHERE id = ?').run(id);
    }
    const row = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id);
    res.json({ kind: share.kind, id, name: row.name, sender: senderName, created: !priorRow, refreshed });
    if (share.kind === 'army' && (!priorRow || refreshed)) {
      broadcastListChange(req.user.id, req.headers['x-client-id'], 'list-upsert', { ...row, data: JSON.parse(row.data) });
    }
  } finally {
    db.close();
  }
});

// PUT /api/spearhead-image/:name — upload cover art for a spearhead (protected)
app.put('/api/spearhead-image/:name', (req, res) => {
  if (req.headers['x-upload-secret'] !== process.env.UPLOAD_SECRET) return res.status(403).json({ error: 'Forbidden' });
  const spName = decodeURIComponent(req.params.name);
  const slug = spName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  const dir  = path.join(IMAGE_DIR, 'Spearhead');
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const imgPath = path.join(dir, `${slug}.jpg`);
  const chunks = [];
  req.on('data', c => chunks.push(c));
  req.on('end', () => {
    const buf = Buffer.concat(chunks);
    fs.writeFileSync(imgPath, buf);
    const db = getDb();
    try { db.prepare('UPDATE spearheads SET image_path = ? WHERE name = ?').run(imgPath, spName); }
    finally { db.close(); }
    res.json({ ok: true, path: imgPath });
  });
});

// GET /api/spearhead-image/:name — serve cover art for a spearhead
app.get('/api/spearhead-image/:name', (req, res) => {
  const spName = decodeURIComponent(req.params.name);
  // Check for stored image path in DB
  const db = getDb();
  let imgPath = null;
  try {
    const row = db.prepare('SELECT image_path FROM spearheads WHERE name = ?').get(spName);
    if (row?.image_path) imgPath = row.image_path;
  } finally { db.close(); }

  if (!imgPath) {
    // Try slug-based lookup in Spearhead/ subdir
    const slug = spName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    const candidate = path.join(IMAGE_DIR, 'Spearhead', `${slug}.jpg`);
    if (fs.existsSync(candidate)) imgPath = candidate;
  }

  if (!imgPath || !fs.existsSync(imgPath)) return res.status(404).json({ error: 'No image' });
  return serveImage(imgPath, res);
});

// GET /api/spearheads — all spearhead rules (battle traits, regiment abilities, enhancements)
app.get('/api/spearheads', requireAuth, (req, res) => {
  const db = getDb();
  try {
    const rows = db.prepare('SELECT name, faction_slug, battle_traits, regiment_abilities, enhancements, lore_text FROM spearheads ORDER BY name').all();
    const result = rows.map(r => ({
      name: r.name,
      faction_slug: r.faction_slug,
      lore_text:          r.lore_text || null,
      battleTraits:       JSON.parse(r.battle_traits       || '[]'),
      regimentAbilities:  JSON.parse(r.regiment_abilities  || '[]'),
      enhancements:       JSON.parse(r.enhancements        || '[]'),
    }));
    res.json(result);
  } catch (e) {
    console.error('GET /api/spearheads error:', e);
    res.status(500).json({ error: 'Failed to fetch spearhead rules' });
  } finally {
    db.close();
  }
});

// GET /api/stats
app.get('/api/stats', requireAuth, (req, res) => {
  const db = getDb();
  try {
    const total = db.prepare('SELECT COUNT(*) as count FROM warscrolls').get().count;
    const byAlliance = db.prepare(`
      SELECT grand_alliance, COUNT(*) as count FROM warscrolls GROUP BY grand_alliance
    `).all();
    const maxScrapedAt = db.prepare('SELECT MAX(scraped_at) as ts FROM warscrolls').get().ts;
    const spAbilitiesCount = (() => { try { return db.prepare('SELECT COUNT(*) as n FROM warscrolls WHERE spearhead_abilities IS NOT NULL').get().n; } catch { return -1; } })();
    res.json({ total, byAlliance, maxScrapedAt, spAbilitiesCount });
  } finally {
    db.close();
  }
});

// ─── Start ────────────────────────────────────────────────────────────────────

app.listen(PORT, () => {
  console.log(`\n🏰 AoS Warscrolls API running on http://localhost:${PORT}`);
  console.log(`   Run 'npm run scrape' to populate the database.\n`);
});
