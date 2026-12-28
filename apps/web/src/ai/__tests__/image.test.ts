import { describe, expect, it } from 'vitest';
import {
  AiError,
  JPEG_QUALITIES,
  MAX_COMPRESSED_BYTES,
  MAX_IMAGE_EDGE,
  base64Bytes,
  compressImageToJpeg,
  computeTargetSize,
  splitDataUrl,
  type ImageCodec,
} from '../index';

async function captureError(promise: Promise<unknown>): Promise<AiError> {
  try {
    await promise;
  } catch (err) {
    if (err instanceof AiError) return err;
    throw err;
  }
  throw new Error('expected promise to reject');
}

interface FakeCodecOptions {
  width?: number;
  height?: number;
  encode: (width: number, height: number, quality: number) => { bytes: number; dataUrl?: string };
}

function fakeCodec(options: FakeCodecOptions) {
  const calls: Array<{ width: number; height: number; quality: number }> = [];
  let released = 0;
  const codec: ImageCodec = {
    decode: async () => ({
      source: {} as unknown as CanvasImageSource,
      width: options.width ?? 4000,
      height: options.height ?? 3000,
      release: () => { released += 1; },
    }),
    encode: async (_source, width, height, quality) => {
      calls.push({ width, height, quality });
      const result = options.encode(width, height, quality);
      return {
        dataUrl: result.dataUrl ?? 'data:image/jpeg;base64,' + 'A'.repeat(16),
        bytes: result.bytes,
      };
    },
  };
  return { codec, calls, getReleased: () => released };
}

describe('图片尺寸与 Data URL 工具', () => {
  it('常量满足长边 1600 与体积控制', () => {
    expect(MAX_IMAGE_EDGE).toBe(1600);
    expect(MAX_COMPRESSED_BYTES).toBeLessThan(2 * 1024 * 1024);
    expect(JPEG_QUALITIES[0]).toBeLessThanOrEqual(0.9);
    expect(JPEG_QUALITIES[JPEG_QUALITIES.length - 1]).toBeGreaterThanOrEqual(0.35);
  });

  it('computeTargetSize 限制长边不超过 1600 且不放大', () => {
    const landscape = computeTargetSize(4000, 3000);
    expect(landscape.width).toBe(1600);
    expect(landscape.height).toBe(1200);
    expect(landscape.scale).toBeCloseTo(0.4, 6);

    const portrait = computeTargetSize(3000, 4000);
    expect(portrait.width).toBe(1200);
    expect(portrait.height).toBe(1600);
    expect(portrait.scale).toBeCloseTo(0.4, 6);

    expect(computeTargetSize(800, 600)).toEqual({ width: 800, height: 600, scale: 1 });

    const extreme = computeTargetSize(100, 10000);
    expect(extreme.width).toBe(16);
    expect(extreme.height).toBe(1600);
    expect(extreme.scale).toBeCloseTo(0.16, 6);

    expect(() => computeTargetSize(0, 100)).toThrowError(/尺寸/);
    expect(() => computeTargetSize(Number.NaN, 100)).toThrowError(/尺寸/);
    expect(() => computeTargetSize(100, -1)).toThrowError(/尺寸/);
  });

  it('base64Bytes 与 splitDataUrl 正确解析', () => {
    expect(base64Bytes('AAAA')).toBe(3);
    expect(base64Bytes('AA==')).toBe(1);
    expect(base64Bytes('AAA=')).toBe(2);
    expect(base64Bytes('')).toBe(0);
    expect(splitDataUrl('data:image/jpeg;base64,AAAA')).toEqual({ mimeType: 'image/jpeg', base64: 'AAAA' });
    expect(splitDataUrl('not-a-data-url')).toBeNull();
  });
});

