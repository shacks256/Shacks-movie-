import dns from 'dns/promises';
import net from 'net';
import type { MediaItem } from '../src/types.ts';
import { getEffectiveCatalogMovies, isValidHttpUrl } from './admin-store.ts';
import { resolveShaIdOrLegacy } from './data.ts';

export interface ScrapedCandidate {
  id: string;
  title: string;
  vj: string;
  category_id: string;
  category_name: string;
  duration: string;
  size: string;
  image: string;
  playingurl: string;
  description: string;
  type: 'MOVIE' | 'SERIES';
  is_series: boolean;
  series_code: string;
  quality: string;
  duplicate: boolean;
  duplicateReason?: string;
}

const MAX_SCRAPE_BYTES = 2 * 1024 * 1024;
const SCRAPE_TIMEOUT_MS = 10000;

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 192 && b === 0) return true;
  if (a >= 224) return true;
  return false;
}

function isPrivateOrReservedIp(ip: string): boolean {
  const lower = ip.toLowerCase();
  if (net.isIPv4(lower)) return isPrivateOrReservedIpv4(lower);
  if (net.isIPv6(lower)) {
    if (lower === '::1' || lower === '::') return true;
    if (lower.startsWith('::ffff:')) {
      return isPrivateOrReservedIpv4(lower.slice(7));
    }
    if (lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe8') || lower.startsWith('fe9') || lower.startsWith('fea') || lower.startsWith('feb')) {
      return true;
    }
    return false;
  }
  return true;
}

export async function assertSafePublicTarget(rawUrl: string): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error('Please enter a valid http:// or https:// URL.');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only http:// and https:// URLs are permitted.');
  }
  if (parsed.username || parsed.password) {
    throw new Error('URLs with embedded credentials are not allowed.');
  }

  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (
    !host ||
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal'
  ) {
    throw new Error('Local or private network hostnames cannot be scraped.');
  }

  if (net.isIP(host)) {
    if (isPrivateOrReservedIp(host)) {
      throw new Error('Private or loopback IP addresses cannot be scraped.');
    }
    return parsed;
  }

  let resolved: Array<{ address: string }>;
  try {
    resolved = await dns.lookup(host, { all: true });
  } catch {
    throw new Error(`Could not resolve hostname: ${host}`);
  }

  if (!resolved.length || resolved.some((entry) => isPrivateOrReservedIp(entry.address))) {
    throw new Error('Target host resolves to a restricted network address.');
  }

  return parsed;
}

function buildDedupeLookups(existing: MediaItem[]) {
  const idSet = new Set<string>();
  const sigSet = new Set<string>();
  for (const item of existing) {
    idSet.add(item.id.toLowerCase());
    const sig = `${item.title.trim().toLowerCase()}|${(item.vj || '').trim().toLowerCase()}`;
    sigSet.add(sig);
  }
  return { idSet, sigSet };
}

function annotateDuplicates(candidates: Omit<ScrapedCandidate, 'duplicate' | 'duplicateReason'>[]): ScrapedCandidate[] {
  const { idSet, sigSet } = buildDedupeLookups(getEffectiveCatalogMovies());
  const batchIds = new Set<string>();
  const batchSigs = new Set<string>();

  return candidates.map((item) => {
    const sig = `${item.title.trim().toLowerCase()}|${item.vj.trim().toLowerCase()}`;
    const canonicalId = item.id ? resolveShaIdOrLegacy(item.id).toLowerCase() : '';
    let duplicate = false;
    let duplicateReason: string | undefined;

    if (canonicalId && idSet.has(canonicalId)) {
      duplicate = true;
      duplicateReason = `ID ${canonicalId} already exists in catalog`;
    } else if (sigSet.has(sig)) {
      duplicate = true;
      duplicateReason = `"${item.title}" (${item.vj}) already exists in catalog`;
    } else if (canonicalId && batchIds.has(canonicalId)) {
      duplicate = true;
      duplicateReason = `Duplicate ID ${canonicalId} in import batch`;
    } else if (batchSigs.has(sig)) {
      duplicate = true;
      duplicateReason = `Duplicate title + VJ in batch`;
    }

    if (canonicalId) batchIds.add(canonicalId);
    batchSigs.add(sig);

    return {
      ...item,
      duplicate,
      duplicateReason,
    };
  });
}

