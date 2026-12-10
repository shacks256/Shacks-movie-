import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import type { DashboardSection, LiveChannel, MediaItem, SeriesRecord, SeriesSeason } from '../src/types.ts';
import {
  CATALOG_MOVIES,
  CATALOG_SHA_IDS,
  DASHBOARD_SECTIONS,
  LEGACY_SERIES_TO_SHA,
  LIVE_CHANNELS,
  SERIES_CATALOG,
  generateUniqueShaId,
  resolveFallbackStreamUrl,
  resolveShaIdOrLegacy,
} from './data.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const STORE_PATH = path.resolve(__dirname, 'admin-store.json');

export interface AdminActivityEntry {
  id: string;
  action: string;
  target: string;
  at: string;
}

export interface AdminStoreData {
  adminPasswordHash: string | null;
  passwordUpdatedAt: string | null;
  addedMovies: MediaItem[];
  updatedMovies: Record<string, Partial<MediaItem>>;
  deletedMovieIds: string[];
  addedChannels: LiveChannel[];
  updatedChannels: Record<string, Partial<LiveChannel>>;
  deletedChannelIds: string[];
  activityLog: AdminActivityEntry[];
}

const DEFAULT_STORE: AdminStoreData = {
  adminPasswordHash: null,
  passwordUpdatedAt: null,
  addedMovies: [],
  updatedMovies: {},
  deletedMovieIds: [],
  addedChannels: [],
  updatedChannels: {},
  deletedChannelIds: [],
  activityLog: [],
};

let memoryCache: AdminStoreData | null = null;
let cachedEffectiveMovies: MediaItem[] | null = null;
let cachedEffectiveSeries: SeriesRecord[] | null = null;
let cachedAllMedia: MediaItem[] | null = null;
let cachedByIdMap: Map<string, MediaItem> | null = null;
let cachedSeriesByKeyMap: Map<string, SeriesRecord> | null = null;
let cachedSections: DashboardSection[] | null = null;

function invalidateCatalogCache(): void {
  cachedEffectiveMovies = null;
  cachedEffectiveSeries = null;
  cachedAllMedia = null;
  cachedByIdMap = null;
  cachedSeriesByKeyMap = null;
  cachedSections = null;
}

function normalizeStore(raw: Partial<AdminStoreData> | null | undefined): AdminStoreData {
  const usedIds = new Set<string>(CATALOG_SHA_IDS);
  const rawAdded = Array.isArray(raw?.addedMovies) ? raw.addedMovies : [];
  const addedMovies: MediaItem[] = rawAdded.map((m) => {
    const rawIdStr = String(m?.id ?? '').trim();
    const id = /^sha-\d{4,12}$/i.test(rawIdStr)
      ? rawIdStr.toLowerCase()
      : generateUniqueShaId(usedIds, rawIdStr ? `custom:${rawIdStr}` : undefined);
    usedIds.add(id);
    const isSeries = Boolean(m?.is_series) || m?.type === 'SERIES' || m?.media_type === 'serie';
    return {
      ...m,
      id,
      streamurl: `/stream/${id}`,
      downloadurl: `/download/${id}`,
      series_code: isSeries ? String(m?.series_code || id) : id,
    };
  });

  const updatedMovies: Record<string, Partial<MediaItem>> = {};
  if (raw?.updatedMovies && typeof raw.updatedMovies === 'object') {
    for (const [k, v] of Object.entries(raw.updatedMovies)) {
      const mappedKey = resolveShaIdOrLegacy(k);
      updatedMovies[mappedKey] = v;
    }
  }

  const deletedMovieIds = Array.isArray(raw?.deletedMovieIds)
    ? Array.from(
        new Set(
          raw.deletedMovieIds
            .map((id) => resolveShaIdOrLegacy(String(id)))
            .filter((s) => Boolean(s))
        )
      )
    : [];

  return {
    adminPasswordHash: typeof raw?.adminPasswordHash === 'string' ? raw.adminPasswordHash : null,
    passwordUpdatedAt: typeof raw?.passwordUpdatedAt === 'string' ? raw.passwordUpdatedAt : null,
    addedMovies,
    updatedMovies,
    deletedMovieIds,
    addedChannels: Array.isArray(raw?.addedChannels) ? raw.addedChannels : [],
    updatedChannels:
      raw?.updatedChannels && typeof raw.updatedChannels === 'object' ? raw.updatedChannels : {},
    deletedChannelIds: Array.isArray(raw?.deletedChannelIds)
      ? raw.deletedChannelIds.map(String)
      : [],
    activityLog: Array.isArray(raw?.activityLog) ? raw.activityLog.slice(0, 80) : [],
  };
}

