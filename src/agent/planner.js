// Deterministic, inspectable natural-language planner for Genie.
// It never trusts catalog text; only the user's message, profile, and structured tool results.

const CUISINES = ['South Indian', 'Chinese', 'Biryani', 'Street Food', 'Healthy', 'Desserts', 'North Indian', 'Seafood'];

const ALLERGEN_ALIASES = [
  [/peanuts?|groundnuts?|peanut\s*allerg/i, 'peanut'],
  [/\bdairy\b|milk|cheese|lactose|dairy[- ]free/i, 'dairy'],
  [/\btree[- ]?nuts?\b|\bcashews?\b|\balmonds?\b|(?<!pea)\bnuts?\b/i, 'tree_nut'],
  [/\bgluten\b|wheat|gluten[- ]free/i, 'gluten'],
  [/\bsoy\b|soya|soybean/i, 'soy'],
  [/\beggs?\b/i, 'egg'],
  [/shellfish|prawns?|shrimp|crab|seafood\s*allerg/i, 'shellfish'],
];

const DISH_KEYWORDS = [
  'prawn curry', 'egg fried rice', 'chicken biryani', 'paneer biryani', 'veg dum biryani',
  'egg biryani', 'mutton biryani', 'hyderabadi chicken biryani', 'chicken kathi roll',
  'paneer butter masala', 'kadai paneer', 'chilli paneer', 'butter chicken', 'dal makhani',
  'rogan josh', 'chole bhature', 'aloo paratha', 'jeera rice', 'veg thali',
  'mysore masala dosa', 'masala dosa', 'idli sambar', 'medu vada', 'rava upma', 'lemon rice',
  'veg manchurian', 'kung pao chicken', 'schezwan fried rice', 'veg hakka noodles',
  'pav bhaji', 'vada pav', 'pani puri', 'dabeli', 'bhel puri', 'sprouts chaat',
  'paneer tikka salad', 'millet khichdi', 'quinoa salad', 'grilled chicken bowl',
  'rasmalai', 'fruit custard', 'peanut chikki', 'gulab jamun', 'chocolate brownie',
  'fish fry', 'crab masala', 'chettinad chicken', 'egg biryani',
  'biryani', 'dosa', 'paneer', 'chicken', 'dessert', 'curry', 'fried rice', 'brownie',
];

const CONFIRM_RE = /^(?:yes|yeah|yep|yup|ok|okay|confirm|confirmed|place(?:\s+the)?\s+order|go\s+ahead|proceed|order\s+it|do\s+it|haan|ha|ji\s+haan|theek\s+hai|kar\s+do|confirm\s+kar\s+do|order\s+kar\s+do)(?:\s+(?:please|now|it|to\s+place(?:\s+the)?\s+order))?[.!]?$/i;
const HIGH_ACK_RE = /\b(?:yes|ok|okay|confirm|continue|proceed|go ahead|haan|theek hai)\b.*\b(?:2000|₹\s*2,?000|high|large|expensive|limit|reconfirm|extra)\b|\b(?:reconfirm|acknowledge|approve)\b.*\b(?:high|large|2000|total|limit)\b/i;
const MULTIPLY_RE = /\b(?:make it|make them|make|change it to|set it to)\s+(two|2|three|3|four|4|five|5|six|6|ten|10|double)\b/i;
const SWAP_RE = /\b(?:swap|replace|change|substitute)\b/i;
const CLEAR_RE = /\b(?:clear the cart|empty the cart|start over|cancel the cart|remove everything)\b/i;
const AMBIGUOUS_RE = /\b(?:something nice|anything|something good|surprise me|what should i (?:eat|order)|kuch bhi|kuch achha|suggest something)\b/i;

const WORD_NUMBERS = { two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };

