import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  BarChart3,
  Check,
  Eye,
  EyeOff,
  FileSpreadsheet,
  Film,
  ImagePlus,
  LineChart,
  PieChart,
  Play,
  Plus,
  ScatterChart,
  Table as TableIcon,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import type { ChartData, ChartDataPoint, ChartType, GraphNode, TableData } from '../types/linkdraw';
import {
  CHART_PALETTE,
  captureVideoPosterAndMeta,
  chartShapeFromType,
  chartTypeFromShape,
  compressImageFileToDataUrl,
  getDefaultChartData,
  getLocalMediaObjectUrl,
  isLocalMediaUri,
  parseCsvToChartPoints,
  parseCsvToTableData,
  parseEmbedVideoUrl,
} from '../lib/mediaStore';
import { makeSafeId } from '../lib/firestoreSync';
import { drawNodeShape } from '../lib/canvasRenderer';

export type MediaDataTab = 'photo' | 'video' | 'table' | 'chart';

interface MediaDataStudioModalProps {
  mode: 'insert' | 'edit';
  initialTab?: MediaDataTab;
  editingNode?: GraphNode | null;
  defaultCenter: { x: number; y: number };
  onInsertNode: (node: GraphNode) => void;
  onUpdateNode: (node: GraphNode) => void;
  onClose: () => void;
  onNotify?: (msg: string) => void;
}

const DEFAULT_TABLE: TableData = {
  headers: ['Metric', 'Current', 'Target'],
  rows: [
    ['Throughput', '120/s', '180/s'],
    ['Latency p95', '42 ms', '30 ms'],
    ['Uptime', '99.9%', '99.99%'],
  ],
};