function extractMediaFromRecord(
  rec: Record<string, unknown>,
  fallbackOrigin?: string
): Omit<ScrapedCandidate, 'duplicate' | 'duplicateReason'> | null {
  const titleRaw =
    rec.title || rec.name || rec.movie_title || rec.series_title || rec.label;
  if (typeof titleRaw !== 'string' || !titleRaw.trim()) return null;

  const rawIdVal = String(rec.id || rec.movie_id || rec.vid || '').trim();
  const rawImg = String(rec.image || rec.poster || rec.thumbnail || rec.backdrop || '').trim();
  const rawPlay = String(
    rec.playingurl || rec.playingUrl || rec.video_url || rec.stream_url || rec.url || ''
  ).trim();

  const resolveRelative = (candidate: string): string => {
    if (!candidate) return '';
    if (isValidHttpUrl(candidate)) return candidate;
    if (fallbackOrigin && (candidate.startsWith('/') || candidate.startsWith('http'))) {
      try {
        const resolved = new URL(candidate, fallbackOrigin).toString();
        return isValidHttpUrl(resolved) ? resolved : '';
      } catch {
        return '';
      }
    }
    return '';
  };

  const image = resolveRelative(rawImg);
  const playingurl = resolveRelative(rawPlay);
  const isSeries =
    Boolean(rec.is_series) ||
    String(rec.type || '').toUpperCase() === 'SERIES' ||
    String(rec.media_type || '').toLowerCase() === 'serie';

  return {
    id: rawIdVal && rawIdVal !== '0' ? rawIdVal : '',
    title: titleRaw.trim(),
    vj: String(rec.vj || rec.narrator || 'VJ Junior').trim() || 'VJ Junior',
    category_id: String(rec.category_id || (isSeries ? '5' : '1')).trim(),
    category_name: String(
      rec.category_name || rec.genre || rec.category || (isSeries ? 'TV Series' : 'Movies')
    ).trim(),
    duration: String(rec.duration || rec.runtime || (isSeries ? '00h 48m' : '01h 32m')).trim(),
    size: String(rec.size || '850 MB').trim(),
    image,
    playingurl,
    description: String(rec.description || rec.overview || rec.synopsis || '').trim(),
    type: isSeries ? 'SERIES' : 'MOVIE',
    is_series: isSeries,
    series_code: String(rec.series_code || (rawIdVal && rawIdVal !== '0' ? rawIdVal : '')).trim(),
    quality: String(rec.quality || '1080p HD').trim(),
  };
}

export function extractCandidatesFromJsonPayload(
  payload: unknown,
  sourceOrigin?: string
): ScrapedCandidate[] {
  const records: Record<string, unknown>[] = [];

  const collect = (node: unknown) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      node.forEach(collect);
      return;
    }
    const obj = node as Record<string, unknown>;
    if (Array.isArray(obj.items)) obj.items.forEach(collect);
    if (Array.isArray(obj.movies)) obj.movies.forEach(collect);
    if (Array.isArray(obj.results)) obj.results.forEach(collect);
    if (Array.isArray(obj.data)) obj.data.forEach(collect);
    if (Array.isArray(obj.series)) {
      obj.series.forEach((s) => {
        if (s && typeof s === 'object') {
          const sObj = s as Record<string, unknown>;
          if (Array.isArray(sObj.episodes)) sObj.episodes.forEach(collect);
          if (Array.isArray(sObj.seasons)) {
            sObj.seasons.forEach((sn) => {
              if (sn && typeof sn === 'object' && Array.isArray((sn as Record<string, unknown>).episodes)) {
                ((sn as Record<string, unknown>).episodes as unknown[]).forEach(collect);
              }
            });
          }
        }
      });
    }
    if (typeof obj.title === 'string' || typeof obj.name === 'string') {
      records.push(obj);
    }
  };

  collect(payload);

  const rawList: Omit<ScrapedCandidate, 'duplicate' | 'duplicateReason'>[] = [];
  for (const rec of records) {
    const item = extractMediaFromRecord(rec, sourceOrigin);
    if (item) rawList.push(item);
  }

  return annotateDuplicates(rawList);
}

function decodeBasicHtmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractMeta(html: string, nameOrProp: string): string {
  const escaped = nameOrProp.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const p1 = new RegExp(
    `<meta[^>]+(?:property|name)=["']${escaped}["'][^>]+content=["']([^"']+)["']`,
    'i'
  );
  const p2 = new RegExp(
    `<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${escaped}["']`,
    'i'
  );
  const match = p1.exec(html) || p2.exec(html);
  return match?.[1] ? decodeBasicHtmlEntities(match[1]) : '';
}

