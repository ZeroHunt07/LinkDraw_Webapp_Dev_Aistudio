import 'dotenv/config';
import express, { type Request, type Response, type NextFunction } from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { GoogleGenAI, Type } from '@google/genai';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const AI_MODEL = 'gemini-4-hydrogen';
const FIREBASE_CERTS_URL =
  'https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com';

const ALLOWED_NODE_SHAPES = new Set([
  'rounded',
  'rectangle',
  'circle',
  'diamond',
  'hexagon',
  'triangle',
  'star',
  'cylinder',
  'cloud',
  'callout',
  'block_arrow',
  'parallelogram',
]);

const ALLOWED_SWATCHES = new Set([
  '#dbeafe',
  '#dcfce7',
  '#fef3c7',
  '#fee2e2',
  '#e0e7ff',
  '#fce7f3',
  '#f1f5f9',
  '#ffedd5',
  '#cffafe',
  '#ede9fe',
]);

function loadFirebaseProjectId(): string {
  try {
    const raw = fs.readFileSync(path.resolve(__dirname, 'firebase-applet-config.json'), 'utf8');
    const parsed = JSON.parse(raw) as { projectId?: string };
    if (parsed.projectId && typeof parsed.projectId === 'string') {
      return parsed.projectId;
    }
  } catch {
    // Fallback to env var if config not present
  }
  return process.env.FIREBASE_PROJECT_ID || '';
}

const FIREBASE_PROJECT_ID = loadFirebaseProjectId();

// Cached Google public certificates for Firebase ID token verification
let cachedCerts: Record<string, string> = {};
let certsExpiresAt = 0;

async function getFirebasePublicCerts(): Promise<Record<string, string>> {
  const now = Date.now();
  if (now < certsExpiresAt && Object.keys(cachedCerts).length > 0) {
    return cachedCerts;
  }
  const resp = await fetch(FIREBASE_CERTS_URL);
  if (!resp.ok) {
    throw new Error(`Unable to fetch Firebase verification certificates (${resp.status}).`);
  }
  const cacheControl = resp.headers.get('cache-control') || '';
  const maxAgeMatch = /max-age=(\d+)/i.exec(cacheControl);
  const maxAgeSec = maxAgeMatch ? Number(maxAgeMatch[1]) : 3600;
  cachedCerts = (await resp.json()) as Record<string, string>;
  certsExpiresAt = now + Math.max(60, maxAgeSec - 30) * 1000;
  return cachedCerts;
}

function decodeBase64UrlJson<T>(segment: string): T {
  const padded = segment.replace(/-/g, '+').replace(/_/g, '/');
  const buf = Buffer.from(padded, 'base64');
  return JSON.parse(buf.toString('utf8')) as T;
}

interface VerifiedAuthUser {
  uid: string;
  email: string;
}

async function verifyFirebaseIdToken(token: string): Promise<VerifiedAuthUser> {
  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new Error('Malformed authentication token.');
  }
  const [headerB64, payloadB64, sigB64] = parts;
  const header = decodeBase64UrlJson<{ alg?: string; kid?: string }>(headerB64);
  const payload = decodeBase64UrlJson<{
    aud?: string;
    iss?: string;
    sub?: string;
    exp?: number;
    iat?: number;
    email?: string;
    email_verified?: boolean;
  }>(payloadB64);

  if (header.alg !== 'RS256' || !header.kid) {
    throw new Error('Unsupported token signing algorithm.');
  }
  if (!FIREBASE_PROJECT_ID) {
    throw new Error('Firebase project ID is not configured on server.');
  }
  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== 'number' || payload.exp <= nowSec) {
    throw new Error('Authentication session expired. Please refresh or sign in again.');
  }
  if (typeof payload.iat !== 'number' || payload.iat > nowSec + 300) {
    throw new Error('Token issued-at claim is invalid.');
  }
  if (payload.aud !== FIREBASE_PROJECT_ID) {
    throw new Error('Token audience mismatch.');
  }
  if (payload.iss !== `https://securetoken.google.com/${FIREBASE_PROJECT_ID}`) {
    throw new Error('Token issuer mismatch.');
  }
  if (!payload.sub || typeof payload.sub !== 'string' || payload.sub.length > 128) {
    throw new Error('Invalid token subject.');
  }
  if (payload.email_verified !== true) {
    throw new Error('Verified Google email is required.');
  }

  const certs = await getFirebasePublicCerts();
  const certPem = certs[header.kid];
  if (!certPem) {
    throw new Error('Signing certificate not found for token.');
  }

  const verifier = crypto.createVerify('RSA-SHA256');
  verifier.update(`${headerB64}.${payloadB64}`);
  verifier.end();
  const sigBuf = Buffer.from(sigB64.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  const valid = verifier.verify(certPem, sigBuf);
  if (!valid) {
    throw new Error('Invalid token signature.');
  }

  return {
    uid: payload.sub,
    email: typeof payload.email === 'string' ? payload.email : '',
  };
}

// Scoped per-user sliding-window rate limiters (separate buckets so OSINT metadata/lookups never starve AI)
const rateBucketsByScope = new Map<string, number[]>();

function checkRateLimit(uid: string, scope: 'ai' | 'osint_lookup' | 'osint_meta', maxPerMin: number): boolean {
  const now = Date.now();
  const cutoff = now - 60_000;
  const key = `${scope}:${uid}`;
  const recent = (rateBucketsByScope.get(key) ?? []).filter((ts) => ts > cutoff);
  if (recent.length >= maxPerMin) {
    rateBucketsByScope.set(key, recent);
    return false;
  }
  recent.push(now);
  rateBucketsByScope.set(key, recent);
  return true;
}

type AuthedRequest = Request & { authUser?: VerifiedAuthUser };

function createAuthMiddleware(
  scope: 'ai' | 'osint_lookup' | 'osint_meta',
  maxPerMin: number,
  rateMessage: string
) {
  return async (req: AuthedRequest, res: Response, next: NextFunction) => {
    try {
      const authHeader = req.headers.authorization || '';
      if (!authHeader.startsWith('Bearer ')) {
        res.status(401).json({ error: 'Authentication required. Please sign in.' });
        return;
      }
      const token = authHeader.slice(7).trim();
      if (!token) {
        res.status(401).json({ error: 'Missing authentication token.' });
        return;
      }
      const user = await verifyFirebaseIdToken(token);
      if (!checkRateLimit(user.uid, scope, maxPerMin)) {
        res.status(429).json({ error: rateMessage });
        return;
      }
      req.authUser = user;
      next();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unauthorized request.';
      res.status(401).json({ error: msg });
    }
  };
}

const requireAuthAndRateLimit = createAuthMiddleware(
  'ai',
  30,
  'AI rate limit reached. Please wait a minute before making more requests.'
);
const requireOsintLookupAuth = createAuthMiddleware(
  'osint_lookup',
  60,
  'OSINT lookup rate limit reached. Please wait a minute before running more lookups.'
);
const requireOsintMetaAuth = createAuthMiddleware(
  'osint_meta',
  180,
  'Too many service refresh requests. Please wait a moment.'
);

function createGeminiClient(): GoogleGenAI {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    const err = new Error(
      'GEMINI_API_KEY is not configured. Set GEMINI_API_KEY in Settings > Secrets to use AI features.'
    ) as Error & { statusCode?: number };
    err.statusCode = 503;
    throw err;
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function handleAiRouteError(res: Response, err: unknown) {
  const statusHint =
    typeof (err as { statusCode?: number; status?: number })?.statusCode === 'number'
      ? (err as { statusCode: number }).statusCode
      : typeof (err as { status?: number })?.status === 'number'
      ? (err as { status: number }).status
      : 502;
  const rawMessage = err instanceof Error ? err.message : 'AI service request failed.';
  const isQuota =
    statusHint === 429 ||
    rawMessage.toLowerCase().includes('quota') ||
    rawMessage.toLowerCase().includes('resource_exhausted');
  const status = isQuota ? 429 : statusHint >= 400 && statusHint < 600 ? statusHint : 502;
  res.status(status).json({ error: rawMessage });
}

function parseJsonResponse<T>(text: string | undefined): T {
  if (!text || !text.trim()) {
    throw new Error('Model returned an empty response.');
  }
  let cleaned = text.trim();
  const fenceMatch = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch && fenceMatch[1]) {
    cleaned = fenceMatch[1].trim();
  }
  try {
    return JSON.parse(cleaned) as T;
  } catch {
    const firstBrace = cleaned.indexOf('{');
    const lastBrace = cleaned.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      return JSON.parse(cleaned.slice(firstBrace, lastBrace + 1)) as T;
    }
    throw new Error('Model returned malformed JSON.');
  }
}

function sanitizeString(val: unknown, maxLen: number): string {
  if (typeof val !== 'string') return '';
  return val.trim().slice(0, maxLen);
}

// --- OSINT Intelligence Proxy Helpers ---
type OsintIndicatorType = 'ipv4' | 'cidr' | 'domain' | 'email' | 'sha256' | 'url' | 'bitcoin';
type OsintRiskLevel = 'clean' | 'low' | 'medium' | 'high' | 'unknown';

interface OsintProviderMeta {
  id: string;
  name: string;
  description: string;
  requiresKey: boolean;
  envVarName: string;
  supportedTypes: OsintIndicatorType[];
  docsUrl: string;
}

interface OsintDiscoveredEntity {
  type: OsintIndicatorType;
  value: string;
  relation: string;
}

interface OsintProviderResult {
  providerId: string;
  providerName: string;
  requiresKey: boolean;
  status: 'ok' | 'unconfigured' | 'unsupported' | 'error' | 'not_found';
  riskLevel: OsintRiskLevel;
  summary: string;
  details: Record<string, string | number | boolean>;
  discoveredEntities: OsintDiscoveredEntity[];
  referenceUrl?: string;
}

const OSINT_PROVIDERS: OsintProviderMeta[] = [
  {
    id: 'dns_google',
    name: 'Google DNS-over-HTTPS',
    description: 'Live A, MX, NS & TXT DNS record resolution',
    requiresKey: false,
    envVarName: '',
    supportedTypes: ['domain'],
    docsUrl: 'https://developers.google.com/speed/public-dns/docs/doh',
  },
  {
    id: 'rdap',
    name: 'RDAP Registry WHOIS',
    description: 'Official registrar, ASN & network block registration data',
    requiresKey: false,
    envVarName: '',
    supportedTypes: ['ipv4', 'domain'],
    docsUrl: 'https://about.rdap.org/',
  },
  {
    id: 'crtsh',
    name: 'crt.sh Transparency',
    description: 'SSL/TLS certificate logs & subdomain discovery',
    requiresKey: false,
    envVarName: '',
    supportedTypes: ['domain'],
    docsUrl: 'https://crt.sh/',
  },
  {
    id: 'virustotal',
    name: 'VirusTotal v3',
    description: 'Multi-engine threat detections, reputation & ASN telemetry',
    requiresKey: true,
    envVarName: 'VIRUSTOTAL_API_KEY',
    supportedTypes: ['ipv4', 'domain', 'sha256', 'url'],
    docsUrl: 'https://www.virustotal.com/gui/my-apikey',
  },
  {
    id: 'shodan',
    name: 'Shodan',
    description: 'Open ports, service banners, CVEs & DNS inventory',
    requiresKey: true,
    envVarName: 'SHODAN_API_KEY',
    supportedTypes: ['ipv4', 'domain'],
    docsUrl: 'https://account.shodan.io/',
  },
  {
    id: 'abuseipdb',
    name: 'AbuseIPDB v2',
    description: 'IP abuse confidence score, report volume & ISP flags',
    requiresKey: true,
    envVarName: 'ABUSEIPDB_API_KEY',
    supportedTypes: ['ipv4'],
    docsUrl: 'https://www.abuseipdb.com/account/api',
  },
  {
    id: 'ipinfo',
    name: 'IPinfo',
    description: 'Geolocation, ASN organization & hostname intelligence',
    requiresKey: true,
    envVarName: 'IPINFO_TOKEN',
    supportedTypes: ['ipv4'],
    docsUrl: 'https://ipinfo.io/account/token',
  },
  {
    id: 'otx',
    name: 'AlienVault OTX',
    description: 'Community threat pulses, indicators & passive telemetry',
    requiresKey: true,
    envVarName: 'OTX_API_KEY',
    supportedTypes: ['ipv4', 'domain', 'sha256'],
    docsUrl: 'https://otx.alienvault.com/api',
  },
  {
    id: 'urlscan',
    name: 'urlscan.io',
    description: 'Web sandbox scan history, verdicts & infrastructure links',
    requiresKey: true,
    envVarName: 'URLSCAN_API_KEY',
    supportedTypes: ['ipv4', 'domain', 'url'],
    docsUrl: 'https://urlscan.io/user/profile/',
  },
  {
    id: 'hunter',
    name: 'Hunter.io',
    description: 'Domain email discovery & email address verification',
    requiresKey: true,
    envVarName: 'HUNTER_API_KEY',
    supportedTypes: ['domain', 'email'],
    docsUrl: 'https://hunter.io/api-keys',
  },
  // --- 20 Additional Free (No-Key) Intelligence Tools ---
  {
    id: 'cloudflare_doh',
    name: 'Cloudflare DNS & DMARC/SPF',
    description: 'Resolves A/AAAA records and audits SPF & DMARC email security policies',
    requiresKey: false,
    envVarName: '',
    supportedTypes: ['domain'],
    docsUrl: 'https://developers.cloudflare.com/1.1.1.1/encryption/dns-over-https/',
  },
  {
    id: 'cloudflare_security',
    name: 'Cloudflare Malware DNS',
    description: 'Checks whether 1.1.1.2 malware-blocking DNS filters the domain',
    requiresKey: false,
    envVarName: '',
    supportedTypes: ['domain'],
    docsUrl: 'https://developers.cloudflare.com/1.1.1.1/setup/',
  },
  {
    id: 'networkcalc_dns',
    name: 'NetworkCalc DNS Auditor',
    description: 'Aggregated A, AAAA, MX, NS & TXT DNS lookup',
    requiresKey: false,
    envVarName: '',
    supportedTypes: ['domain'],
    docsUrl: 'https://networkcalc.com/api',
  },
  {
    id: 'certspotter',
    name: 'CertSpotter CT Monitor',
    description: 'SSL/TLS certificate transparency issuances & subdomain discovery',
    requiresKey: false,
    envVarName: '',
    supportedTypes: ['domain'],
    docsUrl: 'https://sslmate.com/certspotter/api',
  },
  {
    id: 'wayback_avail',
    name: 'Wayback Machine Snapshot',
    description: 'Checks latest archived web capture & snapshot timestamp',
    requiresKey: false,
    envVarName: '',
    supportedTypes: ['domain', 'url'],
    docsUrl: 'https://archive.org/help/wayback_api.php',
  },
  {
    id: 'wayback_cdx',
    name: 'Wayback Archive Timeline',
    description: 'Historical crawl records, status codes & MIME telemetry',
    requiresKey: false,
    envVarName: '',
    supportedTypes: ['domain', 'url'],
    docsUrl: 'https://github.com/internetarchive/wayback/tree/master/wayback-cdx-server',
  },
  {
    id: 'hackertarget_headers',
    name: 'HTTP Security Headers',
    description: 'Inspects live HTTP response headers, Server banner, HSTS & CSP',
    requiresKey: false,
    envVarName: '',
    supportedTypes: ['domain', 'url'],
    docsUrl: 'https://hackertarget.com/http-header-check/',
  },
  {
    id: 'hackertarget_revip',
    name: 'Reverse IP Host Lookup',
    description: 'Finds co-hosted domains sharing the same IPv4 server',
    requiresKey: false,
    envVarName: '',
    supportedTypes: ['ipv4'],
    docsUrl: 'https://hackertarget.com/reverse-ip-lookup/',
  },
  {
    id: 'shodan_internetdb',
    name: 'Shodan InternetDB (Free)',
    description: 'Zero-key open ports, CPEs, hostnames & CVE vulnerability tags',
    requiresKey: false,
    envVarName: '',
    supportedTypes: ['ipv4'],
    docsUrl: 'https://internetdb.shodan.io/',
  },
  {
    id: 'ripestat',
    name: 'RIPEstat BGP Routing',
    description: 'RIPE NCC announced BGP prefixes & ASN routing holder info',
    requiresKey: false,
    envVarName: '',
    supportedTypes: ['ipv4'],
    docsUrl: 'https://stat.ripe.net/docs/02.data-api/',
  },
  {
    id: 'ipwhois',
    name: 'ipwho.is Geolocation',
    description: 'City, country, coordinates, ASN & ISP enrichment',
    requiresKey: false,
    envVarName: '',
    supportedTypes: ['ipv4'],
    docsUrl: 'https://ipwhois.io/documentation',
  },
  {
    id: 'freeipapi',
    name: 'FreeIPAPI Proxy & Geo',
    description: 'IPv4 geolocation, coordinates & proxy/VPN detection flag',
    requiresKey: false,
    envVarName: '',
    supportedTypes: ['ipv4'],
    docsUrl: 'https://freeipapi.com/',
  },
  {
    id: 'sans_dshield',
    name: 'SANS ISC DShield Feed',
    description: 'Global sensor attack counts, target volume & threat AS info',
    requiresKey: false,
    envVarName: '',
    supportedTypes: ['ipv4'],
    docsUrl: 'https://isc.sans.edu/api/',
  },
  {
    id: 'feodo_tracker',
    name: 'Abuse.ch Feodo C2 List',
    description: 'Checks IPv4 against live Feodo Tracker botnet C2 blocklist',
    requiresKey: false,
    envVarName: '',
    supportedTypes: ['ipv4'],
    docsUrl: 'https://feodotracker.abuse.ch/',
  },
  {
    id: 'stopforumspam',
    name: 'StopForumSpam Intel',
    description: 'Abuse & spam frequency scoring across IP, domain & email',
    requiresKey: false,
    envVarName: '',
    supportedTypes: ['ipv4', 'domain', 'email'],
    docsUrl: 'https://www.stopforumspam.com/usage',
  },
  {
    id: 'disify',
    name: 'Disify Email Verifier',
    description: 'Email format validation, MX check & disposable domain detection',
    requiresKey: false,
    envVarName: '',
    supportedTypes: ['email'],
    docsUrl: 'https://www.disify.com/',
  },
  {
    id: 'kickbox_disposable',
    name: 'Kickbox Disposable Check',
    description: 'Detects temporary or burner email domains',
    requiresKey: false,
    envVarName: '',
    supportedTypes: ['domain', 'email'],
    docsUrl: 'https://open.kickbox.com/',
  },
  {
    id: 'gravatar',
    name: 'Gravatar Identity OSINT',
    description: 'Discovers public Gravatar display names, avatars & linked profiles',
    requiresKey: false,
    envVarName: '',
    supportedTypes: ['email'],
    docsUrl: 'https://docs.gravatar.com/api/profiles/json/',
  },
  {
    id: 'circl_hashlookup',
    name: 'CIRCL NSRL Hashlookup',
    description: 'Verifies SHA-256 against known benign/NSRL software baseline',
    requiresKey: false,
    envVarName: '',
    supportedTypes: ['sha256'],
    docsUrl: 'https://hashlookup.circl.lu/',
  },
  {
    id: 'blockstream',
    name: 'Blockstream BTC Explorer',
    description: 'On-chain Bitcoin wallet balance, received/spent & tx count',
    requiresKey: false,
    envVarName: '',
    supportedTypes: ['bitcoin'],
    docsUrl: 'https://github.com/Blockstream/esplora/blob/master/API.md',
  },
];

