// Zero-dependency Node.js 20+ client for the live aiboom.ai REST API v1 (/api/v1/*).
import { lookup as dnsLookupDefault } from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { assertValidImageBytes } from './files.mjs';

export const DEFAULT_API_BASE_URL = 'https://aiboom.ai';
export const AIBOOM_SITE_URL = 'https://aiboom.ai';
export const TRUSTED_API_HOSTS = Object.freeze(new Set(['aiboom.ai']));
export const USER_AGENT = 'aiboom-og-cli/1.0.0';

export const MAX_JSON_BYTES = 2 * 1024 * 1024; // 2 MiB
export const MAX_IMAGE_BYTES = 25 * 1024 * 1024; // 25 MiB
export const MAX_IMAGE_REDIRECTS = 3;

const BLOCKED_HOSTS = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
]);
const BLOCKED_SUFFIXES = ['.local', '.internal', '.localhost', '.home.arpa', '.localdomain'];

const TERMINAL_DONE = new Set(['done', 'completed', 'succeeded']);
const TERMINAL_FAILED = new Set(['failed', 'error', 'canceled', 'cancelled']);

export const MODEL_ALIASES = Object.freeze({
  'nano-banana-3': 'nano_banana_3',
  nanobanana3: 'nano_banana_3',
  'nano-banana-pro': 'nano_banana_pro',
  'gpt-image-1.5': 'gpt_image_15',
  'seedream-5.5': 'seedream_55',
  'flux-2-pro': 'flux2_pro',
  'flux-3.1': 'flux31',
  'flux3.1': 'flux31',
  'qwen-3-pro': 'qwen3_pro',
  'nano-banana-2.1': 'nano_banana_21',
  'flux-3.1-fast': 'flux31_fast',
  'flux3.1-fast': 'flux31_fast',
  'gpt-image-2.6': 'gpt_image_26',
  'nano-banana-lite': 'nano_banana_lite',
  'flux-3-klein': 'flux3_klein',
  'z-image': 'z_image',
  // Non-image aliases mapped so we can reject video/audio models early in an OG image CLI
  'vivix-w1.2': 'vivix_w12',
  'vivix-1.2': 'vivix_w12',
  vivix: 'vivix_w12',
  'kling-4.5': 'kling45',
  'kling-4.5-preview': 'kling45',
  'kling4.5': 'kling45',
  'kling45-preview': 'kling45',
  'happy-wan': 'happywan',
  'wan-4.0': 'happywan',
  'wan-4': 'happywan',
  'magi-2': 'magi2',
  'seedance-2.5': 'seedance25',
  'kling-4.0': 'kling4',
  'kling-4': 'kling4',
  'seedance-2.0': 'seedance20',
  'seedance-2': 'seedance20',
  'seedance-2.5-flash': 'seedance25_flash',
  'seedance-2.0-fast': 'seedance20_fast',
  'kling-4.0-flash': 'kling4_flash',
  'wan-3.0': 'wan30',
  'kling-3.0': 'kling30_omni',
  'seedance-2.0-mini': 'seedance20_mini',
  'kling-2.6': 'kling26',
  'kling-2.5-turbo': 'kling25_turbo',
  'grok-video': 'grok_vid',
  'veo-3.1': 'veo31_lite',
  'veo-3.1-lite': 'veo31_lite',
  suno: 'suno-v6',
  suno_v6: 'suno-v6',
  'suno-v6-mini': 'suno-v6',
  'suno-v6-wild': 'suno-v6',
  'suno-v5': 'suno-v6',
  upscale: 'image_upscale',
  upscaler: 'image_upscale',
  'image-upscale': 'image_upscale',
});

export const KNOWN_NON_IMAGE_MODELS = Object.freeze(
  new Set([
    'vivix_w12',
    'kling45',
    'happywan',
    'magi2',
    'seedance25',
    'kling4',
    'seedance20',
    'seedance25_flash',
    'seedance20_fast',
    'happyhorse11',
    'kling30_turbo',
    'kling4_flash',
    'minimax_h3',
    'wan30',
    'wan27',
    'kling30_omni',
    'pixverse6',
    'seedance20_mini',
    'seedance10_pro',
    'wan26',
    'ltx25_pro',
    'kling26',
    'kling25_turbo',
    'wan25',
    'hailuo02_std',
    'hailuo02_pro',
    'gemini_omni_flash',
    'grok_vid',
    'veo31_lite',
    'suno-v6',
    'seed_audio_15',
    'image_upscale',
  ]),
);

const CODEPOINT_5000_MODELS = new Set(['flux31', 'flux31_fast']);

export function canonicalizeModelId(modelId) {
  const cleaned = String(modelId || '').trim().toLowerCase();
  if (!cleaned) return '';
  return Object.prototype.hasOwnProperty.call(MODEL_ALIASES, cleaned)
    ? MODEL_ALIASES[cleaned]
    : cleaned;
}

export class AiboomApiError extends Error {
  constructor(message, opts = {}) {
    super(message);
    this.name = 'AiboomApiError';
    this.code = opts.code;
    this.statusCode = opts.statusCode;
    this.retryAfterSec = opts.retryAfterSec;
    this.jobId = opts.jobId;
    this.creditsSpent = opts.creditsSpent;
    this.refunded = opts.refunded;
    this.refundPending = opts.refundPending;
  }
}

/**
 * Redacts the user's AIBOOM_API_KEY, mcp_* personal tokens, and Bearer headers
 * so credentials can never leak into stderr, logs, or CI outputs.
 */
export function sanitizeSecret(text, token) {
  let out = String(text ?? '').trim();
  if (token && typeof token === 'string' && token.length >= 4) {
    out = out.split(token).join('[REDACTED]');
  }
  out = out.replace(/\bmcp_[A-Za-z0-9_-]{12,}\b/g, '[REDACTED_TOKEN]');
  out = out.replace(/Authorization\s*:\s*[^\r\n]+/gi, 'Authorization: [REDACTED]');
  out = out.replace(
    /Bearer\s+(?:mcp_\S+|[A-Za-z0-9._~+/=-]{16,}|[A-Za-z0-9._~+/=-]*\d[A-Za-z0-9._~+/=-]{5,})/gi,
    'Bearer [REDACTED]',
  );
  return out;
}