describe('浏览器端图片压缩', () => {
  it('压缩到长边 1600，并在超过体积上限时降低 JPEG 质量', async () => {
    const fake = fakeCodec({
      width: 4000,
      height: 3000,
      encode: (_width, _height, quality) => ({ bytes: quality >= 0.8 ? 3_000_000 : 900_000 }),
    });
    const file = new Blob([new Uint8Array(2000)], { type: 'image/png' });

    const result = await compressImageToJpeg(file, { codec: fake.codec });
    expect(result.width).toBe(1600);
    expect(result.height).toBe(1200);
    expect(result.mimeType).toBe('image/jpeg');
    expect(result.bytes).toBe(900_000);
    expect(result.quality).toBe(0.74);
    expect(result.base64.length).toBeGreaterThan(0);
    expect(result.dataUrl.startsWith('data:image/jpeg;base64,')).toBe(true);
    expect(result.originalBytes).toBe(2000);
    expect(fake.calls.map((call) => call.quality)).toEqual([0.86, 0.74]);
    expect(fake.calls.every((call) => call.width === 1600 && call.height === 1200)).toBe(true);
    expect(fake.getReleased()).toBe(1);
  });

  it('最低质量仍超限时按 0.8 缩小尺寸后重试', async () => {
    const fake = fakeCodec({
      width: 4000,
      height: 3000,
      encode: (width) => ({ bytes: width > 1300 ? 5_000_000 : 800_000 }),
    });
    const file = new Blob([new Uint8Array(100)], { type: 'image/jpeg' });

    const result = await compressImageToJpeg(file, { codec: fake.codec, qualities: [0.86, 0.5] });
    expect(result.width).toBe(1280);
    expect(result.height).toBe(960);
    expect(result.bytes).toBe(800_000);
    expect(Math.max(result.width, result.height)).toBeLessThanOrEqual(MAX_IMAGE_EDGE);
    expect(fake.calls.length).toBe(3);
    expect(fake.calls[0].width).toBe(1600);
    expect(fake.calls[2].width).toBe(1280);
    expect(fake.getReleased()).toBe(1);
  });

  it('压缩后仍然超限时报错并释放图片资源', async () => {
    const fake = fakeCodec({ width: 4000, height: 3000, encode: () => ({ bytes: 9_000_000 }) });
    const file = new Blob([new Uint8Array(100)], { type: 'image/jpeg' });

    const err = await captureError(compressImageToJpeg(file, { codec: fake.codec, qualities: [0.5] }));
    expect(err.code).toBe('image');
    expect(err.message).toMatch(/仍然过大/);
    expect(fake.getReleased()).toBe(1);
    expect(fake.calls.length).toBe(3);
    expect(fake.calls.map((call) => call.width)).toEqual([1600, 1280, 1024]);
  });

  it('拒绝非图片、空文件、无法解码及非 JPEG 编码结果', async () => {
    const fake = fakeCodec({ encode: () => ({ bytes: 1000 }) });

    const textErr = await captureError(compressImageToJpeg(new Blob(['hello'], { type: 'text/plain' }), { codec: fake.codec }));
    expect(textErr.code).toBe('image');
    expect(textErr.message).toMatch(/请选择图片/);

    const emptyErr = await captureError(compressImageToJpeg(new Blob([], { type: 'image/png' }), { codec: fake.codec }));
    expect(emptyErr.code).toBe('image');
    expect(emptyErr.message).toMatch(/为空/);

    const badCodec: ImageCodec = {
      decode: async () => { throw new Error('decode failed'); },
      encode: async () => ({ dataUrl: 'data:image/jpeg;base64,AAAA', bytes: 1 }),
    };
    const decodeErr = await captureError(compressImageToJpeg(new Blob([new Uint8Array(10)], { type: 'image/png' }), { codec: badCodec }));
    expect(decodeErr.code).toBe('image');
    expect(decodeErr.message).toMatch(/无法读取/);
    expect(fake.calls.length).toBe(0);

    const pngCodec = fakeCodec({
      width: 800,
      height: 600,
      encode: () => ({ bytes: 1000, dataUrl: 'data:image/png;base64,AAAA' }),
    });
    const pngErr = await captureError(compressImageToJpeg(
      new Blob([new Uint8Array(10)], { type: 'image/png' }),
      { codec: pngCodec.codec, qualities: [0.86] },
    ));
    expect(pngErr.code).toBe('image');
    expect(pngErr.message).toMatch(/无效|不是 JPEG/);
    expect(pngCodec.getReleased()).toBe(1);
  });

  it('小图不放大，仍按原尺寸输出 JPEG', async () => {
    const fake = fakeCodec({ width: 800, height: 600, encode: () => ({ bytes: 120_000 }) });
    const file = new Blob([new Uint8Array(5000)], { type: 'image/jpeg' });
    const result = await compressImageToJpeg(file, { codec: fake.codec });
    expect(result.width).toBe(800);
    expect(result.height).toBe(600);
    expect(fake.calls[0]).toEqual({ width: 800, height: 600, quality: 0.86 });
    expect(result.bytes).toBe(120_000);
  });
});

