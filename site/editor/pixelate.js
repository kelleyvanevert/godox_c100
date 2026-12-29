// Pixelate your pictures: any number of the visitor's own pictures, given the
// look selected in the editor (as the camera would make them: cropped to the
// nearest aspect setting, at its size, with the tag if that's on; dithered the
// camera's way or another, dither.js), then
// downloaded as one zip with their own file names. Or with finer pixels: the
// camera's frame at 1.5, 2 or 4 times its size, or the picture at its own size,
// uncropped; and then, if wanted, with those pixels made bigger. A few workers
// (pixelate-worker.js) do the decoding, the look and the encoding; a picture's
// frame is kept if it isn't too big, so a new look only re-renders.
import { DITHERS } from "./dither.js?v=202612291534";

const STAMP = new URL(import.meta.url).search;
const $ = (sel) => document.querySelector(sel);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
const track = (event, props) => window.posthog?.capture(`pixelate_${event}`, props);

const TYPES = { jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", webp: "image/webp" };
const EXTS = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp" };

let look = null; // { m, sizes, preset, lut, key, sizesKey }
let onSelect = () => {};
let refresh = async () => {};
// frame, frameKey: the picture as the camera frames it, if kept; before,
// beforeKey: that as a JPEG, for showing it before the look; own: the picture
// itself, for the same at its own size; out, url, crc, key, dims, scaled: what
// the worker last made of it
let items = []; // { id, file, name, type, frame, frameKey, before, beforeKey, own, out, url, crc, key, dims, scaled, busy, error }
let pool = null; // workers, each with .job while busy
let exporting = false;
let waiting = [];
let nextId = 1;

// Pixels: how fine the look is, the camera's size (1), 1.5, 2 or 4 times it, or
// "own": the picture's own size. Enlarge: how many times bigger its pixels are
// made afterwards.
const res = () => $("#px-res").value;
const own = () => res() === "own";
const scale = () => +$("#px-scale").value;
const frameWanted = () => `${look.sizesKey}|${res()}`;
const dither = () => $("#px-dither").value;
const wanted = () => (look ? `${look.key}|${dither()}|${res()}|${scale()}` : null);
const isDone = (it) => it.error || it.key === wanted();
const supported = () => typeof Worker !== "undefined" && typeof OffscreenCanvas !== "undefined";

// From the editor, whenever the selected look, the tags or the sizes change.
export function setPixelateLook({ m, sizes, preset, lut, looks, selected }) {
  const sizesKey = JSON.stringify(sizes);
  const key = JSON.stringify([preset, sizesKey]);
  const select = $("#px-look-select");
  select.innerHTML = looks
    .map((l) => `<option value="${l.id}" ${l.id === selected ? "selected" : ""}>${esc(l.tag)}${l.name === l.tag ? "" : ` &middot; ${esc(l.name)}`}${l.on ? "" : " (off)"}</option>`)
    .join("");
  fitSelect(select);
  if (look?.key === key) return;
  look = { m, sizes, preset, lut, key, sizesKey, tag: looks.find((l) => l.id === selected)?.tag };
  renderItems();
  pump();
}

// select(id) selects a look in the editor; refresh() resolves once the
// editor has given the selected look (its paint colours can take a moment).
// The select as wide as its selected option, where CSS can't (field-sizing).
function fitSelect(select) {
  if (CSS.supports?.("field-sizing", "content")) return;
  const probe = document.createElement("select");
  probe.className = select.className;
  probe.style.cssText = "position:absolute;visibility:hidden;width:auto";
  probe.append(new Option(select.selectedOptions[0]?.textContent ?? ""));
  select.after(probe);
  select.style.width = `${probe.offsetWidth}px`;
  probe.remove();
}

export function initPixelate(select, refreshLook) {
  onSelect = select;
  refresh = refreshLook;
  const box = $("#pixelate");
  $("#px-dither").innerHTML = DITHERS.map((d) => `<option value="${d.id}">${esc(d.name)}</option>`).join("");
  if (!supported()) {
    $("#px-drop").innerHTML = `<p class="px-empty">Sorry, this browser can't do this. A recent Chrome, Firefox or Safari can.</p>`;
    return;
  }
  const input = $("#px-input");
  input.addEventListener("change", () => {
    add([...input.files], "picker");
    input.value = "";
  });
  box.addEventListener("toggle", () => {
    if (box.open) pump();
    track(box.open ? "open" : "close");
  });
  $("#px-look-select").addEventListener("change", (e) => {
    fitSelect(e.target);
    onSelect(e.target.value);
  });
  $("#px-dither").addEventListener("change", () => {
    renderItems();
    pump();
    track("dither", { dither: dither() });
  });
  for (const id of ["px-res", "px-scale"])
    $(`#${id}`).addEventListener("change", () => {
      renderItems();
      pump();
      track("scale", { res: res(), scale: scale() });
    });
  $("#px-clear").addEventListener("click", () => {
    for (const it of items) forget(it);
    items = [];
    renderItems();
    settle();
    track("clear");
  });
  $("#px-export").addEventListener("click", exportZip);

  const drop = $("#px-drop");
  drop.addEventListener("click", (e) => {
    if (e.target.closest(".px-add")) return input.click();
    const rm = e.target.closest(".px-remove");
    const fig = e.target.closest(".px-item");
    if (rm && fig) {
      const it = items.find((x) => x.id === +fig.dataset.id);
      forget(it);
      items = items.filter((x) => x !== it);
      renderItems();
      settle();
    } else if (fig && e.target.matches("img")) showLarge(+fig.dataset.id);
  });
  drop.addEventListener("mouseover", hover);
  drop.addEventListener("mouseout", hover);
  // anywhere on the open block: a picture dropped just beside the box
  // shouldn't make the browser navigate to it
  box.addEventListener("dragover", (e) => {
    if (!box.open || !e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "copy";
    drop.classList.add("drop");
  });
  box.addEventListener("dragleave", (e) => {
    if (!box.contains(e.relatedTarget)) drop.classList.remove("drop");
  });
  box.addEventListener("drop", (e) => {
    if (!box.open) return;
    e.preventDefault();
    drop.classList.remove("drop");
    add([...e.dataTransfer.files], "drop");
  });
  renderItems();
}

function add(files, via) {
  const pics = files.filter((f) => f.type.startsWith("image/") || /\.(hei[cf]|avif)$/i.test(f.name));
  if (!pics.length) return;
  for (const file of pics) {
    const ext = file.name.match(/\.([^.]+)$/)?.[1].toLowerCase();
    // the same name, and the same kind of file if the browser can write it
    const type = TYPES[ext] ?? "image/jpeg";
    const name = TYPES[ext] ? file.name : `${file.name.replace(/\.[^.]+$/, "")}.jpg`;
    items.push({ id: nextId++, file, name, type });
  }
  track("add", { via, count: pics.length, total: items.length });
  renderItems();
  pump();
}

function forget(it) {
  if (it.before) URL.revokeObjectURL(it.before);
  if (it.own) URL.revokeObjectURL(it.own);
  if (it.url) URL.revokeObjectURL(it.url);
  it.gone = true;
}

// ---- the workers ----

function workers() {
  if (!pool) {
    const n = Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1));
    pool = Array.from({ length: n }, () => {
      const w = new Worker(new URL(`./pixelate-worker.js${STAMP}`, import.meta.url), { type: "module" });
      w.onmessage = (e) => finished(w, e.data);
      w.onerror = (e) => finished(w, { error: e.message || "the worker failed" });
      return w;
    });
  }
  return pool;
}