/**
 * Redacts secrets AND collapses CR/LF/control characters to single spaces so untrusted
 * server error strings can never inject GitHub Actions workflow commands (e.g. ::add-mask::).
 */
export function sanitizeLogText(text, token) {
  return sanitizeSecret(text, token)
    .replace(/[\r\n\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isNonPublicIpv4(host) {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return false;
  const parts = match.slice(1).map(Number);
  if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127) return true; // RFC 1122 / RFC 1918 / loopback
  if (a === 100 && b >= 64 && b <= 127) return true; // RFC 6598 CGNAT
  if (a === 169 && b === 254) return true; // RFC 3927 link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC 1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF protocol / TEST-NET-1
  if (a === 192 && b === 31 && c === 196) return true; // RFC 7535 AS112-v4
  if (a === 192 && b === 52 && c === 193) return true; // RFC 7450 AMT
  if (a === 192 && b === 88 && c === 99) return true; // RFC 7526 6to4 relay
  if (a === 192 && b === 168) return true; // RFC 1918
  if (a === 192 && b === 175 && c === 48) return true; // RFC 7534 Direct Delegation AS112
  if (a === 198 && (b === 18 || b === 19)) return true; // RFC 2544 benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // RFC 5737 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // RFC 5737 TEST-NET-3
  if (a >= 224) return true; // multicast & reserved
  return false;
}

function expandIpv6Groups(raw) {
  const clean = String(raw || '').replace(/^\[|\]$/g, '').split('%')[0].toLowerCase();
  if (!clean.includes(':')) return null;

  let work = clean;
  const lastColon = work.lastIndexOf(':');
  if (work.includes('.')) {
    const v4 = work.slice(lastColon + 1);
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(v4);
    if (!m) return null;
    const oct = m.slice(1).map(Number);
    if (oct.some((x) => x < 0 || x > 255)) return null;
    const hi = ((oct[0] << 8) | oct[1]).toString(16);
    const lo = ((oct[2] << 8) | oct[3]).toString(16);
    work = `${work.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = work.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - (left.length + right.length);
  if ((halves.length === 1 && missing !== 0) || (halves.length === 2 && missing < 0)) return null;
  const full = [...left, ...Array(Math.max(0, missing)).fill('0'), ...right];
  if (full.length !== 8) return null;

  const groups = [];
  for (const part of full) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return null;
    groups.push(parseInt(part, 16));
  }
  return groups;
}

export function isNonPublicIpv6(rawHost) {
  const groups = expandIpv6Groups(rawHost);
  if (!groups) return false;
  const [g0, g1, g2] = groups;

  // Reject all non-2000::/3 prefixes (::, ::1, ::ffff:0:0/96 IPv4-mapped, 64:ff9b::/96, fc00::/7, fe80::/10, ff00::/8)
  if ((g0 & 0xe000) !== 0x2000) return true;
  if (g0 === 0x2001 && g1 === 0x0db8) return true; // RFC 3849 Documentation
  if (g0 === 0x2001 && (g1 & 0xfe00) === 0x0000) return true; // IETF / Teredo / Benchmarking
  if (g0 === 0x2002) return true; // 6to4
  if (g0 === 0x2620 && g1 === 0x004f && g2 === 0x8000) return true; // RFC 7534 AS112
  if (g0 === 0x3fff && (g1 & 0xf000) === 0x0000) return true; // RFC 9637 Documentation
  return false;
}

export function isNonPublicIpAddress(ip) {
  const clean = String(ip || '').replace(/^\[|\]$/g, '').split('%')[0].trim().toLowerCase();
  const ver = net.isIP(clean);
  if (ver === 4) return isNonPublicIpv4(clean);
  if (ver === 6) return isNonPublicIpv6(clean);
  return true;
}

function isLoopbackHost(host) {
  return host === '127.0.0.1' || host === '::1' || host === '[::1]';
}

/**
 * Validates that a URL is strictly public HTTPS (port 443, no embedded creds,
 * no internal/private/loopback/metadata IP or domain).
 * `allowLoopbackForTest` is strictly for programmatic local mock-HTTP unit tests.
 */
export function validatePublicHttpsUrl(
  rawUrl,
  { allowedHosts = null, allowLoopbackForTest = false } = {},
) {
  if (typeof rawUrl !== 'string') {
    throw new AiboomApiError('URL must be a string.', { code: 'invalid_url' });
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\u0000-\u001f\u007f\s]/.test(trimmed)) {
    throw new AiboomApiError('Invalid URL: contains whitespace or control characters.', {
      code: 'invalid_url',
    });
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new AiboomApiError('Invalid URL format (expected a valid public https:// URL).', {
      code: 'invalid_url',
    });
  }

  if (parsed.username || parsed.password) {
    throw new AiboomApiError('URLs with embedded credentials are not allowed.', {
      code: 'insecure_url',
    });
  }

  const host = parsed.hostname.replace(/\.$/, '').toLowerCase();
  const bareHost = host.replace(/^\[|\]$/g, '');
  if (!bareHost) {
    throw new AiboomApiError('URL is missing a hostname.', { code: 'invalid_url' });
  }

  if (allowLoopbackForTest && parsed.protocol === 'http:' && isLoopbackHost(bareHost)) {
    return parsed.href;
  }

  if (parsed.protocol !== 'https:') {
    throw new AiboomApiError(`Only https:// URLs are allowed (received '${parsed.protocol}').`, {
      code: 'insecure_url',
    });
  }
  if (parsed.port && parsed.port !== '443') {
    throw new AiboomApiError(`Non-standard HTTPS port is not allowed: ${parsed.port}`, {
      code: 'insecure_url',
    });
  }

  if (allowedHosts && !allowedHosts.has(bareHost)) {
    throw new AiboomApiError(`Untrusted aiboom API host '${bareHost}'. Use ${DEFAULT_API_BASE_URL}.`, {
      code: 'untrusted_host',
    });
  }

  if (
    BLOCKED_HOSTS.has(bareHost) ||
    BLOCKED_SUFFIXES.some((sfx) => bareHost.endsWith(sfx)) ||
    isNonPublicIpv4(bareHost) ||
    isNonPublicIpv6(bareHost)
  ) {
    throw new AiboomApiError(`Blocked internal or non-public URL host: ${bareHost}`, {
      code: 'blocked_host',
    });
  }

  return parsed.href;
}

