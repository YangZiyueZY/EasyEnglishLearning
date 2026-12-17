import { AiError, isAiError } from './errors';

export const MAX_IMAGE_EDGE = 1600;
export const MAX_IMAGE_INPUT_BYTES = 25 * 1024 * 1024;
export const MAX_COMPRESSED_BYTES = 1_250_000;
export const JPEG_QUALITIES = [0.86, 0.74, 0.62, 0.5, 0.4] as const;

export interface ImageDimensions {
  width: number;
  height: number;
  scale: number;
}

/** 计算压缩后的目标尺寸：长边不超过 maxEdge，不放大。 */
export function computeTargetSize(width: number, height: number, maxEdge = MAX_IMAGE_EDGE): ImageDimensions {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new AiError('image', '无法读取图片尺寸，请换一张图片重试。');
  }
  const longEdge = Math.max(width, height);
  const scale = longEdge > maxEdge ? maxEdge / longEdge : 1;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
    scale,
  };
}

export interface PreparedImage {
  /** data:image/jpeg;base64,...；只存在于页面内存。 */
  dataUrl: string;
  base64: string;
  mimeType: 'image/jpeg';
  width: number;
  height: number;
  bytes: number;
  originalBytes: number;
  quality: number;
}

export interface EncodedImage {
  dataUrl: string;
  bytes: number;
}

export interface ImageCodec {
  decode(blob: Blob): Promise<{ source: CanvasImageSource; width: number; height: number; release?: () => void }>;
  encode(source: CanvasImageSource, width: number, height: number, quality: number): Promise<EncodedImage>;
}

export function base64Bytes(base64: string): number {
  const clean = base64.replace(/\s+/g, '');
  if (!clean) return 0;
  const padding = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
}

export function splitDataUrl(dataUrl: string): { mimeType: string; base64: string } | null {
  const match = /^data:([^;,]+);base64,(.*)$/s.exec(dataUrl);
  if (!match) return null;
  return { mimeType: match[1].trim().toLowerCase(), base64: match[2].trim() };
}

function parseJpegDataUrl(dataUrl: string): { base64: string } | null {
  const parsed = splitDataUrl(dataUrl);
  if (!parsed || parsed.mimeType !== 'image/jpeg' || !parsed.base64) return null;
  return { base64: parsed.base64 };
}

function blobToDataUrl(blob: Blob): Promise<string> {
  if (typeof FileReader === 'undefined') {
    return blob.arrayBuffer().then((buffer) => {
      const bytes = new Uint8Array(buffer);
      let binary = '';
      for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
      return `data:image/jpeg;base64,${btoa(binary)}`;
    });
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new AiError('image', '图片编码失败，请重试或换一张图片。'));
    reader.readAsDataURL(blob);
  });
}

async function decodeWithBrowser(blob: Blob): Promise<{ source: CanvasImageSource; width: number; height: number; release?: () => void }> {
  if (typeof createImageBitmap === 'function') {
    const bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' });
    return {
      source: bitmap as unknown as CanvasImageSource,
      width: bitmap.width,
      height: bitmap.height,
      release: () => bitmap.close(),
    };
  }
  if (typeof Image === 'undefined' || typeof URL === 'undefined') {
    throw new AiError('image', '当前浏览器不支持读取图片，请更换浏览器后重试。');
  }
  const url = URL.createObjectURL(blob);
  try {
    const img = new Image();
    img.decoding = 'async';
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new AiError('image', '无法解码这张图片，请换一张 JPG/PNG/WebP 图片。'));
      img.src = url;
    });
    return {
      source: img as unknown as CanvasImageSource,
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      release: () => URL.revokeObjectURL(url),
    };
  } catch (err) {
    URL.revokeObjectURL(url);
    throw err;
  }
}

