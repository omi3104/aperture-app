/* ===================================================================
   Aperture — App shell: view routing, state, UI wiring
=================================================================== */

(() => {
'use strict';

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

// ---------------------------------------------------------------
// Toast
// ---------------------------------------------------------------
let toastTimer = null;
function toast(msg){
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2200);
}

// ---------------------------------------------------------------
// View routing
// ---------------------------------------------------------------
function showView(id){
  $$('.view').forEach(v => v.classList.toggle('active', v.id === id));
  $$('.nav-btn').forEach(b => b.classList.toggle('active', b.dataset.nav === id));
}
$$('.nav-btn').forEach(b => b.addEventListener('click', () => showView(b.dataset.nav)));
$('#btnEditorBack').addEventListener('click', () => showView('view-home'));
$('#btnVideoBack').addEventListener('click', () => showView('view-home'));
$('#btnCollageBack').addEventListener('click', () => showView('view-home'));
$('#btnBatchBack').addEventListener('click', () => showView('view-home'));

// ---------------------------------------------------------------
// IndexedDB tiny wrapper for "Recent" thumbnails
// ---------------------------------------------------------------
const DB = (() => {
  let dbp = null;
  function open(){
    if (dbp) return dbp;
    dbp = new Promise((resolve, reject) => {
      const req = indexedDB.open('aperture-store', 1);
      req.onupgradeneeded = () => { req.result.createObjectStore('recent', { keyPath: 'id' }); };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbp;
  }
  async function addRecent(dataUrl){
    try {
      const db = await open();
      const tx = db.transaction('recent', 'readwrite');
      tx.objectStore('recent').put({ id: Date.now(), dataUrl, ts: Date.now() });
      const all = await getAllRecent();
      if (all.length > 9){
        all.sort((a,b)=>a.ts-b.ts);
        const toRemove = all.slice(0, all.length - 9);
        const tx2 = db.transaction('recent', 'readwrite');
        toRemove.forEach(r => tx2.objectStore('recent').delete(r.id));
      }
    } catch(e){ /* non-fatal */ }
  }
  async function getAllRecent(){
    try {
      const db = await open();
      return new Promise((resolve) => {
        const tx = db.transaction('recent', 'readonly');
        const req = tx.objectStore('recent').getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => resolve([]);
      });
    } catch(e){ return []; }
  }
  async function clearAll(){
    try { const db = await open(); db.transaction('recent','readwrite').objectStore('recent').clear(); } catch(e){}
  }
  return { addRecent, getAllRecent, clearAll };
})();

async function renderRecent(){
  const items = await DB.getAllRecent();
  const wrap = $('#recentWrap');
  if (!items.length){ wrap.innerHTML = '<div class="empty-state">Nothing yet — start your first edit above ✨</div>'; return; }
  items.sort((a,b)=>b.ts-a.ts);
  wrap.innerHTML = '<div class="recent-grid">' + items.map(it => `<div class="recent-thumb"><img src="${it.dataUrl}"></div>`).join('') + '</div>';
}
renderRecent();

// =================================================================
// PHOTO EDITOR STATE
// =================================================================
const PS = {
  baseCanvas: document.createElement('canvas'),
  origImage: null,
  origFile: null,
  adjust: JSON.parse(JSON.stringify(Engine.DEFAULT_ADJUST)),
  textLayers: [],
  history: [],
  historyIndex: -1,
  curvePoints: { rgb: [{x:0,y:0},{x:255,y:255}], r:[{x:0,y:0},{x:255,y:255}], g:[{x:0,y:0},{x:255,y:255}], b:[{x:0,y:0},{x:255,y:255}] },
  activeCurveChannel: 'rgb',
  activeFilter: 'none',
  cropRatio: 'free',
  lut3d: null,
  compareMode: false,
  retouchMode: 'heal',
  retouchHistory: [],
  exifData: null,
  stripExif: true
};

const mainCanvas = $('#mainCanvas');
const mainCtx = mainCanvas.getContext('2d', { willReadFrequently: true });

function freshAdjust(){ return JSON.parse(JSON.stringify(Engine.DEFAULT_ADJUST)); }

const MAX_EDIT_DIM = 2000;

function loadImageFile(file){
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => { resolve(img); };
    img.onerror = reject;
    img.src = url;
  });
}

async function openPhoto(file){
  showLoading(true, 'Loading photo…');
  try {
    const img = await loadImageFile(file);
    let w = img.naturalWidth, h = img.naturalHeight;
    const scale = Math.min(1, MAX_EDIT_DIM / Math.max(w, h));
    w = Math.round(w * scale); h = Math.round(h * scale);
    PS.baseCanvas.width = w; PS.baseCanvas.height = h;
    PS.baseCanvas.getContext('2d').drawImage(img, 0, 0, w, h);
    PS.origImage = img;
    PS.origFile = file;
    PS.adjust = freshAdjust();
    PS.textLayers = [];
    PS.activeFilter = 'none';
    PS.curvePoints = { rgb: [{x:0,y:0},{x:255,y:255}], r:[{x:0,y:0},{x:255,y:255}], g:[{x:0,y:0},{x:255,y:255}], b:[{x:0,y:0},{x:255,y:255}] };
    PS.history = []; PS.historyIndex = -1;
    PS.compareMode = false;
    $('#emptyPhotoState').classList.add('hidden');
    pushHistory();
    renderPreview();
    buildFilterThumbs();
    readExif(file);
    showView('view-editor');
  } catch(e){
    console.error(e);
    toast('Could not load that image.');
  } finally {
    showLoading(false);
  }
}

function showLoading(show, text){
  const ov = $('#editorLoading');
  if (text) $('#loadingText').textContent = text;
  ov.classList.toggle('show', show);
}

// ---------------------------------------------------------------
// Curve LUTs derived from control points
// ---------------------------------------------------------------
function syncCurveLUTs(){
  PS.adjust._curveRGB = Engine.curveToLUT(PS.curvePoints.rgb);
  PS.adjust._curveR = Engine.curveToLUT(PS.curvePoints.r);
  PS.adjust._curveG = Engine.curveToLUT(PS.curvePoints.g);
  PS.adjust._curveB = Engine.curveToLUT(PS.curvePoints.b);
}

// ---------------------------------------------------------------
// Preview render pipeline
// ---------------------------------------------------------------
let renderPending = false;
function renderPreview(){
  if (renderPending) return;
  renderPending = true;
  requestAnimationFrame(() => { renderPending = false; doRender(); });
}

function doRender(){
  const w = PS.baseCanvas.width, h = PS.baseCanvas.height;
  mainCanvas.width = w; mainCanvas.height = h;
  syncCurveLUTs();
  const preset = Engine.FILTER_PRESETS.find(p => p.id === PS.activeFilter);
  const merged = Object.assign({}, PS.adjust, preset ? preset.a : {});
  merged._curveRGB = PS.adjust._curveRGB; merged._curveR = PS.adjust._curveR; merged._curveG = PS.adjust._curveG; merged._curveB = PS.adjust._curveB;
  merged.colorMode = PS.adjust.colorMode;
  merged.duotone = PS.adjust.duotone;
  merged.split = (preset && preset.split) ? preset.split : PS.adjust.split;
  merged.gradientMap = PS.adjust.gradientMap;
  merged.lut3d = PS.lut3d;
  merged.lutStrength = PS.adjust.lutStrength;

  const srcCtx = PS.baseCanvas.getContext('2d');
  const srcData = srcCtx.getImageData(0, 0, w, h);
  const outData = Engine.applyPipeline(srcData, merged);
  mainCtx.putImageData(outData, 0, 0);
  if ((merged.clarity || merged.sharpen || merged.blur)){
    Engine.applyClaritySharpen(mainCtx, w, h, merged.clarity, merged.sharpen, merged.blur);
  }
  // draw text layers on top
  for (const layer of PS.textLayers){
    drawTextLayer(mainCtx, layer, w, h);
  }
  if (PS.compareMode){
    // left half = original
    const orig = srcCtx.getImageData(0,0,Math.round(w/2),h);
    mainCtx.putImageData(orig, 0, 0);
  }
}

function drawTextLayer(ctx, layer, w, h){
  ctx.save();
  ctx.font = `700 ${layer.size}px ${layer.font}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.globalAlpha = layer.opacity;
  const x = layer.x * w, y = layer.y * h;
  if (layer.style === 'bg'){
    const metrics = ctx.measureText(layer.text);
    const pad = layer.size * 0.3;
    ctx.fillStyle = 'rgba(0,0,0,.55)';
    ctx.fillRect(x - metrics.width/2 - pad, y - layer.size/2 - pad*0.5, metrics.width + pad*2, layer.size + pad);
  }
  if (layer.style === 'outline'){
    ctx.strokeStyle = layer.color; ctx.lineWidth = Math.max(2, layer.size*0.05);
    ctx.strokeText(layer.text, x, y);
  } else {
    ctx.fillStyle = layer.color;
    ctx.fillText(layer.text, x, y);
  }
  if (layer.style === 'bg'){
    ctx.fillStyle = layer.color;
    ctx.fillText(layer.text, x, y);
  }
  ctx.restore();
}

// ---------------------------------------------------------------
// History (undo/redo) — snapshots at commit points
// ---------------------------------------------------------------
function pushHistory(){
  const snap = {
    base: PS.baseCanvas.toDataURL('image/png'),
    adjust: JSON.parse(JSON.stringify(PS.adjust, (k,v) => k.startsWith('_') ? undefined : v)),
    curvePoints: JSON.parse(JSON.stringify(PS.curvePoints)),
    filter: PS.activeFilter,
    textLayers: JSON.parse(JSON.stringify(PS.textLayers))
  };
  PS.history = PS.history.slice(0, PS.historyIndex + 1);
  PS.history.push(snap);
  if (PS.history.length > 14) PS.history.shift();
  PS.historyIndex = PS.history.length - 1;
}

function restoreSnapshot(snap){
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      PS.baseCanvas.width = img.width; PS.baseCanvas.height = img.height;
      PS.baseCanvas.getContext('2d').drawImage(img, 0, 0);
      PS.adjust = Object.assign(freshAdjust(), snap.adjust);
      PS.curvePoints = JSON.parse(JSON.stringify(snap.curvePoints));
      PS.activeFilter = snap.filter;
      PS.textLayers = JSON.parse(JSON.stringify(snap.textLayers));
      renderPreview();
      buildAdjustSliders();
      buildEffectSliders();
      buildFilterThumbs();
      resolve();
    };
    img.src = snap.base;
  });
}

$('#btnUndo').addEventListener('click', async () => {
  if (PS.historyIndex <= 0) { toast('Nothing to undo'); return; }
  PS.historyIndex--;
  await restoreSnapshot(PS.history[PS.historyIndex]);
});
$('#btnRedo').addEventListener('click', async () => {
  if (PS.historyIndex >= PS.history.length - 1) { toast('Nothing to redo'); return; }
  PS.historyIndex++;
  await restoreSnapshot(PS.history[PS.historyIndex]);
});

// ---------------------------------------------------------------
// Home actions
// ---------------------------------------------------------------
$('#cardNewPhoto').addEventListener('click', () => $('#filePhoto').click());
$('#btnEmptyPickPhoto').addEventListener('click', () => $('#filePhoto').click());
$('#filePhoto').addEventListener('change', (e) => { if (e.target.files[0]) openPhoto(e.target.files[0]); e.target.value=''; });

$('#cardNewVideo').addEventListener('click', () => $('#fileVideo').click());
$('#cardCollage').addEventListener('click', () => showView('view-collage'));
$('#cardBatch').addEventListener('click', () => showView('view-batch'));

// nav to editor with no image -> show empty state
document.querySelector('[data-nav="view-editor"]').addEventListener('click', () => {
  if (!PS.origImage) $('#emptyPhotoState').classList.remove('hidden');
});

// ---------------------------------------------------------------
// Tool tabs
// ---------------------------------------------------------------
$$('#toolTabs .tool-tab').forEach(tab => {
  tab.addEventListener('click', () => {
    $$('#toolTabs .tool-tab').forEach(t => t.classList.remove('active'));
    tab.classList.add('active');
    $$('.tool-panel').forEach(p => p.classList.add('hidden'));
    $('#' + tab.dataset.panel).classList.remove('hidden');
    $('#cropBox').classList.toggle('hidden', tab.dataset.panel !== 'panel-crop');
    if (tab.dataset.panel === 'panel-crop') initCropBox();
    if (tab.dataset.panel === 'panel-curves') initCurvesCanvas();
  });
});

// ---------------------------------------------------------------
// Filters panel
// ---------------------------------------------------------------
function buildFilterThumbs(){
  const scroll = $('#filterScroll');
  scroll.innerHTML = '';
  const thumbSrc = document.createElement('canvas');
  const tw = 120;
  const th = Math.round(tw * PS.baseCanvas.height / PS.baseCanvas.width) || tw;
  thumbSrc.width = tw; thumbSrc.height = th;
  thumbSrc.getContext('2d').drawImage(PS.baseCanvas, 0, 0, tw, th);
  const srcData = thumbSrc.getContext('2d').getImageData(0,0,tw,th);

  Engine.FILTER_PRESETS.forEach(preset => {
    const c = document.createElement('canvas');
    c.width = tw; c.height = th;
    const cctx = c.getContext('2d');
    const merged = Object.assign({}, preset.a);
    merged.split = preset.split;
    const out = Engine.applyPipeline(srcData, merged);
    cctx.putImageData(out, 0, 0);

    const div = document.createElement('div');
    div.className = 'filter-thumb' + (PS.activeFilter === preset.id ? ' active' : '');
    div.innerHTML = `<img class="fimg" src="${c.toDataURL()}"><div class="fname">${preset.name}</div>`;
    div.addEventListener('click', () => {
      PS.activeFilter = preset.id;
      $$('#filterScroll .filter-thumb').forEach(x => x.classList.remove('active'));
      div.classList.add('active');
      renderPreview();
      pushHistory();
    });
    scroll.appendChild(div);
  });
}

// ---------------------------------------------------------------
// Adjust panel
// ---------------------------------------------------------------
const ADJUST_DEFS = [
  ['exposure','Exposure',-100,100],
  ['brightness','Brightness',-100,100],
  ['contrast','Contrast',-100,100],
  ['blackPoint','Black Point',0,120],
  ['whitePoint','White Point',135,255],
  ['highlights','Highlights',-100,100],
  ['shadows','Shadows',-100,100],
  ['clarity','Clarity',-100,100],
  ['sharpen','Sharpen',0,100]
];
const COLOR_DEFS = [
  ['saturation','Saturation',-100,100],
  ['vibrance','Vibrance',-100,100],
  ['temperature','Temperature',-100,100],
  ['tint','Tint',-100,100],
  ['hue','Hue Shift',-180,180]
];
const EFFECT_DEFS = [
  ['vignette','Vignette',0,100],
  ['grain','Film Grain',0,100],
  ['blur','Blur',0,20],
  ['fade','Fade',0,100]
];

function buildSliderGroup(container, defs){
  container.innerHTML = '';
  defs.forEach(([key,label,min,max]) => {
    const row = document.createElement('div');
    row.className = 'slider-row';
    row.innerHTML = `<div class="lbl"><span><b>${label}</b></span><span class="val" id="val_${key}">${PS.adjust[key]}</span></div>
      <input type="range" id="rng_${key}" min="${min}" max="${max}" value="${PS.adjust[key]}">`;
    container.appendChild(row);
    const rng = row.querySelector('input');
    rng.addEventListener('input', () => {
      PS.adjust[key] = Number(rng.value);
      $('#val_'+key).textContent = rng.value;
      renderPreview();
    });
    rng.addEventListener('change', () => pushHistory());
  });
}
function buildAdjustSliders(){ buildSliderGroup($('#adjustSliders'), ADJUST_DEFS); }
function buildEffectSliders(){ buildSliderGroup($('#effectSliders'), EFFECT_DEFS); }
function buildColorControls(){
  const wrap = $('#colorControls');
  wrap.innerHTML = '';
  buildSliderGroup(wrap, COLOR_DEFS);

  const modeExtra = document.createElement('div');
  modeExtra.id = 'colorModeExtra';
  wrap.appendChild(modeExtra);
  renderColorModeExtra();
}

function renderColorModeExtra(){
  const wrap = $('#colorModeExtra');
  if (!wrap) return;
  const mode = PS.adjust.colorMode || 'none';
  if (mode === 'duotone'){
    const d = PS.adjust.duotone || (PS.adjust.duotone = { shadow:[20,20,45], highlight:[255,190,90] });
    wrap.innerHTML = `
      <div class="slider-row"><div class="lbl">Shadow Color</div><input type="color" id="duoShadow" value="${rgbToHex(d.shadow)}" style="width:100%;height:40px;border:none;border-radius:10px;"></div>
      <div class="slider-row"><div class="lbl">Highlight Color</div><input type="color" id="duoHighlight" value="${rgbToHex(d.highlight)}" style="width:100%;height:40px;border:none;border-radius:10px;"></div>`;
    $('#duoShadow').addEventListener('input', e => { d.shadow = hexToRgb(e.target.value); renderPreview(); });
    $('#duoShadow').addEventListener('change', () => pushHistory());
    $('#duoHighlight').addEventListener('input', e => { d.highlight = hexToRgb(e.target.value); renderPreview(); });
    $('#duoHighlight').addEventListener('change', () => pushHistory());
  } else if (mode === 'gradientmap'){
    if (!PS.adjust.gradientMap) PS.adjust.gradientMap = [
      { pos:0, color:[10,10,30] }, { pos:0.5, color:[150,60,180] }, { pos:1, color:[255,210,120] }
    ];
    wrap.innerHTML = `<p style="font-size:11.5px;color:var(--text-dim);">3-stop gradient mapped from shadows → highlights.</p>
      <div class="slider-row"><div class="lbl">Shadows</div><input type="color" id="gmA" value="${rgbToHex(PS.adjust.gradientMap[0].color)}" style="width:100%;height:36px;border:none;border-radius:10px;"></div>
      <div class="slider-row"><div class="lbl">Midtones</div><input type="color" id="gmB" value="${rgbToHex(PS.adjust.gradientMap[1].color)}" style="width:100%;height:36px;border:none;border-radius:10px;"></div>
      <div class="slider-row"><div class="lbl">Highlights</div><input type="color" id="gmC" value="${rgbToHex(PS.adjust.gradientMap[2].color)}" style="width:100%;height:36px;border:none;border-radius:10px;"></div>`;
    ['gmA','gmB','gmC'].forEach((id,i) => {
      $('#'+id).addEventListener('input', e => { PS.adjust.gradientMap[i].color = hexToRgb(e.target.value); renderPreview(); });
      $('#'+id).addEventListener('change', () => pushHistory());
    });
  } else if (mode === 'splittone'){
    if (!PS.adjust.split) PS.adjust.split = { shH:210, shS:20, shL:120, hlH:40, hlS:20, hlL:200, balance:0 };
    const s = PS.adjust.split;
    wrap.innerHTML = `
      <div class="slider-row"><div class="lbl"><span>Shadow Hue</span><span class="val">${s.shH}</span></div><input type="range" id="spShH" min="0" max="360" value="${s.shH}"></div>
      <div class="slider-row"><div class="lbl"><span>Shadow Strength</span><span class="val">${s.shS}</span></div><input type="range" id="spShS" min="0" max="100" value="${s.shS}"></div>
      <div class="slider-row"><div class="lbl"><span>Highlight Hue</span><span class="val">${s.hlH}</span></div><input type="range" id="spHlH" min="0" max="360" value="${s.hlH}"></div>
      <div class="slider-row"><div class="lbl"><span>Highlight Strength</span><span class="val">${s.hlS}</span></div><input type="range" id="spHlS" min="0" max="100" value="${s.hlS}"></div>`;
    [['spShH','shH'],['spShS','shS'],['spHlH','hlH'],['spHlS','hlS']].forEach(([id,key]) => {
      const el = $('#'+id);
      el.addEventListener('input', () => { s[key] = Number(el.value); renderPreview(); });
      el.addEventListener('change', () => pushHistory());
    });
  } else if (mode === 'lut'){
    wrap.innerHTML = `<button class="btn" id="btnPickLut" style="width:100%;">📁 Upload .cube LUT File</button>
      <div class="slider-row" style="margin-top:12px;"><div class="lbl"><span>LUT Strength</span><span class="val" id="lutStrengthVal">${Math.round((PS.adjust.lutStrength==null?1:PS.adjust.lutStrength)*100)}</span></div>
      <input type="range" id="lutStrength" min="0" max="100" value="${Math.round((PS.adjust.lutStrength==null?1:PS.adjust.lutStrength)*100)}"></div>
      <p style="font-size:11px;color:var(--text-dim);margin-top:8px;">Standard Adobe/DaVinci .cube 3D LUT files are supported.</p>`;
    $('#btnPickLut').addEventListener('click', () => $('#fileLut').click());
    $('#lutStrength').addEventListener('input', e => { PS.adjust.lutStrength = Number(e.target.value)/100; renderPreview(); });
    $('#lutStrength').addEventListener('change', () => pushHistory());
  } else {
    wrap.innerHTML = '';
  }
}
function rgbToHex(rgb){ return '#' + rgb.map(v => Math.round(v).toString(16).padStart(2,'0')).join(''); }
function hexToRgb(hex){ const n = parseInt(hex.slice(1),16); return [(n>>16)&255,(n>>8)&255,n&255]; }

$$('[data-colormode]').forEach(btn => {
  btn.addEventListener('click', () => {
    $$('[data-colormode]').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    PS.adjust.colorMode = btn.dataset.colormode;
    renderColorModeExtra();
    renderPreview();
    pushHistory();
  });
});

$('#fileLut').addEventListener('change', async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  const text = await f.text();
  try {
    PS.lut3d = Engine.parseCubeLUT(text);
    toast('LUT loaded: ' + f.name);
    renderPreview();
    pushHistory();
  } catch(err){ toast('Could not parse .cube file'); }
  e.target.value = '';
});

// ---------------------------------------------------------------
// Curves editor
// ---------------------------------------------------------------
function initCurvesCanvas(){
  const canvas = $('#curvesCanvas');
  const rect = canvas.getBoundingClientRect();
  canvas.width = rect.width; canvas.height = rect.width;
  drawCurveEditor();
}
function drawCurveEditor(){
  const canvas = $('#curvesCanvas');
  const ctx = canvas.getContext('2d');
  const W = canvas.width, H = canvas.height;
  ctx.clearRect(0,0,W,H);
  ctx.strokeStyle = 'rgba(255,255,255,.08)';
  for (let i=1;i<4;i++){
    ctx.beginPath(); ctx.moveTo(W/4*i,0); ctx.lineTo(W/4*i,H); ctx.stroke();
    ctx.beginPath(); ctx.moveTo(0,H/4*i); ctx.lineTo(W,H/4*i); ctx.stroke();
  }
  ctx.strokeStyle = 'rgba(255,255,255,.15)';
  ctx.beginPath(); ctx.moveTo(0,H); ctx.lineTo(W,0); ctx.stroke();

  const pts = PS.curvePoints[PS.activeCurveChannel];
  const lut = Engine.curveToLUT(pts);
  const colorMap = { rgb:'#fff', r:'#ff5a5a', g:'#4ade80', b:'#60a5fa' };
  ctx.strokeStyle = colorMap[PS.activeCurveChannel];
  ctx.lineWidth = 2.5;
  ctx.beginPath();
  for (let x=0;x<256;x++){
    const px = x/255*W, py = H - lut[x]/255*H;
    if (x===0) ctx.moveTo(px,py); else ctx.lineTo(px,py);
  }
  ctx.stroke();

  ctx.fillStyle = colorMap[PS.activeCurveChannel];
  pts.forEach(p => {
    ctx.beginPath();
    ctx.arc(p.x/255*W, H - p.y/255*H, 6, 0, Math.PI*2);
    ctx.fill();
  });
}

let draggingPointIdx = -1;
const curvesCanvasEl = $('#curvesCanvas');
function curveEventPos(e){
  const rect = curvesCanvasEl.getBoundingClientRect();
  const clientX = e.touches ? e.touches[0].clientX : e.clientX;
  const clientY = e.touches ? e.touches[0].clientY : e.clientY;
  const x = Engine.clamp((clientX - rect.left) / rect.width * 255, 0, 255);
  const y = Engine.clamp(255 - (clientY - rect.top) / rect.height * 255, 0, 255);
  return { x, y };
}
curvesCanvasEl.addEventListener('pointerdown', (e) => {
  const pos = curveEventPos(e);
  const pts = PS.curvePoints[PS.activeCurveChannel];
  let idx = pts.findIndex(p => Math.abs(p.x - pos.x) < 14 && Math.abs(p.y - pos.y) < 14);
  if (idx === -1){
    pts.push({ x: pos.x, y: pos.y });
    pts.sort((a,b)=>a.x-b.x);
    idx = pts.findIndex(p => p.x === pos.x && p.y === pos.y);
  }
  draggingPointIdx = idx;
  curvesCanvasEl.setPointerCapture(e.pointerId);
});
curvesCanvasEl.addEventListener('pointermove', (e) => {
  if (draggingPointIdx === -1) return;
  const pos = curveEventPos(e);
  const pts = PS.curvePoints[PS.activeCurveChannel];
  const isEdge = draggingPointIdx === 0 || draggingPointIdx === pts.length - 1;
  pts[draggingPointIdx].y = pos.y;
  if (!isEdge) pts[draggingPointIdx].x = pos.x;
  drawCurveEditor();
  renderPreview();
});
curvesCanvasEl.addEventListener('pointerup', () => { if (draggingPointIdx !== -1){ draggingPointIdx = -1; pushHistory(); } });

$$('[data-curve]').forEach(btn => {
  btn.addEventListener('click', () => {
    $$('[data-curve]').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    PS.activeCurveChannel = btn.dataset.curve;
    drawCurveEditor();
  });
});
$('#btnCurveReset').addEventListener('click', () => {
  PS.curvePoints[PS.activeCurveChannel] = [{x:0,y:0},{x:255,y:255}];
  drawCurveEditor();
  renderPreview();
  pushHistory();
});

// ---------------------------------------------------------------
// Crop tool
// ---------------------------------------------------------------
let cropRect = null; // {x,y,w,h} in canvas-display px
function initCropBox(){
  const stage = $('#canvasStage');
  const canvasRect = mainCanvas.getBoundingClientRect();
  const stageRect = stage.getBoundingClientRect();
  const left = canvasRect.left - stageRect.left, top = canvasRect.top - stageRect.top;
  cropRect = { x: left + canvasRect.width*0.08, y: top + canvasRect.height*0.08, w: canvasRect.width*0.84, h: canvasRect.height*0.84, canvasLeft:left, canvasTop:top, canvasW:canvasRect.width, canvasH:canvasRect.height };
  applyCropRatio();
  positionCropBox();
}
function positionCropBox(){
  const box = $('#cropBox');
  box.style.left = cropRect.x + 'px'; box.style.top = cropRect.y + 'px';
  box.style.width = cropRect.w + 'px'; box.style.height = cropRect.h + 'px';
}
function applyCropRatio(){
  if (!cropRect) return;
  if (PS.cropRatio === 'free') return;
  const [rw, rh] = PS.cropRatio.split(':').map(Number);
  const targetRatio = rw / rh;
  let w = cropRect.w, h = w / targetRatio;
  if (h > cropRect.canvasH * 0.9){ h = cropRect.canvasH * 0.9; w = h * targetRatio; }
  cropRect.w = w; cropRect.h = h;
  cropRect.x = Math.max(cropRect.canvasLeft, Math.min(cropRect.x, cropRect.canvasLeft + cropRect.canvasW - w));
  cropRect.y = Math.max(cropRect.canvasTop, Math.min(cropRect.y, cropRect.canvasTop + cropRect.canvasH - h));
  positionCropBox();
}
$$('#aspectChips .chip').forEach(chip => {
  chip.addEventListener('click', () => {
    $$('#aspectChips .chip').forEach(c => c.classList.remove('active'));
    chip.classList.add('active');
    PS.cropRatio = chip.dataset.ratio;
    applyCropRatio();
  });
});
let cropDragMode = null, cropDragStart = null, cropRectStart = null;
$('#cropBox').addEventListener('pointerdown', (e) => {
  const handle = e.target.dataset && e.target.dataset.h;
  cropDragMode = handle || 'move';
  cropDragStart = { x: e.clientX, y: e.clientY };
  cropRectStart = Object.assign({}, cropRect);
  e.target.setPointerCapture && e.target.setPointerCapture(e.pointerId);
  e.stopPropagation();
});
window.addEventListener('pointermove', (e) => {
  if (!cropDragMode) return;
  const dx = e.clientX - cropDragStart.x, dy = e.clientY - cropDragStart.y;
  const minX = cropRect.canvasLeft, minY = cropRect.canvasTop;
  const maxX = cropRect.canvasLeft + cropRect.canvasW, maxY = cropRect.canvasTop + cropRect.canvasH;
  if (cropDragMode === 'move'){
    cropRect.x = Engine.clamp(cropRectStart.x + dx, minX, maxX - cropRect.w);
    cropRect.y = Engine.clamp(cropRectStart.y + dy, minY, maxY - cropRect.h);
  } else {
    let { x, y, w, h } = cropRectStart;
    if (cropDragMode.includes('e')) w = Engine.clamp(w + dx, 40, maxX - x);
    if (cropDragMode.includes('s')) h = Engine.clamp(h + dy, 40, maxY - y);
    if (cropDragMode.includes('w')){ const nx = Engine.clamp(x + dx, minX, x + w - 40); w = w + (x - nx); x = nx; }
    if (cropDragMode.includes('n')){ const ny = Engine.clamp(y + dy, minY, y + h - 40); h = h + (y - ny); y = ny; }
    cropRect = Object.assign(cropRect, { x, y, w, h });
  }
  positionCropBox();
});
window.addEventListener('pointerup', () => { cropDragMode = null; });

$('#btnApplyCrop').addEventListener('click', () => {
  if (!cropRect) return;
  const scaleX = PS.baseCanvas.width / cropRect.canvasW;
  const scaleY = PS.baseCanvas.height / cropRect.canvasH;
  const sx = (cropRect.x - cropRect.canvasLeft) * scaleX;
  const sy = (cropRect.y - cropRect.canvasTop) * scaleY;
  const sw = cropRect.w * scaleX, sh = cropRect.h * scaleY;
  const newCanvas = document.createElement('canvas');
  newCanvas.width = Math.round(sw); newCanvas.height = Math.round(sh);
  newCanvas.getContext('2d').drawImage(PS.baseCanvas, sx, sy, sw, sh, 0, 0, sw, sh);
  PS.baseCanvas = newCanvas;
  renderPreview();
  buildFilterThumbs();
  pushHistory();
  toast('Crop applied');
});
$('#btnRotL').addEventListener('click', () => rotateBase(-90));
$('#btnRotR').addEventListener('click', () => rotateBase(90));
$('#btnFlipH').addEventListener('click', () => {
  const c = document.createElement('canvas');
  c.width = PS.baseCanvas.width; c.height = PS.baseCanvas.height;
  const ctx = c.getContext('2d');
  ctx.translate(c.width, 0); ctx.scale(-1,1);
  ctx.drawImage(PS.baseCanvas, 0, 0);
  PS.baseCanvas = c;
  renderPreview(); buildFilterThumbs(); pushHistory();
});
function rotateBase(deg){
  const rad = deg * Math.PI/180;
  const c = document.createElement('canvas');
  c.width = PS.baseCanvas.height; c.height = PS.baseCanvas.width;
  const ctx = c.getContext('2d');
  ctx.translate(c.width/2, c.height/2);
  ctx.rotate(rad);
  ctx.drawImage(PS.baseCanvas, -PS.baseCanvas.width/2, -PS.baseCanvas.height/2);
  PS.baseCanvas = c;
  renderPreview(); buildFilterThumbs(); pushHistory();
}

// ---------------------------------------------------------------
// AI tools
// ---------------------------------------------------------------
$('#btnAiRemoveBg').addEventListener('click', async () => {
  showLoading(true, 'Analyzing subject (first run downloads AI model)…');
  try {
    const fillChip = $('[data-bgfill].active');
    const mode = fillChip ? fillChip.dataset.bgfill : 'transparent';
    let color = null;
    if (mode === 'color') color = hexToRgb($('#bgColorPicker').value);
    const outData = await AiEngine.removeBackground(PS.baseCanvas, mode, color);
    PS.baseCanvas.getContext('2d').putImageData(outData, 0, 0);
    renderPreview(); buildFilterThumbs(); pushHistory();
    $('#bgColorControls').classList.remove('hidden');
    toast('Background removed');
  } catch(e){
    console.error(e); toast(e.message || 'Background removal failed');
  } finally { showLoading(false); }
});
$$('[data-bgfill]').forEach(chip => {
  chip.addEventListener('click', () => { $$('[data-bgfill]').forEach(c=>c.classList.remove('active')); chip.classList.add('active'); });
});
$('#btnAiPortraitBlur').addEventListener('click', async () => {
  showLoading(true, 'Detecting subject…');
  try {
    const outData = await AiEngine.portraitBlur(PS.baseCanvas, 14);
    PS.baseCanvas.getContext('2d').putImageData(outData, 0, 0);
    renderPreview(); buildFilterThumbs(); pushHistory();
    toast('Portrait blur applied');
  } catch(e){ console.error(e); toast(e.message || 'Portrait blur failed'); }
  finally { showLoading(false); }
});
$('#btnAiAutoEnhance').addEventListener('click', () => {
  const ctx = PS.baseCanvas.getContext('2d');
  const data = ctx.getImageData(0,0,PS.baseCanvas.width,PS.baseCanvas.height);
  const out = AiEngine.autoEnhance(data);
  ctx.putImageData(out, 0, 0);
  renderPreview(); buildFilterThumbs(); pushHistory();
  toast('Auto-enhanced ✨');
});
$('#btnAiRestoreBg').addEventListener('click', () => {
  if (PS.historyIndex > 0){
    PS.historyIndex = 0;
    restoreSnapshot(PS.history[0]);
    toast('Restored original');
  }
});

// ---------------------------------------------------------------
// Retouch: heal/clone, draw, red-eye, dodge, burn
// ---------------------------------------------------------------
$$('[data-retouch]').forEach(chip => {
  chip.addEventListener('click', () => {
    $$('[data-retouch]').forEach(c=>c.classList.remove('active'));
    chip.classList.add('active');
    PS.retouchMode = chip.dataset.retouch;
  });
});
$('#brushSize').addEventListener('input', e => $('#brushSizeVal').textContent = e.target.value);
$('#brushStrength').addEventListener('input', e => $('#brushStrengthVal').textContent = e.target.value);

let retouchActive = false, healAnchor = null, lastPoint = null;
mainCanvas.addEventListener('pointerdown', (e) => {
  if (!$('#panel-retouch').classList.contains('hidden')){
    retouchActive = true;
    PS.retouchHistory.push(PS.baseCanvas.getContext('2d').getImageData(0,0,PS.baseCanvas.width,PS.baseCanvas.height));
    if (PS.retouchHistory.length > 8) PS.retouchHistory.shift();
    healAnchor = null; lastPoint = null;
    doRetouchAt(e);
    mainCanvas.setPointerCapture(e.pointerId);
  }
});
mainCanvas.addEventListener('pointermove', (e) => { if (retouchActive) doRetouchAt(e); });
mainCanvas.addEventListener('pointerup', () => { if (retouchActive){ retouchActive = false; renderPreview(); buildFilterThumbs(); pushHistory(); } });

function canvasCoordsFromEvent(e){
  const rect = mainCanvas.getBoundingClientRect();
  const x = (e.clientX - rect.left) / rect.width * PS.baseCanvas.width;
  const y = (e.clientY - rect.top) / rect.height * PS.baseCanvas.height;
  return { x, y };
}
function doRetouchAt(e){
  const { x, y } = canvasCoordsFromEvent(e);
  const size = Number($('#brushSize').value);
  const strength = Number($('#brushStrength').value) / 100;
  const ctx = PS.baseCanvas.getContext('2d');
  const mode = PS.retouchMode;

  if (mode === 'heal'){
    if (!healAnchor) healAnchor = { x: x + size*2, y: y };
    if (lastPoint){
      const dx = x - lastPoint.x, srcOffX = healAnchor.x - x, srcOffY = healAnchor.y - y;
    }
    ctx.save();
    ctx.beginPath(); ctx.arc(x, y, size/2, 0, Math.PI*2); ctx.clip();
    ctx.globalAlpha = strength;
    ctx.drawImage(PS.baseCanvas, x - (healAnchor.x - x) - size, y - (healAnchor.y - y) - size, size*2, size*2, x-size, y-size, size*2, size*2);
    ctx.restore();
    lastPoint = { x, y };
  } else if (mode === 'draw'){
    ctx.save();
    ctx.beginPath(); ctx.arc(x, y, size/2, 0, Math.PI*2);
    ctx.fillStyle = $('#drawColor').value;
    ctx.globalAlpha = strength;
    ctx.fill();
    ctx.restore();
  } else if (mode === 'redeye'){
    const imgData = ctx.getImageData(x-size/2, y-size/2, size, size);
    const d = imgData.data;
    for (let i=0;i<d.length;i+=4){
      if (d[i] > d[i+1]*1.2 && d[i] > d[i+2]*1.1){
        const lum = (d[i+1]+d[i+2])/2 * 0.5;
        d[i] = lum; d[i+1] = lum*0.9; d[i+2] = lum*0.9;
      }
    }
    ctx.putImageData(imgData, x-size/2, y-size/2);
  } else if (mode === 'dodge' || mode === 'burn'){
    const imgData = ctx.getImageData(Math.max(0,x-size/2), Math.max(0,y-size/2), size, size);
    const d = imgData.data;
    const amt = (mode === 'dodge' ? 1 : -1) * strength * 40;
    for (let i=0;i<d.length;i+=4){
      d[i] = Engine.clamp(d[i]+amt,0,255); d[i+1] = Engine.clamp(d[i+1]+amt,0,255); d[i+2] = Engine.clamp(d[i+2]+amt,0,255);
    }
    ctx.putImageData(imgData, Math.max(0,x-size/2), Math.max(0,y-size/2));
  }
  renderPreview();
}
$('#btnRetouchUndo').addEventListener('click', () => {
  const snap = PS.retouchHistory.pop();
  if (!snap){ toast('No retouch to undo'); return; }
  PS.baseCanvas.getContext('2d').putImageData(snap, 0, 0);
  renderPreview(); buildFilterThumbs(); pushHistory();
});

// ---------------------------------------------------------------
// Text layers & watermark
// ---------------------------------------------------------------
let editingLayerIndex = -1;
$('#btnAddText').addEventListener('click', () => {
  editingLayerIndex = -1;
  $('#textInput').value = '';
  $('#textModal').classList.add('show');
});
$$('[data-tstyle]').forEach(chip => chip.addEventListener('click', () => {
  $$('[data-tstyle]').forEach(c=>c.classList.remove('active')); chip.classList.add('active');
}));
$('#btnConfirmText').addEventListener('click', () => {
  const text = $('#textInput').value.trim();
  if (!text){ $('#textModal').classList.remove('show'); return; }
  const style = document.querySelector('[data-tstyle].active').dataset.tstyle;
  const layer = {
    text, font: $('#textFont').value, size: Number($('#textSize').value),
    color: $('#textColor').value, opacity: Number($('#textOpacity').value)/100,
    style, x: 0.5, y: 0.5
  };
  PS.textLayers.push(layer);
  $('#textModal').classList.remove('show');
  renderPreview();
  buildTextLayerControls();
  pushHistory();
});
function buildTextLayerControls(){
  const wrap = $('#textLayerControls');
  wrap.innerHTML = PS.textLayers.map((l, i) => `
    <div class="slider-row" style="display:flex; align-items:center; justify-content:space-between; gap:8px;">
      <span style="font-size:13px; flex:1; overflow:hidden; text-overflow:ellipsis; white-space:nowrap;">${l.text}</span>
      <button class="btn ghost" data-move="${i}" style="padding:6px 10px;">↕︎</button>
      <button class="btn ghost" data-del="${i}" style="padding:6px 10px;">✕</button>
    </div>`).join('');
  wrap.querySelectorAll('[data-del]').forEach(btn => btn.addEventListener('click', () => {
    PS.textLayers.splice(Number(btn.dataset.del), 1);
    renderPreview(); buildTextLayerControls(); pushHistory();
  }));
}
// drag text layers directly on canvas
let draggingText = -1;
mainCanvas.addEventListener('pointerdown', (e) => {
  if (!$('#panel-text').classList.contains('hidden') && PS.textLayers.length){
    const { x, y } = canvasCoordsFromEvent(e);
    const nx = x / PS.baseCanvas.width, ny = y / PS.baseCanvas.height;
    let best = -1, bestDist = 0.08;
    PS.textLayers.forEach((l,i) => { const d = Math.hypot(l.x-nx, l.y-ny); if (d < bestDist){ bestDist = d; best = i; } });
    draggingText = best;
  }
});
mainCanvas.addEventListener('pointermove', (e) => {
  if (draggingText >= 0){
    const { x, y } = canvasCoordsFromEvent(e);
    PS.textLayers[draggingText].x = Engine.clamp(x / PS.baseCanvas.width, 0, 1);
    PS.textLayers[draggingText].y = Engine.clamp(y / PS.baseCanvas.height, 0, 1);
    renderPreview();
  }
});
mainCanvas.addEventListener('pointerup', () => { if (draggingText >= 0){ draggingText = -1; pushHistory(); } });

$('#btnAddWatermark').addEventListener('click', () => $('#watermarkModal').classList.add('show'));
$('#btnWatermarkImage').addEventListener('click', () => $('#fileWatermark').click());
let watermarkImageEl = null;
$('#fileWatermark').addEventListener('change', async (e) => {
  const f = e.target.files[0]; if (!f) return;
  watermarkImageEl = await loadImageFile(f);
  toast('Logo loaded — tap Apply Watermark');
  e.target.value = '';
});
$('#btnConfirmWatermark').addEventListener('click', () => {
  const pos = $('#watermarkPos').value;
  const opacity = Number($('#watermarkOpacity').value)/100;
  const scale = Number($('#watermarkScale').value)/100;
  const ctx = PS.baseCanvas.getContext('2d');
  const w = PS.baseCanvas.width, h = PS.baseCanvas.height;
  ctx.save();
  ctx.globalAlpha = opacity;
  if (watermarkImageEl){
    const iw = w * scale, ih = iw * (watermarkImageEl.height/watermarkImageEl.width);
    const positions = wmPositions(w,h,iw,ih);
    if (pos === 'tile'){
      for (let y=0;y<h;y+=ih*2) for (let x=0;x<w;x+=iw*2) ctx.drawImage(watermarkImageEl, x, y, iw, ih);
    } else {
      const p = positions[pos];
      ctx.drawImage(watermarkImageEl, p.x, p.y, iw, ih);
    }
  } else {
    const text = $('#watermarkText').value || '© Aperture';
    const size = w * scale * 0.12;
    ctx.font = `700 ${size}px -apple-system, sans-serif`;
    ctx.fillStyle = '#ffffff';
    ctx.strokeStyle = 'rgba(0,0,0,.4)'; ctx.lineWidth = size*0.05;
    const metrics = ctx.measureText(text);
    if (pos === 'tile'){
      ctx.textAlign = 'center';
      for (let y = size*2; y < h; y += size*4){
        for (let x = metrics.width; x < w; x += metrics.width*2.2){
          ctx.save(); ctx.translate(x,y); ctx.rotate(-0.4);
          ctx.strokeText(text,0,0); ctx.fillText(text,0,0);
          ctx.restore();
        }
      }
    } else {
      const positions = wmPositions(w,h,metrics.width,size);
      const p = positions[pos];
      ctx.textAlign = 'left';
      ctx.strokeText(text, p.x, p.y + size);
      ctx.fillText(text, p.x, p.y + size);
    }
  }
  ctx.restore();
  $('#watermarkModal').classList.remove('show');
  renderPreview(); buildFilterThumbs(); pushHistory();
  toast('Watermark applied');
});
function wmPositions(w,h,iw,ih){
  const m = Math.min(w,h) * 0.04;
  return {
    br: { x: w-iw-m, y: h-ih-m }, bl: { x: m, y: h-ih-m },
    tr: { x: w-iw-m, y: m }, tl: { x: m, y: m },
    center: { x: (w-iw)/2, y: (h-ih)/2 }
  };
}

// ---------------------------------------------------------------
// Compare (before/after slider)
// ---------------------------------------------------------------
$('#btnCompare').addEventListener('click', () => {
  PS.compareMode = !PS.compareMode;
  $('#btnCompare').classList.toggle('accent', PS.compareMode);
  renderPreview();
});

// ---------------------------------------------------------------
// EXIF / Info panel
// ---------------------------------------------------------------
async function readExif(file){
  const table = $('#exifTable');
  table.innerHTML = '<tr><td colspan="2">Reading metadata…</td></tr>';
  try {
    if (typeof exifr === 'undefined') throw new Error('offline');
    const data = await exifr.parse(file, { gps: true });
    PS.exifData = data;
    if (!data){ table.innerHTML = '<tr><td colspan="2">No metadata found.</td></tr>'; return; }
    const rows = [];
    if (data.Make || data.Model) rows.push(['Camera', [data.Make, data.Model].filter(Boolean).join(' ')]);
    if (data.LensModel) rows.push(['Lens', data.LensModel]);
    if (data.FNumber) rows.push(['Aperture', 'f/' + data.FNumber]);
    if (data.ExposureTime) rows.push(['Shutter', data.ExposureTime < 1 ? `1/${Math.round(1/data.ExposureTime)}s` : data.ExposureTime + 's']);
    if (data.ISO) rows.push(['ISO', data.ISO]);
    if (data.FocalLength) rows.push(['Focal Length', data.FocalLength + 'mm']);
    if (data.DateTimeOriginal) rows.push(['Date Taken', new Date(data.DateTimeOriginal).toLocaleString()]);
    if (data.latitude) rows.push(['GPS Location', data.latitude.toFixed(5) + ', ' + data.longitude.toFixed(5)]);
    rows.push(['Dimensions', `${PS.origImage.naturalWidth} × ${PS.origImage.naturalHeight}`]);
    rows.push(['File size', (file.size/1024/1024).toFixed(2) + ' MB']);
    table.innerHTML = rows.length ? rows.map(([k,v]) => `<tr><td>${k}</td><td>${v}</td></tr>`).join('') : '<tr><td colspan="2">No metadata found.</td></tr>';
  } catch(e){
    table.innerHTML = `<tr><td colspan="2">${PS.origImage.naturalWidth} × ${PS.origImage.naturalHeight} · ${(file.size/1024/1024).toFixed(2)} MB</td></tr>`;
  }
}
$('#btnStripExif').addEventListener('click', () => { PS.stripExif = true; toast('Metadata will be stripped on export'); });

// ---------------------------------------------------------------
// Export photo
// ---------------------------------------------------------------
$('#btnExport').addEventListener('click', () => $('#exportModal').classList.add('show'));
$$('.modal-backdrop').forEach(m => m.addEventListener('click', (e) => { if (e.target === m) m.classList.remove('show'); }));

const SIZE_PRESETS = {
  'orig': null,
  'ig-post': [1080,1350], 'ig-story': [1080,1920], 'ig-square': [1080,1080], 'twitter': [1600,900]
};

function renderFinalCanvas(){
  const w = PS.baseCanvas.width, h = PS.baseCanvas.height;
  const out = document.createElement('canvas');
  out.width = w; out.height = h;
  const octx = out.getContext('2d');
  syncCurveLUTs();
  const preset = Engine.FILTER_PRESETS.find(p => p.id === PS.activeFilter);
  const merged = Object.assign({}, PS.adjust, preset ? preset.a : {});
  merged._curveRGB = PS.adjust._curveRGB; merged._curveR = PS.adjust._curveR; merged._curveG = PS.adjust._curveG; merged._curveB = PS.adjust._curveB;
  merged.colorMode = PS.adjust.colorMode; merged.duotone = PS.adjust.duotone;
  merged.split = (preset && preset.split) ? preset.split : PS.adjust.split;
  merged.gradientMap = PS.adjust.gradientMap; merged.lut3d = PS.lut3d; merged.lutStrength = PS.adjust.lutStrength;
  const srcData = PS.baseCanvas.getContext('2d').getImageData(0,0,w,h);
  const outData = Engine.applyPipeline(srcData, merged);
  octx.putImageData(outData, 0, 0);
  if (merged.clarity || merged.sharpen || merged.blur) Engine.applyClaritySharpen(octx, w, h, merged.clarity, merged.sharpen, merged.blur);
  for (const layer of PS.textLayers) drawTextLayer(octx, layer, w, h);
  return out;
}

async function doExportPhoto(){
  const format = $('#exportFormat').value;
  const quality = Number($('#exportQuality').value)/100;
  const sizeKey = $('#exportSize').value;
  let finalCanvas = renderFinalCanvas();

  const target = SIZE_PRESETS[sizeKey];
  if (target){
    const [tw, th] = target;
    const c = document.createElement('canvas'); c.width = tw; c.height = th;
    const ctx = c.getContext('2d');
    const scale = Math.max(tw/finalCanvas.width, th/finalCanvas.height);
    const dw = finalCanvas.width*scale, dh = finalCanvas.height*scale;
    ctx.drawImage(finalCanvas, (tw-dw)/2, (th-dh)/2, dw, dh);
    finalCanvas = c;
  }

  finalCanvas.toBlob(async (blob) => {
    const ext = format === 'image/png' ? 'png' : (format === 'image/webp' ? 'webp' : 'jpg');
    const filename = `aperture-edit-${Date.now()}.${ext}`;
    await shareOrDownload(blob, filename);
    finalCanvas.toBlob((thumbBlob) => {
      const reader = new FileReader();
      reader.onload = () => DB.addRecent(reader.result).then(renderRecent);
      reader.readAsDataURL(thumbBlob);
    }, 'image/jpeg', 0.5);
    $('#exportModal').classList.remove('show');
  }, format, quality);
}
$('#btnConfirmExport').addEventListener('click', doExportPhoto);

async function shareOrDownload(blob, filename){
  try {
    const file = new File([blob], filename, { type: blob.type });
    if (navigator.canShare && navigator.canShare({ files: [file] })){
      await navigator.share({ files: [file], title: 'Aperture Edit' });
      toast('Saved via Share sheet ✓');
      return;
    }
  } catch(e){ /* fall through to download */ }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = filename;
  document.body.appendChild(a); a.click(); document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 4000);
  toast('Downloaded ✓');
}

// ---------------------------------------------------------------
// Settings modal
// ---------------------------------------------------------------
$('#btnSettings').addEventListener('click', async () => {
  $('#settingsModal').classList.add('show');
  if (navigator.storage && navigator.storage.estimate){
    const est = await navigator.storage.estimate();
    $('#storageUsed').textContent = ((est.usage||0)/1024/1024).toFixed(1) + ' MB';
  }
});
$('#btnClearHistory').addEventListener('click', async () => { await DB.clearAll(); renderRecent(); toast('Cleared'); });
$('#btnInstallHelp').addEventListener('click', () => {
  $('#settingsModal').classList.remove('show');
  toast('Tap the Share icon in Safari, then "Add to Home Screen"');
});

// ---------------------------------------------------------------
// Service worker registration
// ---------------------------------------------------------------
if ('serviceWorker' in navigator){
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  });
}

// init default panels once DOM ready
buildAdjustSliders();
buildColorControls();
buildEffectSliders();

// expose for video/collage/batch modules
window.Aperture = { $, $$, toast, showView, loadImageFile, hexToRgb, rgbToHex, shareOrDownload, PS };

})();
