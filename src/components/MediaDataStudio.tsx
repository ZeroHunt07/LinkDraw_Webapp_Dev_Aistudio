import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  BarChart3,
  CalendarDays,
  Check,
  Copy,
  Crop,
  Eraser,
  Eye,
  EyeOff,
  FileSpreadsheet,
  Film,
  FlipHorizontal2,
  FlipVertical2,
  Highlighter,
  ImagePlus,
  LineChart,
  Loader2,
  MapPin,
  PieChart,
  Play,
  Plus,
  Radar,
  RotateCcw,
  RotateCw,
  ScanText,
  ScatterChart,
  SlidersHorizontal,
  Sparkles,
  Square,
  Table as TableIcon,
  Trash2,
  Undo2,
  Upload,
  X,
} from 'lucide-react';
import type {
  CalendarData,
  ChartData,
  ChartDataPoint,
  ChartType,
  GraphEdge,
  GraphNode,
  MapData,
  TableData,
} from '../types/linkdraw';
import {
  CHART_PALETTE,
  captureVideoPosterAndMeta,
  chartShapeFromType,
  chartTypeFromShape,
  compressCanvasToMediaUrl,
  compressImageFileToDataUrl,
  exportCanvasForAiAnalysis,
  getDefaultChartData,
  getLocalMediaObjectUrl,
  isLocalMediaUri,
  parseCsvToChartPoints,
  parseCsvToTableData,
  parseEmbedVideoUrl,
} from '../lib/mediaStore';
import { analyzeImageWithAi, type ImageAnalysisResponse } from '../lib/aiClient';
import { extractOsintEntities } from '../lib/osint';
import { makeSafeId } from '../lib/firestoreSync';
import { drawNodeShape } from '../lib/canvasRenderer';
import { CalendarEditorView } from './CalendarEditorView';
import { GoogleMapLocationsView } from './GoogleMapLocationsView';

export type MediaDataTab = 'photo' | 'video' | 'table' | 'chart' | 'calendar' | 'map';

interface MediaDataStudioModalProps {
  mode: 'insert' | 'edit';
  initialTab?: MediaDataTab;
  editingNode?: GraphNode | null;
  defaultCenter: { x: number; y: number };
  onInsertNode: (node: GraphNode) => void;
  onUpdateNode: (node: GraphNode) => void;
  onSpawnSubNodes?: (nodes: GraphNode[], edges: GraphEdge[]) => void;
  onSendToOsint?: (text: string, sourceLabel?: string) => void;
  onClose: () => void;
  onNotify?: (msg: string) => void;
}

type PhotoCropAspect = 'full' | '1:1' | '4:3' | '16:9';
type PhotoFilterPreset = 'none' | 'ocr' | 'grayscale' | 'warm' | 'invert';
type PhotoAnnotTool = 'none' | 'redact' | 'highlight';

interface PhotoAnnotBox {
  id: string;
  kind: 'redact' | 'highlight';
  nx: number;
  ny: number;
  nw: number;
  nh: number;
}

const DEFAULT_TABLE: TableData = {
  headers: ['Metric', 'Current', 'Target'],
  rows: [
    ['Throughput', '120/s', '180/s'],
    ['Latency p95', '42 ms', '30 ms'],
    ['Uptime', '99.9%', '99.99%'],
  ],
};

function buildPhotoCanvasFilterString(opts: {
  preset: PhotoFilterPreset;
  brightness: number;
  contrast: number;
  saturation: number;
}): string {
  const b = opts.brightness / 100;
  const c = opts.contrast / 100;
  const s = opts.saturation / 100;
  const parts: string[] = [];
  if (opts.preset === 'ocr') {
    parts.push(`grayscale(1) contrast(${(c * 1.45).toFixed(2)}) brightness(${(b * 1.05).toFixed(2)})`);
  } else if (opts.preset === 'grayscale') {
    parts.push(`grayscale(1) brightness(${b.toFixed(2)}) contrast(${c.toFixed(2)})`);
  } else if (opts.preset === 'warm') {
    parts.push(`sepia(0.35) saturate(${(s * 1.15).toFixed(2)}) brightness(${b.toFixed(2)}) contrast(${c.toFixed(2)})`);
  } else if (opts.preset === 'invert') {
    parts.push(`invert(1) brightness(${b.toFixed(2)}) contrast(${c.toFixed(2)})`);
  } else {
    if (opts.brightness !== 100) parts.push(`brightness(${b.toFixed(2)})`);
    if (opts.contrast !== 100) parts.push(`contrast(${c.toFixed(2)})`);
    if (opts.saturation !== 100) parts.push(`saturate(${s.toFixed(2)})`);
  }
  return parts.length > 0 ? parts.join(' ') : 'none';
}

function computeEditedPhotoDimensions(
  img: HTMLImageElement,
  rotation: 0 | 90 | 180 | 270,
  cropAspect: PhotoCropAspect
): { outW: number; outH: number; rotW: number; rotH: number } {
  const natW = Math.max(1, img.naturalWidth || img.width || 320);
  const natH = Math.max(1, img.naturalHeight || img.height || 240);
  const rotW = rotation === 90 || rotation === 270 ? natH : natW;
  const rotH = rotation === 90 || rotation === 270 ? natW : natH;

  if (cropAspect === 'full') {
    return { outW: rotW, outH: rotH, rotW, rotH };
  }
  const targetRatio =
    cropAspect === '1:1' ? 1 : cropAspect === '4:3' ? 4 / 3 : 16 / 9;
  const currentRatio = rotW / rotH;
  if (currentRatio > targetRatio) {
    return { outW: Math.round(rotH * targetRatio), outH: rotH, rotW, rotH };
  }
  return { outW: rotW, outH: Math.round(rotW / targetRatio), rotW, rotH };
}

