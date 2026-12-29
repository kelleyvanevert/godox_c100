// Pixelate your pictures, one picture per message: decode it (EXIF rotation
// applied), crop and scale it as the camera would (sim.js cameraSize), give it
// the look (sim.js render) and encode it.
//
// res is how fine the look's pixels are: 1 for the camera's size, 1.5, 2 or 4
// for that many times it (the same crop, more pixels), or "own" for the picture at
// its own size, uncropped. scale makes the pixels of the result that many
// times bigger afterwards (less, if the picture would get too big to encode).
// A frame that isn't too big comes back too, so a new look only needs the last
// two steps; a bigger one is decoded again every time.
//
// in:  { id, file?, frame?, before?, res, m, sizes, preset, lut, dither, scale, type }
//      (file or frame; before: also wanted, the frame as a JPEG)
// out: { id, frame?, before?, blob, crc, width, height, scale } or { id, error }
//      (width, height: of the picture before scale; scale: as it was done)
import { cameraSize, render } from "./sim.js?v=202612291534";
import { ditherBlocks } from "./dither.js?v=202612291534";

// The picture cropped to the camera's crop and scaled to res times its size
// (to the nearest 4 pixels: the look's blocks are 2 or 4 wide), halving first while it's over twice as big: one big drawImage step skips
// pixels in some browsers.
async function frameOf(file, m, sizes, res) {
  const bmp = await createImageBitmap(file);
  try {
    const { width: w, height: h } = bmp;
    const camera = cameraSize(m, sizes, w, h);
    const crop = camera.crop;
    const size = camera.size.map((x) => Math.round((x * res) / 4) * 4);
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

// The whole picture at its own size, but for the odd pixels at its edges: the
// look's blocks are 2 or 4 pixels wide.
async function ownFrame(file) {
  const bmp = await createImageBitmap(file);
  try {
    const w = bmp.width & ~3;
    const h = bmp.height & ~3;
    if (!w || !h) throw new Error("the picture is too small");
    const c = new OffscreenCanvas(w, h);
    const ctx = c.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(bmp, (bmp.width - w) >> 1, (bmp.height - h) >> 1, w, h, 0, 0, w, h);
    return ctx.getImageData(0, 0, w, h);
  } finally {
    bmp.close();
  }
}

// The camera's settings and the look for a frame of any size: the tag as big
// in the picture as the camera would draw it, or none if it wouldn't fit.
function fitted(m, sizes, preset, w, h) {
  const f = w / cameraSize(m, sizes, w, h).size[0];
  const by = (x) => Math.max(1, Math.round(x * f));
  const tag = { ...m.tag, scale: by(m.tag.scale), top: by(m.tag.top), right: by(m.tag.right) };
  const fits = (tag.right + tag.cols * tag.scale) * 2 <= w && (tag.top + tag.rows * tag.scale) * 2 <= h;
  return [{ ...m, tag }, fits ? preset : { ...preset, tag: "" }];
}

// A frame up to this many pixels is handed back to keep (twice the camera's
// size is); a result up to this many is encoded.
const KEEP = 2_000_000;
const MOST = 50_000_000;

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
    const made = job.frame ? null : job.res === "own" ? await ownFrame(job.file) : await frameOf(job.file, job.m, job.sizes, job.res);
    const frame = job.frame ?? made;
    const { width, height } = frame;
    const before = job.before ? await encode(frame, 1, "image/jpeg") : undefined;
    let scale = job.scale;
    while (scale > 1 && width * height * scale * scale > MOST) scale /= 2;
    const [m, preset] = fitted(job.m, job.sizes, job.preset, width, height);
    const blob = await encode(render(m, frame, preset, job.lut, ditherBlocks(job.dither)), scale, job.type);
    const crc = crc32(new Uint8Array(await blob.arrayBuffer()));
    const keep = made && job.res !== "own" && width * height <= KEEP;
    self.postMessage({ id: job.id, frame: keep ? frame : undefined, before, blob, crc, width, height, scale }, keep ? [frame.data.buffer] : []);
  } catch (e) {
    self.postMessage({ id: job.id, error: String(e?.message ?? e) });
  }
};