export function normalizeApiBaseUrl(rawUrl = DEFAULT_API_BASE_URL, { allowLoopbackForTest = false } = {}) {
  const validated = validatePublicHttpsUrl(rawUrl, {
    allowedHosts: allowLoopbackForTest ? null : TRUSTED_API_HOSTS,
    allowLoopbackForTest,
  });
  const parsed = new URL(validated);
  if (parsed.search || parsed.hash) {
    throw new AiboomApiError('API Base URL must not include query parameters or hash fragments.', {
      code: 'invalid_url',
    });
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  if (cleanPath !== '' && cleanPath !== '/api/v1') {
    throw new AiboomApiError(
      `Unsupported aiboom API base path '${parsed.pathname}'. Use ${DEFAULT_API_BASE_URL}.`,
      { code: 'invalid_url' },
    );
  }
  return parsed.origin;
}

/**
 * Resolves DNS A/AAAA records and verifies EVERY returned address is globally routable.
 * Returns the validated `[{ address, family }]` array so callers can pin the exact resolved IP
 * directly onto the outgoing TCP socket (eliminating DNS rebinding TOCTOU).
 */
export async function assertPublicDns(
  hostname,
  { dnsLookup = dnsLookupDefault, allowLoopbackForTest = false } = {},
) {
  const bareHost = String(hostname || '').replace(/\.$/, '').replace(/^\[|\]$/g, '').toLowerCase();
  if (!bareHost) {
    throw new AiboomApiError('Missing hostname for DNS SSRF check.', { code: 'blocked_host' });
  }
  if (allowLoopbackForTest && isLoopbackHost(bareHost)) {
    return [{ address: bareHost, family: bareHost.includes(':') ? 6 : 4 }];
  }
  const ipVer = net.isIP(bareHost);
  if (ipVer) {
    if (isNonPublicIpAddress(bareHost)) {
      throw new AiboomApiError(`Blocked non-public IP address: ${bareHost}`, { code: 'blocked_host' });
    }
    return [{ address: bareHost, family: ipVer }];
  }

  let records;
  try {
    records = await dnsLookup(bareHost, { all: true, verbatim: true });
  } catch (err) {
    throw new AiboomApiError(
      `DNS lookup failed for host '${bareHost}': ${err instanceof Error ? err.message : String(err)}`,
      { code: 'dns_error' },
    );
  }

  const list = Array.isArray(records) ? records : records ? [records] : [];
  if (list.length === 0) {
    throw new AiboomApiError(`DNS lookup returned no addresses for '${bareHost}'.`, {
      code: 'blocked_host',
    });
  }
  const verified = [];
  for (const rec of list) {
    if (!rec?.address || isNonPublicIpAddress(rec.address)) {
      throw new AiboomApiError(
        `SSRF guard blocked host '${bareHost}' resolving to non-public IP.`,
        { code: 'blocked_host' },
      );
    }
    const fam = rec.family === 4 || rec.family === 6 ? rec.family : net.isIP(rec.address);
    verified.push({ address: rec.address, family: fam });
  }
  return verified;
}

export function inspectQuoteToken(quoteToken) {
  const raw = String(quoteToken || '').trim();
  const dot = raw.indexOf('.');
  if (dot <= 0 || dot === raw.length - 1) {
    throw new AiboomApiError('Invalid quoteToken format.', { code: 'bad_quote_token' });
  }
  try {
    const json = Buffer.from(raw.slice(0, dot), 'base64url').toString('utf8');
    const parsed = JSON.parse(json);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not an object');
    }
    return parsed;
  } catch {
    throw new AiboomApiError('Malformed quoteToken payload.', { code: 'bad_quote_token' });
  }
}

export function extractMediaUrls(statusPayload, { allowLoopbackForTest = false } = {}) {
  const rawUrls = [];

  for (const key of ['urls', 'resultUrls']) {
    const val = statusPayload[key];
    if (Array.isArray(val) && val.length > 0) {
      for (const item of val) {
        if (typeof item === 'string' && item.trim()) rawUrls.push(item.trim());
      }
      if (rawUrls.length > 0) break;
    }
  }

  if (rawUrls.length === 0) {
    for (const single of ['signedUrl', 'resultUrl', 'url']) {
      const val = statusPayload[single];
      if (typeof val === 'string' && val.trim()) {
        rawUrls.push(val.trim());
        break;
      }
    }
  }

  return rawUrls.map((u) => validatePublicHttpsUrl(u, { allowLoopbackForTest }));
}

async function readResponseBufferWithLimit(res, maxBytes, label) {
  const cl = res.headers?.get?.('content-length');
  if (cl !== null && cl !== undefined && /^\d+$/.test(String(cl).trim())) {
    const declared = Number(String(cl).trim());
    if (declared > maxBytes) {
      throw new AiboomApiError(
        `${label} exceeds maximum allowed size (${maxBytes} bytes).`,
        { code: 'payload_too_large' },
      );
    }
  }

  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = value instanceof Uint8Array ? value : Buffer.from(value);
        total += chunk.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new AiboomApiError(
            `${label} exceeded maximum allowed size (${maxBytes} bytes).`,
            { code: 'payload_too_large' },
          );
        }
        chunks.push(chunk);
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks, total);
  }

  const ab = await res.arrayBuffer();
  const buf = Buffer.from(ab);
  if (buf.byteLength > maxBytes) {
    throw new AiboomApiError(`${label} exceeded maximum allowed size (${maxBytes} bytes).`, {
      code: 'payload_too_large',
    });
  }
  return buf;
}