function renderEditedPhotoToCanvas(
  img: HTMLImageElement,
  canvas: HTMLCanvasElement,
  opts: {
    rotation: 0 | 90 | 180 | 270;
    flipH: boolean;
    flipV: boolean;
    cropAspect: PhotoCropAspect;
    cropZoom: number;
    cropPanX: number;
    cropPanY: number;
    filterPreset: PhotoFilterPreset;
    brightness: number;
    contrast: number;
    saturation: number;
    boxes: PhotoAnnotBox[];
    draftBox?: PhotoAnnotBox | null;
    maxDimension?: number;
  }
): { width: number; height: number } {
  const { outW, outH, rotW, rotH } = computeEditedPhotoDimensions(img, opts.rotation, opts.cropAspect);
  const maxDim = opts.maxDimension ?? Math.max(outW, outH);
  const scaleOut = Math.min(1, maxDim / Math.max(1, outW, outH));
  const targetW = Math.max(40, Math.round(outW * scaleOut));
  const targetH = Math.max(40, Math.round(outH * scaleOut));

  canvas.width = targetW;
  canvas.height = targetH;
  const ctx = canvas.getContext('2d');
  if (!ctx) return { width: targetW, height: targetH };

  ctx.clearRect(0, 0, targetW, targetH);
  ctx.fillStyle = '#0f172a';
  ctx.fillRect(0, 0, targetW, targetH);

  // Scale full rotated image to cover target crop area * zoom
  const coverScale = Math.max(targetW / rotW, targetH / rotH) * Math.max(1, opts.cropZoom);
  const drawnRotW = rotW * coverScale;
  const drawnRotH = rotH * coverScale;
  const maxShiftX = Math.max(0, (drawnRotW - targetW) / 2);
  const maxShiftY = Math.max(0, (drawnRotH - targetH) / 2);
  const offsetX = opts.cropPanX * maxShiftX * 2;
  const offsetY = opts.cropPanY * maxShiftY * 2;

  ctx.save();
  if ('filter' in ctx) {
    ctx.filter = buildPhotoCanvasFilterString({
      preset: opts.filterPreset,
      brightness: opts.brightness,
      contrast: opts.contrast,
      saturation: opts.saturation,
    });
  }
  ctx.translate(targetW / 2 + offsetX, targetH / 2 + offsetY);
  ctx.rotate((opts.rotation * Math.PI) / 180);
  ctx.scale(opts.flipH ? -1 : 1, opts.flipV ? -1 : 1);

  const natW = Math.max(1, img.naturalWidth || img.width || 320);
  const natH = Math.max(1, img.naturalHeight || img.height || 240);
  const drawW = natW * coverScale;
  const drawH = natH * coverScale;
  ctx.drawImage(img, -drawW / 2, -drawH / 2, drawW, drawH);
  ctx.restore();

  // Render redaction & highlight boxes
  const allBoxes = opts.draftBox ? [...opts.boxes, opts.draftBox] : opts.boxes;
  for (const box of allBoxes) {
    const bx = box.nx * targetW;
    const by = box.ny * targetH;
    const bw = box.nw * targetW;
    const bh = box.nh * targetH;
    ctx.save();
    if (box.kind === 'redact') {
      ctx.fillStyle = '#090d16';
      ctx.fillRect(bx, by, bw, bh);
      ctx.strokeStyle = 'rgba(248, 250, 252, 0.35)';
      ctx.lineWidth = 1.5;
      ctx.strokeRect(bx, by, bw, bh);
    } else {
      ctx.fillStyle = 'rgba(250, 204, 21, 0.22)';
      ctx.fillRect(bx, by, bw, bh);
      ctx.strokeStyle = '#eab308';
      ctx.lineWidth = Math.max(2, Math.round(targetW * 0.006));
      ctx.strokeRect(bx, by, bw, bh);
    }
    ctx.restore();
  }

  return { width: targetW, height: targetH };
}