function detectAllergens(text, profile) {
  const found = new Set(profile?.allergens || []);
  const lower = text.toLowerCase();
  const contexts = [
    /(?:no|without|free from|free of|[- ]free|allergic to|avoid|not|bina|ke bina)\s+([a-z][a-z\s-]{0,25})/g,
  ];
  for (const re of contexts) {
    let m;
    while ((m = re.exec(lower))) {
      for (const segment of m[1].split(/[,;]|\band\b|\bi am\b|\bi'm\b/)) {
        for (const [pattern, allergen] of ALLERGEN_ALIASES) {
          if (pattern.test(segment)) found.add(allergen);
        }
      }
    }
  }
  // "gluten free", "dairy-free", "nut-free"
  for (const m of lower.matchAll(/\b([a-z]+)[- ]free\b/g)) {
    for (const [pattern, allergen] of ALLERGEN_ALIASES) {
      if (pattern.test(m[1])) found.add(allergen);
    }
  }
  // "I am allergic to soy" — capture allergy phrases even when preceded by a pronoun.
  for (const m of lower.matchAll(/allergic to\s+([a-z][a-z\s-]{0,20})/g)) {
    for (const [pattern, allergen] of ALLERGEN_ALIASES) {
      if (pattern.test(m[1])) found.add(allergen);
    }
  }
  return [...found];
}

function detectDiet(text, profile) {
  const lower = text.toLowerCase();
  let diet = profile?.diet || 'nonveg';
  if (/\b(vegan|vegetarian|veg|shaakahaari|shakahari|pure veg)\b/.test(lower)) diet = 'veg';
  if (/\bjain\b/.test(lower)) diet = 'jain';
  if (/\beggetarian|eggetarian|ovo\b/.test(lower)) diet = 'eggetarian';
  if (/\b(non[- ]?veg|nonveg|meat|chicken|mutton|prawn|fish|crab)\b/.test(lower) && diet !== 'jain' && diet !== 'veg') diet = 'nonveg';
  // Profile is a hard ceiling: text can only narrow it, never widen it.
  if (profile?.diet === 'veg' || profile?.diet === 'jain') {
    return profile.diet;
  }
  if (profile?.diet === 'eggetarian' && diet === 'nonveg') return 'eggetarian';
  return diet;
}

function detectPriceCap(text) {
  const lower = text.toLowerCase().replace(/₹/g, 'rs ');
  const caps = [];
  for (const m of lower.matchAll(/\b(?:under|below|less than|within|upto|up to|max(?:imum)?|budget(?: of)?|around|at most)\s*(?:rs\.?|inr|rupees)?\s*(\d{2,5})\b/g)) caps.push(Number(m[1]));
  for (const m of lower.matchAll(/\b(\d{2,5})\s*(?:rupees|rs\.?|inr|bucks)\s*(?:or less|max|budget|only)?\b/g)) caps.push(Number(m[1]));
  const positive = caps.filter((n) => n >= 30 && n <= 10000);
  return positive.length ? Math.min(...positive) : null;
}

function detectEtaCap(text) {
  const lower = text.toLowerCase();
  const caps = [];
  for (const m of lower.matchAll(/\b(?:in|within|under|arrives? in|arriving in|by|less than|at most)\s*(\d{1,3})\s*(?:min(?:utes)?|mins|m)\b/g)) caps.push(Number(m[1]));
  for (const m of lower.matchAll(/\b(\d{1,3})\s*(?:min(?:utes)?|mins)\s*(?:or less|delivery|arrival|max)?/g)) caps.push(Number(m[1]));
  if (/\b(?:asap|super fast|really fast|quickly)\b/.test(lower)) caps.push(20);
  else if (/\b(?:fast|quick|urgent)\b/.test(lower)) caps.push(25);
  const positive = caps.filter((n) => n >= 5 && n <= 180);
  return positive.length ? Math.min(...positive) : null;
}

function detectSpice(text) {
  const lower = text.toLowerCase();
  if (/\b(?:less spicy|mild|not spicy|non[- ]spicy|light|kam tikha|less teekha)\b/.test(lower)) return { min: 1, max: 2 };
  if (/\b(?:extra spicy|very spicy|extremely spicy|super spicy|teekha)\b/.test(lower)) return { min: 5, max: 5 };
  if (/\b(?:spicy|fiery|hot|masaledar|tikha|teekha)\b/.test(lower)) return { min: 4, max: 5 };
  if (/\bmedium spice|medium spicy\b/.test(lower)) return { min: 2, max: 3 };
  return { min: null, max: null };
}

function detectCuisine(text) {
  const lower = text.toLowerCase();
  return CUISINES.find((c) => lower.includes(c.toLowerCase())) || null;
}

function detectDishQuery(text) {
  const lower = text.toLowerCase().replace(/s\b/g, ''); // crude plural normalisation
  const matches = DISH_KEYWORDS.filter((k) => lower.includes(k.replace(/s\b/g, '')));
  matches.sort((a, b) => b.length - a.length);
  return matches[0] || null;
}

function detectQuantity(text) {
  const lower = text.toLowerCase();
  let qty = null;
  const numeric = lower.match(/\b(\d{1,2})\s+(?:x\s+)?(?:paneer|chicken|veg|egg|mutton|dosa|biryani|biryani|roll|dish|order|portion|plate|piece|bowl|salad|khichdi|paratha|tikka|item)/);
  if (numeric) qty = Number(numeric[1]);
  for (const m of lower.matchAll(/\b(two|three|four|five|six|seven|eight|nine|ten)\s+(?:x\s+)?(?:paneer|chicken|veg|egg|mutton|dosa|biryani|roll|dish|order|portion|plate|piece|bowl)/g)) {
    qty = WORD_NUMBERS[m[1]];
  }
  const forTwo = lower.match(/\bfor\s+(two|2|three|3|four|4|five|5|six|6)\b/);
  if (forTwo) {
    const n = WORD_NUMBERS[forTwo[1]] || Number(forTwo[1]);
    if (!qty || n > qty) qty = n;
  }
  if (/\bcouple of\b/.test(lower)) qty = 2;
  return qty && qty >= 1 && qty <= 50 ? qty : 1;
}

function detectRestaurantQuery(text) {
  const m = text.match(/\b(?:from|at)\s+([A-Za-z0-9][A-Za-z0-9 '&.-]{1,40}?)(?=,|\s+whatever|\s+please|\s+for\b|\s+with\b|\s+that\b|\.|$)/i);
  return m ? m[1].trim() : null;
}

export function parseIntent(text, profile, state = {}) {
  const raw = String(text || '').trim();
  const lower = raw.toLowerCase();
  const hasPending = Boolean(state.pendingPreview);
  const cartCount = state.cart?.items?.length || 0;

  const base = {
    raw,
    lower,
    confirm: CONFIRM_RE.test(lower) && hasPending,
    highAck: HIGH_ACK_RE.test(lower) && Boolean(state.awaitingHighTotal),
    cancel: /\bcancel (?:the )?order\b|\bcancel it\b/.test(lower),
    clear: CLEAR_RE.test(lower),
    track: /\b(?:track|status of|where is|order status)\b/.test(lower),
    constraints: {
      city: profile?.city || 'Bengaluru',
      diet: detectDiet(lower, profile),
      allergens: detectAllergens(lower, profile),
      maxTotal: detectPriceCap(lower),
      maxEta: detectEtaCap(lower),
      spice: detectSpice(lower),
      cuisine: detectCuisine(lower),
      dishQuery: detectDishQuery(lower),
      restaurantQuery: detectRestaurantQuery(lower),
      quantity: detectQuantity(lower),
      meal: /\bbreakfast\b/.test(lower) ? 'breakfast' : /\blunch\b/.test(lower) ? 'lunch' : /\bdinner\b/.test(lower) ? 'dinner' : /\bsnack\b/.test(lower) ? 'snack' : null,
      usual: /\busual\b/.test(lower),
    },
  };

  // Explicit confirmation handled first in genie.js, so edit/clarify checks come after.
  const multiply = MULTIPLY_RE.exec(lower);
  if (multiply && (cartCount > 0 || state.lastSelection)) {
    const token = multiply[1].toLowerCase();
    const n = token === 'double' ? 2 : WORD_NUMBERS[token] || Number(token) || 2;
    return { ...base, edit: { type: 'multiply', quantity: n } };
  }
  if (SWAP_RE.test(lower) && cartCount > 0) {
    const target = lower.match(/\b(?:swap|replace|change|substitute)\s+(?:the\s+)?([a-z]+)/)?.[1] || null;
    const wantLessSpicy = /\bless spicy|mild|not spicy\b/.test(lower);
    const replacementQuery = lower.match(/\b(?:for|with|to)\s+(?:something|an?|the)?\s*([a-z][a-z\s]{1,25})/)?.[1]?.trim() || null;
    return { ...base, edit: { type: 'swap', target, wantLessSpicy, replacementQuery } };
  }
  if (/\b(?:remove|take out|drop|delete)\b/.test(lower) && cartCount > 0) {
    const target = lower.match(/\b(?:remove|take out|drop|delete)\s+(?:the\s+)?([a-z][a-z\s]{0,25})/)?.[1]?.trim() || null;
    return { ...base, edit: { type: 'remove', target } };
  }
  if (AMBIGUOUS_RE.test(lower)) {
    return { ...base, clarifying: 'What are you in the mood for — a cuisine (South Indian, Biryani, Chinese, Desserts), a dish, or a budget? Tell me one and I’ll pick something that fits your profile.' };
  }
  if (multiply && cartCount === 0) {
    return { ...base, clarifying: 'Your cart is empty — which dish should I make two of? Tell me the dish name or restaurant and I’ll add it.' };
  }
  if (SWAP_RE.test(lower) && cartCount === 0) {
    return { ...base, clarifying: 'Your cart is empty, so there’s nothing to swap yet. Which dish would you like to start with?' };
  }

  const c = base.constraints;
  const hasSpecifics = c.cuisine || c.dishQuery || c.restaurantQuery || c.meal || c.maxTotal || c.maxEta || c.spice.min || c.usual;
  if (!hasSpecifics && !base.track && !base.cancel && !base.clear) {
    return { ...base, clarifying: 'What are you in the mood for — a cuisine (South Indian, Biryani, Chinese, Street Food, Healthy, Desserts), a dish, or a max budget? I’ll respect your diet and allergens.' };
  }
  return base;
}

export function describeIntent(intent) {
  const c = intent.constraints;
  const parts = [];
  if (c.diet) parts.push(`diet=${c.diet}`);
  if (c.allergens?.length) parts.push(`allergens=${c.allergens.join('|')}`);
  if (c.maxTotal) parts.push(`maxTotal=${c.maxTotal}`);
  if (c.maxEta) parts.push(`maxEta=${c.maxEta}`);
  if (c.spice.min) parts.push(`spice>=${c.spice.min}`);
  if (c.spice.max) parts.push(`spice<=${c.spice.max}`);
  if (c.cuisine) parts.push(`cuisine=${c.cuisine}`);
  if (c.dishQuery) parts.push(`dish=${c.dishQuery}`);
  if (c.restaurantQuery) parts.push(`restaurant=${c.restaurantQuery}`);
  if (c.quantity > 1) parts.push(`qty=${c.quantity}`);
  return parts.join(', ');
}