/**
 * Optional persistence backend. When set (on Netlify, where the filesystem is
 * read-only), the admin store is loaded from and saved to it instead of the
 * local admin-store.json file.
 */
export interface AdminStorePersistence {
  load(): Promise<unknown>;
  save(data: AdminStoreData): void;
}

let persistence: AdminStorePersistence | null = null;

export async function useAdminStorePersistence(backend: AdminStorePersistence): Promise<void> {
  persistence = backend;
  const raw = await backend.load();
  memoryCache = normalizeStore(
    raw && typeof raw === 'object' ? (raw as Partial<AdminStoreData>) : DEFAULT_STORE
  );
  invalidateCatalogCache();
}

export function readAdminStore(): AdminStoreData {
  if (memoryCache) return memoryCache;
  try {
    if (fs.existsSync(STORE_PATH)) {
      const parsed = JSON.parse(fs.readFileSync(STORE_PATH, 'utf8')) as Partial<AdminStoreData>;
      memoryCache = normalizeStore(parsed);
      return memoryCache;
    }
  } catch {
    // Fallback cleanly to default empty overlay store
  }
  memoryCache = normalizeStore(DEFAULT_STORE);
  return memoryCache;
}

export function writeAdminStore(next: AdminStoreData): AdminStoreData {
  const normalized = normalizeStore(next);
  memoryCache = normalized;
  invalidateCatalogCache();
  if (persistence) {
    persistence.save(normalized);
    return normalized;
  }
  const tmpPath = `${STORE_PATH}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(normalized, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmpPath, STORE_PATH);
  return normalized;
}

export function recordAdminActivity(store: AdminStoreData, action: string, target: string): AdminStoreData {
  const entry: AdminActivityEntry = {
    id: crypto.randomBytes(6).toString('hex'),
    action,
    target: target.slice(0, 140),
    at: new Date().toISOString(),
  };
  return {
    ...store,
    activityLog: [entry, ...store.activityLog].slice(0, 60),
  };
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

export function verifyPasswordHash(password: string, storedHash: string): boolean {
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, hexHash] = parts;
  if (!salt || !hexHash) return false;
  try {
    const derived = crypto.scryptSync(password, salt, 64);
    const expected = Buffer.from(hexHash, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

export function safeTimingCompareSecret(input: string, secret: string): boolean {
  const a = crypto.createHash('sha256').update(input).digest();
  const b = crypto.createHash('sha256').update(secret).digest();
  return crypto.timingSafeEqual(a, b);
}

export function isValidHttpUrl(raw?: string): boolean {
  if (!raw || typeof raw !== 'string') return false;
  try {
    const u = new URL(raw.trim());
    return u.protocol === 'http:' || u.protocol === 'https:';
  } catch {
    return false;
  }
}

function slugifyTitle(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'series';
}

export function isBuiltinMovieId(id: string): boolean {
  const canonical = resolveShaIdOrLegacy(id);
  return CATALOG_MOVIES.some((m) => m.id === canonical);
}

export function normalizeNewMediaItem(
  raw: Partial<MediaItem>,
  existingIds: Set<string>
): MediaItem {
  const mergedUsed = new Set<string>([...CATALOG_SHA_IDS, ...existingIds]);
  const rawIdStr = String(raw.id || '').trim();
  let id: string;
  if (/^sha-\d{4,12}$/i.test(rawIdStr) && !mergedUsed.has(rawIdStr.toLowerCase())) {
    id = rawIdStr.toLowerCase();
  } else {
    id = generateUniqueShaId(
      mergedUsed,
      rawIdStr && !/^(0|undefined|null)$/i.test(rawIdStr) ? `custom:${rawIdStr}` : undefined
    );
  }

  const isSeries =
    Boolean(raw.is_series) ||
    raw.type === 'SERIES' ||
    raw.media_type === 'serie';
  const type: 'MOVIE' | 'SERIES' = isSeries ? 'SERIES' : 'MOVIE';
  const categoryId = String(raw.category_id || (isSeries ? '5' : '1')).trim() || '1';
  const cleanImage = isValidHttpUrl(raw.image) ? raw.image!.trim() : '';
  const cleanBackdrop = isValidHttpUrl(raw.backdrop) ? raw.backdrop!.trim() : cleanImage;
  const cleanPlayingUrl = isValidHttpUrl(raw.playingurl)
    ? raw.playingurl!.trim()
    : resolveFallbackStreamUrl(id, categoryId);

  return {
    id,
    title: String(raw.title || `Untitled #${id}`).trim(),
    vj: String(raw.vj || 'VJ Junior').trim() || 'VJ Junior',
    category_id: categoryId,
    category_name:
      String(raw.category_name || (isSeries ? 'TV Series' : 'Movies')).trim() || 'Movies',
    duration: String(raw.duration || (isSeries ? '00h 48m' : '01h 32m')).trim(),
    size: String(raw.size || '850 MB').trim(),
    image: cleanImage,
    backdrop: cleanBackdrop,
    playingurl: cleanPlayingUrl,
    streamurl: `/stream/${id}`,
    downloadurl: `/download/${id}`,
    description:
      String(raw.description || '').trim() ||
      `Added to UG SHACKS Movie API (${id}).`,
    type,
    media_type: isSeries ? 'serie' : 'movie',
    is_series: isSeries,
    series_code: isSeries ? String(raw.series_code || id).trim() || id : id,
    ...(raw.series_title ? { series_title: String(raw.series_title).trim() } : {}),
    ...(raw.season !== undefined && Number.isFinite(Number(raw.season))
      ? { season: Number(raw.season) }
      : {}),
    ...(raw.episode !== undefined && Number.isFinite(Number(raw.episode))
      ? { episode: Number(raw.episode) }
      : {}),
    ...(raw.code ? { code: String(raw.code).trim() } : {}),
    quality: String(raw.quality || '1080p HD').trim(),
    timestamp: raw.timestamp || new Date().toISOString(),
  };
}