function getOptionalSecret(envVarName: string): string {
  if (!envVarName) return '';
  const raw = (process.env[envVarName] || '').trim();
  if (!raw || raw.startsWith('MY_')) return '';
  return raw;
}

const IPV4_RE = /^(?:25[0-5]|2[0-4]\d|[01]?\d\d?)(?:\.(?:25[0-5]|2[0-4]\d|[01]?\d\d?)){3}$/;
const CIDR_RE = /^(?:25[0-5]|2[0-4]\d|[01]?\d\d?)(?:\.(?:25[0-5]|2[0-4]\d|[01]?\d\d?)){3}\/(?:3[0-2]|[12]?\d)$/;
const DOMAIN_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const SHA256_RE = /^[a-f0-9]{64}$/;
const BTC_LEGACY_RE = /^(?:1|3)[a-km-zA-HJ-NP-Z1-9]{25,34}$/;
const BTC_BECH32_RE = /^bc1[a-z0-9]{25,59}$/;

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 169 && b === 254) return true; // link-local / cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && (parts[2] === 0 || parts[2] === 2)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function isBlockedDomain(domain: string): boolean {
  const d = domain.toLowerCase();
  if (d === 'localhost' || d.endsWith('.local') || d.endsWith('.internal') || d.endsWith('.localhost')) {
    return true;
  }
  return !DOMAIN_RE.test(d);
}

function validateOsintInput(
  typeRaw: unknown,
  valueRaw: unknown
): { type: OsintIndicatorType; value: string } | { error: string } {
  const val = sanitizeString(valueRaw, 1000);
  if (!val) return { error: 'Indicator value is required.' };
  const type = String(typeRaw ?? '').trim().toLowerCase() as OsintIndicatorType;

  if (type === 'ipv4') {
    if (!IPV4_RE.test(val)) return { error: 'Invalid IPv4 address format.' };
    return { type: 'ipv4', value: val };
  }
  if (type === 'cidr') {
    if (!CIDR_RE.test(val)) return { error: 'Invalid CIDR subnet format.' };
    return { type: 'cidr', value: val };
  }
  if (type === 'domain') {
    const clean = val.toLowerCase().replace(/\.$/, '');
    if (isBlockedDomain(clean)) return { error: 'Invalid or internal domain name.' };
    return { type: 'domain', value: clean };
  }
  if (type === 'email') {
    const clean = val.toLowerCase();
    if (clean.length > 254 || !EMAIL_RE.test(clean)) return { error: 'Invalid email address format.' };
    const domain = clean.split('@')[1] || '';
    if (isBlockedDomain(domain)) return { error: 'Email domain is invalid or internal.' };
    return { type: 'email', value: clean };
  }
  if (type === 'sha256') {
    const clean = val.toLowerCase();
    if (!SHA256_RE.test(clean)) return { error: 'Invalid SHA-256 hash (expected 64 hex characters).' };
    return { type: 'sha256', value: clean };
  }
  if (type === 'bitcoin') {
    if (BTC_LEGACY_RE.test(val)) return { type: 'bitcoin', value: val };
    const lower = val.toLowerCase();
    if (BTC_BECH32_RE.test(lower)) return { type: 'bitcoin', value: lower };
    return { error: 'Invalid Bitcoin wallet address format.' };
  }
  if (type === 'url') {
    try {
      const parsed = new URL(val);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return { error: 'Only http:// and https:// URLs are supported.' };
      }
      if (parsed.username || parsed.password) {
        return { error: 'URLs containing embedded credentials are not allowed.' };
      }
      const host = parsed.hostname.toLowerCase();
      if (IPV4_RE.test(host)) {
        if (isPrivateOrReservedIpv4(host)) return { error: 'Private or loopback URLs are blocked.' };
      } else if (isBlockedDomain(host)) {
        return { error: 'URL hostname is invalid or internal.' };
      }
      return { type: 'url', value: parsed.toString() };
    } catch {
      return { error: 'Invalid URL format.' };
    }
  }
  return { error: 'Unsupported indicator type for OSINT lookup.' };
}