// Hand the next pictures that aren't up to date to idle workers: only while
// the block is open (or zipping), so editing a look doesn't cost anything.
function pump() {
  if (!look || !items.length || !($("#pixelate").open || exporting)) return renderStatus();
  const key = wanted();
  for (const w of workers()) {
    if (w.job) continue;
    const it = items.find((x) => !x.busy && !isDone(x));
    if (!it) break;
    const needFrame = it.frameKey !== frameWanted();
    it.busy = true;
    w.job = { it, key, frameKey: frameWanted() };
    w.postMessage({
      id: it.id,
      file: needFrame ? it.file : undefined,
      frame: needFrame ? undefined : it.frame,
      before: !own() && it.beforeKey !== frameWanted(),
      res: own() ? "own" : +res(),
      m: look.m,
      sizes: look.sizes,
      preset: look.preset,
      lut: look.lut,
      dither: dither(),
      scale: scale(),
      type: it.type,
    });
    renderItem(it);
  }
  renderStatus();
}

function finished(w, res) {
  const { it, key, frameKey } = w.job ?? {};
  w.job = null;
  if (it && !it.gone) {
    it.busy = false;
    if (res.error) it.error = res.error;
    else {
      if (res.frame) [it.frame, it.frameKey] = [res.frame, frameKey];
      if (res.before) {
        if (it.before) URL.revokeObjectURL(it.before);
        [it.before, it.beforeKey] = [URL.createObjectURL(res.before), frameKey];
      }
      if (it.url) URL.revokeObjectURL(it.url);
      [it.out, it.url, it.crc, it.key] = [res.blob, URL.createObjectURL(res.blob), res.crc, key];
      [it.dims, it.scaled] = [[res.width, res.height], res.scale];
    }
    renderItem(it);
  }
  pump();
  settle();
}

