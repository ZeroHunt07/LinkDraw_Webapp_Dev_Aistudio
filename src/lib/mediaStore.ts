import type { ChartData, ChartDataPoint, ChartType, NodeShape, TableData } from '../types/linkdraw';

const DB_NAME = 'linkdraw_media_v1';
const STORE_NAME = 'blobs';
const IDB_PREFIX = 'idb://';

export const CHART_PALETTE = [
  '#2563eb',
  '#10b981',
  '#f59e0b',
  '#ef4444',
  '#8b5cf6',
  '#06b6d4',
  '#ec4899',
  '#84cc16',
];

function openMediaDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB is unavailable in this browser.'));
      return;
    }
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('Failed to open media store.'));
  });
}

const objectUrlCache = new Map<string, string>();
const objectUrlInFlight = new Map<string, Promise<string | null>>();

export function isLocalMediaUri(uri?: string | null): boolean {
  return Boolean(uri && uri.startsWith(IDB_PREFIX));
}

export async function saveLocalMediaBlob(blob: Blob): Promise<string> {
  const id = `media_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  const uri = `${IDB_PREFIX}${id}`;
  const db = await openMediaDB();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, 'readwrite');
    tx.objectStore(STORE_NAME).put(blob, id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('Failed to save media blob.'));
  });
  const objUrl = URL.createObjectURL(blob);
  objectUrlCache.set(uri, objUrl);
  return uri;
}

export async function getLocalMediaObjectUrl(uri?: string | null): Promise<string | null> {
  if (!uri) return null;
  if (!isLocalMediaUri(uri)) return uri;
  const cached = objectUrlCache.get(uri);
  if (cached) return cached;
  const existing = objectUrlInFlight.get(uri);
  if (existing) return existing;

  const id = uri.slice(IDB_PREFIX.length);
  const promise = (async () => {
    try {
      const db = await openMediaDB();
      const blob = await new Promise<Blob | undefined>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const req = tx.objectStore(STORE_NAME).get(id);
        req.onsuccess = () => resolve(req.result as Blob | undefined);
        req.onerror = () => reject(req.error);
      });
      if (!blob) return null;
      const url = URL.createObjectURL(blob);
      objectUrlCache.set(uri, url);
      return url;
    } catch {
      return null;
    } finally {
      objectUrlInFlight.delete(uri);
    }
  })();

  objectUrlInFlight.set(uri, promise);
  return promise;
}

export async function deleteLocalMedia(uri?: string | null): Promise<void> {
  if (!uri || !isLocalMediaUri(uri)) return;
  const id = uri.slice(IDB_PREFIX.length);
  const cached = objectUrlCache.get(uri);
  if (cached) {
    URL.revokeObjectURL(cached);
    objectUrlCache.delete(uri);
  }
  try {
    const db = await openMediaDB();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // ignore cleanup failure
  }
}

// --- Canvas Image Cache & Async Load Notification ---

type MediaReadyListener = () => void;
const mediaReadyListeners = new Set<MediaReadyListener>();

export function subscribeCanvasMediaReady(listener: MediaReadyListener): () => void {
  mediaReadyListeners.add(listener);
  return () => mediaReadyListeners.delete(listener);
}

function notifyCanvasMediaReady() {
  mediaReadyListeners.forEach((fn) => {
    try {
      fn();
    } catch {
      // ignore listener errors
    }
  });
}

interface ImageCacheEntry {
  status: 'loading' | 'loaded' | 'error';
  img?: HTMLImageElement;
}

const canvasImageCache = new Map<string, ImageCacheEntry>();

export function getCachedCanvasImage(
  src?: string | null,
  onReady?: () => void
): { status: 'empty' | 'loading' | 'loaded' | 'error'; img?: HTMLImageElement } {
  const clean = (src ?? '').trim();
  if (!clean) return { status: 'empty' };

  if (isLocalMediaUri(clean)) {
    const resolved = objectUrlCache.get(clean);
    if (!resolved) {
      if (!objectUrlInFlight.has(clean)) {
        void getLocalMediaObjectUrl(clean).then((url) => {
          if (url) {
            onReady?.();
            notifyCanvasMediaReady();
          }
        });
      }
      return { status: 'loading' };
    }
    return getCachedCanvasImage(resolved, onReady);
  }

  const cached = canvasImageCache.get(clean);
  if (cached) {
    if (cached.status === 'loaded' && cached.img) {
      return { status: 'loaded', img: cached.img };
    }
    return { status: cached.status };
  }

  const entry: ImageCacheEntry = { status: 'loading' };
  canvasImageCache.set(clean, entry);

  const loadWithCors = (useCors: boolean) => {
    const img = new Image();
    if (useCors && /^https?:\/\//i.test(clean)) {
      img.crossOrigin = 'anonymous';
    }
    img.onload = () => {
      entry.status = 'loaded';
      entry.img = img;
      onReady?.();
      notifyCanvasMediaReady();
    };
    img.onerror = () => {
      if (useCors && /^https?:\/\//i.test(clean)) {
        // Retry without CORS so remote URLs without Access-Control-Allow-Origin still display on canvas
        loadWithCors(false);
        return;
      }
      entry.status = 'error';
      onReady?.();
      notifyCanvasMediaReady();
    };
    img.src = clean;
  };

  loadWithCors(true);
  return { status: 'loading' };
}

// --- Image Compression for Safe Firestore Sync ---

function readImageElementFromFile(file: File): Promise<{ img: HTMLImageElement; revoke: () => void }> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => resolve({ img, revoke: () => URL.revokeObjectURL(url) });
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Could not decode image file.'));
    };
    img.src = url;
  });
}

export async function compressImageFileToDataUrl(
  file: File,
  maxDimension = 760,
  maxChars = 115_000
): Promise<{ dataUrl: string; width: number; height: number; approxKb: number; storedLocally: boolean }> {
  const { img, revoke } = await readImageElementFromFile(file);
  try {
    const srcW = Math.max(1, img.naturalWidth || img.width || 320);
    const srcH = Math.max(1, img.naturalHeight || img.height || 240);

    let targetMax = maxDimension;
    let bestDataUrl = '';
    let bestW = srcW;
    let bestH = srcH;

    for (let pass = 0; pass < 4; pass++) {
      const scale = Math.min(1, targetMax / Math.max(srcW, srcH));
      const w = Math.max(40, Math.round(srcW * scale));
      const h = Math.max(40, Math.round(srcH * scale));
      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      if (!ctx) break;
      ctx.drawImage(img, 0, 0, w, h);

      const hasAlphaHint = file.type === 'image/png' || file.type === 'image/webp' || file.type === 'image/svg+xml';
      const mimeCandidates = hasAlphaHint ? ['image/webp', 'image/jpeg'] : ['image/jpeg', 'image/webp'];

      for (const mime of mimeCandidates) {
        for (const q of [0.84, 0.72, 0.58, 0.44]) {
          const out = canvas.toDataURL(mime, q);
          bestDataUrl = out;
          bestW = w;
          bestH = h;
          if (out.length <= maxChars) {
            return {
              dataUrl: out,
              width: w,
              height: h,
              approxKb: Math.max(1, Math.round((out.length * 0.75) / 1024)),
              storedLocally: false,
            };
          }
        }
      }
      targetMax = Math.round(targetMax * 0.7);
    }

    if (bestDataUrl && bestDataUrl.length <= 165_000) {
      return {
        dataUrl: bestDataUrl,
        width: bestW,
        height: bestH,
        approxKb: Math.max(1, Math.round((bestDataUrl.length * 0.75) / 1024)),
        storedLocally: false,
      };
    }

    // Fallback to IndexedDB binary storage if ultra-large
    const uri = await saveLocalMediaBlob(file);
    return {
      dataUrl: uri,
      width: srcW,
      height: srcH,
      approxKb: Math.max(1, Math.round(file.size / 1024)),
      storedLocally: true,
    };
  } finally {
    revoke();
  }
}

export async function compressCanvasToMediaUrl(
  sourceCanvas: HTMLCanvasElement,
  maxDimension = 860,
  maxChars = 115_000
): Promise<{ dataUrl: string; width: number; height: number; approxKb: number; storedLocally: boolean }> {
  const srcW = Math.max(1, sourceCanvas.width || 320);
  const srcH = Math.max(1, sourceCanvas.height || 240);

  let targetMax = maxDimension;
  let bestDataUrl = '';
  let bestW = srcW;
  let bestH = srcH;

  for (let pass = 0; pass < 4; pass++) {
    const scale = Math.min(1, targetMax / Math.max(srcW, srcH));
    const w = Math.max(40, Math.round(srcW * scale));
    const h = Math.max(40, Math.round(srcH * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) break;
    ctx.drawImage(sourceCanvas, 0, 0, w, h);

    for (const mime of ['image/jpeg', 'image/webp']) {
      for (const q of [0.88, 0.76, 0.62, 0.48]) {
        const out = canvas.toDataURL(mime, q);
        bestDataUrl = out;
        bestW = w;
        bestH = h;
        if (out.length <= maxChars) {
          return {
            dataUrl: out,
            width: w,
            height: h,
            approxKb: Math.max(1, Math.round((out.length * 0.75) / 1024)),
            storedLocally: false,
          };
        }
      }
    }
    targetMax = Math.round(targetMax * 0.72);
  }

  if (bestDataUrl && bestDataUrl.length <= 165_000) {
    return {
      dataUrl: bestDataUrl,
      width: bestW,
      height: bestH,
      approxKb: Math.max(1, Math.round((bestDataUrl.length * 0.75) / 1024)),
      storedLocally: false,
    };
  }

  const blob = await new Promise<Blob | null>((resolve) =>
    sourceCanvas.toBlob((b) => resolve(b), 'image/jpeg', 0.85)
  );
  if (!blob) {
    throw new Error('Could not export edited image.');
  }
  const uri = await saveLocalMediaBlob(blob);
  return {
    dataUrl: uri,
    width: srcW,
    height: srcH,
    approxKb: Math.max(1, Math.round(blob.size / 1024)),
    storedLocally: true,
  };
}

export function exportCanvasForAiAnalysis(
  sourceCanvas: HTMLCanvasElement,
  maxDimension = 1280,
  maxChars = 900_000
): string {
  const srcW = Math.max(1, sourceCanvas.width || 320);
  const srcH = Math.max(1, sourceCanvas.height || 240);
  let targetMax = maxDimension;

  for (let pass = 0; pass < 3; pass++) {
    const scale = Math.min(1, targetMax / Math.max(srcW, srcH));
    const w = Math.max(40, Math.round(srcW * scale));
    const h = Math.max(40, Math.round(srcH * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) break;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(sourceCanvas, 0, 0, w, h);

    for (const q of [0.9, 0.8, 0.68]) {
      const out = canvas.toDataURL('image/jpeg', q);
      if (out.length <= maxChars) return out;
    }
    targetMax = Math.round(targetMax * 0.72);
  }
  return sourceCanvas.toDataURL('image/jpeg', 0.65);
}

// --- Video URL Parsing & Local Video Poster Capture ---

export interface ParsedVideoSource {
  kind: 'youtube' | 'vimeo' | 'local' | 'direct';
  embedUrl: string;
  posterUrl: string;
  sourceLabel: string;
}

export function parseEmbedVideoUrl(rawUrl?: string | null): ParsedVideoSource {
  const url = (rawUrl ?? '').trim();
  if (!url) {
    return { kind: 'direct', embedUrl: '', posterUrl: '', sourceLabel: 'Video' };
  }
  if (isLocalMediaUri(url)) {
    return { kind: 'local', embedUrl: url, posterUrl: '', sourceLabel: 'Local Video' };
  }

  // YouTube formats: watch?v=, youtu.be/, shorts/, embed/
  const ytMatch = url.match(
    /(?:youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/|embed\/)|youtu\.be\/)([a-zA-Z0-9_-]{11})/i
  );
  if (ytMatch && ytMatch[1]) {
    const id = ytMatch[1];
    return {
      kind: 'youtube',
      embedUrl: `https://www.youtube.com/embed/${id}?autoplay=1&rel=0`,
      posterUrl: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`,
      sourceLabel: 'YouTube',
    };
  }

  // Vimeo formats: vimeo.com/<id>
  const vimeoMatch = url.match(/vimeo\.com\/(?:video\/)?(\d{5,12})/i);
  if (vimeoMatch && vimeoMatch[1]) {
    const id = vimeoMatch[1];
    return {
      kind: 'vimeo',
      embedUrl: `https://player.vimeo.com/video/${id}?autoplay=1`,
      posterUrl: '',
      sourceLabel: 'Vimeo',
    };
  }

  return {
    kind: 'direct',
    embedUrl: url,
    posterUrl: '',
    sourceLabel: 'Video URL',
  };
}

