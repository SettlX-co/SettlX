import { createCanvas } from '@napi-rs/canvas';
import { readMrz, shutdownOcr } from './ocr';
import { toFindings } from './mrz-check';

/**
 * Real OCR, on a rendered page. Slow next to the unit tests (a few seconds a
 * pass), and kept because the unit tests cannot show the one thing that
 * matters here: that the engine bundled with the service reads an MRZ off an
 * image end to end, with no network.
 */

// The ICAO 9303 passport specimen -- a fictional holder from the fictional
// state of Utopia. Its check digits are all correct.
const MRZ = [
  'P<UTOERIKSSON<<ANNA<MARIA<<<<<<<<<<<<<<<<<<<',
  'L898902C36UTO7408122F1204159ZE184226B<<<<<10',
];

function passportPage(rotate180 = false): Buffer {
  const w = 1600, h = 1100;
  const c = createCanvas(w, h);
  const ctx = c.getContext('2d');
  if (rotate180) { ctx.translate(w, h); ctx.rotate(Math.PI); }
  ctx.fillStyle = '#f4f1e8';
  ctx.fillRect(0, 0, w, h);
  // A visual zone for the OCR to wade through.
  ctx.fillStyle = '#c9d3dd';
  ctx.fillRect(70, 160, 360, 460);
  ctx.fillStyle = '#2a2a2a';
  ctx.font = 'bold 44px Arial, sans-serif';
  ctx.fillText('UTOPIA   PASSPORT', 70, 110);
  ctx.font = '30px Arial, sans-serif';
  ['Surname  ERIKSSON', 'Given names  ANNA MARIA', 'Nationality  UTOPIAN', 'Date of birth  12 AUG 1974']
    .forEach((t, i) => ctx.fillText(t, 480, 220 + i * 70));
  // The MRZ, monospaced, along the bottom as on a real data page.
  ctx.fillStyle = '#111111';
  ctx.font = 'bold 50px "Courier New", Consolas, monospace';
  MRZ.forEach((line, i) => ctx.fillText(line, 50, 900 + i * 80));
  return c.toBuffer('image/png');
}

afterAll(() => shutdownOcr());

describe('reading the MRZ off an image', () => {
  it('reads every check digit off a rendered passport page', async () => {
    const reading = await readMrz([{ side: 'front', data: passportPage(), contentType: 'image/png' }]);
    expect(reading).not.toBeNull();
    const m = toFindings(reading!.result);
    expect(m.checkDigitsValid).toBe(true);
    expect(m.documentNumber).toBe('L898902C3');
    expect(m.birthDate).toBe('740812');
    expect(m.lastName).toBe('ERIKSSON');
  }, 120_000);

  it('still reads it when the photo is upside down', async () => {
    const reading = await readMrz([{ side: 'front', data: passportPage(true), contentType: 'image/png' }]);
    expect(reading).not.toBeNull();
    expect(toFindings(reading!.result).documentNumber).toBe('L898902C3');
  }, 180_000);

  it('returns null for an image with no MRZ', async () => {
    const c = createCanvas(800, 500);
    const ctx = c.getContext('2d');
    ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, 800, 500);
    ctx.fillStyle = '#000000'; ctx.font = '40px Arial'; ctx.fillText('Certificate of incorporation', 40, 120);
    expect(await readMrz([{ side: 'front', data: c.toBuffer('image/png'), contentType: 'image/png' }])).toBeNull();
  }, 180_000);
});
