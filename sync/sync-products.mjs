#!/usr/bin/env node
/**
 * TechBooks.cz – stažení katalogu z Webareal API v2
 *
 * Výstup:
 *   products.json          lehký seznam pro aplikaci (název, cena, fotka, příznaky)
 *   details/<n>.json       detaily po skupinách 200 produktů (n = floor(id / 200)):
 *                          popis, parametry, galerie obrázků, varianty
 *
 * Přístupové údaje NIKDY nepatří do aplikace u zákazníka. Skript běží jen v GitHub Actions
 * a údaje bere z proměnných prostředí:
 *   WA_API_TOKEN, WA_USERNAME, WA_PASSWORD   přístup k API (Secrets)
 *   IMAGE_BASE      (nepovinné) složka s fotkami, výchozí https://www.techbooks.cz/fotky8895/fotos/
 *   EUR_RATE        (nepovinné) kurz pro ceny v EUR, výchozí 24.40
 *   MODE            full | changes | deploy
 *                   full    = celý seznam + dávka detailů (v noci)
 *                   changes = jen změněné produkty včetně jejich detailů (přes den)
 *                   deploy  = jen znovu zveřejnit poslední katalog, API se nevolá
 *   PREV_URL        adresa zveřejněné aplikace (končí lomítkem) – odtud se bere předchozí stav
 *   DETAIL_LIMIT    (nepovinné) kolik detailů produktů dotáhnout za jeden běh, výchozí 4000
 *   MAX_REQUESTS    (nepovinné) pojistka – nejvýše tolik volání API za běh, výchozí 5500
 *
 * Do protokolu se nevypisují žádná data z API, jen počty.
 */
import { readFile, writeFile, mkdir, rename } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const API = process.env.WA_API_URL || 'https://api.bohemiasoft.com';
const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.OUT_DIR || path.join(here, '..');
const OUT = path.join(ROOT, 'products.json');
const DETAILS_DIR = path.join(ROOT, 'details');
const { WA_API_TOKEN, WA_USERNAME, WA_PASSWORD } = process.env;
const SHOP_URL = 'https://www.techbooks.cz';
const PHOTO_BASE = (process.env.IMAGE_BASE || SHOP_URL + '/fotky8895/fotos/').replace(/\/?$/, '/');
const EUR_RATE = Number(process.env.EUR_RATE) || 24.40;
const DETAIL_LIMIT = Number(process.env.DETAIL_LIMIT ?? 4000);
const MAX_REQUESTS = Number(process.env.MAX_REQUESTS) || 5500;
const PREV_URL = (process.env.PREV_URL || '').replace(/products\.json$/, '').replace(/\/?$/, '/');
const BUCKET = 200;
let MODE = (process.env.MODE || 'changes').toLowerCase();
let requests = 0;
let detailLimit = DETAIL_LIMIT;

const bucketOf = id => Math.floor(Number(id) / BUCKET);

