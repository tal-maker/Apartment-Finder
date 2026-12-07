// Yad2 rentals. The site is a Next.js app: the search page and each item page carry
// their data as JSON in <script id="__NEXT_DATA__">. Parsing walks that JSON for
// objects that look like listings, so small changes in nesting don't break it.
import { config } from '../config.js';
import { USER_AGENT, acquireContext } from '../browser.js';
import { CITIES, findNeighborhood } from '../neighborhoods.js';
import { parseRentalText } from '../parse/text.js';

export class BlockedError extends Error {}

const CONDITION_BY_ID = { 1: 'new', 2: 'new', 3: 'renovated', 4: 'good', 5: 'needs_renovation' };
const CONDITION_BY_TEXT = [
  [/חדש מקבלן|חדש \(גרו בו\)|חדש/, 'new'],
  [/משופץ/, 'renovated'],
  [/שמור/, 'good'],
  [/דרוש שיפוץ/, 'needs_renovation'],
];

export function searchUrl(page = 1, city = config.yad2.city) {
  const url = new URL('/realestate/rent', config.yad2.baseUrl);
  url.searchParams.set('city', city);
  if (page > 1) url.searchParams.set('page', String(page));
  return url.toString();
}

export const itemUrl = (token) => new URL(`/realestate/item/${token}`, config.yad2.baseUrl).toString();

const CAPTCHA_RE = /captcha|shieldsquare|perimeterx|are you for real|validate\.perfdrive|radware/i;

// Switched on for the rest of the run the first time plain requests hit a captcha.
let preferBrowser = config.yad2.useBrowser === 'always';

async function fetchPlain(url) {
  const res = await fetch(url, {
    headers: {
      'User-Agent': USER_AGENT,
      Accept: 'text/html,application/xhtml+xml',
      'Accept-Language': 'he-IL,he;q=0.9,en;q=0.8',
    },
    signal: AbortSignal.timeout(30000),
  });
  const html = await res.text();
  if (!res.ok && !html.includes('__NEXT_DATA__')) {
    throw new BlockedError(`Yad2 answered HTTP ${res.status}`);
  }
  return html;
}

export function extractNextData(html) {
  const m = html.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
  if (!m) {
    if (CAPTCHA_RE.test(html)) {
      throw new BlockedError(
        config.browser.headless
          ? 'Yad2 is showing a captcha. Set BROWSER_HEADLESS=0 in .env and restart: the scan then runs in a visible browser window where you can solve the captcha.'
          : 'Yad2 is still showing a captcha. Solve it in the Yad2 browser window, then press "סרוק עכשיו".',
      );
    }
    throw new Error('Yad2 page has no __NEXT_DATA__ (page layout changed?)');
  }
  return JSON.parse(m[1]);
}

function walk(node, visit, seen = new Set()) {
  if (!node || typeof node !== 'object' || seen.has(node)) return;
  seen.add(node);
  visit(node);
  for (const value of Array.isArray(node) ? node : Object.values(node)) walk(value, visit, seen);
}

const text = (v) => (v && typeof v === 'object' ? v.text ?? v.name ?? null : v ?? null);
const num = (v) => {
  if (v == null || v === '') return null;
  const n = Number(String(v).replace(/[^\d.]/g, ''));
  return Number.isFinite(n) && n > 0 ? n : null;
};

function isNewFeedItem(o) {
  return typeof o.token === 'string' && o.address && typeof o.address === 'object' && ('price' in o || 'additionalDetails' in o);
}

function isLegacyFeedItem(o) {
  return (o.link_token || o.id) && ('row_1' in o || 'Rooms_text' in o) && 'price' in o;
}

