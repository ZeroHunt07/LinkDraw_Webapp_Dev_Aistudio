import { auth } from './firebase';
import type { GraphNode, NodeShape } from '../types/linkdraw';

export type OsintEntityType =
  | 'ipv4'
  | 'cidr'
  | 'domain'
  | 'url'
  | 'email'
  | 'bitcoin'
  | 'sha256'
  | 'phone';

export type OsintIndicatorType =
  | 'ipv4'
  | 'cidr'
  | 'domain'
  | 'email'
  | 'sha256'
  | 'url'
  | 'bitcoin';
export type OsintRiskLevel = 'clean' | 'low' | 'medium' | 'high' | 'unknown';

export const OSINT_LOOKUP_SUPPORTED_TYPES = new Set<OsintEntityType>([
  'ipv4',
  'cidr',
  'domain',
  'url',
  'email',
  'sha256',
  'bitcoin',
]);

export interface OsintEntity {
  id: string;
  type: OsintEntityType;
  value: string;
  sourceNodeId?: string;
  parentValue?: string;
  relationLabel?: string;
  riskLevel?: OsintRiskLevel;
  metadata?: Record<string, string>;
}

export interface OsintProviderInfo {
  id: string;
  name: string;
  description: string;
  requiresKey: boolean;
  envVarName: string;
  configured: boolean;
  supportedTypes: OsintIndicatorType[];
  docsUrl: string;
}

export interface OsintDiscoveredEntity {
  type: OsintIndicatorType;
  value: string;
  relation: string;
}

