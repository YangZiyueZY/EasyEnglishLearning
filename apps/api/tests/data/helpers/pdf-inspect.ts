import zlib from 'node:zlib';

interface PdfObject {
  num: number;
  dict: string;
  stream: Buffer | null;
}

interface CMapInfo {
  map: Map<number, string>;
  codeBytes: number;
}

export interface PdfInspection {
  header: string;
  pageCount: number;
  /** Declared /Count from the page tree (when present). */
  declaredPageCount: number | null;
  /** Extracted text per page (in content-stream order). */
  pages: string[];
  text: string;
  pageSizes: Array<{ width: number; height: number }>;
}

function parseObjects(pdf: Buffer): Map<number, PdfObject> {
  const text = pdf.toString('latin1');
  const objects = new Map<number, PdfObject>();
  const headerRe = /(\d+)\s+0\s+obj\b/g;
  let match: RegExpExecArray | null;
  while ((match = headerRe.exec(text))) {
    const num = Number(match[1]);
    const bodyStart = headerRe.lastIndex;
    const endIdx = text.indexOf('endobj', bodyStart);
    if (endIdx < 0) continue;
    const body = text.slice(bodyStart, endIdx);
    const streamIdx = body.indexOf('stream');
    let dict = body;
    let stream: Buffer | null = null;
    if (streamIdx >= 0) {
      dict = body.slice(0, streamIdx);
      let dataStart = bodyStart + streamIdx + 'stream'.length;
      if (text[dataStart] === '\r') dataStart += 1;
      if (text[dataStart] === '\n') dataStart += 1;
      const dataEnd = bodyStart + body.lastIndexOf('endstream');
      if (dataEnd > dataStart) {
        let raw = pdf.subarray(dataStart, dataEnd);
        if (raw.length > 0 && raw[raw.length - 1] === 0x0a) raw = raw.subarray(0, raw.length - 1);
        if (raw.length > 0 && raw[raw.length - 1] === 0x0d) raw = raw.subarray(0, raw.length - 1);
        if (/\/Filter\s*\/FlateDecode/.test(dict) || /\/FlateDecode/.test(dict)) {
          try {
            stream = zlib.inflateSync(raw);
          } catch {
            try {
              stream = zlib.inflateRawSync(raw);
            } catch {
              stream = raw;
            }
          }
        } else {
          stream = raw;
        }
      }
    }
    objects.set(num, { num, dict, stream });
    headerRe.lastIndex = endIdx + 'endobj'.length;
  }
  return objects;
}

function extractKids(dict: string): number[] {
  const match = dict.match(/\/Kids\s*\[([^\]]*)\]/);
  if (!match) return [];
  return [...match[1].matchAll(/(\d+)\s+0\s+R/g)].map((m) => Number(m[1]));
}

function collectPages(objects: Map<number, PdfObject>): PdfObject[] {
  const catalog = [...objects.values()].find((o) => /\/Type\s*\/Catalog\b/.test(o.dict));
  if (catalog) {
    const root = catalog.dict.match(/\/Pages\s+(\d+)\s+0\s+R/);
    if (root) {
      const pages: PdfObject[] = [];
      const visited = new Set<number>();
      const walk = (num: number): void => {
        if (visited.has(num)) return;
        visited.add(num);
        const obj = objects.get(num);
        if (!obj) return;
        if (/\/Type\s*\/Page\b/.test(obj.dict)) {
          pages.push(obj);
          return;
        }
        if (/\/Type\s*\/Pages\b/.test(obj.dict)) {
          for (const kid of extractKids(obj.dict)) walk(kid);
        }
      };
      walk(Number(root[1]));
      if (pages.length > 0) return pages;
    }
  }
  return [...objects.values()]
    .filter((o) => /\/Type\s*\/Page\b/.test(o.dict))
    .sort((a, b) => a.num - b.num);
}

function decodeDestination(hex: string): string {
  const buf = Buffer.from(hex, 'hex');
  if (buf.length <= 2) return String.fromCharCode(Number.parseInt(hex, 16));
  const swapped = Buffer.from(buf);
  if (swapped.length % 2 === 0) {
    swapped.swap16();
    return swapped.toString('utf16le');
  }
  return String.fromCharCode(Number.parseInt(hex, 16));
}

