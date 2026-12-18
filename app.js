/* NID Card Cropper
 * Official NID PDF / card image  ->  A4 PDF with front + back, same size, centered, one below the other.
 * 100% client-side. Libraries: PDF.js (read PDF), jsPDF (write PDF).
 */
(function (root) {
  'use strict';

  /* ---------- constants ---------- */
  var PAGES = { a4: { w: 210, h: 297, label: 'A4' }, a5: { w: 148, h: 210, label: 'A5' } };
  var DPI = 300;
  var PX_PER_MM = DPI / 25.4;                   // 11.811
  function pagePx(p) { return { w: Math.round(p.w * PX_PER_MM), h: Math.round(p.h * PX_PER_MM) }; }
  var CARD_MM = { w: 85.6, h: 53.98 };          // ISO/IEC 7810 ID-1 (NID size)
  var CARD_RATIO = CARD_MM.w / CARD_MM.h;       // ~1.586

  /* ---------- helpers ---------- */
  function makeCanvas(w, h) {
    var c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w));
    c.height = Math.max(1, Math.round(h));
    return c;
  }

  /* ---------- card detection ---------- */

  // Background colour = median colour of the outer border pixels.
  function estimateBackground(data, w, h) {
    var rs = [], gs = [], bs = [];
    function add(x, y) { var i = (y * w + x) * 4; rs.push(data[i]); gs.push(data[i + 1]); bs.push(data[i + 2]); }
    for (var x = 0; x < w; x++) { add(x, 0); add(x, h - 1); }
    for (var y = 1; y < h - 1; y++) { add(0, y); add(w - 1, y); }
    function med(a) { a.sort(function (p, q) { return p - q; }); return a[a.length >> 1]; }
    return [med(rs), med(gs), med(bs)];
  }

  function contentMask(data, w, h, bg, thr) {
    var m = new Uint8Array(w * h);
    for (var i = 0, p = 0; p < m.length; p++, i += 4) {
      var d = Math.max(Math.abs(data[i] - bg[0]), Math.abs(data[i + 1] - bg[1]), Math.abs(data[i + 2] - bg[2]));
      if (d > thr && data[i + 3] > 10) m[p] = 1;
    }
    return m;
  }

  function dilate(mask, w, h, r) {
    var tmp = new Uint8Array(w * h), out = new Uint8Array(w * h), x, y, s;
    var pre = new Int32Array(Math.max(w, h) + 1);
    for (y = 0; y < h; y++) {
      pre[0] = 0;
      for (x = 0; x < w; x++) pre[x + 1] = pre[x] + mask[y * w + x];
      for (x = 0; x < w; x++) {
        s = pre[Math.min(w, x + r + 1)] - pre[Math.max(0, x - r)];
        tmp[y * w + x] = s > 0 ? 1 : 0;
      }
    }
    for (x = 0; x < w; x++) {
      pre[0] = 0;
      for (y = 0; y < h; y++) pre[y + 1] = pre[y] + tmp[y * w + x];
      for (y = 0; y < h; y++) {
        s = pre[Math.min(h, y + r + 1)] - pre[Math.max(0, y - r)];
        out[y * w + x] = s > 0 ? 1 : 0;
      }
    }
    return out;
  }

  // Connected components on the dilated mask; bbox is measured from the ORIGINAL mask pixels.
  function components(dil, mask, w, h) {
    var label = new Int32Array(w * h), comps = [], stack = [], next = 0;
    for (var s = 0; s < dil.length; s++) {
      if (!dil[s] || label[s]) continue;
      next++;
      var c = { x0: w, y0: h, x1: -1, y1: -1, n: 0 };
      stack.push(s); label[s] = next;
      while (stack.length) {
        var p = stack.pop(), px = p % w, py = (p / w) | 0;
        if (mask[p]) {
          c.n++;
          if (px < c.x0) c.x0 = px; if (px > c.x1) c.x1 = px;
          if (py < c.y0) c.y0 = py; if (py > c.y1) c.y1 = py;
        }
        if (px > 0 && dil[p - 1] && !label[p - 1]) { label[p - 1] = next; stack.push(p - 1); }
        if (px < w - 1 && dil[p + 1] && !label[p + 1]) { label[p + 1] = next; stack.push(p + 1); }
        if (py > 0 && dil[p - w] && !label[p - w]) { label[p - w] = next; stack.push(p - w); }
        if (py < h - 1 && dil[p + w] && !label[p + w]) { label[p + w] = next; stack.push(p + w); }
      }
      if (c.n > 0) { c.x1++; c.y1++; comps.push(c); }
    }
    return comps;
  }

  // Look for an empty strip across the middle of a box and return the cut position (or -1).
  function findGap(mask, w, box, axis) {
    var bw = box.x1 - box.x0, bh = box.y1 - box.y0, len = axis === 'x' ? bw : bh, cross = axis === 'x' ? bh : bw;
    var from = Math.floor(len * 0.25), to = Math.ceil(len * 0.75), best = null, run = null, i, j, cnt;
    for (i = from; i < to; i++) {
      cnt = 0;
      if (axis === 'x') { for (j = box.y0; j < box.y1; j++) cnt += mask[j * w + box.x0 + i]; }
      else { for (j = box.x0; j < box.x1; j++) cnt += mask[(box.y0 + i) * w + j]; }
      if (cnt <= cross * 0.004) { if (!run) run = { a: i, b: i }; run.b = i; }
      else { if (run && (!best || run.b - run.a > best.b - best.a)) best = run; run = null; }
    }
    if (run && (!best || run.b - run.a > best.b - best.a)) best = run;
    if (!best || best.b - best.a + 1 < 1) return -1;
    return Math.round((best.a + best.b) / 2);
  }

  function tightBox(mask, w, box) {
    var x0 = box.x1, y0 = box.y1, x1 = box.x0, y1 = box.y0;
    for (var y = box.y0; y < box.y1; y++) for (var x = box.x0; x < box.x1; x++) {
      if (mask[y * w + x]) { if (x < x0) x0 = x; if (x >= x1) x1 = x + 1; if (y < y0) y0 = y; if (y >= y1) y1 = y + 1; }
    }
    return x1 > x0 && y1 > y0 ? { x0: x0, y0: y0, x1: x1, y1: y1 } : null;
  }

  function sortReading(boxes) {
    if (boxes.length < 2) return boxes;
    var a = boxes[0], b = boxes[1];
    var horiz = Math.abs((a.x0 + a.x1) - (b.x0 + b.x1)) > Math.abs((a.y0 + a.y1) - (b.y0 + b.y1));
    boxes.sort(function (p, q) { return horiz ? p.x0 - q.x0 : p.y0 - q.y0; });
    return boxes;
  }

  // Returns [{x,y,w,h}] in source pixels (max 2, sorted left->right or top->bottom).
  function detectCards(src, thr) {
    thr = thr || 16;
    var W = src.width, H = src.height;
    var k = Math.min(1, 480 / Math.max(W, H));
    var gw = Math.max(16, Math.round(W * k)), gh = Math.max(16, Math.round(H * k));
    var sm = makeCanvas(gw, gh), sctx = sm.getContext('2d', { willReadFrequently: true });
    sctx.imageSmoothingQuality = 'high';
    sctx.drawImage(src, 0, 0, gw, gh);
    var data = sctx.getImageData(0, 0, gw, gh).data;
    var bg = estimateBackground(data, gw, gh);
    var mask = contentMask(data, gw, gh, bg, thr);
    var r = Math.max(2, Math.round(Math.max(gw, gh) * 0.02));
    var dil = dilate(mask, gw, gh, r);
    var comps = components(dil, mask, gw, gh);
    if (!comps.length) return { boxes: [], bg: bg };

    comps.forEach(function (c) { c.w = c.x1 - c.x0; c.h = c.y1 - c.y0; c.area = c.w * c.h; });
    comps.sort(function (p, q) { return q.area - p.area; });
    var maxA = comps[0].area;
    var big = comps.filter(function (c) { return c.area >= maxA * 0.15 && c.n > gw * gh * 0.0015; });
    var shaped = big.filter(function (c) { var ar = Math.max(c.w, c.h) / Math.min(c.w, c.h); return ar > 1.25 && ar < 2.1; });
    var pick = (shaped.length ? shaped : big).slice(0, 2);
    var boxes = pick.map(function (c) { return { x0: c.x0, y0: c.y0, x1: c.x1, y1: c.y1 }; });

    // Only one blob found: maybe both cards touch/are close together -> split on the empty strip between them.
    if (boxes.length === 1) {
      var b = boxes[0], ar = (b.x1 - b.x0) / (b.y1 - b.y0), cut;
      if (ar > 1.9) {
        cut = findGap(mask, gw, b, 'x');
        if (cut > 0) boxes = [{ x0: b.x0, y0: b.y0, x1: b.x0 + cut, y1: b.y1 }, { x0: b.x0 + cut, y0: b.y0, x1: b.x1, y1: b.y1 }];
      } else if (ar < 1.05) {
        cut = findGap(mask, gw, b, 'y');
        if (cut > 0) boxes = [{ x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y0 + cut }, { x0: b.x0, y0: b.y0 + cut, x1: b.x1, y1: b.y1 }];
      }
      boxes = boxes.map(function (q) { return tightBox(mask, gw, q); }).filter(Boolean);
    }
    boxes = sortReading(boxes);

    // map to full resolution + refine edges on the real pixels
    var fx = W / gw, fy = H / gh;
    var out = boxes.map(function (q) {
      return refineBox(src, bg, thr, {
        x0: Math.floor((q.x0 - 1) * fx), y0: Math.floor((q.y0 - 1) * fy),
        x1: Math.ceil((q.x1 + 1) * fx),  y1: Math.ceil((q.y1 + 1) * fy)
      });
    });
    return { boxes: out, bg: bg };
  }

  // Snap the rough box to the exact outer edge of the card at full resolution.
  function refineBox(src, bg, thr, box) {
    var W = src.width, H = src.height;
    var x0 = Math.max(0, box.x0), y0 = Math.max(0, box.y0), x1 = Math.min(W, box.x1), y1 = Math.min(H, box.y1);
    var w = x1 - x0, h = y1 - y0;
    var ctx = src.getContext('2d', { willReadFrequently: true });
    var d = ctx.getImageData(x0, y0, w, h).data;
    var rows = new Int32Array(h), cols = new Int32Array(w), x, y, i;
    for (y = 0; y < h; y++) for (x = 0; x < w; x++) {
      i = (y * w + x) * 4;
      var diff = Math.max(Math.abs(d[i] - bg[0]), Math.abs(d[i + 1] - bg[1]), Math.abs(d[i + 2] - bg[2]));
      if (diff > thr && d[i + 3] > 10) { rows[y]++; cols[x]++; }
    }
    var rMin = Math.max(3, w * 0.02), cMin = Math.max(3, h * 0.02);
    var a = 0, b = h - 1, c = 0, e = w - 1;
    while (a < h && rows[a] < rMin) a++;
    while (b > a && rows[b] < rMin) b--;
    while (c < w && cols[c] < cMin) c++;
    while (e > c && cols[e] < cMin) e--;
    if (a >= b || c >= e) return { x: x0, y: y0, w: w, h: h };
    return { x: x0 + c, y: y0 + a, w: e - c + 1, h: b - a + 1 };
  }

  /* ---------- cropping & layout ---------- */

  function cropCard(card, marginFrac) {
    var s = card.src, bx = card.box;
    var m = Math.round(bx.w * marginFrac);
    var x = Math.max(0, bx.x - m), y = Math.max(0, bx.y - m);
    var x2 = Math.min(s.width, bx.x + bx.w + m), y2 = Math.min(s.height, bx.y + bx.h + m);
    var c = makeCanvas(x2 - x, y2 - y);
    var g = c.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
    g.drawImage(s, x, y, x2 - x, y2 - y, 0, 0, c.width, c.height);
    // cards are landscape: auto-rotate portrait crops, then apply the manual rotation
    var turns = (c.height > c.width ? 1 : 0) + card.rot;
    return rotate(c, turns);
  }

  function rotate(c, turns) {
    turns = ((turns % 4) + 4) % 4;
    if (!turns) return c;
    var swap = turns % 2 === 1;
    var o = makeCanvas(swap ? c.height : c.width, swap ? c.width : c.height);
    var g = o.getContext('2d');
    g.translate(o.width / 2, o.height / 2);
    g.rotate(turns * Math.PI / 2);
    g.drawImage(c, -c.width / 2, -c.height / 2);
    return o;
  }

  // Draw one cropped card into a fixed box (same size for both sides, nothing cut off).
  function drawCardInBox(g, card, x, y, w, h) {
    var ratio = card.width / card.height;
    g.imageSmoothingEnabled = true; g.imageSmoothingQuality = 'high';
    if (Math.abs(ratio / CARD_RATIO - 1) <= 0.08) {
      g.drawImage(card, x, y, w, h);               // close enough to a real card: fill the box exactly
    } else {                                        // odd crop: keep proportions, never cut anything
      var s = Math.min(w / card.width, h / card.height), dw = card.width * s, dh = card.height * s;
      g.drawImage(card, x + (w - dw) / 2, y + (h - dh) / 2, dw, dh);
    }
  }

  function composePage(target, crops, opt) {
    var P = opt.page, g = target.getContext('2d'), sx = target.width / P.w, sy = target.height / P.h;
    g.fillStyle = '#fff'; g.fillRect(0, 0, target.width, target.height);
    if (!crops.length) return;
    var cw = CARD_MM.w * opt.scale, ch = CARD_MM.h * opt.scale, n = crops.length;
    var total = n * ch + (n - 1) * opt.gap;
    var x = (P.w - cw) / 2 + opt.offX, y = (P.h - total) / 2 + opt.offY;
    crops.forEach(function (c) {
      drawCardInBox(g, c, x * sx, y * sy, cw * sx, ch * sy);
      if (opt.outline) {
        g.strokeStyle = '#9a9a9a'; g.lineWidth = Math.max(1, 0.2 * sx);
        g.strokeRect(x * sx, y * sy, cw * sx, ch * sy);
      }
      y += ch + opt.gap;
    });
  }

  /* ---------- file loading ---------- */

  function loadImageFile(file) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file), img = new Image();
      img.onload = function () {
        var k = Math.min(1, 4500 / Math.max(img.naturalWidth, img.naturalHeight));
        var c = makeCanvas(img.naturalWidth * k, img.naturalHeight * k), g = c.getContext('2d');
        g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
        g.drawImage(img, 0, 0, c.width, c.height);
        URL.revokeObjectURL(url); resolve(c);
      };
      img.onerror = function () { URL.revokeObjectURL(url); reject(new Error('Could not read image ' + file.name)); };
      img.src = url;
    });
  }

  async function loadPdfPages(file, wanted) {
    var buf = await file.arrayBuffer();
    var pdf = await pdfjsLib.getDocument({ data: buf }).promise;
    var pages = [];
    for (var n = 1; n <= pdf.numPages && n <= 6; n++) {
      var page = await pdf.getPage(n);
      var v1 = page.getViewport({ scale: 1 });
      var scale = Math.min(6, 4200 / Math.max(v1.width, v1.height));
      var v = page.getViewport({ scale: scale });
      var c = makeCanvas(v.width, v.height), g = c.getContext('2d');
      g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
      await page.render({ canvasContext: g, viewport: v }).promise;
      pages.push(c);
      if (wanted(c)) break;
    }
    return pages;
  }

  /* ---------- UI ---------- */

  function initUI() {
    var $ = function (id) { return document.getElementById(id); };
    var el = {
      drop: $('drop'), file: $('file'), status: $('status'), cards: $('cards'), list: $('cardList'),
      options: $('options'), swap: $('swap'), size: $('size'), gap: $('gap'), gapVal: $('gapVal'),
      margin: $('margin'), marginVal: $('marginVal'), page: $('page'), offX: $('offX'), offY: $('offY'), offXVal: $('offXVal'), offYVal: $('offYVal'), center: $('center'), outline: $('outline'),
      download: $('download'), reset: $('reset'), preview: $('preview'), empty: $('empty')
    };
    var state = { cards: [] };

    if (window.pdfjsLib) pdfjsLib.GlobalWorkerOptions.workerSrc = 'lib/pdf.worker.min.js';

    function say(msg, kind) { el.status.textContent = msg || ''; el.status.className = 'status' + (kind ? ' ' + kind : ''); }
    function opts() {
      return {
        page: PAGES[el.page.value], scale: parseFloat(el.size.value), gap: parseFloat(el.gap.value),
        outline: el.outline.checked, offX: parseFloat(el.offX.value), offY: parseFloat(el.offY.value)
      };
    }
    function crops() { var m = parseInt(el.margin.value, 10) / 1000; return state.cards.map(function (c) { return cropCard(c, m); }); }

    function render() {
      var has = state.cards.length > 0;
      el.cards.hidden = !has; el.options.hidden = !has;
      el.download.disabled = !has; el.reset.disabled = !has;
      el.empty.classList.toggle('hide', has);
      el.swap.hidden = state.cards.length < 2;
      el.gapVal.textContent = el.gap.value + ' mm';
      var pg0 = PAGES[el.page.value];
      el.offX.min = -Math.round(pg0.w / 2); el.offX.max = Math.round(pg0.w / 2);
      el.offY.min = -Math.round(pg0.h / 2); el.offY.max = Math.round(pg0.h / 2);
      el.offXVal.textContent = (+el.offX.value).toFixed(1) + ' mm';
      el.offYVal.textContent = (+el.offY.value).toFixed(1) + ' mm';
      el.preview.parentNode.style.maxWidth = (el.page.value === 'a5' ? 440 : 560) + 'px';
      el.marginVal.textContent = (parseInt(el.margin.value, 10) / 10).toFixed(1) + ' %';

      var cs = crops();
      var pv = el.preview, pg = pv.getContext('2d');
      var o = opts(), px = pagePx(o.page);
      var big = makeCanvas(px.w, px.h);
      composePage(big, cs, o);
      pv.width = 744; pv.height = Math.round(744 * o.page.h / o.page.w);
      pg.imageSmoothingQuality = 'high';
      pg.drawImage(big, 0, 0, pv.width, pv.height);

      el.list.innerHTML = '';
      cs.forEach(function (c, i) {
        var row = document.createElement('div'); row.className = 'card-item';
        var th = makeCanvas(220, Math.round(220 * c.height / c.width));
        th.getContext('2d').drawImage(c, 0, 0, th.width, th.height);
        var info = document.createElement('div');
        info.innerHTML = '<b>' + (i === 0 ? 'Front side' : 'Back side') + '</b><small>' + c.width + ' × ' + c.height + ' px</small>';
        var r = document.createElement('div'); r.className = 'row';
        var b1 = document.createElement('button'); b1.type = 'button'; b1.className = 'btn small'; b1.textContent = 'Rotate 90°';
        b1.onclick = function () { state.cards[i].rot = (state.cards[i].rot + 1) % 4; render(); };
        var b2 = document.createElement('button'); b2.type = 'button'; b2.className = 'btn small'; b2.textContent = 'Remove';
        b2.onclick = function () { state.cards.splice(i, 1); render(); };
        r.appendChild(b1); r.appendChild(b2); info.appendChild(r);
        row.appendChild(th); row.appendChild(info); el.list.appendChild(row);
      });
    }

    async function handleFiles(fileList) {
      var files = Array.prototype.slice.call(fileList);
      if (!files.length) return;
      say('Reading file…');
      var found = [];
      try {
        for (var f = 0; f < files.length && found.length < 2; f++) {
          var file = files[f], isPdf = /pdf$/i.test(file.type) || /\.pdf$/i.test(file.name);
          var sources;
          if (isPdf) {
            var need = 2 - found.length;
            sources = await loadPdfPages(file, function (canvas) { return detectCards(canvas, 6).boxes.length >= need; });
          } else if (/^image\//.test(file.type)) {
            sources = [await loadImageFile(file)];
          } else continue;

          for (var s = 0; s < sources.length && found.length < 2; s++) {
            var det = detectCards(sources[s], isPdf ? 6 : 16);
            for (var b = 0; b < det.boxes.length && found.length < 2; b++) {
              found.push({ src: sources[s], box: det.boxes[b], rot: 0 });
            }
          }
        }
      } catch (err) {
        console.error(err);
        say('Could not read that file: ' + err.message, 'err');
        return;
      }
      if (!found.length) { say('No card found. Try a clearer scan or photo.', 'err'); return; }
      state.cards = found;
      render();
      if (found.length === 2) say('Both sides found and placed on the A4 page.', 'ok');
      else say('Only one side found. Add the other side as an image, or download with one card.', 'err');
    }

    el.file.addEventListener('change', function () { handleFiles(el.file.files); el.file.value = ''; });
    el.drop.addEventListener('keydown', function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); el.file.click(); } });
    el.drop.addEventListener('click', function (e) { if (e.target !== el.file) { /* label opens the picker itself */ } });
    ['dragenter', 'dragover'].forEach(function (t) { el.drop.addEventListener(t, function (e) { e.preventDefault(); el.drop.classList.add('over'); }); });
    ['dragleave', 'drop'].forEach(function (t) { el.drop.addEventListener(t, function (e) { e.preventDefault(); el.drop.classList.remove('over'); }); });
    el.drop.addEventListener('drop', function (e) { handleFiles(e.dataTransfer.files); });
    // allow dropping anywhere on the page
    window.addEventListener('dragover', function (e) { e.preventDefault(); });
    window.addEventListener('drop', function (e) { e.preventDefault(); if (e.target !== el.drop && !el.drop.contains(e.target)) handleFiles(e.dataTransfer.files); });

    [el.size, el.gap, el.margin, el.outline, el.offX, el.offY].forEach(function (c) { c.addEventListener('input', render); });
    el.page.addEventListener('change', function () { el.offX.value = 0; el.offY.value = 0; render(); });
    el.center.addEventListener('click', function () { el.offX.value = 0; el.offY.value = 0; render(); });

    // drag the cards directly on the preview
    var drag = null;
    el.preview.addEventListener('pointerdown', function (e) {
      if (!state.cards.length) return;
      drag = { x: e.clientX, y: e.clientY, ox: parseFloat(el.offX.value), oy: parseFloat(el.offY.value) };
      el.preview.setPointerCapture(e.pointerId); el.preview.classList.add('dragging');
    });
    el.preview.addEventListener('pointermove', function (e) {
      if (!drag) return;
      var pg = PAGES[el.page.value], k = pg.w / el.preview.getBoundingClientRect().width;
      var nx = drag.ox + (e.clientX - drag.x) * k, ny = drag.oy + (e.clientY - drag.y) * k;
      el.offX.value = Math.max(el.offX.min, Math.min(el.offX.max, Math.round(nx * 10) / 10));
      el.offY.value = Math.max(el.offY.min, Math.min(el.offY.max, Math.round(ny * 10) / 10));
      render();
    });
    ['pointerup', 'pointercancel'].forEach(function (t) {
      el.preview.addEventListener(t, function () { drag = null; el.preview.classList.remove('dragging'); });
    });

    el.swap.addEventListener('click', function () { state.cards.reverse(); render(); });
    el.reset.addEventListener('click', function () { state.cards = []; el.offX.value = 0; el.offY.value = 0; say(''); render(); });

    el.download.addEventListener('click', function () {
      var o = opts(), px = pagePx(o.page), big = makeCanvas(px.w, px.h);
      composePage(big, crops(), o);
      var jsPDF = window.jspdf.jsPDF;
      var pdf = new jsPDF({ unit: 'mm', format: [o.page.w, o.page.h], orientation: 'portrait', compress: true });
      pdf.addImage(big.toDataURL('image/jpeg', 0.95), 'JPEG', 0, 0, o.page.w, o.page.h);
      pdf.save('nid-card-' + el.page.value + '.pdf');
    });

    render();
  }

  if (typeof document !== 'undefined' && document.getElementById('drop')) initUI();

  // exposed for testing
  root.NIDCropper = { detectCards: detectCards, cropCard: cropCard, composePage: composePage, PAGES: PAGES };
})(typeof window !== 'undefined' ? window : globalThis);