export const MediaDataStudioModal: React.FC<MediaDataStudioModalProps> = ({
  mode,
  initialTab = 'photo',
  editingNode,
  defaultCenter,
  onInsertNode,
  onUpdateNode,
  onSpawnSubNodes,
  onSendToOsint,
  onClose,
  onNotify,
}) => {
  const resolvedInitialTab: MediaDataTab = useMemo(() => {
    if (mode === 'edit' && editingNode) {
      if (editingNode.shape === 'image') return 'photo';
      if (editingNode.shape === 'video') return 'video';
      if (editingNode.shape === 'table') return 'table';
      if (editingNode.shape === 'calendar') return 'calendar';
      if (editingNode.shape === 'map') return 'map';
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

  // --- Photo Pixel Editor & AI OCR State ---
  const [photoRotation, setPhotoRotation] = useState<0 | 90 | 180 | 270>(0);
  const [photoFlipH, setPhotoFlipH] = useState(false);
  const [photoFlipV, setPhotoFlipV] = useState(false);
  const [photoCropAspect, setPhotoCropAspect] = useState<PhotoCropAspect>('full');
  const [photoCropZoom, setPhotoCropZoom] = useState(1);
  const [photoCropPanX, setPhotoCropPanX] = useState(0);
  const [photoCropPanY, setPhotoCropPanY] = useState(0);
  const [photoFilterPreset, setPhotoFilterPreset] = useState<PhotoFilterPreset>('none');
  const [photoBrightness, setPhotoBrightness] = useState(100);
  const [photoContrast, setPhotoContrast] = useState(100);
  const [photoSaturation, setPhotoSaturation] = useState(100);
  const [photoAnnotTool, setPhotoAnnotTool] = useState<PhotoAnnotTool>('none');
  const [photoBoxes, setPhotoBoxes] = useState<PhotoAnnotBox[]>([]);
  const [dragBoxStart, setDragBoxStart] = useState<{ nx: number; ny: number } | null>(null);
  const [dragBoxPreview, setDragBoxPreview] = useState<PhotoAnnotBox | null>(null);
  const [loadedPhotoImg, setLoadedPhotoImg] = useState<HTMLImageElement | null>(null);
  const [photoCorsBlocked, setPhotoCorsBlocked] = useState(false);
  const [photoLoadError, setPhotoLoadError] = useState<string | null>(null);
  const [showPhotoAdjustPanel, setShowPhotoAdjustPanel] = useState(false);

  const [photoTags, setPhotoTags] = useState<string[]>(() =>
    editingNode?.shape === 'image' && Array.isArray(editingNode.tags) ? [...editingNode.tags] : []
  );
  const [aiPhotoLoading, setAiPhotoLoading] = useState<
    'extract_text' | 'describe' | 'osint_scan' | null
  >(null);
  const [aiPhotoError, setAiPhotoError] = useState<string | null>(null);
  const [aiPhotoResult, setAiPhotoResult] = useState<ImageAnalysisResponse | null>(null);
  const [extractedTextDraft, setExtractedTextDraft] = useState<string>(
    editingNode?.shape === 'image' ? editingNode.metadata?.extracted_text ?? '' : ''
  );

  const photoEditorCanvasRef = useRef<HTMLCanvasElement | null>(null);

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

  // --- Calendar state ---
  const [calendarTitle, setCalendarTitle] = useState<string>(
    editingNode?.shape === 'calendar' ? editingNode.text || 'Calendar' : 'Calendar'
  );
  const [calendarData, setCalendarData] = useState<CalendarData>(() => {
    if (editingNode?.calendarData) {
      return {
        month: editingNode.calendarData.month,
        events: editingNode.calendarData.events.map((e) => ({ ...e })),
      };
    }
    const nowLocal = new Date();
    const localYm = `${nowLocal.getFullYear()}-${String(nowLocal.getMonth() + 1).padStart(2, '0')}`;
    return {
      month: localYm,
      events: [],
    };
  });
  const [calendarWidth, setCalendarWidth] = useState<number>(
    editingNode?.shape === 'calendar' ? Math.max(220, editingNode.w) : 320
  );
  const [calendarHeight, setCalendarHeight] = useState<number>(
    editingNode?.shape === 'calendar' ? Math.max(170, editingNode.h) : 250
  );
  const [calendarLastSavedAt, setCalendarLastSavedAt] = useState<number | null>(null);
  const calendarFlushRef = useRef<(() => CalendarData) | null>(null);

  const persistCalendarEdit = useCallback(
    (nextCal: CalendarData, opts?: { title?: string; w?: number; h?: number }) => {
      if (mode !== 'edit' || !editingNode) return;
      const cleanTitle = (opts?.title ?? calendarTitle).trim() || 'Calendar';
      onUpdateNode({
        ...editingNode,
        shape: 'calendar',
        text: cleanTitle,
        w: opts?.w ?? calendarWidth,
        h: opts?.h ?? calendarHeight,
        calendarData: nextCal,
        updatedAt: Date.now(),
      });
      setCalendarLastSavedAt(Date.now());
    },
    [calendarHeight, calendarTitle, calendarWidth, editingNode, mode, onUpdateNode]
  );

  // --- Map & Locations state ---
  const [mapTitle, setMapTitle] = useState<string>(
    editingNode?.shape === 'map' ? editingNode.text || 'Map' : 'Map'
  );
  const [mapData, setMapData] = useState<MapData>(() => {
    if (editingNode?.mapData) {
      return {
        center: { ...editingNode.mapData.center },
        zoom: editingNode.mapData.zoom || 11,
        mapType: editingNode.mapData.mapType || 'roadmap',
        locations: editingNode.mapData.locations.map((l) => ({ ...l })),
      };
    }
    return {
      center: { lat: 37.7749, lng: -122.4194 },
      zoom: 11,
      mapType: 'roadmap',
      locations: [],
    };
  });
  const [mapWidth, setMapWidth] = useState<number>(
    editingNode?.shape === 'map' ? Math.max(240, editingNode.w) : 340
  );
  const [mapHeight, setMapHeight] = useState<number>(
    editingNode?.shape === 'map' ? Math.max(180, editingNode.h) : 240
  );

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

  const resetPhotoEdits = useCallback(() => {
    setPhotoRotation(0);
    setPhotoFlipH(false);
    setPhotoFlipV(false);
    setPhotoCropAspect('full');
    setPhotoCropZoom(1);
    setPhotoCropPanX(0);
    setPhotoCropPanY(0);
    setPhotoFilterPreset('none');
    setPhotoBrightness(100);
    setPhotoContrast(100);
    setPhotoSaturation(100);
    setPhotoAnnotTool('none');
    setPhotoBoxes([]);
    setDragBoxStart(null);
    setDragBoxPreview(null);
  }, []);

  const hasPhotoEdits = useMemo(
    () =>
      photoRotation !== 0 ||
      photoFlipH ||
      photoFlipV ||
      photoCropAspect !== 'full' ||
      photoCropZoom > 1.005 ||
      Math.abs(photoCropPanX) > 0.01 ||
      Math.abs(photoCropPanY) > 0.01 ||
      photoFilterPreset !== 'none' ||
      photoBrightness !== 100 ||
      photoContrast !== 100 ||
      photoSaturation !== 100 ||
      photoBoxes.length > 0,
    [
      photoRotation,
      photoFlipH,
      photoFlipV,
      photoCropAspect,
      photoCropZoom,
      photoCropPanX,
      photoCropPanY,
      photoFilterPreset,
      photoBrightness,
      photoContrast,
      photoSaturation,
      photoBoxes.length,
    ]
  );

  // Decode resolved photo URL into HTMLImageElement (checking CORS for canvas editing & OCR)
  useEffect(() => {
    if (!photoPreviewResolved) {
      setLoadedPhotoImg(null);
      setPhotoCorsBlocked(false);
      setPhotoLoadError(null);
      return;
    }
    let cancelled = false;
    setPhotoLoadError(null);

    const loadImg = (withCors: boolean) => {
      const img = new Image();
      if (withCors && /^https?:\/\//i.test(photoPreviewResolved)) {
        img.crossOrigin = 'anonymous';
      }
      img.onload = () => {
        if (cancelled) return;
        setLoadedPhotoImg(img);
        setPhotoCorsBlocked(!withCors && /^https?:\/\//i.test(photoPreviewResolved));
        setPhotoLoadError(null);
      };
      img.onerror = () => {
        if (cancelled) return;
        if (withCors && /^https?:\/\//i.test(photoPreviewResolved)) {
          loadImg(false);
          return;
        }
        setLoadedPhotoImg(null);
        setPhotoCorsBlocked(false);
        setPhotoLoadError('Could not load image from this source.');
      };
      img.src = photoPreviewResolved;
    };

    loadImg(true);
    return () => {
      cancelled = true;
    };
  }, [photoPreviewResolved]);

  // Render live interactive photo editor preview canvas
  useEffect(() => {
    if (activeTab !== 'photo' || !loadedPhotoImg) return;
    const canvas = photoEditorCanvasRef.current;
    if (!canvas) return;
    renderEditedPhotoToCanvas(loadedPhotoImg, canvas, {
      rotation: photoRotation,
      flipH: photoFlipH,
      flipV: photoFlipV,
      cropAspect: photoCropAspect,
      cropZoom: photoCropZoom,
      cropPanX: photoCropPanX,
      cropPanY: photoCropPanY,
      filterPreset: photoFilterPreset,
      brightness: photoBrightness,
      contrast: photoContrast,
      saturation: photoSaturation,
      boxes: photoBoxes,
      draftBox: dragBoxPreview,
      maxDimension: 680,
    });
  }, [
    activeTab,
    loadedPhotoImg,
    photoRotation,
    photoFlipH,
    photoFlipV,
    photoCropAspect,
    photoCropZoom,
    photoCropPanX,
    photoCropPanY,
    photoFilterPreset,
    photoBrightness,
    photoContrast,
    photoSaturation,
    photoBoxes,
    dragBoxPreview,
  ]);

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
      resetPhotoEdits();
      setAiPhotoResult(null);
      setAiPhotoError(null);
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

  const renderBakedEditedCanvas = useCallback(
    (maxDimension = 1080): HTMLCanvasElement => {
      if (!loadedPhotoImg) {
        throw new Error('Load a photo first before editing or scanning.');
      }
      if (photoCorsBlocked) {
        throw new Error(
          'This remote image URL blocks pixel reading (CORS). Upload the image file from your device to edit or extract text.'
        );
      }
      const offscreen = document.createElement('canvas');
      renderEditedPhotoToCanvas(loadedPhotoImg, offscreen, {
        rotation: photoRotation,
        flipH: photoFlipH,
        flipV: photoFlipV,
        cropAspect: photoCropAspect,
        cropZoom: photoCropZoom,
        cropPanX: photoCropPanX,
        cropPanY: photoCropPanY,
        filterPreset: photoFilterPreset,
        brightness: photoBrightness,
        contrast: photoContrast,
        saturation: photoSaturation,
        boxes: photoBoxes,
        maxDimension,
      });
      return offscreen;
    },
    [
      loadedPhotoImg,
      photoCorsBlocked,
      photoRotation,
      photoFlipH,
      photoFlipV,
      photoCropAspect,
      photoCropZoom,
      photoCropPanX,
      photoCropPanY,
      photoFilterPreset,
      photoBrightness,
      photoContrast,
      photoSaturation,
      photoBoxes,
    ]
  );

  const handleRunPhotoAi = async (task: 'extract_text' | 'describe' | 'osint_scan') => {
    setAiPhotoError(null);
    setAiPhotoLoading(task);
    try {
      const canvas = renderBakedEditedCanvas(1280);
      const imageDataUrl = exportCanvasForAiAnalysis(canvas);
      const result = await analyzeImageWithAi({
        imageDataUrl,
        task,
        hint: photoCaption.trim() || undefined,
      });
      setAiPhotoResult(result);
      if (result.extractedText.trim()) {
        setExtractedTextDraft(result.extractedText);
      }
      if (!photoCaption.trim() && result.suggestedCaption.trim()) {
        setPhotoCaption(result.suggestedCaption.trim());
      }
      if (result.suggestedTags.length > 0) {
        setPhotoTags((prev) => Array.from(new Set([...prev, ...result.suggestedTags])).slice(0, 10));
      }
      onNotify?.(
        task === 'extract_text'
          ? 'Text extraction (OCR) complete.'
          : task === 'osint_scan'
          ? 'AI OSINT photo scan complete.'
          : 'AI photo analysis complete.'
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to analyze photo.';
      setAiPhotoError(msg);
    } finally {
      setAiPhotoLoading(null);
    }
  };

  const mergedPhotoIndicators = useMemo(() => {
    const seen = new Set<string>();
    const list: { type: string; value: string }[] = [];
    for (const item of aiPhotoResult?.detectedIndicators ?? []) {
      const key = `${item.type}:${item.value.toLowerCase()}`;
      if (!seen.has(key)) {
        seen.add(key);
        list.push(item);
      }
    }
    if (extractedTextDraft.trim()) {
      for (const ent of extractOsintEntities(extractedTextDraft)) {
        const key = `${ent.type}:${ent.value.toLowerCase()}`;
        if (!seen.has(key)) {
          seen.add(key);
          list.push({ type: ent.type, value: ent.value });
        }
      }
    }
    return list;
  }, [aiPhotoResult, extractedTextDraft]);

  const handleBakeEditsInPlace = async () => {
    if (!hasPhotoEdits) return;
    setPhotoProcessing(true);
    try {
      const canvas = renderBakedEditedCanvas(920);
      const res = await compressCanvasToMediaUrl(canvas);
      setPhotoUrl(res.dataUrl);
      resetPhotoEdits();
      setPhotoStats(
        `Edited: ${res.width}×${res.height} · ~${res.approxKb} KB${res.storedLocally ? ' (local)' : ' (cloud-ready)'}`
      );
      onNotify?.('Photo edits applied.');
    } catch (err) {
      onNotify?.(err instanceof Error ? err.message : 'Could not apply photo edits.');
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

  const handleSubmit = async () => {
    const now = Date.now();

    if (activeTab === 'photo') {
      let cleanUrl = photoUrl.trim();
      if (!cleanUrl) {
        onNotify?.('Add an image file or paste an image URL first.');
        return;
      }

      if (hasPhotoEdits) {
        setPhotoProcessing(true);
        try {
          const canvas = renderBakedEditedCanvas(920);
          const compressed = await compressCanvasToMediaUrl(canvas);
          cleanUrl = compressed.dataUrl;
          const ratio = compressed.width / Math.max(1, compressed.height);
          if (photoCropAspect !== 'full' || photoRotation === 90 || photoRotation === 270) {
            setPhotoWidth((w) => Math.max(160, Math.min(380, Math.round(photoHeight * ratio))));
          }
        } catch (err) {
          onNotify?.(err instanceof Error ? err.message : 'Could not save edited photo.');
          setPhotoProcessing(false);
          return;
        } finally {
          setPhotoProcessing(false);
        }
      }

      const nextMeta: Record<string, string> = { ...(editingNode?.metadata ?? {}) };
      if (extractedTextDraft.trim()) {
        nextMeta.extracted_text = extractedTextDraft.trim().slice(0, 2000);
      }
      if (aiPhotoResult?.visualSummary?.trim()) {
        nextMeta.ai_summary = aiPhotoResult.visualSummary.trim().slice(0, 800);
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
          tags: photoTags,
          metadata: nextMeta,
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
          tags: photoTags,
          metadata: nextMeta,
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

    if (activeTab === 'calendar') {
      const cleanTitle = calendarTitle.trim() || 'Calendar';
      const flushedCalendar = calendarFlushRef.current ? calendarFlushRef.current() : calendarData;
      setCalendarData(flushedCalendar);
      if (mode === 'edit' && editingNode) {
        onUpdateNode({
          ...editingNode,
          shape: 'calendar',
          text: cleanTitle,
          w: calendarWidth,
          h: calendarHeight,
          calendarData: flushedCalendar,
          updatedAt: now,
        });
      } else {
        onInsertNode({
          id: makeSafeId('n'),
          x: defaultCenter.x,
          y: defaultCenter.y,
          w: calendarWidth,
          h: calendarHeight,
          text: cleanTitle,
          shape: 'calendar',
          color: '#ffffff',
          borderColor: '#2563eb',
          borderWidth: 1.5,
          filled: true,
          calendarData: flushedCalendar,
          tags: ['calendar'],
          metadata: {},
          layer: 'Data',
          createdAt: now,
          updatedAt: now,
        });
      }
      onClose();
      return;
    }

    if (activeTab === 'map') {
      const cleanTitle = mapTitle.trim() || 'Map';
      if (mode === 'edit' && editingNode) {
        onUpdateNode({
          ...editingNode,
          shape: 'map',
          text: cleanTitle,
          w: mapWidth,
          h: mapHeight,
          mapData,
          updatedAt: now,
        });
      } else {
        onInsertNode({
          id: makeSafeId('n'),
          x: defaultCenter.x,
          y: defaultCenter.y,
          w: mapWidth,
          h: mapHeight,
          text: cleanTitle,
          shape: 'map',
          color: '#ffffff',
          borderColor: '#0f766e',
          borderWidth: 1.5,
          filled: true,
          mapData,
          tags: ['map'],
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
    { id: 'calendar', label: 'Calendar', icon: CalendarDays },
    { id: 'map', label: 'Map & Locations', icon: MapPin },
  ];

  return (
    <div className="fixed inset-0 z-50 bg-black/55 backdrop-blur-[1px] flex items-center justify-center p-3 sm:p-4">
      <div
        className={`w-full ${
          activeTab === 'photo' || activeTab === 'calendar' || activeTab === 'map'
            ? 'max-w-5xl'
            : 'max-w-3xl'
        } max-h-[92vh] flex flex-col bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-2xl overflow-hidden text-slate-900 dark:text-slate-100`}
      >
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
              ) : activeTab === 'calendar' ? (
                <CalendarDays className="w-4 h-4" />
              ) : activeTab === 'map' ? (
                <MapPin className="w-4 h-4" />
              ) : (
                <BarChart3 className="w-4 h-4" />
              )}
            </span>
            <div>
              <h2 className="text-sm font-semibold">
                {mode === 'edit'
                  ? activeTab === 'photo'
                    ? 'Edit Photo, Redact & AI OCR Studio'
                    : activeTab === 'video'
                    ? 'Edit Video'
                    : activeTab === 'table'
                    ? 'Edit Table Data'
                    : activeTab === 'calendar'
                    ? 'Calendar & Event Schedule'
                    : activeTab === 'map'
                    ? 'Interactive Google Map & Locations'
                    : 'Edit Graph / Chart Data'
                  : 'Insert Media, Calendar, Map or Data'}
              </h2>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                {activeTab === 'photo'
                  ? 'Crop, rotate, adjust, redact, extract text (OCR), and run AI & OSINT analysis on photos'
                  : activeTab === 'video'
                  ? 'Embed YouTube, Vimeo, direct MP4 URL, or attach a local video'
                  : activeTab === 'table'
                  ? 'Edit rows, columns, headers, or paste CSV spreadsheet data'
                  : activeTab === 'calendar'
                  ? 'Schedule events by date, track milestones, and link agenda items on your workspace canvas'
                  : activeTab === 'map'
                  ? 'Search Google Places, click the map to pin locations, and organize coordinates on your canvas'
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

        {/* Mode Tabs (shown in insert mode) */}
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
          {/* PHOTO TAB: Studio Editor + AI OCR & OSINT */}
          {activeTab === 'photo' && (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
              {/* Left Column: Upload, Metadata & AI/OCR Output */}
              <div className="lg:col-span-5 space-y-3">
                <label className="flex flex-col items-center justify-center gap-1.5 p-3.5 rounded-xl border-2 border-dashed border-slate-300 dark:border-slate-700 hover:border-blue-500 bg-slate-50/70 dark:bg-slate-950/40 cursor-pointer transition-colors">
                  <Upload className="w-4 h-4 text-blue-600" />
                  <span className="text-xs font-medium">
                    {photoProcessing ? 'Processing photo...' : 'Upload Photo from Device'}
                  </span>
                  <span className="text-[11px] text-slate-500">
                    PNG, JPG, WebP, GIF · supports full pixel editing &amp; OCR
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
                      resetPhotoEdits();
                      setPhotoUrl(e.target.value);
                    }}
                    className="w-full px-3 py-1.5 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium mb-1">Caption (optional)</label>
                  <input
                    type="text"
                    value={photoCaption}
                    placeholder="Figure 1: Evidence Screenshot"
                    onChange={(e) => setPhotoCaption(e.target.value)}
                    className="w-full px-3 py-1.5 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                  />
                </div>

                <div className="grid grid-cols-2 gap-2.5">
                  <div>
                    <label className="block text-xs font-medium mb-1">Image Fit</label>
                    <div className="grid grid-cols-2 gap-1">
                      {(['cover', 'contain'] as const).map((fit) => (
                        <button
                          key={fit}
                          type="button"
                          onClick={() => setPhotoFit(fit)}
                          className={`py-1 text-xs font-medium rounded-lg border capitalize ${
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
                      className="w-full px-2 py-1 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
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

                {photoTags.length > 0 && (
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="text-[11px] font-medium text-slate-500">Tags:</span>
                    {photoTags.map((tag) => (
                      <span
                        key={tag}
                        className="inline-flex items-center gap-1 px-2 py-0.5 text-[10px] font-medium rounded-md bg-blue-50 dark:bg-blue-950/50 text-blue-700 dark:text-blue-300 border border-blue-200 dark:border-blue-800"
                      >
                        #{tag}
                        <button
                          type="button"
                          onClick={() => setPhotoTags((prev) => prev.filter((t) => t !== tag))}
                          className="hover:text-red-500"
                        >
                          <X className="w-2.5 h-2.5" />
                        </button>
                      </span>
                    ))}
                  </div>
                )}

                {/* AI Photo & Text Extract Actions */}
                <div className="p-3 rounded-xl border border-indigo-200 dark:border-indigo-900/60 bg-indigo-50/50 dark:bg-indigo-950/20 space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5">
                      <Sparkles className="w-3.5 h-3.5 text-indigo-600 dark:text-indigo-400" />
                      <span className="text-xs font-semibold">AI Photo &amp; Text Extract</span>
                    </div>
                  </div>
                  <div className="grid grid-cols-3 gap-1.5">
                    <button
                      type="button"
                      disabled={!loadedPhotoImg || photoCorsBlocked || Boolean(aiPhotoLoading)}
                      onClick={() => void handleRunPhotoAi('extract_text')}
                      className="inline-flex items-center justify-center gap-1 px-2 py-1.5 text-[11px] font-medium rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white disabled:opacity-45"
                    >
                      {aiPhotoLoading === 'extract_text' ? (
                        <Loader2 className="w-3 h-3 animate-spin" />
                      ) : (
                        <ScanText className="w-3 h-3" />
                      )}
                      <span>Extract Text</span>
                    </button>
                    <button
                      type="button"
                      disabled={!loadedPhotoImg || photoCorsBlocked || Boolean(aiPhotoLoading)}
                      onClick={() => void handleRunPhotoAi('describe')}
                      className="inline-flex items-center justify-center gap-1 px-2 py-1.5 text-[11px] font-medium rounded-lg border border-indigo-300 dark:border-indigo-700 bg-white dark:bg-slate-900 hover:bg-indigo-50 dark:hover:bg-indigo-950/40 disabled:opacity-45"
                    >
                      {aiPhotoLoading === 'describe' ? (
                        <Loader2 className="w-3 h-3 animate-spin" />
                      ) : (
                        <Sparkles className="w-3 h-3 text-indigo-600 dark:text-indigo-400" />
                      )}
                      <span>AI Describe</span>
                    </button>
                    <button
                      type="button"
                      disabled={!loadedPhotoImg || photoCorsBlocked || Boolean(aiPhotoLoading)}
                      onClick={() => void handleRunPhotoAi('osint_scan')}
                      className="inline-flex items-center justify-center gap-1 px-2 py-1.5 text-[11px] font-medium rounded-lg border border-amber-300 dark:border-amber-700 bg-white dark:bg-slate-900 hover:bg-amber-50 dark:hover:bg-amber-950/40 disabled:opacity-45"
                    >
                      {aiPhotoLoading === 'osint_scan' ? (
                        <Loader2 className="w-3 h-3 animate-spin" />
                      ) : (
                        <Radar className="w-3 h-3 text-amber-600 dark:text-amber-400" />
                      )}
                      <span>OSINT Scan</span>
                    </button>
                  </div>

                  {aiPhotoError && (
                    <p className="text-[11px] text-red-600 dark:text-red-400">{aiPhotoError}</p>
                  )}

                  {(extractedTextDraft || aiPhotoResult) && (
                    <div className="space-y-2 pt-1 border-t border-indigo-200/70 dark:border-indigo-900/50">
                      {aiPhotoResult?.visualSummary && (
                        <p className="text-[11px] text-slate-700 dark:text-slate-300 leading-relaxed">
                          {aiPhotoResult.visualSummary}
                        </p>
                      )}

                      {aiPhotoResult && aiPhotoResult.osintClues.length > 0 && (
                        <div className="space-y-1">
                          <span className="text-[10px] font-semibold uppercase tracking-wider text-amber-700 dark:text-amber-400">
                            Visual OSINT Clues
                          </span>
                          <ul className="space-y-0.5 text-[11px] text-slate-700 dark:text-slate-300 list-disc pl-4">
                            {aiPhotoResult.osintClues.map((clue, idx) => (
                              <li key={idx}>{clue}</li>
                            ))}
                          </ul>
                        </div>
                      )}

                      <div>
                        <div className="flex items-center justify-between mb-1">
                          <span className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                            Extracted Text (OCR)
                          </span>
                          <div className="flex items-center gap-1.5">
                            {extractedTextDraft.trim() && (
                              <button
                                type="button"
                                onClick={() => {
                                  navigator.clipboard.writeText(extractedTextDraft).catch(() => {});
                                  onNotify?.('Extracted text copied.');
                                }}
                                className="inline-flex items-center gap-1 px-1.5 py-0.5 text-[10px] font-medium rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100"
                              >
                                <Copy className="w-2.5 h-2.5" />
                                Copy
                              </button>
                            )}
                            {extractedTextDraft.trim() && (
                              <button
                                type="button"
                                onClick={() =>
                                  setPhotoCaption(extractedTextDraft.trim().split('\n')[0].slice(0, 80))
                                }
                                className="px-1.5 py-0.5 text-[10px] font-medium rounded border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100"
                              >
                                Use as Caption
                              </button>
                            )}
                          </div>
                        </div>
                        <textarea
                          rows={3}
                          value={extractedTextDraft}
                          onChange={(e) => setExtractedTextDraft(e.target.value)}
                          placeholder="No text detected yet..."
                          className="w-full px-2.5 py-1.5 text-[11px] font-mono rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
                        />
                      </div>

                      {mergedPhotoIndicators.length > 0 && (
                        <div className="space-y-1.5">
                          <span className="text-[10px] font-semibold uppercase tracking-wider text-blue-600 dark:text-blue-400">
                            Detected Indicators ({mergedPhotoIndicators.length})
                          </span>
                          <div className="flex flex-wrap gap-1">
                            {mergedPhotoIndicators.slice(0, 10).map((ind, i) => (
                              <span
                                key={`${ind.type}:${ind.value}:${i}`}
                                className="px-1.5 py-0.5 text-[10px] font-mono rounded bg-blue-100/80 dark:bg-blue-950/70 text-blue-800 dark:text-blue-200 border border-blue-200 dark:border-blue-800"
                              >
                                {ind.type.toUpperCase()}: {ind.value}
                              </span>
                            ))}
                          </div>
                        </div>
                      )}

                      {onSendToOsint && (extractedTextDraft.trim() || mergedPhotoIndicators.length > 0) && (
                        <button
                          type="button"
                          onClick={() => {
                            const combined = [
                              extractedTextDraft.trim(),
                              mergedPhotoIndicators.length > 0
                                ? `\nIndicators:\n${mergedPhotoIndicators.map((i) => i.value).join('\n')}`
                                : '',
                            ]
                              .filter(Boolean)
                              .join('\n');
                            onSendToOsint(combined, photoCaption.trim() || 'Photo OCR');
                            onClose();
                          }}
                          className="w-full inline-flex items-center justify-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg bg-amber-600 hover:bg-amber-700 text-white"
                        >
                          <Radar className="w-3.5 h-3.5" />
                          <span>Send Extracted Text &amp; Indicators to OSINT Lab</span>
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </div>

              {/* Right Column: Interactive Photo Studio Canvas */}
              <div className="lg:col-span-7 flex flex-col rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50 dark:bg-slate-950 overflow-hidden">
                {/* Editor Toolbar */}
                <div className="flex flex-wrap items-center gap-1.5 px-3 py-2 border-b border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900">
                  <button
                    type="button"
                    disabled={!loadedPhotoImg}
                    onClick={() =>
                      setPhotoRotation((r) => (((r + 270) % 360) as 0 | 90 | 180 | 270))
                    }
                    title="Rotate Left 90°"
                    className="p-1.5 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    disabled={!loadedPhotoImg}
                    onClick={() =>
                      setPhotoRotation((r) => (((r + 90) % 360) as 0 | 90 | 180 | 270))
                    }
                    title="Rotate Right 90°"
                    className="p-1.5 rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800 disabled:opacity-40"
                  >
                    <RotateCw className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    disabled={!loadedPhotoImg}
                    onClick={() => setPhotoFlipH((v) => !v)}
                    title="Flip Horizontal"
                    className={`p-1.5 rounded-lg border ${
                      photoFlipH
                        ? 'bg-blue-600 text-white border-blue-600'
                        : 'border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800'
                    } disabled:opacity-40`}
                  >
                    <FlipHorizontal2 className="w-3.5 h-3.5" />
                  </button>
                  <button
                    type="button"
                    disabled={!loadedPhotoImg}
                    onClick={() => setPhotoFlipV((v) => !v)}
                    title="Flip Vertical"
                    className={`p-1.5 rounded-lg border ${
                      photoFlipV
                        ? 'bg-blue-600 text-white border-blue-600'
                        : 'border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800'
                    } disabled:opacity-40`}
                  >
                    <FlipVertical2 className="w-3.5 h-3.5" />
                  </button>

                  <span className="h-4 w-px bg-slate-200 dark:bg-slate-700 mx-0.5" />

                  <div className="inline-flex items-center gap-1">
                    <Crop className="w-3.5 h-3.5 text-slate-400" />
                    {(['full', '1:1', '4:3', '16:9'] as const).map((aspect) => (
                      <button
                        key={aspect}
                        type="button"
                        disabled={!loadedPhotoImg}
                        onClick={() => setPhotoCropAspect(aspect)}
                        className={`px-2 py-1 text-[11px] font-medium rounded-md border ${
                          photoCropAspect === aspect
                            ? 'bg-blue-600 text-white border-blue-600'
                            : 'border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800'
                        } disabled:opacity-40`}
                      >
                        {aspect === 'full' ? 'Full' : aspect}
                      </button>
                    ))}
                  </div>

                  <span className="h-4 w-px bg-slate-200 dark:bg-slate-700 mx-0.5" />

                  <button
                    type="button"
                    disabled={!loadedPhotoImg}
                    onClick={() =>
                      setPhotoAnnotTool((t) => (t === 'redact' ? 'none' : 'redact'))
                    }
                    title="Drag a blackout redaction box on the photo"
                    className={`inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded-md border ${
                      photoAnnotTool === 'redact'
                        ? 'bg-slate-900 dark:bg-slate-100 text-white dark:text-slate-900 border-slate-900 dark:border-slate-100'
                        : 'border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800'
                    } disabled:opacity-40`}
                  >
                    <Square className="w-3 h-3 fill-current" />
                    <span>Redact</span>
                  </button>
                  <button
                    type="button"
                    disabled={!loadedPhotoImg}
                    onClick={() =>
                      setPhotoAnnotTool((t) => (t === 'highlight' ? 'none' : 'highlight'))
                    }
                    title="Drag a highlight box on the photo"
                    className={`inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded-md border ${
                      photoAnnotTool === 'highlight'
                        ? 'bg-amber-500 text-white border-amber-500'
                        : 'border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800'
                    } disabled:opacity-40`}
                  >
                    <Highlighter className="w-3 h-3" />
                    <span>Highlight</span>
                  </button>

                  {photoBoxes.length > 0 && (
                    <button
                      type="button"
                      onClick={() => setPhotoBoxes((prev) => prev.slice(0, -1))}
                      title="Undo Last Box"
                      className="inline-flex items-center gap-1 px-2 py-1 text-[11px] rounded-md border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
                    >
                      <Undo2 className="w-3 h-3" />
                    </button>
                  )}

                  <button
                    type="button"
                    disabled={!loadedPhotoImg}
                    onClick={() => setShowPhotoAdjustPanel((v) => !v)}
                    className={`inline-flex items-center gap-1 px-2 py-1 text-[11px] font-medium rounded-md border ml-auto ${
                      showPhotoAdjustPanel
                        ? 'bg-blue-50 dark:bg-blue-950/50 text-blue-600 dark:text-blue-400 border-blue-300 dark:border-blue-800'
                        : 'border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800'
                    } disabled:opacity-40`}
                  >
                    <SlidersHorizontal className="w-3 h-3" />
                    <span>Adjust</span>
                  </button>
                </div>

                {/* Filter Presets & Sliders Drawer */}
                {loadedPhotoImg && showPhotoAdjustPanel && (
                  <div className="px-3 py-2.5 border-b border-slate-200 dark:border-slate-800 bg-slate-50/90 dark:bg-slate-900/70 space-y-2.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-[11px] font-medium text-slate-500 mr-1">Filter:</span>
                      {(
                        [
                          { id: 'none', label: 'Original' },
                          { id: 'ocr', label: 'Sharp OCR' },
                          { id: 'grayscale', label: 'B&W' },
                          { id: 'warm', label: 'Warm' },
                          { id: 'invert', label: 'Invert' },
                        ] as const
                      ).map((preset) => (
                        <button
                          key={preset.id}
                          type="button"
                          onClick={() => setPhotoFilterPreset(preset.id)}
                          className={`px-2 py-0.5 text-[11px] font-medium rounded border ${
                            photoFilterPreset === preset.id
                              ? 'bg-blue-600 text-white border-blue-600'
                              : 'border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950'
                          }`}
                        >
                          {preset.label}
                        </button>
                      ))}
                    </div>

                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-[11px]">
                      <label className="space-y-0.5">
                        <span className="flex justify-between text-slate-600 dark:text-slate-400">
                          <span>Brightness</span>
                          <span className="font-mono">{photoBrightness}%</span>
                        </span>
                        <input
                          type="range"
                          min={60}
                          max={150}
                          value={photoBrightness}
                          onChange={(e) => setPhotoBrightness(Number(e.target.value))}
                          className="w-full accent-blue-600"
                        />
                      </label>
                      <label className="space-y-0.5">
                        <span className="flex justify-between text-slate-600 dark:text-slate-400">
                          <span>Contrast</span>
                          <span className="font-mono">{photoContrast}%</span>
                        </span>
                        <input
                          type="range"
                          min={60}
                          max={180}
                          value={photoContrast}
                          onChange={(e) => setPhotoContrast(Number(e.target.value))}
                          className="w-full accent-blue-600"
                        />
                      </label>
                      <label className="space-y-0.5">
                        <span className="flex justify-between text-slate-600 dark:text-slate-400">
                          <span>Saturation</span>
                          <span className="font-mono">{photoSaturation}%</span>
                        </span>
                        <input
                          type="range"
                          min={0}
                          max={200}
                          value={photoSaturation}
                          onChange={(e) => setPhotoSaturation(Number(e.target.value))}
                          className="w-full accent-blue-600"
                        />
                      </label>
                      <label className="space-y-0.5">
                        <span className="flex justify-between text-slate-600 dark:text-slate-400">
                          <span>Crop Zoom</span>
                          <span className="font-mono">{photoCropZoom.toFixed(1)}×</span>
                        </span>
                        <input
                          type="range"
                          min={1}
                          max={2.4}
                          step={0.05}
                          value={photoCropZoom}
                          onChange={(e) => setPhotoCropZoom(Number(e.target.value))}
                          className="w-full accent-blue-600"
                        />
                      </label>
                    </div>

                    {(photoCropZoom > 1.01 || photoCropAspect !== 'full') && (
                      <div className="grid grid-cols-2 gap-3 text-[11px]">
                        <label className="space-y-0.5">
                          <span className="flex justify-between text-slate-600 dark:text-slate-400">
                            <span>Pan X</span>
                            <span className="font-mono">{Math.round(photoCropPanX * 100)}%</span>
                          </span>
                          <input
                            type="range"
                            min={-0.5}
                            max={0.5}
                            step={0.02}
                            value={photoCropPanX}
                            onChange={(e) => setPhotoCropPanX(Number(e.target.value))}
                            className="w-full accent-blue-600"
                          />
                        </label>
                        <label className="space-y-0.5">
                          <span className="flex justify-between text-slate-600 dark:text-slate-400">
                            <span>Pan Y</span>
                            <span className="font-mono">{Math.round(photoCropPanY * 100)}%</span>
                          </span>
                          <input
                            type="range"
                            min={-0.5}
                            max={0.5}
                            step={0.02}
                            value={photoCropPanY}
                            onChange={(e) => setPhotoCropPanY(Number(e.target.value))}
                            className="w-full accent-blue-600"
                          />
                        </label>
                      </div>
                    )}
                  </div>
                )}

                {/* Status Bar Above Canvas */}
                <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-1.5 border-b border-slate-200 dark:border-slate-800 text-[11px] text-slate-500">
                  <span>
                    {photoAnnotTool === 'redact'
                      ? 'Drag on the image to draw a blackout redaction box'
                      : photoAnnotTool === 'highlight'
                      ? 'Drag on the image to draw a highlight box'
                      : hasPhotoEdits
                      ? 'Live Edited Preview (edits auto-save on Save)'
                      : 'Live Photo Editor Preview'}
                  </span>
                  <div className="flex items-center gap-2">
                    {hasPhotoEdits && (
                      <>
                        <button
                          type="button"
                          disabled={photoProcessing || photoCorsBlocked}
                          onClick={() => void handleBakeEditsInPlace()}
                          className="px-2 py-0.5 rounded bg-emerald-600 text-white text-[10px] font-semibold hover:bg-emerald-700 disabled:opacity-45"
                        >
                          Apply Edits Now
                        </button>
                        <button
                          type="button"
                          onClick={resetPhotoEdits}
                          className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-200 text-[10px] font-semibold"
                        >
                          <Eraser className="w-2.5 h-2.5" /> Reset
                        </button>
                      </>
                    )}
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
                </div>

                {/* Canvas Stage */}
                <div className="flex-1 min-h-[290px] flex flex-col items-center justify-center p-3 gap-2">
                  {loadedPhotoImg ? (
                    <div className="relative max-w-full rounded-xl border border-slate-300 dark:border-slate-700 bg-white dark:bg-slate-900 overflow-hidden shadow-xs">
                      <div className="relative overflow-hidden flex items-center justify-center bg-slate-900">
                        <canvas
                          ref={photoEditorCanvasRef}
                          onPointerDown={(e) => {
                            if (photoAnnotTool === 'none') return;
                            const canvas = photoEditorCanvasRef.current;
                            if (!canvas) return;
                            const rect = canvas.getBoundingClientRect();
                            if (rect.width <= 0 || rect.height <= 0) return;
                            const nx = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
                            const ny = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
                            e.currentTarget.setPointerCapture(e.pointerId);
                            setDragBoxStart({ nx, ny });
                            setDragBoxPreview({
                              id: 'draft',
                              kind: photoAnnotTool,
                              nx,
                              ny,
                              nw: 0,
                              nh: 0,
                            });
                          }}
                          onPointerMove={(e) => {
                            if (!dragBoxStart || photoAnnotTool === 'none') return;
                            const canvas = photoEditorCanvasRef.current;
                            if (!canvas) return;
                            const rect = canvas.getBoundingClientRect();
                            const cx = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
                            const cy = Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height));
                            setDragBoxPreview({
                              id: 'draft',
                              kind: photoAnnotTool,
                              nx: Math.min(dragBoxStart.nx, cx),
                              ny: Math.min(dragBoxStart.ny, cy),
                              nw: Math.abs(cx - dragBoxStart.nx),
                              nh: Math.abs(cy - dragBoxStart.ny),
                            });
                          }}
                          onPointerUp={() => {
                            if (dragBoxPreview && dragBoxPreview.nw > 0.015 && dragBoxPreview.nh > 0.015) {
                              const committed: PhotoAnnotBox = {
                                ...dragBoxPreview,
                                id: makeSafeId('box'),
                              };
                              setPhotoBoxes((prev) => [...prev, committed]);
                            }
                            setDragBoxStart(null);
                            setDragBoxPreview(null);
                          }}
                          className={`max-w-full max-h-[300px] w-auto h-auto block transition-all ${
                            photoAnnotTool !== 'none' ? 'cursor-crosshair touch-none' : ''
                          } ${
                            photoBlurred && !photoPeekPreview && photoAnnotTool === 'none'
                              ? 'blur-xl scale-105'
                              : ''
                          }`}
                        />
                        {photoBlurred && !photoPeekPreview && photoAnnotTool === 'none' && (
                          <div className="absolute inset-0 bg-slate-950/45 flex flex-col items-center justify-center gap-1.5 text-white pointer-events-none">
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
                  ) : photoLoadError ? (
                    <div className="text-center text-xs text-red-500 space-y-1.5 px-4">
                      <p>{photoLoadError}</p>
                    </div>
                  ) : (
                    <div className="text-center text-xs text-slate-400 space-y-1.5">
                      <ImagePlus className="w-8 h-8 mx-auto opacity-45" />
                      <p>Upload a file or enter an image URL to edit &amp; analyze</p>
                    </div>
                  )}

                  {photoCorsBlocked && (
                    <p className="text-[11px] text-amber-600 dark:text-amber-400 text-center max-w-md">
                      Note: This remote host restricts cross-origin canvas access (CORS). Preview works,
                      but to save pixel edits or run AI OCR, upload the image file directly.
                    </p>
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

          {/* CALENDAR TAB */}
          {activeTab === 'calendar' && (
            <CalendarEditorView
              title={calendarTitle}
              onChangeTitle={setCalendarTitle}
              calendarData={calendarData}
              onChangeCalendarData={(nextCal) => {
                setCalendarData(nextCal);
                persistCalendarEdit(nextCal);
              }}
              cardWidth={calendarWidth}
              cardHeight={calendarHeight}
              onChangeCardSize={(w, h) => {
                setCalendarWidth(w);
                setCalendarHeight(h);
                persistCalendarEdit(calendarData, { w, h });
              }}
              flushPendingRef={calendarFlushRef}
              isEditMode={mode === 'edit'}
              lastSavedAt={calendarLastSavedAt}
              onSpawnEventsAsNodes={
                onSpawnSubNodes
                  ? (events) => {
                      const anchorX = editingNode ? editingNode.x : defaultCenter.x;
                      const anchorY = editingNode ? editingNode.y : defaultCenter.y;
                      const now = Date.now();
                      const spawnedNodes: GraphNode[] = events.map((ev, idx) => {
                        const angle = (2 * Math.PI * idx) / Math.max(1, events.length);
                        const radius = 210 + (idx % 2) * 35;
                        return {
                          id: makeSafeId('evn'),
                          pageId: editingNode?.pageId,
                          x: Math.round(anchorX + Math.cos(angle) * radius),
                          y: Math.round(anchorY + Math.sin(angle) * radius),
                          w: 176,
                          h: 64,
                          text: `${ev.date}${ev.time ? ` ${ev.time}` : ''}: ${ev.title}`.slice(0, 80),
                          shape: 'rounded',
                          color: '#eff6ff',
                          borderColor: ev.color || '#2563eb',
                          icon: '📅',
                          iconPosition: 'left',
                          tags: ['calendar-event', ...(ev.location ? ['location'] : [])],
                          metadata: {
                            date: ev.date,
                            ...(ev.time ? { time: ev.time } : {}),
                            ...(ev.location ? { location: ev.location } : {}),
                            ...(ev.notes ? { notes: ev.notes } : {}),
                          },
                          layer: 'Data',
                          createdAt: now,
                          updatedAt: now,
                        };
                      });
                      const spawnedEdges: GraphEdge[] = editingNode
                        ? spawnedNodes.map((sn) => ({
                            id: makeSafeId('eve'),
                            pageId: editingNode.pageId,
                            a: editingNode.id,
                            b: sn.id,
                            label: 'scheduled',
                            color: '#2563eb',
                            width: 1.6,
                            arrow: 'forward',
                            type: 'curved',
                            lineStyle: 'solid',
                            weight: 1,
                            layer: 'Data',
                            createdAt: now,
                            updatedAt: now,
                          }))
                        : [];
                      onSpawnSubNodes(spawnedNodes, spawnedEdges);
                      onNotify?.(`Spawned ${spawnedNodes.length} calendar event node(s) onto canvas.`);
                    }
                  : undefined
              }
            />
          )}

          {/* MAP & LOCATIONS TAB */}
          {activeTab === 'map' && (
            <GoogleMapLocationsView
              title={mapTitle}
              onChangeTitle={setMapTitle}
              mapData={mapData}
              onChangeMapData={setMapData}
              cardWidth={mapWidth}
              cardHeight={mapHeight}
              onChangeCardSize={(w, h) => {
                setMapWidth(w);
                setMapHeight(h);
              }}
              onSpawnLocationsAsNodes={
                onSpawnSubNodes
                  ? (locs) => {
                      const anchorX = editingNode ? editingNode.x : defaultCenter.x;
                      const anchorY = editingNode ? editingNode.y : defaultCenter.y;
                      const now = Date.now();
                      const spawnedNodes: GraphNode[] = locs.map((loc, idx) => {
                        const angle = (2 * Math.PI * idx) / Math.max(1, locs.length);
                        const radius = 220 + (idx % 2) * 40;
                        return {
                          id: makeSafeId('locn'),
                          pageId: editingNode?.pageId,
                          x: Math.round(anchorX + Math.cos(angle) * radius),
                          y: Math.round(anchorY + Math.sin(angle) * radius),
                          w: 185,
                          h: 66,
                          text: loc.label.slice(0, 72),
                          shape: 'rounded',
                          color: '#f0fdfa',
                          borderColor: loc.color || '#0f766e',
                          icon: '📍',
                          iconPosition: 'left',
                          tags: ['map-location', ...(loc.category ? [String(loc.category).toLowerCase()] : [])],
                          metadata: {
                            lat: String(loc.lat),
                            lng: String(loc.lng),
                            ...(loc.address ? { address: loc.address } : {}),
                            ...(loc.category ? { category: String(loc.category) } : {}),
                            ...(loc.date ? { date: loc.date } : {}),
                            ...(loc.notes ? { notes: loc.notes } : {}),
                          },
                          layer: 'Data',
                          createdAt: now,
                          updatedAt: now,
                        };
                      });
                      const spawnedEdges: GraphEdge[] = editingNode
                        ? spawnedNodes.map((sn) => ({
                            id: makeSafeId('loce'),
                            pageId: editingNode.pageId,
                            a: editingNode.id,
                            b: sn.id,
                            label: 'location',
                            color: '#0f766e',
                            width: 1.6,
                            arrow: 'forward',
                            type: 'curved',
                            lineStyle: 'solid',
                            weight: 1,
                            layer: 'Data',
                            createdAt: now,
                            updatedAt: now,
                          }))
                        : [];
                      onSpawnSubNodes(spawnedNodes, spawnedEdges);
                      onNotify?.(`Spawned ${spawnedNodes.length} location node(s) onto canvas.`);
                    }
                  : undefined
              }
              onNotify={onNotify}
            />
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 px-5 py-3.5 border-t border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/50">
          <button
            type="button"
            onClick={onClose}
            className="px-3.5 py-1.5 text-xs font-medium rounded-lg border border-slate-200 dark:border-slate-700 hover:bg-slate-100 dark:hover:bg-slate-800"
          >
            {mode === 'edit' && activeTab === 'calendar' ? 'Close' : 'Cancel'}
          </button>
          <button
            type="button"
            disabled={photoProcessing || videoProcessing}
            onClick={() => void handleSubmit()}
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
                : activeTab === 'calendar'
                ? 'Add Calendar to Canvas'
                : activeTab === 'map'
                ? 'Add Map to Canvas'
                : 'Add Chart to Canvas'}
            </span>
          </button>
        </div>
      </div>
    </div>
  );
};