async function encodeWithCanvas(source: CanvasImageSource, width: number, height: number, quality: number): Promise<EncodedImage> {
  if (typeof document === 'undefined') {
    throw new AiError('image', '当前环境无法压缩图片，请更换浏览器后重试。');
  }
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new AiError('image', '当前浏览器无法处理图片（Canvas 不可用）。');

  // JPEG 没有透明通道：先铺白底，避免 PNG 透明区域变黑。
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, 0, 0, width, height);

  const blob = await new Promise<Blob | null>((resolve) => {
    if (typeof canvas.toBlob === 'function') canvas.toBlob((result) => resolve(result), 'image/jpeg', quality);
    else resolve(null);
  });

  if (blob) {
    const dataUrl = await blobToDataUrl(blob);
    return { dataUrl, bytes: blob.size };
  }
  const dataUrl = canvas.toDataURL('image/jpeg', quality);
  const parsed = parseJpegDataUrl(dataUrl);
  return { dataUrl, bytes: parsed ? base64Bytes(parsed.base64) : 0 };
}

const BROWSER_CODEC: ImageCodec = { decode: decodeWithBrowser, encode: encodeWithCanvas };

export interface CompressOptions {
  maxEdge?: number;
  maxBytes?: number;
  codec?: ImageCodec;
  qualities?: readonly number[];
}

/**
 * 浏览器端把图片压成 JPEG：长边 ≤ 1600，逐步降低质量；仍超限则按 0.8 缩小尺寸。
 * 输出只保存在内存；不写入 localStorage、不上传本项目服务器。
 */
export async function compressImageToJpeg(file: Blob, options: CompressOptions = {}): Promise<PreparedImage> {
  const maxEdge = options.maxEdge ?? MAX_IMAGE_EDGE;
  const maxBytes = options.maxBytes ?? MAX_COMPRESSED_BYTES;
  const qualities = options.qualities && options.qualities.length > 0 ? options.qualities : JPEG_QUALITIES;
  const codec = options.codec ?? BROWSER_CODEC;

  const type = (file.type || '').toLowerCase();
  if (type && !type.startsWith('image/')) {
    throw new AiError('image', '请选择图片文件（JPG、PNG、WebP 等）。');
  }
  if (file.size === 0) throw new AiError('image', '图片文件为空，请重新选择。');
  if (file.size > MAX_IMAGE_INPUT_BYTES) {
    throw new AiError('image', '图片过大（超过 25MB），请先压缩或换一张图片。');
  }

  let decoded: { source: CanvasImageSource; width: number; height: number; release?: () => void };
  try {
    decoded = await codec.decode(file);
  } catch (err) {
    if (isAiError(err)) throw err;
    throw new AiError('image', '无法读取这张图片，请换一张 JPG/PNG/WebP 图片。');
  }

  try {
    const target = computeTargetSize(decoded.width, decoded.height, maxEdge);
    let width = target.width;
    let height = target.height;
    let encoded: EncodedImage | null = null;
    let quality = qualities[0] ?? 0.86;
    let base64 = '';

    for (let shrink = 0; shrink < 3; shrink += 1) {
      for (const q of qualities) {
        quality = q;
        const candidate = await codec.encode(decoded.source, width, height, q);
        const parsed = parseJpegDataUrl(candidate.dataUrl);
        const bytes = candidate.bytes > 0 ? candidate.bytes : base64Bytes(parsed?.base64 ?? '');
        encoded = { dataUrl: candidate.dataUrl, bytes };
        if (parsed && bytes <= maxBytes) {
          base64 = parsed.base64;
          break;
        }
      }
      if (encoded && base64 && encoded.bytes <= maxBytes) break;
      width = Math.max(1, Math.round(width * 0.8));
      height = Math.max(1, Math.round(height * 0.8));
    }

    if (!encoded) throw new AiError('image', '图片压缩失败，请重试或换一张图片。');
    if (!base64) {
      const parsed = parseJpegDataUrl(encoded.dataUrl);
      if (!parsed) throw new AiError('image', '图片压缩结果无效（不是 JPEG Data URL），请更换浏览器后重试。');
      base64 = parsed.base64;
    }
    if (encoded.bytes > maxBytes) {
      throw new AiError('image', '图片压缩后仍然过大，请裁剪或换一张更小的图片。');
    }

    return {
      dataUrl: encoded.dataUrl,
      base64,
      mimeType: 'image/jpeg',
      width,
      height,
      bytes: encoded.bytes,
      originalBytes: file.size,
      quality,
    };
  } finally {
    try {
      decoded.release?.();
    } catch {
      // 忽略释放失败
    }
  }
}