/**
 * Performs an IP-pinned HTTP(S) GET request via Node's native `https.request` / `http.request`
 * with a custom `lookup` callback so DNS resolution and public-IP validation happen ONCE
 * directly for the connected TCP socket (eliminating DNS rebinding TOCTOU).
 */
function pinnedMediaGet(
  urlStr,
  { headers, timeoutMs, signal, maxBytes, dnsLookup, allowLoopbackForTest, redact },
) {
  const parsed = new URL(urlStr);
  const isHttps = parsed.protocol === 'https:';
  if (!isHttps && !allowLoopbackForTest) {
    return Promise.reject(
      new AiboomApiError(`Only https:// URLs are allowed (received '${parsed.protocol}').`, {
        code: 'insecure_url',
      }),
    );
  }
  const transport = isHttps ? https : http;

  return new Promise((resolve, reject) => {
    let settled = false;
    let req = null;
    let timer = null;

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(value);
    };

    const onAbort = () => {
      req?.destroy();
      finish(new AiboomApiError('Image download cancelled.', { code: 'cancelled' }));
    };

    if (signal?.aborted) {
      finish(new AiboomApiError('Image download cancelled.', { code: 'cancelled' }));
      return;
    }

    timer = setTimeout(() => {
      req?.destroy();
      finish(
        new AiboomApiError(`Image download timed out after ${timeoutMs}ms.`, {
          code: 'download_error',
        }),
      );
    }, timeoutMs);

    signal?.addEventListener('abort', onAbort, { once: true });

    const reqOptions = {
      protocol: parsed.protocol,
      hostname: parsed.hostname.replace(/^\[|\]$/g, ''),
      port: parsed.port ? Number(parsed.port) : isHttps ? 443 : 80,
      path: `${parsed.pathname}${parsed.search}`,
      method: 'GET',
      headers,
      agent: false, // fresh connection per pinned DNS lookup, no pooled socket reuse across lookups
      ...(isHttps ? { servername: parsed.hostname.replace(/^\[|\]$/g, '') } : {}),
      lookup: (hostname, opts, cb) => {
        const callback = typeof opts === 'function' ? opts : cb;
        const lookupOpts = typeof opts === 'function' ? {} : opts || {};
        assertPublicDns(hostname, { dnsLookup, allowLoopbackForTest })
          .then((records) => {
            if (lookupOpts.all) {
              callback(null, records);
            } else {
              callback(null, records[0].address, records[0].family);
            }
          })
          .catch((err) => callback(err));
      },
    };

    req = transport.request(reqOptions, (res) => {
      const status = res.statusCode ?? 0;
      const locationHeader = Array.isArray(res.headers.location)
        ? res.headers.location[0]
        : res.headers.location;

      if (status >= 300 && status < 400) {
        res.resume();
        finish(null, { status, location: locationHeader || null, buffer: null });
        return;
      }

      if (status < 200 || status >= 300) {
        res.resume();
        finish(
          new AiboomApiError(`Image download failed with HTTP ${status}.`, {
            code: 'download_error',
            statusCode: status,
          }),
        );
        return;
      }

      const rawCl = Array.isArray(res.headers['content-length'])
        ? res.headers['content-length'][0]
        : res.headers['content-length'];
      if (rawCl && /^\d+$/.test(String(rawCl).trim()) && Number(String(rawCl).trim()) > maxBytes) {
        res.destroy();
        finish(
          new AiboomApiError(`Image download exceeds maximum allowed size (${maxBytes} bytes).`, {
            code: 'payload_too_large',
          }),
        );
        return;
      }

      const chunks = [];
      let total = 0;
      res.on('data', (chunk) => {
        total += chunk.length;
        if (total > maxBytes) {
          res.destroy();
          finish(
            new AiboomApiError(`Image download exceeded maximum allowed size (${maxBytes} bytes).`, {
              code: 'payload_too_large',
            }),
          );
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        finish(null, { status, location: null, buffer: Buffer.concat(chunks, total) });
      });
      res.on('error', (err) => {
        if (err instanceof AiboomApiError) {
          finish(err);
          return;
        }
        finish(
          new AiboomApiError(`Image download failed: ${redact(err?.message || String(err))}`, {
            code: 'download_error',
          }),
        );
      });
    });

    req.on('error', (err) => {
      if (err instanceof AiboomApiError) {
        finish(err);
        return;
      }
      finish(
        new AiboomApiError(`Image download failed: ${redact(err?.message || String(err))}`, {
          code: 'download_error',
        }),
      );
    });

    req.end();
  });
}

function defaultAbortableSleep(ms, signal) {
  if (signal?.aborted) {
    return Promise.reject(new AiboomApiError('Operation cancelled.', { code: 'cancelled' }));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new AiboomApiError('Operation cancelled.', { code: 'cancelled' }));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(0, ms));
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function createTimedSignal(timeoutMs, outerSignal) {
  const controller = new AbortController();
  const onOuterAbort = () => controller.abort(outerSignal?.reason ?? new Error('Aborted'));
  if (outerSignal) {
    if (outerSignal.aborted) {
      controller.abort(outerSignal.reason ?? new Error('Aborted'));
    } else {
      outerSignal.addEventListener('abort', onOuterAbort, { once: true });
    }
  }
  const timer = setTimeout(() => {
    controller.abort(new Error(`Request timed out after ${timeoutMs}ms`));
  }, timeoutMs);

  const cleanup = () => {
    clearTimeout(timer);
    outerSignal?.removeEventListener('abort', onOuterAbort);
  };
  return { signal: controller.signal, cleanup };
}

export class AiboomOgClient {
  #token;