function detectFirstOsintIndicatorFromText(
  text: string
): { type: OsintIndicatorType; value: string } | null {
  if (!text || !text.trim()) return null;
  const patterns: Array<{ type: OsintIndicatorType; re: RegExp }> = [
    { type: 'sha256', re: /\b[A-Fa-f0-9]{64}\b/g },
    { type: 'url', re: /\bhttps?:\/\/[^\s<>"'`)\]}]+/gi },
    { type: 'email', re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g },
    {
      type: 'cidr',
      re: /\b(?:25[0-5]|2[0-4]\d|[01]?\d\d?)(?:\.(?:25[0-5]|2[0-4]\d|[01]?\d\d?)){3}\/(?:3[0-2]|[12]?\d)\b/g,
    },
    {
      type: 'ipv4',
      re: /\b(?:25[0-5]|2[0-4]\d|[01]?\d\d?)(?:\.(?:25[0-5]|2[0-4]\d|[01]?\d\d?)){3}\b/g,
    },
    { type: 'bitcoin', re: /\b(?:1|3)[a-km-zA-HJ-NP-Z1-9]{25,34}\b|\bbc1[a-z0-9]{25,59}\b/gi },
    {
      type: 'domain',
      re: /\b(?:[a-zA-Z0-9-]+\.)+[a-zA-Z]{2,24}\b/gi,
    },
  ];

  for (const { type, re } of patterns) {
    const matches = text.match(re);
    if (!matches) continue;
    for (const raw of matches) {
      const cleaned = type === 'url' ? raw.replace(/[.,;:!?]+$/, '') : raw;
      const checked = validateOsintInput(type, cleaned);
      if (!('error' in checked)) {
        return checked;
      }
    }
  }
  return null;
}

async function executeOsintLookup(
  validated: { type: OsintIndicatorType; value: string },
  requestedIds: string[] | null = null
) {
  const effectiveType: OsintIndicatorType =
    validated.type === 'cidr' ? 'ipv4' : validated.type;

  const targetProviders = OSINT_PROVIDERS.filter((p) => {
    if (!p.supportedTypes.includes(effectiveType)) return false;
    if (requestedIds && requestedIds.length > 0) return requestedIds.includes(p.id);
    return true;
  });

  const settled = await Promise.all(
    targetProviders.map((meta) => runSingleOsintProvider(meta, validated))
  );

  const rank: Record<OsintRiskLevel, number> = {
    unknown: 0,
    clean: 1,
    low: 2,
    medium: 3,
    high: 4,
  };
  let aggregateRisk: OsintRiskLevel = 'unknown';
  const allDiscovered: OsintDiscoveredEntity[] = [];

  for (const item of settled) {
    if (item.status === 'ok' && rank[item.riskLevel] > rank[aggregateRisk]) {
      aggregateRisk = item.riskLevel;
    }
    for (const ent of item.discoveredEntities) {
      if (!allDiscovered.some((e) => e.type === ent.type && e.value === ent.value)) {
        allDiscovered.push(ent);
      }
    }
  }

  return {
    indicator: validated,
    checkedAt: new Date().toISOString(),
    aggregateRisk,
    results: settled,
    discoveredEntities: allDiscovered,
  };
}

async function fetchProviderJson(
  url: string,
  headers: Record<string, string> = {}
): Promise<{ status: number; data: unknown }> {
  const resp = await fetch(url, {
    method: 'GET',
    headers: {
      Accept: 'application/json',
      'User-Agent': 'LinkDraw-OSINT-Proxy/1.0',
      ...headers,
    },
    signal: AbortSignal.timeout(8500),
  });
  let data: unknown = null;
  try {
    data = await resp.json();
  } catch {
    data = null;
  }
  return { status: resp.status, data };
}

async function fetchProviderText(
  url: string,
  headers: Record<string, string> = {}
): Promise<{ status: number; text: string }> {
  const resp = await fetch(url, {
    method: 'GET',
    headers: {
      Accept: 'text/plain, */*',
      'User-Agent': 'LinkDraw-OSINT-Proxy/1.0',
      ...headers,
    },
    signal: AbortSignal.timeout(8500),
  });
  let text = '';
  try {
    text = (await resp.text()).slice(0, 12000);
  } catch {
    text = '';
  }
  return { status: resp.status, text };
}

// 15-minute in-memory cache for Abuse.ch Feodo Tracker Botnet C2 list
interface FeodoEntry {
  ip_address?: string;
  port?: number;
  status?: string;
  malware?: string;
  first_seen?: string;
  last_online?: string;
  as_name?: string;
}
let feodoCache: FeodoEntry[] = [];
let feodoCacheExpiresAt = 0;

async function getFeodoBlocklist(): Promise<FeodoEntry[]> {
  const now = Date.now();
  if (now < feodoCacheExpiresAt && feodoCache.length > 0) {
    return feodoCache;
  }
  const { status, data } = await fetchProviderJson(
    'https://feodotracker.abuse.ch/downloads/ipblocklist_recommended.json'
  );
  if (status >= 200 && status < 300 && Array.isArray(data)) {
    feodoCache = data as FeodoEntry[];
    feodoCacheExpiresAt = now + 15 * 60_000;
  }
  return feodoCache;
}

function addDiscovered(
  list: OsintDiscoveredEntity[],
  type: OsintDiscoveredEntity['type'],
  rawVal: unknown,
  relation: string
) {
  if (typeof rawVal !== 'string') return;
  const trimmed = rawVal.trim().replace(/\.$/, '');
  if (!trimmed) return;
  if (type === 'ipv4' && (!IPV4_RE.test(trimmed) || isPrivateOrReservedIpv4(trimmed))) return;
  if (type === 'domain') {
    const clean = trimmed.toLowerCase().replace(/^\*\./, '');
    if (isBlockedDomain(clean)) return;
    if (!list.some((x) => x.type === 'domain' && x.value === clean)) {
      list.push({ type: 'domain', value: clean, relation });
    }
    return;
  }
  if (type === 'email') {
    const clean = trimmed.toLowerCase();
    if (!EMAIL_RE.test(clean)) return;
    if (!list.some((x) => x.type === 'email' && x.value === clean)) {
      list.push({ type: 'email', value: clean, relation });
    }
    return;
  }
  if (!list.some((x) => x.type === type && x.value === trimmed)) {
    list.push({ type, value: trimmed, relation });
  }
}

async function runSingleOsintProvider(
  meta: OsintProviderMeta,
  indicator: { type: OsintIndicatorType; value: string }
): Promise<OsintProviderResult> {
  const effectiveType: OsintIndicatorType =
    indicator.type === 'cidr' ? 'ipv4' : indicator.type;
  const effectiveValue =
    indicator.type === 'cidr' ? indicator.value.split('/')[0] : indicator.value;

  if (effectiveType === 'ipv4' && isPrivateOrReservedIpv4(effectiveValue)) {
    return {
      providerId: meta.id,
      providerName: meta.name,
      requiresKey: meta.requiresKey,
      status: 'unsupported',
      riskLevel: 'unknown',
      summary: 'Private or reserved IPv4 range — external lookup skipped.',
      details: { range: 'Private / RFC1918 / Reserved' },
      discoveredEntities: [],
    };
  }

  if (!meta.supportedTypes.includes(effectiveType)) {
    return {
      providerId: meta.id,
      providerName: meta.name,
      requiresKey: meta.requiresKey,
      status: 'unsupported',
      riskLevel: 'unknown',
      summary: `${meta.name} does not query ${indicator.type.toUpperCase()} indicators.`,
      details: {},
      discoveredEntities: [],
    };
  }

  const secretKey = meta.requiresKey ? getOptionalSecret(meta.envVarName) : '';
  if (meta.requiresKey && !secretKey) {
    return {
      providerId: meta.id,
      providerName: meta.name,
      requiresKey: true,
      status: 'unconfigured',
      riskLevel: 'unknown',
      summary: `Set ${meta.envVarName} in Settings > Secrets to enable ${meta.name}.`,
      details: { envVar: meta.envVarName },
      discoveredEntities: [],
      referenceUrl: meta.docsUrl,
    };
  }

  const discovered: OsintDiscoveredEntity[] = [];

  try {
    if (meta.id === 'dns_google' && effectiveType === 'domain') {
      const [aRes, mxRes, nsRes, txtRes] = await Promise.all([
        fetchProviderJson(`https://dns.google/resolve?name=${encodeURIComponent(effectiveValue)}&type=A`),
        fetchProviderJson(`https://dns.google/resolve?name=${encodeURIComponent(effectiveValue)}&type=MX`),
        fetchProviderJson(`https://dns.google/resolve?name=${encodeURIComponent(effectiveValue)}&type=NS`),
        fetchProviderJson(`https://dns.google/resolve?name=${encodeURIComponent(effectiveValue)}&type=TXT`),
      ]);
      const extractAns = (d: unknown, typeNum: number) =>
        ((d as { Answer?: { type?: number; data?: string }[] } | null)?.Answer ?? [])
          .filter((a) => a.type === typeNum && typeof a.data === 'string')
          .map((a) => a.data!.trim());

      const aRecs = extractAns(aRes.data, 1);
      const mxRecs = extractAns(mxRes.data, 15).map((m) => m.replace(/^\d+\s+/, '').replace(/\.$/, ''));
      const nsRecs = extractAns(nsRes.data, 2).map((n) => n.replace(/\.$/, ''));
      const txtRecs = extractAns(txtRes.data, 16);

      aRecs.slice(0, 6).forEach((ip) => addDiscovered(discovered, 'ipv4', ip, 'DNS A'));
      mxRecs.slice(0, 4).forEach((h) => addDiscovered(discovered, 'domain', h, 'DNS MX'));
      nsRecs.slice(0, 4).forEach((h) => addDiscovered(discovered, 'domain', h, 'DNS NS'));

      return {
        providerId: meta.id,
        providerName: meta.name,
        requiresKey: false,
        status: aRecs.length + mxRecs.length + nsRecs.length > 0 ? 'ok' : 'not_found',
        riskLevel: 'clean',
        summary: `Resolved ${aRecs.length} A, ${mxRecs.length} MX, ${nsRecs.length} NS, and ${txtRecs.length} TXT record(s).`,
        details: {
          aRecords: aRecs.slice(0, 6).join(', ') || 'None',
          mxRecords: mxRecs.slice(0, 4).join(', ') || 'None',
          nsRecords: nsRecs.slice(0, 4).join(', ') || 'None',
          txtSample: txtRecs[0]?.slice(0, 140) || 'None',
        },
        discoveredEntities: discovered,
      };
    }

    if (meta.id === 'rdap') {
      const targetUrl =
        effectiveType === 'ipv4'
          ? `https://rdap.org/ip/${encodeURIComponent(effectiveValue)}`
          : `https://rdap.org/domain/${encodeURIComponent(effectiveValue)}`;
      const { status, data } = await fetchProviderJson(targetUrl);
      if (status === 404 || !data || typeof data !== 'object') {
        return {
          providerId: meta.id,
          providerName: meta.name,
          requiresKey: false,
          status: 'not_found',
          riskLevel: 'unknown',
          summary: 'No RDAP registration record found.',
          details: {},
          discoveredEntities: [],
        };
      }
      const d = data as {
        handle?: string;
        name?: string;
        country?: string;
        startAddress?: string;
        endAddress?: string;
        ldhName?: string;
        status?: string[];
        events?: { eventAction?: string; eventDate?: string }[];
        entities?: { roles?: string[]; vcardArray?: unknown[] }[];
      };
      const regEvent = (d.events ?? []).find((ev) => ev.eventAction === 'registration')?.eventDate?.slice(0, 10) || '';
      const expEvent = (d.events ?? []).find((ev) => ev.eventAction === 'expiration')?.eventDate?.slice(0, 10) || '';
      const registrarEnt = (d.entities ?? []).find((ent) => ent.roles?.includes('registrar'));
      let registrarName = '';
      if (Array.isArray(registrarEnt?.vcardArray?.[1])) {
        const fnField = (registrarEnt!.vcardArray![1] as unknown[][]).find((row) => row[0] === 'fn');
        if (fnField && typeof fnField[3] === 'string') registrarName = fnField[3];
      }
      return {
        providerId: meta.id,
        providerName: meta.name,
        requiresKey: false,
        status: 'ok',
        riskLevel: 'clean',
        summary:
          effectiveType === 'ipv4'
            ? `Network ${d.name || d.handle || 'Allocated'} (${d.country || 'Registry'})`
            : `Domain registered${registrarName ? ` via ${registrarName}` : ''}${regEvent ? ` on ${regEvent}` : ''}.`,
        details: {
          handle: String(d.handle || d.ldhName || '—').slice(0, 80),
          networkOrName: String(d.name || d.ldhName || '—').slice(0, 80),
          ...(d.country ? { country: d.country } : {}),
          ...(d.startAddress && d.endAddress ? { range: `${d.startAddress} - ${d.endAddress}` } : {}),
          ...(registrarName ? { registrar: registrarName.slice(0, 80) } : {}),
          ...(regEvent ? { registered: regEvent } : {}),
          ...(expEvent ? { expires: expEvent } : {}),
          ...(Array.isArray(d.status) && d.status.length > 0 ? { status: d.status.slice(0, 3).join(', ') } : {}),
        },
        discoveredEntities: [],
      };
    }

    if (meta.id === 'crtsh' && effectiveType === 'domain') {
      const { status, data } = await fetchProviderJson(
        `https://crt.sh/?q=${encodeURIComponent(`%.${effectiveValue}`)}&output=json`
      );
      if (status !== 200 || !Array.isArray(data)) {
        return {
          providerId: meta.id,
          providerName: meta.name,
          requiresKey: false,
          status: status === 404 ? 'not_found' : 'error',
          riskLevel: 'unknown',
          summary: `crt.sh query returned HTTP ${status}.`,
          details: {},
          discoveredEntities: [],
        };
      }
      const uniqueSubs = new Set<string>();
      for (const row of data.slice(0, 120)) {
        const nameVal = String((row as { name_value?: unknown }).name_value ?? '');
        for (const line of nameVal.split(/\s+/)) {
          const clean = line.trim().toLowerCase().replace(/^\*\./, '');
          if (clean && clean !== effectiveValue && !isBlockedDomain(clean)) {
            uniqueSubs.add(clean);
            if (uniqueSubs.size >= 10) break;
          }
        }
        if (uniqueSubs.size >= 10) break;
      }
      [...uniqueSubs].slice(0, 8).forEach((sub) => addDiscovered(discovered, 'domain', sub, 'CERT_SUBDOMAIN'));
      return {
        providerId: meta.id,
        providerName: meta.name,
        requiresKey: false,
        status: data.length > 0 ? 'ok' : 'not_found',
        riskLevel: 'clean',
        summary: `Observed ${data.length} certificate record(s) and ${uniqueSubs.size} unique subdomain(s).`,
        details: {
          certificateRecords: data.length,
          discoveredSubdomains: [...uniqueSubs].slice(0, 6).join(', ') || 'None',
        },
        discoveredEntities: discovered,
        referenceUrl: `https://crt.sh/?q=${encodeURIComponent(effectiveValue)}`,
      };
    }

    if (meta.id === 'virustotal') {
      let vtEndpoint = '';
      let vtGuiUrl = '';
      if (effectiveType === 'ipv4') {
        vtEndpoint = `https://www.virustotal.com/api/v3/ip_addresses/${encodeURIComponent(effectiveValue)}`;
        vtGuiUrl = `https://www.virustotal.com/gui/ip-address/${encodeURIComponent(effectiveValue)}`;
      } else if (effectiveType === 'domain') {
        vtEndpoint = `https://www.virustotal.com/api/v3/domains/${encodeURIComponent(effectiveValue)}`;
        vtGuiUrl = `https://www.virustotal.com/gui/domain/${encodeURIComponent(effectiveValue)}`;
      } else if (effectiveType === 'sha256') {
        vtEndpoint = `https://www.virustotal.com/api/v3/files/${encodeURIComponent(effectiveValue)}`;
        vtGuiUrl = `https://www.virustotal.com/gui/file/${encodeURIComponent(effectiveValue)}`;
      } else if (effectiveType === 'url') {
        const urlId = Buffer.from(effectiveValue).toString('base64url');
        vtEndpoint = `https://www.virustotal.com/api/v3/urls/${urlId}`;
        vtGuiUrl = `https://www.virustotal.com/gui/url/${urlId}`;
      }
      const { status, data } = await fetchProviderJson(vtEndpoint, { 'x-apikey': secretKey });
      if (status === 404) {
        return {
          providerId: meta.id,
          providerName: meta.name,
          requiresKey: true,
          status: 'not_found',
          riskLevel: 'unknown',
          summary: 'Indicator not present in VirusTotal database.',
          details: {},
          discoveredEntities: [],
          referenceUrl: vtGuiUrl,
        };
      }
      if (status < 200 || status >= 300 || !data || typeof data !== 'object') {
        const errMsg = (data as { error?: { message?: string } } | null)?.error?.message || `HTTP ${status}`;
        return {
          providerId: meta.id,
          providerName: meta.name,
          requiresKey: true,
          status: 'error',
          riskLevel: 'unknown',
          summary: `VirusTotal lookup failed: ${errMsg}`,
          details: {},
          discoveredEntities: [],
        };
      }
      const attrs = ((data as { data?: { attributes?: Record<string, unknown> } }).data?.attributes ?? {}) as {
        last_analysis_stats?: { malicious?: number; suspicious?: number; harmless?: number; undetected?: number };
        reputation?: number;
        as_owner?: string;
        asn?: number;
        country?: string;
        registrar?: string;
        last_dns_records?: { type?: string; value?: string }[];
      };
      const stats = attrs.last_analysis_stats ?? {};
      const mal = Number(stats.malicious ?? 0);
      const susp = Number(stats.suspicious ?? 0);
      const harmless = Number(stats.harmless ?? 0);
      const riskLevel: OsintRiskLevel = mal >= 3 ? 'high' : mal >= 1 || susp >= 2 ? 'medium' : susp >= 1 ? 'low' : 'clean';
      if (Array.isArray(attrs.last_dns_records)) {
        for (const rec of attrs.last_dns_records.slice(0, 6)) {
          if (rec.type === 'A' && rec.value) addDiscovered(discovered, 'ipv4', rec.value, 'VT_DNS_A');
        }
      }
      return {
        providerId: meta.id,
        providerName: meta.name,
        requiresKey: true,
        status: 'ok',
        riskLevel,
        summary: `${mal} malicious, ${susp} suspicious, ${harmless} harmless vendor verdicts.`,
        details: {
          malicious: mal,
          suspicious: susp,
          harmless,
          reputation: Number(attrs.reputation ?? 0),
          ...(attrs.as_owner ? { asOwner: String(attrs.as_owner).slice(0, 80) } : {}),
          ...(attrs.asn ? { asn: Number(attrs.asn) } : {}),
          ...(attrs.country ? { country: String(attrs.country) } : {}),
          ...(attrs.registrar ? { registrar: String(attrs.registrar).slice(0, 80) } : {}),
        },
        discoveredEntities: discovered,
        referenceUrl: vtGuiUrl,
      };
    }

    if (meta.id === 'shodan') {
      if (effectiveType === 'ipv4') {
        const { status, data } = await fetchProviderJson(
          `https://api.shodan.io/shodan/host/${encodeURIComponent(effectiveValue)}?key=${encodeURIComponent(secretKey)}`
        );
        if (status === 404) {
          return {
            providerId: meta.id,
            providerName: meta.name,
            requiresKey: true,
            status: 'not_found',
            riskLevel: 'unknown',
            summary: 'No open services indexed in Shodan for this IP.',
            details: {},
            discoveredEntities: [],
            referenceUrl: `https://www.shodan.io/host/${encodeURIComponent(effectiveValue)}`,
          };
        }
        if (status < 200 || status >= 300 || !data || typeof data !== 'object') {
          const msg = (data as { error?: string } | null)?.error || `HTTP ${status}`;
          return {
            providerId: meta.id,
            providerName: meta.name,
            requiresKey: true,
            status: 'error',
            riskLevel: 'unknown',
            summary: `Shodan lookup failed: ${msg}`,
            details: {},
            discoveredEntities: [],
          };
        }
        const d = data as {
          ports?: number[];
          org?: string;
          isp?: string;
          asn?: string;
          os?: string;
          country_name?: string;
          city?: string;
          hostnames?: string[];
          domains?: string[];
          vulns?: string[] | Record<string, unknown>;
        };
        const ports = Array.isArray(d.ports) ? d.ports : [];
        const vulnCount = Array.isArray(d.vulns)
          ? d.vulns.length
          : d.vulns && typeof d.vulns === 'object'
          ? Object.keys(d.vulns).length
          : 0;
        (d.hostnames ?? []).slice(0, 5).forEach((h) => addDiscovered(discovered, 'domain', h, 'SHODAN_HOST'));
        (d.domains ?? []).slice(0, 5).forEach((dom) => addDiscovered(discovered, 'domain', dom, 'SHODAN_DOMAIN'));
        const riskLevel: OsintRiskLevel = vulnCount >= 3 ? 'high' : vulnCount >= 1 ? 'medium' : ports.length > 8 ? 'low' : 'clean';
        return {
          providerId: meta.id,
          providerName: meta.name,
          requiresKey: true,
          status: 'ok',
          riskLevel,
          summary: `${ports.length} open port(s)${d.org ? ` · ${d.org}` : ''}${vulnCount > 0 ? ` · ${vulnCount} CVE(s)` : ''}.`,
          details: {
            openPorts: ports.slice(0, 15).join(', ') || 'None',
            org: String(d.org || d.isp || '—').slice(0, 80),
            asn: String(d.asn || '—'),
            location: [d.city, d.country_name].filter(Boolean).join(', ') || '—',
            ...(d.os ? { os: String(d.os) } : {}),
            vulnerabilities: vulnCount,
          },
          discoveredEntities: discovered,
          referenceUrl: `https://www.shodan.io/host/${encodeURIComponent(effectiveValue)}`,
        };
      } else if (effectiveType === 'domain') {
        const { status, data } = await fetchProviderJson(
          `https://api.shodan.io/dns/domain/${encodeURIComponent(effectiveValue)}?key=${encodeURIComponent(secretKey)}`
        );
        if (status < 200 || status >= 300 || !data || typeof data !== 'object') {
          const msg = (data as { error?: string } | null)?.error || `HTTP ${status}`;
          return {
            providerId: meta.id,
            providerName: meta.name,
            requiresKey: true,
            status: status === 404 ? 'not_found' : 'error',
            riskLevel: 'unknown',
            summary: status === 404 ? 'No Shodan DNS records found.' : `Shodan DNS failed: ${msg}`,
            details: {},
            discoveredEntities: [],
          };
        }
        const d = data as {
          subdomains?: string[];
          data?: { type?: string; subdomain?: string; value?: string }[];
        };
        const subs = Array.isArray(d.subdomains) ? d.subdomains : [];
        for (const rec of (d.data ?? []).slice(0, 12)) {
          if (rec.type === 'A' && rec.value) addDiscovered(discovered, 'ipv4', rec.value, 'SHODAN_DNS_A');
          if (rec.subdomain) addDiscovered(discovered, 'domain', `${rec.subdomain}.${effectiveValue}`, 'SHODAN_SUBDOMAIN');
        }
        return {
          providerId: meta.id,
          providerName: meta.name,
          requiresKey: true,
          status: 'ok',
          riskLevel: 'clean',
          summary: `Indexed ${subs.length} subdomain(s) and ${(d.data ?? []).length} DNS entries.`,
          details: {
            subdomainCount: subs.length,
            dnsEntries: (d.data ?? []).length,
            sampleSubdomains: subs.slice(0, 6).join(', ') || 'None',
          },
          discoveredEntities: discovered,
          referenceUrl: `https://www.shodan.io/domain/${encodeURIComponent(effectiveValue)}`,
        };
      }
    }

    if (meta.id === 'abuseipdb' && effectiveType === 'ipv4') {
      const { status, data } = await fetchProviderJson(
        `https://api.abuseipdb.com/api/v2/check?ipAddress=${encodeURIComponent(effectiveValue)}&maxAgeInDays=90`,
        { Key: secretKey }
      );
      if (status < 200 || status >= 300 || !data || typeof data !== 'object') {
        const msg = (data as { errors?: { detail?: string }[] } | null)?.errors?.[0]?.detail || `HTTP ${status}`;
        return {
          providerId: meta.id,
          providerName: meta.name,
          requiresKey: true,
          status: 'error',
          riskLevel: 'unknown',
          summary: `AbuseIPDB lookup failed: ${msg}`,
          details: {},
          discoveredEntities: [],
        };
      }
      const d = ((data as { data?: Record<string, unknown> }).data ?? {}) as {
        abuseConfidenceScore?: number;
        totalReports?: number;
        numDistinctUsers?: number;
        isp?: string;
        domain?: string;
        usageType?: string;
        countryCode?: string;
        isTor?: boolean;
      };
      const score = Number(d.abuseConfidenceScore ?? 0);
      const reports = Number(d.totalReports ?? 0);
      if (d.domain) addDiscovered(discovered, 'domain', d.domain, 'ABUSEIPDB_DOMAIN');
      const riskLevel: OsintRiskLevel = score >= 70 ? 'high' : score >= 25 ? 'medium' : score > 0 || reports > 0 ? 'low' : 'clean';
      return {
        providerId: meta.id,
        providerName: meta.name,
        requiresKey: true,
        status: 'ok',
        riskLevel,
        summary: `Abuse confidence ${score}% across ${reports} report(s)${d.isTor ? ' (Tor Exit Node)' : ''}.`,
        details: {
          abuseScorePct: score,
          totalReports: reports,
          distinctReporters: Number(d.numDistinctUsers ?? 0),
          isp: String(d.isp || '—').slice(0, 80),
          usageType: String(d.usageType || '—').slice(0, 60),
          country: String(d.countryCode || '—'),
          isTor: Boolean(d.isTor),
        },
        discoveredEntities: discovered,
        referenceUrl: `https://www.abuseipdb.com/check/${encodeURIComponent(effectiveValue)}`,
      };
    }

    if (meta.id === 'ipinfo' && effectiveType === 'ipv4') {
      const { status, data } = await fetchProviderJson(
        `https://ipinfo.io/${encodeURIComponent(effectiveValue)}/json`,
        { Authorization: `Bearer ${secretKey}` }
      );
      if (status < 200 || status >= 300 || !data || typeof data !== 'object') {
        return {
          providerId: meta.id,
          providerName: meta.name,
          requiresKey: true,
          status: 'error',
          riskLevel: 'unknown',
          summary: `IPinfo lookup failed (HTTP ${status}).`,
          details: {},
          discoveredEntities: [],
        };
      }
      const d = data as {
        hostname?: string;
        city?: string;
        region?: string;
        country?: string;
        loc?: string;
        org?: string;
        timezone?: string;
      };
      if (d.hostname) addDiscovered(discovered, 'domain', d.hostname, 'PTR_HOSTNAME');
      return {
        providerId: meta.id,
        providerName: meta.name,
        requiresKey: true,
        status: 'ok',
        riskLevel: 'clean',
        summary: `${[d.city, d.region, d.country].filter(Boolean).join(', ') || 'Located'}${d.org ? ` · ${d.org}` : ''}`,
        details: {
          org: String(d.org || '—').slice(0, 90),
          location: [d.city, d.region, d.country].filter(Boolean).join(', ') || '—',
          coordinates: String(d.loc || '—'),
          hostname: String(d.hostname || '—').slice(0, 90),
          timezone: String(d.timezone || '—'),
        },
        discoveredEntities: discovered,
        referenceUrl: `https://ipinfo.io/${encodeURIComponent(effectiveValue)}`,
      };
    }

    if (meta.id === 'otx') {
      const sectionType =
        effectiveType === 'ipv4' ? 'IPv4' : effectiveType === 'domain' ? 'domain' : 'file';
      const { status, data } = await fetchProviderJson(
        `https://otx.alienvault.com/api/v1/indicators/${sectionType}/${encodeURIComponent(effectiveValue)}/general`,
        { 'X-OTX-API-KEY': secretKey }
      );
      if (status === 404) {
        return {
          providerId: meta.id,
          providerName: meta.name,
          requiresKey: true,
          status: 'not_found',
          riskLevel: 'unknown',
          summary: 'No AlienVault OTX threat pulses found.',
          details: {},
          discoveredEntities: [],
        };
      }
      if (status < 200 || status >= 300 || !data || typeof data !== 'object') {
        return {
          providerId: meta.id,
          providerName: meta.name,
          requiresKey: true,
          status: 'error',
          riskLevel: 'unknown',
          summary: `AlienVault OTX lookup failed (HTTP ${status}).`,
          details: {},
          discoveredEntities: [],
        };
      }
      const d = data as {
        pulse_info?: { count?: number; pulses?: { name?: string }[] };
        country_name?: string;
        asn?: string;
        reputation?: number;
      };
      const pulseCount = Number(d.pulse_info?.count ?? 0);
      const pulseTitles = (d.pulse_info?.pulses ?? [])
        .slice(0, 3)
        .map((p) => String(p.name || '').trim())
        .filter(Boolean);
      const riskLevel: OsintRiskLevel = pulseCount >= 5 ? 'high' : pulseCount >= 1 ? 'medium' : 'clean';
      return {
        providerId: meta.id,
        providerName: meta.name,
        requiresKey: true,
        status: 'ok',
        riskLevel,
        summary:
          pulseCount > 0
            ? `Referenced in ${pulseCount} threat pulse(s)${pulseTitles[0] ? `: ${pulseTitles[0]}` : ''}.`
            : '0 threat pulses associated with this indicator.',
        details: {
          pulseCount,
          topPulses: pulseTitles.join(' | ') || 'None',
          ...(d.asn ? { asn: String(d.asn) } : {}),
          ...(d.country_name ? { country: String(d.country_name) } : {}),
        },
        discoveredEntities: [],
        referenceUrl: `https://otx.alienvault.com/indicator/${sectionType === 'IPv4' ? 'ip' : sectionType}/${encodeURIComponent(effectiveValue)}`,
      };
    }

    if (meta.id === 'urlscan') {
      const q =
        effectiveType === 'ipv4'
          ? `ip:${effectiveValue}`
          : effectiveType === 'domain'
          ? `domain:${effectiveValue}`
          : `page.url:"${effectiveValue.replace(/"/g, '')}"`;
      const { status, data } = await fetchProviderJson(
        `https://urlscan.io/api/v1/search/?q=${encodeURIComponent(q)}&size=5`,
        { 'API-Key': secretKey }
      );
      if (status < 200 || status >= 300 || !data || typeof data !== 'object') {
        return {
          providerId: meta.id,
          providerName: meta.name,
          requiresKey: true,
          status: 'error',
          riskLevel: 'unknown',
          summary: `urlscan.io query failed (HTTP ${status}).`,
          details: {},
          discoveredEntities: [],
        };
      }
      const results = Array.isArray((data as { results?: unknown[] }).results)
        ? ((data as { results: unknown[] }).results as {
            _id?: string;
            page?: { ip?: string; domain?: string; server?: string; country?: string };
            verdicts?: { overall?: { malicious?: boolean; score?: number } };
          }[])
        : [];
      if (results.length === 0) {
        return {
          providerId: meta.id,
          providerName: meta.name,
          requiresKey: true,
          status: 'not_found',
          riskLevel: 'unknown',
          summary: 'No prior scans found in urlscan.io.',
          details: {},
          discoveredEntities: [],
        };
      }
      const malCount = results.filter((r) => r.verdicts?.overall?.malicious).length;
      for (const r of results.slice(0, 5)) {
        if (r.page?.ip) addDiscovered(discovered, 'ipv4', r.page.ip, 'URLSCAN_IP');
        if (r.page?.domain && r.page.domain !== effectiveValue) {
          addDiscovered(discovered, 'domain', r.page.domain, 'URLSCAN_DOMAIN');
        }
      }
      const latest = results[0];
      return {
        providerId: meta.id,
        providerName: meta.name,
        requiresKey: true,
        status: 'ok',
        riskLevel: malCount > 0 ? 'high' : 'clean',
        summary: `Found ${results.length} recent scan(s); ${malCount} flagged malicious.`,
        details: {
          recentScans: results.length,
          maliciousVerdicts: malCount,
          latestServer: String(latest.page?.server || '—'),
          latestCountry: String(latest.page?.country || '—'),
        },
        discoveredEntities: discovered,
        referenceUrl: latest._id ? `https://urlscan.io/result/${encodeURIComponent(latest._id)}/` : 'https://urlscan.io/',
      };
    }

    if (meta.id === 'hunter') {
      if (effectiveType === 'domain') {
        const { status, data } = await fetchProviderJson(
          `https://api.hunter.io/v2/domain-search?domain=${encodeURIComponent(effectiveValue)}&limit=5&api_key=${encodeURIComponent(secretKey)}`
        );
        if (status < 200 || status >= 300 || !data || typeof data !== 'object') {
          const msg = (data as { errors?: { details?: string }[] } | null)?.errors?.[0]?.details || `HTTP ${status}`;
          return {
            providerId: meta.id,
            providerName: meta.name,
            requiresKey: true,
            status: 'error',
            riskLevel: 'unknown',
            summary: `Hunter.io lookup failed: ${msg}`,
            details: {},
            discoveredEntities: [],
          };
        }
        const d = ((data as { data?: Record<string, unknown> }).data ?? {}) as {
          organization?: string;
          pattern?: string;
          emails?: { value?: string; type?: string; position?: string }[];
        };
        const emails = Array.isArray(d.emails) ? d.emails : [];
        emails.slice(0, 5).forEach((em) => {
          if (em.value) addDiscovered(discovered, 'email', em.value, 'HUNTER_CONTACT');
        });
        return {
          providerId: meta.id,
          providerName: meta.name,
          requiresKey: true,
          status: 'ok',
          riskLevel: 'clean',
          summary: `${d.organization || effectiveValue}: ${emails.length} public email(s) discovered${d.pattern ? ` (pattern ${d.pattern})` : ''}.`,
          details: {
            organization: String(d.organization || '—').slice(0, 80),
            emailPattern: String(d.pattern || '—'),
            emailsReturned: emails.length,
            sampleEmails: emails.map((e) => e.value).filter(Boolean).slice(0, 3).join(', ') || 'None',
          },
          discoveredEntities: discovered,
        };
      } else if (effectiveType === 'email') {
        const { status, data } = await fetchProviderJson(
          `https://api.hunter.io/v2/email-verifier?email=${encodeURIComponent(effectiveValue)}&api_key=${encodeURIComponent(secretKey)}`
        );
        if (status < 200 || status >= 300 || !data || typeof data !== 'object') {
          const msg = (data as { errors?: { details?: string }[] } | null)?.errors?.[0]?.details || `HTTP ${status}`;
          return {
            providerId: meta.id,
            providerName: meta.name,
            requiresKey: true,
            status: 'error',
            riskLevel: 'unknown',
            summary: `Hunter verifier failed: ${msg}`,
            details: {},
            discoveredEntities: [],
          };
        }
        const d = ((data as { data?: Record<string, unknown> }).data ?? {}) as {
          status?: string;
          score?: number;
          mx_records?: boolean;
          smtp_check?: boolean;
          disposable?: boolean;
          webmail?: boolean;
        };
        const emailDomain = effectiveValue.split('@')[1];
        if (emailDomain) addDiscovered(discovered, 'domain', emailDomain, 'EMAIL_DOMAIN');
        return {
          providerId: meta.id,
          providerName: meta.name,
          requiresKey: true,
          status: 'ok',
          riskLevel: d.disposable ? 'medium' : 'clean',
          summary: `Deliverability: ${String(d.status || 'unknown')} (score ${Number(d.score ?? 0)}/100)${d.disposable ? ' · Disposable' : ''}.`,
          details: {
            status: String(d.status || 'unknown'),
            score: Number(d.score ?? 0),
            mxRecords: Boolean(d.mx_records),
            smtpCheck: Boolean(d.smtp_check),
            disposable: Boolean(d.disposable),
            webmail: Boolean(d.webmail),
          },
          discoveredEntities: discovered,
        };
      }
    }

    if (meta.id === 'cloudflare_doh' && effectiveType === 'domain') {
      const hdrs = { Accept: 'application/dns-json' };
      const [aRes, aaaaRes, txtRes, dmarcRes] = await Promise.all([
        fetchProviderJson(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(effectiveValue)}&type=A`, hdrs),
        fetchProviderJson(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(effectiveValue)}&type=AAAA`, hdrs),
        fetchProviderJson(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(effectiveValue)}&type=TXT`, hdrs),
        fetchProviderJson(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(`_dmarc.${effectiveValue}`)}&type=TXT`, hdrs),
      ]);
      const getAns = (d: unknown, t: number) =>
        ((d as { Answer?: { type?: number; data?: string }[] } | null)?.Answer ?? [])
          .filter((r) => r.type === t && typeof r.data === 'string')
          .map((r) => r.data!.replace(/^"|"$/g, '').trim());
      const aRecs = getAns(aRes.data, 1);
      const aaaaRecs = getAns(aaaaRes.data, 28);
      const txtRecs = getAns(txtRes.data, 16);
      const dmarcRecs = getAns(dmarcRes.data, 16).filter((t) => t.toLowerCase().includes('v=dmarc1'));
      const spfRec = txtRecs.find((t) => t.toLowerCase().includes('v=spf1')) || '';
      aRecs.slice(0, 6).forEach((ip) => addDiscovered(discovered, 'ipv4', ip, 'CF_DNS_A'));
      return {
        providerId: meta.id,
        providerName: meta.name,
        requiresKey: false,
        status: aRecs.length + aaaaRecs.length + txtRecs.length + dmarcRecs.length > 0 ? 'ok' : 'not_found',
        riskLevel: 'clean',
        summary: `${aRecs.length} A, ${aaaaRecs.length} AAAA · SPF: ${spfRec ? 'Present' : 'Missing'} · DMARC: ${dmarcRecs.length > 0 ? 'Present' : 'Missing'}.`,
        details: {
          aRecords: aRecs.slice(0, 5).join(', ') || 'None',
          aaaaRecords: aaaaRecs.slice(0, 3).join(', ') || 'None',
          hasSPF: Boolean(spfRec),
          hasDMARC: dmarcRecs.length > 0,
          dmarcPolicy: dmarcRecs[0]?.slice(0, 120) || 'None',
        },
        discoveredEntities: discovered,
      };
    }

    if (meta.id === 'cloudflare_security' && effectiveType === 'domain') {
      const hdrs = { Accept: 'application/dns-json' };
      const [stdRes, secRes] = await Promise.all([
        fetchProviderJson(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(effectiveValue)}&type=A`, hdrs),
        fetchProviderJson(`https://security.cloudflare-dns.com/dns-query?name=${encodeURIComponent(effectiveValue)}&type=A`, hdrs),
      ]);
      const stdAns = ((stdRes.data as { Answer?: { data?: string }[] } | null)?.Answer ?? []).map((a) => String(a.data || ''));
      const secAns = ((secRes.data as { Answer?: { data?: string }[] } | null)?.Answer ?? []).map((a) => String(a.data || ''));
      const secStatus = Number((secRes.data as { Status?: number } | null)?.Status ?? -1);
      const secComments = JSON.stringify((secRes.data as { Comment?: unknown } | null)?.Comment ?? '').toLowerCase();
      const blocked =
        secComments.includes('blocked') ||
        secAns.includes('0.0.0.0') ||
        (stdAns.length > 0 && (secAns.length === 0 || secStatus === 3));
      return {
        providerId: meta.id,
        providerName: meta.name,
        requiresKey: false,
        status: 'ok',
        riskLevel: blocked ? 'high' : 'clean',
        summary: blocked
          ? 'Blocked by Cloudflare 1.1.1.2 Malware Security Resolver.'
          : 'Allowed by Cloudflare 1.1.1.2 Malware Security Resolver.',
        details: {
          standardAnswers: stdAns.slice(0, 4).join(', ') || 'None',
          securityAnswers: secAns.slice(0, 4).join(', ') || 'None',
          malwareBlocked: blocked,
        },
        discoveredEntities: [],
      };
    }

    if (meta.id === 'networkcalc_dns' && effectiveType === 'domain') {
      const { status, data } = await fetchProviderJson(
        `https://networkcalc.com/api/dns/lookup/${encodeURIComponent(effectiveValue)}`
      );
      if (status < 200 || status >= 300 || !data || typeof data !== 'object') {
        return {
          providerId: meta.id,
          providerName: meta.name,
          requiresKey: false,
          status: status === 404 ? 'not_found' : 'error',
          riskLevel: 'unknown',
          summary: `NetworkCalc DNS returned HTTP ${status}.`,
          details: {},
          discoveredEntities: [],
        };
      }
      const recs = ((data as { records?: Record<string, unknown[]> }).records ?? {}) as {
        A?: { address?: string }[];
        MX?: { exchange?: string }[];
        NS?: { nameserver?: string }[];
        TXT?: string[];
      };
      const aList = (recs.A ?? []).map((r) => r.address).filter(Boolean) as string[];
      const mxList = (recs.MX ?? []).map((r) => r.exchange).filter(Boolean) as string[];
      const nsList = (recs.NS ?? []).map((r) => r.nameserver).filter(Boolean) as string[];
      aList.slice(0, 5).forEach((ip) => addDiscovered(discovered, 'ipv4', ip, 'NC_DNS_A'));
      mxList.slice(0, 4).forEach((m) => addDiscovered(discovered, 'domain', m, 'NC_DNS_MX'));
      nsList.slice(0, 4).forEach((n) => addDiscovered(discovered, 'domain', n, 'NC_DNS_NS'));
      return {
        providerId: meta.id,
        providerName: meta.name,
        requiresKey: false,
        status: aList.length + mxList.length + nsList.length > 0 ? 'ok' : 'not_found',
        riskLevel: 'clean',
        summary: `${aList.length} A, ${mxList.length} MX, ${nsList.length} NS, ${(recs.TXT ?? []).length} TXT records.`,
        details: {
          aRecords: aList.slice(0, 4).join(', ') || 'None',
          mxRecords: mxList.slice(0, 4).join(', ') || 'None',
          nsRecords: nsList.slice(0, 4).join(', ') || 'None',
        },
        discoveredEntities: discovered,
      };
    }

    if (meta.id === 'certspotter' && effectiveType === 'domain') {
      const { status, data } = await fetchProviderJson(
        `https://api.certspotter.com/v1/issuances?domain=${encodeURIComponent(effectiveValue)}&include_subdomains=true&expand=dns_names`
      );
      if (status < 200 || status >= 300 || !Array.isArray(data)) {
        return {
          providerId: meta.id,
          providerName: meta.name,
          requiresKey: false,
          status: status === 404 ? 'not_found' : 'error',
          riskLevel: 'unknown',
          summary: `CertSpotter returned HTTP ${status}.`,
          details: {},
          discoveredEntities: [],
        };
      }
      const subs = new Set<string>();
      for (const cert of data.slice(0, 40)) {
        const names = (cert as { dns_names?: unknown[] }).dns_names ?? [];
        for (const n of names) {
          const clean = String(n).trim().toLowerCase().replace(/^\*\./, '');
          if (clean && clean !== effectiveValue && !isBlockedDomain(clean)) {
            subs.add(clean);
            if (subs.size >= 10) break;
          }
        }
        if (subs.size >= 10) break;
      }
      [...subs].slice(0, 8).forEach((s) => addDiscovered(discovered, 'domain', s, 'CT_DNS_NAME'));
      return {
        providerId: meta.id,
        providerName: meta.name,
        requiresKey: false,
        status: data.length > 0 ? 'ok' : 'not_found',
        riskLevel: 'clean',
        summary: `Observed ${data.length} certificate issuance(s) & ${subs.size} unique DNS name(s).`,
        details: {
          issuances: data.length,
          sampleNames: [...subs].slice(0, 6).join(', ') || 'None',
        },
        discoveredEntities: discovered,
        referenceUrl: `https://sslmate.com/certspotter/`,
      };
    }

    if (meta.id === 'wayback_avail' && (effectiveType === 'domain' || effectiveType === 'url')) {
      const { status, data } = await fetchProviderJson(
        `https://archive.org/wayback/available?url=${encodeURIComponent(effectiveValue)}`
      );
      if (status < 200 || status >= 300 || !data || typeof data !== 'object') {
        return {
          providerId: meta.id,
          providerName: meta.name,
          requiresKey: false,
          status: 'error',
          riskLevel: 'unknown',
          summary: `Wayback lookup returned HTTP ${status}.`,
          details: {},
          discoveredEntities: [],
        };
      }
      const closest = (data as { archived_snapshots?: { closest?: { available?: boolean; url?: string; timestamp?: string; status?: string } } }).archived_snapshots?.closest;
      if (!closest?.available) {
        return {
          providerId: meta.id,
          providerName: meta.name,
          requiresKey: false,
          status: 'not_found',
          riskLevel: 'unknown',
          summary: 'No archived snapshot found in Wayback Machine.',
          details: {},
          discoveredEntities: [],
        };
      }
      const ts = String(closest.timestamp || '');
      const formattedTs = ts.length >= 8 ? `${ts.slice(0, 4)}-${ts.slice(4, 6)}-${ts.slice(6, 8)}` : ts;
      const safeSnapUrl = String(closest.url || '').replace(/^http:\/\//i, 'https://');
      return {
        providerId: meta.id,
        providerName: meta.name,
        requiresKey: false,
        status: 'ok',
        riskLevel: 'clean',
        summary: `Latest snapshot captured ${formattedTs || 'unknown'} (HTTP ${closest.status || '200'}).`,
        details: {
          latestCapture: formattedTs || '—',
          httpStatus: String(closest.status || '200'),
        },
        discoveredEntities: [],
        referenceUrl: safeSnapUrl.startsWith('https://') ? safeSnapUrl : undefined,
      };
    }

    if (meta.id === 'wayback_cdx' && (effectiveType === 'domain' || effectiveType === 'url')) {
      const { status, data } = await fetchProviderJson(
        `https://web.archive.org/cdx/search/cdx?url=${encodeURIComponent(effectiveValue)}&output=json&limit=8`
      );
      if (status < 200 || status >= 300 || !Array.isArray(data)) {
        return {
          providerId: meta.id,
          providerName: meta.name,
          requiresKey: false,
          status: status === 404 ? 'not_found' : 'error',
          riskLevel: 'unknown',
          summary: `Wayback CDX returned HTTP ${status}.`,
          details: {},
          discoveredEntities: [],
        };
      }
      const rows = data.slice(1) as string[][];
      if (rows.length === 0) {
        return {
          providerId: meta.id,
          providerName: meta.name,
          requiresKey: false,
          status: 'not_found',
          riskLevel: 'unknown',
          summary: 'No CDX crawl history rows found.',
          details: {},
          discoveredEntities: [],
        };
      }
      const firstTs = rows[0]?.[1]?.slice(0, 8) || '';
      const lastTs = rows[rows.length - 1]?.[1]?.slice(0, 8) || '';
      const statuses = [...new Set(rows.map((r) => r[4]).filter(Boolean))];
      return {
        providerId: meta.id,
        providerName: meta.name,
        requiresKey: false,
        status: 'ok',
        riskLevel: 'clean',
        summary: `${rows.length} recent crawl sample(s) spanning ${firstTs} to ${lastTs}.`,
        details: {
          sampleCount: rows.length,
          firstSampleDate: firstTs || '—',
          latestSampleDate: lastTs || '—',
          observedStatuses: statuses.join(', ') || '—',
        },
        discoveredEntities: [],
        referenceUrl: `https://web.archive.org/web/*/${encodeURIComponent(effectiveValue)}`,
      };
    }

    if (meta.id === 'hackertarget_headers' && (effectiveType === 'domain' || effectiveType === 'url')) {
      const target = effectiveType === 'url' ? effectiveValue : `https://${effectiveValue}`;
      const { status, text } = await fetchProviderText(
        `https://api.hackertarget.com/httpheaders/?q=${encodeURIComponent(target)}`
      );
      if (status < 200 || status >= 300 || !text || text.toLowerCase().includes('api count exceeded')) {
        return {
          providerId: meta.id,
          providerName: meta.name,
          requiresKey: false,
          status: 'error',
          riskLevel: 'unknown',
          summary: text.toLowerCase().includes('api count exceeded')
            ? 'HackerTarget daily free quota reached.'
            : `Header inspection failed (HTTP ${status}).`,
          details: {},
          discoveredEntities: [],
        };
      }
      const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const statusLine = lines[0] || 'Unknown';
      const pickHdr = (name: string) => {
        const hit = lines.find((l) => l.toLowerCase().startsWith(`${name.toLowerCase()}:`));
        return hit ? hit.slice(name.length + 1).trim().slice(0, 100) : '';
      };
      const serverHdr = pickHdr('server');
      const hsts = pickHdr('strict-transport-security');
      const csp = pickHdr('content-security-policy');
      const xfo = pickHdr('x-frame-options');
      return {
        providerId: meta.id,
        providerName: meta.name,
        requiresKey: false,
        status: 'ok',
        riskLevel: 'clean',
        summary: `${statusLine}${serverHdr ? ` · Server: ${serverHdr}` : ''}.`,
        details: {
          httpStatus: statusLine.slice(0, 60),
          server: serverHdr || 'Not disclosed',
          hsts: hsts ? 'Enabled' : 'Missing',
          csp: csp ? 'Present' : 'Missing',
          xFrameOptions: xfo || 'Missing',
        },
        discoveredEntities: [],
      };
    }

    if (meta.id === 'hackertarget_revip' && effectiveType === 'ipv4') {
      const { status, text } = await fetchProviderText(
        `https://api.hackertarget.com/reverseiplookup/?q=${encodeURIComponent(effectiveValue)}`
      );
      const lower = text.toLowerCase();
      if (lower.includes('no dns a records found') || lower.includes('no records found')) {
        return {
          providerId: meta.id,
          providerName: meta.name,
          requiresKey: false,
          status: 'not_found',
          riskLevel: 'unknown',
          summary: 'No co-hosted domains indexed on this IPv4.',
          details: {},
          discoveredEntities: [],
        };
      }
      if (status < 200 || status >= 300 || !text || lower.includes('api count exceeded') || lower.startsWith('error')) {
        return {
          providerId: meta.id,
          providerName: meta.name,
          requiresKey: false,
          status: 'error',
          riskLevel: 'unknown',
          summary: lower.includes('api count exceeded')
            ? 'HackerTarget daily free quota reached.'
            : 'Reverse IP lookup unavailable.',
          details: {},
          discoveredEntities: [],
        };
      }
      const hosts = text
        .split(/\r?\n/)
        .map((l) => l.trim().toLowerCase())
        .filter((h) => h && !isBlockedDomain(h));
      hosts.slice(0, 10).forEach((h) => addDiscovered(discovered, 'domain', h, 'CO_HOSTED_DOMAIN'));
      return {
        providerId: meta.id,
        providerName: meta.name,
        requiresKey: false,
        status: hosts.length > 0 ? 'ok' : 'not_found',
        riskLevel: 'clean',
        summary: `Discovered ${hosts.length} co-hosted domain(s) on ${effectiveValue}.`,
        details: {
          coHostedCount: hosts.length,
          sampleDomains: hosts.slice(0, 6).join(', ') || 'None',
        },
        discoveredEntities: discovered,
      };
    }

    if (meta.id === 'shodan_internetdb' && effectiveType === 'ipv4') {
      const { status, data } = await fetchProviderJson(
        `https://internetdb.shodan.io/${encodeURIComponent(effectiveValue)}`
      );
      if (status === 404) {
        return {
          providerId: meta.id,
          providerName: meta.name,
          requiresKey: false,
          status: 'not_found',
          riskLevel: 'unknown',
          summary: 'No open ports or services indexed in Shodan InternetDB.',
          details: {},
          discoveredEntities: [],
          referenceUrl: `https://www.shodan.io/host/${encodeURIComponent(effectiveValue)}`,
        };
      }
      if (status < 200 || status >= 300 || !data || typeof data !== 'object') {
        return {
          providerId: meta.id,
          providerName: meta.name,
          requiresKey: false,
          status: 'error',
          riskLevel: 'unknown',
          summary: `Shodan InternetDB returned HTTP ${status}.`,
          details: {},
          discoveredEntities: [],
        };
      }
      const d = data as {
        ports?: number[];
        hostnames?: string[];
        cpes?: string[];
        tags?: string[];
        vulns?: string[];
      };
      const ports = Array.isArray(d.ports) ? d.ports : [];
      const vulns = Array.isArray(d.vulns) ? d.vulns : [];
      const hostnames = Array.isArray(d.hostnames) ? d.hostnames : [];
      hostnames.slice(0, 6).forEach((h) => addDiscovered(discovered, 'domain', h, 'INTERNETDB_HOST'));
      const riskLevel: OsintRiskLevel = vulns.length >= 3 ? 'high' : vulns.length >= 1 ? 'medium' : ports.length > 8 ? 'low' : 'clean';
      return {
        providerId: meta.id,
        providerName: meta.name,
        requiresKey: false,
        status: 'ok',
        riskLevel,
        summary: `${ports.length} open port(s), ${vulns.length} CVE(s), ${hostnames.length} hostname(s).`,
        details: {
          openPorts: ports.slice(0, 15).join(', ') || 'None',
          cves: vulns.slice(0, 8).join(', ') || 'None',
          tags: (d.tags ?? []).slice(0, 6).join(', ') || 'None',
          cpes: (d.cpes ?? []).slice(0, 3).join(', ') || 'None',
        },
        discoveredEntities: discovered,
        referenceUrl: `https://www.shodan.io/host/${encodeURIComponent(effectiveValue)}`,
      };
    }

    if (meta.id === 'ripestat' && effectiveType === 'ipv4') {
      const { status, data } = await fetchProviderJson(
        `https://stat.ripe.net/data/network-info/data.json?resource=${encodeURIComponent(effectiveValue)}`
      );
      if (status < 200 || status >= 300 || !data || typeof data !== 'object') {
        return {
          providerId: meta.id,
          providerName: meta.name,
          requiresKey: false,
          status: 'error',
          riskLevel: 'unknown',
          summary: `RIPEstat returned HTTP ${status}.`,
          details: {},
          discoveredEntities: [],
        };
      }
      const d = ((data as { data?: { prefix?: string; asns?: string[] } }).data ?? {});
      if (d.prefix) addDiscovered(discovered, 'cidr', d.prefix, 'BGP_PREFIX');
      return {
        providerId: meta.id,
        providerName: meta.name,
        requiresKey: false,
        status: d.prefix ? 'ok' : 'not_found',
        riskLevel: 'clean',
        summary: d.prefix
          ? `Announced prefix ${d.prefix} · AS${(d.asns ?? []).join(', AS') || '—'}.`
          : 'No BGP routing announcement found.',
        details: {
          bgpPrefix: String(d.prefix || '—'),
          asns: (d.asns ?? []).map((a) => `AS${a}`).join(', ') || '—',
        },
        discoveredEntities: discovered,
        referenceUrl: `https://stat.ripe.net/${encodeURIComponent(effectiveValue)}`,
      };
    }

    if (meta.id === 'ipwhois' && effectiveType === 'ipv4') {
      const { status, data } = await fetchProviderJson(
        `https://ipwho.is/${encodeURIComponent(effectiveValue)}`
      );
      if (status < 200 || status >= 300 || !data || typeof data !== 'object') {
        return {
          providerId: meta.id,
          providerName: meta.name,
          requiresKey: false,
          status: 'error',
          riskLevel: 'unknown',
          summary: `ipwho.is returned HTTP ${status}.`,
          details: {},
          discoveredEntities: [],
        };
      }
      const d = data as {
        success?: boolean;
        city?: string;
        region?: string;
        country?: string;
        latitude?: number;
        longitude?: number;
        connection?: { asn?: number; org?: string; isp?: string; domain?: string };
      };
      if (d.success === false) {
        return {
          providerId: meta.id,
          providerName: meta.name,
          requiresKey: false,
          status: 'not_found',
          riskLevel: 'unknown',
          summary: 'ipwho.is returned no record for this IP.',
          details: {},
          discoveredEntities: [],
        };
      }
      if (d.connection?.domain) addDiscovered(discovered, 'domain', d.connection.domain, 'ISP_DOMAIN');
      return {
        providerId: meta.id,
        providerName: meta.name,
        requiresKey: false,
        status: 'ok',
        riskLevel: 'clean',
        summary: `${[d.city, d.region, d.country].filter(Boolean).join(', ') || 'Located'} · ${d.connection?.isp || d.connection?.org || 'ISP'}.`,
        details: {
          location: [d.city, d.region, d.country].filter(Boolean).join(', ') || '—',
          asn: d.connection?.asn ? `AS${d.connection.asn}` : '—',
          isp: String(d.connection?.isp || '—').slice(0, 80),
          org: String(d.connection?.org || '—').slice(0, 80),
          coords: d.latitude !== undefined && d.longitude !== undefined ? `${d.latitude}, ${d.longitude}` : '—',
        },
        discoveredEntities: discovered,
      };
    }

    if (meta.id === 'freeipapi' && effectiveType === 'ipv4') {
      const { status, data } = await fetchProviderJson(
        `https://freeipapi.com/api/json/${encodeURIComponent(effectiveValue)}`
      );
      if (status < 200 || status >= 300 || !data || typeof data !== 'object') {
        return {
          providerId: meta.id,
          providerName: meta.name,
          requiresKey: false,
          status: 'error',
          riskLevel: 'unknown',
          summary: `FreeIPAPI returned HTTP ${status}.`,
          details: {},
          discoveredEntities: [],
        };
      }
      const d = data as {
        countryName?: string;
        cityName?: string;
        regionName?: string;
        isProxy?: boolean;
        continent?: string;
      };
      return {
        providerId: meta.id,
        providerName: meta.name,
        requiresKey: false,
        status: 'ok',
        riskLevel: d.isProxy ? 'medium' : 'clean',
        summary: `${[d.cityName, d.regionName, d.countryName].filter(Boolean).join(', ') || 'Located'}${d.isProxy ? ' · Proxy/VPN Flagged' : ''}.`,
        details: {
          country: String(d.countryName || '—'),
          city: String(d.cityName || '—'),
          continent: String(d.continent || '—'),
          isProxy: Boolean(d.isProxy),
        },
        discoveredEntities: [],
      };
    }

    if (meta.id === 'sans_dshield' && effectiveType === 'ipv4') {
      const { status, data } = await fetchProviderJson(
        `https://isc.sans.edu/api/ip/${encodeURIComponent(effectiveValue)}?json`
      );
      if (status < 200 || status >= 300 || !data || typeof data !== 'object') {
        return {
          providerId: meta.id,
          providerName: meta.name,
          requiresKey: false,
          status: 'error',
          riskLevel: 'unknown',
          summary: `SANS DShield returned HTTP ${status}.`,
          details: {},
          discoveredEntities: [],
        };
      }
      const ipInfo = (data as { ip?: { count?: number | null; attacks?: number | null; asname?: string; as?: number; maxdate?: string } }).ip ?? {};
      const count = Number(ipInfo.count ?? 0);
      const attacks = Number(ipInfo.attacks ?? 0);
      const riskLevel: OsintRiskLevel = attacks >= 100 || count >= 100 ? 'high' : attacks > 0 || count > 0 ? 'medium' : 'clean';
      return {
        providerId: meta.id,
        providerName: meta.name,
        requiresKey: false,
        status: 'ok',
        riskLevel,
        summary: count > 0 || attacks > 0
          ? `${count} sensor report(s) targeting ${attacks} destination(s)${ipInfo.maxdate ? ` (last ${ipInfo.maxdate})` : ''}.`
          : '0 attack reports observed by SANS ISC sensors.',
        details: {
          sensorReports: count,
          targetsAttacked: attacks,
          asName: String(ipInfo.asname || '—').slice(0, 80),
          lastSeen: String(ipInfo.maxdate || 'None'),
        },
        discoveredEntities: [],
        referenceUrl: `https://isc.sans.edu/ipinfo.html?ip=${encodeURIComponent(effectiveValue)}`,
      };
    }

    if (meta.id === 'feodo_tracker' && effectiveType === 'ipv4') {
      const entries = await getFeodoBlocklist();
      const match = entries.find((e) => e.ip_address === effectiveValue);
      return {
        providerId: meta.id,
        providerName: meta.name,
        requiresKey: false,
        status: 'ok',
        riskLevel: match ? 'high' : 'clean',
        summary: match
          ? `ACTIVE BOTNET C2 MATCH: ${match.malware || 'Feodo'} (port ${match.port || '?'}, status ${match.status || 'online'}).`
          : `Not listed on Abuse.ch Feodo Tracker botnet C2 feed (${entries.length} active entries checked).`,
        details: match
          ? {
              malware: String(match.malware || 'Unknown'),
              c2Port: Number(match.port ?? 0),
              feedStatus: String(match.status || 'online'),
              firstSeen: String(match.first_seen || '—'),
              lastOnline: String(match.last_online || '—'),
            }
          : {
              listed: false,
              feedSize: entries.length,
            },
        discoveredEntities: [],
        referenceUrl: 'https://feodotracker.abuse.ch/browse/',
      };
    }

    if (meta.id === 'stopforumspam' && (effectiveType === 'ipv4' || effectiveType === 'domain' || effectiveType === 'email')) {
      const param = effectiveType === 'ipv4' ? 'ip' : effectiveType;
      const { status, data } = await fetchProviderJson(
        `https://api.stopforumspam.org/api?${param}=${encodeURIComponent(effectiveValue)}&json`
      );
      if (status < 200 || status >= 300 || !data || typeof data !== 'object') {
        return {
          providerId: meta.id,
          providerName: meta.name,
          requiresKey: false,
          status: 'error',
          riskLevel: 'unknown',
          summary: `StopForumSpam returned HTTP ${status}.`,
          details: {},
          discoveredEntities: [],
        };
      }
      const record = ((data as Record<string, unknown>)[param] ?? {}) as {
        appears?: number;
        frequency?: number;
        confidence?: number;
        lastseen?: string;
      };
      const appears = Boolean(record.appears);
      const freq = Number(record.frequency ?? 0);
      const conf = Number(record.confidence ?? 0);
      const riskLevel: OsintRiskLevel = conf >= 70 || freq >= 20 ? 'high' : appears ? 'medium' : 'clean';
      return {
        providerId: meta.id,
        providerName: meta.name,
        requiresKey: false,
        status: 'ok',
        riskLevel,
        summary: appears
          ? `Listed in StopForumSpam (${freq} report(s), ${conf}% confidence).`
          : 'No spam reports in StopForumSpam.',
        details: {
          listed: appears,
          frequency: freq,
          confidencePct: conf,
          lastSeen: String(record.lastseen || 'Never'),
        },
        discoveredEntities: [],
      };
    }

    if (meta.id === 'disify' && effectiveType === 'email') {
      const { status, data } = await fetchProviderJson(
        `https://www.disify.com/api/email/${encodeURIComponent(effectiveValue)}`
      );
      if (status < 200 || status >= 300 || !data || typeof data !== 'object') {
        return {
          providerId: meta.id,
          providerName: meta.name,
          requiresKey: false,
          status: 'error',
          riskLevel: 'unknown',
          summary: `Disify returned HTTP ${status}.`,
          details: {},
          discoveredEntities: [],
        };
      }
      const d = data as { format?: boolean; domain?: string; disposable?: boolean; dns?: boolean };
      if (d.domain) addDiscovered(discovered, 'domain', d.domain, 'EMAIL_DOMAIN');
      return {
        providerId: meta.id,
        providerName: meta.name,
        requiresKey: false,
        status: 'ok',
        riskLevel: d.disposable ? 'medium' : 'clean',
        summary: `Syntax: ${d.format ? 'Valid' : 'Invalid'} · DNS/MX: ${d.dns ? 'Valid' : 'Missing'} · Disposable: ${d.disposable ? 'Yes' : 'No'}.`,
        details: {
          validSyntax: Boolean(d.format),
          dnsValid: Boolean(d.dns),
          disposable: Boolean(d.disposable),
          domain: String(d.domain || '—'),
        },
        discoveredEntities: discovered,
      };
    }

    if (meta.id === 'kickbox_disposable' && (effectiveType === 'domain' || effectiveType === 'email')) {
      const dom = effectiveType === 'email' ? effectiveValue.split('@')[1] : effectiveValue;
      const { status, data } = await fetchProviderJson(
        `https://open.kickbox.com/v1/disposable/${encodeURIComponent(dom)}`
      );
      if (status < 200 || status >= 300 || !data || typeof data !== 'object') {
        return {
          providerId: meta.id,
          providerName: meta.name,
          requiresKey: false,
          status: 'error',
          riskLevel: 'unknown',
          summary: `Kickbox check returned HTTP ${status}.`,
          details: {},
          discoveredEntities: [],
        };
      }
      const disp = Boolean((data as { disposable?: boolean }).disposable);
      return {
        providerId: meta.id,
        providerName: meta.name,
        requiresKey: false,
        status: 'ok',
        riskLevel: disp ? 'medium' : 'clean',
        summary: disp ? `${dom} is a known disposable/burner email domain.` : `${dom} is not flagged as disposable.`,
        details: { domain: dom, disposable: disp },
        discoveredEntities: [],
      };
    }

    if (meta.id === 'gravatar' && effectiveType === 'email') {
      const md5 = crypto.createHash('md5').update(effectiveValue.trim().toLowerCase()).digest('hex');
      const { status, data } = await fetchProviderJson(`https://en.gravatar.com/${md5}.json`);
      if (status === 404) {
        return {
          providerId: meta.id,
          providerName: meta.name,
          requiresKey: false,
          status: 'not_found',
          riskLevel: 'unknown',
          summary: 'No public Gravatar profile associated with this email.',
          details: {},
          discoveredEntities: [],
        };
      }
      if (status < 200 || status >= 300 || !data || typeof data !== 'object') {
        return {
          providerId: meta.id,
          providerName: meta.name,
          requiresKey: false,
          status: 'error',
          riskLevel: 'unknown',
          summary: `Gravatar returned HTTP ${status}.`,
          details: {},
          discoveredEntities: [],
        };
      }
      const entry = ((data as { entry?: Record<string, unknown>[] }).entry ?? [])[0] as
        | { displayName?: string; preferredUsername?: string; profileUrl?: string; accounts?: { shortname?: string; url?: string }[] }
        | undefined;
      if (!entry) {
        return {
          providerId: meta.id,
          providerName: meta.name,
          requiresKey: false,
          status: 'not_found',
          riskLevel: 'unknown',
          summary: 'No Gravatar profile entries returned.',
          details: {},
          discoveredEntities: [],
        };
      }
      const safeRef = typeof entry.profileUrl === 'string' && entry.profileUrl.startsWith('https://')
        ? entry.profileUrl
        : undefined;
      return {
        providerId: meta.id,
        providerName: meta.name,
        requiresKey: false,
        status: 'ok',
        riskLevel: 'clean',
        summary: `Public profile found: ${entry.displayName || entry.preferredUsername || 'User'} (${(entry.accounts ?? []).length} linked account(s)).`,
        details: {
          displayName: String(entry.displayName || '—').slice(0, 80),
          username: String(entry.preferredUsername || '—').slice(0, 60),
          linkedServices: (entry.accounts ?? []).map((a) => a.shortname).filter(Boolean).slice(0, 6).join(', ') || 'None',
        },
        discoveredEntities: [],
        referenceUrl: safeRef,
      };
    }

    if (meta.id === 'circl_hashlookup' && effectiveType === 'sha256') {
      const { status, data } = await fetchProviderJson(
        `https://hashlookup.circl.lu/lookup/sha256/${encodeURIComponent(effectiveValue)}`
      );
      if (status === 404) {
        return {
          providerId: meta.id,
          providerName: meta.name,
          requiresKey: false,
          status: 'not_found',
          riskLevel: 'unknown',
          summary: 'Hash not present in CIRCL / NSRL known-software database.',
          details: {},
          discoveredEntities: [],
        };
      }
      if (status < 200 || status >= 300 || !data || typeof data !== 'object') {
        return {
          providerId: meta.id,
          providerName: meta.name,
          requiresKey: false,
          status: 'error',
          riskLevel: 'unknown',
          summary: `CIRCL Hashlookup returned HTTP ${status}.`,
          details: {},
          discoveredEntities: [],
        };
      }
      const d = data as { FileName?: string; FileSize?: string | number; source?: string; ProductCode?: string };
      return {
        providerId: meta.id,
        providerName: meta.name,
        requiresKey: false,
        status: 'ok',
        riskLevel: 'clean',
        summary: `Known baseline file: ${d.FileName || 'Matched'} (${d.source || 'NSRL'}).`,
        details: {
          fileName: String(d.FileName || '—').slice(0, 100),
          fileSize: String(d.FileSize || '—'),
          source: String(d.source || 'NSRL'),
        },
        discoveredEntities: [],
      };
    }

    if (meta.id === 'blockstream' && effectiveType === 'bitcoin') {
      const { status, data } = await fetchProviderJson(
        `https://blockstream.info/api/address/${encodeURIComponent(effectiveValue)}`
      );
      if (status === 404 || status === 400) {
        return {
          providerId: meta.id,
          providerName: meta.name,
          requiresKey: false,
          status: 'not_found',
          riskLevel: 'unknown',
          summary: 'Bitcoin address not indexed on chain.',
          details: {},
          discoveredEntities: [],
        };
      }
      if (status < 200 || status >= 300 || !data || typeof data !== 'object') {
        return {
          providerId: meta.id,
          providerName: meta.name,
          requiresKey: false,
          status: 'error',
          riskLevel: 'unknown',
          summary: `Blockstream returned HTTP ${status}.`,
          details: {},
          discoveredEntities: [],
        };
      }
      const stats = (data as { chain_stats?: { funded_txo_sum?: number; spent_txo_sum?: number; tx_count?: number } }).chain_stats ?? {};
      const fundedBtc = Number(stats.funded_txo_sum ?? 0) / 1e8;
      const spentBtc = Number(stats.spent_txo_sum ?? 0) / 1e8;
      const balBtc = fundedBtc - spentBtc;
      const txCount = Number(stats.tx_count ?? 0);
      return {
        providerId: meta.id,
        providerName: meta.name,
        requiresKey: false,
        status: 'ok',
        riskLevel: 'clean',
        summary: `Balance: ${balBtc.toFixed(6)} BTC · ${txCount} confirmed tx(s) · ${fundedBtc.toFixed(4)} BTC total received.`,
        details: {
          balanceBTC: balBtc.toFixed(8),
          totalReceivedBTC: fundedBtc.toFixed(8),
          totalSentBTC: spentBtc.toFixed(8),
          txCount,
        },
        discoveredEntities: [],
        referenceUrl: `https://blockstream.info/address/${encodeURIComponent(effectiveValue)}`,
      };
    }

    return {
      providerId: meta.id,
      providerName: meta.name,
      requiresKey: meta.requiresKey,
      status: 'unsupported',
      riskLevel: 'unknown',
      summary: 'Unsupported query combination.',
      details: {},
      discoveredEntities: [],
    };
  } catch (err) {
    const isTimeout = err instanceof Error && err.name === 'TimeoutError';
    return {
      providerId: meta.id,
      providerName: meta.name,
      requiresKey: meta.requiresKey,
      status: 'error',
      riskLevel: 'unknown',
      summary: isTimeout ? `${meta.name} timed out.` : `${meta.name} request failed.`,
      details: {},
      discoveredEntities: [],
    };
  }
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '2mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true });
  });

  // 1. AI Diagram Generator (Structured Nodes & Edges for Canvas)
  app.post('/api/ai/generate-diagram', requireAuthAndRateLimit, async (req: AuthedRequest, res) => {
    try {
      const prompt = sanitizeString(req.body?.prompt, 2000);
      if (!prompt) {
        res.status(400).json({ error: 'Please describe the diagram or system you want to generate.' });
        return;
      }
      const mode = req.body?.mode === 'expand' ? 'expand' : 'new';
      const existingRaw = Array.isArray(req.body?.existingNodes) ? req.body.existingNodes.slice(0, 60) : [];
      const existingSummary = existingRaw
        .map((n: { text?: unknown; shape?: unknown }) => ({
          label: sanitizeString(n?.text, 80),
          shape: sanitizeString(n?.shape, 40),
        }))
        .filter((n: { label: string }) => n.label.length > 0);

      const ai = createGeminiClient();
      const userPrompt =
        mode === 'expand' && existingSummary.length > 0
          ? `Existing nodes on the canvas: ${JSON.stringify(existingSummary)}.\nUser request to expand this diagram: ${prompt}`
          : `Create a clean, well-structured diagram for: ${prompt}`;

      const response = await ai.models.generateContent({
        model: AI_MODEL,
        contents: userPrompt,
        config: {
          systemInstruction:
            'You are a diagram architect for LinkDraw, a node-and-edge canvas studio. Generate 4 to 14 crisp, non-overlapping nodes and meaningful directed edges between them. Place coordinates cleanly within x in [-420, 420] and y in [-280, 280] with generous spacing (>= 180px horizontally, >= 110px vertically). Use concise node labels (2-5 words), safe shapes (rounded, rectangle, circle, diamond, hexagon, cylinder, cloud), pastel fill colors (#dbeafe, #dcfce7, #fef3c7, #fee2e2, #e0e7ff, #fce7f3, #f1f5f9, #ffedd5), single emoji icons when appropriate, and short edge labels.',
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              summary: { type: Type.STRING },
              nodes: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    refId: { type: Type.STRING },
                    label: { type: Type.STRING },
                    shape: { type: Type.STRING },
                    color: { type: Type.STRING },
                    icon: { type: Type.STRING },
                    tags: { type: Type.ARRAY, items: { type: Type.STRING } },
                    x: { type: Type.NUMBER },
                    y: { type: Type.NUMBER },
                  },
                  required: ['refId', 'label', 'shape', 'color', 'x', 'y'],
                },
              },
              edges: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    fromRef: { type: Type.STRING },
                    toRef: { type: Type.STRING },
                    label: { type: Type.STRING },
                    arrow: { type: Type.STRING },
                    weight: { type: Type.NUMBER },
                  },
                  required: ['fromRef', 'toRef', 'label'],
                },
              },
            },
            required: ['summary', 'nodes', 'edges'],
          },
        },
      });

      const raw = parseJsonResponse<{
        summary?: string;
        nodes?: Array<{
          refId?: string;
          label?: string;
          shape?: string;
          color?: string;
          icon?: string;
          tags?: string[];
          x?: number;
          y?: number;
        }>;
        edges?: Array<{
          fromRef?: string;
          toRef?: string;
          label?: string;
          arrow?: string;
          weight?: number;
        }>;
      }>(response.text);

      const safeNodes = (raw.nodes ?? []).slice(0, 24).map((n, idx) => {
        const refId = sanitizeString(n.refId, 60) || `n_${idx + 1}`;
        const label = sanitizeString(n.label, 120) || `Node ${idx + 1}`;
        const shape = ALLOWED_NODE_SHAPES.has(String(n.shape)) ? String(n.shape) : 'rounded';
        const colorLower = String(n.color || '').toLowerCase();
        const color = ALLOWED_SWATCHES.has(colorLower) ? colorLower : '#dbeafe';
        const x = Number.isFinite(Number(n.x)) ? Math.max(-700, Math.min(700, Math.round(Number(n.x)))) : (idx % 4) * 200 - 300;
        const y = Number.isFinite(Number(n.y)) ? Math.max(-500, Math.min(500, Math.round(Number(n.y)))) : Math.floor(idx / 4) * 140 - 140;
        return {
          refId,
          label,
          shape,
          color,
          icon: sanitizeString(n.icon, 8),
          tags: Array.isArray(n.tags)
            ? n.tags.map((t) => sanitizeString(t, 32)).filter(Boolean).slice(0, 6)
            : [],
          x,
          y,
        };
      });

      const validRefs = new Set(safeNodes.map((n) => n.refId));
      const safeEdges = (raw.edges ?? [])
        .slice(0, 48)
        .filter((e) => e.fromRef && e.toRef && validRefs.has(String(e.fromRef)) && validRefs.has(String(e.toRef)))
        .map((e) => ({
          fromRef: String(e.fromRef),
          toRef: String(e.toRef),
          label: sanitizeString(e.label, 60),
          arrow: e.arrow === 'both' || e.arrow === 'none' || e.arrow === 'backward' ? e.arrow : 'forward',
          weight: Number.isFinite(Number(e.weight)) ? Math.max(0.1, Math.min(100, Number(e.weight))) : 1,
        }));

      res.json({
        summary: sanitizeString(raw.summary, 400) || `Generated ${safeNodes.length} nodes and ${safeEdges.length} connections.`,
        nodes: safeNodes,
        edges: safeEdges,
      });
    } catch (err) {
      handleAiRouteError(res, err);
    }
  });

  // 2. AI Graph Analyst (Topology insights, bottlenecks, missing links & suggested nodes)
  app.post('/api/ai/analyze-graph', requireAuthAndRateLimit, async (req: AuthedRequest, res) => {
    try {
      const boardTitle = sanitizeString(req.body?.boardTitle, 160) || 'Workspace Graph';
      const focusQuestion = sanitizeString(req.body?.focusQuestion, 600);
      const rawNodes = Array.isArray(req.body?.nodes) ? req.body.nodes.slice(0, 150) : [];
      const rawEdges = Array.isArray(req.body?.edges) ? req.body.edges.slice(0, 250) : [];

      if (rawNodes.length === 0) {
        res.status(400).json({ error: 'Add at least one node to the canvas before running AI analysis.' });
        return;
      }

      const compactNodes = rawNodes.map((n: { id?: unknown; text?: unknown; shape?: unknown; tags?: unknown }) => ({
        id: sanitizeString(n.id, 64),
        label: sanitizeString(n.text, 100),
        shape: sanitizeString(n.shape, 40),
        tags: Array.isArray(n.tags) ? n.tags.slice(0, 5).map((t) => sanitizeString(t, 30)) : [],
      }));
      const idToLabel = new Map<string, string>(
        compactNodes.map((n: { id: string; label: string }) => [n.id, n.label || n.id])
      );
      const compactEdges = rawEdges.map((e: { a?: unknown; b?: unknown; label?: unknown; weight?: unknown }) => ({
        from: idToLabel.get(String(e.a)) || String(e.a),
        to: idToLabel.get(String(e.b)) || String(e.b),
        label: sanitizeString(e.label, 60),
        weight: Number(e.weight) || 1,
      }));

      const ai = createGeminiClient();
      const contents = `Workspace Title: ${boardTitle}
Nodes (${compactNodes.length}): ${JSON.stringify(compactNodes)}
Edges (${compactEdges.length}): ${JSON.stringify(compactEdges)}
${focusQuestion ? `Analyst Question: ${focusQuestion}` : 'Perform a comprehensive structural, dependency, risk, and gap analysis of this graph.'}`;

      const response = await ai.models.generateContent({
        model: AI_MODEL,
        contents,
        config: {
          systemInstruction:
            'You are a senior graph analyst & systems architect. Analyze the supplied node-and-edge graph accurately without inventing facts outside the graph when reporting current state, and propose realistic missing nodes or links grounded in the graph domain.',
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              executiveSummary: { type: Type.STRING },
              keyFindings: { type: Type.ARRAY, items: { type: Type.STRING } },
              bottlenecksAndRisks: { type: Type.ARRAY, items: { type: Type.STRING } },
              suggestedNodes: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    label: { type: Type.STRING },
                    shape: { type: Type.STRING },
                    reason: { type: Type.STRING },
                    connectToNodeLabel: { type: Type.STRING },
                  },
                  required: ['label', 'shape', 'reason'],
                },
              },
              suggestedLinks: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    fromLabel: { type: Type.STRING },
                    toLabel: { type: Type.STRING },
                    label: { type: Type.STRING },
                    reason: { type: Type.STRING },
                  },
                  required: ['fromLabel', 'toLabel', 'label', 'reason'],
                },
              },
            },
            required: ['executiveSummary', 'keyFindings', 'bottlenecksAndRisks', 'suggestedNodes', 'suggestedLinks'],
          },
        },
      });

      const parsed = parseJsonResponse<{
        executiveSummary?: string;
        keyFindings?: string[];
        bottlenecksAndRisks?: string[];
        suggestedNodes?: Array<{
          label?: string;
          shape?: string;
          reason?: string;
          connectToNodeLabel?: string;
        }>;
        suggestedLinks?: Array<{
          fromLabel?: string;
          toLabel?: string;
          label?: string;
          reason?: string;
        }>;
      }>(response.text);

      res.json({
        executiveSummary: sanitizeString(parsed.executiveSummary, 1500),
        keyFindings: (parsed.keyFindings ?? []).slice(0, 8).map((s) => sanitizeString(s, 300)).filter(Boolean),
        bottlenecksAndRisks: (parsed.bottlenecksAndRisks ?? []).slice(0, 8).map((s) => sanitizeString(s, 300)).filter(Boolean),
        suggestedNodes: (parsed.suggestedNodes ?? []).slice(0, 6).map((s) => ({
          label: sanitizeString(s.label, 80),
          shape: ALLOWED_NODE_SHAPES.has(String(s.shape)) ? String(s.shape) : 'rounded',
          reason: sanitizeString(s.reason, 200),
          connectToNodeLabel: sanitizeString(s.connectToNodeLabel, 80),
        })).filter((s) => s.label),
        suggestedLinks: (parsed.suggestedLinks ?? []).slice(0, 6).map((l) => ({
          fromLabel: sanitizeString(l.fromLabel, 80),
          toLabel: sanitizeString(l.toLabel, 80),
          label: sanitizeString(l.label, 60),
          reason: sanitizeString(l.reason, 200),
        })).filter((l) => l.fromLabel && l.toLabel),
      });
    } catch (err) {
      handleAiRouteError(res, err);
    }
  });

  // 3. AI Formula Sheet Assistant
  app.post('/api/ai/formula-assist', requireAuthAndRateLimit, async (req: AuthedRequest, res) => {
    try {
      const prompt = sanitizeString(req.body?.prompt, 1200);
      if (!prompt) {
        res.status(400).json({ error: 'Please describe the formulas or sheet layout you want.' });
        return;
      }
      const selectedCell = /^[A-E](?:[1-9]|10)$/.test(String(req.body?.selectedCell || ''))
        ? String(req.body.selectedCell)
        : 'A1';
      const existingCellsRaw = req.body?.existingCells && typeof req.body.existingCells === 'object' ? req.body.existingCells : {};
      const safeExisting: Record<string, string> = {};
      for (const [k, v] of Object.entries(existingCellsRaw).slice(0, 100)) {
        if (/^[A-E](?:[1-9]|10)$/.test(k) && typeof v === 'string' && v.trim()) {
          safeExisting[k] = v.slice(0, 200);
        }
      }
      const graphNodes = Array.isArray(req.body?.graphNodes)
        ? req.body.graphNodes.slice(0, 100).map((n: unknown) => sanitizeString(n, 80)).filter(Boolean)
        : [];

      const ai = createGeminiClient();
      const response = await ai.models.generateContent({
        model: AI_MODEL,
        contents: `Active Cell: ${selectedCell}
Existing Sheet Cells: ${JSON.stringify(safeExisting)}
Canvas Node Names: ${JSON.stringify(graphNodes)}
Request: ${prompt}`,
        config: {
          systemInstruction: `You are a spreadsheet formula assistant for LinkDraw's 5x10 sheet (columns A..E, rows 1..10).
Supported functions ONLY:
- Arithmetic: +, -, *, / and parentheses with cell refs like A1, B2
- Ranges/aggregations: =SUM(A1:A5), =AVERAGE(A1:B4), =MIN(...), =MAX(...), =COUNT(...)
- Logic/math: =IF(cond, trueVal, falseVal), =ROUND(val, digits), =ABS(val)
- Live graph bindings: =NODE("Node Label","progress"), =NODE("Node Label","degree"), =GRAPH("nodes"), =GRAPH("edges"), =GRAPH("avg_weight")
Do NOT use unsupported Excel functions like VLOOKUP or XLOOKUP. Only output cells matching A1..E10.`,
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              explanation: { type: Type.STRING },
              updates: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    cell: { type: Type.STRING },
                    value: { type: Type.STRING },
                  },
                  required: ['cell', 'value'],
                },
              },
            },
            required: ['explanation', 'updates'],
          },
        },
      });

      const parsed = parseJsonResponse<{
        explanation?: string;
        updates?: Array<{ cell?: string; value?: string }>;
      }>(response.text);

      const safeUpdates = (parsed.updates ?? [])
        .filter((u) => typeof u.cell === 'string' && /^[A-E](?:[1-9]|10)$/.test(u.cell.trim().toUpperCase()))
        .slice(0, 50)
        .map((u) => ({
          cell: String(u.cell).trim().toUpperCase(),
          value: sanitizeString(u.value, 240),
        }));

      res.json({
        explanation: sanitizeString(parsed.explanation, 600),
        updates: safeUpdates,
      });
    } catch (err) {
      handleAiRouteError(res, err);
    }
  });

  // 4. AI Notes Assistant
  app.post('/api/ai/notes-assist', requireAuthAndRateLimit, async (req: AuthedRequest, res) => {
    try {
      const action = req.body?.action;
      if (!['summarize', 'checklist', 'expand', 'extract_entities'].includes(action)) {
        res.status(400).json({ error: 'Invalid notes AI action.' });
        return;
      }
      const title = sanitizeString(req.body?.title, 200);
      const body = sanitizeString(req.body?.body, 20000);
      if (!title && !body) {
        res.status(400).json({ error: 'Write a note title or body before running AI assist.' });
        return;
      }

      const ai = createGeminiClient();
      const actionInstructions: Record<string, string> = {
        summarize:
          'Produce a concise, structured markdown executive summary of the note in resultText, plus 2-5 key tags.',
        checklist:
          'Extract concrete, actionable tasks from this note into checklistItems (3-10 crisp items) and brief notes in resultText.',
        expand:
          'Expand the note with structured analysis, next hypotheses, and formatting in markdown inside resultText while preserving the user points.',
        extract_entities:
          'Identify key entities, systems, actors, or concepts mentioned in the note as extractedNodes (2-10 nodes with shape & tags) and explain them briefly in resultText.',
      };

      const response = await ai.models.generateContent({
        model: AI_MODEL,
        contents: `Action: ${action}\nInstruction: ${actionInstructions[action]}\nNote Title: ${title}\nNote Body:\n${body}`,
        config: {
          systemInstruction:
            'You are an intelligent research & architecture note assistant. Respond with accurate structured JSON only.',
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              resultText: { type: Type.STRING },
              checklistItems: { type: Type.ARRAY, items: { type: Type.STRING } },
              suggestedTags: { type: Type.ARRAY, items: { type: Type.STRING } },
              extractedNodes: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    label: { type: Type.STRING },
                    shape: { type: Type.STRING },
                    tags: { type: Type.ARRAY, items: { type: Type.STRING } },
                  },
                  required: ['label', 'shape'],
                },
              },
            },
            required: ['resultText', 'checklistItems', 'suggestedTags', 'extractedNodes'],
          },
        },
      });

      const parsed = parseJsonResponse<{
        resultText?: string;
        checklistItems?: string[];
        suggestedTags?: string[];
        extractedNodes?: Array<{ label?: string; shape?: string; tags?: string[] }>;
      }>(response.text);

      res.json({
        resultText: sanitizeString(parsed.resultText, 12000),
        checklistItems: (parsed.checklistItems ?? []).slice(0, 15).map((s) => sanitizeString(s, 200)).filter(Boolean),
        suggestedTags: (parsed.suggestedTags ?? []).slice(0, 10).map((s) => sanitizeString(s, 32)).filter(Boolean),
        extractedNodes: (parsed.extractedNodes ?? []).slice(0, 12).map((n) => ({
          label: sanitizeString(n.label, 80),
          shape: ALLOWED_NODE_SHAPES.has(String(n.shape)) ? String(n.shape) : 'rounded',
          tags: Array.isArray(n.tags) ? n.tags.slice(0, 4).map((t) => sanitizeString(t, 28)).filter(Boolean) : [],
        })).filter((n) => n.label),
      });
    } catch (err) {
      handleAiRouteError(res, err);
    }
  });

  // 4b. AI Photo OCR, Description & Visual OSINT Extraction
  app.post('/api/ai/analyze-image', requireAuthAndRateLimit, async (req: AuthedRequest, res) => {
    try {
      const task = req.body?.task;
      if (!['extract_text', 'describe', 'osint_scan'].includes(task)) {
        res.status(400).json({ error: 'Invalid photo analysis task.' });
        return;
      }
      const rawDataUrl = typeof req.body?.imageDataUrl === 'string' ? req.body.imageDataUrl.trim() : '';
      if (!rawDataUrl || rawDataUrl.length > 1_600_000) {
        res.status(400).json({ error: 'Provide an image payload under 1.5 MB.' });
        return;
      }
      const match = rawDataUrl.match(/^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/=]+)$/);
      if (!match) {
        res.status(400).json({ error: 'Unsupported image format. Use PNG, JPEG, or WebP data.' });
        return;
      }
      const mimeType = match[1];
      const base64Data = match[2];
      const hint = sanitizeString(req.body?.hint, 400);

      const taskInstruction: Record<string, string> = {
        extract_text:
          'Perform thorough, verbatim Optical Character Recognition (OCR) on every visible text element, table, terminal line, badge, sign, header, URL, IP address, email, code snippet, and label in the image. Preserve line breaks accurately in extractedText.',
        describe:
          'Describe what this image depicts clearly in visualSummary, propose a concise caption in suggestedCaption, extract any visible text in extractedText, and suggest 2-6 concise topical tags.',
        osint_scan:
          'Inspect this photo as an open-source intelligence (OSINT) analyst: transcribe all visible text/usernames/hostnames/IPs/timestamps/software UI strings verbatim in extractedText, list concrete visual & OSINT clues in osintClues (visible software versions, geolocation markers, signs, vehicle/plate text if clear, domain names, wallet addresses, metadata strings), and populate detectedIndicators with valid observable values seen in the image.',
      };

      const ai = createGeminiClient();
      const response = await ai.models.generateContent({
        model: AI_MODEL,
        contents: {
          parts: [
            { inlineData: { mimeType, data: base64Data } },
            {
              text: `Task: ${task}\n${taskInstruction[task]}${hint ? `\nUser context/hint: ${hint}` : ''}`,
            },
          ],
        },
        config: {
          systemInstruction:
            'You are a precision OCR, visual analysis, and visual OSINT assistant. Transcribe only text and visual facts clearly present in the supplied image. Never hallucinate text, IPs, domains, or locations that are not visibly observable in the image.',
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              extractedText: { type: Type.STRING },
              suggestedCaption: { type: Type.STRING },
              visualSummary: { type: Type.STRING },
              osintClues: { type: Type.ARRAY, items: { type: Type.STRING } },
              detectedIndicators: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    type: { type: Type.STRING },
                    value: { type: Type.STRING },
                  },
                  required: ['type', 'value'],
                },
              },
              suggestedTags: { type: Type.ARRAY, items: { type: Type.STRING } },
            },
            required: [
              'extractedText',
              'suggestedCaption',
              'visualSummary',
              'osintClues',
              'detectedIndicators',
              'suggestedTags',
            ],
          },
        },
      });

      const parsed = parseJsonResponse<{
        extractedText?: string;
        suggestedCaption?: string;
        visualSummary?: string;
        osintClues?: string[];
        detectedIndicators?: Array<{ type?: string; value?: string }>;
        suggestedTags?: string[];
      }>(response.text);

      const allowedIndicatorTypes = new Set([
        'ipv4',
        'cidr',
        'domain',
        'url',
        'email',
        'sha256',
        'bitcoin',
        'phone',
      ]);

      res.json({
        extractedText: sanitizeString(parsed.extractedText, 12000),
        suggestedCaption: sanitizeString(parsed.suggestedCaption, 140),
        visualSummary: sanitizeString(parsed.visualSummary, 1800),
        osintClues: (parsed.osintClues ?? [])
          .slice(0, 12)
          .map((s) => sanitizeString(s, 280))
          .filter(Boolean),
        detectedIndicators: (parsed.detectedIndicators ?? [])
          .slice(0, 20)
          .map((d) => ({
            type: allowedIndicatorTypes.has(String(d.type).toLowerCase())
              ? String(d.type).toLowerCase()
              : 'domain',
            value: sanitizeString(d.value, 220),
          }))
          .filter((d) => d.value.length > 0),
        suggestedTags: (parsed.suggestedTags ?? [])
          .slice(0, 8)
          .map((t) => sanitizeString(t, 32).toLowerCase())
          .filter(Boolean),
      });
    } catch (err) {
      handleAiRouteError(res, err);
    }
  });

  // 4c. AI OSINT Investigation Copilot (Auto-runs live lookups + optional Google Search Grounding + structured synthesis)
  app.post('/api/ai/osint-assist', requireAuthAndRateLimit, async (req: AuthedRequest, res) => {
    try {
      const question = sanitizeString(req.body?.question, 1200);
      const extractedText = sanitizeString(req.body?.extractedText, 8000);
      const useWebSearch = req.body?.useWebSearch !== false;
      const indicatorRaw = req.body?.indicator;
      const parsedIndicator =
        indicatorRaw && typeof indicatorRaw === 'object'
          ? validateOsintInput(
              (indicatorRaw as { type?: unknown }).type,
              (indicatorRaw as { value?: unknown }).value
            )
          : null;
      let resolvedIndicator =
        parsedIndicator && !('error' in parsedIndicator) ? parsedIndicator : null;

      if (!resolvedIndicator) {
        resolvedIndicator =
          detectFirstOsintIndicatorFromText(question) ??
          detectFirstOsintIndicatorFromText(extractedText);
      }

      const rawResults = Array.isArray(req.body?.providerResults)
        ? req.body.providerResults.slice(0, 32)
        : [];

      let autoLookupPayload: Awaited<ReturnType<typeof executeOsintLookup>> | null = null;
      let effectiveRawResults = rawResults;

      // If no dossier was supplied (or user asked about a different target), automatically run live OSINT lookups
      if (resolvedIndicator && effectiveRawResults.length === 0) {
        const activeIds = OSINT_PROVIDERS.filter(
          (p) => !p.requiresKey || Boolean(getOptionalSecret(p.envVarName))
        ).map((p) => p.id);
        try {
          autoLookupPayload = await executeOsintLookup(resolvedIndicator, activeIds);
          effectiveRawResults = autoLookupPayload.results;
        } catch {
          // Proceed even if upstream free resolvers fail
        }
      }

      const summarizedResults = effectiveRawResults
        .map((r: unknown) => {
          if (!r || typeof r !== 'object') return null;
          const obj = r as {
            providerName?: unknown;
            status?: unknown;
            riskLevel?: unknown;
            summary?: unknown;
            details?: unknown;
            discoveredEntities?: unknown;
          };
          const detailsObj: Record<string, string> = {};
          if (obj.details && typeof obj.details === 'object') {
            for (const [k, v] of Object.entries(obj.details as Record<string, unknown>).slice(0, 10)) {
              detailsObj[sanitizeString(k, 40)] = sanitizeString(String(v ?? ''), 120);
            }
          }
          const discovered = Array.isArray(obj.discoveredEntities)
            ? obj.discoveredEntities
                .slice(0, 8)
                .map((e: unknown) => {
                  if (!e || typeof e !== 'object') return null;
                  const ent = e as { type?: unknown; value?: unknown; relation?: unknown };
                  return {
                    type: sanitizeString(ent.type, 24),
                    value: sanitizeString(ent.value, 160),
                    relation: sanitizeString(ent.relation, 40),
                  };
                })
                .filter(Boolean)
            : [];
          return {
            provider: sanitizeString(obj.providerName, 60),
            status: sanitizeString(obj.status, 24),
            riskLevel: sanitizeString(obj.riskLevel, 24),
            summary: sanitizeString(obj.summary, 280),
            details: detailsObj,
            discovered,
          };
        })
        .filter(Boolean);

      const graphNodes = Array.isArray(req.body?.graphNodes)
        ? req.body.graphNodes
            .slice(0, 50)
            .map((n: unknown) => sanitizeString(n, 80))
            .filter(Boolean)
        : [];

      if (
        !question &&
        !extractedText &&
        !resolvedIndicator?.value &&
        summarizedResults.length === 0 &&
        graphNodes.length === 0
      ) {
        res.status(400).json({
          error:
            'Enter a target domain, IP, hash, question, or paste logs/indicators before running AI OSINT.',
        });
        return;
      }

      const ai = createGeminiClient();

      // Optional live Google Search grounding step to uncover public OSINT context & URLs
      let webSearchNotes = '';
      const webSources: Array<{ title: string; url: string }> = [];
      if (useWebSearch && (question || resolvedIndicator?.value || extractedText)) {
        try {
          const searchSubject = resolvedIndicator?.value
            ? `${resolvedIndicator.type.toUpperCase()} "${resolvedIndicator.value}"`
            : extractedText.slice(0, 240);
          const searchPrompt = [
            'Conduct defensive open-source intelligence (OSINT) web research on this target/question and summarize verifiable public facts (ownership, organization, reputation, security advisories, infrastructure context).',
            searchSubject ? `Target: ${searchSubject}` : '',
            question ? `Question: ${question}` : '',
          ]
            .filter(Boolean)
            .join('\n');

          const groundedResp = await ai.models.generateContent({
            model: AI_MODEL,
            contents: searchPrompt,
            config: {
              tools: [{ googleSearch: {} }],
            },
          });
          webSearchNotes = sanitizeString(groundedResp.text, 3500);

          const chunks = (
            groundedResp.candidates?.[0]?.groundingMetadata?.groundingChunks ?? []
          ) as Array<{ web?: { uri?: string; title?: string } }>;
          const seenUrls = new Set<string>();
          for (const ch of chunks) {
            const uri = ch?.web?.uri;
            if (!uri || seenUrls.has(uri)) continue;
            try {
              const parsedUrl = new URL(uri);
              if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') continue;
              seenUrls.add(uri);
              webSources.push({
                title: sanitizeString(ch.web?.title, 120) || parsedUrl.hostname,
                url: uri,
              });
              if (webSources.length >= 8) break;
            } catch {
              // ignore invalid URL
            }
          }
        } catch {
          // Grounded search is best-effort; continue with live OSINT telemetry & structured synthesis
        }
      }

      const promptParts = [
        question
          ? `Analyst Request: ${question}`
          : 'Analyze all supplied OSINT telemetry and web research, and suggest verified next investigation pivots.',
        resolvedIndicator?.value
          ? `Primary Indicator: ${resolvedIndicator.type.toUpperCase()} = ${resolvedIndicator.value}`
          : '',
        summarizedResults.length > 0
          ? `Observed Multi-Provider OSINT Dossier (${summarizedResults.length} services): ${JSON.stringify(summarizedResults)}`
          : '',
        webSearchNotes ? `Live Google Search Grounding Context:\n${webSearchNotes}` : '',
        extractedText ? `Supplied Text / OCR / Logs:\n${extractedText}` : '',
        graphNodes.length > 0 ? `Existing Canvas Graph Nodes: ${JSON.stringify(graphNodes)}` : '',
      ].filter(Boolean);

      const response = await ai.models.generateContent({
        model: AI_MODEL,
        contents: promptParts.join('\n\n'),
        config: {
          systemInstruction: `You are a defensive OSINT & threat intelligence copilot inside LinkDraw.
Rules:
1. Ground every factual statement strictly in the supplied multi-provider dossier, live Google Search context, or user-supplied text. Never fabricate unverified breaches, open ports, or scan results.
2. In recommendedPivots, propose 1-6 concrete next indicators to look up inside LinkDraw using ONLY indicatorType values: ipv4, domain, url, email, sha256, bitcoin, cidr. Prefer entities discovered in DNS/RDAP/cert/web results or parent domains/IPs worth investigating next.
3. In searchQueries, suggest practical read-only dorks/queries analysts can copy into Google, Shodan, Censys, crt.sh, Wayback Machine, or GitHub to investigate further.
4. In suggestedNodes, suggest 2-6 clean canvas nodes representing key actors, infrastructure clusters, or findings with safe shapes (rounded, rectangle, diamond, hexagon, cylinder, cloud).`,
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              executiveBrief: { type: Type.STRING },
              riskAssessment: { type: Type.STRING },
              corroboratedFindings: { type: Type.ARRAY, items: { type: Type.STRING } },
              recommendedPivots: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    indicatorType: { type: Type.STRING },
                    value: { type: Type.STRING },
                    reason: { type: Type.STRING },
                  },
                  required: ['indicatorType', 'value', 'reason'],
                },
              },
              searchQueries: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    platform: { type: Type.STRING },
                    query: { type: Type.STRING },
                    purpose: { type: Type.STRING },
                  },
                  required: ['platform', 'query', 'purpose'],
                },
              },
              suggestedNodes: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    label: { type: Type.STRING },
                    shape: { type: Type.STRING },
                    reason: { type: Type.STRING },
                    tags: { type: Type.ARRAY, items: { type: Type.STRING } },
                  },
                  required: ['label', 'shape', 'reason'],
                },
              },
            },
            required: [
              'executiveBrief',
              'riskAssessment',
              'corroboratedFindings',
              'recommendedPivots',
              'searchQueries',
              'suggestedNodes',
            ],
          },
        },
      });

      const parsed = parseJsonResponse<{
        executiveBrief?: string;
        riskAssessment?: string;
        corroboratedFindings?: string[];
        recommendedPivots?: Array<{ indicatorType?: string; value?: string; reason?: string }>;
        searchQueries?: Array<{ platform?: string; query?: string; purpose?: string }>;
        suggestedNodes?: Array<{ label?: string; shape?: string; reason?: string; tags?: string[] }>;
      }>(response.text);

      const allowedLookupTypes = new Set<OsintIndicatorType>([
        'ipv4',
        'cidr',
        'domain',
        'email',
        'sha256',
        'url',
        'bitcoin',
      ]);

      res.json({
        executiveBrief: sanitizeString(parsed.executiveBrief, 2200),
        riskAssessment: sanitizeString(parsed.riskAssessment, 400),
        corroboratedFindings: (parsed.corroboratedFindings ?? [])
          .slice(0, 10)
          .map((s) => sanitizeString(s, 300))
          .filter(Boolean),
        recommendedPivots: (parsed.recommendedPivots ?? [])
          .slice(0, 8)
          .map((p) => {
            const t = String(p.indicatorType || '').toLowerCase() as OsintIndicatorType;
            return {
              indicatorType: allowedLookupTypes.has(t) ? t : ('domain' as OsintIndicatorType),
              value: sanitizeString(p.value, 220),
              reason: sanitizeString(p.reason, 220),
            };
          })
          .filter((p) => p.value.length > 0),
        searchQueries: (parsed.searchQueries ?? [])
          .slice(0, 8)
          .map((q) => ({
            platform: sanitizeString(q.platform, 40),
            query: sanitizeString(q.query, 240),
            purpose: sanitizeString(q.purpose, 200),
          }))
          .filter((q) => q.query.length > 0),
        suggestedNodes: (parsed.suggestedNodes ?? [])
          .slice(0, 8)
          .map((n) => ({
            label: sanitizeString(n.label, 90),
            shape: ALLOWED_NODE_SHAPES.has(String(n.shape)) ? String(n.shape) : 'rounded',
            reason: sanitizeString(n.reason, 200),
            tags: Array.isArray(n.tags)
              ? n.tags.slice(0, 4).map((t) => sanitizeString(t, 28)).filter(Boolean)
              : [],
          }))
          .filter((n) => n.label.length > 0),
        webSources,
        ...(autoLookupPayload ? { autoLookup: autoLookupPayload } : {}),
      });
    } catch (err) {
      handleAiRouteError(res, err);
    }
  });

  // 5. OSINT Provider Capabilities (boolean status only — never returns keys)
  app.get('/api/osint/providers', requireOsintMetaAuth, (_req: AuthedRequest, res) => {
    const list = OSINT_PROVIDERS.map((p) => ({
      id: p.id,
      name: p.name,
      description: p.description,
      requiresKey: p.requiresKey,
      envVarName: p.envVarName,
      configured: p.requiresKey ? Boolean(getOptionalSecret(p.envVarName)) : true,
      supportedTypes: p.supportedTypes,
      docsUrl: p.docsUrl,
    }));
    res.json({ providers: list });
  });

  // 6. OSINT Multi-Provider Intelligence Lookup Proxy
  app.post('/api/osint/lookup', requireOsintLookupAuth, async (req: AuthedRequest, res) => {
    try {
      const validated = validateOsintInput(req.body?.indicatorType, req.body?.value);
      if ('error' in validated) {
        res.status(400).json({ error: validated.error });
        return;
      }

      const requestedIds: string[] | null = Array.isArray(req.body?.providers)
        ? req.body.providers
            .map((id: unknown) => sanitizeString(id, 40))
            .filter(Boolean)
        : null;

      const result = await executeOsintLookup(validated, requestedIds);
      res.json(result);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'OSINT lookup failed.';
      res.status(502).json({ error: msg });
    }
  });

  // Unknown /api route handler
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  const isProd = process.env.NODE_ENV === 'production';
  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  const port = Number(process.env.PORT) || 3000;
  app.listen(port, '0.0.0.0', () => {
    console.log(`LinkDraw server listening on http://0.0.0.0:${port}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start LinkDraw server:', err);
  process.exit(1);
});