export interface OsintProviderResult {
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

export interface OsintLookupResponse {
  indicator: {
    type: OsintIndicatorType;
    value: string;
  };
  checkedAt: string;
  aggregateRisk: OsintRiskLevel;
  results: OsintProviderResult[];
  discoveredEntities: OsintDiscoveredEntity[];
}

const REGEX_MAP: { type: OsintEntityType; pattern: RegExp }[] = [
  { type: 'sha256', pattern: /\b[A-Fa-f0-9]{64}\b/g },
  {
    type: 'cidr',
    pattern:
      /\b(?:25[0-5]|2[0-4]\d|[01]?\d\d?)(?:\.(?:25[0-5]|2[0-4]\d|[01]?\d\d?)){3}\/(?:3[0-2]|[12]?\d)\b/g,
  },
  {
    type: 'ipv4',
    pattern:
      /\b(?:25[0-5]|2[0-4]\d|[01]?\d\d?)(?:\.(?:25[0-5]|2[0-4]\d|[01]?\d\d?)){3}\b/g,
  },
  {
    type: 'url',
    pattern: /\bhttps?:\/\/[^\s<>"'`)\]}]+/gi,
  },
  {
    type: 'email',
    pattern: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
  },
  {
    type: 'bitcoin',
    pattern: /\b(?:1|3)[a-km-zA-HJ-NP-Z1-9]{25,34}\b|\bbc1[a-z0-9]{25,59}\b/g,
  },
  {
    type: 'domain',
    pattern:
      /\b(?:[a-zA-Z0-9-]+\.)+(?:com|net|org|io|dev|ai|gov|edu|co|uk|de|ru|cn|info|biz|app|xyz|me|us|ca|fr|au|in|jp|nl|se|ch|br|cloud|tech|online|site|top|pro|cc|tv|ly|gg)\b/gi,
  },
  { type: 'phone', pattern: /\+?[1-9]\d{9,13}\b/g },
];

export const ENTITY_STYLES: Record<
  OsintEntityType,
  { label: string; icon: string; shape: NodeShape; color: string }
> = {
  ipv4: { label: 'IPv4 Address', icon: '📡', shape: 'diamond', color: '#ffedd5' },
  cidr: { label: 'CIDR Subnet', icon: '🌐', shape: 'parallelogram', color: '#fef3c7' },
  domain: { label: 'Domain', icon: '🕸️', shape: 'hexagon', color: '#fee2e2' },
  url: { label: 'URL', icon: '🔗', shape: 'rounded', color: '#e0f2fe' },
  email: { label: 'Email', icon: '✉️', shape: 'rounded', color: '#dbeafe' },
  bitcoin: { label: 'Bitcoin Wallet', icon: '₿', shape: 'callout', color: '#fef08a' },
  sha256: { label: 'SHA-256 Hash', icon: '🧬', shape: 'rectangle', color: '#ede9fe' },
  phone: { label: 'Phone Number', icon: '📱', shape: 'rounded', color: '#dcfce7' },
};

const IPV4_EXACT_RE =
  /^(?:25[0-5]|2[0-4]\d|[01]?\d\d?)(?:\.(?:25[0-5]|2[0-4]\d|[01]?\d\d?)){3}$/;
const CIDR_EXACT_RE =
  /^(?:25[0-5]|2[0-4]\d|[01]?\d\d?)(?:\.(?:25[0-5]|2[0-4]\d|[01]?\d\d?)){3}\/(?:3[0-2]|[12]?\d)$/;
const SHA256_EXACT_RE = /^[a-fA-F0-9]{64}$/;
const EMAIL_EXACT_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const DOMAIN_EXACT_RE =
  /^(?=.{1,253}$)(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,63}$/;
const BTC_LEGACY_EXACT_RE = /^(?:1|3)[a-km-zA-HJ-NP-Z1-9]{25,34}$/;
const BTC_BECH32_EXACT_RE = /^bc1[a-z0-9]{25,59}$/i;

export function isSafeExternalUrl(url?: string): boolean {
  if (!url) return false;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function detectOsintIndicatorType(raw: string): OsintIndicatorType | null {
  const val = raw.trim();
  if (!val) return null;
  if (SHA256_EXACT_RE.test(val)) return 'sha256';
  if (CIDR_EXACT_RE.test(val)) return 'cidr';
  if (IPV4_EXACT_RE.test(val)) return 'ipv4';
  if (/^https?:\/\//i.test(val)) {
    try {
      const parsed = new URL(val);
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return 'url';
    } catch {
      return null;
    }
  }
  if (EMAIL_EXACT_RE.test(val)) return 'email';
  if (BTC_LEGACY_EXACT_RE.test(val) || BTC_BECH32_EXACT_RE.test(val)) return 'bitcoin';
  const cleanDomain = val.replace(/\.$/, '');
  if (DOMAIN_EXACT_RE.test(cleanDomain)) return 'domain';
  return null;
}

export function extractOsintEntities(text: string, sourceNodeId?: string): OsintEntity[] {
  const found = new Map<string, OsintEntity>();

  const emailMatches = new Set<string>();
  const emailRegex = new RegExp(REGEX_MAP.find((r) => r.type === 'email')!.pattern);
  for (const m of text.matchAll(emailRegex)) {
    emailMatches.add(m[0].toLowerCase());
  }

  for (const { type, pattern } of REGEX_MAP) {
    const regex = new RegExp(pattern.source, pattern.flags);
    for (const match of text.matchAll(regex)) {
      let value = match[0];
      if (type === 'url') {
        value = value.replace(/[.,;:!?]+$/, '');
        try {
          value = new URL(value).toString();
        } catch {
          continue;
        }
      }
      if (type === 'domain') {
        const lower = value.toLowerCase();
        const idx = match.index ?? 0;
        if (idx > 0 && text[idx - 1] === '@') {
          continue;
        }
        if (emailMatches.has(lower)) continue;
      }
      const normalizedValue =
        type === 'domain' || type === 'email' || type === 'sha256' ? value.toLowerCase() : value;
      const key = `${type}:${normalizedValue}`;
      if (!found.has(key)) {
        found.set(key, {
          id: `osint_${type}_${found.size + 1}`,
          type,
          value: normalizedValue,
          sourceNodeId,
        });
      }
    }
  }
  return [...found.values()];
}

export function scanGraphForEntities(nodes: GraphNode[]): OsintEntity[] {
  const combined = new Map<string, OsintEntity>();
  for (const node of nodes) {
    const metaText = Object.entries(node.metadata || {})
      .map(([k, v]) => `${k}: ${v}`)
      .join(' ');
    const fullText = `${node.text} ${node.tags.join(' ')} ${metaText}`;
    const items = extractOsintEntities(fullText, node.id);
    for (const item of items) {
      const key = `${item.type}:${item.value}`;
      if (!combined.has(key)) {
        combined.set(key, item);
      }
    }
  }
  return [...combined.values()];
}

export interface TransformResult {
  parentEntity: OsintEntity;
  relationLabel: string;
  derivedEntities: OsintEntity[];
}

export function runOsintStructuralDerivation(entity: OsintEntity): TransformResult {
  const derived: OsintEntity[] = [];
  let relationLabel = 'Derived';

  if (entity.type === 'email') {
    const [, domain] = entity.value.split('@');
    if (domain) {
      relationLabel = 'EMAIL_DOMAIN';
      derived.push({
        id: `tr_dom_${Date.now()}`,
        type: 'domain',
        value: domain.toLowerCase(),
        sourceNodeId: entity.sourceNodeId,
        relationLabel,
      });
    }
  } else if (entity.type === 'ipv4') {
    const parts = entity.value.split('.');
    if (parts.length === 4) {
      relationLabel = 'SUBNET_24';
      derived.push({
        id: `tr_cidr_${Date.now()}`,
        type: 'cidr',
        value: `${parts[0]}.${parts[1]}.${parts[2]}.0/24`,
        sourceNodeId: entity.sourceNodeId,
        relationLabel,
      });
    }
  } else if (entity.type === 'cidr') {
    relationLabel = 'SUBNET_GATEWAY';
    const base = entity.value.split('/')[0];
    const parts = base.split('.');
    if (parts.length === 4) {
      derived.push({
        id: `tr_gw_${Date.now()}`,
        type: 'ipv4',
        value: `${parts[0]}.${parts[1]}.${parts[2]}.1`,
        sourceNodeId: entity.sourceNodeId,
        relationLabel,
      });
    }
  } else if (entity.type === 'url') {
    try {
      const host = new URL(entity.value).hostname.toLowerCase();
      if (IPV4_EXACT_RE.test(host)) {
        relationLabel = 'URL_HOST_IP';
        derived.push({
          id: `tr_urlip_${Date.now()}`,
          type: 'ipv4',
          value: host,
          sourceNodeId: entity.sourceNodeId,
          relationLabel,
        });
      } else if (DOMAIN_EXACT_RE.test(host)) {
        relationLabel = 'URL_HOST';
        derived.push({
          id: `tr_urldom_${Date.now()}`,
          type: 'domain',
          value: host,
          sourceNodeId: entity.sourceNodeId,
          relationLabel,
        });
      }
    } catch {
      // ignore invalid URL
    }
  }

  return { parentEntity: entity, relationLabel, derivedEntities: derived };
}

async function getAuthHeaders(forceRefresh = false): Promise<Record<string, string>> {
  const user = auth.currentUser;
  if (!user) {
    throw new Error('Sign in with Google to use OSINT intelligence lookups.');
  }
  const token = await user.getIdToken(forceRefresh);
  return {
    Authorization: `Bearer ${token}`,
  };
}

async function fetchOsintJson<T>(
  url: string,
  options: { method: 'GET' | 'POST'; body?: string; fallbackError: string }
): Promise<T> {
  const makeRequest = async (forceRefresh: boolean) => {
    const authHeaders = await getAuthHeaders(forceRefresh);
    return fetch(url, {
      method: options.method,
      headers: {
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        ...authHeaders,
      },
      ...(options.body ? { body: options.body } : {}),
    });
  };

  let resp = await makeRequest(false);
  if (resp.status === 401) {
    resp = await makeRequest(true);
  }

  let payload: unknown = null;
  try {
    payload = await resp.json();
  } catch {
    // Non-JSON response
  }
  if (!resp.ok) {
    const serverErr =
      payload &&
      typeof payload === 'object' &&
      'error' in payload &&
      typeof (payload as { error?: unknown }).error === 'string'
        ? (payload as { error: string }).error
        : `${options.fallbackError} (${resp.status}).`;
    throw new Error(serverErr);
  }
  return payload as T;
}

export async function fetchOsintProviders(): Promise<OsintProviderInfo[]> {
  const payload = await fetchOsintJson<{ providers?: OsintProviderInfo[] } | null>(
    '/api/osint/providers',
    { method: 'GET', fallbackError: 'Failed to load OSINT providers' }
  );
  return Array.isArray(payload?.providers) ? payload.providers : [];
}

export async function runMultiServiceOsintLookup(
  indicatorType: OsintIndicatorType,
  value: string,
  providers?: string[]
): Promise<OsintLookupResponse> {
  return fetchOsintJson<OsintLookupResponse>('/api/osint/lookup', {
    method: 'POST',
    body: JSON.stringify({
      indicatorType,
      value,
      ...(providers && providers.length > 0 ? { providers } : {}),
    }),
    fallbackError: 'OSINT lookup failed',
  });
}