function parseCMap(cmap: string): CMapInfo {
  const map = new Map<number, string>();
  let codeBytes = 0;
  const space = cmap.match(/begincodespacerange([\s\S]*?)endcodespacerange/);
  if (space) {
    const first = space[1].match(/<([0-9A-Fa-f]+)>/);
    if (first) codeBytes = Math.max(1, Math.floor(first[1].length / 2));
  }
  for (const block of cmap.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const pair of block[1].matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
      map.set(Number.parseInt(pair[1], 16), decodeDestination(pair[2]));
    }
  }
  for (const block of cmap.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    let body = block[1];
    const arrayRe = /<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*\[([^\]]*)\]/g;
    let m: RegExpExecArray | null;
    while ((m = arrayRe.exec(body))) {
      const lo = Number.parseInt(m[1], 16);
      const hi = Number.parseInt(m[2], 16);
      const dsts = [...m[3].matchAll(/<([0-9A-Fa-f]+)>/g)].map((x) => x[1]);
      for (let code = lo, i = 0; code <= hi && i < dsts.length; code += 1, i += 1) {
        map.set(code, decodeDestination(dsts[i]));
      }
    }
    body = body.replace(arrayRe, ' ');
    for (const pair of body.matchAll(/<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>\s*<([0-9A-Fa-f]+)>/g)) {
      const lo = Number.parseInt(pair[1], 16);
      const hi = Number.parseInt(pair[2], 16);
      const dstBuf = Buffer.from(pair[3], 'hex');
      if (dstBuf.length >= 2 && dstBuf.length % 2 === 0) {
        const base = dstBuf.readUInt16BE(dstBuf.length - 2);
        const prefix = Buffer.from(dstBuf.subarray(0, dstBuf.length - 2));
        for (let code = lo; code <= hi; code += 1) {
          const unit = Buffer.alloc(2);
          unit.writeUInt16BE((base + (code - lo)) & 0xffff, 0);
          const full = Buffer.concat([prefix, unit]);
          full.swap16();
          map.set(code, full.toString('utf16le'));
        }
      } else {
        const base = Number.parseInt(pair[3], 16);
        for (let code = lo; code <= hi; code += 1) map.set(code, String.fromCharCode(base + (code - lo)));
      }
    }
  }
  return { map, codeBytes: codeBytes || 2 };
}

function findFontDict(page: PdfObject, objects: Map<number, PdfObject>): string {
  let resources: string | null = null;
  const resRef = page.dict.match(/\/Resources\s+(\d+)\s+0\s+R/);
  if (resRef) {
    const resObj = objects.get(Number(resRef[1]));
    if (resObj) resources = resObj.dict;
  } else {
    const inline = page.dict.match(/\/Resources\s*<</);
    if (inline && inline.index !== undefined) resources = page.dict.slice(inline.index);
  }
  if (!resources) return '';
  const fontRef = resources.match(/\/Font\s+(\d+)\s+0\s+R/);
  if (fontRef) {
    const obj = objects.get(Number(fontRef[1]));
    return obj ? obj.dict : '';
  }
  const fontInline = resources.match(/\/Font\s*<<([\s\S]*?)>>/);
  return fontInline ? fontInline[1] : '';
}

function buildFontMaps(page: PdfObject, objects: Map<number, PdfObject>): Map<string, CMapInfo> {
  const fontMaps = new Map<string, CMapInfo>();
  const fontDict = findFontDict(page, objects);
  if (!fontDict) return fontMaps;
  for (const entry of fontDict.matchAll(/\/([A-Za-z0-9_.+-]+)\s+(\d+)\s+0\s+R/g)) {
    const fontName = entry[1];
    const fontObj = objects.get(Number(entry[2]));
    if (!fontObj) continue;
    const tu = fontObj.dict.match(/\/ToUnicode\s+(\d+)\s+0\s+R/);
    if (!tu) continue;
    const cmapObj = objects.get(Number(tu[1]));
    if (!cmapObj || !cmapObj.stream) continue;
    fontMaps.set(fontName, parseCMap(cmapObj.stream.toString('latin1')));
  }
  return fontMaps;
}

function getContentStream(page: PdfObject, objects: Map<number, PdfObject>): string {
  const chunks: string[] = [];
  const single = page.dict.match(/\/Contents\s+(\d+)\s+0\s+R/);
  if (single) {
    const obj = objects.get(Number(single[1]));
    if (obj?.stream) chunks.push(obj.stream.toString('latin1'));
  }
  const arr = page.dict.match(/\/Contents\s*\[([^\]]*)\]/);
  if (arr) {
    for (const ref of arr[1].matchAll(/(\d+)\s+0\s+R/g)) {
      const obj = objects.get(Number(ref[1]));
      if (obj?.stream) chunks.push(obj.stream.toString('latin1'));
    }
  }
  return chunks.join('\n');
}

function decodeHexText(hex: string, cmap: CMapInfo | undefined): string {
  if (!cmap) return '';
  const clean = hex.replace(/\s+/g, '');
  const step = cmap.codeBytes * 2;
  let out = '';
  for (let i = 0; i + step <= clean.length; i += step) {
    const code = Number.parseInt(clean.slice(i, i + step), 16);
    const ch = cmap.map.get(code);
    if (ch !== undefined) out += ch;
  }
  return out;
}

