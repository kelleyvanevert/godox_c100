// The background: a slowly moving field, ordered-dithered in light greys.
(() => {
  const CELL = 4; // CSS pixels per background pixel
  const FPS = 30;
  const MAX = 0.5; // how dark the field gets, 0..1 on the LEVELS scale

  // Greys the background dithers between, light to dark.
  const LEVELS = [255, 238, 222, 204, 186].map((g) => (255 << 24) | (g << 16) | (g << 8) | g);

  const canvas = document.getElementById("bg");
  const ctx = canvas.getContext("2d");
  const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;

  // 8×8 Bayer matrix, thresholds in (0, 1).
  const BAYER = (() => {
    let m = [[0]];
    while (m.length < 8) {
      const s = m.length;
      const next = [];
      for (let y = 0; y < 2 * s; y++) {
        next.push([]);
        for (let x = 0; x < 2 * s; x++) {
          next[y].push(4 * m[y % s][x % s] + [[0, 2], [3, 1]][(y / s) | 0][(x / s) | 0]);
        }
      }
      m = next;
    }
    return m.flat().map((v) => (v + 0.5) / 64);
  })();

  let w = 0;
  let h = 0;
  let image = null; // ImageData we write into
  let pixels = null; // Uint32 view on it

  function resize() {
    w = Math.max(1, Math.ceil(innerWidth / CELL));
    h = Math.max(1, Math.ceil(innerHeight / CELL));
    canvas.width = w;
    canvas.height = h;
    image = ctx.createImageData(w, h);
    pixels = new Uint32Array(image.data.buffer);
    draw(reduceMotion ? 0 : performance.now());
  }

  // Overlapping sine waves and a drifting ripple: soft blobs that wander.
  function draw(ms) {
    const t = ms / 1000;
    const col = new Float32Array(w);
    const row = new Float32Array(h);
    const diag = new Float32Array(w + h);
    for (let x = 0; x < w; x++) col[x] = Math.sin(x * CELL * 0.011 + t * 0.35);
    for (let y = 0; y < h; y++) row[y] = Math.sin(y * CELL * 0.014 - t * 0.27);
    for (let d = 0; d < w + h; d++) diag[d] = Math.sin(d * CELL * 0.007 + t * 0.2);
    const cx = w * (0.5 + 0.35 * Math.sin(t * 0.07));
    const cy = h * (0.5 + 0.35 * Math.cos(t * 0.05));
    const top = LEVELS.length - 1;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const r = Math.hypot(x - cx, y - cy) * CELL;
        const v = col[x] + row[y] + diag[x + y] + Math.sin(r * 0.012 - t * 0.5);
        const n = Math.min(1, Math.max(0, (v + 1.2) / 4.4)); // mostly light, some dark blobs
        const s = n * n * MAX * top;
        const lo = s | 0;
        pixels[y * w + x] = LEVELS[Math.min(top, lo + (s - lo > BAYER[(y & 7) * 8 + (x & 7)] ? 1 : 0))];
      }
    }
    ctx.putImageData(image, 0, 0);
  }

  let last = 0;
  function loop(ms) {
    requestAnimationFrame(loop);
    if (ms - last < 1000 / FPS) return;
    last = ms;
    draw(ms);
  }

  addEventListener("resize", resize);
  resize();
  if (!reduceMotion) requestAnimationFrame(loop);
})();

// Analytics: PostHog (loaded in index.html) events for the page's links and sections.
(() => {
  const track = (event, props) => window.posthog?.capture(event, props);

  // Every link but the gallery's (the viewer tracks those) and the firmware
  // download (tracked inline).
  document.addEventListener("click", (e) => {
    const a = e.target.closest("a[href]");
    if (!a || a.closest(".gallery") || a.hasAttribute("download")) return;
    track("click_link", { href: a.getAttribute("href"), text: a.textContent.trim() });
  });

  // Scrolled far enough to see the install steps or the editor, once each.
  const seen = new IntersectionObserver(
    (entries) => {
      for (const { isIntersecting, target } of entries) {
        if (!isIntersecting) continue;
        track(`view_${target.id}`);
        seen.unobserve(target);
      }
    },
    { threshold: 0.25 },
  );
  for (const id of ["install", "editor"]) seen.observe(document.getElementById(id));
})();

(() => {
  const track = (event, props) => window.posthog?.capture(event, props);

  // The photo viewer: viewer.open(photos, i) shows photos[i] large, and the
  // left and right arrow keys step through the rest. A photo is a function
  // returning { src, ar } (ar: its aspect ratio), so the editor can hand in
  // its previews without rendering them all up front. With an original too
  // ({ src, original, ar }: the picture before its effect), the Original
  // button (or the O key) switches between the two.
  const gallery = document.querySelector(".gallery");
  const dialog = document.getElementById("viewer");
  if (dialog.showModal) {
    const big = dialog.querySelector("img");
    const toggle = dialog.querySelector(".viewer-original");
    let photos = [];
    let at = 0;
    let now = {};
    let original = false;
    // the original stays on while stepping, for the photos that have one
    const paint = () => {
      const on = original && !!now.original;
      big.src = on ? now.original : now.src;
      big.classList.toggle("original", on);
      toggle.hidden = !now.original;
      toggle.setAttribute("aria-pressed", on);
    };
    const show = (i) => {
      at = (i + photos.length) % photos.length;
      now = photos[at]();
      big.style.setProperty("--ar", now.ar);
      paint();
    };
    const flip = (via) => {
      if (!now.original) return;
      original = !original;
      paint();
      track("viewer_original", { on: original, via });
    };
    toggle.addEventListener("click", () => flip("button"));
    // a picture with more pixels than there's room for can't be shown pixel
    // for pixel, so smoothly
    big.addEventListener("load", () => {
      big.classList.toggle("fine", big.naturalWidth > big.clientWidth * devicePixelRatio * 1.5);
    });
    window.viewer = {
      open(list, i) {
        photos = list;
        original = false;
        show(i);
        if (!dialog.open) dialog.showModal();
      },
    };
    dialog.addEventListener("keydown", (e) => {
      if (e.key === "o" || e.key === "O") return flip("key");
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      e.preventDefault();
      show(at + (e.key === "ArrowLeft" ? -1 : 1));
      track("viewer_step", { direction: e.key === "ArrowLeft" ? "previous" : "next" });
    });

    // Click a photo in the gallery to see it larger.
    const links = [...gallery.querySelectorAll("a")];
    const items = links.map((a) => () => ({
      src: a.href,
      ar: a.style.getPropertyValue("--w") / a.style.getPropertyValue("--h"),
    }));
    gallery.addEventListener("click", (e) => {
      const a = e.target.closest("a");
      if (!a) return;
      e.preventDefault();
      window.viewer.open(items, links.indexOf(a));
      track("open_gallery_photo", { photo: a.getAttribute("href") });
    });
    dialog.addEventListener("click", (e) => {
      if (e.target === dialog) dialog.close();
    });
  }
})();