  constructor(options = {}) {
    const cleanToken = String(options.apiKey ?? '').trim();
    if (!cleanToken) {
      throw new AiboomApiError(
        `Missing AIBOOM_API_KEY. Create your free personal mcp_ token at ${AIBOOM_SITE_URL} (45 free credits included).`,
        { code: 'missing_token', statusCode: 401 },
      );
    }
    if (/[\u0000-\u001f\u007f\s]/.test(cleanToken)) {
      throw new AiboomApiError(
        `Invalid AIBOOM_API_KEY format (contains whitespace or control characters). Copy a fresh mcp_ token from ${AIBOOM_SITE_URL}.`,
        { code: 'invalid_token_format', statusCode: 401 },
      );
    }

    this.#token = cleanToken;
    this.allowLoopbackForTest = Boolean(options.allowLoopbackForTest);
    this.apiBaseUrl = normalizeApiBaseUrl(options.apiBaseUrl || DEFAULT_API_BASE_URL, {
      allowLoopbackForTest: this.allowLoopbackForTest,
    });
    this.requestTimeoutMs =
      Number.isFinite(options.requestTimeoutMs) && options.requestTimeoutMs > 0
        ? options.requestTimeoutMs
        : 30_000;
    this.hasCustomFetch = typeof options.fetchImpl === 'function';
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.dnsLookup = options.dnsLookup ?? dnsLookupDefault;
    this.sleepFn = options.sleep ?? defaultAbortableSleep;
    this.nowFn = options.now ?? (() => Date.now());
  }

  #redact(text) {
    return sanitizeLogText(text, this.#token);
  }

  #raiseApiError(statusCode, headers, body) {
    let rawMsg = `aiboom API error (HTTP ${statusCode})`;
    let code;

    if (body && typeof body === 'object' && !Array.isArray(body)) {
      const err = body.error;
      if (err && typeof err === 'object') {
        if (typeof err.message === 'string' && err.message) rawMsg = err.message;
        if (err.data && typeof err.data.code === 'string') code = err.data.code;
        else if (err.code !== undefined) code = String(err.code);
      } else if (typeof err === 'string' && err) {
        rawMsg = err;
        if (typeof body.code === 'string') code = body.code;
      } else if (typeof body.code === 'string') {
        code = body.code;
      }
    } else if (typeof body === 'string' && body.trim()) {
      const trimmed = body.trim();
      if (!/^<!doctype\s+html|^<html\b|<head\b|<body\b/i.test(trimmed)) {
        rawMsg = trimmed.slice(0, 300);
      }
    }

    if (!code && statusCode >= 500) {
      code = 'upstream_error';
    }

    const safeMsg = this.#redact(rawMsg);
    const safeCode = code ? sanitizeLogText(code, this.#token) : undefined;

    if (statusCode === 401 || safeCode === 'unauthorized') {
      throw new AiboomApiError(
        `Authentication failed (${safeMsg}). Set a valid AIBOOM_API_KEY (mcp_ token) from ${AIBOOM_SITE_URL}.`,
        { code: safeCode ?? 'unauthorized', statusCode: 401 },
      );
    }
    if (statusCode === 402 || safeCode === 'insufficient_credits') {
      throw new AiboomApiError(
        `Insufficient aiboom credits (${safeMsg}). Top up your eternal USD wallet or join the $9/mo Wholesale Club at ${AIBOOM_SITE_URL}.`,
        { code: safeCode ?? 'insufficient_credits', statusCode: 402 },
      );
    }
    if (statusCode === 403 || safeCode === 'forbidden') {
      throw new AiboomApiError(
        `Permission denied (${safeMsg}). Issue a token with Read + Generate scope at ${AIBOOM_SITE_URL}.`,
        { code: safeCode ?? 'forbidden', statusCode: 403 },
      );
    }
    if (statusCode === 409 && safeCode === 'price_changed') {
      throw new AiboomApiError(
        `Price changed since quote was issued (${safeMsg}). No credits were spent — re-run to fetch a fresh quote under your --max-credits cap.`,
        { code: 'price_changed', statusCode: 409 },
      );
    }
    if (statusCode === 409) {
      throw new AiboomApiError(`${safeMsg} (${AIBOOM_SITE_URL})`, {
        code: safeCode ?? 'conflict',
        statusCode: 409,
      });
    }
    if (statusCode === 429 || safeCode === 'rate_limit') {
      const raHeader = headers?.get?.('retry-after');
      const retryAfterSec = raHeader && /^\d+$/.test(raHeader.trim()) ? Number(raHeader.trim()) : undefined;
      throw new AiboomApiError(`Rate limit reached (${safeMsg}). Please retry shortly.`, {
        code: safeCode ?? 'rate_limit',
        statusCode: 429,
        retryAfterSec,
      });
    }

    throw new AiboomApiError(`${safeMsg} (${AIBOOM_SITE_URL})`, { code: safeCode, statusCode });
  }

  async requestJson(method, apiPath, body, { signal } = {}) {
    if (typeof apiPath !== 'string' || !apiPath.startsWith('/api/v1/')) {
      throw new AiboomApiError(`Invalid API path '${apiPath}'.`, { code: 'invalid_url' });
    }

    const url = `${this.apiBaseUrl}${apiPath}`;
    const parsedUrl = new URL(url);
    await assertPublicDns(parsedUrl.hostname, {
      dnsLookup: this.dnsLookup,
      allowLoopbackForTest: this.allowLoopbackForTest,
    });

    const headers = {
      Accept: 'application/json',
      Authorization: `Bearer ${this.#token}`,
      'User-Agent': USER_AGENT,
    };
    const init = {
      method,
      headers,
      redirect: 'manual',
    };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }

    const timed = createTimedSignal(this.requestTimeoutMs, signal);
    init.signal = timed.signal;

