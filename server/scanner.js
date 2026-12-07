// Runs every source on a schedule, stores new listings, matches them against the
// saved searches and sends alerts (Telegram/WhatsApp) for new matches.
import { config } from './config.js';
import { fingerprint, mergeExtraction, textPostToListing } from './listing.js';
import { matchListing, searchCities } from './match.js';
import { CITIES } from './neighborhoods.js';
import { formatListingMessage } from './notify/notifier.js';
import { extractWithLlm, llmEnabled } from './parse/llm.js';
import { fetchYad2 } from './sources/yad2.js';
import { fetchTelegram } from './sources/telegram.js';
import { fetchFacebook } from './sources/facebook.js';
import { mockTextPosts, mockYad2 } from './sources/mock.js';
import { SITES, fetchSite } from './sources/sites.js';

export const SOURCE_ORDER = ['yad2', 'madlan', 'komo', 'homeless', 'telegram', 'facebook'];

export const DEFAULT_SOURCE_SETTINGS = {
  yad2: { enabled: true },
  madlan: { enabled: false, url: '' },
  komo: { enabled: false, url: '' },
  homeless: { enabled: false, url: '' },
  telegram: { enabled: false, chats: [] },
  facebook: { enabled: false, groups: [] },
};

export function sourceSettings(store) {
  const saved = store.getSetting('sources', {});
  return {
    yad2: { ...DEFAULT_SOURCE_SETTINGS.yad2, ...saved.yad2 },
    ...Object.fromEntries(Object.keys(SITES).map((key) => [key, { ...DEFAULT_SOURCE_SETTINGS[key], ...saved[key] }])),
    telegram: { ...DEFAULT_SOURCE_SETTINGS.telegram, ...saved.telegram },
    facebook: { ...DEFAULT_SOURCE_SETTINGS.facebook, ...saved.facebook },
  };
}

// Default fetchers; tests pass their own.
export function defaultFetchers() {
  if (config.mockSources) {
    return {
      yad2: async () => mockYad2(),
      telegram: async () => ({ posts: mockTextPosts(), errors: [] }),
      facebook: async () => ({ posts: [], errors: [] }),
      ...Object.fromEntries(Object.keys(SITES).map((key) => [key, async () => []])),
    };
  }
  return {
    yad2: (_settings, { isKnown, cities }) => fetchYad2({ isKnown, cities }),
    telegram: (settings) => fetchTelegram(settings.chats),
    facebook: (settings) => fetchFacebook(settings.groups),
    ...Object.fromEntries(Object.keys(SITES).map((key) => [key, (settings) => fetchSite(key, settings.url)])),
  };
}

export class Scanner {
  // recipientsFor(owner): Telegram chats for a search owner's alerts; null = the default recipients.
  constructor({ store, notifier, geocoder = null, recipientsFor = () => null, fetchers = defaultFetchers(), extract = llmEnabled() ? extractWithLlm : null, log = console }) {
    this.store = store;
    this.recipientsFor = recipientsFor;
    this.geocoder = geocoder;
    this.notifier = notifier;
    this.fetchers = fetchers;
    this.extract = extract;
    this.log = log;
    this.running = null;
    this.timer = null;
    this.lastScanAt = null;
    this.nextScanAt = null;
  }

  start(intervalMinutes = config.scanIntervalMinutes) {
    const loop = async () => {
      await this.scan().catch((err) => this.log.error('scan failed', err));
      const jitter = Math.round((Math.random() - 0.5) * 30000);
      const delay = intervalMinutes * 60000 + jitter;
      this.nextScanAt = new Date(Date.now() + delay).toISOString();
      this.timer = setTimeout(loop, delay);
    };
    loop();
  }

  stop() {
    clearTimeout(this.timer);
  }

