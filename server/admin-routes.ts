import crypto from 'crypto';
import express, { type NextFunction, type Request, type Response, Router } from 'express';
import type { LiveChannel, MediaItem } from '../src/types.ts';
import { extractCandidatesFromJsonPayload, scrapeTargetUrl } from './admin-scraper.ts';
import {
  type AdminStoreData,
  getAdminCatalogRows,
  getDeletedBuiltinMovies,
  getEffectiveAllMediaItems,
  getEffectiveCatalogMovies,
  getEffectiveLiveChannels,
  getEffectiveSeriesCatalog,
  hashPassword,
  isBuiltinMovieId,
  isValidHttpUrl,
  normalizeNewMediaItem,
  readAdminStore,
  recordAdminActivity,
  safeTimingCompareSecret,
  verifyPasswordHash,
  writeAdminStore,
} from './admin-store.ts';
import { LIVE_CHANNELS, resolveShaIdOrLegacy } from './data.ts';

const SAFE_ADMIN_ID_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;

const RUNTIME_SESSION_SECRET = crypto.randomBytes(32).toString('hex');
const TOKEN_TTL_MS = 8 * 60 * 60 * 1000;
const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const MAX_LOGIN_FAILURES = 8;

const loginFailuresByIp = new Map<string, { count: number; resetAt: number }>();

function getSessionSecret(): string {
  return process.env.ADMIN_SESSION_SECRET?.trim() || RUNTIME_SESSION_SECRET;
}

function getEnvAdminPassword(): string {
  return process.env.ADMIN_PASSWORD?.trim() || '';
}

function getAuthState(): { configured: boolean; mode: 'env' | 'store' | 'setup' } {
  if (getEnvAdminPassword()) {
    return { configured: true, mode: 'env' };
  }
  const store = readAdminStore();
  if (store.adminPasswordHash) {
    return { configured: true, mode: 'store' };
  }
  return { configured: false, mode: 'setup' };
}