function settle() {
  if (items.every(isDone)) for (const resolve of waiting.splice(0)) resolve();
}

// ---- the grid ----

function itemHtml(it) {
  const state = it.error ? "error" : isDone(it) ? "" : "busy";
  const [w, h] = it.dims ?? [3, 2];
  return `
    <figure class="px-item ${state} ${res() === "1" ? "" : "fine"}" data-id="${it.id}" style="--ar: ${w} / ${h}">
      ${it.url ? `<img src="${it.url}" alt="${esc(it.name)}" />` : `<div class="px-ph"></div>`}
      ${it.error ? `<span class="px-msg">Couldn't read this picture</span>` : ""}
      <figcaption title="${esc(it.name)}">${esc(it.name)}</figcaption>
      <button type="button" class="px-remove" aria-label="Remove ${esc(it.name)}">&times;</button>
    </figure>`;
}

function renderItem(it) {
  const el = document.querySelector(`.px-item[data-id="${it.id}"]`);
  if (el) el.outerHTML = itemHtml(it);
}

function renderItems() {
  const drop = $("#px-drop");
  if (!supported()) return;
  drop.classList.toggle("empty", !items.length);
  drop.innerHTML = items.length
    ? `<div class="px-grid">${items.map(itemHtml).join("")}
        <button type="button" class="px-add">+ Add more</button></div>`
    : `<button type="button" class="px-add px-empty">Drop your pictures here, or click to choose them</button>`;
  renderStatus();
}

function renderStatus() {
  const todo = items.filter((x) => !isDone(x)).length;
  const bad = items.filter((x) => x.error).length;
  const capped = items.filter((x) => !x.error && isDone(x) && x.scaled < scale()).length;
  const n = items.length;
  $("#px-status").textContent = !n
    ? ""
    : `${n} picture${n === 1 ? "" : "s"}` +
      (todo ? ` · ${todo} to go…` : "") +
      (bad ? ` · ${bad} couldn't be read` : "") +
      (capped ? ` · ${capped} too big to enlarge that much` : "");
  const ok = n - bad;
  const btn = $("#px-export");
  btn.disabled = !ok || exporting;
  btn.textContent = exporting ? "Zipping…" : `Download zip${ok ? ` (${ok})` : ""}`;
  $("#px-clear").disabled = !n;
}

