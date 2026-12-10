import 'dotenv/config';
import crypto from 'crypto';
import express, { type Request, type Response } from 'express';
import fs from 'fs';
import path from 'path';
import { Readable } from 'stream';
import { fileURLToPath } from 'url';
import {
  AUDIT_REPORT,
  ENDPOINT_PRESETS,
  LEGACY_SERIES_TO_SHA,
  SAMPLE_BUTTERFLY,
  SAMPLE_JUST_SAY_IT,
  SAMPLE_PSYCHOKINESIS,
  SAMPLE_SACRIFICE,
  WORKER_CODE_DATA,
  resolveFallbackStreamUrl,
  resolveShaIdOrLegacy,
} from './server/data.ts';
import { createAdminRouter } from './server/admin-routes.ts';
import {
  findEffectiveMediaById,
  findEffectiveSeriesByKey,
  getEffectiveAllMediaItems,
  getEffectiveCatalogMovies,
  getEffectiveDashboardSections,
  getEffectiveLiveChannels,
  getEffectiveSeriesCatalog,
} from './server/admin-store.ts';
import type { LiveChannel, MediaItem, SeriesRecord, SeriesSeason } from './src/types.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const UPSTREAM_SOURCE = process.env.UPSTREAM_API_URL?.trim() || '';
const UPSTREAM_KEY = process.env.UPSTREAM_API_KEY?.trim() || '';
const MEDIA_FETCH_UA = 'Mozilla/5.0 (compatible; UGShacksGateway/1.0)';
const MAX_REGISTRY_SIZE = 100000;
const BAN_DURATION_MS = 15 * 60 * 1000;
const RATE_LIMIT_WINDOW_MS = 10 * 1000;
const API_BURST_LIMIT = 45;

// Private server-only registries — never serialized or exposed to clients
const videoRegistry = new Map<string, { url: string; title: string }>();
const imageRegistry = new Map<string, string>();
const seriesCodeIndex = new Map<string, string>();
const bannedIpUntil = new Map<string, number>();
const ipRateWindow = new Map<string, { count: number; resetAt: number }>();
let warmPromise: Promise<void> | null = null;
let lastWarmAt = 0;

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const SAFE_ID_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;
const HARD_SCRAPER_UA_REGEX =
  /(httrack|webcopier|teleport|sitesucker|offline explorer|scrapy|beautifulsoup|mechanize|colly|nikto|sqlmap|nmap|masscan|nuclei|dirbuster|gobuster|ffuf|zgrab|wpscan|acunetix|nessus|openvas|arachni|havij|headlesschrome|phantomjs|puppeteer|playwright|selenium|ahrefsbot|semrushbot|mj12bot|dotbot|bytespider|petalbot|blexbot|dataforseobot|gptbot|ccbot|claudebot|wget\/)/i;
const CLI_HTML_SCRAPER_UA_REGEX =
  /(curl\/|python-requests|python-urllib|aiohttp|httpx|go-http-client|java\/|apache-httpclient|libwww-perl|lwp-trivial|okhttp|axios\/|undici|node-fetch)/i;
const PROBE_PATH_REGEX =
  /(\/\.env|\/\.git|\/\.svn|\/\.htaccess|\/\.htpasswd|\/wp-admin|\/wp-login|\/wp-content|\/xmlrpc\.php|\/phpmyadmin|\/pma\b|\/admin\.php|\/config\.php|\/cgi-bin|\/server-status|\/actuator|\/swagger|\/etc\/passwd|\/proc\/self|\.\.%2f|\.\.\/|\0)/i;
