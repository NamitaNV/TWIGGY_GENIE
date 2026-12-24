import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(here, '..');
export const DATA_DIR = path.join(ROOT, 'data');
export const DB_PATH = process.env.TWIGGY_DB_PATH || path.join(ROOT, 'twiggy.sqlite');

export const PORT = Number(process.env.PORT || 3000);
export const PUBLIC_BASE_URL = process.env.PUBLIC_BASE_URL || `http://localhost:${PORT}`;
export const TOKEN_SECRET = process.env.TWIGGY_TOKEN_SECRET || 'twiggy-genie-dev-secret-change-in-production';
export const CONFIRMATION_SECRET = process.env.TWIGGY_CONFIRMATION_SECRET || 'twiggy-genie-confirmation-dev-secret';

// Signed preview confirmations are single-use and expire after 10 minutes.
export const CONFIRMATION_TTL_MS = Number(process.env.CONFIRMATION_TTL_MS || 10 * 60 * 1000);
// Hard safety cap: above this amount the user must explicitly reconfirm (M5).
export const HARD_ORDER_CAP = Number(process.env.HARD_ORDER_CAP || 2000);

// City-centre coordinates used to compute distance-based delivery ETA.
export const CITY_CENTERS = {
  Bengaluru: { lat: 12.9716, lng: 77.5946, address: 'MG Road, Bengaluru 560001' },
  Mumbai: { lat: 19.0760, lng: 72.8777, address: 'Bandra West, Mumbai 400050' },
  Delhi: { lat: 28.6139, lng: 77.2090, address: 'Connaught Place, New Delhi 110001' },
  Hyderabad: { lat: 17.3850, lng: 78.4867, address: 'Banjara Hills, Hyderabad 500034' },
  Chennai: { lat: 13.0827, lng: 80.2707, address: 'T. Nagar, Chennai 600017' },
  Pune: { lat: 18.5204, lng: 73.8567, address: 'Koregaon Park, Pune 411001' },
};

export const DIETS = ['veg', 'eggetarian', 'jain', 'nonveg'];
export const ALLOWED_ALLERGENS = ['gluten', 'tree_nut', 'peanut', 'soy', 'dairy', 'egg', 'shellfish'];

// Order-state simulator cadence (milliseconds per transition).
export const SIMULATOR_STEP_MS = Number(process.env.SIMULATOR_STEP_MS || 6000);