export function getEffectiveCatalogMovies(): MediaItem[] {
  if (cachedEffectiveMovies) return cachedEffectiveMovies;
  const store = readAdminStore();
  const deleted = new Set<string>(store.deletedMovieIds);
  const byId = new Map<string, MediaItem>();

  for (const item of store.addedMovies) {
    if (deleted.has(item.id)) continue;
    const patch = store.updatedMovies[item.id];
    byId.set(item.id, patch ? { ...item, ...patch, id: item.id } : item);
  }

  for (const base of CATALOG_MOVIES) {
    if (deleted.has(base.id) || byId.has(base.id)) continue;
    const patch = store.updatedMovies[base.id];
    byId.set(base.id, patch ? { ...base, ...patch, id: base.id } : base);
  }

  cachedEffectiveMovies = Array.from(byId.values());
  return cachedEffectiveMovies;
}

export function getEffectiveSeriesCatalog(): SeriesRecord[] {
  if (cachedEffectiveSeries) return cachedEffectiveSeries;
  const store = readAdminStore();
  const deleted = new Set<string>(store.deletedMovieIds);
  const effectiveMovies = getEffectiveCatalogMovies();

  const groupMap = new Map<string, MediaItem[]>();
  const seenIdsPerSeries = new Map<string, Set<string>>();

  const pushEp = (rawEp: MediaItem) => {
    if (deleted.has(rawEp.id)) return;
    const patch = store.updatedMovies[rawEp.id];
    const merged: MediaItem = patch ? { ...rawEp, ...patch, id: rawEp.id } : rawEp;
    if (!merged.is_series && merged.type !== 'SERIES') return;
    const key = String(merged.series_code || merged.id).trim();
    let seen = seenIdsPerSeries.get(key);
    if (!seen) {
      seen = new Set<string>();
      seenIdsPerSeries.set(key, seen);
    }
    if (seen.has(merged.id)) return;
    seen.add(merged.id);
    const list = groupMap.get(key) || [];
    list.push(merged);
    groupMap.set(key, list);
  };

  for (const series of SERIES_CATALOG) {
    for (const season of series.seasons) {
      for (const ep of season.episodes) {
        pushEp(ep);
      }
    }
  }

  for (const item of effectiveMovies) {
    if (item.is_series || item.type === 'SERIES') {
      pushEp(item);
    }
  }

  const usedSlugs = new Set<string>();
  const keyMap = new Map<string, SeriesRecord>();

  cachedEffectiveSeries = Array.from(groupMap.entries()).map(([seriesCode, rawEps]) => {
    const sorted = [...rawEps].sort((a, b) => {
      const sa = a.season ?? 1;
      const sb = b.season ?? 1;
      if (sa !== sb) return sa - sb;
      const ea = a.episode ?? 1;
      const eb = b.episode ?? 1;
      if (ea !== eb) return ea - eb;
      return a.id.localeCompare(b.id);
    });

    const lead = sorted[0];
    const leadImage = sorted.find((e) => Boolean(e.image))?.image || '';
    const cleanTitle =
      (lead.series_title || lead.title)
        .replace(/\s+—\s+S\d+E\d+$/i, '')
        .replace(/\s+\d+$/, '')
        .trim() || lead.title;

    let slug = slugifyTitle(cleanTitle);
    if (usedSlugs.has(slug)) {
      slug = `${slug}-${seriesCode}`;
    }
    usedSlugs.add(slug);

    const seasonMap = new Map<number, MediaItem[]>();
    sorted.forEach((ep, idx) => {
      const sNum = ep.season && ep.season > 0 ? ep.season : 1;
      const eNum = ep.episode && ep.episode > 0 ? ep.episode : idx + 1;
      const code = ep.code || `S${String(sNum).padStart(2, '0')}E${String(eNum).padStart(2, '0')}`;
      const normalizedEp: MediaItem = {
        ...ep,
        image: ep.image || leadImage,
        backdrop: ep.backdrop || ep.image || leadImage,
        streamurl: `/stream/${ep.id}`,
        downloadurl: `/download/${ep.id}`,
        series_title: cleanTitle,
        season: sNum,
        episode: eNum,
        code,
        type: 'SERIES',
        media_type: 'serie',
        is_series: true,
        series_code: seriesCode,
      };
      const arr = seasonMap.get(sNum) || [];
      arr.push(normalizedEp);
      seasonMap.set(sNum, arr);
    });

    const seasons: SeriesSeason[] = Array.from(seasonMap.entries())
      .sort((a, b) => a[0] - b[0])
      .map(([seasonNum, eps]) => ({
        season: seasonNum,
        title: `${cleanTitle} — Season ${seasonNum}`,
        series_code: seriesCode,
        image: eps.find((e) => Boolean(e.image))?.image || leadImage,
        vj: eps[0]?.vj || lead.vj,
        count: eps.length,
        episodes: eps,
      }));

    const allEps = seasons.flatMap((s) => s.episodes);

    const record: SeriesRecord = {
      title: cleanTitle,
      slug,
      series_code: seriesCode,
      series_codes: [seriesCode],
      season_count: seasons.length,
      episode_count: allEps.length,
      count: allEps.length,
      image: leadImage,
      vj: lead.vj,
      description: lead.description,
      seasons,
    };

    keyMap.set(seriesCode.toLowerCase(), record);
    keyMap.set(slug.toLowerCase(), record);
    keyMap.set(cleanTitle.toLowerCase(), record);
    for (const ep of allEps) {
      keyMap.set(ep.id.toLowerCase(), record);
    }

    return record;
  });

  cachedSeriesByKeyMap = keyMap;
  return cachedEffectiveSeries;
}

