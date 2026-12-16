(() => {
  // Mobile drawer
  const hamburger = document.querySelector('.hamburger');
  const drawer = document.getElementById('mobile-drawer');
  const scrim = document.getElementById('scrim');
  const closeBtn = document.getElementById('drawer-close');

  function openDrawer() {
    drawer.classList.add('open');
    scrim.classList.add('open');
    hamburger.setAttribute('aria-expanded', 'true');
    drawer.setAttribute('aria-hidden', 'false');
  }
  function closeDrawer() {
    drawer.classList.remove('open');
    scrim.classList.remove('open');
    hamburger.setAttribute('aria-expanded', 'false');
    drawer.setAttribute('aria-hidden', 'true');
  }
  if (hamburger && drawer && scrim) {
    hamburger.addEventListener('click', openDrawer);
    closeBtn.addEventListener('click', closeDrawer);
    scrim.addEventListener('click', closeDrawer);
    drawer.querySelectorAll('a[href^="#"]').forEach((a) => a.addEventListener('click', closeDrawer));
    window.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeDrawer(); });
  }

  // Copy button
  const copyBtn = document.querySelector('[data-copy]');
  if (copyBtn) {
    copyBtn.addEventListener('click', async () => {
      const text = copyBtn.getAttribute('data-copy') || '';
      try {
        await navigator.clipboard.writeText(text);
        copyBtn.textContent = 'Copied';
        copyBtn.classList.add('copied');
        setTimeout(() => { copyBtn.textContent = 'Copy'; copyBtn.classList.remove('copied'); }, 1600);
      } catch (_) {
        copyBtn.textContent = 'Copy failed';
        setTimeout(() => { copyBtn.textContent = 'Copy'; }, 1600);
      }
    });
  }

  // Utility
  const clamp = (x) => Math.max(0, Math.min(1, x));

  // Hero canvas headline (inspired by Unicorn Studio reference headline)
  function initHeroHeadline() {
    const canvas = document.getElementById('hero-canvas');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const W = 1360;
    const H = 330;
    canvas.width = W;
    canvas.height = H;

    let frame = 0;
    let dead = false;
    let pointer = { x: -1000, y: -1000 };
    let glyphs = [];
    let mask;
    let dist;

    const lines = ['The browser,', 'but it thinks ahead.'];

    function build() {
      const c = document.createElement('canvas');
      c.width = W; c.height = H;
      const g = c.getContext('2d', { willReadFrequently: true });
      g.font = '136px Faculty';
      g.letterSpacing = '-4.08px';
      g.fillStyle = 'white';
      g.textBaseline = 'alphabetic';
      glyphs = [];

      lines.forEach((line, row) => {
        const lineWidth = g.measureText(line).width;
        let x = (W - lineWidth) / 2;
        let pen = '';
        for (const ch of line) {
          const start = x + g.measureText(pen).width;
          const cw = g.measureText(ch).width;
          glyphs.push({ x: start, y: 144 + row * 136, width: cw, index: row * 0.5 + (start / W) * 0.5 });
          pen += ch;
        }
        g.fillText(line, (W - lineWidth) / 2, 144 + 136 * row);
      });

      mask = g.getImageData(0, 0, W, H);
      dist = new Float32Array(W * H);
      for (let i = 0; i < dist.length; i++) dist[i] = mask.data[i * 4 + 3] > 127 ? 1000 : 0;
      // distance transform
      for (let y = 1; y < H; y++) {
        for (let x = 1; x < W; x++) {
          const i = y * W + x;
          const v = dist[i];
          const a = dist[i - 1] + 1;
          const b = dist[i - W] + 1;
          const c2 = dist[i - W - 1] + 1.414;
          const m = a < b ? (a < c2 ? a : c2) : (b < c2 ? b : c2);
          if (m < v) dist[i] = m;
        }
      }
      for (let y = H - 2; y >= 0; y--) {
        for (let x = W - 2; x >= 0; x--) {
          const i = y * W + x;
          const v = dist[i];
          const a = dist[i + 1] + 1;
          const b = dist[i + W] + 1;
          const c2 = dist[i + W + 1] + 1.414;
          const m = a < b ? (a < c2 ? a : c2) : (b < c2 ? b : c2);
          if (m < v) dist[i] = m;
        }
      }
    }

    function onMove(e) {
      const b = canvas.getBoundingClientRect();
      pointer = { x: (e.clientX - b.left) * W / b.width, y: (e.clientY - b.top) * H / b.height };
    }
    function onLeave() { pointer = { x: -1000, y: -1000 }; }
    canvas.addEventListener('pointermove', onMove);
    canvas.addEventListener('pointerleave', onLeave);

    document.fonts.load('136px Faculty').then(() => {
      if (dead) return;
      build();
      const start = performance.now();
      function draw(now) {
        if (dead) return;
        const image = ctx.createImageData(W, H);
        const age = (now - start) / 2500;
        const base = 210;
        for (const glyph of glyphs) {
          const t = clamp((age - glyph.index * 0.6) / 0.4);
          const hover = pointer.x > glyph.x && pointer.x < glyph.x + glyph.width && pointer.y > glyph.y - 110 && pointer.y < glyph.y + 15;
          const shine = hover ? 1 : 1 - clamp((t - 0.5) / 0.48);
          const alpha = clamp(t / 0.2);
          const yStart = Math.max(0, Math.floor(glyph.y - 120));
          const yEnd = Math.min(H, glyph.y + 45);
          const xStart = Math.max(0, Math.floor(glyph.x));
          const xEnd = Math.min(W, Math.ceil(glyph.x + glyph.width));
          for (let y = yStart; y < yEnd; y++) {
            let rowOff = y * W;
            for (let x = xStart; x < xEnd; x++) {
              const i = rowOff + x;
              const a = mask.data[i * 4 + 3];
              if (!a) continue;
              let col = base;
              if (shine > 0) {
                const nx = (dist[i + 1] - dist[i - 1]) * 0.7;
                const ny = (dist[i + W] - dist[i - W]) * 0.7;
                const angle = 0.75 + now * 0.0006;
                const facing = (nx * Math.cos(angle) - ny * Math.sin(angle)) * 0.5 + 0.4;
                const glass = 8 + 247 * clamp((facing - 0.36) * 2.4);
                col = base + (glass - base) * shine;
              }
              const k = i * 4;
              image.data[k] = col;
              image.data[k + 1] = col;
              image.data[k + 2] = col + shine * 10 * Math.sin(x * 0.3);
              image.data[k + 3] = a * alpha;
            }
          }
        }
        ctx.putImageData(image, 0, 0);
        frame = requestAnimationFrame(draw);
      }
      frame = requestAnimationFrame(draw);
    }).catch(() => {
      // Fallback: simple text
      ctx.fillStyle = '#d2d2d2';
      ctx.font = '96px Georgia, serif';
      ctx.textAlign = 'center';
      ctx.fillText(lines[0], W / 2, 140);
      ctx.fillText(lines[1], W / 2, 250);
    });

    return () => {
      dead = true;
      cancelAnimationFrame(frame);
      canvas.removeEventListener('pointermove', onMove);
      canvas.removeEventListener('pointerleave', onLeave);
    };
  }

  // Closing reflective title (inspired by Unicorn Studio reference closing CTA)
  function initClosingTitle() {
    const canvas = document.getElementById('closing-canvas');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const W = 1360;
    const H = 330;
    canvas.width = W;
    canvas.height = H;

    let frame = 0;
    let dead = false;
    let pointer = { x: -1000, y: -1000 };
    const lines = ['Stop re-reading', 'the page.'];

    function onMove(e) {
      const r = canvas.getBoundingClientRect();
      pointer.x = (e.clientX - r.left) * W / r.width;
      pointer.y = (e.clientY - r.top) * H / r.height;
    }
    function onLeave() { pointer.x = -1000; pointer.y = -1000; }
    canvas.addEventListener('pointermove', onMove);
    canvas.addEventListener('pointerleave', onLeave);

    document.fonts.load('128px Faculty').then(() => {
      if (dead) return;
      const mask = document.createElement('canvas');
      mask.width = W; mask.height = H;
      const c = mask.getContext('2d', { willReadFrequently: true });
      c.scale(2, 2);
      c.font = '128px Faculty';
      c.letterSpacing = '-3.84px';
      c.fontKerning = 'none';
      c.textBaseline = 'alphabetic';
      c.fillStyle = 'white';

      // Fit the title inside the 680x165 logical canvas so no word is clipped.
      const logicalW = 680;
      const widest = Math.max(...lines.map((line) => c.measureText(line).width));
      const fit = Math.min(1, (logicalW - 48) / widest);
      const fontSize = Math.max(24, Math.floor(128 * fit));
      c.font = fontSize + 'px Faculty';
      c.letterSpacing = (-3.84 * fit).toFixed(2) + 'px';

      const glyphs = [];
      lines.forEach((line, row) => {
        const lineWidth = c.measureText(line).width;
        const startX = (logicalW - lineWidth) / 2;
        const baseline = fontSize * (1.109375 + row);
        let x = startX;
        [...line].forEach((ch) => {
          const cw = c.measureText(ch).width;
          glyphs.push({ x, width: cw, y: baseline - fontSize + 4 * fit, row, index: glyphs.length });
          x += cw;
        });
        c.fillText(line, startX, baseline);
      });

      const maskData = c.getImageData(0, 0, W, H).data;
      const d = new Float32Array(W * H);
      for (let i = 0; i < d.length; i++) d[i] = maskData[i * 4 + 3] > 127 ? 1000 : 0;
      const root2 = Math.SQRT2;
      for (let y = 1; y < H - 1; y++) {
        for (let x = 1; x < W - 1; x++) {
          const i = y * W + x;
          d[i] = Math.min(d[i], d[i - 1] + 1, d[i - W] + 1, d[i - W - 1] + root2, d[i - W + 1] + root2);
        }
      }
      for (let y = H - 2; y > 0; y--) {
        for (let x = W - 2; x > 0; x--) {
          const i = y * W + x;
          d[i] = Math.min(d[i], d[i + 1] + 1, d[i + W] + 1, d[i + W + 1] + root2, d[i + W - 1] + root2);
        }
      }

      const pixels = [];
      for (let y = 1; y < H - 1; y++) {
        for (let x = 1; x < W - 1; x++) {
          const i = y * W + x;
          if (maskData[i * 4 + 3]) {
            const glyph = glyphs.find(g => x / 2 >= g.x && x / 2 < g.x + g.width && y / 2 >= g.y && y / 2 < g.y + fontSize);
            if (glyph) {
              pixels.push({ i, x: x / 2, y: y / 2, g: glyph, nx: (d[i + 2] - d[i - 2] || 0) / 4, ny: (d[i + 2 * W] - d[i - 2 * W] || 0) / 4 });
            }
          }
        }
      }

      const output = ctx.createImageData(W, H);
      const start = performance.now();

      function draw(now) {
        if (dead) return;
        const elapsed = (now - start) / 2500;
        const states = new Map(glyphs.map((g, idx) => {
          const order = (g.row + (idx % 24) / 24) / 2;
          const entrance = Math.max(0, Math.min(1, (elapsed - order * 0.6) / 0.4));
          const hit = Math.max(Math.abs(pointer.x - (g.x + g.width / 2)) / (g.width / 2 + 10), Math.abs(pointer.y - (g.y + fontSize / 2)) / (fontSize / 2));
          return [g, { entrance, hover: Math.max(0, Math.min(1, (1 - hit) / 0.45)) }];
        }));
        const out = output.data;
        // clear alpha
        for (let i = 3; i < out.length; i += 4) out[i] = 0;
        for (const p of pixels) {
          const st = states.get(p.g);
          if (!st) continue;
          const { entrance, hover } = st;
          const activity = Math.max(1 - entrance, hover);
          const angle = now * 0.0006 + activity * 2;
          const a = Math.cos(angle);
          const b = Math.sin(angle);
          const lighting = p.nx * a + p.ny * b;
          const cross = p.nx * b - p.ny * a;
          const shade = 100 + lighting * 150;
          const blend = activity;
          const k = p.i * 4;
          out[k] = 210 * (1 - blend) + Math.max(12, Math.min(255, shade + cross * 26)) * blend;
          out[k + 1] = 210 * (1 - blend) + Math.max(14, Math.min(255, shade)) * blend;
          out[k + 2] = 210 * (1 - blend) + Math.max(20, Math.min(255, shade - cross * 35)) * blend;
          out[k + 3] = maskData[k + 3] * Math.min(1, entrance * 5);
        }
        ctx.putImageData(output, 0, 0);
        frame = requestAnimationFrame(draw);
      }
      frame = requestAnimationFrame(draw);
    }).catch(() => {
      ctx.fillStyle = '#d2d2d2';
      ctx.font = '96px Georgia, serif';
      ctx.textAlign = 'center';
      ctx.fillText(lines[0], W / 2, 140);
      ctx.fillText(lines[1], W / 2, 250);
    });

    return () => {
      dead = true;
      cancelAnimationFrame(frame);
      canvas.removeEventListener('pointermove', onMove);
      canvas.removeEventListener('pointerleave', onLeave);
    };
  }

  // Footer wordmark
  function initWordmark() {
    const canvas = document.getElementById('footer-wordmark');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const W = 1440;
    const H = 340;
    canvas.width = W;
    canvas.height = H;

    function draw() {
      ctx.clearRect(0, 0, W, H);

      // subtle top line glow
      const grad = ctx.createLinearGradient(0, 0, W, 0);
      grad.addColorStop(0, 'rgba(255,255,255,0)');
      grad.addColorStop(0.2, 'rgba(255,255,255,0.05)');
      grad.addColorStop(0.5, 'rgba(255,255,255,0.08)');
      grad.addColorStop(0.8, 'rgba(255,255,255,0.05)');
      grad.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, W, 1);

      // big wordmark
      ctx.save();
      ctx.font = '500 300px Inter, Arial, sans-serif';
      ctx.textBaseline = 'alphabetic';
      ctx.letterSpacing = '-12px';
      const text = 'SpecDOM';
      const m = ctx.measureText(text);
      const x = (W - m.width) / 2;
      const y = 290;

      // fill gradient
      const fill = ctx.createLinearGradient(0, 60, 0, H);
      fill.addColorStop(0, 'rgba(210,210,210,0.18)');
      fill.addColorStop(0.55, 'rgba(150,150,150,0.10)');
      fill.addColorStop(1, 'rgba(80,80,80,0.0)');
      ctx.fillStyle = fill;
      ctx.fillText(text, x, y);

      // stroke outline
      ctx.strokeStyle = 'rgba(255,255,255,0.06)';
      ctx.lineWidth = 1;
      ctx.strokeText(text, x, y);

      // reflection line
      ctx.globalCompositeOperation = 'source-over';
      const fade = ctx.createLinearGradient(0, 120, 0, 260);
      fade.addColorStop(0, 'rgba(16,16,16,0)');
      fade.addColorStop(1, 'rgba(16,16,16,0.55)');
      ctx.fillStyle = fade;
      ctx.fillRect(0, 120, W, 160);

      ctx.restore();
    }

    document.fonts.load('500 300px Inter').then(draw).catch(draw);
  }

  // Init
  initHeroHeadline();
  initClosingTitle();
  initWordmark();
})();
