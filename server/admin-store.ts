import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import type { DashboardSection, LiveChannel, MediaItem, SeriesRecord, SeriesSeason } from '../src/types.ts';
import {
  CATALOG_MOVIES,
  DASHBOARD_SECTIONS,
  LIVE_CHANNELS,
  SERIES_CATALOG,
  resolveFallbackStreamUrl,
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
  deletedMovieIds: number[];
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

function normalizeStore(raw: Partial<AdminStoreData> | null | undefined): AdminStoreData {
  return {
    adminPasswordHash: typeof raw?.adminPasswordHash === 'string' ? raw.adminPasswordHash : null,
    passwordUpdatedAt: typeof raw?.passwordUpdatedAt === 'string' ? raw.passwordUpdatedAt : null,
    addedMovies: Array.isArray(raw?.addedMovies) ? raw.addedMovies : [],
    updatedMovies:
      raw?.updatedMovies && typeof raw.updatedMovies === 'object' ? raw.updatedMovies : {},
    deletedMovieIds: Array.isArray(raw?.deletedMovieIds)
      ? raw.deletedMovieIds.map(Number).filter((n) => Number.isFinite(n))
      : [],
    addedChannels: Array.isArray(raw?.addedChannels) ? raw.addedChannels : [],
    updatedChannels:
      raw?.updatedChannels && typeof raw.updatedChannels === 'object' ? raw.updatedChannels : {},
    deletedChannelIds: Array.isArray(raw?.deletedChannelIds)
      ? raw.deletedChannelIds.map(String)
      : [],
    activityLog: Array.isArray(raw?.activityLog) ? raw.activityLog.slice(0, 80) : [],
  };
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

export function isBuiltinMovieId(id: number): boolean {
  return CATALOG_MOVIES.some((m) => m.id === id);
}

export function normalizeNewMediaItem(
  raw: Partial<MediaItem>,
  existingIds: Set<number>
): MediaItem {
  let id = Number(raw.id);
  if (!Number.isFinite(id) || id <= 0) {
    let candidate = 70000 + Math.floor(Math.random() * 25000);
    while (existingIds.has(candidate)) {
      candidate += 1;
    }
    id = candidate;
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
    description:
      String(raw.description || '').trim() ||
      `Added to UG SHACKS Movie API (${id}).`,
    type,
    media_type: isSeries ? 'serie' : 'movie',
    is_series: isSeries,
    series_code: String(raw.series_code || id).trim() || String(id),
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
  const store = readAdminStore();
  const deleted = new Set<number>(store.deletedMovieIds);
  const byId = new Map<number, MediaItem>();

  for (const item of store.addedMovies) {
    if (deleted.has(item.id)) continue;
    const patch = store.updatedMovies[String(item.id)];
    byId.set(item.id, patch ? { ...item, ...patch, id: item.id } : item);
  }

  for (const base of CATALOG_MOVIES) {
    if (deleted.has(base.id) || byId.has(base.id)) continue;
    const patch = store.updatedMovies[String(base.id)];
    byId.set(base.id, patch ? { ...base, ...patch, id: base.id } : base);
  }

  return Array.from(byId.values());
}

export function getEffectiveSeriesCatalog(): SeriesRecord[] {
  const store = readAdminStore();
  const deleted = new Set<number>(store.deletedMovieIds);
  const effectiveMovies = getEffectiveCatalogMovies();

  const groupMap = new Map<string, MediaItem[]>();

  const pushEp = (rawEp: MediaItem) => {
    if (deleted.has(rawEp.id)) return;
    const patch = store.updatedMovies[String(rawEp.id)];
    const merged: MediaItem = patch ? { ...rawEp, ...patch, id: rawEp.id } : rawEp;
    if (!merged.is_series && merged.type !== 'SERIES') return;
    const key = String(merged.series_code || merged.id).trim();
    const list = groupMap.get(key) || [];
    if (!list.some((x) => x.id === merged.id)) {
      list.push(merged);
    }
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
  return Array.from(groupMap.entries()).map(([seriesCode, rawEps]) => {
    const sorted = [...rawEps].sort((a, b) => {
      const sa = a.season ?? 1;
      const sb = b.season ?? 1;
      if (sa !== sb) return sa - sb;
      const ea = a.episode ?? a.id;
      const eb = b.episode ?? b.id;
      return ea - eb;
    });

    const lead = sorted[0];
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
        image: eps[0]?.image || lead.image,
        vj: eps[0]?.vj || lead.vj,
        count: eps.length,
        episodes: eps,
      }));

    const allEps = seasons.flatMap((s) => s.episodes);

    return {
      title: cleanTitle,
      slug,
      series_code: seriesCode,
      series_codes: [seriesCode],
      season_count: seasons.length,
      episode_count: allEps.length,
      count: allEps.length,
      image: lead.image,
      vj: lead.vj,
      description: lead.description,
      seasons,
    };
  });
}

export function getEffectiveAllMediaItems(): MediaItem[] {
  const map = new Map<number, MediaItem>();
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
  return Array.from(map.values());
}

export function getEffectiveDashboardSections(): DashboardSection[] {
  const movies = getEffectiveCatalogMovies();
  return DASHBOARD_SECTIONS.map((sec) => {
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
  const editedIds = new Set(Object.keys(store.updatedMovies).map(Number));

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
