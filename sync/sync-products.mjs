#!/usr/bin/env node
/**
 * TechBooks.cz – stažení katalogu z Webareal API v2 do products.json
 *
 * Přístupové údaje NIKDY nepatří do aplikace u zákazníka. Tento skript běží
 * jen na serveru nebo v GitHub Actions a údaje bere z proměnných prostředí:
 *
 *   WA_API_TOKEN   API token z administrace (Nastavení → API v2), např. "wacz.xxxx"
 *   WA_USERNAME    přihlašovací jméno uživatele s právem čtení produktů
 *   WA_PASSWORD    heslo tohoto uživatele
 *   IMAGE_BASE     (nepovinné) adresa složky s fotkami, pokud API vrací jen název souboru
 *   EUR_RATE       (nepovinné) kurz pro zobrazení cen v EUR, výchozí 24.40
 *   OUT            (nepovinné) cesta k výstupu, výchozí ../products.json
 *   MODE           "full" = celý katalog, "changes" = jen změny od posledního stažení (výchozí)
 *   PREV_URL       adresa dříve zveřejněného products.json (pro režim "changes")
 *   MAX_REQUESTS   (nepovinné) pojistka – nejvýše tolik volání API za jeden běh, výchozí 1500
 *
 * Spuštění:  node sync/sync-products.mjs      (Node 18 nebo novější, bez dalších balíčků)
 */
import { readFile, writeFile, rename } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const API = process.env.WA_API_URL || 'https://api.bohemiasoft.com';
const here = path.dirname(fileURLToPath(import.meta.url));
const OUT = process.env.OUT || path.join(here, '..', 'products.json');
const { WA_API_TOKEN, WA_USERNAME, WA_PASSWORD } = process.env;
const IMAGE_BASE = (process.env.IMAGE_BASE || '').replace(/\/?$/, '/');
const EUR_RATE = Number(process.env.EUR_RATE) || 24.40;
const MAX_REQUESTS = Number(process.env.MAX_REQUESTS) || 1500;
let MODE = (process.env.MODE || 'changes').toLowerCase();
let requests = 0;

if (!WA_API_TOKEN || !WA_USERNAME || !WA_PASSWORD) {
  console.error('Chybí WA_API_TOKEN, WA_USERNAME nebo WA_PASSWORD.');
  process.exit(1);
}