    let res;
    let rawBuf;
    try {
      res = await this.fetchImpl(url, init);

      if (res.status >= 300 && res.status < 400) {
        await res.body?.cancel?.().catch(() => {});
        throw new AiboomApiError(
          `Refusing unexpected HTTP ${res.status} redirect on aiboom API request (Bearer tokens are never forwarded across redirects).`,
          { code: 'redirect_blocked', statusCode: res.status },
        );
      }

      rawBuf = await readResponseBufferWithLimit(res, MAX_JSON_BYTES, 'API response');
    } catch (err) {
      if (err instanceof AiboomApiError) throw err;
      if (signal?.aborted) {
        throw new AiboomApiError('Request cancelled.', { code: 'cancelled' });
      }
      const msg = err instanceof Error ? err.message : String(err);
      throw new AiboomApiError(`Network error calling aiboom API: ${this.#redact(msg)}`, {
        code: 'network_error',
      });
    } finally {
      timed.cleanup();
    }

    const rawText = rawBuf.toString('utf8');
    let parsedBody = rawText;
    if (rawText.trim()) {
      try {
        parsedBody = JSON.parse(rawText);
      } catch {
        parsedBody = rawText;
      }
    }

    if (res.status < 200 || res.status >= 300) {
      this.#raiseApiError(res.status, res.headers, parsedBody);
    }