function extractCandidatesFromHtml(html: string, pageUrl: URL): ScrapedCandidate[] {
  const origin = pageUrl.origin;
  const collected: Omit<ScrapedCandidate, 'duplicate' | 'duplicateReason'>[] = [];

  // 1. Parse schema.org JSON-LD blocks
  const ldRegex = /<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let ldMatch: RegExpExecArray | null;
  while ((ldMatch = ldRegex.exec(html)) !== null) {
    try {
      const json = JSON.parse(ldMatch[1].trim());
      const items = Array.isArray(json) ? json : [json];
      for (const entry of items) {
        if (!entry || typeof entry !== 'object') continue;
        const typeStr = String(entry['@type'] || '');
        if (/movie|tvseries|videoobject|creativework/i.test(typeStr)) {
          const isSeries = /tvseries/i.test(typeStr);
          const rawImg =
            typeof entry.image === 'string'
              ? entry.image
              : Array.isArray(entry.image)
                ? String(entry.image[0] || '')
                : String(entry.thumbnailUrl || '');
          const rawVideo = String(
            entry.contentUrl || entry.embedUrl || entry.url || ''
          ).trim();

          let resolvedImg = '';
          let resolvedVid = '';
          try {
            if (rawImg) resolvedImg = new URL(rawImg, origin).toString();
          } catch {
            resolvedImg = '';
          }
          try {
            if (rawVideo && /\.(mp4|m3u8|webm)(\?|$)/i.test(rawVideo)) {
              resolvedVid = new URL(rawVideo, origin).toString();
            }
          } catch {
            resolvedVid = '';
          }

          if (typeof entry.name === 'string' && entry.name.trim()) {
            collected.push({
              id: '',
              title: decodeBasicHtmlEntities(entry.name),
              vj: 'VJ Junior',
              category_id: isSeries ? '5' : '1',
              category_name: Array.isArray(entry.genre)
                ? String(entry.genre[0] || 'Movies')
                : String(entry.genre || (isSeries ? 'TV Series' : 'Movies')),
              duration: String(entry.duration || '01h 32m'),
              size: '850 MB',
              image: isValidHttpUrl(resolvedImg) ? resolvedImg : '',
              playingurl: isValidHttpUrl(resolvedVid) ? resolvedVid : '',
              description: typeof entry.description === 'string' ? decodeBasicHtmlEntities(entry.description) : '',
              type: isSeries ? 'SERIES' : 'MOVIE',
              is_series: isSeries,
              series_code: '',
              quality: '1080p HD',
            });
          }
        }
      }
    } catch {
      // Skip malformed JSON-LD block
    }
  }

  // 2. Fallback to OpenGraph / video tags / direct media URLs on page
  const ogTitle =
    extractMeta(html, 'og:title') ||
    extractMeta(html, 'twitter:title') ||
    decodeBasicHtmlEntities(/<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] || '');
  const ogDesc =
    extractMeta(html, 'og:description') ||
    extractMeta(html, 'description');
  const ogImage =
    extractMeta(html, 'og:image') ||
    extractMeta(html, 'twitter:image');
  const ogVideo =
    extractMeta(html, 'og:video:secure_url') ||
    extractMeta(html, 'og:video') ||
    extractMeta(html, 'og:video:url');

  const directMediaMatches = Array.from(
    new Set(
      (html.match(/https?:\/\/[^\s"'<>\\]+\.(?:mp4|m3u8|webm)(?:\?[^\s"'<>\\]*)?/gi) || []).slice(
        0,
        12
      )
    )
  );
  const directPosterMatches = Array.from(
    new Set(
      (html.match(/https?:\/\/[^\s"'<>\\]+\.(?:jpg|jpeg|png|webp)(?:\?[^\s"'<>\\]*)?/gi) || []).slice(
        0,
        12
      )
    )
  );

  let resolvedOgImg = '';
  try {
    if (ogImage) resolvedOgImg = new URL(ogImage, origin).toString();
  } catch {
    resolvedOgImg = '';
  }
  let resolvedOgVid = '';
  try {
    if (ogVideo) resolvedOgVid = new URL(ogVideo, origin).toString();
  } catch {
    resolvedOgVid = '';
  }

  if (collected.length === 0 && (ogTitle || directMediaMatches.length > 0)) {
    if (directMediaMatches.length > 1) {
      directMediaMatches.forEach((mediaUrl, idx) => {
        const cleanFileTitle = decodeURIComponent(mediaUrl.split('/').pop()?.split('?')[0] || '')
          .replace(/\.(mp4|m3u8|webm)$/i, '')
          .replace(/[._-]+/g, ' ')
          .trim();
        collected.push({
          id: '',
          title: cleanFileTitle || `${ogTitle || pageUrl.hostname} #${idx + 1}`,
          vj: 'VJ Junior',
          category_id: '1',
          category_name: 'Movies',
          duration: '01h 30m',
          size: '850 MB',
          image: isValidHttpUrl(resolvedOgImg)
            ? resolvedOgImg
            : directPosterMatches[idx] || directPosterMatches[0] || '',
          playingurl: mediaUrl,
          description: ogDesc || `Scraped from ${pageUrl.hostname}`,
          type: 'MOVIE',
          is_series: false,
          series_code: '',
          quality: '1080p HD',
        });
      });
    } else {
      collected.push({
        id: '',
        title: ogTitle || pageUrl.hostname,
        vj: 'VJ Junior',
        category_id: '1',
        category_name: 'Movies',
        duration: '01h 32m',
        size: '850 MB',
        image: isValidHttpUrl(resolvedOgImg)
          ? resolvedOgImg
          : directPosterMatches[0] || '',
        playingurl: isValidHttpUrl(resolvedOgVid)
          ? resolvedOgVid
          : directMediaMatches[0] || '',
        description: ogDesc || `Scraped from ${pageUrl.hostname}`,
        type: 'MOVIE',
        is_series: false,
        series_code: '',
        quality: '1080p HD',
      });
    }
  }

  return annotateDuplicates(collected);
}

export async function scrapeTargetUrl(
  rawUrl: string,
  authHeaderValue?: string
): Promise<{
  sourceType: 'json' | 'html';
  finalUrl: string;
  candidates: ScrapedCandidate[];
}> {
  let currentUrl = await assertSafePublicTarget(rawUrl);

  const reqHeaders: Record<string, string> = {
    'User-Agent': 'Mozilla/5.0 (compatible; UGShacksIndexer/1.0)',
    Accept: 'application/json, text/html;q=0.9, */*;q=0.8',
  };
  if (authHeaderValue && authHeaderValue.trim()) {
    reqHeaders.Authorization = authHeaderValue.trim().startsWith('Bearer ')
      ? authHeaderValue.trim()
      : `Bearer ${authHeaderValue.trim()}`;
  }

  let response: globalThis.Response | null = null;
  for (let hop = 0; hop <= 2; hop++) {
    response = await fetch(currentUrl.toString(), {
      method: 'GET',
      headers: reqHeaders,
      redirect: 'manual',
      signal: AbortSignal.timeout(SCRAPE_TIMEOUT_MS),
    });

    if (response.status >= 300 && response.status < 400) {
      const loc = response.headers.get('location');
      if (!loc) break;
      const nextRaw = new URL(loc, currentUrl).toString();
      currentUrl = await assertSafePublicTarget(nextRaw);
      continue;
    }
    break;
  }

  if (!response) {
    throw new Error('No response received from target URL.');
  }
  if (!response.ok) {
    throw new Error(`Target responded with HTTP ${response.status} ${response.statusText}`);
  }

  const reader = response.body?.getReader();
  if (!reader) {
    throw new Error('Empty response body from target URL.');
  }

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      totalBytes += value.byteLength;
      if (totalBytes > MAX_SCRAPE_BYTES) {
        await reader.cancel();
        throw new Error('Target response exceeded 2 MB safety limit.');
      }
      chunks.push(value);
    }
  }

  const bodyText = Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  const trimmed = bodyText.trim();

  if (
    contentType.includes('application/json') ||
    trimmed.startsWith('{') ||
    trimmed.startsWith('[')
  ) {
    try {
      const parsed = JSON.parse(trimmed);
      return {
        sourceType: 'json',
        finalUrl: currentUrl.toString(),
        candidates: extractCandidatesFromJsonPayload(parsed, currentUrl.origin),
      };
    } catch {
      // Fall through to HTML parsing if JSON parse fails
    }
  }

  return {
    sourceType: 'html',
    finalUrl: currentUrl.toString(),
    candidates: extractCandidatesFromHtml(bodyText, currentUrl),
  };
}
