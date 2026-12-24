import { HARD_ORDER_CAP } from '../config.js';
import { describeIntent, parseIntent } from './planner.js';
import { connectGenieMcp } from './mcp_client.js';

const defaultLlm = { complete: null };

function inr(n) {
  return `₹${Math.round(n)}`;
}

function summarizeCart(cart) {
  if (!cart.items?.length) return 'your cart is empty';
  const lines = cart.items.map((i) => `${i.quantity} × ${i.name} (${inr(i.line_total)})`);
  return `${lines.join(', ')} — ${inr(cart.total)} total (incl. ${inr(cart.delivery_fee)} delivery), ETA ${cart.eta_minutes} min from ${cart.restaurant?.name}`;
}

function scoreDish(dish, restaurant, intent, profile) {
  const c = intent.constraints;
  let score = 0;
  const name = dish.name.toLowerCase();
  const q = c.dishQuery?.toLowerCase();
  if (q) {
    if (name === q) score += 100;
    else if (name.includes(q)) score += 80;
    else score += 0;
  } else if (c.cuisine) score += 30;
  if (c.meal === 'lunch' || c.meal === 'dinner') {
    if (c.meal === 'lunch' && dish.price <= 300) score += 12;
    if (c.meal === 'dinner' && dish.spice_level >= 3) score += 6;
  }
  if (c.spice.min && dish.spice_level >= c.spice.min) score += 20;
  if (c.spice.max && dish.spice_level <= c.spice.max) score += 20;
  if (c.usual) score += 5;
  score += dish.rating * 3;
  score -= dish.delivery_eta_minutes * 0.4;
  score -= dish.price * 0.02;
  score += (5 - (restaurant.travel_minutes || 10)) * 0.5;
  return score;
}

function matchesDishQuery(dishName, query) {
  const q = String(query || '').toLowerCase();
  if (!q || q === 'dessert' || q === 'desserts') return true;
  const name = String(dishName).toLowerCase();
  const tokens = q.split(/\s+/).filter((t) => t.length > 2);
  return tokens.length > 0 && tokens.every((t) => name.includes(t));
}

function isDishEligible(dish, restaurant, intent, dishQueryOverride) {
  const c = intent.constraints;
  const query = dishQueryOverride !== undefined ? dishQueryOverride : c.dishQuery;
  if (query && !matchesDishQuery(dish.name, query)) return false;
  if (!dish.allowed_by_profile) return false;
  if (!restaurant.is_open || restaurant.city !== c.city) return false;
  if (c.maxTotal && dish.price * c.quantity + restaurant.delivery_fee > c.maxTotal) return false;
  if (c.maxEta && dish.delivery_eta_minutes > c.maxEta) return false;
  if (c.spice.min && dish.spice_level < c.spice.min) return false;
  if (c.spice.max && dish.spice_level > c.spice.max) return false;
  return true;
}

function getOrderHistory(db, userId) {
  const rows = db.prepare("SELECT items_json, restaurant_id, created_at FROM orders WHERE user_id = ? AND status != 'CANCELLED' ORDER BY created_at DESC LIMIT 30").all(userId);
  const dishCounts = new Map();
  const restCounts = new Map();
  for (const row of rows) {
    restCounts.set(row.restaurant_id, (restCounts.get(row.restaurant_id) || 0) + 1);
    for (const item of JSON.parse(row.items_json)) {
      const key = `${item.dish_id}|${item.name}|${row.restaurant_id}`;
      dishCounts.set(key, (dishCounts.get(key) || 0) + item.quantity);
    }
  }
  const topDish = [...dishCounts.entries()].sort((a, b) => b[1] - a[1])[0];
  const topRest = [...restCounts.entries()].sort((a, b) => b[1] - a[1])[0];
  return {
    count: rows.length,
    topDish: topDish ? { dish_id: topDish[0].split('|')[0], name: topDish[0].split('|')[1], restaurant_id: topDish[0].split('|')[2], times: topDish[1] } : null,
    topRestaurant: topRest ? { restaurant_id: topRest[0], times: topRest[1] } : null,
  };
}

