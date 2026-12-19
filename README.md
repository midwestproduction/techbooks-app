# TechBooks.cz – mobilní aplikace (PWA)

Webová aplikace pro zákazníky TechBooks.cz. Funguje v každém telefonu přes prohlížeč a dá se přidat na plochu. Nákup, košík a platba probíhají na webu techbooks.cz.

## Soubory

| Soubor | K čemu je |
|---|---|
| `index.html` | celá aplikace |
| `manifest.json`, `icons/` | ikona a název po přidání na plochu |
| `sw.js` | offline režim a rychlé načítání |
| `products.json` | katalog, který aplikace zobrazuje (přepisuje ho automatická aktualizace) |
| `sync/sync-products.mjs` | skript, který stahuje katalog z Webareal API v2 |
| `sync/categories.json` | seznam kategorií s odkazy na web |
| `.github/workflows/sync.yml` | automatická aktualizace a zveřejnění na GitHub Pages |

## Nastavení

1. **Settings → Secrets and variables → Actions → New repository secret**: `WA_API_TOKEN`, `WA_USERNAME`, `WA_PASSWORD`
   (API klíč z Webarealu – Další služby → API, a přihlašovací údaje uživatele administrace).
2. **Settings → Pages → Source: GitHub Actions.**
3. **Actions → Aktualizace katalogu → Run workflow** (`full`).
4. Aplikace pak běží na `https://midwestproduction.github.io/techbooks-app/`.

Volitelně v záložce **Variables**: `IMAGE_BASE` (adresa složky s fotkami, pokud API vrací jen název souboru),
`SITE_URL` (při vlastní adrese, např. `https://app.techbooks.cz/`).

## Aktualizace katalogu

- každou noc celý katalog, přes den každé 3 hodiny jen změněné produkty,
- pojistka `MAX_REQUESTS` (1500 volání API za běh) chrání denní limit Webarealu pro ostatní služby.

## Instalace u zákazníka

- **Android (Chrome):** nabídka „Přidejte si TechBooks na plochu“, nebo menu ⋮ → Přidat na plochu.
- **iPhone (Safari):** Sdílet → Přidat na plochu.
