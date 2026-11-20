import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { createCanvas, loadImage } from '@napi-rs/canvas';
import type { Point } from './geometry';

/**
 * Face detection, landmarks and descriptors, on the server.
 *
 * face-api (the library RWA-Experts runs in the browser) on TensorFlow's
 * WebAssembly backend: about half a second a photo, against several seconds
 * on the pure-JavaScript one, and no native build. Its models ship inside
 * the package and are read from disk -- nothing is fetched at run time.
 *
 * Loaded on first use and kept: a selfie check needs it four or five times
 * in a row, and the models are small next to what loading them costs.
 */

// The wasm build of face-api has no typings of its own worth importing.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const faceapi: any = require('@vladmandic/face-api/dist/face-api.node-wasm.js');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const wasmBackend: any = require('@tensorflow/tfjs-backend-wasm');

const MODELS = join(dirname(require.resolve('@vladmandic/face-api/package.json')), 'model');
const MAX_SIDE = 960;

let ready: Promise<void> | null = null;

function init(): Promise<void> {
  if (!ready) {
    ready = (async () => {
      // tfjs fetches its .wasm the way a browser would, by URL. Under Node
      // there is no URL to fetch: serve it from the package on disk instead.
      faceapi.tf.env().platform.fetch = async (path: string) =>
        new Response(await readFile(path), { headers: { 'Content-Type': 'application/wasm' } });
      wasmBackend.setWasmPaths(join(dirname(require.resolve('@tensorflow/tfjs-backend-wasm')), '/'), true);
      await faceapi.tf.setBackend('wasm');
      await faceapi.tf.ready();
      await faceapi.nets.ssdMobilenetv1.loadFromDisk(MODELS);
      await faceapi.nets.faceLandmark68Net.loadFromDisk(MODELS);
      await faceapi.nets.faceRecognitionNet.loadFromDisk(MODELS);
    })();
    ready.catch(() => { ready = null; });
  }
  return ready;
}

export interface FaceFound {
  score: number;
  /** Face box area as a share of the image: the largest face is the subject. */
  area: number;
  landmarks: Point[];
  descriptor: number[];
}

/** Every face in an image, largest first. */
export async function findFaces(image: Buffer): Promise<FaceFound[]> {
  await init();
  const img = await loadImage(image);
  const scale = Math.min(1, MAX_SIDE / Math.max(img.width, img.height));
  const w = Math.max(1, Math.round(img.width * scale));
  const h = Math.max(1, Math.round(img.height * scale));
  const canvas = createCanvas(w, h);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(img, 0, 0, w, h);
  const rgba = ctx.getImageData(0, 0, w, h).data;
  const rgb = new Uint8Array(w * h * 3);
  for (let i = 0, j = 0; i < rgba.length; i += 4) {
    rgb[j++] = rgba[i]; rgb[j++] = rgba[i + 1]; rgb[j++] = rgba[i + 2];
  }
  const tensor = faceapi.tf.tensor3d(rgb, [h, w, 3], 'int32');
  try {
    const found = await faceapi
      .detectAllFaces(tensor, new faceapi.SsdMobilenetv1Options({ minConfidence: 0.5 }))
      .withFaceLandmarks()
      .withFaceDescriptors();
    return found
      .map((f: any) => ({
        score: f.detection.score,
        area: (f.detection.box.width * f.detection.box.height) / (w * h),
        landmarks: f.landmarks.positions.map((p: any) => ({ x: p.x, y: p.y })),
        descriptor: Array.from(f.descriptor as Float32Array),
      }))
      .sort((a: FaceFound, b: FaceFound) => b.area - a.area);
  } finally {
    tensor.dispose();
  }
}
