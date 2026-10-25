import { createCanvas } from '@napi-rs/canvas';
import { findFaces } from './engine';

/**
 * Loads the real models on the WebAssembly backend and runs a detection.
 * There is no photo of a person in the repository to test recognition with;
 * what this catches is the setup breaking -- a model path, the .wasm file,
 * the backend -- which otherwise surfaces only on the server.
 */
it('loads the face models and finds no face in an empty image', async () => {
  const c = createCanvas(640, 480);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#8a8f96';
  ctx.fillRect(0, 0, 640, 480);
  expect(await findFaces(c.toBuffer('image/png'))).toEqual([]);
}, 120_000);
