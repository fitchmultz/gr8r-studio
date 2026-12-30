import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import { headerString, singleHeader } from './http-io.js';

/**
 * @import { ServerResponse } from 'node:http';
 */

/**
 * @typedef {{ socket?: { remoteAddress?: string | undefined } | undefined; headers: Record<string, string | string[] | undefined> }} RequestLike
 * @typedef {{
 *   matchesToken: (candidate: unknown) => boolean;
 *   authorized: (req: RequestLike) => boolean;
 *   hasValidBlobCookie: (req: RequestLike) => boolean;
 *   setBlobCookieHeader: (res: ServerResponse) => void;
 * }} AuthVerifier
 */

const TAILNET_IPS = new net.BlockList();
TAILNET_IPS.addSubnet('100.64.0.0', 10, 'ipv4');
TAILNET_IPS.addSubnet('fd7a:115c:a1e0::', 48, 'ipv6');
const PUBLIC_EDGE_HEADERS = ['tailscale-funnel-request', 'cf-connecting-ip', 'cf-ray', 'true-client-ip', 'cdn-loop'];
const FORWARDING_HEADERS = ['x-forwarded-for', 'x-forwarded-proto', 'x-forwarded-host', 'x-real-ip', 'forwarded'];

/** @param {string | undefined} raw @returns {string} */
function stripV4Mapped(raw) {
  const s = (raw ?? '').trim().replace(/%[^%]+$/, '');
  return /^::ffff:/i.test(s) && s.includes('.') ? s.slice(7) : s;
}

/** @param {string | undefined} raw @returns {boolean} */
function isTailnetIp(raw) {
  const ip = stripV4Mapped(raw);
  const ver = net.isIP(ip);
  return ver !== 0 && TAILNET_IPS.check(ip, ver === 6 ? 'ipv6' : 'ipv4');
}

/** @returns {string | null} */
export function readLinuxDefaultGateway() {
  try {
    for (const line of fs.readFileSync('/proc/net/route', 'utf8').split('\n').slice(1)) {
      const [, dest, gw] = line.trim().split(/\s+/);
      if (dest === '00000000' && gw !== undefined && /^[0-9A-Fa-f]{8}$/.test(gw)) {
        const n = Number.parseInt(gw, 16);
        return `${n & 255}.${(n >>> 8) & 255}.${(n >>> 16) & 255}.${(n >>> 24) & 255}`;
      }
    }
  } catch {
    /* non-Linux host */
  }
  return null;
}

/** @param {string | undefined} raw @param {string | null} dockerLoopbackGw @returns {boolean} */
function isLocalOrTailnetSocket(raw, dockerLoopbackGw) {
  const ip = stripV4Mapped(raw);
  return ip === '127.0.0.1' || ip === '::1' || (dockerLoopbackGw !== null && ip === dockerLoopbackGw) || isTailnetIp(ip);
}

/** @param {string} [val] @returns {'tailnet' | 'none' | 'always'} */
export function normalizeTrustBootstrap(val = 'tailnet') {
  const norm = val.trim().toLowerCase();
  if (norm === '' || norm === 'tailnet') {
    return 'tailnet';
  }
  if (['none', 'false', '0', 'off'].includes(norm)) {
    return 'none';
  }
  if (['always', 'all', 'true', '1'].includes(norm)) {
    return 'always';
  }
  throw new Error(`Invalid trustBootstrap "${val}". Expected tailnet, none, or always.`);
}

/** @param {string | string[] | undefined} raw @returns {string} */
export function bareHost(raw) {
  const s = singleHeader(raw).trim().toLowerCase().replace(/\.$/, '');
  if (s === '') {
    return '';
  }
  if (s.startsWith('[')) {
    const end = s.indexOf(']');
    if (end <= 1) {
      return '';
    }
    const rest = s.slice(end + 1);
    if (rest !== '' && !/^:\d+$/.test(rest)) {
      return '';
    }
    const inner = s.slice(1, end);
    return net.isIP(inner) === 6 ? inner : '';
  }
  if (net.isIP(s) === 6) {
    return s;
  }
  if (s.includes('[') || s.includes(']')) {
    return '';
  }
  const stripped = s.replace(/:\d+$/, '');
  return stripped.includes(':') ? '' : stripped;
}