  // Concurrent calls share one run.
  scan() {
    this.running ??= this.#scan().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  async #scan() {
    const settings = sourceSettings(this.store);
    const newListings = [];
    const baselineSources = new Set();
    // Listings found by the first scan of a newly added city are recorded without alerts too.
    const baselineIds = new Set();
    const yad2Cities = this.#yad2Cities();
    const newCities = new Set(
      yad2Cities.map((code) => Object.values(CITIES).find((c) => c.yad2 === code)?.name).filter((name) => name && !this.store.countBySourceAndCity('yad2', name)),
    );

    for (const source of SOURCE_ORDER) {
      const sourceConfig = settings[source];
      if (!sourceConfig.enabled) continue;
      if (source === 'telegram' && !sourceConfig.chats?.length && !config.mockSources) continue;
      if (source === 'facebook' && !sourceConfig.groups?.length && !config.mockSources) continue;

      const firstScan = this.store.countBySource(source) === 0;
      const runId = this.store.startRun(source);
      try {
        const isKnown = (id) => this.store.hasListing(id);
        const result = await this.fetchers[source](sourceConfig, { isKnown, cities: yad2Cities });
        const { items, errors } = Array.isArray(result) ? { items: result, errors: [] } : { items: result.posts, errors: result.errors ?? [] };
        let newCount = 0;
        for (const item of items) {
          // Earlier versions may have stored this post under another id.
          const storedId = isKnown(item.id) ? item.id : item.aliasIds?.find(isKnown);
          if (storedId) item.id = storedId;
          delete item.aliasIds;
          const listing = await this.#toListing(item, Boolean(storedId));
          if (!listing) continue;
          if (this.#save(listing)) {
            newCount++;
            newListings.push(listing);
            if (firstScan && !config.notifyOnFirstScan) baselineSources.add(source);
            else if (source === 'yad2' && newCities.has(listing.city) && !config.notifyOnFirstScan) baselineIds.add(listing.id);
          }
        }
        this.store.finishRun(runId, { ok: true, found: items.length, newCount, error: errors.length ? errors.join('; ') : null });
        this.log.log(`[${source}] found ${items.length}, new ${newCount}${errors.length ? ` (${errors.length} errors)` : ''}`);
      } catch (err) {
        this.log.error(`[${source}]`, err.message);
        this.store.finishRun(runId, { ok: false, error: err.message });
      }
    }

    // Map positions; address lookups continue in the background.
    this.geocoder?.locate(newListings)?.catch?.(() => {});
    const alerts = this.#matchNew(newListings, baselineSources, baselineIds);
    await this.#sendAlerts(alerts);
    this.store.pruneOlderThan(config.keepDays);
    this.lastScanAt = new Date().toISOString();
    return { newListings: newListings.length, alerts: alerts.length };
  }

