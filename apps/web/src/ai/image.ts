import { AiError, isAiError } from './errors';

export const MAX_IMAGE_EDGE = 1600;
export const MAX_IMAGE_INPUT_BYTES = 25 * 1024 * 1024;
export const MAX_COMPRESSED_BYTES = 1_250_000;
/** 超过 40MP（约 160MB RGBA）直接拒绝，避免全尺寸解码打爆内存。 */
export const MAX_SOURCE_PIXELS = 40_000_000;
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
  /** data:image/jpeg;base64,...；保留兼容上传/测试，弹窗预览优先使用轻量预览。 */
  dataUrl: string;
  /** 与 dataUrl 共享同一字符串，不额外常驻第二份副本。 */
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
  decode(blob: Blob, signal?: AbortSignal): Promise<{ source: CanvasImageSource; width: number; height: number; release?: () => void }>;
  encode(source: CanvasImageSource, width: number, height: number, quality: number, options?: { signal?: AbortSignal }): Promise<EncodedImage>;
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

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new AiError('aborted', '图片处理已取消。');
}

/** 从常见图片头（PNG/JPEG SOF/GIF/WebP）轻量读取像素尺寸，避免大像素炸弹先全量解码。 */
export async function sniffImageDimensions(blob: Blob): Promise<{ width: number; height: number } | null> {
  try {
    const header = new Uint8Array(await blob.slice(0, Math.min(blob.size, 256 * 1024)).arrayBuffer());
    if (header.length >= 24 && header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4e && header[3] === 0x47) {
      const dv = new DataView(header.buffer);
      return { width: dv.getUint32(16), height: dv.getUint32(20) };
    }
    if (header.length >= 10 && header[0] === 0x47 && header[1] === 0x49 && header[2] === 0x46) {
      return { width: header[6] | (header[7] << 8), height: header[8] | (header[9] << 8) };
    }
    if (header.length >= 30 && header[0] === 0x52 && header[1] === 0x49 && header[2] === 0x46 && header[3] === 0x46 && header[8] === 0x57 && header[9] === 0x45 && header[10] === 0x42 && header[11] === 0x50) {
      const chunk = String.fromCharCode(header[12], header[13], header[14], header[15]);
      if (chunk === 'VP8X') return { width: 1 + (header[24] | (header[25] << 8) | (header[26] << 16)), height: 1 + (header[27] | (header[28] << 8) | (header[29] << 16)) };
      if (chunk === 'VP8 ') return { width: (header[26] | (header[27] << 8)) & 0x3fff, height: (header[28] | (header[29] << 8)) & 0x3fff };
      if (chunk === 'VP8L') {
        const bits = header[21] | (header[22] << 8) | (header[23] << 16) | (header[24] << 24);
        return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
      }
    }
    if (header.length >= 4 && header[0] === 0xff && header[1] === 0xd8) {
      let offset = 2;
      while (offset + 9 < header.length) {
        if (header[offset] !== 0xff) { offset += 1; continue; }
        const marker = header[offset + 1];
        if (marker === 0xff) { offset += 1; continue; }
        if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) { offset += 2; continue; }
        const len = (header[offset + 2] << 8) | header[offset + 3];
        if (len < 2) break;
        if ((marker >= 0xc0 && marker <= 0xcf) && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { width: (header[offset + 7] << 8) | header[offset + 8], height: (header[offset + 5] << 8) | header[offset + 6] };
        }
        offset += 2 + len;
      }
    }
  } catch {
    // 读取失败交给正常解码路径报错
  }
  return null;
}

function guardPixelCount(width: number, height: number): void {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new AiError('image', '无法读取图片尺寸，请换一张图片重试。');
  }
  if (width * height > MAX_SOURCE_PIXELS) {
    throw new AiError('image', '图片分辨率过大（超过 4000 万像素），请裁剪或压缩后再上传。');
  }
}

