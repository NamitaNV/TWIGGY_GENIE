import crypto from 'node:crypto';
import { CITY_CENTERS, DIETS, ALLOWED_ALLERGENS, TOKEN_SECRET } from './config.js';

export function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

export function verifyPassword(password, stored) {
  if (!stored || !stored.startsWith('scrypt$')) return false;
  const [, salt, hex] = stored.split('$');
  const derived = crypto.scryptSync(String(password), salt, 64);
  const expected = Buffer.from(hex, 'hex');
  return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
}

function b64url(value) {
  return Buffer.from(value).toString('base64url');
}

function sign(data) {
  return crypto.createHmac('sha256', TOKEN_SECRET).update(data).digest('base64url');
}

export function issueToken(user, ttlMs = 30 * 24 * 60 * 60 * 1000) {
  const now = Date.now();
  const payload = { sub: user.id, tv: user.token_version, iat: now, exp: now + ttlMs };
  const body = `${b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }))}.${b64url(JSON.stringify(payload))}`;
  return `${body}.${sign(body)}`;
}

export function verifyToken(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const body = `${parts[0]}.${parts[1]}`;
  const expected = sign(body);
  const a = Buffer.from(parts[2]);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    if (!payload.sub || payload.exp < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

export function extractBearer(req) {
  const header = req.get('authorization') || req.get('Authorization') || '';
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : null;
}

export function normalizeProfileInput(input = {}, fallbackCity = 'Bengaluru') {
  const city = CITY_CENTERS[input.city] ? input.city : fallbackCity;
  const diet = DIETS.includes(input.diet) ? input.diet : 'nonveg';
  const allergens = Array.isArray(input.allergens)
    ? [...new Set(input.allergens.map((a) => String(a).trim().toLowerCase()).filter((a) => ALLOWED_ALLERGENS.includes(a)))]
    : [];
  const budget = Number.isFinite(Number(input.budget ?? input.default_budget))
    ? Math.max(50, Math.round(Number(input.budget ?? input.default_budget)))
    : 500;
  const center = CITY_CENTERS[city];
  return {
    city,
    diet,
    allergens,
    default_budget: budget,
    address: typeof input.address === 'string' && input.address.trim() ? input.address.trim() : center.address,
    lat: Number.isFinite(Number(input.lat)) ? Number(input.lat) : center.lat,
    lng: Number.isFinite(Number(input.lng)) ? Number(input.lng) : center.lng,
  };
}

export function getProfile(db, userId) {
  const row = db.prepare('SELECT * FROM profiles WHERE user_id = ?').get(userId);
  if (!row) return null;
  return {
    ...row,
    allergens: JSON.parse(row.allergens || '[]'),
  };
}

export function updateProfile(db, userId, patch) {
  const current = getProfile(db, userId);
  const merged = normalizeProfileInput({ ...current, ...patch }, current.city);
  db.prepare(`
    UPDATE profiles SET address = ?, city = ?, lat = ?, lng = ?, diet = ?, allergens = ?, default_budget = ?
    WHERE user_id = ?
  `).run(merged.address, merged.city, merged.lat, merged.lng, merged.diet, JSON.stringify(merged.allergens), merged.default_budget, userId);
  return getProfile(db, userId);
}

export function createUser(db, { email, password, name, isEval = false, profile = {} }) {
  const id = `U${crypto.randomUUID().replace(/-/g, '').slice(0, 12).toUpperCase()}`;
  const cleanEmail = String(email).trim().toLowerCase();
  const now = new Date().toISOString();
  const p = normalizeProfileInput(profile);
  db.exec('BEGIN');
  try {
    db.prepare(`
      INSERT INTO users (id, email, name, password_hash, token_version, is_eval, created_at)
      VALUES (?, ?, ?, ?, 1, ?, ?)
    `).run(id, cleanEmail, name || cleanEmail.split('@')[0], hashPassword(password || crypto.randomBytes(24).toString('hex')), isEval ? 1 : 0, now);
    db.prepare(`
      INSERT INTO profiles (user_id, address, city, lat, lng, diet, allergens, default_budget)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, p.address, p.city, p.lat, p.lng, p.diet, JSON.stringify(p.allergens), p.default_budget);
    db.exec('COMMIT');
    return {
      user: { id, email: cleanEmail, name: name || cleanEmail.split('@')[0], is_eval: Boolean(isEval), created_at: now, token_version: 1 },
      profile: getProfile(db, id),
    };
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function createAuthMiddleware(db) {
  return function requireAuth(req, res, next) {
    const token = extractBearer(req);
    const payload = verifyToken(token);
    if (!payload) return res.status(401).json({ error: 'invalid_or_missing_bearer_token' });
    const user = db.prepare('SELECT id, email, name, token_version, is_eval, created_at FROM users WHERE id = ?').get(payload.sub);
    if (!user || user.token_version !== payload.tv) return res.status(401).json({ error: 'invalid_or_revoked_token' });
    const profile = getProfile(db, user.id);
    req.auth = { token, user, profile };
    next();
  };
}
