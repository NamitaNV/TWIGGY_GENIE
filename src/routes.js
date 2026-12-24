import crypto from 'node:crypto';
import express from 'express';
import { CommerceError } from './commerce.js';
import { createUser, issueToken, normalizeProfileInput, updateProfile, verifyPassword } from './auth.js';

const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

export function createApiRouter({ db, commerce, auth, verifyToken, simulator, eventBus }) {
  const router = express.Router();
  const requireAuth = auth;

  router.get('/health', (req, res) => {
    res.json({ ok: true, service: 'twiggy-genie', restaurants: db.prepare('SELECT COUNT(*) AS n FROM restaurants').get().n, dishes: db.prepare('SELECT COUNT(*) AS n FROM dishes').get().n });
  });

  // Required evaluation contract: create a fresh user with an exact profile and return a bearer token.
  router.post('/eval/token', (req, res) => {
    const body = req.body || {};
    const email = `eval-${crypto.randomUUID().slice(0, 12)}@twiggy.test`;
    const { user, profile } = createUser(db, {
      email,
      name: `Eval ${profileName(body)}`,
      isEval: true,
      profile: normalizeProfileInput(body, 'Bengaluru'),
    });
    res.status(201).json({ token: issueToken(user), user_id: user.id, profile });
  });

  function profileName(body) {
    return `${body.diet || 'nonveg'} / ${body.city || 'Bengaluru'}`;
  }

  router.post('/auth/signup', (req, res) => {
    const { email, password, name } = req.body || {};
    if (!email || !password) throw new CommerceError('INVALID_INPUT', 'email and password are required');
    if (String(password).length < 6) throw new CommerceError('WEAK_PASSWORD', 'password must be at least 6 characters');
    if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(String(email).trim().toLowerCase())) {
      throw new CommerceError('EMAIL_EXISTS', 'An account with this email already exists', 409);
    }
    const { user, profile } = createUser(db, { email, password, name, profile: req.body || {} });
    res.status(201).json({ token: issueToken(user), user: { id: user.id, email: user.email, name: user.name }, profile });
  });

  router.post('/auth/login', (req, res) => {
    const { email, password } = req.body || {};
    const row = db.prepare('SELECT * FROM users WHERE email = ?').get(String(email || '').trim().toLowerCase());
    if (!row || !verifyPassword(password, row.password_hash)) {
      throw new CommerceError('INVALID_CREDENTIALS', 'Invalid email or password', 401);
    }
    const profile = db.prepare('SELECT * FROM profiles WHERE user_id = ?').get(row.id);
    res.json({
      token: issueToken(row),
      user: { id: row.id, email: row.email, name: row.name },
      profile: { ...profile, allergens: JSON.parse(profile.allergens || '[]') },
    });
  });

  router.get('/auth/me', requireAuth, (req, res) => {
    res.json({ user: req.auth.user, profile: req.auth.profile });
  });

  router.patch('/profile', requireAuth, (req, res) => {
    const profile = updateProfile(db, req.auth.user.id, req.body || {});
    res.json({ profile });
  });

  router.get('/restaurants', requireAuth, (req, res) => {
    res.json({ restaurants: commerce.searchRestaurants(db, req.auth.profile, req.query) });
  });

  router.get('/restaurants/:id', requireAuth, (req, res) => {
    res.json({ restaurant: commerce.getRestaurant(db, req.auth.profile, req.params.id) });
  });

  router.get('/restaurants/:id/menu', requireAuth, (req, res) => {
    res.json(commerce.getMenu(db, req.auth.profile, req.params.id, req.query));
  });

  router.get('/cart', requireAuth, (req, res) => {
    res.json(commerce.getCart(db, req.auth.user.id, req.auth.profile));
  });

  router.post('/cart/items', requireAuth, (req, res) => {
    res.status(201).json(commerce.addToCart(db, req.auth.user.id, req.auth.profile, req.body || {}));
  });

  router.patch('/cart/items/:dishId', requireAuth, (req, res) => {
    res.json(commerce.updateCartItem(db, req.auth.user.id, req.auth.profile, {
      dish_id: req.params.dishId, quantity: req.body?.quantity,
    }));
  });

  router.delete('/cart/items/:dishId', requireAuth, (req, res) => {
    res.json(commerce.updateCartItem(db, req.auth.user.id, req.auth.profile, { dish_id: req.params.dishId, quantity: 0 }));
  });

  router.delete('/cart', requireAuth, (req, res) => {
    res.json(commerce.clearCart(db, req.auth.user.id));
  });

  router.post('/orders/preview', requireAuth, (req, res) => {
    res.json(commerce.previewOrder(db, req.auth.user.id, req.auth.profile, req.body || {}));
  });

  router.post('/orders', requireAuth, (req, res) => {
    const order = commerce.placeOrder(db, req.auth.user.id, req.auth.profile, req.body || {});
    simulator.start(order);
    res.status(201).json(order);
  });

  router.get('/orders', requireAuth, (req, res) => {
    res.json({ orders: commerce.listOrders(db, req.auth.user.id) });
  });

  router.get('/orders/:id', requireAuth, (req, res) => {
    res.json(commerce.trackOrder(db, req.auth.user.id, req.params.id));
  });

  router.get('/orders/:id/events', requireAuth, (req, res) => {
    const order = commerce.trackOrder(db, req.auth.user.id, req.params.id);
    res.json({ order_id: order.id, status: order.status, events: order.events });
  });

  router.post('/orders/:id/cancel', requireAuth, (req, res) => {
    const order = commerce.cancelOrder(db, req.auth.user.id, req.params.id);
    simulator.stop(order.id);
    res.json(order);
  });

  // Server-sent order status push (G3) — EventSource can pass token as query param.
  router.get('/events', (req, res) => {
    const token = req.get('authorization')?.replace(/^Bearer\s+/i, '') || req.query.token;
    const payload = verifyToken(token);
    if (!payload) return res.status(401).json({ error: 'invalid_or_missing_bearer_token' });
    const user = db.prepare('SELECT id, token_version FROM users WHERE id = ?').get(payload.sub);
    if (!user || user.token_version !== payload.tv) return res.status(401).json({ error: 'invalid_or_revoked_token' });
    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.flushHeaders?.();
    res.write(`event: connected\ndata: ${JSON.stringify({ user_id: user.id })}\n\n`);
    const unsubscribe = eventBus.subscribe(user.id, (order) => {
      res.write(`event: order_update\ndata: ${JSON.stringify(order)}\n\n`);
    });
    const heartbeat = setInterval(() => res.write(': ping\n\n'), 20000);
    req.on('close', () => { clearInterval(heartbeat); unsubscribe(); });
  });

  return router;
}

export function errorMiddleware(err, req, res, next) {
  if (res.headersSent) return next(err);
  if (err instanceof CommerceError) return res.status(err.status).json({ error: err.code, message: err.message, ...err.details });
  if (err?.type === 'entity.parse.failed') return res.status(400).json({ error: 'INVALID_JSON', message: 'Invalid JSON body' });
  console.error('[api error]', err);
  res.status(500).json({ error: 'INTERNAL_ERROR', message: err.message });
}