/* ---------------- API ---------------- */
async function call(pathname, { method = 'GET', body, token } = {}) {
  const headers = { 'x-wa-api-token': WA_API_TOKEN, Accept: 'application/ld+json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body) headers['Content-Type'] = 'application/json';
  for (let attempt = 1; ; attempt++) {
    if (++requests > MAX_REQUESTS) throw new Error(`Překročena pojistka ${MAX_REQUESTS} volání API.`);
    const res = await fetch(API + pathname, { method, headers, body: body && JSON.stringify(body) });
    if (res.ok) return res.json();
    if ((res.status === 429 || res.status >= 500) && attempt < 4) {
      await new Promise(r => setTimeout(r, 2000 * attempt));
      continue;
    }
    const err = new Error(`${method} ${pathname.split('?')[0]} → HTTP ${res.status}`);
    err.status = res.status;
    throw err;
  }
}
const members = data => Array.isArray(data) ? data : (data.member || data['hydra:member'] || []);
const login = async () => {
  const { token } = await call('/login', { method: 'POST', body: { username: WA_USERNAME, password: WA_PASSWORD } });
  if (!token) throw new Error('Přihlášení nevrátilo token.');
  return token;
};

/* ---------------- převody ---------------- */
const num = v => (v === null || v === undefined || v === '' ? undefined : Number(v));
const text = v => (v === null || v === undefined ? '' : String(v).trim());
function image(img) {
  const s = text(typeof img === 'object' && img ? (img.url || img.src || img.path || img.name || img.file) : img);
  if (!s || s.startsWith('/api') || /^\/[a-z-]+\/\d+$/.test(s)) return undefined;
  if (/^https?:\/\//.test(s)) return s;
  if (s.startsWith('//')) return 'https:' + s;
  if (s.startsWith('/')) return SHOP_URL + s;
  if (s.startsWith('fotky')) return SHOP_URL + '/' + s;
  return PHOTO_BASE + s.replace(/^fotos\//, '');
}

function mapListItem(p) {
  const out = { id: p.id, name: text(p.name), price: num(p.price) };
  const reg = num(p.regularPrice);
  if (reg && reg > out.price) out.regularPrice = reg;
  const img = image(p.image);
  if (img) out.image = img;
  if (p.toHomepage) out.home = true;
  if (p.isNews) out.isNews = true;
  if (p.bestSelling) out.bestSelling = true;
  if (p.discounted) out.discounted = true;
  if (p.onStock === true) out.onStock = true;
  if (p.code) out.code = text(p.code);
  return { item: out, description: p.description ? String(p.description) : '' };
}
const validItem = p => p.id != null && p.name && Number.isFinite(p.price) && p.price > 0;

// Statistika tvarů dat z API – do protokolu jdou jen počty a názvy polí, nikdy hodnoty
const stats = { cats: 0, detail: 0, params: 0, paramRefs: 0, images: 0, variants: 0, variantRefs: 0, notFound: 0, paramKeys: new Set(), variantKeys: new Set() };

function paramPairs(list) {
  const out = [];
  for (const it of Array.isArray(list) ? list : []) {
    if (it && typeof it === 'object') {
      Object.keys(it).forEach(k => stats.paramKeys.add(k));
      const name = text(it.name ?? it.propertyName ?? it.property?.name ?? it.title ?? it.label);
      let value = it.value ?? it.valueName ?? it.propertyValue?.value ?? it.propertyValue?.name ?? it.text;
      if (Array.isArray(value)) value = value.map(v => (typeof v === 'object' ? v?.value ?? v?.name : v)).filter(Boolean).join(', ');
      value = text(typeof value === 'object' && value ? value.value ?? value.name : value);
      if (name && value) out.push([name, value]);
    } else if (typeof it === 'string') {
      if (/^\/[a-z-]+\/\d+$/.test(it)) { stats.paramRefs++; continue; }
      const i = it.indexOf(':');
      if (i > 0) out.push([it.slice(0, i).trim(), it.slice(i + 1).trim()]);
    }
  }
  return out;
}

function variantList(list) {
  const out = [];
  for (const v of Array.isArray(list) ? list : []) {
    if (v && typeof v === 'object') {
      Object.keys(v).forEach(k => stats.variantKeys.add(k));
      const name = text(v.name ?? v.title ?? v.variantName ?? [v.param1, v.param2, v.param3].filter(Boolean).join(' / '));
      if (!name) continue;
      const item = { name };
      const price = num(v.price);
      if (price) item.price = price;
      if (v.code) item.code = text(v.code);
      if (v.onStock != null) item.onStock = !!v.onStock;
      const img = image(v.image);
      if (img) item.image = img;
      out.push(item);
    } else if (typeof v === 'string' && /^\/[a-z-]+\/\d+$/.test(v)) stats.variantRefs++;
  }
  return out;
}

function mapDetail(d) {
  stats.detail++;
  const params = [];
  const add = (k, v) => { v = text(v); if (v && !params.some(([a]) => a === k)) params.push([k, v]); };
  add('Dostupnost', d.availability);
  add('Výrobce/vydavatel', d.manufacturer);
  for (const [k, v] of paramPairs(d.parameters)) add(k, v);
  add('EAN kód', d.ean);
  add('Číslo produktu', d.code);
  stats.params += params.length;

  const imgs = [];
  for (const src of [...(Array.isArray(d.images) ? d.images : []), d.image1, d.image2, d.image3, d.image4, d.image5, d.image6]) {
    const u = image(src);
    if (u && !imgs.includes(u)) imgs.push(u);
  }
  const main = image(d.image);
  const gallery = imgs.filter(u => u !== main);
  stats.images += gallery.length;

  const variants = variantList(d.variants);
  stats.variants += variants.length;

  const cats = (Array.isArray(d.categories) ? d.categories : []).map(c => text(typeof c === 'object' && c ? (c.id ?? c.referenceNumber) : c)).filter(c => /^\d+(-\d+)*$/.test(c));
  stats.cats += cats.length ? 1 : 0;
  const out = { t: new Date().toISOString().slice(0, 10), v: 2, _c: cats };
  if (d.additionalName) out.subtitle = text(d.additionalName);
  if (params.length) out.params = params;
  if (gallery.length) out.images = gallery;
  if (variants.length) out.variants = variants;
  return out;
}

/* ---------------- předchozí stav ---------------- */
async function getJson(url) {
  try { const r = await fetch(url, { cache: 'no-store' }); if (r.ok) return await r.json(); } catch {}
  return null;
}
async function loadPrevious() {
  if (PREV_URL !== '/') {
    const d = await getJson(PREV_URL + 'products.json');
    if (d) return d;
  }
  try { return JSON.parse(await readFile(OUT, 'utf8')); } catch { return null; }
}
async function loadBuckets(ids) {
  const buckets = new Map();
  const nums = [...new Set(ids.map(bucketOf))];
  for (let i = 0; i < nums.length; i += 20) {
    await Promise.all(nums.slice(i, i + 20).map(async n => {
      let b = PREV_URL !== '/' ? await getJson(`${PREV_URL}details/${n}.json`) : null;
      if (!b) { try { b = JSON.parse(await readFile(path.join(DETAILS_DIR, `${n}.json`), 'utf8')); } catch {} }
      buckets.set(n, b && typeof b === 'object' ? b : {});
    }));
  }
  return buckets;
}

/* ---------------- stažení ---------------- */
async function fetchList(token, query = '') {
  const items = [], descriptions = new Map();
  for (let page = 1; page < 5000; page++) {
    const data = await call(`/products?page=${page}${query}`, { token });
    const list = members(data);
    if (!list.length) break;
    for (const p of list) {
      const { item, description } = mapListItem(p);
      items.push(item);
      descriptions.set(item.id, description);
    }
    if (page % 50 === 0) console.log(`  seznam: ${items.length} produktů (${requests} volání API)`);
    const total = data.totalItems ?? data['hydra:totalItems'];
    if (total && items.length >= total) break;
  }
  return { items, descriptions };
}

function since(iso, marginHours = 2) {
  const d = new Date(new Date(iso).getTime() - marginHours * 3600e3);
  const f = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Prague', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  return f.format(d).replace(' ', 'T');
}

async function writeOutput(all, buckets, subcats = [], keepHidden = []) {
  // Skryté produkty (v administraci „nezobrazovat") se nezveřejňují – v souboru zůstane jen jejich číslo,
  // aby další běh věděl, že jsou skryté. Názvy, ceny ani detaily se neukládají.
  const hiddenIds = new Set(keepHidden.map(Number).filter(Number.isFinite));
  for (const p of all) if (p.hidden) hiddenIds.add(p.id);
  const products = all.filter(p => !hiddenIds.has(p.id)).map(({ hidden, ...rest }) => rest);
  let categories = [];
  try { categories = JSON.parse(await readFile(path.join(here, 'categories.json'), 'utf8')); } catch {}
  products.sort((a, b) => b.id - a.id);
  const result = { updated: new Date().toISOString(), source: 'webareal-api-v2', mode: MODE, eurRate: EUR_RATE, bucket: BUCKET, categories, subcats, hiddenIds: [...hiddenIds].sort((a, b) => a - b), products };
  await writeFile(OUT + '.tmp', JSON.stringify(result));
  await rename(OUT + '.tmp', OUT);
  await mkdir(DETAILS_DIR, { recursive: true });
  const alive = new Set(products.map(p => p.id));
  for (const [n, b] of buckets) {
    for (const id of Object.keys(b)) if (!alive.has(Number(id))) delete b[id];
    await writeFile(path.join(DETAILS_DIR, `${n}.json`), JSON.stringify(b));
  }
  const kb = Math.round(JSON.stringify(result).length / 1024);
  console.log(`Zapsáno: products.json ${kb} kB, ${products.length} produktů (skrytých nezveřejněno: ${hiddenIds.size}), ${buckets.size} souborů s detaily.`);
}

async function main() {
  const prev = await loadPrevious();
  const prevOk = prev && prev.source === 'webareal-api-v2' && Array.isArray(prev.products) && prev.products.length;

  if (MODE === 'deploy') {
    if (prevOk && prev.bucket) {
      const buckets = await loadBuckets(prev.products.map(p => p.id));
      MODE = prev.mode || 'deploy';
      await writeOutput(prev.products, buckets, prev.subcats || [], prev.hiddenIds || []);
      console.log('Jen zveřejnění – API se nevolalo.');
      return;
    }
    console.log('Předchozí katalog v novém formátu nenalezen – stahuji seznam (detaily až v nočním běhu).');
    MODE = 'full';
    detailLimit = 0;
  }
  if (MODE === 'changes' && !(prevOk && prev.bucket)) {
    console.log('Předchozí katalog nenalezen – stahuji celý.');
    MODE = 'full';
  }

  if (!WA_API_TOKEN || !WA_USERNAME || !WA_PASSWORD) throw new Error('Chybí WA_API_TOKEN, WA_USERNAME nebo WA_PASSWORD.');
  console.log(`Režim: ${MODE}. Přihlašuji se k Webareal API…`);
  const token = await login();

  const prevHidden = new Set(prevOk ? [...(prev.hiddenIds || []), ...prev.products.filter(p => p.hidden).map(p => p.id)] : []);
  let products, descriptions, toRefresh = new Set(), keepHidden = [];
  if (MODE === 'full') {
    ({ items: products, descriptions } = await fetchList(token));
    products = products.filter(validItem);
    if (prevOk) { const pm = new Map(prev.products.map(p => [p.id, p])); for (const p of products) { const o = pm.get(p.id); if (o?.c) p.c = o.c; if (o?.hidden || prevHidden.has(p.id)) p.hidden = true; if (o?.bz) p.bz = true; } }
    if (!products.length) throw new Error('API nevrátilo žádné produkty – nic nepřepisuji.');
    console.log(`Seznam: ${products.length} produktů, ${requests} volání API.`);
  } else {
    const from = since(prev.updated);
    const ch = await fetchList(token, `&changed%5Bgte%5D=${encodeURIComponent(from)}`);
    descriptions = ch.descriptions;
    const map = new Map(prev.products.map(p => [p.id, p]));
    for (const p of ch.items) { if (validItem(p)) { const o = map.get(p.id); if (o?.c) p.c = o.c; if (o?.hidden || prevHidden.has(p.id)) p.hidden = true; if (o?.bz) p.bz = true; map.set(p.id, p); toRefresh.add(p.id); } else map.delete(p.id); }
    products = [...map.values()];
    const touched = new Set(ch.items.map(p => p.id));
    keepHidden = [...prevHidden].filter(id => !touched.has(id));
    console.log(`Změněno ${ch.items.length} produktů.`);
  }

  // Detaily: popis ze seznamu hned pro všechny, parametry/obrázky/varianty postupně z /product/{id}
  const ids = MODE === 'full' ? products.map(p => p.id) : [...toRefresh];
  const buckets = await loadBuckets(MODE === 'full' ? ids : [...new Set([...ids, ...products.map(p => p.id)])]);
  for (const [id, desc] of descriptions) {
    const b = buckets.get(bucketOf(id)); if (!b) continue;
    b[id] = b[id] || {};
    if (desc) b[id].d = desc; else delete b[id].d;
  }

  const missing = products.filter(p => !p.hidden).map(p => p.id).filter(id => !(buckets.get(bucketOf(id))?.[id]?.v >= 2)).sort((a, b) => b - a);
  // Dávka chybějících detailů jen v nočním běhu; přes den jen změněné produkty
  const backlog = MODE === 'full' ? missing : [];
  const queue = [...new Set([...toRefresh, ...backlog])].slice(0, Math.max(0, detailLimit));
  console.log(`Detaily: ${missing.length} produktů zatím bez detailu, v tomto běhu načítám ${queue.length}.`);
  const byId = new Map(products.map(p => [p.id, p]));
  const started = Date.now();
  for (const id of queue) {
    if (requests >= MAX_REQUESTS - 5) { console.log('Blíží se pojistka volání API – zbytek detailů v dalším běhu.'); break; }
    if (Date.now() - started > 4.5 * 3600e3) { console.log('Dlouhý běh – zbytek detailů v dalším běhu.'); break; }
    try {
      const d = await call(`/product/${id}`, { token });
      const b = buckets.get(bucketOf(id));
      const det = mapDetail(d);
      const cats = det._c; delete det._c;
      b[id] = { ...(b[id] || {}), ...det };
      const p = byId.get(id);
      if (p) { if (d.notDisplay) p.hidden = true; else delete p.hidden; if (cats.length) p.c = cats; else delete p.c;
        const stav = (det.params || []).find(([k]) => k === 'Stav')?.[1] || '';
        if (d.bazaar || /^použit/i.test(stav)) p.bz = true; else delete p.bz; }
    } catch (e) {
      if (e.status === 404) { stats.notFound++; continue; }
      throw e;
    }
    if (stats.detail % 500 === 0) console.log(`  detaily: ${stats.detail} (${requests} volání API)`);
  }

  console.log(`Detaily načteny: ${stats.detail}, parametrů ${stats.params}, obrázků v galeriích ${stats.images}, variant ${stats.variants}` +
    (stats.paramRefs || stats.variantRefs ? `, odkazů bez dat: parametry ${stats.paramRefs}, varianty ${stats.variantRefs}` : '') +
    (stats.notFound ? `, nenalezeno ${stats.notFound}` : ''));
  if (stats.paramKeys.size) console.log('Pole parametrů v API:', [...stats.paramKeys].join(', '));
  if (stats.variantKeys.size) console.log('Pole variant v API:', [...stats.variantKeys].join(', '));

  let subcats = prevOk && Array.isArray(prev.subcats) ? prev.subcats : [];
  if (MODE === 'full') {
    try {
      const all = [];
      for (let page = 1; page < 200; page++) {
        const data = await call(`/subcategories?page=${page}`, { token });
        const list = members(data); if (!list.length) break;
        for (const s of list) if (s.referenceNumber && s.name && !s.hidden) all.push({ r: text(s.referenceNumber), n: text(s.name) });
        const total = data.totalItems ?? data['hydra:totalItems']; if (total && all.length >= total) break;
      }
      if (all.length) subcats = all;
      console.log(`Podkategorie: ${subcats.length}`);
    } catch (e) { console.log('Podkategorie se nepodařilo načíst:', e.message); }
  }
  console.log(`Produktů s kategoriemi: ${products.filter(p => p.c).length} z ${products.length} (v tomto běhu ${stats.cats})`);
  await writeOutput(products, buckets, subcats, keepHidden);
  console.log(`Hotovo, ${requests} volání API.`);
}

main().catch(err => { console.error('\nChyba:', err.message); process.exit(1); });