// A picture before the look: as the worker cropped it for the camera's frame,
// or the picture itself.
const beforeOf = (it) => (own() ? (it.own ??= URL.createObjectURL(it.file)) : it.before);

// Hover a picture to see it before the look, as in the editor.
function hover(e) {
  const img = e.target.closest?.(".px-item img");
  if (!img) return;
  const it = items.find((x) => x.id === +img.closest(".px-item").dataset.id);
  if (!it || !isDone(it)) return;
  const src = e.type === "mouseover" ? beforeOf(it) : it.url;
  if (src) img.src = src;
}

function showLarge(id) {
  if (!window.viewer) return;
  const shown = items.filter((x) => x.url);
  const photos = shown.map((x) => () => ({ src: x.url, original: isDone(x) ? beforeOf(x) : undefined, ar: x.dims[0] / x.dims[1] }));
  window.viewer.open(photos, Math.max(0, shown.findIndex((x) => x.id === id)));
}

// ---- the zip ----

async function exportZip() {
  exporting = true;
  renderStatus();
  try {
    await refresh();
    pump();
    if (!items.every(isDone)) await new Promise((resolve) => waiting.push(resolve));
    const used = new Map();
    const files = items
      .filter((x) => !x.error)
      .map((x) => {
        // a browser that can't write the kind asked for (Safari and WebP) gives PNG
        let name = x.out.type === x.type ? x.name : x.name.replace(/\.[^.]+$/, `.${EXTS[x.out.type] ?? "png"}`);
        const k = name.toLowerCase();
        const seen = used.get(k) ?? 0;
        used.set(k, seen + 1);
        if (seen) name = name.replace(/(\.[^.]+)?$/, ` (${seen + 1})$1`);
        return { name, blob: x.out, crc: x.crc };
      });
    if (!files.length) return;
    const a = document.createElement("a");
    a.href = URL.createObjectURL(zip(files));
    a.download = `pixelated-${look.tag || "c100"}.zip`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 60_000);
    track("export", { count: files.length, res: res(), scale: scale(), dither: dither(), tag: look.tag });
  } finally {
    exporting = false;
    renderStatus();
  }
}

// A zip with the files stored as they are (pictures don't compress further).
function zip(files) {
  const enc = new TextEncoder();
  const d = new Date();
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  const date = ((d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  const parts = [];
  const central = [];
  let offset = 0;
  let cdSize = 0;
  for (const f of files) {
    const name = enc.encode(f.name);
    const size = f.blob.size;
    const head = new DataView(new ArrayBuffer(30));
    head.setUint32(0, 0x04034b50, true);
    head.setUint16(4, 20, true);
    head.setUint16(6, 0x0800, true); // UTF-8 names
    head.setUint16(10, time, true);
    head.setUint16(12, date, true);
    head.setUint32(14, f.crc, true);
    head.setUint32(18, size, true);
    head.setUint32(22, size, true);
    head.setUint16(26, name.length, true);
    parts.push(head, name, f.blob);
    const cd = new DataView(new ArrayBuffer(46));
    cd.setUint32(0, 0x02014b50, true);
    cd.setUint16(4, 20, true);
    cd.setUint16(6, 20, true);
    cd.setUint16(8, 0x0800, true);
    cd.setUint16(12, time, true);
    cd.setUint16(14, date, true);
    cd.setUint32(16, f.crc, true);
    cd.setUint32(20, size, true);
    cd.setUint32(24, size, true);
    cd.setUint16(28, name.length, true);
    cd.setUint32(42, offset, true);
    central.push(cd, name);
    offset += 30 + name.length + size;
    cdSize += 46 + name.length;
  }
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true);
  end.setUint16(10, files.length, true);
  end.setUint32(12, cdSize, true);
  end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, end], { type: "application/zip" });
}