function signAdminToken(): string {
  const payloadObj = {
    role: 'admin',
    iat: Date.now(),
    exp: Date.now() + TOKEN_TTL_MS,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
  const sigB64 = crypto
    .createHmac('sha256', getSessionSecret())
    .update(payloadB64)
    .digest('base64url');
  return `${payloadB64}.${sigB64}`;
}

function verifyAdminToken(token: string): boolean {
  if (!token || typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [payloadB64, sigB64] = parts;
  if (!payloadB64 || !sigB64) return false;

  const expectedSig = crypto
    .createHmac('sha256', getSessionSecret())
    .update(payloadB64)
    .digest('base64url');

  const bufA = Buffer.from(sigB64, 'utf8');
  const bufB = Buffer.from(expectedSig, 'utf8');
  if (bufA.length !== bufB.length || !crypto.timingSafeEqual(bufA, bufB)) {
    return false;
  }

  try {
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8')) as {
      role?: string;
      exp?: number;
    };
    return payload.role === 'admin' && typeof payload.exp === 'number' && payload.exp > Date.now();
  } catch {
    return false;
  }
}

function extractBearerToken(req: Request): string {
  const auth = String(req.headers.authorization || '').trim();
  if (!auth.toLowerCase().startsWith('bearer ')) return '';
  return auth.slice(7).trim();
}

function getRequesterIp(req: Request): string {
  const fwd = (req.headers['x-forwarded-for'] as string | undefined)?.split(',')[0]?.trim();
  return fwd || req.ip || req.socket.remoteAddress || 'unknown';
}

function checkLoginRateLimit(ip: string): { allowed: boolean; retryAfterSec?: number } {
  const entry = loginFailuresByIp.get(ip);
  const now = Date.now();
  if (!entry || entry.resetAt <= now) {
    return { allowed: true };
  }
  if (entry.count >= MAX_LOGIN_FAILURES) {
    return { allowed: false, retryAfterSec: Math.ceil((entry.resetAt - now) / 1000) };
  }
  return { allowed: true };
}

function recordLoginFailure(ip: string): void {
  const now = Date.now();
  const entry = loginFailuresByIp.get(ip);
  if (!entry || entry.resetAt <= now) {
    if (loginFailuresByIp.size > 1000) loginFailuresByIp.clear();
    loginFailuresByIp.set(ip, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
  } else {
    entry.count += 1;
  }
}

export interface AdminRouterCallbacks {
  getPublicOrigin: (req: Request) => string;
  onCatalogMutated: (removedIds?: string[], removedChannelIds?: string[]) => void;
}

export function createAdminRouter({ getPublicOrigin, onCatalogMutated }: AdminRouterCallbacks): Router {
  const router = Router();

  // Strict non-wildcard CORS & no-store headers for authenticated admin routes
  router.use((req: Request, res: Response, next: NextFunction) => {
    const reqOrigin = req.headers.origin;
    const expectedOrigin = getPublicOrigin(req);

    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('X-Robots-Tag', 'noindex, nofollow');

    if (reqOrigin) {
      let sameHost = reqOrigin === expectedOrigin;
      if (!sameHost) {
        try {
          const oUrl = new URL(reqOrigin);
          const eUrl = new URL(expectedOrigin);
          sameHost = oUrl.host === eUrl.host;
        } catch {
          sameHost = false;
        }
      }
      if (!sameHost) {
        res.status(403).json({ error: 'Cross-origin admin access denied' });
        return;
      }
      res.setHeader('Access-Control-Allow-Origin', reqOrigin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    }

    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  });

  router.use(express.json({ limit: '4mb' }));

  const requireAdmin = (req: Request, res: Response, next: NextFunction) => {
    const token = extractBearerToken(req);
    if (!verifyAdminToken(token)) {
      res.status(401).json({ error: 'Unauthorized. Please unlock the admin panel.' });
      return;
    }
    next();
  };

  router.get('/auth/status', (req: Request, res: Response) => {
    const state = getAuthState();
    const token = extractBearerToken(req);
    res.json({
      configured: state.configured,
      mode: state.mode,
      authenticated: verifyAdminToken(token),
    });
  });

  router.post('/setup', (req: Request, res: Response) => {
    const state = getAuthState();
    if (state.configured) {
      res.status(409).json({ error: 'Admin password is already configured. Please sign in.' });
      return;
    }

    const password = String(req.body?.password || '');
    if (password.length < 6) {
      res.status(400).json({ error: 'Password must be at least 6 characters.' });
      return;
    }

    let store = readAdminStore();
    store = {
      ...store,
      adminPasswordHash: hashPassword(password),
      passwordUpdatedAt: new Date().toISOString(),
    };
    store = recordAdminActivity(store, 'ADMIN_SETUP', 'Configured admin password');
    writeAdminStore(store);

    const token = signAdminToken();
    res.json({ ok: true, token, mode: 'store' });
  });

  router.post('/login', (req: Request, res: Response) => {
    const ip = getRequesterIp(req);
    const limit = checkLoginRateLimit(ip);
    if (!limit.allowed) {
      res.status(429).json({
        error: `Too many failed attempts. Wait ${limit.retryAfterSec || 60}s before retrying.`,
      });
      return;
    }

    const state = getAuthState();
    if (!state.configured) {
      res.status(400).json({ error: 'Admin password has not been set up yet.' });
      return;
    }

    const password = String(req.body?.password || '');
    if (!password) {
      res.status(400).json({ error: 'Password is required.' });
      return;
    }

    let valid = false;
    const envSecret = getEnvAdminPassword();
    if (envSecret) {
      valid = safeTimingCompareSecret(password, envSecret);
    } else {
      const store = readAdminStore();
      if (store.adminPasswordHash) {
        valid = verifyPasswordHash(password, store.adminPasswordHash);
      }
    }

    if (!valid) {
      recordLoginFailure(ip);
      res.status(401).json({ error: 'Incorrect admin password.' });
      return;
    }

    loginFailuresByIp.delete(ip);
    const token = signAdminToken();
    res.json({ ok: true, token, mode: state.mode });
  });

  router.post('/password', requireAdmin, (req: Request, res: Response) => {
    if (getEnvAdminPassword()) {
      res.status(400).json({
        error: 'Admin password is managed by server environment variable ADMIN_PASSWORD.',
      });
      return;
    }

    const currentPassword = String(req.body?.currentPassword || '');
    const newPassword = String(req.body?.newPassword || '');
    if (newPassword.length < 6) {
      res.status(400).json({ error: 'New password must be at least 6 characters.' });
      return;
    }

    let store = readAdminStore();
    if (!store.adminPasswordHash || !verifyPasswordHash(currentPassword, store.adminPasswordHash)) {
      res.status(401).json({ error: 'Current password is incorrect.' });
      return;
    }

    store = {
      ...store,
      adminPasswordHash: hashPassword(newPassword),
      passwordUpdatedAt: new Date().toISOString(),
    };
    store = recordAdminActivity(store, 'PASSWORD_CHANGED', 'Updated admin password');
    writeAdminStore(store);

    res.json({ ok: true });
  });

  router.get('/overview', requireAdmin, (_req: Request, res: Response) => {
    const store = readAdminStore();
    const movies = getEffectiveCatalogMovies();
    const series = getEffectiveSeriesCatalog();
    const channels = getEffectiveLiveChannels();
    const standaloneMovies = movies.filter((m) => !m.is_series && m.type !== 'SERIES').length;
    const totalEpisodes = series.reduce((acc, s) => acc + s.episode_count, 0);

    const catMap = new Map<string, number>();
    const vjMap = new Map<string, number>();
    for (const m of movies) {
      const cat = (m.category_name || 'Movies').split('/').pop()?.trim() || 'Movies';
      catMap.set(cat, (catMap.get(cat) || 0) + 1);
      const vj = (m.vj || 'VJ Junior').trim();
      vjMap.set(vj, (vjMap.get(vj) || 0) + 1);
    }

    const categories = Array.from(catMap.entries())
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 12);

    const vjs = Array.from(vjMap.entries())
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 12);

    res.json({
      stats: {
        totalItems: movies.length,
        standaloneMovies,
        seriesGroups: series.length,
        totalEpisodes,
        liveChannels: channels.length,
        customAdded: store.addedMovies.length,
        editedCount: Object.keys(store.updatedMovies).length,
        deletedCount: store.deletedMovieIds.length,
      },
      categories,
      vjs,
      deletedMovies: getDeletedBuiltinMovies().map((m) => ({
        id: m.id,
        title: m.title,
        vj: m.vj,
        category_name: m.category_name,
      })),
      activityLog: store.activityLog.slice(0, 25),
      authMode: getAuthState().mode,
      passwordUpdatedAt: store.passwordUpdatedAt,
    });
  });

  router.get('/movies', requireAdmin, (req: Request, res: Response) => {
    const q = String(req.query.q || '').trim().toLowerCase();
    const typeFilter = String(req.query.type || 'all').trim().toLowerCase();
    const vjFilter = String(req.query.vj || 'all').trim().toLowerCase();
    const categoryFilter = String(req.query.category || 'all').trim().toLowerCase();
    const page = Math.max(1, Number(req.query.page || 1));
    const limit = Math.min(100, Math.max(10, Number(req.query.limit || 25)));

    const allRows = getAdminCatalogRows();
    const categorySet = new Set<string>();
    const vjSet = new Set<string>();
    for (const row of allRows) {
      if (row.category_name) {
        row.category_name.split('/').forEach((p) => {
          const clean = p.trim();
          if (clean) categorySet.add(clean);
        });
      }
      if (row.vj?.trim()) vjSet.add(row.vj.trim());
    }

    const filtered = allRows.filter((row) => {
      if (typeFilter === 'movie' && (row.is_series || row.type === 'SERIES')) return false;
      if (typeFilter === 'series' && !row.is_series && row.type !== 'SERIES') return false;
      if (typeFilter === 'custom' && row.origin !== 'custom') return false;
      if (typeFilter === 'edited' && row.origin !== 'edited') return false;

      if (vjFilter !== 'all' && row.vj.trim().toLowerCase() !== vjFilter) return false;
      if (
        categoryFilter !== 'all' &&
        !row.category_name.toLowerCase().includes(categoryFilter)
      ) {
        return false;
      }

      if (q) {
        const hit =
          row.title.toLowerCase().includes(q) ||
          row.vj.toLowerCase().includes(q) ||
          row.category_name.toLowerCase().includes(q) ||
          row.description.toLowerCase().includes(q) ||
          String(row.id).includes(q) ||
          String(row.series_code || '').includes(q);
        if (!hit) return false;
      }
      return true;
    });

    const total = filtered.length;
    const totalPages = Math.max(1, Math.ceil(total / limit));
    const safePage = Math.min(page, totalPages);
    const start = (safePage - 1) * limit;
    const items = filtered.slice(start, start + limit);

    res.json({
      total,
      page: safePage,
      limit,
      totalPages,
      items,
      deletedItems: getDeletedBuiltinMovies(),
      facets: {
        categories: Array.from(categorySet).sort(),
        vjs: Array.from(vjSet).sort(),
      },
    });
  });

  router.post('/movies', requireAdmin, (req: Request, res: Response) => {
    const incomingList: Partial<MediaItem>[] = Array.isArray(req.body?.items)
      ? req.body.items
      : [req.body];

    if (incomingList.length === 0 || incomingList.length > 500) {
      res.status(400).json({ error: 'Provide between 1 and 500 items per request.' });
      return;
    }

    let store = readAdminStore();
    const existingAll = getEffectiveCatalogMovies();
    const existingIds = new Set<string>(existingAll.map((m) => m.id));
    const existingTitleVj = new Set<string>(
      existingAll.map((m) => `${m.title.trim().toLowerCase()}|${m.vj.trim().toLowerCase()}`)
    );

    const added: MediaItem[] = [];
    const skipped: Array<{ title: string; reason: string }> = [];

    for (const raw of incomingList) {
      if (!raw || typeof raw !== 'object' || !String(raw.title || '').trim()) {
        skipped.push({ title: '(empty)', reason: 'Missing title' });
        continue;
      }
      if (raw.image && !isValidHttpUrl(String(raw.image))) {
        skipped.push({ title: String(raw.title), reason: 'Invalid poster image URL' });
        continue;
      }
      if (raw.playingurl && !isValidHttpUrl(String(raw.playingurl))) {
        skipped.push({ title: String(raw.title), reason: 'Invalid stream URL (must be http/https)' });
        continue;
      }

      const explicitIdRaw = String(raw.id || '').trim();
      const explicitCanonical = explicitIdRaw ? resolveShaIdOrLegacy(explicitIdRaw) : '';
      if (explicitCanonical && existingIds.has(explicitCanonical)) {
        skipped.push({ title: String(raw.title), reason: `ID ${explicitCanonical} already exists` });
        continue;
      }

      const norm = normalizeNewMediaItem(raw, existingIds);
      const sig = `${norm.title.toLowerCase()}|${norm.vj.toLowerCase()}`;
      if (existingTitleVj.has(sig)) {
        skipped.push({
          title: norm.title,
          reason: `Already in catalog (${norm.vj})`,
        });
        continue;
      }

      existingIds.add(norm.id);
      existingTitleVj.add(sig);
      added.push(norm);
    }

    if (added.length > 0) {
      const addedIdSet = new Set(added.map((a) => a.id));
      store = {
        ...store,
        addedMovies: [...added, ...store.addedMovies],
        deletedMovieIds: store.deletedMovieIds.filter((id) => !addedIdSet.has(id)),
      };
      store = recordAdminActivity(
        store,
        added.length === 1 ? 'ADD_MOVIE' : 'BULK_IMPORT',
        added.length === 1
          ? `${added[0].title} (${added[0].id})`
          : `Imported ${added.length} titles`
      );
      writeAdminStore(store);
      onCatalogMutated();
    }

    res.status(added.length > 0 ? 201 : 200).json({
      ok: true,
      addedCount: added.length,
      skippedCount: skipped.length,
      added,
      skipped,
    });
  });

  router.patch('/movies/:id', requireAdmin, (req: Request, res: Response) => {
    const rawParamId = String(req.params.id || '').trim();
    if (!SAFE_ADMIN_ID_REGEX.test(rawParamId)) {
      res.status(400).json({ error: 'Invalid movie ID' });
      return;
    }
    const id = resolveShaIdOrLegacy(rawParamId);

    const exists = getEffectiveAllMediaItems().find((m) => m.id === id);
    if (!exists) {
      res.status(404).json({ error: `Media #${id} not found` });
      return;
    }

    const body = req.body || {};
    if (body.image !== undefined && body.image !== '' && !isValidHttpUrl(String(body.image))) {
      res.status(400).json({ error: 'Poster image URL must start with http:// or https://' });
      return;
    }
    if (
      body.playingurl !== undefined &&
      body.playingurl !== '' &&
      !isValidHttpUrl(String(body.playingurl))
    ) {
      res.status(400).json({ error: 'Stream URL must start with http:// or https://' });
      return;
    }

    const patch: Partial<MediaItem> = {};
    if (typeof body.title === 'string' && body.title.trim()) patch.title = body.title.trim();
    if (typeof body.vj === 'string' && body.vj.trim()) patch.vj = body.vj.trim();
    if (typeof body.category_id === 'string' && body.category_id.trim()) {
      patch.category_id = body.category_id.trim();
    }
    if (typeof body.category_name === 'string' && body.category_name.trim()) {
      patch.category_name = body.category_name.trim();
    }
    if (typeof body.duration === 'string' && body.duration.trim()) {
      patch.duration = body.duration.trim();
    }
    if (typeof body.size === 'string' && body.size.trim()) patch.size = body.size.trim();
    if (typeof body.quality === 'string' && body.quality.trim()) patch.quality = body.quality.trim();
    if (typeof body.description === 'string') patch.description = body.description.trim();
    if (typeof body.image === 'string') {
      patch.image = body.image.trim();
      patch.backdrop = body.image.trim();
    }
    if (typeof body.playingurl === 'string' && body.playingurl.trim()) {
      patch.playingurl = body.playingurl.trim();
    }
    if (typeof body.is_series === 'boolean') {
      patch.is_series = body.is_series;
      patch.type = body.is_series ? 'SERIES' : 'MOVIE';
      patch.media_type = body.is_series ? 'serie' : 'movie';
    }
    if (typeof body.series_code === 'string' && body.series_code.trim()) {
      patch.series_code = body.series_code.trim();
    }
    if (typeof body.series_title === 'string') {
      patch.series_title = body.series_title.trim();
    }
    if (body.season !== undefined && Number.isFinite(Number(body.season))) {
      patch.season = Number(body.season);
    }
    if (body.episode !== undefined && Number.isFinite(Number(body.episode))) {
      patch.episode = Number(body.episode);
    }

    let store = readAdminStore();
    const customIdx = store.addedMovies.findIndex((m) => m.id === id);
    if (customIdx >= 0) {
      const nextAdded = [...store.addedMovies];
      nextAdded[customIdx] = { ...nextAdded[customIdx], ...patch, id };
      store = { ...store, addedMovies: nextAdded };
    } else {
      store = {
        ...store,
        updatedMovies: {
          ...store.updatedMovies,
          [String(id)]: {
            ...(store.updatedMovies[String(id)] || {}),
            ...patch,
          },
        },
      };
    }

    store = recordAdminActivity(store, 'EDIT_MOVIE', `${patch.title || exists.title} (#${id})`);
    writeAdminStore(store);
    onCatalogMutated();

    const updated = getEffectiveAllMediaItems().find((m) => m.id === id);
    res.json({ ok: true, item: updated });
  });

  router.delete('/movies/:id', requireAdmin, (req: Request, res: Response) => {
    const rawParamId = String(req.params.id || '').trim();
    if (!SAFE_ADMIN_ID_REGEX.test(rawParamId)) {
      res.status(400).json({ error: 'Invalid movie ID' });
      return;
    }
    const id = resolveShaIdOrLegacy(rawParamId);

    let store = readAdminStore();
    const wasCustom = store.addedMovies.some((m) => m.id === id);
    const targetItem = getEffectiveAllMediaItems().find((m) => m.id === id);
    const nextUpdated = { ...store.updatedMovies };
    delete nextUpdated[id];

    if (wasCustom) {
      store = {
        ...store,
        addedMovies: store.addedMovies.filter((m) => m.id !== id),
        updatedMovies: nextUpdated,
      };
    } else if (isBuiltinMovieId(id)) {
      const nextDeleted = Array.from(new Set([...store.deletedMovieIds, id]));
      store = {
        ...store,
        deletedMovieIds: nextDeleted,
        updatedMovies: nextUpdated,
      };
    } else {
      res.status(404).json({ error: `Media #${id} not found` });
      return;
    }

    store = recordAdminActivity(
      store,
      'DELETE_MOVIE',
      `${targetItem?.title || 'Media'} (${id})`
    );
    writeAdminStore(store);
    onCatalogMutated([id]);

    res.json({ ok: true, deletedId: id });
  });

  router.post('/movies/:id/restore', requireAdmin, (req: Request, res: Response) => {
    const rawParamId = String(req.params.id || '').trim();
    if (!SAFE_ADMIN_ID_REGEX.test(rawParamId)) {
      res.status(400).json({ error: 'Invalid movie ID' });
      return;
    }
    const id = resolveShaIdOrLegacy(rawParamId);

    let store = readAdminStore();
    if (!store.deletedMovieIds.includes(id)) {
      res.status(404).json({ error: `Media #${id} is not in deleted list` });
      return;
    }

    store = {
      ...store,
      deletedMovieIds: store.deletedMovieIds.filter((d) => d !== id),
    };
    store = recordAdminActivity(store, 'RESTORE_MOVIE', `Restored media ${id}`);
    writeAdminStore(store);
    onCatalogMutated();

    res.json({ ok: true, restoredId: id });
  });

  router.post('/scrape', requireAdmin, async (req: Request, res: Response) => {
    const url = String(req.body?.url || '').trim();
    const authHeader =
      typeof req.body?.authHeader === 'string' ? req.body.authHeader : undefined;

    if (!url) {
      res.status(400).json({ error: 'Enter a webpage or JSON API URL to scan.' });
      return;
    }

    try {
      const result = await scrapeTargetUrl(url, authHeader);
      res.json({
        ok: true,
        sourceType: result.sourceType,
        finalUrl: result.finalUrl,
        total: result.candidates.length,
        newCount: result.candidates.filter((c) => !c.duplicate).length,
        duplicateCount: result.candidates.filter((c) => c.duplicate).length,
        candidates: result.candidates,
      });
    } catch (err) {
      res.status(400).json({
        error: err instanceof Error ? err.message : 'Unable to fetch or parse target URL.',
      });
    }
  });

  router.post('/import-json', requireAdmin, (req: Request, res: Response) => {
    const rawText = req.body?.jsonText;
    let payload: unknown = req.body?.payload;

    if (typeof rawText === 'string' && rawText.trim()) {
      try {
        payload = JSON.parse(rawText);
      } catch {
        res.status(400).json({ error: 'Invalid JSON syntax. Check commas and quotes.' });
        return;
      }
    }

    if (!payload) {
      res.status(400).json({ error: 'Paste JSON feed data to parse.' });
      return;
    }

    const candidates = extractCandidatesFromJsonPayload(payload);
    res.json({
      ok: true,
      total: candidates.length,
      newCount: candidates.filter((c) => !c.duplicate).length,
      duplicateCount: candidates.filter((c) => c.duplicate).length,
      candidates,
    });
  });

  router.get('/channels', requireAdmin, (_req: Request, res: Response) => {
    res.json({
      channels: getEffectiveLiveChannels(),
    });
  });

  router.post('/channels', requireAdmin, (req: Request, res: Response) => {
    const body = req.body || {};
    const name = String(body.name || '').trim();
    const playingurl = String(body.playingurl || '').trim();
    const thumbnail = String(body.thumbnail || '').trim();

    if (!name) {
      res.status(400).json({ error: 'Channel name is required.' });
      return;
    }
    if (!isValidHttpUrl(playingurl)) {
      res.status(400).json({ error: 'Valid stream URL (http/https) is required.' });
      return;
    }
    if (thumbnail && !isValidHttpUrl(thumbnail)) {
      res.status(400).json({ error: 'Thumbnail URL must start with http:// or https://.' });
      return;
    }

    const existing = getEffectiveLiveChannels();
    let num = existing.length + 1;
    let id = String(body.id || '').trim();
    if (!id || existing.some((c) => c.id === id)) {
      while (existing.some((c) => c.id === `ch-${num}`)) num += 1;
      id = `ch-${num}`;
    }

    const newChannel: LiveChannel = {
      id,
      name,
      category: String(body.category || 'Live 24/7').trim(),
      bitrate: String(body.bitrate || '10.0 Mbps').trim(),
      resolution: String(body.resolution || '1080p HD').trim(),
      currentShow: String(body.currentShow || name).trim(),
      vj: String(body.vj || 'VJ Junior').trim(),
      viewers: String(body.viewers || '5.2K Watching').trim(),
      thumbnail,
      playingurl,
      edgeNode: `edge-${id}.ugshacks.api`,
    };

    let store = readAdminStore();
    store = {
      ...store,
      addedChannels: [newChannel, ...store.addedChannels],
      deletedChannelIds: store.deletedChannelIds.filter((d) => d !== id),
    };
    store = recordAdminActivity(store, 'ADD_CHANNEL', `${newChannel.name} (${id})`);
    writeAdminStore(store);
    onCatalogMutated();

    res.status(201).json({ ok: true, channel: newChannel });
  });

  router.delete('/channels/:id', requireAdmin, (req: Request, res: Response) => {
    const id = String(req.params.id || '').trim();
    if (!id) {
      res.status(400).json({ error: 'Invalid channel ID' });
      return;
    }

    let store = readAdminStore();
    const isCustom = store.addedChannels.some((c) => c.id === id);
    const isBuiltin = LIVE_CHANNELS.some((c) => c.id === id);

    if (!isCustom && !isBuiltin) {
      res.status(404).json({ error: `Channel ${id} not found` });
      return;
    }

    if (isCustom) {
      store = {
        ...store,
        addedChannels: store.addedChannels.filter((c) => c.id !== id),
      };
    } else {
      store = {
        ...store,
        deletedChannelIds: Array.from(new Set([...store.deletedChannelIds, id])),
      };
    }

    store = recordAdminActivity(store, 'DELETE_CHANNEL', `Removed channel ${id}`);
    writeAdminStore(store);
    onCatalogMutated(undefined, [id]);

    res.json({ ok: true, deletedId: id });
  });

  router.get('/export', requireAdmin, (_req: Request, res: Response) => {
    const movies = getEffectiveCatalogMovies();
    const channels = getEffectiveLiveChannels();
    res.setHeader('Content-Disposition', 'attachment; filename="ugshacks-catalog-backup.json"');
    res.json({
      exportedAt: new Date().toISOString(),
      total: movies.length,
      movies,
      channels,
    });
  });

  router.post('/reset-overrides', requireAdmin, (_req: Request, res: Response) => {
    const store = readAdminStore();
    const removedIds = store.addedMovies.map((m) => m.id);
    const removedChannelIds = store.addedChannels.map((c) => c.id);

    let nextStore: AdminStoreData = {
      ...store,
      addedMovies: [],
      updatedMovies: {},
      deletedMovieIds: [],
      addedChannels: [],
      updatedChannels: {},
      deletedChannelIds: [],
    };
    nextStore = recordAdminActivity(nextStore, 'RESET_CATALOG', 'Restored catalog to built-in baseline');
    writeAdminStore(nextStore);
    onCatalogMutated(removedIds, removedChannelIds);

    res.json({ ok: true });
  });

  return router;
}