export function formatDurationSeconds(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '';
  const total = Math.round(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

export async function captureVideoPosterAndMeta(
  file: File
): Promise<{ mediaUri: string; posterDataUrl: string; durationLabel: string; width: number; height: number }> {
  const mediaUri = await saveLocalMediaBlob(file);
  const tempUrl = URL.createObjectURL(file);

  return new Promise((resolve) => {
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'metadata';

    let settled = false;
    const finish = (posterDataUrl: string, durationLabel: string, width: number, height: number) => {
      if (settled) return;
      settled = true;
      URL.revokeObjectURL(tempUrl);
      video.removeAttribute('src');
      video.load();
      resolve({ mediaUri, posterDataUrl, durationLabel, width, height });
    };

    const timeout = window.setTimeout(() => {
      finish('', '', 320, 200);
    }, 5000);

    video.onloadedmetadata = () => {
      const dur = Number.isFinite(video.duration) ? video.duration : 0;
      const seekTo = dur > 0 ? Math.min(0.8, dur * 0.15) : 0.1;
      try {
        video.currentTime = seekTo;
      } catch {
        // Fallback if seek fails
      }
    };

    video.onseeked = () => {
      window.clearTimeout(timeout);
      const vw = Math.max(160, video.videoWidth || 320);
      const vh = Math.max(100, video.videoHeight || 180);
      const scale = Math.min(1, 440 / Math.max(vw, vh));
      const cw = Math.round(vw * scale);
      const ch = Math.round(vh * scale);
      let poster = '';
      try {
        const canvas = document.createElement('canvas');
        canvas.width = cw;
        canvas.height = ch;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.drawImage(video, 0, 0, cw, ch);
          poster = canvas.toDataURL('image/jpeg', 0.72);
          if (poster.length > 48_000) {
            poster = canvas.toDataURL('image/jpeg', 0.5);
          }
        }
      } catch {
        poster = '';
      }
      finish(poster, formatDurationSeconds(video.duration), vw, vh);
    };

    video.onerror = () => {
      window.clearTimeout(timeout);
      finish('', '', 320, 200);
    };

    video.src = tempUrl;
  });
}

// --- Chart & Table Helpers ---

export function chartTypeFromShape(shape: NodeShape): ChartType {
  if (shape === 'line_chart') return 'line';
  if (shape === 'pie_chart') return 'pie';
  if (shape === 'scatter_plot') return 'scatter';
  return 'bar';
}

export function chartShapeFromType(chartType: ChartType): NodeShape {
  if (chartType === 'line') return 'line_chart';
  if (chartType === 'pie') return 'pie_chart';
  if (chartType === 'scatter') return 'scatter_plot';
  return 'bar_chart';
}

export function getDefaultChartData(chartType: ChartType, title?: string): ChartData {
  if (chartType === 'pie') {
    return {
      chartType: 'pie',
      title: title || 'Distribution Share',
      showValues: true,
      showGrid: false,
      points: [
        { label: 'Core', value: 42, color: CHART_PALETTE[0] },
        { label: 'Growth', value: 28, color: CHART_PALETTE[1] },
        { label: 'R&D', value: 18, color: CHART_PALETTE[2] },
        { label: 'Ops', value: 12, color: CHART_PALETTE[4] },
      ],
    };
  }
  if (chartType === 'line') {
    return {
      chartType: 'line',
      title: title || 'Trend Over Time',
      xLabel: 'Period',
      yLabel: 'Value',
      showValues: true,
      showGrid: true,
      points: [
        { label: 'Jan', value: 24, color: CHART_PALETTE[0] },
        { label: 'Feb', value: 38, color: CHART_PALETTE[0] },
        { label: 'Mar', value: 32, color: CHART_PALETTE[0] },
        { label: 'Apr', value: 54, color: CHART_PALETTE[0] },
        { label: 'May', value: 68, color: CHART_PALETTE[0] },
      ],
    };
  }
  if (chartType === 'scatter') {
    return {
      chartType: 'scatter',
      title: title || 'XY Correlation',
      xLabel: 'Input X',
      yLabel: 'Output Y',
      showValues: false,
      showGrid: true,
      points: [
        { label: 'P1', x: 10, value: 18, color: CHART_PALETTE[0] },
        { label: 'P2', x: 22, value: 31, color: CHART_PALETTE[1] },
        { label: 'P3', x: 35, value: 44, color: CHART_PALETTE[0] },
        { label: 'P4', x: 48, value: 52, color: CHART_PALETTE[2] },
        { label: 'P5', x: 64, value: 73, color: CHART_PALETTE[0] },
        { label: 'P6', x: 78, value: 86, color: CHART_PALETTE[1] },
      ],
    };
  }
  return {
    chartType: 'bar',
    title: title || 'Quarterly Metrics',
    xLabel: 'Quarter',
    yLabel: 'Score',
    showValues: true,
    showGrid: true,
    points: [
      { label: 'Q1', value: 34, color: CHART_PALETTE[0] },
      { label: 'Q2', value: 62, color: CHART_PALETTE[1] },
      { label: 'Q3', value: 49, color: CHART_PALETTE[2] },
      { label: 'Q4', value: 84, color: CHART_PALETTE[4] },
    ],
  };
}

export function parseCsvToTableData(raw: string): TableData | null {
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return null;
  const splitLine = (line: string) => {
    const delim = line.includes('\t') ? '\t' : ',';
    return line.split(delim).map((cell) => cell.trim().replace(/^"|"$/g, ''));
  };
  const parsed = lines.map(splitLine);
  const colCount = Math.max(1, ...parsed.map((r) => r.length));
  const headers = parsed[0].length > 0 ? parsed[0] : ['Col 1', 'Col 2'];
  while (headers.length < colCount) headers.push(`Col ${headers.length + 1}`);
  const rows = parsed.slice(1).map((r) => {
    const row = [...r];
    while (row.length < colCount) row.push('');
    return row.slice(0, colCount);
  });
  return {
    headers: headers.slice(0, 12),
    rows: (rows.length > 0 ? rows : [headers.map(() => '')]).slice(0, 40),
  };
}

export function parseCsvToChartPoints(raw: string, chartType: ChartType): ChartDataPoint[] {
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const points: ChartDataPoint[] = [];
  lines.forEach((line, idx) => {
    const parts = (line.includes('\t') ? line.split('\t') : line.split(',')).map((p) =>
      p.trim().replace(/^"|"$/g, '')
    );
    if (parts.length < 2) return;
    if (chartType === 'scatter') {
      const xVal = Number(parts[0]);
      const yVal = Number(parts[1]);
      if (Number.isFinite(xVal) && Number.isFinite(yVal)) {
        points.push({
          label: parts[2] || `P${points.length + 1}`,
          x: xVal,
          value: yVal,
          color: CHART_PALETTE[idx % CHART_PALETTE.length],
        });
      }
      return;
    }
    const numVal = Number(parts[1]);
    if (Number.isFinite(numVal)) {
      points.push({
        label: parts[0] || `Item ${points.length + 1}`,
        value: numVal,
        color: CHART_PALETTE[idx % CHART_PALETTE.length],
      });
    }
  });
  return points.slice(0, 50);
}
