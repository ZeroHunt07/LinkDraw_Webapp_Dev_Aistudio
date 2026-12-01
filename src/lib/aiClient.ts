import { auth } from './firebase';
import type {
  OsintIndicatorType,
  OsintLookupResponse,
  OsintProviderResult,
} from './osint';

export interface GeneratedDiagramNodeSpec {
  refId: string;
  label: string;
  shape: string;
  color: string;
  icon: string;
  tags: string[];
  x: number;
  y: number;
}

export interface GeneratedDiagramEdgeSpec {
  fromRef: string;
  toRef: string;
  label: string;
  arrow: 'forward' | 'backward' | 'both' | 'none';
  weight: number;
}

export interface GenerateDiagramResponse {
  summary: string;
  nodes: GeneratedDiagramNodeSpec[];
  edges: GeneratedDiagramEdgeSpec[];
}

export interface AnalyzeGraphResponse {
  executiveSummary: string;
  keyFindings: string[];
  bottlenecksAndRisks: string[];
  suggestedNodes: {
    label: string;
    shape: string;
    reason: string;
    connectToNodeLabel: string;
  }[];
  suggestedLinks: {
    fromLabel: string;
    toLabel: string;
    label: string;
    reason: string;
  }[];
}

export interface FormulaAssistResponse {
  explanation: string;
  updates: { cell: string; value: string }[];
}

export interface NotesAssistResponse {
  resultText: string;
  checklistItems: string[];
  suggestedTags: string[];
  extractedNodes: {
    label: string;
    shape: string;
    tags: string[];
  }[];
}

async function callAiEndpoint<TReq, TRes>(endpoint: string, body: TReq): Promise<TRes> {
  const user = auth.currentUser;
  if (!user) {
    throw new Error('Sign in with Google to use AI features.');
  }
  const serializedBody = JSON.stringify(body);
  const makeRequest = async (forceRefresh: boolean) => {
    const token = await user.getIdToken(forceRefresh);
    return fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: serializedBody,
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
      payload && typeof payload === 'object' && 'error' in payload && typeof (payload as { error?: unknown }).error === 'string'
        ? (payload as { error: string }).error
        : `AI request failed (${resp.status}).`;
    throw new Error(serverErr);
  }
  return payload as TRes;
}

export function generateAiDiagram(req: {
  prompt: string;
  mode?: 'new' | 'expand';
  existingNodes?: { id: string; text: string; shape: string }[];
}): Promise<GenerateDiagramResponse> {
  return callAiEndpoint('/api/ai/generate-diagram', req);
}

export function analyzeGraphWithAi(req: {
  boardTitle: string;
  nodes: { id: string; text: string; shape: string; tags: string[] }[];
  edges: { a: string; b: string; label: string; weight: number }[];
  focusQuestion?: string;
}): Promise<AnalyzeGraphResponse> {
  return callAiEndpoint('/api/ai/analyze-graph', req);
}

export function assistFormulasWithAi(req: {
  prompt: string;
  selectedCell: string;
  existingCells: Record<string, string>;
  graphNodes: string[];
}): Promise<FormulaAssistResponse> {
  return callAiEndpoint('/api/ai/formula-assist', req);
}

export interface ImageAnalysisResponse {
  extractedText: string;
  suggestedCaption: string;
  visualSummary: string;
  osintClues: string[];
  detectedIndicators: {
    type: OsintIndicatorType | 'phone';
    value: string;
  }[];
  suggestedTags: string[];
}

export interface OsintAssistResponse {
  executiveBrief: string;
  riskAssessment: string;
  corroboratedFindings: string[];
  recommendedPivots: {
    indicatorType: OsintIndicatorType;
    value: string;
    reason: string;
  }[];
  searchQueries: {
    platform: string;
    query: string;
    purpose: string;
  }[];
  suggestedNodes: {
    label: string;
    shape: string;
    reason: string;
    tags: string[];
  }[];
  webSources?: {
    title: string;
    url: string;
  }[];
  autoLookup?: OsintLookupResponse;
}

export function assistNoteWithAi(req: {
  action: 'summarize' | 'checklist' | 'expand' | 'extract_entities';
  title: string;
  body: string;
}): Promise<NotesAssistResponse> {
  return callAiEndpoint('/api/ai/notes-assist', req);
}

export function analyzeImageWithAi(req: {
  imageDataUrl: string;
  task: 'extract_text' | 'describe' | 'osint_scan';
  hint?: string;
}): Promise<ImageAnalysisResponse> {
  return callAiEndpoint('/api/ai/analyze-image', req);
}

export function assistOsintWithAi(req: {
  question?: string;
  extractedText?: string;
  indicator?: { type: string; value: string } | null;
  providerResults?: OsintProviderResult[];
  graphNodes?: string[];
  useWebSearch?: boolean;
}): Promise<OsintAssistResponse> {
  return callAiEndpoint('/api/ai/osint-assist', req);
}