  async #toListing(item, known) {
    if (item.source === 'yad2' || item.kind) return { ...item, fingerprint: fingerprint(item) };
    let listing = textPostToListing(item);
    // Claude only reads posts we haven't stored yet, to keep API usage low.
    if (!known && this.extract && listing.kind !== 'seeking') {
      try {
        listing = mergeExtraction(listing, await this.extract(item.text, { postedAt: item.postedAt }));
      } catch (err) {
        this.log.warn('LLM extraction failed:', err.message);
      }
    }
    return { ...listing, fingerprint: fingerprint(listing) };
  }

  // Returns true when the listing is new.
  #save(listing) {
    const existing = this.store.getListing(listing.id);
    if (!existing) {
      this.store.insertListing(listing);
      return true;
    }
    // Keep enriched fields (Yad2 item pages, Claude) from the first time we saw it
    // when a later scan lacks them. Posts parsed by the rules alone are re-parsed in
    // full, so parser fixes reach them.
    const merged = { ...listing };
    if (this.#keepsEarlierFields(listing)) {
      for (const [key, value] of Object.entries(existing)) if (merged[key] == null && value != null) merged[key] = value;
    }
    this.store.updateListing(merged);
    return false;
  }

  #keepsEarlierFields(listing) {
    return listing.source === 'yad2' || Boolean(this.extract);
  }

  // Re-parses stored Facebook/Telegram posts with the current rules and drops
  // matches they no longer fit (alerts already sent stay recorded).
  reparseStoredPosts() {
    if (this.extract) return 0;
    let changed = 0;
    for (const stored of this.store.listListings({ sinceDays: config.keepDays, limit: 100000 })) {
      if (!['facebook', 'telegram'].includes(stored.source) || !stored.text) continue;
      const listing = textPostToListing(stored);
      this.store.updateListing({ ...listing, fingerprint: fingerprint(listing) });
      changed++;
    }
    const listings = new Map(this.store.listListings({ sinceDays: config.keepDays, limit: 100000 }).map((l) => [l.id, l]));
    for (const search of this.store.listSearches()) {
      for (const id of this.store.matchedListingIds(search.id)) {
        const listing = listings.get(id);
        if (listing && !matchListing(listing, search.filters).match) this.store.removeUnnotifiedMatch(search.id, id);
      }
    }
    return changed;
  }

  // Yad2 city codes to scan: Tel Aviv always, other cities while an active search includes them.
  #yad2Cities() {
    const cities = new Set([config.yad2.city]);
    for (const search of this.store.listSearches()) {
      if (!search.active) continue;
      for (const key of searchCities(search.filters)) cities.add(CITIES[key].yad2);
    }
    return [...cities];
  }

  #matchNew(listings, baselineSources, baselineIds = new Set()) {
    const alerts = [];
    const searches = this.store.listSearches().filter((s) => s.active);
    for (const search of searches) {
      const announced = new Set();
      for (const listing of listings) {
        const result = matchListing(listing, search.filters);
        if (!result.match || !this.store.addMatch(search.id, listing.id)) continue;
        if (!search.notify || baselineSources.has(listing.source) || baselineIds.has(listing.id)) continue;
        // Same apartment already announced from another post/source.
        const duplicates = listing.fingerprint ? this.store.findByFingerprint(listing.fingerprint, listing.id) : [];
        if (this.store.wasNotified(search.id, duplicates) || announced.has(listing.fingerprint)) continue;
        if (listing.fingerprint) announced.add(listing.fingerprint);
        alerts.push({ search, listing, unknown: result.unknown });
      }
    }
    return alerts;
  }

  async #sendAlerts(alerts) {
    if (!alerts.length || !this.notifier?.configured()) return;
    // Each user gets their own searches' alerts, up to the per-scan limit.
    const byOwner = new Map();
    for (const alert of alerts) {
      const owner = alert.search.owner ?? null;
      if (!byOwner.has(owner)) byOwner.set(owner, []);
      byOwner.get(owner).push(alert);
    }
    const max = config.maxAlertsPerScan;
    for (const [owner, group] of byOwner) {
      const recipients = this.recipientsFor(owner);
      if (recipients && !recipients.length) continue; // this user hasn't connected Telegram yet
      const options = recipients ? { telegramChatIds: recipients } : undefined;
      for (const { search, listing, unknown } of group.slice(0, max)) {
        try {
          await this.notifier.send(formatListingMessage(listing, { searchName: search.name, unknown }), options);
          this.store.markNotified(search.id, listing.id);
        } catch (err) {
          this.log.error('Alert send failed:', err.message);
        }
      }
      if (group.length > max) {
        const link = config.publicUrl ? `\n${config.publicUrl}` : '';
        await this.notifier.send(`➕ ועוד ${group.length - max} התאמות חדשות – פתחו את האפליקציה כדי לראות את כולן.${link}`, options).catch(() => {});
      }
    }
  }

  // Fills matches for a new or edited search from what's already stored (no alerts).
  backfill(search) {
    for (const listing of this.store.listListings({ sinceDays: config.keepDays })) {
      if (matchListing(listing, search.filters).match) this.store.addMatch(search.id, listing.id, listing.firstSeenAt);
    }
  }
}