    if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) {
      throw new AiboomApiError('Invalid JSON object response from aiboom API.', {
        code: 'bad_response',
      });
    }
    return parsedBody;
  }

  async ping({ signal } = {}) {
    return this.requestJson('GET', '/api/v1/ping', undefined, { signal });
  }

  async listModels({ category, signal } = {}) {
    const cleanCat = String(category || '').trim().toLowerCase();
    const query = cleanCat && cleanCat !== 'all' ? `?category=${encodeURIComponent(cleanCat)}` : '';
    return this.requestJson('GET', `/api/v1/models${query}`, undefined, { signal });
  }

  async quote({ modelId, aspect, refCount = 0, signal } = {}) {
    const canonical = canonicalizeModelId(modelId);
    if (!canonical) {
      throw new AiboomApiError('modelId is required for quote.', { code: 'bad_input' });
    }
    if (!Number.isInteger(refCount) || refCount < 0) {
      throw new AiboomApiError('refCount must be a whole non-negative integer.', {
        code: 'bad_input',
      });
    }

    const args = { modelId: canonical, refCount };
    if (aspect && String(aspect).trim() && String(aspect).trim().toLowerCase() !== 'default') {
      args.aspect = String(aspect).trim();
    }

    const res = await this.requestJson('POST', '/api/v1/quotes', args, { signal });

    if (typeof res.quoteToken !== 'string' || !res.quoteToken.trim()) {
      throw new AiboomApiError('Quote response did not include quoteToken.', {
        code: 'bad_response',
      });
    }
    if (typeof res.credits !== 'number' || !Number.isInteger(res.credits) || res.credits < 0) {
      throw new AiboomApiError('Quote response did not include a valid integer credits amount.', {
        code: 'bad_response',
      });
    }
    if (typeof res.modelId !== 'string' || !res.modelId.trim()) {
      throw new AiboomApiError('Quote response is missing modelId.', { code: 'bad_response' });
    }

    const tokPayload = inspectQuoteToken(res.quoteToken);
    if (
      typeof tokPayload.credits !== 'number' ||
      !Number.isInteger(tokPayload.credits) ||
      tokPayload.credits !== res.credits
    ) {
      throw new AiboomApiError('Quote response credits did not match quoteToken payload credits.', {
        code: 'quote_mismatch',
      });
    }
    if (typeof tokPayload.modelId !== 'string' || !tokPayload.modelId.trim()) {
      throw new AiboomApiError('quoteToken payload is missing modelId.', {
        code: 'bad_quote_token',
      });
    }
    const tokCanonModel = canonicalizeModelId(tokPayload.modelId);
    if (tokCanonModel !== canonical || canonicalizeModelId(res.modelId) !== tokCanonModel) {
      throw new AiboomApiError(
        `Quote modelId ('${res.modelId}') does not match requested model ('${canonical}').`,
        { code: 'quote_mismatch' },
      );
    }
    if (
      res.refCount !== undefined &&
      (!Number.isInteger(res.refCount) || res.refCount !== refCount)
    ) {
      throw new AiboomApiError(
        `Quote response refCount (${String(res.refCount)}) does not match requested refCount (${refCount}).`,
        { code: 'quote_mismatch' },
      );
    }
    if (
      tokPayload.refCount !== undefined &&
      (!Number.isInteger(tokPayload.refCount) || tokPayload.refCount !== refCount)
    ) {
      throw new AiboomApiError(
        `quoteToken payload refCount (${String(tokPayload.refCount)}) does not match requested refCount (${refCount}).`,
        { code: 'quote_mismatch' },
      );
    }
    if (
      res.kind !== undefined &&
      tokPayload.kind !== undefined &&
      String(res.kind).toLowerCase() !== String(tokPayload.kind).toLowerCase()
    ) {
      throw new AiboomApiError(
        `Quote response kind ('${String(res.kind)}') does not match quoteToken payload kind ('${String(tokPayload.kind)}').`,
        { code: 'quote_mismatch' },
      );
    }
    if (
      typeof args.aspect === 'string' &&
      tokPayload.aspect !== undefined &&
      String(tokPayload.aspect).trim() !== args.aspect
    ) {
      throw new AiboomApiError(
        `quoteToken payload aspect ('${String(tokPayload.aspect)}') does not match requested aspect ('${args.aspect}').`,
        { code: 'quote_mismatch' },
      );
    }

    const resolvedKind =
      typeof res.kind === 'string' && res.kind.trim()
        ? res.kind.trim().toLowerCase()
        : typeof tokPayload.kind === 'string' && tokPayload.kind.trim()
          ? tokPayload.kind.trim().toLowerCase()
          : '';

    return {
      ...res,
      kind: resolvedKind,
    };
  }

  async startGeneration({ quoteToken, prompt, maxCredits, expectedModelId, imageUrls, signal } = {}) {
    const cleanToken = String(quoteToken || '').trim();
    const cleanPrompt = String(prompt || '').trim();

    if (!cleanToken) {
      throw new AiboomApiError('quoteToken is required before starting a generation.', {
        code: 'missing_quote_token',
      });
    }
    if (!cleanPrompt) {
      throw new AiboomApiError('prompt must not be empty.', { code: 'empty_prompt' });
    }

    const tokPayload = inspectQuoteToken(cleanToken);
    if (typeof tokPayload.modelId !== 'string' || !tokPayload.modelId.trim()) {
      throw new AiboomApiError('quoteToken is missing modelId.', { code: 'bad_quote_token' });
    }
    const tokCanon = canonicalizeModelId(tokPayload.modelId);
    if (expectedModelId !== undefined && tokCanon !== canonicalizeModelId(expectedModelId)) {
      throw new AiboomApiError(
        `quoteToken modelId ('${tokPayload.modelId}') does not match requested model ('${expectedModelId}').`,
        { code: 'quote_model_mismatch' },
      );
    }
    if (
      typeof tokPayload.credits !== 'number' ||
      !Number.isInteger(tokPayload.credits) ||
      tokPayload.credits < 0
    ) {
      throw new AiboomApiError('quoteToken is missing valid integer credits.', {
        code: 'bad_quote_token',
      });
    }

    const isCodepoints = CODEPOINT_5000_MODELS.has(tokCanon);
    const maxLen = isCodepoints ? 5000 : 2500;
    const actualLen = isCodepoints ? [...cleanPrompt].length : cleanPrompt.length;
    if (actualLen > maxLen) {
      throw new AiboomApiError(
        `Prompt length (${actualLen}) exceeds limit for '${tokCanon}' (${maxLen}).`,
        { code: 'prompt_too_long' },
      );
    }

    const args = { quoteToken: cleanToken, prompt: cleanPrompt };
    if (maxCredits !== undefined) {
      if (
        typeof maxCredits !== 'number' ||
        !Number.isFinite(maxCredits) ||
        !Number.isInteger(maxCredits) ||
        maxCredits < 0
      ) {
        throw new AiboomApiError('maxCredits must be a whole non-negative integer.', {
          code: 'bad_input',
        });
      }
      if (tokPayload.credits > maxCredits) {
        throw new AiboomApiError(
          `Quoted cost (${tokPayload.credits} credits) exceeds --max-credits cap (${maxCredits}). No credits were spent.`,
          { code: 'exceeds_max_credits' },
        );
      }
      args.maxCredits = maxCredits;
    }

    if (Array.isArray(imageUrls) && imageUrls.length > 0) {
      args.imageUrls = imageUrls.map((u) =>
        validatePublicHttpsUrl(u, { allowLoopbackForTest: this.allowLoopbackForTest }),
      );
    }

    const res = await this.requestJson('POST', '/api/v1/generations', args, { signal });
    if (typeof res.jobId !== 'string' || !res.jobId.trim()) {
      throw new AiboomApiError('Generation start response did not include jobId.', {
        code: 'bad_response',
      });
    }
    return res;
  }

  async getJobStatus(jobId, { signal } = {}) {
    const cleanId = String(jobId || '').trim();
    if (!cleanId || cleanId.length > 128 || /[\u0000-\u001f\u007f]/.test(cleanId)) {
      throw new AiboomApiError('Valid jobId is required to check generation status.', {
        code: 'missing_job_id',
      });
    }
    const res = await this.requestJson(
      'GET',
      `/api/v1/generations/${encodeURIComponent(cleanId)}`,
      undefined,
      { signal },
    );
    if (typeof res.status !== 'string' || !res.status.trim()) {
      throw new AiboomApiError('Generation status response did not include status.', {
        code: 'bad_response',
      });
    }
    return res;
  }

  attachJobContext(err, { jobId, creditsSpent } = {}) {
    if (err instanceof AiboomApiError) {
      return new AiboomApiError(err.message, {
        code: err.code,
        statusCode: err.statusCode,
        retryAfterSec: err.retryAfterSec,
        jobId: err.jobId ?? jobId,
        creditsSpent: err.creditsSpent ?? creditsSpent,
        refunded: err.refunded,
        refundPending: err.refundPending,
      });
    }
    const msg = err instanceof Error ? err.message : String(err);
    const code = err && typeof err === 'object' && typeof err.code === 'string' ? err.code : 'job_error';
    return new AiboomApiError(this.#redact(msg), {
      code,
      jobId,
      creditsSpent,
    });
  }

  async waitForJob(jobId, { pollIntervalMs = 3000, timeoutMs = 180_000, signal } = {}) {
    const interval = Math.max(200, pollIntervalMs);
    const totalTimeout = Math.max(1000, timeoutMs);
    const deadline = this.nowFn() + totalTimeout;
    let transientErrors = 0;

    while (true) {
      if (signal?.aborted) {
        throw new AiboomApiError(`Cancelled while polling job ${jobId}.`, {
          code: 'cancelled',
          jobId,
        });
      }

      let payload;
      try {
        payload = await this.getJobStatus(jobId, { signal });
        transientErrors = 0;
      } catch (err) {
        if (err instanceof AiboomApiError && err.statusCode === 429) {
          const remaining = deadline - this.nowFn();
          if (remaining <= 0) {
            throw new AiboomApiError(
              `Timed out while rate-limited waiting for job ${jobId}. Check status at ${AIBOOM_SITE_URL}.`,
              { code: 'timeout', jobId, retryAfterSec: err.retryAfterSec },
            );
          }
          await this.sleepFn(Math.min((err.retryAfterSec ?? 10) * 1000, remaining), signal);
          continue;
        }
        if (
          err instanceof AiboomApiError &&
          err.statusCode !== undefined &&
          err.statusCode >= 300 &&
          err.statusCode < 500
        ) {
          throw this.attachJobContext(err, { jobId });
        }
        transientErrors += 1;
        const remaining = deadline - this.nowFn();
        if (transientErrors > 3 || remaining <= 0) {
          throw this.attachJobContext(err, { jobId });
        }
        await this.sleepFn(Math.min(interval * transientErrors, remaining), signal);
        continue;
      }

      const state = String(payload.status || '').trim().toLowerCase();
      if (TERMINAL_DONE.has(state)) {
        let mediaUrls;
        try {
          mediaUrls = extractMediaUrls(payload, {
            allowLoopbackForTest: this.allowLoopbackForTest,
          });
        } catch (urlErr) {
          throw this.attachJobContext(urlErr, { jobId });
        }
        if (mediaUrls.length === 0) {
          throw new AiboomApiError(
            `Job ${jobId} finished without a valid public HTTPS media URL.`,
            { code: 'bad_response', jobId },
          );
        }
        return { ...payload, mediaUrls, primaryUrl: mediaUrls[0] };
      }

      if (TERMINAL_FAILED.has(state)) {
        const refunded = Boolean(payload.refunded);
        const refundPending = Boolean(payload.refundPending);
        const errText = this.#redact(
          String(payload.error || payload.errorCode || 'Upstream render failed'),
        );
        const refundNote = refunded
          ? ' 100% of credits were automatically refunded.'
          : refundPending
            ? ' Automatic 100% credit refund is pending.'
            : '';
        throw new AiboomApiError(`Job ${jobId} failed: ${errText}.${refundNote}`, {
          code: sanitizeLogText(String(payload.errorCode || 'job_failed'), this.#token),
          jobId,
          refunded,
          refundPending,
        });
      }

      const remaining = deadline - this.nowFn();
      if (remaining <= 0) {
        throw new AiboomApiError(
          `Job ${jobId} is still '${state || 'running'}' after ${Math.round(totalTimeout / 1000)}s.`,
          { code: 'timeout', jobId },
        );
      }
      await this.sleepFn(Math.min(interval, remaining), signal);
    }
  }

  /**
   * Downloads a generated image from a public HTTPS media URL WITHOUT sending
   * Authorization headers, pinning the DNS-validated IP directly on the TCP socket
   * via node:https custom lookup (eliminating DNS rebinding TOCTOU), enforcing safe
   * redirects (max 3 hops), a 25 MiB byte cap, and PNG/JPEG/WebP magic-byte verification.
   */
  async downloadImage(imageUrl, { signal, timeoutMs = 60_000 } = {}) {
    let currentUrl = validatePublicHttpsUrl(imageUrl, {
      allowLoopbackForTest: this.allowLoopbackForTest,
    });

    const headers = {
      Accept: 'image/png,image/jpeg,image/webp,*/*;q=0.1',
      'User-Agent': USER_AGENT,
    };

    for (let hop = 0; hop <= MAX_IMAGE_REDIRECTS; hop += 1) {
      let status;
      let location = null;
      let buffer = null;

      if (!this.hasCustomFetch) {
        const res = await pinnedMediaGet(currentUrl, {
          headers,
          timeoutMs,
          signal,
          maxBytes: MAX_IMAGE_BYTES,
          dnsLookup: this.dnsLookup,
          allowLoopbackForTest: this.allowLoopbackForTest,
          redact: (t) => this.#redact(t),
        });
        status = res.status;
        location = res.location;
        buffer = res.buffer;
      } else {
        // Programmatic custom fetchImpl injection path (e.g. unit tests); default CLI/Action uses pinnedMediaGet above.
        const parsed = new URL(currentUrl);
        await assertPublicDns(parsed.hostname, {
          dnsLookup: this.dnsLookup,
          allowLoopbackForTest: this.allowLoopbackForTest,
        });
        const timed = createTimedSignal(timeoutMs, signal);
        try {
          const res = await this.fetchImpl(currentUrl, {
            method: 'GET',
            headers,
            redirect: 'manual',
            signal: timed.signal,
          });
          status = res.status;
          if (status >= 300 && status < 400) {
            location = res.headers?.get?.('location') || null;
            await res.body?.cancel?.().catch(() => {});
          } else if (status < 200 || status >= 300) {
            await res.body?.cancel?.().catch(() => {});
            throw new AiboomApiError(`Image download failed with HTTP ${status}.`, {
              code: 'download_error',
              statusCode: status,
            });
          } else {
            buffer = await readResponseBufferWithLimit(res, MAX_IMAGE_BYTES, 'Image download');
          }
        } catch (err) {
          if (err instanceof AiboomApiError) throw err;
          if (signal?.aborted) {
            throw new AiboomApiError('Image download cancelled.', { code: 'cancelled' });
          }
          const msg = err instanceof Error ? err.message : String(err);
          throw new AiboomApiError(`Image download failed: ${this.#redact(msg)}`, {
            code: 'download_error',
          });
        } finally {
          timed.cleanup();
        }
      }

      if (status >= 300 && status < 400) {
        if (!location) {
          throw new AiboomApiError(`Image CDN returned HTTP ${status} without Location header.`, {
            code: 'redirect_blocked',
            statusCode: status,
          });
        }
        if (hop === MAX_IMAGE_REDIRECTS) {
          throw new AiboomApiError('Too many redirects while downloading image.', {
            code: 'redirect_blocked',
            statusCode: status,
          });
        }
        let nextHref;
        try {
          nextHref = new URL(location, currentUrl).href;
        } catch {
          throw new AiboomApiError('Invalid redirect Location while downloading image.', {
            code: 'redirect_blocked',
            statusCode: status,
          });
        }
        currentUrl = validatePublicHttpsUrl(nextHref, {
          allowLoopbackForTest: this.allowLoopbackForTest,
        });
        continue;
      }

      const format = assertValidImageBytes(buffer);
      return { buffer, format, url: currentUrl };
    }

    throw new AiboomApiError('Too many redirects while downloading image.', {
      code: 'redirect_blocked',
    });
  }
}
