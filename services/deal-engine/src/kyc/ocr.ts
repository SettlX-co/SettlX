import { dirname, join } from 'node:path';
import { createWorker, OEM, PSM, type Worker } from 'tesseract.js';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import { PDFParse } from 'pdf-parse';
import type { ParseResult } from 'mrz';
import { findMrz } from './mrz-check';

/**
 * Reads the MRZ off an identity document image, on the server.
 *
 * ## Why here and not in the browser
 *
 * RWA-Experts runs its OCR, MRZ parsing and face checks in the applicant's
 * browser and then accepts the score the browser posts back. Anyone can post
 * a different score. The applicant's machine is the one place the check must
 * not run, so it runs here, on the file the reviewer will see.
 *
 * ## Reading strategy
 *
 * A phone photo is rarely a clean scan: the page is somewhere in the frame,
 * possibly sideways or upside down. Rather than detect any of that, a few
 * cheap renderings are tried in order of how often they work -- the bottom
 * strip of the page (where the MRZ is on every format), the whole page, then
 * the whole page turned -- and the first reading whose check digits all
 * verify ends the search. Check digits make that a safe stopping rule: a
 * misread almost never produces a valid set by accident.
 *
 * The OCR alphabet is restricted to the MRZ's own (A-Z, 0-9, `<`). Text in
 * the visual zone becomes noise, which `findMrz` ignores, and the characters
 * that matter cannot be read as anything outside the set.
 */

const MRZ_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789<';
// Bundled with the service, never fetched: the OCR must not depend on a CDN,
// and an identity document must not be processed by anything downloaded at
// the moment of use.
const LANG_PATH = join(dirname(require.resolve('@tesseract.js-data/eng')), '4.0.0_best_int');
const IDLE_MS = 5 * 60_000;

let worker: Promise<Worker> | null = null;
let queue: Promise<unknown> = Promise.resolve();
let idleTimer: NodeJS.Timeout | null = null;

function getWorker(): Promise<Worker> {
  if (!worker) {
    worker = createWorker('eng', OEM.LSTM_ONLY, {
      langPath: LANG_PATH,
      gzip: true,
      cacheMethod: 'none',
    }).then(async (w) => {
      await w.setParameters({ tessedit_char_whitelist: MRZ_ALPHABET, preserve_interword_spaces: '0' });
      return w;
    });
    worker.catch(() => { worker = null; });
  }
  return worker;
}

/** Frees the OCR engine's memory when nobody has used it for a while. */
function scheduleIdleShutdown() {
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => { void shutdownOcr(); }, IDLE_MS);
  idleTimer.unref();
}

export async function shutdownOcr(): Promise<void> {
  const w = worker;
  worker = null;
  if (w) await (await w).terminate().catch(() => undefined);
}

/** One OCR at a time: tesseract's worker is single-threaded anyway. */
function recognize(png: Buffer, mode: PSM): Promise<string> {
  const run = queue.then(async () => {
    const w = await getWorker();
    await w.setParameters({ tessedit_pageseg_mode: mode });
    const { data } = await w.recognize(png);
    scheduleIdleShutdown();
    return data.text;
  });
  queue = run.catch(() => undefined);
  return run;
}

type Region = 'bottom' | 'full';

/**
 * A greyscale, contrast-stretched rendering of part of the image, scaled so
 * MRZ characters land near the size tesseract reads best.
 */
async function render(source: Buffer, region: Region, rotate: 0 | 90 | 180 | 270): Promise<Buffer> {
  const img = await loadImage(source);
  const turned = rotate === 90 || rotate === 270;
  const w0 = turned ? img.height : img.width;
  const h0 = turned ? img.width : img.height;

  const upright = createCanvas(w0, h0);
  const u = upright.getContext('2d');
  u.translate(w0 / 2, h0 / 2);
  u.rotate((rotate * Math.PI) / 180);
  u.drawImage(img, -img.width / 2, -img.height / 2);

  const top = region === 'bottom' ? Math.floor(h0 * 0.6) : 0;
  const cropH = h0 - top;
  const targetW = region === 'bottom' ? 2400 : 2000;
  const scale = targetW / w0;
  const out = createCanvas(targetW, Math.max(1, Math.round(cropH * scale)));
  const ctx = out.getContext('2d');
  ctx.drawImage(upright, 0, top, w0, cropH, 0, 0, out.width, out.height);

  const px = ctx.getImageData(0, 0, out.width, out.height);
  const d = px.data;
  let lo = 255, hi = 0;
  for (let i = 0; i < d.length; i += 4) {
    const y = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    d[i] = y;
    if (y < lo) lo = y;
    if (y > hi) hi = y;
  }
  const span = Math.max(1, hi - lo);
  for (let i = 0; i < d.length; i += 4) {
    const v = ((d[i] - lo) * 255) / span;
    d[i] = d[i + 1] = d[i + 2] = v;
  }
  ctx.putImageData(px, 0, 0);
  return out.toBuffer('image/png');
}

/** The first pages of a PDF as images. Scans arrive as PDFs as often as photos. */
export async function pdfPages(pdf: Buffer): Promise<Buffer[]> {
  const parser = new PDFParse({ data: new Uint8Array(pdf) });
  try {
    const shot = await parser.getScreenshot({ first: 2, desiredWidth: 2000, imageBuffer: true, imageDataUrl: false });
    return shot.pages.map((p) => Buffer.from(p.data));
  } finally {
    await parser.destroy().catch(() => undefined);
  }
}

export interface MrzReading {
  result: ParseResult;
  lines: string[];
  /** Which uploaded side it came from. */
  side: 'front' | 'back';
  /** How many OCR passes it took, for the log. */
  passes: number;
}

const ATTEMPTS: Array<{ region: Region; rotate: 0 | 90 | 180 | 270; mode: PSM }> = [
  { region: 'bottom', rotate: 0, mode: PSM.SINGLE_BLOCK },
  { region: 'full', rotate: 0, mode: PSM.AUTO },
  { region: 'bottom', rotate: 180, mode: PSM.SINGLE_BLOCK },
  { region: 'bottom', rotate: 90, mode: PSM.SINGLE_BLOCK },
  { region: 'bottom', rotate: 270, mode: PSM.SINGLE_BLOCK },
];

function rank(r: ParseResult): number {
  if (r.valid) return 3_000;
  const digits = r.details.filter((d) => d.field?.endsWith('CheckDigit'));
  if (digits.length && digits.every((d) => d.valid)) return 2_000;
  return r.details.filter((d) => d.valid).length;
}

/**
 * The best MRZ reading across the uploaded sides, or null when none of them
 * yields one. `sides` is in the order to try them: for an ID card the back
 * comes first, because that is where its MRZ is printed.
 */
export async function readMrz(sides: Array<{ side: 'front' | 'back'; data: Buffer; contentType: string }>): Promise<MrzReading | null> {
  let best: MrzReading | null = null;
  let passes = 0;
  for (const s of sides) {
    const images = s.contentType === 'application/pdf' ? await pdfPages(s.data) : [s.data];
    for (const image of images) {
      for (const a of ATTEMPTS) {
        passes++;
        const text = await recognize(await render(image, a.region, a.rotate), a.mode);
        const found = findMrz(text);
        if (!found) continue;
        if (!best || rank(found.result) > rank(best.result)) best = { ...found, side: s.side, passes };
        // Verified check digits mean the characters were read right; another
        // pass cannot improve on that, only cost seconds.
        if (rank(best.result) >= 2_000) return { ...best, passes };
      }
    }
  }
  return best ? { ...best, passes } : null;
}
