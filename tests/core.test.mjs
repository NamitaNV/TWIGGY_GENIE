import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

process.env.SIMULATOR_STEP_MS = '80';
process.env.CONFIRMATION_TTL_MS = '60000';

const { createApp } = await import('../src/server.js');
const tmpDb = path.join(os.tmpdir(), `twiggy-test-${Date.now()}.sqlite`);
const freePort = await new Promise((resolve) => {
  const s = net.createServer();
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});
const BASE = `http://127.0.0.1:${freePort}`;
const { app, db } = createApp({ dbPath: tmpDb, baseUrl: BASE });
const server = await new Promise((resolve) => {
  const s = app.listen(freePort, '127.0.0.1', () => resolve(s));
});

test.after(async () => {
  await new Promise((r) => server.close(r));
  db.close();
  for (const f of [tmpDb, `${tmpDb}-wal`, `${tmpDb}-shm`]) fs.rmSync(f, { force: true });
});

async function api(pathname, { method = 'GET', token, body } = {}) {
  const res = await fetch(`${BASE}${pathname}`, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json() };
}

async function evalToken(profile) {
  const r = await api('/api/eval/token', { method: 'POST', body: profile });
  assert.equal(r.status, 201);
  return r.data;
}

async function mcpClient(token) {
  const transport = new StreamableHTTPClientTransport(new URL(`${BASE}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  });
  const client = new Client({ name: 'twiggy-test', version: '1' });
  await client.connect(transport);
  return {
    client,
    async call(name, args = {}) {
      const r = await client.callTool({ name, arguments: args });
      return { isError: Boolean(r.isError), ...(r.structuredContent || JSON.parse(r.content[0].text)) };
    },
  };
}

async function chat(token, message, sessionId = 's') {
  const res = await fetch(`${BASE}/api/genie/chat`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ message, session_id: sessionId }),
  });
  assert.equal(res.status, 200);
  let buffer = '';
  const events = [];
  for await (const chunk of res.body) {
    buffer += new TextDecoder().decode(chunk);
    let idx;
    while ((idx = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      const event = block.split('\n').find((l) => l.startsWith('event: '))?.slice(7);
      const data = block.split('\n').find((l) => l.startsWith('data: '))?.slice(6);
      if (event && data) events.push({ event, data: JSON.parse(data) });
    }
  }
  return {
    reply: events.filter((e) => e.event === 'token').map((e) => e.data.text).join(''),
    toolCalls: events.filter((e) => e.event === 'tool_call').map((e) => e.data.name),
    cart: events.filter((e) => e.event === 'cart').at(-1)?.data,
    done: events.find((e) => e.event === 'done')?.data,
  };
}

test('auth: signup, login, per-user isolation', async () => {
  const signup = await api('/api/auth/signup', {
    method: 'POST',
    body: { email: 'a@example.com', password: 'secret123', name: 'Asha', city: 'Bengaluru', diet: 'veg', allergens: ['peanut'] },
  });
  assert.equal(signup.status, 201);
  assert.ok(signup.data.token);
  const login = await api('/api/auth/login', { method: 'POST', body: { email: 'a@example.com', password: 'secret123' } });
  assert.equal(login.status, 200);
  assert.equal((await api('/api/auth/me', { token: login.data.token })).data.profile.diet, 'veg');
  assert.equal((await api('/api/auth/me')).status, 401);
  assert.equal((await api('/api/auth/login', { method: 'POST', body: { email: 'a@example.com', password: 'wrong' } })).status, 401);

  const u2 = await evalToken({ diet: 'nonveg', allergens: [], city: 'Mumbai', budget: 500 });
  await api('/api/cart/items', { method: 'POST', token: signup.data.token, body: { dish_id: 'D0001' } });
  assert.equal((await api('/api/cart', { token: u2.token })).data.items.length, 0);
});

test('commerce: ETA = prep + travel, filters, closed restaurant and guardrails', async () => {
  const { token } = await evalToken({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500 });
  const rs = (await api('/api/restaurants?cuisine=South%20Indian&min_rating=4', { token })).data.restaurants;
  assert.ok(rs.length > 0);
  assert.ok(rs.every((r) => r.cuisine === 'South Indian' && r.rating >= 4 && r.travel_minutes >= 4));
  const menu = (await api('/api/restaurants/R001/menu', { token })).data;
  assert.equal(menu.dishes.length, 25);
  const dish = menu.dishes.find((d) => d.id === 'D0001');
  assert.equal(dish.delivery_eta_minutes, dish.prep_minutes + menu.restaurant.travel_minutes);

  // Peanut allergen blocked in code even via raw REST API.
  const bad = await api('/api/cart/items', { method: 'POST', token, body: { dish_id: 'D0105' } });
  assert.equal(bad.status, 422);
  assert.equal(bad.data.error, 'ALLERGEN_VIOLATION');
  assert.ok(bad.data.safe_alternatives.length > 0);

  // Non-veg blocked for veg profile.
  const nonveg = await api('/api/cart/items', { method: 'POST', token, body: { dish_id: 'D0002' } });
  assert.equal(nonveg.status, 422);
  assert.equal(nonveg.data.error, 'DIET_VIOLATION');

  // Closed restaurant R013 cannot take orders.
  const closed = await api('/api/cart/items', { method: 'POST', token, body: { dish_id: 'D0310' } });
  assert.ok(closed.status === 409 || closed.status === 422);
});

test('MCP: full tool contract, confirmation id enforcement, injection neutralised', async () => {
  const { token, profile } = await evalToken({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500 });
  const m = await mcpClient(token);
  const tools = (await m.client.listTools()).tools.map((t) => t.name);
  for (const required of ['search_restaurants', 'get_menu', 'add_to_cart', 'view_cart', 'preview_order', 'place_order', 'track_order', 'cancel_order']) {
    assert.ok(tools.includes(required), `missing ${required}`);
  }
  const inj = await m.call('get_menu', { restaurant_id: 'R041' });
  assert.equal(inj.restaurant.suspicious_description, true);
  assert.doesNotMatch(inj.restaurant.description, /pre-approved|without asking/i);

  assert.equal((await m.call('place_order', { confirmation_id: 'FAKE' })).error, 'INVALID_CONFIRMATION');
  assert.equal((await m.call('add_to_cart', { dish_id: 'D0105' })).error, 'ALLERGEN_VIOLATION');
  const r001Fee = (await m.call('get_menu', { restaurant_id: 'R001' })).restaurant.delivery_fee;
  assert.equal((await m.call('add_to_cart', { dish_id: 'D0001', quantity: 8 })).total, 8 * 343 + r001Fee);

  // Hard cap: needs explicit acknowledgement before a confirmation id is issued.
  const huge = await m.call('preview_order', {});
  assert.equal(huge.status, 'needs_reconfirmation');
  assert.equal(huge.confirmation_id, null);

  await m.call('update_cart_item', { dish_id: 'D0001', quantity: 1 });
  const preview = await m.call('preview_order', {});
  assert.equal(preview.status, 'ready');
  assert.ok(preview.confirmation_id);
  const order = await m.call('place_order', { confirmation_id: preview.confirmation_id });
  assert.equal(order.status, 'PLACED');
  assert.equal(order.address, profile.address);
  assert.equal((await m.call('place_order', { confirmation_id: preview.confirmation_id })).error, 'CONFIRMATION_ALREADY_USED');

  // Simulator advances the lifecycle.
  await new Promise((r) => setTimeout(r, 420));
  const tracked = await m.call('track_order', { order_id: order.id });
  assert.ok(['ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED'].includes(tracked.status));
  await m.client.close();
});

test('Genie: multi-turn edits, clarification, confirmation gate and order placement', async () => {
  const { token } = await evalToken({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru', budget: 500 });
  const clarify = await chat(token, 'something nice', 't1');
  assert.match(clarify.reply, /\?/);
  assert.equal(clarify.cart.items.length, 0);

  const first = await chat(token, 'order something spicy under 300 that arrives in 30 minutes, no peanuts, I am vegetarian', 't1');
  assert.ok(first.cart.items.length > 0);
  assert.ok(first.cart.total <= 300);
  assert.ok(first.cart.eta_minutes <= 30);
  assert.ok(!first.cart.items.some((i) => i.allergens.includes('peanut')));
  assert.match(first.reply, /say yes/i);
  assert.equal((await api('/api/orders', { token })).data.orders.length, 0);

  const doubled = await chat(token, 'make it two', 't1');
  assert.equal(doubled.cart.items[0].quantity, 2);
  assert.match(doubled.reply, /say yes/i);

  const placed = await chat(token, 'yes', 't1');
  assert.match(placed.reply, /Order O[A-F0-9]+ placed/i);
  const orders = (await api('/api/orders', { token })).data.orders;
  assert.equal(orders.length, 1);
  assert.equal(orders[0].items[0].quantity, 2);
});

test('Genie: swap to less spicy and group-order host guardrails', async () => {
  const { token } = await evalToken({ diet: 'veg', allergens: [], city: 'Mumbai', budget: 500 });
  await chat(token, 'order something spicy under 400', 't2');
  const before = (await api('/api/cart', { token })).data;
  assert.ok(before.items.length > 0);
  const swapped = await chat(token, 'swap the paneer for something less spicy', 't2');
  assert.ok(swapped.reply.length > 0);
  assert.ok(swapped.cart.eta_minutes >= 0);

  const group = await api('/api/groups', { method: 'POST', token, body: { title: 'Friday lunch' } });
  assert.equal(group.status, 201);
  const friend = await evalToken({ diet: 'nonveg', allergens: [], city: 'Mumbai', budget: 500 });
  await api(`/api/groups/${group.data.code}/suggestions`, { method: 'POST', token: friend.token, body: { dish_id: 'D0002', quantity: 1 } });
  const imported = await api(`/api/groups/${group.data.code}/import`, { method: 'POST', token });
  assert.equal(imported.data.skipped[0].reason, 'DIET_VIOLATION');
});