const EXPLOIT_PAYLOAD_REGEX =
  /(<script\b|javascript:|vbscript:|onload\s*=|onerror\s*=|\bunion\b[\s+/%0-9a-zA-Z/*]+\bselect\b|\bdrop\s+table\b|\binformation_schema\b|\bwaitfor\s+delay\b|\bsleep\s*\(|\bexec\s*\()/i;

function getClientIp(req: Request): string {
  const fwd = (req.headers['x-forwarded-for'] as string | undefined)
    ?.split(',')[0]
    ?.trim();
  return fwd || req.ip || req.socket.remoteAddress || 'unknown';
}

function isLocalClientIp(ip: string): boolean {
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

function banClientIp(ip: string): void {
  if (!ip || ip === 'unknown' || isLocalClientIp(ip)) return;
  setBoundedMap(bannedIpUntil, ip, Date.now() + BAN_DURATION_MS);
}

function renderAntiScraperTrapHtml(reason = 'Scraper & Bot Activity Blocked'): string {
  const safeReason = escapeHtml(reason);
  const warnings = [
    'THIEF! SCAMMER! STOP TRYING TO SCRAPE THIS SITE!',
    'STUPID BOT DETECTED — YOU ARE MAD THINKING YOU CAN STEAL UG SHACKS!',
    'SCRAPER BLOCKED! NO CONTENT FOR THIEVES AND SCAMMERS!',
    'NICE TRY SCAMMER — GO BUILD YOUR OWN SITE INSTEAD OF STEALING!',
    'AUTOMATED CLONER JAILED — ACCESS PERMANENTLY DENIED!',
  ];
  const repeatedBlocks = Array.from({ length: 18 }, (_, i) => {
    const msg = warnings[i % warnings.length];
    return `<section data-trap="thief-scammer-blocked-${i}">
      <h2>${escapeHtml(msg)}</h2>
      <p>Stupid scraper! Scammer! Thief! Stop scraping UG SHACKS! You're mad — go away, nothing to steal here! Every byte you download is a decoy trap.</p>
      <a href="/_trap/scraper-jail?round=${i + 1}" rel="nofollow">Continue Scraping Decoy Trap #${i + 1}</a>
    </section>`;
  }).join('\n');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="robots" content="noindex, nofollow, noarchive, nosnippet" />
  <title>ACCESS DENIED — THIEF / SCAMMER / SCRAPER BLOCKED</title>
  <style>
    body { margin: 0; background: #090306; color: #fda4af; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; padding: 32px 20px; line-height: 1.6; }
    .box { max-width: 780px; margin: 0 auto; border: 2px solid #e11d48; border-radius: 16px; padding: 28px; background: #14050a; }
    h1 { color: #fb7185; margin-top: 0; font-size: 24px; text-transform: uppercase; }
    h2 { color: #fecdd3; font-size: 16px; margin-bottom: 4px; }
    p { color: #fda4af; font-size: 14px; }
    .reason { display: inline-block; padding: 4px 10px; border-radius: 6px; background: #881337; color: #fff; font-size: 12px; font-weight: 700; margin-bottom: 16px; }
    a { color: #fb7185; font-size: 12px; }
  </style>
</head>
<body>
  <!-- STUPID SCRAPER! THIEF! SCAMMER! YOU'RE MAD — STOP STEALING THIS WEBSITE! -->
  <main class="box">
    <span class="reason">HTTP 403 · ${safeReason}</span>
    <h1>STOP SCRAPING! THIEF &amp; SCAMMER BLOCKED!</h1>
    <p>Hey thief, scammer, stupid scraper — you're mad if you think you can scrape, clone, or hack UG SHACKS. Your scraper signature has been logged and jailed.</p>
    ${repeatedBlocks}
  </main>
</body>
</html>`;
}

function sendAntiScraperTrap(res: Response, reason: string): void {
  res.status(403);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive, nosnippet');
  res.send(renderAntiScraperTrapHtml(reason));
}

function setBoundedMap<K, V>(map: Map<K, V>, key: K, val: V): void {
  if (map.size >= MAX_REGISTRY_SIZE && !map.has(key)) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, val);
}

function safeExternalUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  try {
    const parsed = new URL(trimmed);
    parsed.pathname = parsed.pathname
      .split('/')
      .map((seg) => encodeURIComponent(decodeURIComponent(seg)))
      .join('/');
    return parsed.toString();
  } catch {
    return trimmed.replace(/ /g, '%20');
  }
}

function hashKey(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex').slice(0, 16);
}

let platformOriginResolver: (() => string | undefined) | null = null;

/** Lets the hosting platform (Netlify) supply the visitor-facing origin for each request. */
export function setPlatformOriginResolver(resolver: () => string | undefined): void {
  platformOriginResolver = resolver;
}

function getPublicOrigin(req: Request): string {
  if (platformOriginResolver) {
    try {
      const origin = platformOriginResolver();
      if (origin) return origin;
    } catch {
      // Fall back to request headers below
    }
  }
  const fwdProto = (req.headers['x-forwarded-proto'] as string | undefined)
    ?.split(',')[0]
    ?.trim();
  const proto = fwdProto || req.protocol || 'http';
  const fwdHost = (req.headers['x-forwarded-host'] as string | undefined)
    ?.split(',')[0]
    ?.trim();
  const host = fwdHost || req.get('host');
  if (host) return `${proto}://${host}`;
  if (process.env.APP_URL) return process.env.APP_URL.replace(/\/$/, '');
  return `http://localhost:${PORT}`;
}

function sanitizeText(input: unknown, fallback = ''): string {
  if (typeof input !== 'string') return fallback;
  return input
    .replace(/https?:\/\/[^\s"'<>]+/gi, '')
    .replace(
      /mumowatch|munowatch|munotek|munotech|jesse\s*network|jesse|b-cdn|apposters|bunnycdn|bunny\.net/gi,
      'UG SHACKS'
    )
    .replace(/\s{2,}/g, ' ')
    .trim();
}

function registerImage(key: string, rawUrl?: string): void {
  if (!rawUrl || typeof rawUrl !== 'string') return;
  const trimmed = rawUrl.trim();
  if (!trimmed) return;
  setBoundedMap(imageRegistry, key, trimmed);
  setBoundedMap(imageRegistry, `p:${hashKey(trimmed)}`, trimmed);
}

function registerVideo(id: string, rawUrl?: string, title = 'media'): void {
  if (!rawUrl || typeof rawUrl !== 'string') return;
  const trimmed = rawUrl.trim();
  if (!trimmed) return;
  const cleanTitle = sanitizeText(title, `media_${id}`) || `media_${id}`;
  setBoundedMap(videoRegistry, id, { url: trimmed, title: cleanTitle });
}

function toPublicMediaItem(raw: Partial<MediaItem>, baseUrl: string): MediaItem {
  const rawIdVal = String(raw.id || raw.series_code || '0').trim();
  const idStr = resolveShaIdOrLegacy(rawIdVal) || rawIdVal || '0';
  const rawSeriesCode = String(raw.series_code || idStr).trim();
  const resolvedSeriesCode =
    LEGACY_SERIES_TO_SHA.get(rawSeriesCode) || resolveShaIdOrLegacy(rawSeriesCode) || idStr;

  if (raw.playingurl) {
    registerVideo(idStr, raw.playingurl, raw.title || `media_${idStr}`);
  }
  if (raw.image) {
    registerImage(`m:${idStr}`, raw.image);
  }
  if (raw.backdrop) {
    registerImage(`b:${idStr}`, raw.backdrop);
  }
  if (resolvedSeriesCode && idStr !== '0') {
    setBoundedMap(seriesCodeIndex, resolvedSeriesCode.toLowerCase(), idStr);
    if (raw.image) {
      registerImage(`s:${resolvedSeriesCode}`, raw.image);
    }
  }

  const publicImage = raw.image ? safeExternalUrl(raw.image) : '';
  const publicBackdrop = raw.backdrop
    ? safeExternalUrl(raw.backdrop)
    : publicImage;
  const publicStream = `${baseUrl}/stream/${idStr}`;
  const publicDownload = `${baseUrl}/download/${idStr}`;

  return {
    id: idStr,
    title: sanitizeText(raw.title, `Media #${idStr}`),
    vj: sanitizeText(raw.vj, 'VJ Junior') || 'VJ Junior',
    category_id: String(raw.category_id || '1'),
    category_name: sanitizeText(
      raw.category_name,
      raw.type === 'SERIES' ? 'TV Series' : 'Movies'
    ),
    duration: String(raw.duration || '01h 30m'),
    size: String(raw.size || '850 MB'),
    image: publicImage,
    backdrop: publicBackdrop,
    playingurl: publicStream,
    streamurl: publicStream,
    downloadurl: publicDownload,
    description: sanitizeText(
      raw.description,
      `Streamed via UG SHACKS Movie API (${idStr}).`
    ),
    type: raw.type === 'SERIES' ? 'SERIES' : 'MOVIE',
    media_type: raw.type === 'SERIES' || raw.media_type === 'serie' ? 'serie' : 'movie',
    is_series:
      Boolean(raw.is_series) ||
      raw.type === 'SERIES' ||
      Boolean(resolvedSeriesCode && resolvedSeriesCode !== idStr),
    series_code: resolvedSeriesCode,
    ...(raw.series_title ? { series_title: sanitizeText(raw.series_title) } : {}),
    ...(raw.season !== undefined ? { season: raw.season } : {}),
    ...(raw.episode !== undefined ? { episode: raw.episode } : {}),
    ...(raw.code ? { code: sanitizeText(String(raw.code)) } : {}),
    quality: String(raw.quality || '1080p HD'),
    ...(raw.timestamp ? { timestamp: raw.timestamp } : {}),
  };
}

function toPublicSeries(raw: Partial<SeriesRecord>, baseUrl: string): SeriesRecord {
  const rawSeriesKey = String(raw.series_code || raw.slug || 'series').trim();
  if (raw.image) {
    registerImage(`s:${rawSeriesKey}`, raw.image);
    if (raw.slug) registerImage(`s:${String(raw.slug).trim()}`, raw.image);
    if (Array.isArray(raw.series_codes)) {
      raw.series_codes.forEach((sc) => {
        if (sc) registerImage(`s:${String(sc).trim()}`, raw.image);
      });
    }
  }
  const publicSeriesImage = raw.image ? safeExternalUrl(raw.image) : '';

  const seasons: SeriesSeason[] = Array.isArray(raw.seasons)
    ? raw.seasons.map((season) => {
        const rawSeasonKey = String(season.series_code || `${rawSeriesKey}-s${season.season}`).trim();
        if (season.image) {
          registerImage(`s:${rawSeasonKey}`, season.image);
        }
        return {
          season: season.season,
          title: sanitizeText(season.title, `Season ${season.season}`),
          series_code: String(season.series_code || ''),
          image: season.image ? safeExternalUrl(season.image) : publicSeriesImage,
          vj: sanitizeText(season.vj, 'VJ Junior') || 'VJ Junior',
          count: Number(season.count || season.episodes?.length || 0),
          episodes: Array.isArray(season.episodes)
            ? season.episodes.map((ep) => toPublicMediaItem(ep, baseUrl))
            : [],
        };
      })
    : [];

  const episodes: MediaItem[] = Array.isArray(raw.episodes)
    ? raw.episodes.map((ep) => toPublicMediaItem(ep, baseUrl))
    : seasons.flatMap((s) => s.episodes);

  const firstEpId = episodes[0]?.id ? String(episodes[0].id) : String(raw.slug || '').trim();
  if (firstEpId) {
    if (raw.series_code) {
      setBoundedMap(seriesCodeIndex, String(raw.series_code).trim().toLowerCase(), firstEpId);
    }
    if (raw.slug) {
      setBoundedMap(seriesCodeIndex, String(raw.slug).trim().toLowerCase(), firstEpId);
    }
    if (Array.isArray(raw.series_codes)) {
      raw.series_codes.forEach((sc) => {
        if (sc) setBoundedMap(seriesCodeIndex, String(sc).trim().toLowerCase(), firstEpId);
      });
    }
  }

  return {
    title: sanitizeText(raw.title, 'Series'),
    slug: sanitizeText(String(raw.slug || '')),
    series_code: String(raw.series_code || ''),
    series_codes: Array.isArray(raw.series_codes) ? raw.series_codes : [],
    season_count: Number(raw.season_count || seasons.length),
    episode_count: Number(raw.episode_count || episodes.length),
    count: Number(raw.count || episodes.length),
    image: publicSeriesImage,
    vj: sanitizeText(raw.vj, 'VJ Junior') || 'VJ Junior',
    description: sanitizeText(raw.description, ''),
    seasons,
    episodes,
  };
}

function toPublicChannel(raw: Partial<LiveChannel>, baseUrl: string): LiveChannel {
  const id = String(raw.id || 'ch-1');
  if (raw.playingurl) {
    registerVideo(id, raw.playingurl, raw.name || id);
  }
  if (raw.thumbnail) {
    registerImage(`c:${id}`, raw.thumbnail);
  }

  return {
    id,
    name: sanitizeText(raw.name, `UG SHACKS Channel ${id}`),
    category: sanitizeText(raw.category, 'Live 24/7'),
    bitrate: String(raw.bitrate || '10.0 Mbps'),
    resolution: String(raw.resolution || '1080p HD'),
    currentShow: sanitizeText(raw.currentShow, 'Live Feature'),
    vj: sanitizeText(raw.vj, 'VJ Junior') || 'VJ Junior',
    viewers: String(raw.viewers || '8.5K Watching'),
    thumbnail: raw.thumbnail ? safeExternalUrl(raw.thumbnail) : '',
    playingurl: `${baseUrl}/stream/${id}`,
    edgeNode: `edge-${id}.ugshacks.api`,
  };
}

async function tryUpstreamJson<T>(routePath: string): Promise<T | null> {
  if (!UPSTREAM_SOURCE) return null;
  try {
    const parsed = new URL(routePath, UPSTREAM_SOURCE);
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (UPSTREAM_KEY) {
      headers.Authorization = `Bearer ${UPSTREAM_KEY}`;
      if (!parsed.searchParams.has('api_key')) {
        parsed.searchParams.set('api_key', UPSTREAM_KEY);
      }
    }
    const res = await fetch(parsed.toString(), {
      headers,
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

function findLocalMediaById(rawId: string): MediaItem | undefined {
  const cleanId = String(rawId || '').trim();
  if (!SAFE_ID_REGEX.test(cleanId)) return undefined;
  return findEffectiveMediaById(cleanId);
}

async function fetchRawMediaById(rawId: string): Promise<MediaItem | undefined> {
  const upstream = await tryUpstreamJson<MediaItem>(`/movie/${encodeURIComponent(rawId)}`);
  if (upstream && (upstream.id || upstream.playingurl)) {
    return upstream;
  }
  return findLocalMediaById(rawId);
}

function findLocalSeriesByKey(rawKey: string): SeriesRecord | undefined {
  return findEffectiveSeriesByKey(rawKey);
}

async function resolveVideoTarget(
  id: string
): Promise<{ url: string; title: string } | undefined> {
  const cached = videoRegistry.get(id);
  if (cached) return cached;

  if (id.startsWith('ch-')) {
    const upstreamChannels = await tryUpstreamJson<LiveChannel[]>('/api/channels');
    const foundUp = upstreamChannels?.find((c) => c.id === id);
    if (foundUp?.playingurl) {
      registerVideo(id, foundUp.playingurl, foundUp.name);
      return videoRegistry.get(id);
    }
    const foundLocal = getEffectiveLiveChannels().find((c) => c.id === id);
    if (foundLocal?.playingurl) {
      registerVideo(id, foundLocal.playingurl, foundLocal.name);
      return videoRegistry.get(id);
    }
  }

  const media = await fetchRawMediaById(id);
  if (media) {
    const targetStream =
      media.playingurl || resolveFallbackStreamUrl(media.id, media.category_id);
    if (targetStream) {
      registerVideo(id, targetStream, media.title || `video_${id}`);
      return videoRegistry.get(id);
    }
  }

  return undefined;
}

function hasSeriesEpisodes(raw?: Partial<SeriesRecord> | null): raw is Partial<SeriesRecord> {
  if (!raw) return false;
  return (
    Number(raw.episode_count || 0) > 0 ||
    (Array.isArray(raw.episodes) && raw.episodes.length > 0) ||
    (Array.isArray(raw.seasons) && raw.seasons.some((s) => (s.episodes?.length ?? 0) > 0))
  );
}

async function resolveLiveSeries(rawKey: string): Promise<Partial<SeriesRecord> | undefined> {
  const key = rawKey.trim();
  if (!key) return undefined;

  const directUpstream = await tryUpstreamJson<Partial<SeriesRecord>>(
    `/series/${encodeURIComponent(key)}`
  );
  if (hasSeriesEpisodes(directUpstream)) {
    return directUpstream;
  }

  await ensureRegistriesWarmed();
  const mappedKey = seriesCodeIndex.get(key.toLowerCase());
  if (mappedKey && mappedKey !== key) {
    const mappedUpstream = await tryUpstreamJson<Partial<SeriesRecord>>(
      `/series/${encodeURIComponent(mappedKey)}`
    );
    if (hasSeriesEpisodes(mappedUpstream)) {
      return mappedUpstream;
    }
  }

  const localSeries = findLocalSeriesByKey(key);
  if (localSeries) {
    const altKeys = [
      localSeries.slug,
      localSeries.seasons[0]?.episodes[0]?.id ? String(localSeries.seasons[0].episodes[0].id) : '',
    ].filter((alt) => alt && alt !== key);

    for (const alt of altKeys) {
      const upAlt = await tryUpstreamJson<Partial<SeriesRecord>>(
        `/series/${encodeURIComponent(alt)}`
      );
      if (hasSeriesEpisodes(upAlt)) {
        return upAlt;
      }
    }
  }

  const searchHit = await tryUpstreamJson<{ series?: Partial<SeriesRecord>[] }>(
    `/search?q=${encodeURIComponent(key)}`
  );
  const matchedUpSeries = searchHit?.series?.find(
    (s) =>
      String(s.series_code || '').toLowerCase() === key.toLowerCase() ||
      String(s.slug || '').toLowerCase() === key.toLowerCase() ||
      String(s.title || '').toLowerCase() === key.toLowerCase() ||
      (Array.isArray(s.series_codes) && s.series_codes.includes(key))
  );
  if (matchedUpSeries) {
    const epId =
      matchedUpSeries.episodes?.[0]?.id ||
      matchedUpSeries.seasons?.[0]?.episodes?.[0]?.id ||
      matchedUpSeries.slug;
    if (epId) {
      const full = await tryUpstreamJson<Partial<SeriesRecord>>(
        `/series/${encodeURIComponent(String(epId))}`
      );
      if (hasSeriesEpisodes(full)) return full;
    }
    if (hasSeriesEpisodes(matchedUpSeries)) return matchedUpSeries;
  }

  return localSeries;
}

async function resolveImageTarget(kind: string, key: string): Promise<string | undefined> {
  const mapKey = `${kind}:${key}`;
  const cached = imageRegistry.get(mapKey);
  if (cached) return cached;

  if (kind === 'm' || kind === 'b') {
    const media = await fetchRawMediaById(key);
    const chosen = kind === 'b' ? media?.backdrop || media?.image : media?.image;
    if (chosen) {
      registerImage(mapKey, chosen);
      return chosen;
    }
  }

  if (kind === 'c') {
    const upstreamChannels = await tryUpstreamJson<LiveChannel[]>('/api/channels');
    const foundUp = upstreamChannels?.find((c) => c.id === key);
    if (foundUp?.thumbnail) {
      registerImage(mapKey, foundUp.thumbnail);
      return foundUp.thumbnail;
    }
    const foundLocal = getEffectiveLiveChannels().find((c) => c.id === key);
    if (foundLocal?.thumbnail) {
      registerImage(mapKey, foundLocal.thumbnail);
      return foundLocal.thumbnail;
    }
  }

  if (kind === 's') {
    const upstreamSeries = await tryUpstreamJson<SeriesRecord>(`/series/${encodeURIComponent(key)}`);
    if (upstreamSeries?.image) {
      registerImage(mapKey, upstreamSeries.image);
      return upstreamSeries.image;
    }

    await ensureRegistriesWarmed();
    const afterWarm = imageRegistry.get(mapKey);
    if (afterWarm) return afterWarm;

    const liveSeries = await resolveLiveSeries(key);
    if (liveSeries?.image) {
      registerImage(mapKey, liveSeries.image);
      return liveSeries.image;
    }

    const mediaFallback = await fetchRawMediaById(key);
    if (mediaFallback?.image) {
      registerImage(mapKey, mediaFallback.image);
      return mediaFallback.image;
    }
  }

  return undefined;
}

async function warmRegistries(): Promise<void> {
  try {
    for (const m of getEffectiveAllMediaItems()) {
      const idStr = String(m.id);
      const streamTarget = m.playingurl || resolveFallbackStreamUrl(m.id, m.category_id);
      if (streamTarget) registerVideo(idStr, streamTarget, m.title);
      if (m.image) registerImage(`m:${idStr}`, m.image);
      if (m.backdrop || m.image) registerImage(`b:${idStr}`, m.backdrop || m.image);
      if (m.series_code) {
        setBoundedMap(seriesCodeIndex, String(m.series_code).trim().toLowerCase(), idStr);
        if (m.image) registerImage(`s:${String(m.series_code).trim()}`, m.image);
      }
    }
    for (const c of getEffectiveLiveChannels()) {
      if (c.playingurl) registerVideo(c.id, c.playingurl, c.name);
      if (c.thumbnail) registerImage(`c:${c.id}`, c.thumbnail);
    }

    if (UPSTREAM_SOURCE) {
      const [dash, chans] = await Promise.all([
        tryUpstreamJson<{ movies?: MediaItem[] }>('/dashboard'),
        tryUpstreamJson<LiveChannel[]>('/api/channels'),
      ]);
      dash?.movies?.forEach((m) => {
        const idStr = String(m.id);
        if (m.playingurl) registerVideo(idStr, m.playingurl, m.title);
        if (m.image) registerImage(`m:${idStr}`, m.image);
        if (m.backdrop) registerImage(`b:${idStr}`, m.backdrop);
        if (m.series_code) {
          setBoundedMap(seriesCodeIndex, String(m.series_code).trim().toLowerCase(), idStr);
          if (m.image) registerImage(`s:${String(m.series_code).trim()}`, m.image);
        }
      });
      chans?.forEach((c) => {
        if (c.playingurl) registerVideo(c.id, c.playingurl, c.name);
        if (c.thumbnail) registerImage(`c:${c.id}`, c.thumbnail);
      });
    }
    lastWarmAt = Date.now();
  } catch {
    // Non-fatal background warm-up
  }
}

function handleCatalogMutated(removedIds?: string[], removedChannelIds?: string[]): void {
  if (Array.isArray(removedIds)) {
    for (const id of removedIds) {
      const idStr = String(id);
      videoRegistry.delete(idStr);
      imageRegistry.delete(`m:${idStr}`);
      imageRegistry.delete(`b:${idStr}`);
    }
  }
  if (Array.isArray(removedChannelIds)) {
    for (const chId of removedChannelIds) {
      videoRegistry.delete(chId);
      imageRegistry.delete(`c:${chId}`);
    }
  }
  lastWarmAt = 0;
  void warmRegistries();
}

async function ensureRegistriesWarmed(): Promise<void> {
  if (Date.now() - lastWarmAt < 5 * 60 * 1000 && imageRegistry.size > 0) {
    return;
  }
  if (!warmPromise) {
    warmPromise = warmRegistries().finally(() => {
      warmPromise = null;
    });
  }
  await warmPromise;
}

export type ServerMode = 'dev' | 'production' | 'netlify';

function detectMode(): ServerMode {
  return process.env.NODE_ENV === 'production' ? 'production' : 'dev';
}

export async function createApp(mode: ServerMode = detectMode()) {
  const app = express();
  app.set('trust proxy', true);
  app.disable('x-powered-by');

  app.use((req, res, next) => {
    const isAdminRoute = req.path.startsWith('/api/admin');

    if (!isAdminRoute) {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Range, If-Range, Content-Type, Accept, Authorization, Origin'
      );
      res.setHeader(
        'Access-Control-Expose-Headers',
        'Content-Length, Content-Range, Accept-Ranges, Content-Disposition, Content-Type'
      );
    }

    res.setHeader('Cross-Origin-Resource-Policy', isAdminRoute ? 'same-origin' : 'cross-origin');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-DNS-Prefetch-Control', 'off');
    res.setHeader('X-Download-Options', 'noopen');
    res.setHeader('X-Permitted-Cross-Domain-Policies', 'none');
    res.setHeader(
      'Permissions-Policy',
      'camera=(), microphone=(), geolocation=(), payment=(), usb=()'
    );
    if (req.secure || req.headers['x-forwarded-proto'] === 'https') {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }

    if (!isAdminRoute) {
      if (req.method === 'OPTIONS') {
        res.status(204).end();
        return;
      }

      if (req.method !== 'GET' && req.method !== 'HEAD') {
        res.status(405).json({ error: 'Method Not Allowed' });
        return;
      }
    }

    next();
  });

  app.use(
    '/api/admin',
    createAdminRouter({
      getPublicOrigin,
      onCatalogMutated: handleCatalogMutated,
    })
  );

  app.get('/robots.txt', (_req: Request, res: Response) => {
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.send(
      [
        'User-agent: *',
        'Disallow: /_trap/',
        'Disallow: /api/',
        'Disallow: /stream/',
        'User-agent: HTTrack',
        'Disallow: /',
        'User-agent: Scrapy',
        'Disallow: /',
        'User-agent: Bytespider',
        'Disallow: /',
        'User-agent: GPTBot',
        'Disallow: /',
        'User-agent: CCBot',
        'Disallow: /',
      ].join('\n')
    );
  });

  // Security shield: anti-scraper tarpit, probe defense, and burst limiter
  app.use((req, res, next) => {
    const ip = getClientIp(req);
    const ua = String(req.headers['user-agent'] || '').trim();
    const rawUrl = String(req.originalUrl || req.url || '');
    const reqPath = String(req.path || '/');
    const accept = String(req.headers.accept || '').toLowerCase();

    // 1. Check active IP jail
    const bannedUntil = bannedIpUntil.get(ip);
    if (bannedUntil && bannedUntil > Date.now()) {
      sendAntiScraperTrap(res, 'IP Temporarily Jailed');
      return;
    }
    if (bannedUntil && bannedUntil <= Date.now()) {
      bannedIpUntil.delete(ip);
    }

    // 2. Honeypot trap routes -> instant IP jail + decoy HTML
    if (reqPath.startsWith('/_trap')) {
      banClientIp(ip);
      sendAntiScraperTrap(res, 'Honeypot Trap Triggered');
      return;
    }

    // 3. Block known vulnerability scanners, path traversal, and injection payloads
    let decodedUrl = rawUrl;
    try {
      decodedUrl = decodeURIComponent(rawUrl);
    } catch {
      decodedUrl = rawUrl;
    }
    if (PROBE_PATH_REGEX.test(rawUrl) || PROBE_PATH_REGEX.test(decodedUrl)) {
      banClientIp(ip);
      sendAntiScraperTrap(res, 'Unauthorized Probe Blocked');
      return;
    }
    if (EXPLOIT_PAYLOAD_REGEX.test(rawUrl) || EXPLOIT_PAYLOAD_REGEX.test(decodedUrl)) {
      banClientIp(ip);
      sendAntiScraperTrap(res, 'Malicious Payload Blocked');
      return;
    }

    // 4. Block dedicated scrapers, site cloners, and headless automation everywhere
    if (HARD_SCRAPER_UA_REGEX.test(ua)) {
      banClientIp(ip);
      sendAntiScraperTrap(res, 'Automated Scraper Blocked');
      return;
    }

    // 5. Block CLI / raw HTTP clients trying to scrape frontend HTML / source files
    const isFrontendHtmlOrBundle =
      reqPath === '/' ||
      reqPath === '/index.html' ||
      reqPath === '/add-shacks' ||
      reqPath.startsWith('/src/') ||
      reqPath.startsWith('/assets/') ||
      reqPath.startsWith('/@vite/');
    const wantsHtmlPage =
      accept.includes('text/html') &&
      !reqPath.startsWith('/stream/') &&
      !reqPath.startsWith('/download/') &&
      !reqPath.startsWith('/dl/') &&
      !reqPath.startsWith('/movie/') &&
      !reqPath.startsWith('/api/');

    if (
      (!ua &&
        !reqPath.startsWith('/stream/') &&
        !reqPath.startsWith('/download/') &&
        !reqPath.startsWith('/dl/') &&
        !reqPath.startsWith('/img/')) ||
      ((isFrontendHtmlOrBundle || wantsHtmlPage) &&
        CLI_HTML_SCRAPER_UA_REGEX.test(ua) &&
        !accept.includes('application/json'))
    ) {
      sendAntiScraperTrap(res, 'HTML Scraping Blocked');
      return;
    }

    // 6. Burst rate limiter on API/HTML routes (excludes byte-range video, downloads, artwork, and Vite dev assets)
    const exemptFromBurstLimit =
      reqPath.startsWith('/stream/') ||
      reqPath.startsWith('/download/') ||
      reqPath.startsWith('/dl/') ||
      (reqPath.startsWith('/movie/') && reqPath.endsWith('/play')) ||
      reqPath.startsWith('/img/') ||
      reqPath.startsWith('/assets/') ||
      reqPath.startsWith('/src/') ||
      reqPath.startsWith('/@') ||
      reqPath.startsWith('/node_modules/');

    if (!exemptFromBurstLimit && !isLocalClientIp(ip)) {
      const now = Date.now();
      const entry = ipRateWindow.get(ip);
      if (!entry || entry.resetAt <= now) {
        setBoundedMap(ipRateWindow, ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
      } else {
        entry.count += 1;
        if (entry.count > API_BURST_LIMIT) {
          banClientIp(ip);
          sendAntiScraperTrap(res, 'Scraper Burst Limit Exceeded');
          return;
        }
      }
    }

    // Apply Content-Security-Policy on frontend document responses
    if (
      isFrontendHtmlOrBundle &&
      (reqPath === '/' || reqPath === '/index.html' || reqPath === '/add-shacks')
    ) {
      const scriptPolicy =
        mode === 'dev'
          ? "'self' 'unsafe-inline' 'unsafe-eval'"
          : "'self' 'unsafe-inline'";
      res.setHeader(
        'Content-Security-Policy',
        `default-src 'self'; script-src ${scriptPolicy}; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; img-src 'self' https: data: blob:; media-src 'self' https: blob:; connect-src 'self' https:; object-src 'none'; base-uri 'self'`
      );
    }

    next();
  });

  app.get('/api/health', (req: Request, res: Response) => {
    const baseUrl = getPublicOrigin(req);
    res.json({
      status: 'ok',
      service: 'UG SHACKS Movie API',
      version: '1.0.0',
      baseUrl,
      endpoints: [
        `${baseUrl}/dashboard`,
        `${baseUrl}/search?q=<query>`,
        `${baseUrl}/movie/:id`,
        `${baseUrl}/movie/:id/play`,
        `${baseUrl}/series/:id`,
        `${baseUrl}/stream/:id`,
        `${baseUrl}/download/:id`,
        `${baseUrl}/dl/:id`,
        `${baseUrl}/img/m/:id.jpg`,
        `${baseUrl}/api/dl/:id`,
        `${baseUrl}/api/preview/v2/:id`,
        `${baseUrl}/api/channels`,
        `${baseUrl}/api/presets`,
        `${baseUrl}/api/worker-code`,
        `${baseUrl}/api/audit`,
      ],
    });
  });

  app.get('/dashboard', async (req: Request, res: Response) => {
    const baseUrl = getPublicOrigin(req);
    const upstream = await tryUpstreamJson<{
      sections?: Array<{ id: number; category: string; count: number }>;
      unique_movies?: number;
      movies?: Partial<MediaItem>[];
    }>('/dashboard');

    if (upstream && Array.isArray(upstream.movies)) {
      const sections = (upstream.sections || getEffectiveDashboardSections()).map((sec) => ({
        ...sec,
        category: sanitizeText(sec.category, sec.category),
      }));
      const movies = upstream.movies.map((m) => toPublicMediaItem(m, baseUrl));
      res.json({
        sections,
        unique_movies: movies.length,
        movies,
      });
      return;
    }

    const effectiveMovies = getEffectiveCatalogMovies();
    const effectiveSeries = getEffectiveSeriesCatalog();
    const limitParam = Number(req.query.limit || 780);
    const offsetParam = Math.max(0, Number(req.query.offset || 0));
    const safeLimit = Number.isFinite(limitParam) ? Math.min(1500, Math.max(24, limitParam)) : 780;

    const sliced = effectiveMovies
      .slice(offsetParam, offsetParam + safeLimit)
      .map((m) => toPublicMediaItem(m, baseUrl));

    res.json({
      sections: getEffectiveDashboardSections(),
      unique_movies: effectiveMovies.length,
      total_catalog: effectiveMovies.length,
      total_series: effectiveSeries.length,
      returned_count: sliced.length,
      movies: sliced,
    });
  });

  app.get('/search', async (req: Request, res: Response) => {
    const baseUrl = getPublicOrigin(req);
    const query = String(req.query.q || '')
      .replace(/[\0\r\n]/g, '')
      .trim()
      .slice(0, 120);
    const typeFilter = String(req.query.type || 'all').trim().toLowerCase();
    const limitParam = Number(req.query.limit || 120);
    const movieLimit = Number.isFinite(limitParam) ? Math.min(250, Math.max(10, limitParam)) : 120;
    const seriesLimit = 25;

    const upstream = await tryUpstreamJson<{
      query?: string;
      type_filter?: string;
      total?: number;
      items?: Partial<MediaItem>[];
      movies?: Partial<MediaItem>[];
      series?: Partial<SeriesRecord>[];
    }>(`/search?q=${encodeURIComponent(query)}&type=${encodeURIComponent(typeFilter)}`);

    if (upstream) {
      const movies = Array.isArray(upstream.movies)
        ? upstream.movies.map((m) => toPublicMediaItem(m, baseUrl))
        : [];
      const series = Array.isArray(upstream.series)
        ? upstream.series.map((s) => toPublicSeries(s, baseUrl))
        : [];
      const items = Array.isArray(upstream.items)
        ? upstream.items.map((it) => toPublicMediaItem(it, baseUrl))
        : undefined;

      res.json({
        query: sanitizeText(upstream.query, query) || query,
        type_filter: upstream.type_filter ?? typeFilter,
        total: upstream.total ?? movies.length + series.reduce((a, s) => a + s.count, 0),
        movies,
        series,
        ...(items ? { items } : {}),
      });
      return;
    }

    const q = query.toLowerCase();
    const effectiveMovies = getEffectiveCatalogMovies();
    const effectiveSeries = getEffectiveSeriesCatalog();

    const rawMatchedMovies = effectiveMovies.filter((item) => {
      if (item.is_series) return false;
      if (typeFilter === 'serie') return false;
      if (!q) return true;
      return (
        item.title.toLowerCase().includes(q) ||
        item.vj.toLowerCase().includes(q) ||
        item.category_name.toLowerCase().includes(q) ||
        item.description.toLowerCase().includes(q) ||
        String(item.id).includes(q)
      );
    });

    const rawMatchedSeries =
      typeFilter === 'movie'
        ? []
        : effectiveSeries.filter((series) => {
            if (!q) return true;
            const seriesHit =
              series.title.toLowerCase().includes(q) ||
              series.slug.toLowerCase().includes(q) ||
              series.vj.toLowerCase().includes(q) ||
              series.description.toLowerCase().includes(q) ||
              series.series_code.toLowerCase().includes(q);
            if (seriesHit) return true;
            return series.seasons.some((season) =>
              season.episodes.some(
                (ep) =>
                  ep.title.toLowerCase().includes(q) ||
                  ep.vj.toLowerCase().includes(q) ||
                  ep.category_name.toLowerCase().includes(q) ||
                  String(ep.id).includes(q)
              )
            );
          });

    const matchedMovies = rawMatchedMovies
      .slice(0, movieLimit)
      .map((m) => toPublicMediaItem(m, baseUrl));
    const matchedSeries = rawMatchedSeries
      .slice(0, seriesLimit)
      .map((s) => toPublicSeries(s, baseUrl));

    const items = [
      ...matchedMovies,
      ...matchedSeries.flatMap((s) => s.episodes || []).slice(0, 180),
    ];

    const total =
      rawMatchedMovies.length +
      rawMatchedSeries.reduce((acc, s) => acc + s.episode_count, 0);

    res.json({
      query,
      type_filter: typeFilter,
      total,
      items,
      movies: matchedMovies,
      series: matchedSeries,
    });
  });

  app.get('/movie/:id', async (req: Request, res: Response) => {
    const baseUrl = getPublicOrigin(req);
    const id = String(req.params.id || '');
    if (!SAFE_ID_REGEX.test(id)) {
      res.status(400).json({ error: 'Invalid media ID' });
      return;
    }
    const raw = await fetchRawMediaById(id);
    if (!raw) {
      res.status(404).json({ error: `Media #${id} not found` });
      return;
    }
    res.json(toPublicMediaItem(raw, baseUrl));
  });

  app.get('/api/preview/v2/:vid', async (req: Request, res: Response) => {
    const baseUrl = getPublicOrigin(req);
    const vid = String(req.params.vid || '');
    if (!SAFE_ID_REGEX.test(vid)) {
      res.status(400).json({ error: 'Invalid preview ID' });
      return;
    }
    const raw = await fetchRawMediaById(vid);
    if (!raw) {
      res.status(404).json({ error: `Preview #${vid} not found` });
      return;
    }
    const pub = toPublicMediaItem(raw, baseUrl);
    res.json({
      preview: {
        id: pub.id,
        title: pub.title,
        image: pub.image,
        playingUrl: pub.streamurl,
        nxt_playing_url: pub.streamurl,
        streamUrl: pub.streamurl,
        quality: pub.quality,
        duration: pub.duration,
        vj: pub.vj,
      },
    });
  });

  app.get('/series/:id', async (req: Request, res: Response) => {
    const baseUrl = getPublicOrigin(req);
    const key = String(req.params.id || '');
    if (!SAFE_ID_REGEX.test(key)) {
      res.status(400).json({ error: 'Invalid series identifier' });
      return;
    }
    const resolved = await resolveLiveSeries(key);
    if (!resolved) {
      res.json({
        title: `Series ${key}`,
        slug: `series-${key}`,
        series_code: key,
        series_codes: [],
        season_count: 0,
        episode_count: 0,
        count: 0,
        image: '',
        vj: 'VJ Junior',
        description: '',
        seasons: [],
        episodes: [],
      });
      return;
    }

    res.json(toPublicSeries(resolved, baseUrl));
  });

  // Real image proxy endpoint: streams real upstream artwork with zero generated placeholder images
  app.get('/img/:kind/:key', async (req: Request, res: Response) => {
    const kind = String(req.params.kind || 'm').toLowerCase();
    const rawKey = String(req.params.key || '').replace(/\.(jpg|jpeg|png|webp)$/i, '');
    if (!/^[a-z]$/.test(kind) || !SAFE_ID_REGEX.test(rawKey)) {
      res.status(400).end();
      return;
    }

    const targetImageUrl = await resolveImageTarget(kind, rawKey);

    if (targetImageUrl && /^https?:\/\//i.test(targetImageUrl)) {
      try {
        const upstream = await fetch(safeExternalUrl(targetImageUrl), {
          headers: {
            'User-Agent': MEDIA_FETCH_UA,
            Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
          },
          redirect: 'follow',
          signal: AbortSignal.timeout(10000),
        });
        if (upstream.ok && upstream.body) {
          const ct = upstream.headers.get('content-type') || 'image/jpeg';
          res.setHeader('Content-Type', ct);
          res.setHeader('Cache-Control', 'public, max-age=86400');
          const cl = upstream.headers.get('content-length');
          if (cl) res.setHeader('Content-Length', cl);
          const nodeStream = Readable.fromWeb(
            upstream.body as unknown as import('stream/web').ReadableStream
          );
          nodeStream.on('error', () => {
            if (!res.headersSent) res.status(502);
            res.end();
          });
          nodeStream.pipe(res);
          return;
        }
      } catch {
        // Real image fetch failed
      }
    }

    res.status(404).end();
  });

  const MAX_STREAM_CHUNK = 4 * 1024 * 1024; // 4 MB keeps every Cloud Run HTTP response well under 32 MB

  function buildBoundedRangeHeader(rangeHeader?: string): string {
    if (!rangeHeader) {
      return `bytes=0-${MAX_STREAM_CHUNK - 1}`;
    }
    const std = /^bytes=(\d+)-(\d*)$/i.exec(rangeHeader.trim());
    if (std) {
      const start = Number(std[1]);
      const reqEnd = std[2] ? Number(std[2]) : undefined;
      const cappedEnd =
        reqEnd !== undefined && Number.isFinite(reqEnd) && reqEnd >= start
          ? Math.min(reqEnd, start + MAX_STREAM_CHUNK - 1)
          : start + MAX_STREAM_CHUNK - 1;
      return `bytes=${start}-${cappedEnd}`;
    }
    const suffix = /^bytes=-(\d+)$/i.exec(rangeHeader.trim());
    if (suffix) {
      const len = Math.min(Number(suffix[1]), MAX_STREAM_CHUNK);
      return `bytes=-${len}`;
    }
    return `bytes=0-${MAX_STREAM_CHUNK - 1}`;
  }

  async function fetchUpstreamMedia(
    url: string,
    method: 'GET' | 'HEAD',
    headers: Record<string, string>
  ): Promise<globalThis.Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 15000);
    try {
      const res = await fetch(safeExternalUrl(url), {
        method,
        headers,
        redirect: 'follow',
        signal: controller.signal,
      });
      clearTimeout(timer);
      return res;
    } catch (err) {
      clearTimeout(timer);
      throw err;
    }
  }

  function renderHtmlPlayerPage(id: string, title: string, baseUrl: string): string {
    const isChannel = id.startsWith('ch-');
    const safeTitle = escapeHtml(title || `UG SHACKS #${id}`);
    const posterUrl = `${baseUrl}/img/${isChannel ? 'c' : 'm'}/${encodeURIComponent(id)}.jpg`;
    const streamUrl = `${baseUrl}/stream/${encodeURIComponent(id)}`;
    const dlUrl = `${baseUrl}/api/dl/${encodeURIComponent(id)}`;
    const jsonUrl = isChannel ? `${baseUrl}/api/channels` : `${baseUrl}/movie/${encodeURIComponent(id)}`;
    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="referrer" content="no-referrer" />
  <title>${safeTitle} — UG SHACKS Movie API</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; background: #020617; color: #f8fafc; font-family: system-ui, -apple-system, sans-serif; min-height: 100vh; display: flex; flex-direction: column; }
    header { padding: 14px 20px; border-bottom: 1px solid #1e293b; display: flex; align-items: center; justify-content: space-between; gap: 12px; background: #020617; }
    .brand { font-weight: 800; font-size: 15px; color: #fff; text-decoration: none; }
    .title { font-size: 13px; color: #cbd5e1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 50vw; }
    .actions { display: flex; gap: 8px; flex-wrap: wrap; }
    .btn { padding: 8px 12px; border-radius: 8px; background: #1e293b; color: #f1f5f9; text-decoration: none; font-size: 12px; font-weight: 600; border: 1px solid #334155; }
    .btn:hover { background: #334155; }
    main { flex: 1; display: flex; align-items: center; justify-content: center; padding: 16px; background: #000; }
    .stage { position: relative; width: 100%; max-width: 1120px; display: flex; align-items: center; justify-content: center; }
    video { width: 100%; max-height: 82vh; background: #000; border-radius: 12px; border: 1px solid #1e293b; outline: none; }
    .unmute-btn { position: absolute; top: 16px; right: 16px; z-index: 10; padding: 9px 14px; border-radius: 999px; border: 1px solid rgba(255,255,255,0.25); background: rgba(225,29,72,0.92); color: #fff; font-size: 12px; font-weight: 700; cursor: pointer; box-shadow: 0 8px 24px rgba(0,0,0,0.45); }
    .unmute-btn:hover { background: #e11d48; }
  </style>
</head>
<body>
  <header>
    <a class="brand" href="${escapeHtml(baseUrl)}/">UG SHACKS Movie API</a>
    <div class="title">${safeTitle}</div>
    <div class="actions">
      <a class="btn" href="${escapeHtml(dlUrl)}">Download MP4</a>
      <a class="btn" href="${escapeHtml(jsonUrl)}" target="_blank" rel="noreferrer">API JSON</a>
    </div>
  </header>
  <main>
    <div class="stage">
      <button id="unmuteBtn" type="button" class="unmute-btn" hidden>Tap to Unmute Sound</button>
      <video id="player" controls autoplay playsinline preload="auto" poster="${escapeHtml(posterUrl)}" src="${escapeHtml(streamUrl)}"></video>
    </div>
  </main>
  <script>
    (function () {
      var v = document.getElementById('player');
      var btn = document.getElementById('unmuteBtn');
      if (!v) return;
      function showUnmute() { if (btn) btn.hidden = false; }
      function hideUnmute() { if (btn) btn.hidden = true; }
      if (btn) {
        btn.addEventListener('click', function () {
          v.muted = false;
          v.volume = 1;
          var p = v.play();
          if (p && p.catch) p.catch(function () {});
          hideUnmute();
        });
      }
      v.addEventListener('volumechange', function () {
        if (!v.muted) hideUnmute();
      });
      function startAutoPlay() {
        var p = v.play();
        if (p && typeof p.catch === 'function') {
          p.catch(function () {
            v.muted = true;
            var mp = v.play();
            if (mp && typeof mp.then === 'function') {
              mp.then(showUnmute).catch(function () {});
            } else {
              showUnmute();
            }
          });
        }
      }
      if (v.readyState >= 2) {
        startAutoPlay();
      } else {
        v.addEventListener('canplay', startAutoPlay, { once: true });
        startAutoPlay();
      }
    })();
  </script>
</body>
</html>`;
  }

  function renderHtmlDownloaderPage(
    id: string,
    title: string,
    totalBytes: number,
    baseUrl: string
  ): string {
    const safeTitle = escapeHtml(title || `UG SHACKS #${id}`);
    const safeFile =
      (title || `ugshacks_${id}`).replace(/[^a-zA-Z0-9._-]+/g, '_') + '.mp4';
    const streamUrl = `${baseUrl}/stream/${encodeURIComponent(id)}`;
    const sizeMb = totalBytes > 0 ? `${(totalBytes / (1024 * 1024)).toFixed(1)} MB` : 'Large MP4';
    return `<!doctype html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="referrer" content="no-referrer" />
  <title>Download ${safeTitle} — UG SHACKS Movie API</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; background: #020617; color: #f8fafc; font-family: system-ui, -apple-system, sans-serif; min-height: 100vh; display: flex; align-items: center; justify-content: center; padding: 20px; }
    .card { width: 100%; max-width: 520px; background: #0f172a; border: 1px solid #1e293b; border-radius: 16px; padding: 24px; }
    h1 { margin: 0 0 8px; font-size: 18px; }
    p { margin: 0 0 16px; font-size: 13px; color: #94a3b8; line-height: 1.5; }
    .bar-wrap { width: 100%; height: 10px; background: #020617; border-radius: 999px; overflow: hidden; border: 1px solid #1e293b; margin-bottom: 12px; }
    .bar { height: 100%; width: 0%; background: #e11d48; transition: width .2s; }
    .status { font-size: 12px; font-family: monospace; color: #34d399; margin-bottom: 18px; }
    .row { display: flex; gap: 10px; flex-wrap: wrap; }
    button, a.btn { padding: 10px 16px; border-radius: 10px; font-size: 13px; font-weight: 600; cursor: pointer; text-decoration: none; border: none; }
    button.primary { background: #e11d48; color: #fff; }
    button.primary:disabled { opacity: 0.5; cursor: not-allowed; }
    a.btn { background: #1e293b; color: #e2e8f0; border: 1px solid #334155; }
  </style>
</head>
<body>
  <div class="card">
    <h1>${safeTitle}</h1>
    <p>File: <strong>${escapeHtml(safeFile)}</strong> (${escapeHtml(sizeMb)})<br/>Streamed in parallel 4 MB chunks directly from UG SHACKS Movie API.</p>
    <div class="bar-wrap"><div id="bar" class="bar"></div></div>
    <div id="status" class="status">Ready to download</div>
    <div class="row">
      <button id="dlBtn" class="primary" onclick="startDownload()">Start MP4 Download</button>
    </div>
  </div>
  <script>
    const STREAM_URL = ${JSON.stringify(streamUrl)};
    const DOWNLOAD_URL = ${JSON.stringify(`${baseUrl}/download/${encodeURIComponent(id)}`)};
    const FILE_NAME = ${JSON.stringify(safeFile)};
    const TOTAL = ${Number(totalBytes) || 0};
    const CHUNK = ${MAX_STREAM_CHUNK};

    async function startDownload() {
      const btn = document.getElementById('dlBtn');
      const status = document.getElementById('status');
      const bar = document.getElementById('bar');
      btn.disabled = true;
      try {
        let total = TOTAL;
        if (!total) {
          const head = await fetch(STREAM_URL, { method: 'HEAD' });
          total = Number(head.headers.get('content-length') || 0);
        }
        if (!total) throw new Error('Could not determine file size');

        if (window.showSaveFilePicker) {
          const handle = await window.showSaveFilePicker({
            suggestedName: FILE_NAME,
            types: [{ description: 'MP4 Video', accept: { 'video/mp4': ['.mp4'] } }]
          });
          const writable = await handle.createWritable();
          for (let offset = 0; offset < total; offset += CHUNK) {
            const end = Math.min(offset + CHUNK - 1, total - 1);
            const r = await fetch(STREAM_URL, { headers: { Range: 'bytes=' + offset + '-' + end } });
            if (!r.ok && r.status !== 206) throw new Error('Chunk failed: ' + r.status);
            await writable.write(await r.arrayBuffer());
            const pct = Math.min(100, Math.round(((end + 1) / total) * 100));
            bar.style.width = pct + '%';
            status.textContent = pct + '% (' + ((end + 1) / 1048576).toFixed(1) + ' / ' + (total / 1048576).toFixed(1) + ' MB)';
          }
          await writable.close();
          status.textContent = 'Download complete: ' + FILE_NAME;
        } else {
          if (total > 600 * 1024 * 1024) {
            status.textContent = 'Starting direct MP4 download (' + (total / 1048576).toFixed(0) + ' MB)...';
            const directLink = document.createElement('a');
            directLink.href = DOWNLOAD_URL;
            directLink.download = FILE_NAME;
            document.body.appendChild(directLink);
            directLink.click();
            directLink.remove();
            btn.disabled = false;
            return;
          }
          const parts = [];
          for (let offset = 0; offset < total; offset += CHUNK) {
            const end = Math.min(offset + CHUNK - 1, total - 1);
            const r = await fetch(STREAM_URL, { headers: { Range: 'bytes=' + offset + '-' + end } });
            if (!r.ok && r.status !== 206) throw new Error('Chunk failed: ' + r.status);
            parts.push(await r.arrayBuffer());
            const pct = Math.min(100, Math.round(((end + 1) / total) * 100));
            bar.style.width = pct + '%';
            status.textContent = pct + '%';
          }
          const blob = new Blob(parts, { type: 'video/mp4' });
          const a = document.createElement('a');
          a.href = URL.createObjectURL(blob);
          a.download = FILE_NAME;
          a.click();
          status.textContent = 'Download complete: ' + FILE_NAME;
        }
      } catch (e) {
        status.textContent = e && e.message ? e.message : 'Download interrupted';
      } finally {
        btn.disabled = false;
      }
    }
  </script>
</body>
</html>`;
  }

  const proxyVideoStream = async (
    req: Request,
    res: Response,
    asAttachment = false
  ) => {
    const baseUrl = getPublicOrigin(req);
    const id = String(req.params.id || '');
    if (!SAFE_ID_REGEX.test(id)) {
      res.status(400).json({ error: 'Invalid stream ID' });
      return;
    }
    const resolved = await resolveVideoTarget(id);

    if (!resolved?.url) {
      res.status(404).json({ error: `Media stream #${id} not found` });
      return;
    }

    const isBrowserDocNav =
      req.method === 'GET' &&
      !req.headers.range &&
      Boolean(req.headers.accept?.includes('text/html')) &&
      req.headers['sec-fetch-dest'] !== 'video';

    if (isBrowserDocNav && !asAttachment) {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'no-store');
      res.send(renderHtmlPlayerPage(id, resolved.title, baseUrl));
      return;
    }

    try {
      const targetUrl = resolved.url;
      const baseFetchHeaders: Record<string, string> = {
        'User-Agent': MEDIA_FETCH_UA,
      };

      let skipRangeCap = false;
      if (asAttachment && isBrowserDocNav) {
        let totalBytes = 0;
        try {
          const headRes = await fetchUpstreamMedia(targetUrl, 'HEAD', baseFetchHeaders);
          totalBytes = Number(headRes.headers.get('content-length') || 0);
        } catch {
          totalBytes = 0;
        }
        if (totalBytes === 0 || totalBytes > 24 * 1024 * 1024) {
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          res.setHeader('Cache-Control', 'no-store');
          res.send(renderHtmlDownloaderPage(id, resolved.title, totalBytes, baseUrl));
          return;
        }
        skipRangeCap = true;
      }

      const fetchHeaders: Record<string, string> = { ...baseFetchHeaders };
      if (req.method !== 'HEAD' && !skipRangeCap) {
        fetchHeaders.Range = buildBoundedRangeHeader(req.headers.range);
        if (req.headers['if-range']) {
          fetchHeaders['If-Range'] = String(req.headers['if-range']);
        }
      }

      let upstream = await fetchUpstreamMedia(
        targetUrl,
        req.method === 'HEAD' ? 'HEAD' : 'GET',
        fetchHeaders
      );

      if (!upstream.ok && upstream.status !== 206) {
        const localFallback = findLocalMediaById(id);
        if (localFallback?.playingurl && localFallback.playingurl !== targetUrl) {
          upstream = await fetchUpstreamMedia(
            localFallback.playingurl,
            req.method === 'HEAD' ? 'HEAD' : 'GET',
            fetchHeaders
          );
        }
      }

      if (!upstream.ok && upstream.status !== 206) {
        res.status(upstream.status === 416 ? 416 : 502).json({
          error:
            upstream.status === 416
              ? 'Requested byte range out of bounds'
              : 'Media stream temporarily unavailable',
        });
        return;
      }

      res.status(upstream.status);
      const safeHeaders = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag'];
      for (const h of safeHeaders) {
        const val = upstream.headers.get(h);
        if (val) res.setHeader(h, val);
      }
      if (!upstream.headers.get('accept-ranges')) {
        res.setHeader('Accept-Ranges', 'bytes');
      }
      if (!upstream.headers.get('content-type')) {
        res.setHeader('Content-Type', 'video/mp4');
      }
      if (asAttachment) {
        const safeFilename =
          (resolved.title || `ugshacks_${id}`).replace(/[^a-zA-Z0-9._-]+/g, '_') + '.mp4';
        res.setHeader('Content-Disposition', `attachment; filename="${safeFilename}"`);
      }

      if (req.method === 'HEAD' || !upstream.body) {
        res.end();
        return;
      }

      const nodeStream = Readable.fromWeb(
        upstream.body as unknown as import('stream/web').ReadableStream
      );
      nodeStream.on('error', () => {
        if (!res.headersSent) res.status(502);
        res.end();
      });
      req.on('close', () => {
        nodeStream.destroy();
      });
      nodeStream.pipe(res);
    } catch {
      if (!res.headersSent) {
        res.status(502).json({ error: 'Media stream temporarily unavailable' });
      }
    }
  };

  const proxyDirectDownload = async (req: Request, res: Response) => {
    const id = String(req.params.id || '');
    if (!SAFE_ID_REGEX.test(id)) {
      res.status(400).json({ error: 'Invalid download ID' });
      return;
    }

    const resolved = await resolveVideoTarget(id);
    if (!resolved?.url) {
      res.status(404).json({ error: `Media #${id} not found` });
      return;
    }

    try {
      const targetUrl = resolved.url;
      const fetchHeaders: Record<string, string> = {
        'User-Agent': MEDIA_FETCH_UA,
      };
      if (req.method !== 'HEAD' && req.headers.range) {
        fetchHeaders.Range = String(req.headers.range);
        if (req.headers['if-range']) {
          fetchHeaders['If-Range'] = String(req.headers['if-range']);
        }
      }

      const fetchFullUpstream = async (url: string) => {
        const controller = new AbortController();
        // Only time out connection/headers; pipe body continuously for large downloads
        const connectTimer = setTimeout(() => controller.abort(), 20000);
        try {
          const upstreamRes = await fetch(safeExternalUrl(url), {
            method: req.method === 'HEAD' ? 'HEAD' : 'GET',
            headers: fetchHeaders,
            redirect: 'follow',
            signal: controller.signal,
          });
          clearTimeout(connectTimer);
          return upstreamRes;
        } catch (err) {
          clearTimeout(connectTimer);
          throw err;
        }
      };

      let upstream = await fetchFullUpstream(targetUrl);
      if (!upstream.ok && upstream.status !== 206) {
        const localFallback = findLocalMediaById(id);
        if (localFallback?.playingurl && localFallback.playingurl !== targetUrl) {
          upstream = await fetchFullUpstream(localFallback.playingurl);
        }
      }

      if (!upstream.ok && upstream.status !== 206) {
        res.status(upstream.status === 416 ? 416 : 502).json({
          error:
            upstream.status === 416
              ? 'Requested byte range out of bounds'
              : 'Direct download temporarily unavailable',
        });
        return;
      }

      res.status(upstream.status);
      const safeHeaders = ['content-length', 'content-range', 'accept-ranges', 'etag'];
      for (const h of safeHeaders) {
        const val = upstream.headers.get(h);
        if (val) res.setHeader(h, val);
      }
      if (!upstream.headers.get('accept-ranges')) {
        res.setHeader('Accept-Ranges', 'bytes');
      }
      const upstreamCt = upstream.headers.get('content-type') || '';
      res.setHeader(
        'Content-Type',
        upstreamCt && !upstreamCt.includes('text/html') ? upstreamCt : 'video/mp4'
      );
      res.setHeader('Cache-Control', 'no-store');
      const cleanName =
        (resolved.title || `ugshacks_${id}`)
          .replace(/[^a-zA-Z0-9._ -]+/g, '_')
          .replace(/\s+/g, '_')
          .replace(/^_+|_+$/g, '') || `ugshacks_${id}`;
      const safeFilename = cleanName.toLowerCase().endsWith('.mp4') ? cleanName : `${cleanName}.mp4`;
      res.setHeader('Content-Disposition', `attachment; filename="${safeFilename}"`);

      if (req.method === 'HEAD' || !upstream.body) {
        res.end();
        return;
      }

      const nodeStream = Readable.fromWeb(
        upstream.body as unknown as import('stream/web').ReadableStream
      );
      nodeStream.on('error', () => {
        if (!res.headersSent) res.status(502);
        res.end();
      });
      req.on('close', () => {
        nodeStream.destroy();
      });
      nodeStream.pipe(res);
    } catch {
      if (!res.headersSent) {
        res.status(502).json({ error: 'Direct download temporarily unavailable' });
      }
    }
  };

  // All playback & download routes stream directly through UG SHACKS Movie API (no external Location leaks)
  app.get('/stream/:id', (req, res) => proxyVideoStream(req, res, false));
  app.head('/stream/:id', (req, res) => proxyVideoStream(req, res, false));
  app.get('/movie/:id/play', (req, res) => proxyVideoStream(req, res, false));
  app.head('/movie/:id/play', (req, res) => proxyVideoStream(req, res, false));
  app.get('/api/dl/:id', (req, res) => proxyVideoStream(req, res, true));
  app.head('/api/dl/:id', (req, res) => proxyVideoStream(req, res, true));
  app.get('/download/:id', proxyDirectDownload);
  app.head('/download/:id', proxyDirectDownload);
  app.get('/dl/:id', proxyDirectDownload);
  app.head('/dl/:id', proxyDirectDownload);

  app.get('/api/channels', async (req: Request, res: Response) => {
    const baseUrl = getPublicOrigin(req);
    const upstream = await tryUpstreamJson<Partial<LiveChannel>[]>('/api/channels');
    if (Array.isArray(upstream) && upstream.length > 0) {
      res.json(upstream.map((ch) => toPublicChannel(ch, baseUrl)));
      return;
    }
    res.json(getEffectiveLiveChannels().map((ch) => toPublicChannel(ch, baseUrl)));
  });

  app.get('/api/presets', (req: Request, res: Response) => {
    const baseUrl = getPublicOrigin(req);
    const localizedPresets = ENDPOINT_PRESETS.map((preset) => {
      const sampleItem =
        preset.id === 'direct-movie-query'
          ? SAMPLE_JUST_SAY_IT
          : preset.id === 'series-resolver'
            ? SAMPLE_BUTTERFLY
            : preset.id === 'preview-enrich'
              ? SAMPLE_SACRIFICE
              : SAMPLE_PSYCHOKINESIS;

      return {
        ...preset,
        path: `${baseUrl}${preset.path}`,
        upstreamCall: {
          ...preset.upstreamCall,
          target: `${baseUrl}${preset.path}`,
        },
        responsePreview: {
          ...preset.responsePreview,
          body:
            preset.id === 'preview-enrich'
              ? {
                  query: 'Sacrifice',
                  total: 1,
                  movies: [
                    {
                      id: SAMPLE_SACRIFICE.id,
                      title: SAMPLE_SACRIFICE.title,
                      vj: SAMPLE_SACRIFICE.vj,
                      image: SAMPLE_SACRIFICE.image,
                      playingurl: `${baseUrl}/stream/${SAMPLE_SACRIFICE.id}`,
                      streamurl: `${baseUrl}/stream/${SAMPLE_SACRIFICE.id}`,
                      downloadurl: `${baseUrl}/download/${SAMPLE_SACRIFICE.id}`,
                      quality: SAMPLE_SACRIFICE.quality,
                      duration: SAMPLE_SACRIFICE.duration,
                    },
                  ],
                }
              : preset.id === 'direct-movie-query'
                ? {
                    id: SAMPLE_JUST_SAY_IT.id,
                    title: SAMPLE_JUST_SAY_IT.title,
                    vj: SAMPLE_JUST_SAY_IT.vj,
                    size: SAMPLE_JUST_SAY_IT.size,
                    duration: SAMPLE_JUST_SAY_IT.duration,
                    image: SAMPLE_JUST_SAY_IT.image,
                    playingurl: `${baseUrl}/stream/${SAMPLE_JUST_SAY_IT.id}`,
                    streamurl: `${baseUrl}/stream/${SAMPLE_JUST_SAY_IT.id}`,
                    downloadurl: `${baseUrl}/download/${SAMPLE_JUST_SAY_IT.id}`,
                  }
                : preset.id === 'series-resolver'
                  ? {
                      title: 'Butterfly',
                      slug: 'butterfly',
                      series_code: SAMPLE_BUTTERFLY.series_code,
                      season_count: 1,
                      episode_count: 1,
                      image: SAMPLE_BUTTERFLY.image,
                      sampleStream: `${baseUrl}/stream/${sampleItem.id}`,
                      sampleDownload: `${baseUrl}/download/${sampleItem.id}`,
                    }
                  : '',
        },
      };
    });
    res.json(localizedPresets);
  });

  app.get('/api/worker-code', (req: Request, res: Response) => {
    const baseUrl = getPublicOrigin(req);
    const localizedFeatures = WORKER_CODE_DATA.features.map((feat) => ({
      ...feat,
      behavior: feat.behavior.map((b) => sanitizeText(b, b)),
    }));
    const localizedSource = WORKER_CODE_DATA.workerSource.replace(
      /const gatewayOrigin = env\.GATEWAY_ORIGIN;/g,
      `const gatewayOrigin = env.GATEWAY_ORIGIN || '${baseUrl}';`
    );
    res.json({
      baseUrl,
      features: localizedFeatures,
      workerSource: localizedSource,
    });
  });

  app.get('/api/audit', (_req: Request, res: Response) => {
    res.json(AUDIT_REPORT);
  });

  // Shorthand route /:id -> movie JSON resolver (supports sha-<digits> and legacy numeric IDs)
  app.get(/^\/(sha-\d+|\d+)$/i, async (req: Request, res: Response) => {
    const baseUrl = getPublicOrigin(req);
    const id = req.params[0];
    const raw = await fetchRawMediaById(id);
    if (!raw) {
      res.status(404).json({ error: `Media #${id} not found` });
      return;
    }
    res.json(toPublicMediaItem(raw, baseUrl));
  });

  if (mode === 'netlify') {
    // On Netlify the built frontend in dist/ is served by the CDN before requests
    // reach this server, so anything that gets here unmatched is a real 404.
    app.use((_req: Request, res: Response) => {
      res.status(404).json({ error: 'Not Found' });
    });
  } else if (mode === 'dev') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      const indexFile = path.join(distDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build output not found. Run npm run build.');
      }
    });
  }

  return new Promise<void>((resolve) => {
    app.listen(PORT, '0.0.0.0', () => {
      console.log(`UG SHACKS Movie API server listening on http://0.0.0.0:${PORT}`);
      void warmRegistries().catch((err) => console.error('Registry warm-up failed:', err));
      resolve();
    });
  });
}

// Start automatically only when this file is run directly (`npm run dev` / `npm start`).
// On Netlify, netlify/server/index.ts imports createApp() and starts it instead.
const isDirectRun = path.resolve(process.argv[1] ?? '') === __filename;
if (isDirectRun) {
  createApp().catch((err) => {
    console.error('Failed to start server:', err);
    process.exit(1);
  });
}
