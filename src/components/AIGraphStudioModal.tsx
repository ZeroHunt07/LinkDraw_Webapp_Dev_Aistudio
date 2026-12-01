import React, { useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  GitBranch,
  Loader2,
  Plus,
  Sparkles,
  Wand2,
  X,
} from 'lucide-react';
import type { GraphDocument, GraphEdge, GraphNode, NodeShape } from '../types/linkdraw';
import {
  analyzeGraphWithAi,
  generateAiDiagram,
  type AnalyzeGraphResponse,
  type GenerateDiagramResponse,
} from '../lib/aiClient';
import { makeSafeId } from '../lib/firestoreSync';
import type { DiagramImportPayload } from './DiagramStudioModal';

interface AIGraphStudioModalProps {
  boardTitle: string;
  currentGraph: GraphDocument;
  onImportDiagram: (payload: DiagramImportPayload) => void;
  onAddSuggestedNode: (spec: { label: string; shape: string; connectToNodeLabel?: string }) => void;
  onAddSuggestedEdge: (spec: { fromLabel: string; toLabel: string; label: string }) => void;
  onNotify: (msg: string) => void;
  onClose: () => void;
}

const DIAGRAM_STARTER_CHIPS = [
  'Cloud microservices architecture with API gateway, auth, cache, and database',
  'Cellular respiration stages from glycolysis to ATP synthase',
  'Incident response workflow for a ransomware alert',
  'SaaS customer onboarding and retention funnel',
];