function decodeLiteralString(raw: string): string {
  return raw.replace(/\\([nrtbf()\\]|[0-7]{1,3})/g, (_m, group: string) => {
    switch (group) {
      case 'n':
        return '\n';
      case 'r':
        return '\r';
      case 't':
        return '\t';
      case 'b':
        return '\b';
      case 'f':
        return '\f';
      case '(':
        return '(';
      case ')':
        return ')';
      case '\\':
        return '\\';
      default:
        return String.fromCharCode(Number.parseInt(group, 8));
    }
  });
}

function extractTextFromContent(content: string, fontMaps: Map<string, CMapInfo>): string {
  let out = '';
  let current: CMapInfo | undefined;
  const tokenRe =
    /\/([A-Za-z0-9_.+-]+)\s+[-\d.]+\s+Tf|<([0-9A-Fa-f\s]+)>\s*Tj|\(((?:\\.|[^\\()])*)\)\s*Tj|\[((?:\\.|[^\]])*)\]\s*TJ/g;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(content))) {
    if (match[1] !== undefined) {
      current = fontMaps.get(match[1]);
    } else if (match[2] !== undefined) {
      out += decodeHexText(match[2], current);
    } else if (match[3] !== undefined) {
      out += decodeLiteralString(match[3]);
    } else if (match[4] !== undefined) {
      const innerRe = /<([0-9A-Fa-f\s]*)>|\(((?:\\.|[^\\()])*)\)/g;
      let inner: RegExpExecArray | null;
      while ((inner = innerRe.exec(match[4]))) {
        if (inner[1] !== undefined) out += decodeHexText(inner[1], current);
        else if (inner[2] !== undefined) out += decodeLiteralString(inner[2]);
      }
    }
  }
  return out;
}

function parseMediaBox(dict: string): { width: number; height: number } | null {
  const match = dict.match(/\/MediaBox\s*\[\s*([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s*\]/);
  if (!match) return null;
  const width = Number(match[3]) - Number(match[1]);
  const height = Number(match[4]) - Number(match[2]);
  return Number.isFinite(width) && Number.isFinite(height) ? { width, height } : null;
}

// CJK Radicals Supplement characters are not decomposed by NFKC; map the
// ones Chromium's Noto CJK Type3 ToUnicode tables tend to emit back to the
// unified ideographs so assertions can match readable Chinese text.
const RADICAL_SUPPLEMENT: Record<string, string> = {
  '⻚': '页',
  '⻝': '食',
  '⻣': '骨',
  '⻓': '长',
  '⻑': '長',
  '⻔': '门',
  '⻢': '马',
  '⻥': '鱼',
  '⻦': '鸟',
  '⻰': '龙',
  '⻳': '龟',
  '⻬': '齐',
  '⻮': '齿',
  '⻛': '风',
  '⻜': '飞',
  '⻨': '麦',
  '⻩': '黄',
  '⻁': '虎',
  '⻆': '角',
  '⻋': '车',
  '⻉': '贝',
  '⻅': '见',
  '⻊': '足',
  '⻄': '西',
  '⻘': '青',
  '⻟': '飠',
};

/**
 * Normalise extracted PDF text for assertions: NFKC folds Kangxi radicals
 * and full-width punctuation, and the map above folds CJK Radicals Supplement.
 */
export function normalizePdfText(text: string): string {
  let mapped = '';
  for (const ch of text) mapped += RADICAL_SUPPLEMENT[ch] ?? ch;
  return mapped.normalize('NFKC');
}

/** Minimal PDF inspector used by tests (page tree, text via ToUnicode CMaps). */
export function inspectPdf(pdf: Buffer): PdfInspection {
  const header = pdf.subarray(0, 8).toString('latin1');
  const objects = parseObjects(pdf);
  const pageObjs = collectPages(objects);
  const countObj = [...objects.values()].find((o) => /\/Type\s*\/Pages\b/.test(o.dict) && /\/Count\s+\d+/.test(o.dict));
  const declaredPageCount = countObj ? Number(countObj.dict.match(/\/Count\s+(\d+)/)?.[1] ?? 0) : null;
  const pages: string[] = [];
  const pageSizes: Array<{ width: number; height: number }> = [];
  for (const page of pageObjs) {
    const fontMaps = buildFontMaps(page, objects);
    const content = getContentStream(page, objects);
    pages.push(extractTextFromContent(content, fontMaps));
    const size = parseMediaBox(page.dict) ?? { width: 0, height: 0 };
    pageSizes.push(size);
  }
  return {
    header,
    pageCount: pageObjs.length,
    declaredPageCount,
    pages,
    text: pages.join('\n'),
    pageSizes,
  };
}