export const MediaDataStudioModal: React.FC<MediaDataStudioModalProps> = ({
  mode,
  initialTab = 'photo',
  editingNode,
  defaultCenter,
  onInsertNode,
  onUpdateNode,
  onClose,
  onNotify,
}) => {
  const resolvedInitialTab: MediaDataTab = useMemo(() => {
    if (mode === 'edit' && editingNode) {
      if (editingNode.shape === 'image') return 'photo';
      if (editingNode.shape === 'video') return 'video';
      if (editingNode.shape === 'table') return 'table';
      if (
        editingNode.shape === 'bar_chart' ||
        editingNode.shape === 'line_chart' ||
        editingNode.shape === 'pie_chart' ||
        editingNode.shape === 'scatter_plot'
      ) {
        return 'chart';
      }
    }
    return initialTab;
  }, [mode, editingNode, initialTab]);

  const [activeTab, setActiveTab] = useState<MediaDataTab>(resolvedInitialTab);

  // --- Photo state ---
  const [photoUrl, setPhotoUrl] = useState<string>(
    editingNode?.shape === 'image' ? editingNode.mediaUrl ?? '' : ''
  );
  const [photoCaption, setPhotoCaption] = useState<string>(
    editingNode?.shape === 'image' ? editingNode.text ?? '' : ''
  );
  const [photoFit, setPhotoFit] = useState<'cover' | 'contain'>(
    editingNode?.mediaFit ?? 'cover'
  );
  const [photoWidth, setPhotoWidth] = useState<number>(
    editingNode?.shape === 'image' ? editingNode.w : 260
  );
  const [photoHeight, setPhotoHeight] = useState<number>(
    editingNode?.shape === 'image' ? editingNode.h : 180
  );
  const [photoStats, setPhotoStats] = useState<string>('');
  const [photoProcessing, setPhotoProcessing] = useState(false);
  const [photoPreviewResolved, setPhotoPreviewResolved] = useState<string>('');
  const [photoBlurred, setPhotoBlurred] = useState<boolean>(
    editingNode?.shape === 'image' ? Boolean(editingNode.mediaBlurred) : false
  );
  const [photoPeekPreview, setPhotoPeekPreview] = useState(false);

  // --- Video state ---
  const [videoUrl, setVideoUrl] = useState<string>(
    editingNode?.shape === 'video' ? editingNode.mediaUrl ?? '' : ''
  );
  const [videoPoster, setVideoPoster] = useState<string>(
    editingNode?.shape === 'video' ? editingNode.mediaPoster ?? '' : ''
  );
  const [videoTitle, setVideoTitle] = useState<string>(
    editingNode?.shape === 'video' ? editingNode.text ?? 'Video Clip' : 'Video Clip'
  );
  const [videoDuration, setVideoDuration] = useState<string>(
    editingNode?.shape === 'video' ? editingNode.mediaDuration ?? '' : ''
  );
  const [videoWidth, setVideoWidth] = useState<number>(
    editingNode?.shape === 'video' ? editingNode.w : 280
  );
  const [videoHeight, setVideoHeight] = useState<number>(
    editingNode?.shape === 'video' ? editingNode.h : 176
  );
  const [videoProcessing, setVideoProcessing] = useState(false);
  const [videoPreviewSrc, setVideoPreviewSrc] = useState<string>('');
  const [videoTestPlay, setVideoTestPlay] = useState(false);
  const [videoPosterBlurred, setVideoPosterBlurred] = useState<boolean>(
    editingNode?.shape === 'video' ? Boolean(editingNode.mediaBlurred) : false
  );

  // --- Table state ---
  const [tableTitle, setTableTitle] = useState<string>(
    editingNode?.shape === 'table' ? editingNode.text || 'Data Table' : 'Data Table'
  );
  const [tableHeaders, setTableHeaders] = useState<string[]>(() =>
    editingNode?.tableData?.headers?.length
      ? [...editingNode.tableData.headers]
      : [...DEFAULT_TABLE.headers]
  );
  const [tableRows, setTableRows] = useState<string[][]>(() =>
    editingNode?.tableData?.rows?.length
      ? editingNode.tableData.rows.map((r) => [...r])
      : DEFAULT_TABLE.rows.map((r) => [...r])
  );
  const [tableWidth, setTableWidth] = useState<number>(
    editingNode?.shape === 'table' ? editingNode.w : 280
  );
  const [tableHeight, setTableHeight] = useState<number>(
    editingNode?.shape === 'table' ? editingNode.h : 168
  );
  const [showTableCsvBox, setShowTableCsvBox] = useState(false);
  const [tableCsvText, setTableCsvText] = useState('');

  // --- Chart state ---
  const initialChartType: ChartType = useMemo(() => {
    if (editingNode?.chartData?.chartType) return editingNode.chartData.chartType;
    if (editingNode) return chartTypeFromShape(editingNode.shape);
    return 'bar';
  }, [editingNode]);

  const [chartData, setChartData] = useState<ChartData>(() => {
    if (editingNode?.chartData && editingNode.chartData.points.length > 0) {
      return {
        ...editingNode.chartData,
        points: editingNode.chartData.points.map((p) => ({ ...p })),
      };
    }
    return getDefaultChartData(initialChartType, editingNode?.text);
  });
  const [chartColor, setChartColor] = useState<string>(editingNode?.color ?? '#ffffff');
  const [chartWidth, setChartWidth] = useState<number>(
    editingNode &&
      (editingNode.shape === 'bar_chart' ||
        editingNode.shape === 'line_chart' ||
        editingNode.shape === 'pie_chart' ||
        editingNode.shape === 'scatter_plot')
      ? Math.max(220, editingNode.w)
      : 280
  );
  const [chartHeight, setChartHeight] = useState<number>(
    editingNode &&
      (editingNode.shape === 'bar_chart' ||
        editingNode.shape === 'line_chart' ||
        editingNode.shape === 'pie_chart' ||
        editingNode.shape === 'scatter_plot')
      ? Math.max(150, editingNode.h)
      : 190
  );
  const [showChartCsvBox, setShowChartCsvBox] = useState(false);
  const [chartCsvText, setChartCsvText] = useState('');

  const chartPreviewCanvasRef = useRef<HTMLCanvasElement | null>(null);

  // Resolve idb:// preview URL for Photo
  useEffect(() => {
    let cancelled = false;
    if (!photoUrl) {
      setPhotoPreviewResolved('');
      return;
    }
    if (isLocalMediaUri(photoUrl)) {
      void getLocalMediaObjectUrl(photoUrl).then((resolved) => {
        if (!cancelled) setPhotoPreviewResolved(resolved ?? '');
      });
    } else {
      setPhotoPreviewResolved(photoUrl);
    }
    return () => {
      cancelled = true;
    };
  }, [photoUrl]);

  // Resolve idb:// preview URL for Video
  useEffect(() => {
    let cancelled = false;
    setVideoTestPlay(false);
    if (!videoUrl) {
      setVideoPreviewSrc('');
      return;
    }
    if (isLocalMediaUri(videoUrl)) {
      void getLocalMediaObjectUrl(videoUrl).then((resolved) => {
        if (!cancelled) setVideoPreviewSrc(resolved ?? '');
      });
    } else {
      setVideoPreviewSrc(videoUrl);
    }
    return () => {
      cancelled = true;
    };
  }, [videoUrl]);

  // Live canvas preview for Chart tab
  useEffect(() => {
    if (activeTab !== 'chart') return;
    const canvas = chartPreviewCanvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = window.devicePixelRatio || 1;
    const cssW = 300;
    const cssH = 196;
    canvas.width = cssW * dpr;
    canvas.height = cssH * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);

    const previewNode: GraphNode = {
      id: 'preview_chart',
      x: cssW / 2,
      y: cssH / 2,
      w: cssW - 16,
      h: cssH - 16,
      text: chartData.title || 'Chart',
      shape: chartShapeFromType(chartData.chartType),
      color: chartColor || '#ffffff',
      borderColor: '#cbd5e1',
      borderWidth: 1.5,
      filled: true,
      tags: [],
      metadata: {},
      layer: 'Data',
      chartData,
    };
    drawNodeShape(ctx, previewNode, previewNode.color, '#94a3b8');
  }, [activeTab, chartData, chartColor]);

  const handlePhotoFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setPhotoProcessing(true);
    try {
      const res = await compressImageFileToDataUrl(file);
      setPhotoUrl(res.dataUrl);
      const ratio = res.width / Math.max(1, res.height);
      const targetW = Math.min(340, Math.max(180, Math.round(220 * Math.min(1.5, Math.max(0.8, ratio)))));
      const targetH = Math.min(280, Math.max(140, Math.round(targetW / Math.max(0.5, ratio))));
      if (mode === 'insert') {
        setPhotoWidth(targetW);
        setPhotoHeight(targetH);
      }
      setPhotoStats(
        `${res.width}×${res.height} · ~${res.approxKb} KB${res.storedLocally ? ' (local)' : ' (cloud-ready)'}`
      );
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : 'Unable to load image file.');
    } finally {
      setPhotoProcessing(false);
    }
  };

  const handleVideoFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setVideoProcessing(true);
    try {
      const res = await captureVideoPosterAndMeta(file);
      setVideoUrl(res.mediaUri);
      if (res.posterDataUrl) setVideoPoster(res.posterDataUrl);
      if (res.durationLabel) setVideoDuration(res.durationLabel);
      if (!videoTitle || videoTitle === 'Video Clip') {
        setVideoTitle(file.name.replace(/\.[^.]+$/, '').slice(0, 60));
      }
      if (mode === 'insert' && res.width && res.height) {
        const ratio = res.width / Math.max(1, res.height);
        setVideoWidth(280);
        setVideoHeight(Math.max(140, Math.min(260, Math.round(280 / Math.max(0.7, ratio)))));
      }
      onNotify?.('Video attached locally with thumbnail preview.');
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : 'Unable to process video file.');
    } finally {
      setVideoProcessing(false);
    }
  };

  const parsedVideo = useMemo(() => parseEmbedVideoUrl(videoUrl), [videoUrl]);

  const handleSubmit = () => {
    const now = Date.now();

    if (activeTab === 'photo') {
      const cleanUrl = photoUrl.trim();
      if (!cleanUrl) {
        onNotify?.('Add an image file or paste an image URL first.');
        return;
      }
      if (mode === 'edit' && editingNode) {
        onUpdateNode({
          ...editingNode,
          shape: 'image',
          text: photoCaption.trim(),
          w: photoWidth,
          h: photoHeight,
          mediaUrl: cleanUrl,
          mediaFit: photoFit,
          mediaBlurred: photoBlurred || undefined,
          updatedAt: now,
        });
      } else {
        onInsertNode({
          id: makeSafeId('n'),
          x: defaultCenter.x,
          y: defaultCenter.y,
          w: photoWidth,
          h: photoHeight,
          text: photoCaption.trim(),
          shape: 'image',
          color: '#ffffff',
          borderColor: '#94a3b8',
          borderWidth: 1.5,
          mediaUrl: cleanUrl,
          mediaFit: photoFit,
          ...(photoBlurred ? { mediaBlurred: true } : {}),
          tags: [],
          metadata: {},
          layer: 'Data',
          createdAt: now,
          updatedAt: now,
        });
      }
      onClose();
      return;
    }

    if (activeTab === 'video') {
      const cleanUrl = videoUrl.trim();
      if (!cleanUrl) {
        onNotify?.('Paste a YouTube/Vimeo/MP4 URL or upload a local video file first.');
        return;
      }
      const effectivePoster = videoPoster.trim() || parsedVideo.posterUrl || undefined;
      if (mode === 'edit' && editingNode) {
        onUpdateNode({
          ...editingNode,
          shape: 'video',
          text: videoTitle.trim() || 'Video',
          w: videoWidth,
          h: videoHeight,
          mediaUrl: cleanUrl,
          mediaPoster: effectivePoster,
          mediaDuration: videoDuration.trim() || undefined,
          mediaBlurred: videoPosterBlurred || undefined,
          updatedAt: now,
        });
      } else {
        onInsertNode({
          id: makeSafeId('n'),
          x: defaultCenter.x,
          y: defaultCenter.y,
          w: videoWidth,
          h: videoHeight,
          text: videoTitle.trim() || 'Video',
          shape: 'video',
          color: '#0f172a',
          borderColor: '#334155',
          borderWidth: 1.5,
          mediaUrl: cleanUrl,
          mediaPoster: effectivePoster,
          mediaDuration: videoDuration.trim() || undefined,
          ...(videoPosterBlurred ? { mediaBlurred: true } : {}),
          tags: [],
          metadata: {},
          layer: 'Data',
          createdAt: now,
          updatedAt: now,
        });
      }
      onClose();
      return;
    }

    if (activeTab === 'table') {
      const safeHeaders = tableHeaders.length > 0 ? tableHeaders : ['Col 1'];
      const safeRows = tableRows.map((r) => safeHeaders.map((_, idx) => r[idx] ?? ''));
      const nextTableData: TableData = { headers: safeHeaders, rows: safeRows };
      if (mode === 'edit' && editingNode) {
        onUpdateNode({
          ...editingNode,
          shape: 'table',
          text: tableTitle.trim() || 'Data Table',
          w: tableWidth,
          h: tableHeight,
          tableData: nextTableData,
          updatedAt: now,
        });
      } else {
        onInsertNode({
          id: makeSafeId('n'),
          x: defaultCenter.x,
          y: defaultCenter.y,
          w: tableWidth,
          h: tableHeight,
          text: tableTitle.trim() || 'Data Table',
          shape: 'table',
          color: '#ffffff',
          borderColor: '#94a3b8',
          borderWidth: 1.5,
          tableData: nextTableData,
          tags: [],
          metadata: {},
          layer: 'Data',
          createdAt: now,
          updatedAt: now,
        });
      }
      onClose();
      return;
    }

    // Chart / Graph tab
    const cleanPoints: ChartDataPoint[] = chartData.points
      .filter((p) => p.label.trim() || Number.isFinite(Number(p.value)))
      .map((p, idx) => ({
        label: p.label.trim() || `Item ${idx + 1}`,
        value: Number.isFinite(Number(p.value)) ? Number(p.value) : 0,
        ...(chartData.chartType === 'scatter'
          ? { x: Number.isFinite(Number(p.x)) ? Number(p.x) : idx + 1 }
          : {}),
        color: p.color || CHART_PALETTE[idx % CHART_PALETTE.length],
      }));

    if (cleanPoints.length === 0) {
      onNotify?.('Add at least one data point to the chart.');
      return;
    }

    const nextChartData: ChartData = {
      ...chartData,
      title: (chartData.title ?? '').trim() || 'Chart',
      points: cleanPoints,
    };
    const nextShape = chartShapeFromType(nextChartData.chartType);

    if (mode === 'edit' && editingNode) {
      onUpdateNode({
        ...editingNode,
        shape: nextShape,
        text: nextChartData.title || editingNode.text,
        color: chartColor,
        w: chartWidth,
        h: chartHeight,
        chartData: nextChartData,
        updatedAt: now,
      });
    } else {
      onInsertNode({
        id: makeSafeId('n'),
        x: defaultCenter.x,
        y: defaultCenter.y,
        w: chartWidth,
        h: chartHeight,
        text: nextChartData.title || 'Chart',
        shape: nextShape,
        color: chartColor,
        borderColor: '#64748b',
        borderWidth: 1.5,
        filled: true,
        chartData: nextChartData,
        tags: [],
        metadata: {},
        layer: 'Data',
        createdAt: now,
        updatedAt: now,
      });
    }
    onClose();
  };

  const tabItems: { id: MediaDataTab; label: string; icon: React.ComponentType<{ className?: string }> }[] = [
    { id: 'photo', label: 'Photo', icon: ImagePlus },
    { id: 'video', label: 'Video', icon: Film },
    { id: 'table', label: 'Table', icon: TableIcon },
    { id: 'chart', label: 'Graph / Chart', icon: BarChart3 },
  ];

  return (
    <div className="fixed inset-0 z-50 bg-black/55 backdrop-blur-[1px] flex items-center justify-center p-3 sm:p-4">
      <div className="w-full max-w-3xl max-h-[92vh] flex flex-col bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl overflow-hidden text-slate-900 dark:text-slate-100">
        {/* Header */}
        <div className="flex items-center justify-between px-5 py-3.5 border-b border-slate-200 dark:border-slate-800">
          <div className="flex items-center gap-2.5">
            <span className="p-1.5 rounded-lg bg-blue-50 dark:bg-blue-950/50 text-blue-600 dark:text-blue-400">
              {activeTab === 'photo' ? (
                <ImagePlus className="w-4 h-4" />
              ) : activeTab === 'video' ? (
                <Film className="w-4 h-4" />
              ) : activeTab === 'table' ? (
                <TableIcon className="w-4 h-4" />
              ) : (
                <BarChart3 className="w-4 h-4" />
              )}
            </span>
            <div>
              <h2 className="text-sm font-semibold">
                {mode === 'edit'
                  ? activeTab === 'photo'
                    ? 'Edit Photo'
                    : activeTab === 'video'
                    ? 'Edit Video'
                    : activeTab === 'table'
                    ? 'Edit Table Data'
                    : 'Edit Graph / Chart Data'
                  : 'Insert Media, Table or Graph'}
              </h2>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                {activeTab === 'photo'
                  ? 'Upload an image file or paste an image URL directly onto the canvas'
                  : activeTab === 'video'
                  ? 'Embed YouTube, Vimeo, direct MP4 URL, or attach a local video'
                  : activeTab === 'table'
                  ? 'Edit rows, columns, headers, or paste CSV spreadsheet data'
                  : 'Configure chart type, labels, series colors, and live data points'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 dark:hover:text-slate-200 hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Mode Tabs (shown in insert mode, or allow switching between table/chart/media if desired in insert) */}
        {mode === 'insert' && (
          <div className="flex items-center gap-1 px-5 py-2 border-b border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/50 overflow-x-auto">
            {tabItems.map((tab) => {
              const Icon = tab.icon;
              const active = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setActiveTab(tab.id)}
                  className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition-colors whitespace-nowrap shrink-0 ${
                    active
                      ? 'bg-blue-600 text-white shadow-xs'
                      : 'text-slate-600 dark:text-slate-300 hover:bg-white dark:hover:bg-slate-800'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" />
                  <span>{tab.label}</span>
                </button>
              );
            })}
          </div>
        )}

        {/* Body */}
        <div className="flex-1 overflow-y-auto p-5 space-y-4">
          {/* PHOTO TAB */}
          {activeTab === 'photo' && (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="space-y-3">
                <label className="flex flex-col items-center justify-center gap-2 p-4 rounded-xl border-2 border-dashed border-slate-300 dark:border-slate-700 hover:border-blue-500 bg-slate-50/70 dark:bg-slate-950/40 cursor-pointer transition-colors">
                  <Upload className="w-5 h-5 text-blue-600" />
                  <span className="text-xs font-medium">
                    {photoProcessing ? 'Compressing image...' : 'Upload Photo from Device'}
                  </span>
                  <span className="text-[11px] text-slate-500">
                    PNG, JPG, WebP, GIF · auto-optimized for fast sync
                  </span>
                  <input
                    type="file"
                    accept="image/*"
                    onChange={handlePhotoFile}
                    className="hidden"
                  />
                </label>
                {photoStats && (
                  <p className="text-[11px] text-emerald-600 dark:text-emerald-400 font-mono">
                    Ready: {photoStats}
                  </p>
                )}

                <div>
                  <label className="block text-xs font-medium mb-1">Or Image URL</label>
                  <input
                    type="url"
                    value={isLocalMediaUri(photoUrl) ? '' : photoUrl}
                    placeholder="https://example.com/diagram.png"
                    onChange={(e) => {
                      setPhotoStats('');
                      setPhotoUrl(e.target.value);
                    }}
                    className="w-full px-3 py-2 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium mb-1">Caption (optional)</label>
                  <input
                    type="text"
                    value={photoCaption}
                    placeholder="Figure 1: System Architecture"
                    onChange={(e) => setPhotoCaption(e.target.value)}
                    className="w-full px-3 py-2 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                  />
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-medium mb-1">Image Fit</label>
                    <div className="grid grid-cols-2 gap-1">
                      {(['cover', 'contain'] as const).map((fit) => (
                        <button
                          key={fit}
                          type="button"
                          onClick={() => setPhotoFit(fit)}
                          className={`py-1.5 text-xs font-medium rounded-lg border capitalize ${
                            photoFit === fit
                              ? 'bg-blue-600 border-blue-600 text-white'
                              : 'border-slate-200 dark:border-slate-700'
                          }`}
                        >
                          {fit}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div>
                    <label className="block text-xs font-medium mb-1">Card Size</label>
                    <select
                      value={`${photoWidth}x${photoHeight}`}
                      onChange={(e) => {
                        const [nw, nh] = e.target.value.split('x').map(Number);
                        if (nw && nh) {
                          setPhotoWidth(nw);
                          setPhotoHeight(nh);
                        }
                      }}
                      className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                    >
                      <option value="200x150">Compact (200×150)</option>
                      <option value="260x180">Card (260×180)</option>
                      <option value="340x220">Wide (340×220)</option>
                      <option value="240x240">Square (240×240)</option>
                      <option value={`${photoWidth}x${photoHeight}`}>
                        Current ({Math.round(photoWidth)}×{Math.round(photoHeight)})
                      </option>
                    </select>
                  </div>
                </div>

                <label className="flex items-center justify-between gap-2 p-2.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 cursor-pointer">
                  <div className="flex items-center gap-2 min-w-0">
                    <EyeOff className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
                    <span className="text-xs font-medium">Blur photo by default on canvas</span>
                  </div>
                  <input
                    type="checkbox"
                    checked={photoBlurred}
                    onChange={(e) => setPhotoBlurred(e.target.checked)}
                    className="w-4 h-4 accent-amber-600 shrink-0"
                  />
                </label>
              </div>

              <div className="flex flex-col rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 overflow-hidden min-h-[240px]">
                <div className="flex items-center justify-between px-3 py-1.5 border-b border-slate-200 dark:border-slate-800 text-[11px] font-medium text-slate-500">
                  <span>Live Photo Preview</span>
                  {photoBlurred && photoPreviewResolved && (
                    <button
                      type="button"
                      onClick={() => setPhotoPeekPreview((v) => !v)}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-200 text-[10px] font-semibold"
                    >
                      {photoPeekPreview ? <EyeOff className="w-3 h-3" /> : <Eye className="w-3 h-3" />}
                      {photoPeekPreview ? 'Hide' : 'Peek'}
                    </button>
                  )}
                </div>
                <div className="flex-1 flex flex-col items-center justify-center p-3">
                  {photoPreviewResolved ? (
                    <div className="relative w-full max-w-[280px] rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 overflow-hidden shadow-xs">
                      <div className="relative overflow-hidden h-44">
                        <img
                          src={photoPreviewResolved}
                          alt={photoCaption || 'Preview'}
                          className={`w-full h-44 transition-all ${
                            photoFit === 'contain' ? 'object-contain bg-slate-100 dark:bg-slate-800' : 'object-cover'
                          } ${photoBlurred && !photoPeekPreview ? 'blur-xl scale-110' : ''}`}
                        />
                        {photoBlurred && !photoPeekPreview && (
                          <div className="absolute inset-0 bg-slate-950/45 flex flex-col items-center justify-center gap-1.5 text-white">
                            <span className="p-2 rounded-full bg-slate-900/80 border border-white/60">
                              <EyeOff className="w-4 h-4" />
                            </span>
                            <span className="text-[11px] font-semibold">Blurred on canvas</span>
                          </div>
                        )}
                      </div>
                      {photoCaption.trim() && (
                        <div className="px-3 py-1.5 text-xs font-medium text-center border-t border-slate-200 dark:border-slate-800 truncate">
                          {photoCaption}
                        </div>
                      )}
                    </div>
                  ) : (
                    <div className="text-center text-xs text-slate-400 space-y-1.5">
                      <ImagePlus className="w-8 h-8 mx-auto opacity-45" />
                      <p>Upload a file or enter an image URL to preview</p>
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* VIDEO TAB */}
          {activeTab === 'video' && (
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="space-y-3">
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="text-xs font-medium">Video URL (YouTube, Vimeo, or MP4/WebM)</label>
                    {videoUrl.trim() && (
                      <span className="px-1.5 py-0.5 rounded bg-blue-50 dark:bg-blue-950/60 text-blue-600 dark:text-blue-400 text-[10px] font-semibold">
                        {parsedVideo.sourceLabel}
                      </span>
                    )}
                  </div>
                  <input
                    type="url"
                    value={isLocalMediaUri(videoUrl) ? '' : videoUrl}
                    placeholder="https://www.youtube.com/watch?v=... or .mp4 URL"
                    onChange={(e) => setVideoUrl(e.target.value)}
                    className="w-full px-3 py-2 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                  />
                </div>

                <label className="flex items-center justify-center gap-2 p-3 rounded-xl border-2 border-dashed border-slate-300 dark:border-slate-700 hover:border-blue-500 bg-slate-50/70 dark:bg-slate-950/40 cursor-pointer transition-colors">
                  <Upload className="w-4 h-4 text-blue-600" />
                  <span className="text-xs font-medium">
                    {videoProcessing ? 'Processing video & thumbnail...' : 'Or Upload Local Video File (MP4 / WebM)'}
                  </span>
                  <input
                    type="file"
                    accept="video/*"
                    onChange={handleVideoFile}
                    className="hidden"
                  />
                </label>

                {isLocalMediaUri(videoUrl) && (
                  <p className="text-[11px] text-amber-600 dark:text-amber-400">
                    Local video is stored in this browser&apos;s storage; its thumbnail preview syncs with your board.
                  </p>
                )}

                <div>
                  <label className="block text-xs font-medium mb-1">Video Title / Caption</label>
                  <input
                    type="text"
                    value={videoTitle}
                    placeholder="Product Walkthrough"
                    onChange={(e) => setVideoTitle(e.target.value)}
                    className="w-full px-3 py-2 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                  />
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-medium mb-1">Custom Thumbnail URL</label>
                    <input
                      type="url"
                      value={videoPoster.startsWith('data:') ? '' : videoPoster}
                      placeholder={parsedVideo.posterUrl ? 'Auto from YouTube' : 'Optional poster URL'}
                      onChange={(e) => setVideoPoster(e.target.value)}
                      className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium mb-1">Card Size</label>
                    <select
                      value={`${videoWidth}x${videoHeight}`}
                      onChange={(e) => {
                        const [nw, nh] = e.target.value.split('x').map(Number);
                        if (nw && nh) {
                          setVideoWidth(nw);
                          setVideoHeight(nh);
                        }
                      }}
                      className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                    >
                      <option value="240x154">Compact (240×154)</option>
                      <option value="280x176">Standard (280×176)</option>
                      <option value="360x220">Widescreen (360×220)</option>
                      <option value={`${videoWidth}x${videoHeight}`}>
                        Current ({Math.round(videoWidth)}×{Math.round(videoHeight)})
                      </option>
                    </select>
                  </div>
                </div>

                <label className="flex items-center justify-between gap-2 p-2.5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 cursor-pointer">
                  <div className="flex items-center gap-2 min-w-0">
                    <EyeOff className="w-3.5 h-3.5 text-amber-600 dark:text-amber-400 shrink-0" />
                    <span className="text-xs font-medium">Blur video thumbnail on canvas</span>
                  </div>
                  <input
                    type="checkbox"
                    checked={videoPosterBlurred}
                    onChange={(e) => setVideoPosterBlurred(e.target.checked)}
                    className="w-4 h-4 accent-amber-600 shrink-0"
                  />
                </label>
              </div>

              <div className="flex flex-col rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-950 text-white overflow-hidden min-h-[240px]">
                <div className="flex items-center justify-between px-3 py-1.5 border-b border-slate-800 text-[11px] text-slate-300">
                  <span>Video Preview</span>
                  {videoUrl.trim() && (
                    <button
                      type="button"
                      onClick={() => setVideoTestPlay((v) => !v)}
                      className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-blue-600 hover:bg-blue-500 text-white text-[10px] font-semibold"
                    >
                      <Play className="w-2.5 h-2.5" />
                      {videoTestPlay ? 'Show Poster' : 'Test Play'}
                    </button>
                  )}
                </div>
                <div className="relative flex-1 flex items-center justify-center p-2">
                  {!videoUrl.trim() ? (
                    <div className="text-center text-xs text-slate-400 space-y-1.5">
                      <Film className="w-8 h-8 mx-auto opacity-45" />
                      <p>Paste a video URL or upload a file to preview</p>
                    </div>
                  ) : videoTestPlay ? (
                    parsedVideo.kind === 'youtube' || parsedVideo.kind === 'vimeo' ? (
                      <iframe
                        src={parsedVideo.embedUrl}
                        title={videoTitle || 'Video preview'}
                        className="w-full h-48 rounded-lg border-0"
                        allow="autoplay; encrypted-media; picture-in-picture"
                        allowFullScreen
                      />
                    ) : (
                      <video
                        src={videoPreviewSrc}
                        controls
                        autoPlay
                        className="w-full max-h-48 rounded-lg bg-black"
                      />
                    )
                  ) : (
                    <div className="relative w-full h-48 rounded-lg overflow-hidden bg-slate-900 flex items-center justify-center">
                      {(videoPoster || parsedVideo.posterUrl) && (
                        <img
                          src={videoPoster || parsedVideo.posterUrl}
                          alt={videoTitle}
                          className={`w-full h-full object-cover opacity-85 ${
                            videoPosterBlurred ? 'blur-xl scale-110' : ''
                          }`}
                        />
                      )}
                      <button
                        type="button"
                        onClick={() => setVideoTestPlay(true)}
                        className="absolute inset-0 flex items-center justify-center bg-black/25 hover:bg-black/35 transition-colors"
                      >
                        <span className="w-12 h-12 rounded-full bg-slate-900/85 border border-white/80 flex items-center justify-center">
                          <Play className="w-5 h-5 text-white ml-0.5" />
                        </span>
                      </button>
                      {videoDuration && (
                        <span className="absolute top-2 right-2 px-1.5 py-0.5 rounded bg-black/75 text-[10px] font-mono">
                          {videoDuration}
                        </span>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* TABLE TAB */}
          {activeTab === 'table' && (
            <div className="space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="sm:col-span-2">
                  <label className="block text-xs font-medium mb-1">Table Title</label>
                  <input
                    type="text"
                    value={tableTitle}
                    onChange={(e) => setTableTitle(e.target.value)}
                    placeholder="Data Table"
                    className="w-full px-3 py-1.5 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium mb-1">Card Size</label>
                  <select
                    value={`${tableWidth}x${tableHeight}`}
                    onChange={(e) => {
                      const [nw, nh] = e.target.value.split('x').map(Number);
                      if (nw && nh) {
                        setTableWidth(nw);
                        setTableHeight(nh);
                      }
                    }}
                    className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                  >
                    <option value="240x140">Compact (240×140)</option>
                    <option value="280x168">Standard (280×168)</option>
                    <option value="380x220">Wide (380×220)</option>
                    <option value="460x280">Large (460×280)</option>
                    <option value={`${tableWidth}x${tableHeight}`}>
                      Current ({Math.round(tableWidth)}×{Math.round(tableHeight)})
                    </option>
                  </select>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => setTableRows([...tableRows, tableHeaders.map(() => '')])}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                >
                  <Plus className="w-3.5 h-3.5" /> Add Row
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setTableHeaders([...tableHeaders, `Col ${tableHeaders.length + 1}`]);
                    setTableRows(tableRows.map((r) => [...r, '']));
                  }}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                >
                  <Plus className="w-3.5 h-3.5" /> Add Column
                </button>
                <button
                  type="button"
                  onClick={() => setShowTableCsvBox((v) => !v)}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                >
                  <FileSpreadsheet className="w-3.5 h-3.5" /> Paste CSV / TSV
                </button>
                <button
                  type="button"
                  onClick={() => setTableRows(tableRows.map((r) => r.map(() => '')))}
                  className="px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
                >
                  Clear Cells
                </button>
              </div>

              {showTableCsvBox && (
                <div className="p-3 rounded-xl border border-blue-200 dark:border-blue-900 bg-blue-50/50 dark:bg-blue-950/20 space-y-2">
                  <textarea
                    rows={4}
                    value={tableCsvText}
                    onChange={(e) => setTableCsvText(e.target.value)}
                    placeholder={'Name,Role,Status\nAlice,Engineer,Active\nBob,Designer,Review'}
                    className="w-full px-2.5 py-1.5 text-xs font-mono rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                  />
                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setShowTableCsvBox(false)}
                      className="px-2.5 py-1 text-xs rounded-lg border border-slate-200 dark:border-slate-700"
                    >
                      Close
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const parsed = parseCsvToTableData(tableCsvText);
                        if (!parsed) {
                          onNotify?.('Paste at least one CSV or tab-separated line.');
                          return;
                        }
                        setTableHeaders(parsed.headers);
                        setTableRows(parsed.rows);
                        setShowTableCsvBox(false);
                      }}
                      className="px-3 py-1 text-xs font-medium rounded-lg bg-blue-600 text-white hover:bg-blue-700"
                    >
                      Import Table Data
                    </button>
                  </div>
                </div>
              )}

              <div className="overflow-x-auto border border-slate-200 dark:border-slate-800 rounded-xl">
                <table className="w-full text-xs border-collapse">
                  <thead>
                    <tr className="bg-slate-100 dark:bg-slate-800">
                      <th className="w-8 px-2 py-1.5 text-slate-400 font-mono border-b border-r border-slate-200 dark:border-slate-700">
                        #
                      </th>
                      {tableHeaders.map((h, ci) => (
                        <th
                          key={ci}
                          className="p-1.5 border-b border-r border-slate-200 dark:border-slate-700 min-w-[110px]"
                        >
                          <div className="flex items-center gap-1">
                            <input
                              type="text"
                              value={h}
                              onChange={(e) => {
                                const next = [...tableHeaders];
                                next[ci] = e.target.value;
                                setTableHeaders(next);
                              }}
                              className="w-full px-2 py-1 font-semibold bg-white dark:bg-slate-950 rounded border border-slate-200 dark:border-slate-700"
                            />
                            {tableHeaders.length > 1 && (
                              <button
                                type="button"
                                onClick={() => {
                                  setTableHeaders(tableHeaders.filter((_, i) => i !== ci));
                                  setTableRows(tableRows.map((r) => r.filter((_, i) => i !== ci)));
                                }}
                                title="Remove Column"
                                className="p-0.5 text-slate-400 hover:text-red-500"
                              >
                                <X className="w-3 h-3" />
                              </button>
                            )}
                          </div>
                        </th>
                      ))}
                      <th className="w-8 border-b border-slate-200 dark:border-slate-700" />
                    </tr>
                  </thead>
                  <tbody>
                    {tableRows.map((row, ri) => (
                      <tr key={ri} className="border-b border-slate-100 dark:border-slate-800">
                        <td className="px-2 py-1 text-center font-mono text-[11px] text-slate-400 border-r border-slate-100 dark:border-slate-800">
                          {ri + 1}
                        </td>
                        {tableHeaders.map((_, ci) => (
                          <td key={ci} className="p-1.5 border-r border-slate-100 dark:border-slate-800">
                            <input
                              type="text"
                              value={row[ci] ?? ''}
                              onChange={(e) => {
                                const next = tableRows.map((r) => [...r]);
                                next[ri][ci] = e.target.value;
                                setTableRows(next);
                              }}
                              className="w-full px-2 py-1 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                            />
                          </td>
                        ))}
                        <td className="p-1 text-center">
                          <button
                            type="button"
                            onClick={() => setTableRows(tableRows.filter((_, i) => i !== ri))}
                            title="Delete Row"
                            className="p-1 text-slate-400 hover:text-red-500"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* GRAPH / CHART TAB */}
          {activeTab === 'chart' && (
            <div className="space-y-4">
              <div className="grid grid-cols-1 md:grid-cols-12 gap-4 items-start">
                <div className="md:col-span-7 space-y-3">
                  <div>
                    <label className="block text-xs font-medium mb-1">Chart Type</label>
                    <div className="grid grid-cols-4 gap-1.5">
                      {(
                        [
                          { id: 'bar', label: 'Bar', icon: BarChart3 },
                          { id: 'line', label: 'Line', icon: LineChart },
                          { id: 'pie', label: 'Pie', icon: PieChart },
                          { id: 'scatter', label: 'Scatter', icon: ScatterChart },
                        ] as const
                      ).map((ct) => {
                        const Icon = ct.icon;
                        const active = chartData.chartType === ct.id;
                        return (
                          <button
                            key={ct.id}
                            type="button"
                            onClick={() =>
                              setChartData((prev) => ({
                                ...prev,
                                chartType: ct.id,
                                points:
                                  ct.id === 'scatter'
                                    ? prev.points.map((p, i) => ({
                                        ...p,
                                        x: Number.isFinite(Number(p.x)) ? Number(p.x) : (i + 1) * 10,
                                      }))
                                    : prev.points,
                              }))
                            }
                            className={`inline-flex items-center justify-center gap-1 py-1.5 px-2 rounded-lg text-xs font-medium border whitespace-nowrap ${
                              active
                                ? 'bg-blue-600 border-blue-600 text-white'
                                : 'border-slate-200 dark:border-slate-700 hover:bg-slate-50 dark:hover:bg-slate-800'
                            }`}
                          >
                            <Icon className="w-3.5 h-3.5" />
                            <span>{ct.label}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <div className="sm:col-span-2">
                      <label className="block text-xs font-medium mb-1">Chart Title</label>
                      <input
                        type="text"
                        value={chartData.title ?? ''}
                        onChange={(e) => setChartData({ ...chartData, title: e.target.value })}
                        placeholder="Quarterly Metrics"
                        className="w-full px-3 py-1.5 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                      />
                    </div>
                    {chartData.chartType !== 'pie' && (
                      <>
                        <div>
                          <label className="block text-xs font-medium mb-1">X-Axis Label</label>
                          <input
                            type="text"
                            value={chartData.xLabel ?? ''}
                            onChange={(e) => setChartData({ ...chartData, xLabel: e.target.value })}
                            placeholder="Category / Time"
                            className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                          />
                        </div>
                        <div>
                          <label className="block text-xs font-medium mb-1">Y-Axis Label</label>
                          <input
                            type="text"
                            value={chartData.yLabel ?? ''}
                            onChange={(e) => setChartData({ ...chartData, yLabel: e.target.value })}
                            placeholder="Value"
                            className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                          />
                        </div>
                      </>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-3 text-xs">
                    <label className="inline-flex items-center gap-1.5 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={Boolean(chartData.showValues)}
                        onChange={(e) => setChartData({ ...chartData, showValues: e.target.checked })}
                        className="w-3.5 h-3.5 accent-blue-600"
                      />
                      <span>Show Values</span>
                    </label>
                    {chartData.chartType !== 'pie' && (
                      <label className="inline-flex items-center gap-1.5 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={chartData.showGrid !== false}
                          onChange={(e) => setChartData({ ...chartData, showGrid: e.target.checked })}
                          className="w-3.5 h-3.5 accent-blue-600"
                        />
                        <span>Gridlines</span>
                      </label>
                    )}
                    <div className="flex items-center gap-1.5 ml-auto">
                      <span className="text-[11px] text-slate-500">Card</span>
                      {['#ffffff', '#f8fafc', '#dbeafe', '#1e293b'].map((bg) => (
                        <button
                          key={bg}
                          type="button"
                          onClick={() => setChartColor(bg)}
                          className={`w-4 h-4 rounded-full border ${
                            chartColor.toLowerCase() === bg
                              ? 'border-blue-600 ring-2 ring-blue-500/35'
                              : 'border-slate-300 dark:border-slate-600'
                          }`}
                          style={{ backgroundColor: bg }}
                        />
                      ))}
                      <select
                        value={`${chartWidth}x${chartHeight}`}
                        onChange={(e) => {
                          const [nw, nh] = e.target.value.split('x').map(Number);
                          if (nw && nh) {
                            setChartWidth(nw);
                            setChartHeight(nh);
                          }
                        }}
                        className="px-2 py-1 text-[11px] rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                      >
                        <option value="240x160">Compact</option>
                        <option value="280x190">Standard</option>
                        <option value="360x240">Large</option>
                        <option value={`${chartWidth}x${chartHeight}`}>
                          {Math.round(chartWidth)}×{Math.round(chartHeight)}
                        </option>
                      </select>
                    </div>
                  </div>
                </div>

                {/* Live Chart Canvas Preview */}
                <div className="md:col-span-5 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 p-2 flex flex-col items-center">
                  <div className="w-full flex items-center justify-between px-1 pb-1 text-[11px] text-slate-500">
                    <span>Live Preview</span>
                    <span>{chartData.points.length} pts</span>
                  </div>
                  <canvas
                    ref={chartPreviewCanvasRef}
                    style={{ width: '300px', height: '196px' }}
                    className="max-w-full rounded-lg"
                  />
                </div>
              </div>

              {/* Data Series Toolbar */}
              <div className="flex flex-wrap items-center gap-2 pt-1 border-t border-slate-200 dark:border-slate-800">
                <button
                  type="button"
                  onClick={() =>
                    setChartData((prev) => ({
                      ...prev,
                      points: [
                        ...prev.points,
                        {
                          label: `Item ${prev.points.length + 1}`,
                          value: 40,
                          ...(prev.chartType === 'scatter'
                            ? { x: (prev.points.length + 1) * 15 }
                            : {}),
                          color: CHART_PALETTE[prev.points.length % CHART_PALETTE.length],
                        },
                      ],
                    }))
                  }
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                >
                  <Plus className="w-3.5 h-3.5" /> Add Data Point
                </button>
                <button
                  type="button"
                  onClick={() => setShowChartCsvBox((v) => !v)}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                >
                  <FileSpreadsheet className="w-3.5 h-3.5" /> Paste CSV Data
                </button>
                <button
                  type="button"
                  onClick={() => setChartData(getDefaultChartData(chartData.chartType, chartData.title))}
                  className="px-2.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 text-slate-500 hover:bg-slate-100 dark:hover:bg-slate-800"
                >
                  Load Sample Data
                </button>
              </div>

              {showChartCsvBox && (
                <div className="p-3 rounded-xl border border-blue-200 dark:border-blue-900 bg-blue-50/50 dark:bg-blue-950/20 space-y-2">
                  <textarea
                    rows={3}
                    value={chartCsvText}
                    onChange={(e) => setChartCsvText(e.target.value)}
                    placeholder={
                      chartData.chartType === 'scatter'
                        ? '10, 22, Trial A\n25, 48, Trial B\n40, 71, Trial C'
                        : 'Q1, 45\nQ2, 72\nQ3, 61\nQ4, 94'
                    }
                    className="w-full px-2.5 py-1.5 text-xs font-mono rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                  />
                  <div className="flex justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setShowChartCsvBox(false)}
                      className="px-2.5 py-1 text-xs rounded-lg border border-slate-200 dark:border-slate-700"
                    >
                      Close
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        const pts = parseCsvToChartPoints(chartCsvText, chartData.chartType);
                        if (pts.length === 0) {
                          onNotify?.('No valid label,number pairs found.');
                          return;
                        }
                        setChartData((prev) => ({ ...prev, points: pts }));
                        setShowChartCsvBox(false);
                      }}
                      className="px-3 py-1 text-xs font-medium rounded-lg bg-blue-600 text-white hover:bg-blue-700"
                    >
                      Apply Points
                    </button>
                  </div>
                </div>
              )}

              {/* Data Points Table */}
              <div className="overflow-x-auto border border-slate-200 dark:border-slate-800 rounded-xl max-h-56 overflow-y-auto">
                <table className="w-full text-xs border-collapse">
                  <thead className="sticky top-0 bg-slate-100 dark:bg-slate-800 z-10">
                    <tr>
                      <th className="w-8 px-2 py-1.5 text-slate-400 font-mono border-b border-slate-200 dark:border-slate-700">
                        #
                      </th>
                      <th className="px-2 py-1.5 text-left font-semibold border-b border-slate-200 dark:border-slate-700">
                        Label
                      </th>
                      {chartData.chartType === 'scatter' && (
                        <th className="w-24 px-2 py-1.5 text-left font-semibold border-b border-slate-200 dark:border-slate-700">
                          X
                        </th>
                      )}
                      <th className="w-28 px-2 py-1.5 text-left font-semibold border-b border-slate-200 dark:border-slate-700">
                        {chartData.chartType === 'scatter' ? 'Y Value' : 'Value'}
                      </th>
                      <th className="w-16 px-2 py-1.5 text-center font-semibold border-b border-slate-200 dark:border-slate-700">
                        Color
                      </th>
                      <th className="w-9 border-b border-slate-200 dark:border-slate-700" />
                    </tr>
                  </thead>
                  <tbody>
                    {chartData.points.map((pt, idx) => (
                      <tr key={idx} className="border-b border-slate-100 dark:border-slate-800">
                        <td className="px-2 py-1 text-center font-mono text-[11px] text-slate-400">
                          {idx + 1}
                        </td>
                        <td className="p-1.5">
                          <input
                            type="text"
                            value={pt.label}
                            onChange={(e) => {
                              const next = chartData.points.map((p, i) =>
                                i === idx ? { ...p, label: e.target.value } : p
                              );
                              setChartData({ ...chartData, points: next });
                            }}
                            className="w-full px-2 py-1 rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                          />
                        </td>
                        {chartData.chartType === 'scatter' && (
                          <td className="p-1.5">
                            <input
                              type="number"
                              step="any"
                              value={pt.x ?? idx + 1}
                              onChange={(e) => {
                                const next = chartData.points.map((p, i) =>
                                  i === idx ? { ...p, x: Number(e.target.value) } : p
                                );
                                setChartData({ ...chartData, points: next });
                              }}
                              className="w-full px-2 py-1 font-mono rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                            />
                          </td>
                        )}
                        <td className="p-1.5">
                          <input
                            type="number"
                            step="any"
                            value={pt.value}
                            onChange={(e) => {
                              const next = chartData.points.map((p, i) =>
                                i === idx ? { ...p, value: Number(e.target.value) } : p
                              );
                              setChartData({ ...chartData, points: next });
                            }}
                            className="w-full px-2 py-1 font-mono rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                          />
                        </td>
                        <td className="p-1.5 text-center">
                          <input
                            type="color"
                            value={pt.color || CHART_PALETTE[idx % CHART_PALETTE.length]}
                            onChange={(e) => {
                              const next = chartData.points.map((p, i) =>
                                i === idx ? { ...p, color: e.target.value } : p
                              );
                              setChartData({ ...chartData, points: next });
                            }}
                            className="w-6 h-6 rounded border border-slate-300 dark:border-slate-600 bg-transparent cursor-pointer"
                          />
                        </td>
                        <td className="p-1 text-center">
                          {chartData.points.length > 1 && (
                            <button
                              type="button"
                              onClick={() =>
                                setChartData({
                                  ...chartData,
                                  points: chartData.points.filter((_, i) => i !== idx),
                                })
                              }
                              className="p-1 text-slate-400 hover:text-red-500"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 px-5 py-3.5 border-t border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/50">
          <button
            type="button"
            onClick={onClose}
            className="px-3.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={photoProcessing || videoProcessing}
            onClick={handleSubmit}
            className="inline-flex items-center gap-1.5 px-4 py-1.5 text-xs font-semibold rounded-lg bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50"
          >
            <Check className="w-3.5 h-3.5" />
            <span>
              {mode === 'edit'
                ? 'Save Changes'
                : activeTab === 'photo'
                ? 'Add Photo to Canvas'
                : activeTab === 'video'
                ? 'Add Video to Canvas'
                : activeTab === 'table'
                ? 'Add Table to Canvas'
                : 'Add Chart to Canvas'}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
};