describe('图片像素上限与 AbortSignal 取消', () => {
  it('解码前拦截超过 4000 万像素（PNG 头）的超像素图片', async () => {
    const bytes = new Uint8Array(64);
    bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
    const dv = new DataView(bytes.buffer);
    dv.setUint32(16, 8000);
    dv.setUint32(20, 6000);
    const file = new Blob([bytes], { type: 'image/png' });
    const codec = fakeCodec({ encode: () => ({ bytes: 100 }) });
    const err = await captureError(compressImageToJpeg(file, { codec: codec.codec }));
    expect(err.message).toMatch(/分辨率过大|4000 万/);
    expect(codec.calls.length).toBe(0);
  });

  it('codec 解码返回超像素尺寸时也拒绝并 release', async () => {
    const codec = fakeCodec({ width: 9000, height: 5000, encode: () => ({ bytes: 100 }) });
    const file = new Blob(['not-png'], { type: 'image/jpeg' });
    const err = await captureError(compressImageToJpeg(file, { codec: codec.codec }));
    expect(err.message).toMatch(/分辨率过大/);
    expect(codec.getReleased()).toBe(1);
    expect(codec.calls.length).toBe(0);
  });

  it('已 aborted 的 signal 立即中止且不调用 decode', async () => {
    const controller = new AbortController();
    controller.abort();
    let decoded = 0;
    const codec: ImageCodec = {
      decode: async () => { decoded += 1; return { source: {} as CanvasImageSource, width: 10, height: 10 }; },
      encode: async () => ({ dataUrl: 'data:image/jpeg;base64,AAAA', bytes: 3 }),
    };
    const err = await compressImageToJpeg(new Blob(['abc'], { type: 'image/png' }), { codec, signal: controller.signal }).catch((e) => e);
    expect(err.code).toBe('aborted');
    expect(decoded).toBe(0);
  });

  it('循环压缩中途 abort 立即停止后续 encode 并释放解码资源', async () => {
    const controller = new AbortController();
    let encodeCount = 0;
    const codec = fakeCodec({
      encode: () => {
        encodeCount += 1;
        if (encodeCount === 2) controller.abort();
        return { bytes: 9_000_000 };
      },
    });
    const err = await compressImageToJpeg(
      new Blob([new Uint8Array(100)], { type: 'image/jpeg' }),
      { codec: codec.codec, signal: controller.signal },
    ).catch((e) => e);
    expect(err.code).toBe('aborted');
    expect(encodeCount).toBe(2);
    expect(codec.getReleased()).toBe(1);
  });

  it('compressImageToJpeg 支持第三个参数直接传 AbortSignal', async () => {
    const controller = new AbortController();
    controller.abort();
    const err = await compressImageToJpeg(new Blob(['abc'], { type: 'image/png' }), {}, controller.signal).catch((e) => e);
    expect(err.code).toBe('aborted');
  });
});