/** @param {Record<string, string | string[] | undefined>} headers @param {readonly string[]} names @returns {boolean} */
function hasAnyHeader(headers, names) {
  return names.some(name => Object.hasOwn(headers, name) && headers[name] !== undefined);
}

/* Direct loopback / direct tailnet sockets bootstrap without extra headers.
   Proxied requests only bootstrap when Tailscale Serve injects Tailscale-User-Login
   (which Serve strips from incoming traffic and never sets on Funnel) on a .ts.net
   Host over a single tailnet X-Forwarded-For hop, with no public edge/Funnel headers. */
/** @param {RequestLike} req @param {string | null} [dockerLoopbackGw] @returns {boolean} */
export function isTrustedPrivateRequest(req, dockerLoopbackGw = null) {
  if (!isLocalOrTailnetSocket(req.socket?.remoteAddress, dockerLoopbackGw) || hasAnyHeader(req.headers, PUBLIC_EDGE_HEADERS)) {
    return false;
  }
  const host = bareHost(req.headers['host']);
  if (host === '') {
    return false;
  }
  if (!hasAnyHeader(req.headers, FORWARDING_HEADERS)) {
    return host === '127.0.0.1' || host === 'localhost' || host === '::1' || isTailnetIp(host);
  }
  const rawFwdHost = req.headers['x-forwarded-host'];
  const fwdHost = rawFwdHost !== undefined ? bareHost(rawFwdHost) : host;
  if (!host.endsWith('.ts.net') || !fwdHost.endsWith('.ts.net') || singleHeader(req.headers['tailscale-user-login']).trim() === '') {
    return false;
  }
  const hops = headerString(req.headers['x-forwarded-for'])
    .split(',')
    .map(s => s.trim())
    .filter(Boolean);
  return hops.length === 1 && isTailnetIp(hops[0]);
}

/** @param {string} token @returns {AuthVerifier} */
export function createAuthVerifier(token) {
  const tokenKey = createHash('sha256').update(token).digest();
  const blobSessionCookie = createHmac('sha256', tokenKey).update('gr8r-blob-read-v1').digest('hex');

  /** @param {unknown} candidate @returns {boolean} */
  const matchesToken = candidate =>
    typeof candidate === 'string' && candidate.length > 0 && timingSafeEqual(createHash('sha256').update(candidate).digest(), tokenKey);

  /** @param {RequestLike} req @returns {boolean} */
  const authorized = req => {
    const m = /^Bearer (.+)$/.exec(singleHeader(req.headers['authorization']));
    return m !== null && matchesToken(m[1]);
  };

  /** @param {RequestLike} req @returns {boolean} */
  const hasValidBlobCookie = req => {
    const rawCookie = req.headers['cookie'];
    const cookieStr = Array.isArray(rawCookie) ? rawCookie.join('; ') : (rawCookie ?? '');
    for (const part of cookieStr.split(';')) {
      const eq = part.indexOf('=');
      if (eq < 0) {
        continue;
      }
      const v = part.slice(eq + 1).trim();
      if (part.slice(0, eq).trim() === 'gr8r_blob' && v.length === blobSessionCookie.length) {
        const a = Buffer.from(v);
        const b = Buffer.from(blobSessionCookie);
        if (a.length === b.length && timingSafeEqual(a, b)) {
          return true;
        }
      }
    }
    return false;
  };

  /** @param {ServerResponse} res @returns {void} */
  const setBlobCookieHeader = res => {
    res.setHeader('set-cookie', `gr8r_blob=${blobSessionCookie}; Path=/api/blobs; Max-Age=2592000; HttpOnly; SameSite=Strict`);
  };

  return { matchesToken, authorized, hasValidBlobCookie, setBlobCookieHeader };
}

/** @param {Buffer} rawBuf @param {string | string[] | undefined} sigHeader @param {string} secret @returns {boolean} */
export function verifyGitHubSignature(rawBuf, sigHeader, secret) {
  if (secret === '' || typeof sigHeader !== 'string' || !/^sha256=[0-9a-f]{64}$/i.test(sigHeader)) {
    return false;
  }
  const expected = createHmac('sha256', secret).update(rawBuf).digest();
  const actual = Buffer.from(sigHeader.slice(7), 'hex');
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}
