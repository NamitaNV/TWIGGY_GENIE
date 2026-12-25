import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import express from 'express';
import { PORT, PUBLIC_BASE_URL, ROOT } from './config.js';
import { createDb } from './db.js';
import { createAuthMiddleware, verifyToken } from './auth.js';
import * as commerce from './commerce.js';
import { createMcpRouter } from './mcp.js';
import { createApiRouter, errorMiddleware } from './routes.js';
import { createGenie } from './agent/genie.js';
import { createOptionalLlm } from './agent/llm.js';

export function createEventBus() {
  const listeners = new Map();
  return {
    subscribe(userId, fn) {
      if (!listeners.has(userId)) listeners.set(userId, new Set());
      listeners.get(userId).add(fn);
      return () => listeners.get(userId)?.delete(fn);
    },
    publish(userId, order) {
      for (const fn of listeners.get(userId) || []) {
        try { fn(order); } catch (err) { console.error('[eventBus]', err.message); }
      }
    },
  };
}

export function createApp({ dbPath, baseUrl = PUBLIC_BASE_URL } = {}) {
  const db = createDb(dbPath);
  const eventBus = createEventBus();
  const simulator = commerce.createOrderSimulator(db, (order) => eventBus.publish(order.user_id, order));
  simulator.resumePending();

  const requireAuth = createAuthMiddleware(db);
  const app = express();
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    const origin = process.env.CORS_ORIGIN || '*';
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PATCH,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Accept');
    if (origin !== '*') res.setHeader('Vary', 'Origin');
    if (req.method === 'OPTIONS') return res.status(204).end();
    next();
  });
  app.use(express.json({ limit: '2mb' }));

  app.use('/api', createApiRouter({ db, commerce, auth: requireAuth, verifyToken, simulator, eventBus }));
  app.use('/mcp', createMcpRouter({ db, commerce, auth: requireAuth, simulator }));

  const genie = createGenie({ db, baseUrl, eventBus, llm: createOptionalLlm() });

  function sseWrite(res, event, data) {
    if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }

  app.post('/api/genie/chat', requireAuth, async (req, res) => {
    const text = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
    const sessionId = String(req.body?.session_id || 'default').slice(0, 80);
    if (!text) return res.status(400).json({ error: 'MISSING_MESSAGE' });

    res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
    res.flushHeaders?.();
    const unsubscribe = eventBus.subscribe(req.auth.user.id, (order) => sseWrite(res, 'order_update', order));
    try {
      const result = await genie.handleTurn({
        user: req.auth.user,
        profile: req.auth.profile,
        token: req.auth.token,
        sessionId,
        text,
        emit: (event, data) => sseWrite(res, event, data),
      });
      if (!res.writableEnded) res.end();
      return result;
    } catch (err) {
      console.error('[genie]', err);
      sseWrite(res, 'error', { error: 'AGENT_ERROR', message: err.message });
      if (!res.writableEnded) res.end();
    } finally {
      unsubscribe();
    }
  });

  app.get('/api/genie/memory', requireAuth, (req, res) => {
    const orders = commerce.listOrders(db, req.auth.user.id);
    const dishes = new Map();
    const restaurants = new Map();
    for (const o of orders) {
      if (o.status === 'CANCELLED') continue;
      restaurants.set(o.restaurant_name, (restaurants.get(o.restaurant_name) || 0) + 1);
      for (const i of o.items) dishes.set(i.name, (dishes.get(i.name) || 0) + i.quantity);
    }
    const topDishes = [...dishes.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([name, count]) => ({ name, count }));
    const topRestaurants = [...restaurants.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([name, count]) => ({ name, count }));
    res.json({ order_count: orders.length, top_dishes: topDishes, top_restaurants: topRestaurants });
  });

  // Bonus G2/group orders: share a link where friends suggest dishes; guardrails are applied
  // to the host's own cart when importing, preserving per-user cart ownership (M1).
  app.post('/api/groups', requireAuth, (req, res) => {
    const code = crypto.randomBytes(4).toString('hex').toUpperCase();
    const title = String(req.body?.title || `Order from ${req.auth.user.name}`).slice(0, 120);
    db.prepare('INSERT INTO group_orders (code, host_user_id, title, suggestions_json, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(code, req.auth.user.id, title, '[]', new Date().toISOString());
    res.status(201).json({ code, url: `/group/${code}`, title });
  });

  function loadGroup(code) {
    const row = db.prepare('SELECT * FROM group_orders WHERE code = ?').get(code);
    if (!row) return null;
    const host = db.prepare('SELECT name FROM users WHERE id = ?').get(row.host_user_id);
    return { ...row, host_name: host?.name || 'Host', suggestions: JSON.parse(row.suggestions_json || '[]') };
  }

  app.get('/api/groups/:code', requireAuth, (req, res) => {
    const group = loadGroup(req.params.code);
    if (!group) return res.status(404).json({ error: 'GROUP_NOT_FOUND' });
    res.json({ code: group.code, title: group.title, host_name: group.host_name, suggestions: group.suggestions, is_host: group.host_user_id === req.auth.user.id });
  });

  app.post('/api/groups/:code/suggestions', requireAuth, (req, res) => {
    const group = loadGroup(req.params.code);
    if (!group) return res.status(404).json({ error: 'GROUP_NOT_FOUND' });
    const dish = db.prepare('SELECT * FROM dishes WHERE id = ?').get(req.body?.dish_id);
    if (!dish) return res.status(404).json({ error: 'DISH_NOT_FOUND' });
    const suggestions = [...group.suggestions, {
      dish_id: dish.id, name: dish.name, price: dish.price, quantity: Math.max(1, Math.min(20, Number(req.body?.quantity) || 1)),
      from: req.auth.user.name, note: String(req.body?.note || '').slice(0, 160), at: new Date().toISOString(),
    }];
    db.prepare('UPDATE group_orders SET suggestions_json = ? WHERE code = ?').run(JSON.stringify(suggestions), req.params.code);
    res.status(201).json({ suggestions });
  });

  app.post('/api/groups/:code/import', requireAuth, (req, res) => {
    const group = loadGroup(req.params.code);
    if (!group) return res.status(404).json({ error: 'GROUP_NOT_FOUND' });
    if (group.host_user_id !== req.auth.user.id) return res.status(403).json({ error: 'HOST_ONLY' });
    const added = [];
    const skipped = [];
    for (const s of group.suggestions) {
      try {
        commerce.addToCart(db, req.auth.user.id, req.auth.profile, { dish_id: s.dish_id, quantity: s.quantity });
        added.push(s.dish_id);
      } catch (err) {
        skipped.push({ dish_id: s.dish_id, reason: err.code, message: err.message });
      }
    }
    res.json({ added, skipped, cart: commerce.getCart(db, req.auth.user.id, req.auth.profile) });
  });

  // Static Genie web app (built Vite bundle or fallback static files).
  const webDist = path.join(ROOT, 'web', 'dist');
  if (fs.existsSync(webDist)) app.use(express.static(webDist));
  app.get('/', (req, res) => {
    if (fs.existsSync(path.join(webDist, 'index.html'))) return res.sendFile(path.join(webDist, 'index.html'));
    res.type('html').send('<h1>Twiggy Genie</h1><p>Web app not built yet. Run <code>npm run build:web</code>.</p>');
  });
  app.get('/group/:code', (req, res) => {
    if (fs.existsSync(path.join(webDist, 'index.html'))) return res.sendFile(path.join(webDist, 'index.html'));
    res.status(404).send('Web app not built');
  });

  app.use(errorMiddleware);
  return { app, db, genie, eventBus, simulator };
}

// Start HTTP server when run directly.
const isMain = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isMain) {
  const { app } = createApp();
  app.listen(PORT, () => {
    console.log(`Twiggy Genie listening on http://localhost:${PORT}`);
    console.log(`  API:   http://localhost:${PORT}/api/health`);
    console.log(`  MCP:   http://localhost:${PORT}/mcp`);
    console.log(`  Genie: http://localhost:${PORT}/`);
  });
}
