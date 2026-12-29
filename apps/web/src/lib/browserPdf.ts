/**
 * Client-side A4 PDF export.
 *
 * Renders cloned, unscaled preview sheets directly in the user's browser and
 * produces a downloadable PDF without starting any server-side Chromium process.
 * Uses PNG page images for crisp black text strokes (no JPEG ringing artifacts).
 */
import { toPng } from 'html-to-image';
import { jsPDF } from 'jspdf';

export const A4_WIDTH_MM = 210;
export const A4_HEIGHT_MM = 297;
export const SHEET_PX_WIDTH = 793.7;
export const SHEET_PX_HEIGHT = 1122.52;

/**
 * Generate a PDF Blob from preview sheet DOM elements in the browser.
 * Renders each page sequentially and releases canvas bitmap memory immediately.
 */
export async function generatePdfFromSheets(
  sheets: HTMLElement[],
  options: { onPageProgress?: (done: number, total: number) => void } = {},
): Promise<Blob> {
  if (sheets.length === 0) throw new Error('没有可导出的打印页');

  // Off-screen, unscaled container so mobile preview scaling never blurs the PDF.
  const stage = document.createElement('div');
  stage.style.cssText = 'position:fixed;left:-10000px;top:0;width:' + SHEET_PX_WIDTH + 'px;z-index:-1;pointer-events:none;background:#ffffff;';
  stage.setAttribute('aria-hidden', 'true');
  document.body.appendChild(stage);

  try {
    if (document.fonts && document.fonts.ready) {
      try { await document.fonts.ready; } catch { /* ignore */ }
    }
    const pdf = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4', compress: true });
    for (let i = 0; i < sheets.length; i += 1) {
      const source = sheets[i]!;
      const clone = source.cloneNode(true) as HTMLElement;
      clone.style.width = SHEET_PX_WIDTH + 'px';
      clone.style.height = SHEET_PX_HEIGHT + 'px';
      clone.style.margin = '0';
      clone.style.transform = 'none';
      clone.style.boxShadow = 'none';
      stage.replaceChildren(clone);
      // Give the browser one frame to lay out the unscaled clone.
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

      const dataUrl = await toPng(clone, {
        width: SHEET_PX_WIDTH,
        height: SHEET_PX_HEIGHT,
        pixelRatio: 2,
        backgroundColor: '#ffffff',
        cacheBust: false,
        style: { transform: 'none', margin: '0' },
      });
      if (i > 0) pdf.addPage('a4', 'portrait');
      pdf.addImage(dataUrl, 'PNG', 0, 0, A4_WIDTH_MM, A4_HEIGHT_MM, undefined, 'FAST');
      options.onPageProgress?.(i + 1, sheets.length);
    }
    return pdf.output('blob');
  } finally {
    stage.remove();
  }
}

/** Trigger a download for a generated PDF Blob and schedule safe URL cleanup. */
export function downloadPdfBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 2000);
}
