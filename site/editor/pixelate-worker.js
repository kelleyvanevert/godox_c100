// Pixelate your pictures, one picture per message: decode it (EXIF rotation
// applied), crop and scale it as the camera would (sim.js cameraSize), give it
// the look (sim.js render) and encode it. The camera-size frame comes back too,
// so a new look only needs the last two steps.
//
// in:  { id, file?, frame?, m, sizes, preset, lut, scale, type }
// out: { id, frame?, before?, blob, crc } or { id, error }
import { cameraSize, render } from "./sim.js?v=202612091558";

// The picture cropped to the camera's crop and scaled to its size, halving
// first while it's over twice as big: one big drawImage step skips pixels in
// some browsers.
async function frameOf(file, m, sizes) {
  const bmp = await createImageBitmap(file);
  try {
    const { width: w, height: h } = bmp;
    const { crop, size } = cameraSize(m, sizes, w, h);
    let sx = 0, sy = 0, sw = w, sh = h;
    if (w * crop[1] > h * crop[0]) (sw = Math.round((h * crop[0]) / crop[1])), (sx = (w - sw) / 2);
    else (sh = Math.round((w * crop[1]) / crop[0])), (sy = (h - sh) / 2);
    let src = bmp;
    while (sw > 2 * size[0] && sh > 2 * size[1]) {
      const c = new OffscreenCanvas(Math.ceil(sw / 2), Math.ceil(sh / 2));
      const ctx = c.getContext("2d");
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(src, sx, sy, sw, sh, 0, 0, c.width, c.height);
      [src, sx, sy, sw, sh] = [c, 0, 0, c.width, c.height];
    }
    const c = new OffscreenCanvas(...size);
    const ctx = c.getContext("2d", { willReadFrequently: true });
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(src, sx, sy, sw, sh, 0, 0, ...size);
    return ctx.getImageData(0, 0, ...size);
  } finally {
    bmp.close();
  }
}

function encode(image, scale, type) {
  const c = new OffscreenCanvas(image.width * scale, image.height * scale);
  const ctx = c.getContext("2d");
  if (scale === 1) ctx.putImageData(image, 0, 0);
  else {
    const one = new OffscreenCanvas(image.width, image.height);
    one.getContext("2d").putImageData(image, 0, 0);
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(one, 0, 0, c.width, c.height);
  }
  return c.convertToBlob({ type, quality: 0.92 });
}

const CRC = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c;
});

function crc32(bytes) {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

self.onmessage = async ({ data: job }) => {
  try {
    const fresh = !job.frame;
    const frame = job.frame ?? (await frameOf(job.file, job.m, job.sizes));
    const before = fresh ? await encode(frame, 1, "image/jpeg") : undefined;
    const blob = await encode(render(job.m, frame, job.preset, job.lut), job.scale, job.type);
    const crc = crc32(new Uint8Array(await blob.arrayBuffer()));
    self.postMessage({ id: job.id, frame: fresh ? frame : undefined, before, blob, crc }, fresh ? [frame.data.buffer] : []);
  } catch (e) {
    self.postMessage({ id: job.id, error: String(e?.message ?? e) });
  }
};
