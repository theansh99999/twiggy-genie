import http from 'node:http';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp } from '../src/server.js';
import { startSimulator, stopSimulator } from '../src/services/simulator.js';
import type { Dish, Restaurant } from '../src/types.js';

const here = path.dirname(fileURLToPath(import.meta.url));
export const datasetDir = path.resolve(here, '../data/dataset');
export const restaurants: Restaurant[] = JSON.parse(readFileSync(path.join(datasetDir, 'restaurants.json'), 'utf8'));
export const dishes: Dish[] = JSON.parse(readFileSync(path.join(datasetDir, 'dishes.json'), 'utf8'));

export interface TestServer {
  baseUrl: string;
  close: () => Promise<void>;
}

export async function startTestServer(): Promise<TestServer> {
  process.env.ORDER_SIM_SECONDS_PER_STAGE = process.env.ORDER_SIM_SECONDS_PER_STAGE ?? '1';
  const app = createApp();
  startSimulator(250);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: async () => {
      stopSimulator();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export async function mintUser(
  baseUrl: string,
  body: { diet?: string; allergens?: string[]; city?: string; budget?: number; scopes?: Array<'read' | 'cart' | 'orders'> } = {},
) {
  const res = await fetch(`${baseUrl}/api/eval/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ diet: 'veg', allergens: [], city: 'Bengaluru', budget: 500, ...body }),
  });
  if (res.status !== 201) throw new Error(`token failed: ${res.status} ${await res.text()}`);
  return (await res.json()) as {
    token: string;
    user_id: string;
    profile: Record<string, unknown> & { scopes?: string[] };
  };
}

export function authHeaders(token: string) {
  return { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
}

/** Finds a dish in a city matching a predicate, using the raw dataset. */
export function findDish(city: string, predicate: (dish: Dish, restaurant: Restaurant) => boolean): Dish {
  const byId = new Map(restaurants.map((r) => [r.id, r]));
  const found = dishes.find((d) => {
    const restaurant = byId.get(d.restaurant_id);
    return Boolean(restaurant && restaurant.city === city && predicate(d, restaurant));
  });
  if (!found) throw new Error(`no dish found in ${city}`);
  return found;
}

export function findRestaurant(city: string, predicate: (r: Restaurant) => boolean): Restaurant {
  const found = restaurants.find((r) => r.city === city && predicate(r));
  if (!found) throw new Error(`no restaurant found in ${city}`);
  return found;
}
