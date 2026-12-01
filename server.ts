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

// Per-user sliding-window rate limiter (24 requests / 60s)
const userRateBuckets = new Map<string, number[]>();

function checkRateLimit(uid: string): boolean {
  const now = Date.now();
  const cutoff = now - 60_000;
  const recent = (userRateBuckets.get(uid) ?? []).filter((ts) => ts > cutoff);
  if (recent.length >= 24) {
    userRateBuckets.set(uid, recent);
    return false;
  }
  recent.push(now);
  userRateBuckets.set(uid, recent);
  return true;
}

type AuthedRequest = Request & { authUser?: VerifiedAuthUser };

async function requireAuthAndRateLimit(req: AuthedRequest, res: Response, next: NextFunction) {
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
    if (!checkRateLimit(user.uid)) {
      res.status(429).json({ error: 'Rate limit exceeded. Please wait a minute before making more AI requests.' });
      return;
    }
    req.authUser = user;
    next();
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Unauthorized request.';
    res.status(401).json({ error: msg });
  }
}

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
  return JSON.parse(text) as T;
}

function sanitizeString(val: unknown, maxLen: number): string {
  if (typeof val !== 'string') return '';
  return val.trim().slice(0, maxLen);
}

async function startServer() {
  const app = express();
  app.use(express.json({ limit: '1mb' }));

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