export const AIGraphStudioModal: React.FC<AIGraphStudioModalProps> = ({
  boardTitle,
  currentGraph,
  onImportDiagram,
  onAddSuggestedNode,
  onAddSuggestedEdge,
  onNotify,
  onClose,
}) => {
  const [tab, setTab] = useState<'generate' | 'analyze'>('generate');

  // Generate Diagram State
  const [prompt, setPrompt] = useState('');
  const [genMode, setGenMode] = useState<'new' | 'expand'>('new');
  const [generating, setGenerating] = useState(false);
  const [genError, setGenError] = useState('');
  const [generated, setGenerated] = useState<GenerateDiagramResponse | null>(null);

  // Analyze Graph State
  const [focusQuestion, setFocusQuestion] = useState('');
  const [analyzing, setAnalyzing] = useState(false);
  const [analyzeError, setAnalyzeError] = useState('');
  const [analysis, setAnalysis] = useState<AnalyzeGraphResponse | null>(null);

  const handleGenerate = async () => {
    if (!prompt.trim()) return;
    setGenerating(true);
    setGenError('');
    try {
      const res = await generateAiDiagram({
        prompt: prompt.trim(),
        mode: genMode,
        existingNodes:
          genMode === 'expand'
            ? currentGraph.nodes.slice(0, 60).map((n) => ({
                id: n.id,
                text: n.text,
                shape: n.shape,
              }))
            : undefined,
      });
      setGenerated(res);
    } catch (err) {
      setGenError(err instanceof Error ? err.message : 'Unable to generate diagram.');
    } finally {
      setGenerating(false);
    }
  };

  const handleInsertGenerated = () => {
    if (!generated || generated.nodes.length === 0) return;
    const now = Date.now();
    const refToId = new Map<string, string>();
    const nodes: GraphNode[] = generated.nodes.map((spec) => {
      const id = makeSafeId('ain');
      refToId.set(spec.refId, id);
      return {
        id,
        x: spec.x,
        y: spec.y,
        w: Math.max(150, Math.min(230, spec.label.length * 7 + 52)),
        h: 62,
        text: spec.label,
        shape: (spec.shape || 'rounded') as NodeShape,
        color: spec.color || '#dbeafe',
        icon: spec.icon || '',
        iconPosition: spec.icon ? 'left' : 'inline',
        tags: spec.tags ?? [],
        metadata: { generatedBy: 'ai' },
        layer: 'Data',
        createdAt: now,
        updatedAt: now,
      };
    });

    const edges: GraphEdge[] = generated.edges
      .filter((e) => refToId.has(e.fromRef) && refToId.has(e.toRef))
      .map((e) => ({
        id: makeSafeId('aie'),
        a: refToId.get(e.fromRef)!,
        b: refToId.get(e.toRef)!,
        label: e.label || '',
        color: '#475569',
        width: 1.8,
        arrow: e.arrow || 'forward',
        type: 'curved',
        lineStyle: 'solid',
        weight: e.weight || 1,
        layer: 'Data',
        createdAt: now,
        updatedAt: now,
      }));

    onImportDiagram({
      title: prompt.trim().slice(0, 60) || 'AI Diagram',
      nodes,
      edges,
      stickies: [],
    });
    onNotify(`Inserted ${nodes.length} AI nodes and ${edges.length} connections.`);
    onClose();
  };

  const handleAnalyze = async () => {
    setAnalyzing(true);
    setAnalyzeError('');
    try {
      const res = await analyzeGraphWithAi({
        boardTitle,
        nodes: currentGraph.nodes.slice(0, 150).map((n) => ({
          id: n.id,
          text: n.text,
          shape: n.shape,
          tags: n.tags ?? [],
        })),
        edges: currentGraph.edges.slice(0, 250).map((e) => ({
          a: e.a,
          b: e.b,
          label: e.label,
          weight: e.weight,
        })),
        focusQuestion: focusQuestion.trim() || undefined,
      });
      setAnalysis(res);
    } catch (err) {
      setAnalyzeError(err instanceof Error ? err.message : 'Unable to analyze graph.');
    } finally {
      setAnalyzing(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
      <div className="w-full max-w-2xl max-h-[90vh] flex flex-col bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-xl overflow-hidden text-slate-900 dark:text-slate-100 shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-slate-200 dark:border-slate-800">
          <div className="flex items-center gap-2">
            <div className="w-7 h-7 rounded-lg bg-blue-600 text-white flex items-center justify-center">
              <Sparkles className="w-4 h-4" />
            </div>
            <div>
              <h2 className="text-sm font-semibold">AI Graph Studio</h2>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                Generate structured diagrams or analyze topology on the active page
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Mode Switcher */}
        <div className="px-5 pt-3 pb-2 border-b border-slate-100 dark:border-slate-800 flex items-center gap-2">
          <button
            type="button"
            onClick={() => setTab('generate')}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
              tab === 'generate'
                ? 'bg-blue-600 text-white'
                : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700'
            }`}
          >
            <Wand2 className="w-3.5 h-3.5" />
            Generate Diagram
          </button>
          <button
            type="button"
            onClick={() => setTab('analyze')}
            className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
              tab === 'analyze'
                ? 'bg-blue-600 text-white'
                : 'bg-slate-100 dark:bg-slate-800 text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700'
            }`}
          >
            <GitBranch className="w-3.5 h-3.5" />
            Analyze Active Graph ({currentGraph.nodes.length}N)
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-5 space-y-4 text-xs">
          {tab === 'generate' && (
            <>
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <label className="font-medium text-slate-600 dark:text-slate-300">
                    Describe what you want to diagram
                  </label>
                  {currentGraph.nodes.length > 0 && (
                    <div className="inline-flex rounded-lg border border-slate-200 dark:border-slate-700 overflow-hidden">
                      <button
                        type="button"
                        onClick={() => setGenMode('new')}
                        className={`px-2.5 py-1 text-[11px] font-medium ${
                          genMode === 'new'
                            ? 'bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900'
                            : 'text-slate-600 dark:text-slate-300'
                        }`}
                      >
                        Standalone
                      </button>
                      <button
                        type="button"
                        onClick={() => setGenMode('expand')}
                        className={`px-2.5 py-1 text-[11px] font-medium ${
                          genMode === 'expand'
                            ? 'bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900'
                            : 'text-slate-600 dark:text-slate-300'
                        }`}
                      >
                        Build Around Existing
                      </button>
                    </div>
                  )}
                </div>

                <textarea
                  rows={3}
                  value={prompt}
                  onChange={(e) => setPrompt(e.target.value)}
                  placeholder="e.g. Kubernetes payment checkout pipeline with WAF, Auth service, Kafka queue, Postgres, and Stripe webhook handler..."
                  className="w-full p-3 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 text-xs focus:outline-none focus:ring-2 focus:ring-blue-500/30"
                />

                <div className="flex flex-wrap gap-1.5">
                  {DIAGRAM_STARTER_CHIPS.map((chip) => (
                    <button
                      key={chip}
                      type="button"
                      onClick={() => setPrompt(chip)}
                      className="px-2 py-1 rounded-md border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 text-[11px] text-slate-600 dark:text-slate-300 hover:border-blue-400 text-left"
                    >
                      {chip}
                    </button>
                  ))}
                </div>
              </div>

              <div className="flex items-center justify-end">
                <button
                  type="button"
                  disabled={generating || !prompt.trim()}
                  onClick={() => void handleGenerate()}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 text-white font-medium disabled:opacity-45 whitespace-nowrap shrink-0"
                >
                  {generating ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Sparkles className="w-3.5 h-3.5" />
                  )}
                  {generating ? 'Generating Diagram...' : 'Generate Diagram'}
                </button>
              </div>

              {genError && (
                <div className="p-3 rounded-lg bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900 text-red-700 dark:text-red-300 flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{genError}</span>
                </div>
              )}

              {generated && (
                <div className="p-4 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 space-y-3">
                  <div className="flex items-start justify-between gap-3">
                    <div>
                      <div className="font-semibold text-sm flex items-center gap-1.5 text-emerald-700 dark:text-emerald-400">
                        <CheckCircle2 className="w-4 h-4" />
                        Ready to Insert ({generated.nodes.length} nodes · {generated.edges.length} links)
                      </div>
                      <p className="text-slate-600 dark:text-slate-300 mt-1">{generated.summary}</p>
                    </div>
                    <button
                      type="button"
                      onClick={handleInsertGenerated}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white font-semibold whitespace-nowrap shrink-0"
                    >
                      <Plus className="w-3.5 h-3.5" />
                      Add to Canvas
                    </button>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 max-h-48 overflow-y-auto pt-1">
                    {generated.nodes.map((n) => (
                      <div
                        key={n.refId}
                        className="flex items-center gap-2 px-2.5 py-1.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900"
                      >
                        <span
                          className="w-3 h-3 rounded border border-slate-300 shrink-0"
                          style={{ backgroundColor: n.color }}
                        />
                        <span className="truncate font-medium">
                          {n.icon ? `${n.icon} ` : ''}
                          {n.label}
                        </span>
                        <span className="ml-auto text-[10px] font-mono text-slate-400">
                          {n.shape}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}

          {tab === 'analyze' && (
            <>
              <div className="space-y-2">
                <label className="block font-medium text-slate-600 dark:text-slate-300">
                  Optional focus question for the AI analyst
                </label>
                <div className="flex flex-col sm:flex-row gap-2">
                  <input
                    type="text"
                    value={focusQuestion}
                    onChange={(e) => setFocusQuestion(e.target.value)}
                    placeholder="e.g. Where are single points of failure, or what components are missing?"
                    className="flex-1 px-3 py-2 rounded-lg border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 focus:outline-none focus:ring-2 focus:ring-blue-500/30"
                  />
                  <button
                    type="button"
                    disabled={analyzing || currentGraph.nodes.length === 0}
                    onClick={() => void handleAnalyze()}
                    className="inline-flex items-center justify-center gap-1.5 px-4 py-2 rounded-lg bg-blue-600 hover:bg-blue-700 text-white font-medium disabled:opacity-45 whitespace-nowrap shrink-0"
                  >
                    {analyzing ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Sparkles className="w-3.5 h-3.5" />
                    )}
                    {analyzing ? 'Analyzing...' : 'Analyze Graph'}
                  </button>
                </div>
              </div>

              {analyzeError && (
                <div className="p-3 rounded-lg bg-red-50 dark:bg-red-950/30 border border-red-200 dark:border-red-900 text-red-700 dark:text-red-300 flex items-start gap-2">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{analyzeError}</span>
                </div>
              )}

              {analysis && (
                <div className="space-y-4">
                  <div className="p-3.5 rounded-xl bg-blue-50/70 dark:bg-blue-950/30 border border-blue-200 dark:border-blue-900 space-y-1">
                    <div className="font-semibold text-blue-800 dark:text-blue-300">
                      Executive Summary
                    </div>
                    <p className="text-slate-700 dark:text-slate-200 leading-relaxed">
                      {analysis.executiveSummary}
                    </p>
                  </div>

                  {analysis.keyFindings.length > 0 && (
                    <div className="p-3.5 rounded-xl border border-slate-200 dark:border-slate-800 space-y-1.5">
                      <div className="font-semibold">Key Structural Findings</div>
                      <ul className="list-disc pl-4 space-y-1 text-slate-600 dark:text-slate-300">
                        {analysis.keyFindings.map((f, idx) => (
                          <li key={idx}>{f}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {analysis.bottlenecksAndRisks.length > 0 && (
                    <div className="p-3.5 rounded-xl border border-amber-200 dark:border-amber-900/60 bg-amber-50/50 dark:bg-amber-950/20 space-y-1.5">
                      <div className="font-semibold text-amber-800 dark:text-amber-300">
                        Bottlenecks &amp; Risks
                      </div>
                      <ul className="list-disc pl-4 space-y-1 text-slate-700 dark:text-slate-300">
                        {analysis.bottlenecksAndRisks.map((r, idx) => (
                          <li key={idx}>{r}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {analysis.suggestedNodes.length > 0 && (
                    <div className="space-y-2">
                      <div className="font-semibold">Suggested Missing Nodes</div>
                      <div className="space-y-1.5">
                        {analysis.suggestedNodes.map((sn, idx) => (
                          <div
                            key={idx}
                            className="flex items-center justify-between gap-3 p-2.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950"
                          >
                            <div className="min-w-0">
                              <div className="font-medium truncate">
                                {sn.label}{' '}
                                <span className="text-[10px] font-mono text-slate-400">
                                  ({sn.shape})
                                </span>
                              </div>
                              <div className="text-[11px] text-slate-500 dark:text-slate-400">
                                {sn.reason}
                                {sn.connectToNodeLabel ? ` · Links to ${sn.connectToNodeLabel}` : ''}
                              </div>
                            </div>
                            <button
                              type="button"
                              onClick={() => onAddSuggestedNode(sn)}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 text-[11px] font-medium whitespace-nowrap shrink-0"
                            >
                              <Plus className="w-3 h-3" />
                              Add Node
                            </button>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {analysis.suggestedLinks.length > 0 && (
                    <div className="space-y-2">
                      <div className="font-semibold">Suggested Connections</div>
                      <div className="space-y-1.5">
                        {analysis.suggestedLinks.map((sl, idx) => (
                          <div
                            key={idx}
                            className="flex items-center justify-between gap-3 p-2.5 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950"
                          >
                            <div className="min-w-0">
                              <div className="font-medium truncate">
                                {sl.fromLabel} → {sl.toLabel}{' '}
                                {sl.label && (
                                  <span className="text-[11px] text-blue-600 dark:text-blue-400">
                                    ({sl.label})
                                  </span>
                                )}
                              </div>
                              <div className="text-[11px] text-slate-500 dark:text-slate-400">
                                {sl.reason}
                              </div>
                            </div>
                            <button
                              type="button"
                              onClick={() => onAddSuggestedEdge(sl)}
                              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-200 dark:hover:bg-slate-800 text-[11px] font-medium whitespace-nowrap shrink-0"
                            >
                              <Plus className="w-3 h-3" />
                              Connect
                            </button>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
};