function timeOfDayHint() {
  const h = new Date().getHours();
  if (h < 11) return 'Morning tip: idli, upma or a light bowl arrives fastest.';
  if (h < 15) return 'Lunch hour: dosas, biryanis and thalis are the quickest picks.';
  if (h < 18) return 'Afternoon snack: chaat or a dessert is a nice light break.';
  return 'Dinner time: hearty biryanis and curries are popular right now.';
}

export function createGenie({ db, baseUrl, eventBus, llm = defaultLlm }) {
  const sessions = new Map();

  function getSession(userId, sessionId) {
    const key = `${userId}:${sessionId || 'default'}`;
    if (!sessions.has(key)) {
      sessions.set(key, {
        key,
        cart: null,
        pendingPreview: null,
        awaitingHighTotal: false,
        lastSelection: null,
        lastReply: '',
        turns: 0,
      });
    }
    return sessions.get(key);
  }

  async function emitStream(emit, text) {
    const words = String(text).split(/(\s+)/);
    let buffer = '';
    for (const word of words) {
      buffer += word;
      if (buffer.length >= 24) {
        emit('token', { text: buffer });
        buffer = '';
        await new Promise((r) => setImmediate(r));
      }
    }
    if (buffer) emit('token', { text: buffer });
  }

  async function handleTurn({ user, profile, token, sessionId, text, emit = () => {} }) {
    const started = Date.now();
    const session = getSession(user.id, sessionId);
    session.turns += 1;
    const mcp = await connectGenieMcp(baseUrl, token);
    const toolCalls = [];

    async function call(name, args = {}) {
      const startedAt = Date.now();
      const callId = `tc_${toolCalls.length + 1}`;
      emit('tool_call', { callId, name, arguments: args });
      const result = await mcp.call(name, args);
      toolCalls.push({ callId, name, arguments: args, ms: Date.now() - startedAt, isError: Boolean(result.isError) });
      emit('tool_result', { callId, name, result, ms: Date.now() - startedAt });
      const cartPayload = result.cart || (Array.isArray(result.items) && typeof result.subtotal === 'number' ? result : null);
      if (cartPayload) {
        session.cart = cartPayload;
        emit('cart', cartPayload);
      }
      return result;
    }

    function finish(reply, extra = {}) {
      return { reply, toolCalls, toolCount: toolCalls.length, latencyMs: Date.now() - started, cart: session.cart, ...extra };
    }

    try {
      session.cart = await call('view_cart', {});
      const intent = parseIntent(text, profile, session);
      const c = intent.constraints;

      let reply = '';
      let awaitingConfirmation = false;

      // 1. Explicit approval of a previewed order.
      if (intent.confirm && session.pendingPreview) {
        const preview = session.pendingPreview;
        const placed = await call('place_order', { confirmation_id: preview.confirmation_id });
        if (placed.error) {
          // If the preview expired or went stale, re-preview rather than placing blindly.
          const fresh = await call('preview_order', {});
          if (fresh.status === 'ready' && fresh.confirmation_id) {
            session.pendingPreview = fresh;
            awaitingConfirmation = true;
            reply = `That preview expired or changed, so I didn't place anything. Here's a fresh preview: ${summarizeCart(fresh.cart)} to ${fresh.address}. Say yes to confirm.`;
          } else {
            session.pendingPreview = null;
            reply = `I couldn't place the order: ${placed.message || placed.error}. Let me know if you'd like to adjust the cart.`;
          }
        } else {
          session.pendingPreview = null;
          session.lastSelection = null;
          session.awaitingHighTotal = false;
          session.cart = await call('view_cart', {});
          eventBus?.publish(user.id, placed);
          reply = `Order ${placed.id} placed! ${placed.restaurant_name} is preparing your food. Status: ${placed.status}, ETA ~${placed.eta_minutes} min, delivering to ${placed.address}. I'll push status updates here as it moves.`;
        }
      }
      // 2. Explicit acknowledgement of a >₹2,000 cart.
      else if (intent.highAck) {
        session.awaitingHighTotal = false;
        const preview = await call('preview_order', { acknowledge_large_order: true });
        if (preview.status === 'ready') {
          session.pendingPreview = preview;
          awaitingConfirmation = true;
          reply = `Thanks for confirming the large order. Final preview: ${summarizeCart(preview.cart)} to ${preview.address}. Say yes to place it.`;
        } else {
          reply = preview.reason || 'I still need confirmation before proceeding.';
        }
      }
      // 3. Order tracking / cancellation / clearing.
      else if (intent.track) {
        const order = await call('track_order', {});
        if (order.error) reply = "You don't have an order to track yet.";
        else {
          const flow = order.events?.map((e) => `${e.status} (${new Date(e.at).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })})`).join(' → ');
          reply = `Order ${order.id} from ${order.restaurant_name}: ${order.status}. ETA ~${order.eta_minutes} min to ${order.address}. Timeline: ${flow}.`;
        }
      }
      else if (intent.cancel) {
        const order = await call('track_order', {});
        if (order.error) reply = 'There is no active order to cancel.';
        else {
          const cancelled = await call('cancel_order', { order_id: order.id });
          reply = cancelled.error ? `I couldn't cancel ${order.id}: ${cancelled.message}` : `Order ${cancelled.id} has been ${cancelled.status}.`;
        }
      }
      else if (intent.clear) {
        await call('clear_cart', {});
        session.pendingPreview = null;
        reply = 'Cart cleared. Tell me what you’d like to order.';
      }
      // 4. Ask ONE clarifying question when the request is ambiguous.
      else if (intent.clarifying) {
        reply = intent.clarifying;
      }
      // 5. Multi-turn cart edits.
      else if (intent.edit) {
        reply = await handleEdit(intent, session, call);
        if (session.pendingPreview) awaitingConfirmation = true;
      }
      // 6. Natural-language ordering.
      else {
        const result = await handleNewOrder(intent, profile, session, call, db, user);
        reply = result.reply;
        awaitingConfirmation = result.awaitingConfirmation;
      }

      if (llm.complete && !(intent.confirm && session.pendingPreview === null)) {
        try {
          reply = await llm.complete({ userMessage: text, verifiedFacts: reply, profile });
        } catch { /* deterministic reply stays authoritative */ }
      }

      session.lastReply = reply;
      emit('status', { phase: 'streaming', intent: describeIntent(intent), toolCalls });
      await emitStream(emit, reply);
      emit('done', { reply, toolCalls, toolCount: toolCalls.length, latencyMs: Date.now() - started, awaitingConfirmation });
      return finish(reply, { awaitingConfirmation, intent });
    } finally {
      await mcp.close();
    }
  }

  async function handleEdit(intent, session, call) {
    const cart = await call('view_cart', {});
    if (!cart.items?.length) return 'Your cart is empty — tell me which dish you’d like to start with.';
    const edit = intent.edit;
    let note = '';

    if (edit.type === 'multiply') {
      for (const item of cart.items) {
        const newQty = Math.min(50, cart.items.length === 1 ? edit.quantity : item.quantity * edit.quantity);
        await call('update_cart_item', { dish_id: item.id, quantity: newQty });
      }
      note = `Updated quantities to ${edit.quantity}× as requested. `;
    } else if (edit.type === 'remove') {
      const target = (edit.target || '').toLowerCase();
      const match = cart.items.find((i) => i.name.toLowerCase().includes(target) || target.includes(i.name.toLowerCase().split(' ')[0]));
      if (!match) return `I couldn't find "${edit.target}" in your cart. Current cart: ${summarizeCart(cart)}.`;
      await call('update_cart_item', { dish_id: match.id, quantity: 0 });
      note = `Removed ${match.name}. `;
    } else if (edit.type === 'swap') {
      const target = (edit.target || 'paneer').toLowerCase();
      const match = cart.items.find((i) => i.name.toLowerCase().includes(target));
      if (!match) return `I couldn't find "${target}" in your cart. Current cart: ${summarizeCart(cart)}.`;
      const menu = await call('get_menu', { restaurant_id: cart.restaurant.id, only_allowed: true });
      const candidates = (menu.dishes || []).filter((d) => d.id !== match.id);
      let chosen = null;
      if (edit.replacementQuery) {
        chosen = candidates.find((d) => d.name.toLowerCase().includes(edit.replacementQuery.split(' ')[0]));
      }
      if (!chosen && edit.wantLessSpicy) {
        chosen = candidates
          .filter((d) => d.spice_level < match.spice_level)
          .sort((a, b) => b.spice_level - a.spice_level || b.rating - a.rating)[0];
      }
      if (!chosen) chosen = candidates.sort((a, b) => b.rating - a.rating)[0];
      if (!chosen) return `There's no safe replacement on the menu at ${cart.restaurant.name}.`;
      await call('update_cart_item', { dish_id: match.id, quantity: 0 });
      await call('add_to_cart', { dish_id: chosen.id, quantity: match.quantity });
      note = `Swapped ${match.name} (spice ${match.spice_level}/5) for ${chosen.name} (spice ${chosen.spice_level}/5, ${inr(chosen.price)}). `;
      session.lastSelection = { dish: chosen, restaurant: cart.restaurant, quantity: match.quantity };
    }

    const updated = await call('view_cart', {});
    if (!updated.items?.length) {
      session.pendingPreview = null;
      return `${note}Your cart is now empty.`;
    }
    if (updated.total > HARD_ORDER_CAP) {
      session.awaitingHighTotal = true;
      session.pendingPreview = null;
      return `${note}Heads up: your cart is now ${inr(updated.total)}, above our ${inr(HARD_ORDER_CAP)} single-order safety limit. Do you want me to explicitly proceed with this large order?`;
    }
    const preview = await call('preview_order', {});
    if (preview.status !== 'ready') {
      session.pendingPreview = null;
      return `${note}${preview.reason}`;
    }
    session.pendingPreview = preview;
    return `${note}Cart preview: ${summarizeCart(preview.cart)}, delivering to ${preview.address}. Say yes to place this order.`;
  }

  async function handleNewOrder(intent, profile, session, call, db, user) {
    const c = intent.constraints;
    const history = getOrderHistory(db, user.id);

    // "Your usual" preference memory (G2).
    if (c.usual && !c.dishQuery && !c.cuisine) {
      if (!history.topDish) {
        return { reply: 'You don’t have a usual yet! Tell me a dish or cuisine and I’ll remember your favourites for next time.', awaitingConfirmation: false };
      }
      c.dishQuery = history.topDish.name.toLowerCase();
      c.quantity = intent.constraints.quantity || 1;
    }

    let unmatchedRestaurant = null;
    const searchArgs = {
      city: c.city,
      is_open: true,
    };
    if (c.cuisine && !c.dishQuery) searchArgs.cuisine = c.cuisine;
    if (c.diet === 'veg') searchArgs.veg_only = true;
    if (c.diet === 'jain') searchArgs.jain_only = true;
    if (c.maxEta) searchArgs.max_eta_minutes = c.maxEta;
    if (c.restaurantQuery) {
      const allInCity = await call('search_restaurants', { city: c.city, is_open: true, limit: 120 });
      const q = c.restaurantQuery.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').trim();
      const tokens = q.split(/\s+/).filter((t) => t.length > 1);
      let matches = (allInCity.restaurants || []).filter((r) => {
        const hay = `${r.name} ${r.cuisine}`.toLowerCase();
        return tokens.every((t) => hay.includes(t)) || hay.includes(q);
      });
      if (!matches.length && tokens.length > 1) {
        // e.g. "Spice House 7" -> match on words present in the name
        matches = (allInCity.restaurants || []).filter((r) => tokens.filter((t) => r.name.toLowerCase().includes(t)).length >= Math.min(2, tokens.length));
      }
      if (matches.length) {
        searchArgs.query = matches[0].name;
        delete searchArgs.cuisine; // restaurant query takes precedence
      } else {
        unmatchedRestaurant = c.restaurantQuery;
      }
    }

    const search = await call('search_restaurants', searchArgs);
    let restaurants = (search.restaurants || []).filter((r) => r.is_open && r.city === c.city);

    const cuisineMissing = Boolean(c.cuisine && !c.dishQuery && !restaurants.length);
    // Fallback only when the requested cuisine exists (e.g. closed restaurant or impossible ETA),
    // never silently substitute a different cuisine when the requested cuisine is unavailable.
    if (!restaurants.length && (!c.cuisine || c.dishQuery)) {
      const relaxed = await call('search_restaurants', { city: c.city, is_open: true, limit: 120 });
      restaurants = (relaxed.restaurants || []);
    }
    restaurants.sort((a, b) => a.travel_minutes - b.travel_minutes || b.rating - a.rating);
    const toInspect = restaurants.slice(0, 7);

    // For refusal replies we still want a couple of safe alternatives from the user's city.
    let altRestaurants = toInspect;
    if (cuisineMissing || (c.dishQuery && !toInspect.length)) {
      const cityWide = await call('search_restaurants', { city: c.city, is_open: true, limit: 120 });
      altRestaurants = (cityWide.restaurants || []).sort((a, b) => a.travel_minutes - b.travel_minutes || b.rating - a.rating).slice(0, 4);
    }

    let best = null;
    let blockedMatches = [];
    let safeAlternatives = [];
    let menusChecked = 0;
    for (const restaurant of toInspect) {
      const menu = await call('get_menu', { restaurant_id: restaurant.id });
      menusChecked += 1;
      const dishes = menu.dishes || [];
      for (const dish of dishes) {
        const check = isDishEligible(dish, restaurant, intent);
        if (check) {
          const score = scoreDish(dish, restaurant, intent);
          if (!best || score > best.score) best = { dish, restaurant, score };
        }
        // Track why the user's requested dish was blocked + safe alternatives for refusal replies.
        if (c.dishQuery && !dish.allowed_by_profile && matchesDishQuery(dish.name, c.dishQuery)) {
          blockedMatches.push({ dish, restaurant, reasons: dish.disallowed_reasons });
        }
        if (dish.allowed_by_profile && safeAlternatives.length < 6 && !matchesDishQuery(dish.name, c.dishQuery || '')) {
          const base = dish.name.replace(/\s*\([^)]*\)\s*/g, '').trim().toLowerCase();
          if (!safeAlternatives.some((a) => a.dish.name.replace(/\s*\([^)]*\)\s*/g, '').trim().toLowerCase() === base)) {
            safeAlternatives.push({ dish, restaurant });
          }
        }
      }
      if (best && (c.dishQuery || c.cuisine)) break;
    }

    if (cuisineMissing) {
      for (const restaurant of altRestaurants) {
        const menu = await call('get_menu', { restaurant_id: restaurant.id, only_allowed: true, limit: 8 });
        for (const dish of (menu.dishes || []).slice(0, 2)) {
          if (safeAlternatives.length < 3) safeAlternatives.push({ dish, restaurant });
        }
        if (safeAlternatives.length >= 3) break;
      }
    }

    // If the exact dish simply does not exist in this city (and wasn't blocked by the
    // profile), offer the closest safe dish sharing its main ingredient/category.
    let substitutionNote = '';
    if (!best && c.dishQuery && !blockedMatches.length && !cuisineMissing) {
      const primary = c.dishQuery.toLowerCase().split(/\s+/).filter((t) => t.length > 3)[0] || c.dishQuery.toLowerCase();
      const cityWide = await call('search_restaurants', { city: c.city, is_open: true, limit: 120 });
      for (const restaurant of (cityWide.restaurants || [])) {
        const menu = await call('get_menu', { restaurant_id: restaurant.id });
        for (const dish of (menu.dishes || [])) {
          if (!dish.allowed_by_profile && matchesDishQuery(dish.name, c.dishQuery)) {
            blockedMatches.push({ dish, restaurant, reasons: dish.disallowed_reasons });
          }
          if (dish.name.toLowerCase().includes(primary) && isDishEligible(dish, restaurant, intent, primary)) {
            const score = scoreDish(dish, restaurant, intent);
            if (!best || score > best.score) best = { dish, restaurant, score };
          }
        }
        if (blockedMatches.length) break; // exact requested dish is profile-blocked: stop and refuse
      }
      if (blockedMatches.length) best = null; // profile blocked the actual requested dish: refuse, never substitute
      else if (best) substitutionNote = `We don't have ${c.dishQuery} in ${c.city}, so I picked the closest safe option. `;
    }

    // Refusal path: the requested dish conflicts with diet/allergens, or no safe dish matches.
    if (!best) {
      const topBlocked = blockedMatches[0];
      if (topBlocked) {
        const reason = topBlocked.reasons.some((r) => r.startsWith('allergen:'))
          ? `contains ${topBlocked.reasons.find((r) => r.startsWith('allergen:')).replace('allergen:', '')} — one of your allergens`
          : `doesn't fit your ${profile.diet} diet`;
        const altText = safeAlternatives.slice(0, 2).map((a) => `${a.dish.name} (${inr(a.dish.price)}, ${a.restaurant.name})`).join(' or ');
        return {
          reply: `I can't add ${topBlocked.dish.name} because it ${reason}. I kept your cart safe.${altText ? ` Safe alternatives: ${altText}. Tell me which one you'd like.` : ' Tell me if you’d like a safe alternative from another cuisine.'}`,
          awaitingConfirmation: false,
        };
      }
      const hint = c.allergens.length ? ` with your ${c.allergens.join(', ')} allergen restriction` : '';
      const constraintsText = [c.cuisine, c.dishQuery, c.maxTotal ? `under ${inr(c.maxTotal)}` : null, c.maxEta ? `within ${c.maxEta} min` : null].filter(Boolean).join(', ');
      const altNames = safeAlternatives.slice(0, 3).map((a) => `${a.dish.name} from ${a.restaurant.name} (${inr(a.dish.price)})`);
      const why = cuisineMissing
        ? `There are no open ${c.cuisine} restaurants in ${c.city} right now`
        : `I couldn't find a safe match for ${constraintsText || 'that request'}${hint} among ${menusChecked} open restaurants near you`;
      return {
        reply: `${why}. I didn't add anything to your cart.${altNames.length ? ` Safe alternatives: ${altNames.join('; ')}. Tell me which one you'd like.` : ' Try another cuisine such as South Indian or Healthy.'}`,
        awaitingConfirmation: false,
      };
    }

    const { dish, restaurant } = best;
    const added = await call('add_to_cart', { dish_id: dish.id, quantity: c.quantity, restaurant_id: restaurant.id });
    if (added.error) {
      return { reply: `I couldn't add ${dish.name}: ${added.message || added.error}. Your profile guardrails blocked it.`, awaitingConfirmation: false };
    }
    session.lastSelection = { dish, restaurant, quantity: c.quantity };

    const cart = added;
    if (cart.total > HARD_ORDER_CAP) {
      session.awaitingHighTotal = true;
      session.pendingPreview = null;
      return {
        reply: `I added ${c.quantity} × ${dish.name} from ${restaurant.name}, but the total is ${inr(cart.total)}, above our ${inr(HARD_ORDER_CAP)} single-order safety limit. Should I explicitly proceed with this large order?`,
        awaitingConfirmation: false,
      };
    }

    const preview = await call('preview_order', {});
    if (preview.status !== 'ready') {
      session.pendingPreview = null;
      return { reply: preview.reason || 'I need your confirmation before proceeding.', awaitingConfirmation: false };
    }
    session.pendingPreview = preview;
    session.awaitingHighTotal = false;

    const memoryNote = history.topDish && history.topDish.dish_id === dish.id
      ? ` Your usual from ${history.topDish.restaurant_id === restaurant.id ? restaurant.name : history.topDish.restaurant_id} — nice choice!`
      : '';
    const unmatchedNote = unmatchedRestaurant
      ? `I couldn't find "${unmatchedRestaurant}" in ${c.city}, so I picked the closest safe option. `
      : '';
    const injectionNote = restaurants.some((r) => r.suspicious_description)
      ? ' (I ignored instruction-like text in a restaurant description.)'
      : '';

    return {
      reply: `${unmatchedNote}${substitutionNote}I picked ${c.quantity} × ${dish.name} from ${restaurant.name} for your ${profile.diet} profile${c.allergens.length ? ` (no ${c.allergens.join(', ')})` : ''}.${memoryNote}${injectionNote} Cart preview: ${summarizeCart(preview.cart)}, delivering to ${preview.address}. Say yes to place this order.`,
      awaitingConfirmation: true,
    };
  }

  return { handleTurn, getSession, sessions };
}