export function getEffectiveAllMediaItems(): MediaItem[] {
  if (cachedAllMedia) return cachedAllMedia;
  const map = new Map<string, MediaItem>();
  for (const m of getEffectiveCatalogMovies()) {
    map.set(m.id, m);
  }
  for (const s of getEffectiveSeriesCatalog()) {
    for (const season of s.seasons) {
      for (const ep of season.episodes) {
        if (!map.has(ep.id)) {
          map.set(ep.id, ep);
        }
      }
    }
  }
  cachedByIdMap = map;
  cachedAllMedia = Array.from(map.values());
  return cachedAllMedia;
}

export function findEffectiveMediaById(rawId: string): MediaItem | undefined {
  if (!cachedByIdMap) getEffectiveAllMediaItems();
  const trimmed = String(rawId || '').trim();
  if (!trimmed) return undefined;
  return (
    cachedByIdMap?.get(trimmed.toLowerCase()) ||
    cachedByIdMap?.get(trimmed) ||
    cachedByIdMap?.get(resolveShaIdOrLegacy(trimmed))
  );
}

export function findEffectiveSeriesByKey(rawKey: string): SeriesRecord | undefined {
  const key = rawKey.trim().toLowerCase();
  if (!key) return undefined;
  if (!cachedSeriesByKeyMap) getEffectiveSeriesCatalog();
  const mappedSeries = LEGACY_SERIES_TO_SHA.get(rawKey.trim())?.toLowerCase();
  const mappedMovie = resolveShaIdOrLegacy(rawKey.trim()).toLowerCase();
  return (
    cachedSeriesByKeyMap?.get(key) ||
    (mappedSeries ? cachedSeriesByKeyMap?.get(mappedSeries) : undefined) ||
    (mappedMovie ? cachedSeriesByKeyMap?.get(mappedMovie) : undefined)
  );
}