export function normalizeFeedItem(item) {
  if (isLegacyFeedItem(item) && !isNewFeedItem(item)) return normalizeLegacyItem(item);
  const address = item.address ?? {};
  const details = item.additionalDetails ?? {};
  const meta = item.metaData ?? {};
  const neighborhoodText = text(address.neighborhood);
  const cityKey = /רמת.?גן/.test(text(address.city) ?? '') ? 'rg' : 'tlv';
  const location =
    findNeighborhood(neighborhoodText ?? '', { city: cityKey }) ??
    (cityKey === 'rg' ? { neighborhood: null, area: 'ramat_gan' } : findNeighborhood(text(address.area) ?? '', { city: 'tlv' }));
  const tags = (item.tags ?? []).map((t) => text(t)).filter(Boolean).join(' · ');
  const tagFlags = tags ? parseRentalText(tags) : {};
  const conditionId = details.propertyCondition?.id ?? details.propertyCondition;
  const street = text(address.street);
  const houseNumber = num(address.house?.number);
  const property = text(details.property);

  return {
    id: `yad2:${item.token}`,
    source: 'yad2',
    externalId: item.token,
    url: itemUrl(item.token),
    title: [property, street && `${street}${houseNumber ? ` ${houseNumber}` : ''}`, neighborhoodText].filter(Boolean).join(', '),
    text: tags,
    kind: 'rent',
    price: num(item.price),
    rooms: num(details.roomsCount),
    sizeSqm: num(details.squareMeter ?? meta.squareMeterBuild),
    floor: address.house?.floor ?? null,
    neighborhood: location?.neighborhood ?? neighborhoodText,
    area: location?.area ?? null,
    city: CITIES[cityKey].name,
    street,
    houseNumber,
    entryDate: null,
    condition: CONDITION_BY_ID[conditionId] ?? null,
    mamad: tagFlags.mamad ?? null,
    parking: tagFlags.parking ?? null,
    storage: tagFlags.storage ?? null,
    elevator: tagFlags.elevator ?? null,
    balcony: tagFlags.balcony ?? null,
    furnished: tagFlags.furnished ?? null,
    pets: tagFlags.pets ?? null,
    shelter: tagFlags.shelter ?? null,
    aircon: tagFlags.aircon ?? null,
    broker: item.adType ? item.adType !== 'private' : item.customer?.agencyName ? true : null,
    images: [meta.coverImage, ...(meta.images ?? [])].filter(Boolean).filter((v, i, a) => a.indexOf(v) === i).slice(0, 6),
    sourceName: 'יד2',
    postedAt: null,
    ...coordinates(address.coords?.lat, address.coords?.lon ?? address.coords?.lng),
    raw: item,
  };
}

function coordinates(lat, lng) {
  const la = Number(lat);
  const ln = Number(lng);
  return Number.isFinite(la) && Number.isFinite(ln) && la && ln ? { lat: la, lng: ln, geoPrecision: 'exact' } : {};
}

function normalizeLegacyItem(item) {
  const token = item.link_token || item.id;
  const neighborhoodText = item.neighborhood || null;
  const cityKey = /רמת.?גן/.test(`${item.city ?? ''} ${item.row_2 ?? ''}`) ? 'rg' : 'tlv';
  const location =
    findNeighborhood(neighborhoodText ?? item.row_2 ?? '', { city: cityKey }) ?? (cityKey === 'rg' ? { neighborhood: null, area: 'ramat_gan' } : null);
  const desc = [item.row_1, item.row_2, item.row_3, item.title_1, item.title_2].filter(Boolean).join(' · ');
  const flags = parseRentalText(desc);
  const entry = item.date_of_entry;
  return {
    id: `yad2:${token}`,
    source: 'yad2',
    externalId: String(token),
    url: itemUrl(token),
    title: [item.row_1, neighborhoodText].filter(Boolean).join(', '),
    text: desc,
    kind: 'rent',
    price: num(item.price),
    rooms: num(item.Rooms_text ?? item.rooms),
    sizeSqm: num(item.square_meters),
    floor: num(item.Floor_text) ?? null,
    neighborhood: location?.neighborhood ?? neighborhoodText,
    area: location?.area ?? null,
    city: CITIES[cityKey].name,
    street: item.street || null,
    houseNumber: num(item.address_home_number),
    entryDate: /מיידי/.test(entry ?? '') ? 'immediate' : parseDmy(entry),
    condition: null,
    mamad: flags.mamad,
    parking: flags.parking,
    storage: flags.storage,
    elevator: flags.elevator,
    balcony: flags.balcony,
    furnished: flags.furnished,
    pets: flags.pets,
    shelter: flags.shelter,
    aircon: flags.aircon,
    broker: item.merchant != null ? Boolean(item.merchant) : item.feed_source ? item.feed_source !== 'private' : null,
    images: Object.values(item.images ?? {}).map((i) => i?.src ?? i).filter((v) => typeof v === 'string').slice(0, 6),
    sourceName: 'יד2',
    postedAt: item.date_added ? new Date(item.date_added.replace(' ', 'T') + '+03:00').toISOString() : null,
    ...coordinates(item.coordinates?.latitude, item.coordinates?.longitude),
    raw: item,
  };
}

function parseDmy(value) {
  const m = String(value ?? '').match(/(\d{1,2})[/.](\d{1,2})[/.](\d{2,4})/);
  if (!m) {
    const iso = String(value ?? '').match(/\d{4}-\d{2}-\d{2}/);
    return iso ? iso[0] : null;
  }
  const year = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
  return new Date(Date.UTC(year, Number(m[2]) - 1, Number(m[1]))).toISOString().slice(0, 10);
}

export function parseSearchPage(html) {
  const data = extractNextData(html);
  const items = new Map();
  walk(data, (node) => {
    if (isNewFeedItem(node) || isLegacyFeedItem(node)) {
      const listing = normalizeFeedItem(node);
      if (!items.has(listing.id)) items.set(listing.id, listing);
    }
  });
  return [...items.values()];
}