async function call(pathname, { method = 'GET', body, token } = {}) {
  const headers = { 'x-wa-api-token': WA_API_TOKEN, Accept: 'application/ld+json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body) headers['Content-Type'] = 'application/json';
  for (let attempt = 1; ; attempt++) {
    if (++requests > MAX_REQUESTS) throw new Error(`Překročena pojistka ${MAX_REQUESTS} volání API – končím, aby zbyl limit pro ostatní služby.`);
    const res = await fetch(API + pathname, { method, headers, body: body && JSON.stringify(body) });
    if (res.ok) return res.json();
    if ((res.status === 429 || res.status >= 500) && attempt < 4) {
      await new Promise(r => setTimeout(r, 1500 * attempt));
      continue;
    }
    throw new Error(`${method} ${pathname} → HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  }
}

const members = data => Array.isArray(data) ? data : (data.member || data['hydra:member'] || []);
const num = v => (v === null || v === undefined || v === '' ? undefined : Number(v));
// Fotky: API vrací buď celou adresu, nebo jen název souboru z e-shopu (např. _vyr_21807....jpg),
// který leží ve složce https://www.techbooks.cz/fotky8895/fotos/.
const SHOP_URL = 'https://www.techbooks.cz';
const PHOTO_BASE = IMAGE_BASE !== '/' ? IMAGE_BASE : SHOP_URL + '/fotky8895/fotos/';
const imageSamples = [];
const image = img => {
  if (!img) return undefined;
  const s = String(img).trim();
  if (imageSamples.length < 5) imageSamples.push(s);
  if (/^https?:\/\//.test(s)) return s;
  if (s.startsWith('//')) return 'https:' + s;
  if (s.startsWith('/')) return SHOP_URL + s;
  if (s.startsWith('fotky')) return SHOP_URL + '/' + s;
  return PHOTO_BASE + s.replace(/^fotos\//, '');
};

function mapProduct(p) {
  const out = {
    id: p.id,
    name: (p.name || '').trim(),
    price: num(p.price),
    regularPrice: num(p.regularPrice),
    image: image(p.image),
    isNews: !!p.isNews,
    bestSelling: !!p.bestSelling,
    discounted: !!p.discounted,
    onStock: p.onStock,
    code: p.code || undefined,
    description: p.description || undefined
  };
  // Kategorie – pokud je API u produktu vrací, aplikace podle nich filtruje.
  const cats = p.categories || p.categoryIds || (p.categoryId != null ? [p.categoryId] : null);
  if (Array.isArray(cats) && cats.length) out.categories = cats.map(c => (typeof c === 'object' ? c.id : c)).filter(c => c != null);
  if (out.regularPrice && out.price && out.regularPrice <= out.price) delete out.regularPrice;
  // Na webu je titul zaškrtnutý „na úvodní stranu“ – podle toho aplikace skládá novinky jako web
  if (p.toHomepage) out.home = true;
  if (!out.regularPrice) delete out.regularPrice;
  if (out.onStock == null) delete out.onStock;
  for (const k of ['isNews', 'bestSelling', 'discounted']) if (!out[k]) delete out[k];
  return out;
}

// Datum ve tvaru, který API čeká (místní čas e-shopu), s rezervou dozadu.
function since(iso, marginHours = 2) {
  const d = new Date(new Date(iso).getTime() - marginHours * 3600e3);
  const f = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Prague', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  return f.format(d).replace(' ', 'T');
}

async function loadPrevious() {
  try {
    if (process.env.PREV_URL) {
      const r = await fetch(process.env.PREV_URL, { cache: 'no-store' });
      if (r.ok) return await r.json();
    }
  } catch {}
  try { return JSON.parse(await readFile(OUT, 'utf8')); } catch { return null; }
}

async function fetchProducts(token, query = '') {
  const out = [];
  for (let page = 1; page < 5000; page++) {
    const data = await call(`/products?page=${page}${query}`, { token });
    const list = members(data);
    if (!list.length) break;
    out.push(...list.map(mapProduct));
    process.stdout.write(`\rStaženo ${out.length} produktů (${requests} volání API)`);
    const total = data.totalItems ?? data['hydra:totalItems'];
    if (total && out.length >= total) break;
  }
  console.log('');
  return out;
}

const valid = p => p.id != null && p.name && Number.isFinite(p.price) && p.price > 0;

async function main() {
  // Režim "deploy": jen znovu zveřejnit aplikaci po změně kódu, katalog se vezme z posledního běhu (žádné volání API)
  if (MODE === 'deploy') {
    const last = await loadPrevious();
    if (last && Array.isArray(last.products) && last.products.length) {
      try { last.categories = JSON.parse(await readFile(path.join(here, 'categories.json'), 'utf8')); } catch {}
      await writeFile(OUT, JSON.stringify(last));
      console.log(`Jen zveřejnění: použit katalog z ${last.updated} (${last.products.length} produktů), API se nevolalo.`);
      return;
    }
    console.log('Předchozí katalog nenalezen – stahuji celý.');
    MODE = 'full';
  }
  const prev = MODE === 'full' ? null : await loadPrevious();
  if (MODE !== 'full' && !(prev && prev.source === 'webareal-api-v2' && prev.updated && Array.isArray(prev.products))) {
    console.log('Předchozí katalog z API nenalezen – stahuji celý.');
    MODE = 'full';
  }

  console.log('Přihlašuji se k Webareal API…');
  const { token } = await call('/login', { method: 'POST', body: { username: WA_USERNAME, password: WA_PASSWORD } });
  if (!token) throw new Error('Přihlášení nevrátilo token.');

  let products;
  if (MODE === 'full') {
    products = (await fetchProducts(token)).filter(valid);
    if (!products.length) throw new Error('API nevrátilo žádné produkty – products.json nepřepisuji.');
  } else {
    const from = since(prev.updated);
    console.log(`Stahuji jen změny od ${from}…`);
    const changed = await fetchProducts(token, `&changed%5Bgte%5D=${encodeURIComponent(from)}`);
    const map = new Map(prev.products.map(p => [p.id, p]));
    for (const p of changed) valid(p) ? map.set(p.id, p) : map.delete(p.id);
    products = [...map.values()];
    console.log(`Změněno ${changed.length} produktů.`);
  }

  // Nejnovější (nejvyšší ID) nahoře – stejně jako výpis novinek na webu.
  products.sort((a, b) => b.id - a.id);

  let categories = [];
  try { categories = JSON.parse(await readFile(path.join(here, 'categories.json'), 'utf8')); } catch {}

  const result = { updated: new Date().toISOString(), source: 'webareal-api-v2', mode: MODE, eurRate: EUR_RATE, categories, products };
  const tmp = OUT + '.tmp';
  await writeFile(tmp, JSON.stringify(result));
  await rename(tmp, OUT); // atomická výměna – aplikace nikdy nenačte rozepsaný soubor
  console.log(`Hotovo (${MODE === 'full' ? 'celý katalog' : 'změny'}): ${products.length} produktů, ${requests} volání API → ${OUT}`);
  console.log('Ukázka názvů fotek z API:', imageSamples.join(' | '));
  console.log('Nejnovější tituly na úvodní stranu:', products.filter(p => p.home).slice(0, 15).map(p => p.id).join(', '));
  console.log(`Produktů s fotkou: ${products.filter(p => p.image).length} z ${products.length}`);
  if (products.some(p => !p.image)) {
    console.log('Pozn.: některé produkty nemají úplnou adresu fotky. Případně nastavte IMAGE_BASE (viz README).');
  }
}

main().catch(err => { console.error('\nChyba:', err.message); process.exit(1); });