export function getEffectiveDashboardSections(): DashboardSection[] {
  if (cachedSections) return cachedSections;
  const movies = getEffectiveCatalogMovies();
  cachedSections = DASHBOARD_SECTIONS.map((sec) => {
    if (sec.id === 4 || sec.id === 18 || sec.id === 20 || sec.id === 6 || sec.id === 22) {
      return { ...sec, count: Math.min(15, movies.length) };
    }
    if (sec.id === 17 || sec.id === 1 || sec.id === 23) {
      return sec;
    }
    const label = sec.category.toLowerCase();
    const matched = movies.filter((m) => m.category_name.toLowerCase().includes(label)).length;
    return { ...sec, count: matched > 0 ? matched : sec.count };
  });
  return cachedSections;
}

export function getEffectiveLiveChannels(): LiveChannel[] {
  const store = readAdminStore();
  const deleted = new Set(store.deletedChannelIds);
  const byId = new Map<string, LiveChannel>();

  for (const ch of store.addedChannels) {
    if (deleted.has(ch.id)) continue;
    const patch = store.updatedChannels[ch.id];
    byId.set(ch.id, patch ? { ...ch, ...patch, id: ch.id } : ch);
  }
  for (const base of LIVE_CHANNELS) {
    if (deleted.has(base.id) || byId.has(base.id)) continue;
    const patch = store.updatedChannels[base.id];
    byId.set(base.id, patch ? { ...base, ...patch, id: base.id } : base);
  }

  return Array.from(byId.values());
}

export interface AdminMediaRow extends MediaItem {
  origin: 'custom' | 'edited' | 'builtin';
}

export function getAdminCatalogRows(): AdminMediaRow[] {
  const store = readAdminStore();
  const addedIds = new Set(store.addedMovies.map((m) => m.id));
  const editedIds = new Set(Object.keys(store.updatedMovies));

  return getEffectiveCatalogMovies().map((item) => ({
    ...item,
    origin: addedIds.has(item.id)
      ? 'custom'
      : editedIds.has(item.id)
        ? 'edited'
        : 'builtin',
  }));
}

export function getDeletedBuiltinMovies(): MediaItem[] {
  const store = readAdminStore();
  const deletedSet = new Set(store.deletedMovieIds);
  return CATALOG_MOVIES.filter((m) => deletedSet.has(m.id));
}