// Item pages keep amenities as booleans named include*, usually under `inProperty`.
const BOOL_KEYS = {
  mamad: ['includeSecurityRoom', 'includeMamad'],
  aircon: ['includeAirconditioner', 'includeAirConditioner'],
  parking: ['includeParking', 'parkingSpacesCount'],
  storage: ['includeWarehouse', 'includeStorage'],
  elevator: ['includeElevator'],
  balcony: ['includeBalcony', 'balconiesCount'],
  furnished: ['includeFurniture'],
  pets: ['includePets', 'includeAnimals'],
};

// Fills details that only the item page has (amenities, entry date, description).
export function parseItemPage(html) {
  const data = extractNextData(html);
  const out = {};
  let description = null;
  walk(data, (node) => {
    for (const [field, keys] of Object.entries(BOOL_KEYS)) {
      if (out[field] != null) continue;
      for (const key of keys) {
        if (key in node && (typeof node[key] === 'boolean' || typeof node[key] === 'number')) {
          out[field] = Boolean(node[key]);
          break;
        }
      }
    }
    if (out.entryDate == null) {
      for (const key of ['entranceDate', 'entrance', 'dateOfEntry', 'entryDate']) {
        const v = node[key];
        if (typeof v === 'string' && v) {
          out.entryDate = /מיידי|immediate/i.test(v) ? 'immediate' : parseDmy(v);
          break;
        }
      }
      if (node.isImmediateEntrance === true || node.immediateEntrance === true) out.entryDate = 'immediate';
    }
    if (!description && typeof node.description === 'string' && node.description.length > 10) description = node.description;
    if (out.condition == null && node.propertyCondition) {
      const id = node.propertyCondition.id ?? node.propertyCondition;
      const label = text(node.propertyCondition);
      out.condition = CONDITION_BY_ID[id] ?? CONDITION_BY_TEXT.find(([re]) => re.test(label ?? ''))?.[1] ?? null;
    }
  });
  if (description) {
    out.text = description;
    const flags = parseRentalText(description);
    for (const key of [...Object.keys(BOOL_KEYS), 'entryDate', 'condition']) {
      if (out[key] == null && flags[key] != null) out[key] = flags[key];
    }
    if (flags.broker != null) out.brokerHint = flags.broker;
  }
  return out;
}

// One browser for the whole scan, opened only if needed.
function createFetcher() {
  let browser;
  let page;
  const browserFetch = async (url) => {
    // In a visible window the scan waits for a captcha to be solved there.
    browser ??= acquireContext();
    const { context } = await browser;
    page ??= context.pages()[0] ?? (await context.newPage());
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
    // The captcha provider sometimes redirects back after a short check.
    const wait = config.browser.headless ? 15000 : 180000;
    await page.waitForFunction(() => document.querySelector('#__NEXT_DATA__'), null, { timeout: wait }).catch(() => {});
    return page.content();
  };
  return {
    async html(url) {
      if (preferBrowser) return browserFetch(url);
      try {
        const html = await fetchPlain(url);
        extractNextData(html); // throws BlockedError on a captcha page
        return html;
      } catch (err) {
        if (!(err instanceof BlockedError) || config.yad2.useBrowser === 'never') throw err;
        preferBrowser = true;
        return browserFetch(url);
      }
    },
    async close() {
      await (await browser?.catch(() => null))?.release();
    },
  };
}

// cities: Yad2 city codes to scan (5000 Tel Aviv-Yafo, 8600 Ramat Gan).
export async function fetchYad2({ isKnown = () => false, cities = [config.yad2.city] } = {}) {
  const fetcher = createFetcher();
  try {
    return await scanYad2(fetcher, isKnown, cities);
  } finally {
    await fetcher.close();
  }
}

async function scanYad2(fetcher, isKnown, cities) {
  const listings = new Map();
  for (const city of cities) {
    for (let page = 1; page <= config.yad2.pages; page++) {
      const html = await fetcher.html(searchUrl(page, city));
      for (const listing of parseSearchPage(html)) listings.set(listing.id, listing);
      await sleep(1500 + Math.random() * 1500);
    }
  }
  // Item pages only for listings we haven't seen, to keep the request count low.
  let details = 0;
  for (const listing of listings.values()) {
    if (details >= config.yad2.maxDetails || isKnown(listing.id)) continue;
    details++;
    try {
      await sleep(800 + Math.random() * 1200);
      const extra = parseItemPage(await fetcher.html(listing.url));
      const { brokerHint, text: description, ...fields } = extra;
      for (const [key, value] of Object.entries(fields)) if (value != null) listing[key] = value;
      if (description) listing.text = [listing.text, description].filter(Boolean).join('\n');
      if (listing.broker == null && brokerHint != null) listing.broker = brokerHint;
    } catch (err) {
      if (err instanceof BlockedError) break;
    }
  }
  return [...listings.values()];
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