async function decodeWithBrowser(blob: Blob, signal?: AbortSignal): Promise<{ source: CanvasImageSource; width: number; height: number; release?: () => void }> {
  throwIfAborted(signal);
  if (typeof createImageBitmap === 'function') {
    // 先按目标长边计算缩放比例，让解码器直接输出缩小位图，避免全尺寸 RGBA 峰值。
    let naturalW = 0;
    let naturalH = 0;
    const sniffed = await sniffImageDimensions(blob);
    if (sniffed) {
      guardPixelCount(sniffed.width, sniffed.height);
      naturalW = sniffed.width;
      naturalH = sniffed.height;
    }
    const scale = naturalW > 0 ? computeTargetSize(naturalW, naturalH).scale : null;
    if (scale !== null && scale < 1) {
      const resizeWidth = Math.max(1, Math.round(naturalW * scale));
      const resizeHeight = Math.max(1, Math.round(naturalH * scale));
      try {
        const resized = await createImageBitmap(blob, {
          imageOrientation: 'from-image',
          resizeWidth,
          resizeHeight,
          resizeQuality: 'medium',
        } as ImageBitmapOptions);
        // 部分浏览器忽略 resize 选项返回原尺寸，若仍超像素上限立即关闭并走普通路径保护。
        if (resized.width * resized.height <= MAX_SOURCE_PIXELS) {
          return {
            source: resized as unknown as CanvasImageSource,
            width: naturalW,
            height: naturalH,
            release: () => resized.close(),
          };
        }
        resized.close();
      } catch {
        // 不支持 resize 选项时降级普通 createImageBitmap
      }
    }
    throwIfAborted(signal);
    const bitmap = await createImageBitmap(blob, { imageOrientation: 'from-image' });
    if (signal?.aborted) { bitmap.close(); throw new AiError('aborted', '图片处理已取消。'); }
    guardPixelCount(bitmap.width, bitmap.height);
    return {
      source: bitmap as unknown as CanvasImageSource,
      width: naturalW || bitmap.width,
      height: naturalH || bitmap.height,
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
      const onAbort = () => { img.onload = null; img.onerror = null; img.src = ''; reject(new AiError('aborted', '图片处理已取消。')); };
      if (signal?.aborted) { onAbort(); return; }
      signal?.addEventListener('abort', onAbort, { once: true });
      img.onload = () => { signal?.removeEventListener('abort', onAbort); resolve(); };
      img.onerror = () => { signal?.removeEventListener('abort', onAbort); reject(new AiError('image', '无法解码这张图片，请换一张 JPG/PNG/WebP 图片。')); };
      img.src = url;
    });
    guardPixelCount(img.naturalWidth || img.width, img.naturalHeight || img.height);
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

/** 复用单个 canvas 元素，避免多次质量重试反复创建大画布。 */
let sharedCanvas: HTMLCanvasElement | null = null;

async function encodeWithCanvas(source: CanvasImageSource, width: number, height: number, quality: number, options?: { signal?: AbortSignal }): Promise<EncodedImage> {
  if (typeof document === 'undefined') {
    throw new AiError('image', '当前环境无法压缩图片，请更换浏览器后重试。');
  }
  throwIfAborted(options?.signal);
  const canvas = sharedCanvas ?? (sharedCanvas = document.createElement('canvas'));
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
  throwIfAborted(options?.signal);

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
  signal?: AbortSignal;
}

/**
 * 浏览器端把图片压成 JPEG：长边 ≤ 1600，逐步降低质量；仍超限则按 0.8 缩小尺寸。
 * 输出只保存在内存；不写入 localStorage、不上传本项目服务器。
 */
export async function compressImageToJpeg(
  file: Blob,
  options: CompressOptions | AbortSignal = {},
  signalArg?: AbortSignal,
): Promise<PreparedImage> {
  const opts: CompressOptions = typeof AbortSignal !== 'undefined' && options instanceof AbortSignal ? {} : options as CompressOptions;
  const signal = signalArg ?? (options instanceof AbortSignal ? options : opts.signal);
  const maxEdge = opts.maxEdge ?? MAX_IMAGE_EDGE;
  const maxBytes = opts.maxBytes ?? MAX_COMPRESSED_BYTES;
  const qualities = opts.qualities && opts.qualities.length > 0 ? opts.qualities : JPEG_QUALITIES;
  const codec = opts.codec ?? BROWSER_CODEC;
  throwIfAborted(signal);

  const type = (file.type || '').toLowerCase();
  if (type && !type.startsWith('image/')) {
    throw new AiError('image', '请选择图片文件（JPG、PNG、WebP 等）。');
  }
  if (file.size === 0) throw new AiError('image', '图片文件为空，请重新选择。');
  if (file.size > MAX_IMAGE_INPUT_BYTES) {
    throw new AiError('image', '图片过大（超过 25MB），请先压缩或换一张图片。');
  }
  const sniffed = await sniffImageDimensions(file);
  if (sniffed) guardPixelCount(sniffed.width, sniffed.height);
  throwIfAborted(signal);

  let decoded: { source: CanvasImageSource; width: number; height: number; release?: () => void };
  try {
    decoded = await codec.decode(file, signal);
  } catch (err) {
    if (signal?.aborted || (isAiError(err) && err.code === 'aborted')) throw new AiError('aborted', '图片处理已取消。');
    if (isAiError(err)) throw err;
    throw new AiError('image', '无法读取这张图片，请换一张 JPG/PNG/WebP 图片。');
  }

  try {
    throwIfAborted(signal);
    guardPixelCount(decoded.width, decoded.height);
    const target = computeTargetSize(decoded.width, decoded.height, maxEdge);
    let width = target.width;
    let height = target.height;
    let encoded: EncodedImage | null = null;
    let quality = qualities[0] ?? 0.86;
    let matchedBase64: string | null = null;

    for (let shrink = 0; shrink < 3; shrink += 1) {
      throwIfAborted(signal);
      for (const q of qualities) {
        throwIfAborted(signal);
        quality = q;
        const candidate = await codec.encode(decoded.source, width, height, q, { signal });
        throwIfAborted(signal);
        const parsed = parseJpegDataUrl(candidate.dataUrl);
        const bytes = candidate.bytes > 0 ? candidate.bytes : base64Bytes(parsed?.base64 ?? '');
        encoded = { dataUrl: candidate.dataUrl, bytes };
        if (parsed && bytes <= maxBytes) {
          matchedBase64 = parsed.base64;
          break;
        }
      }
      if (encoded && matchedBase64 !== null && encoded.bytes <= maxBytes) break;
      width = Math.max(1, Math.round(width * 0.8));
      height = Math.max(1, Math.round(height * 0.8));
    }

    if (!encoded) throw new AiError('image', '图片压缩失败，请重试或换一张图片。');
    if (encoded.bytes > maxBytes) {
      throw new AiError('image', '图片压缩后仍然过大，请裁剪或换一张更小的图片。');
    }
    const finalParsed = parseJpegDataUrl(encoded.dataUrl);
    if (!finalParsed) throw new AiError('image', '图片压缩结果无效（不是 JPEG Data URL），请更换浏览器后重试。');

    // dataUrl 与 base64 指向同一个字符串（JS 字符串不可变、引擎共享底层 buffer），避免额外拷贝。
    return {
      dataUrl: encoded.dataUrl,
      base64: encoded.dataUrl.slice(encoded.dataUrl.length - finalParsed.base64.length),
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
