/* ===================================================================
   Aperture — Video / Collage / Batch UI wiring
=================================================================== */
(() => {
'use strict';
const { $, $$, toast, showView, loadImageFile, shareOrDownload } = window.Aperture;

// =================================================================
// VIDEO
// =================================================================
const videoPreview = $('#videoPreview');
const videoCanvas = $('#videoCanvas');
VideoEngine.init(videoPreview, videoCanvas);

let videoTextLayers = [];

$('#fileVideo').addEventListener('change', async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  showView('view-video');
  $('#videoLoading').classList.add('show');
  try {
    const info = await VideoEngine.loadFile(f);
    $('#trimStart').max = info.duration; $('#trimEnd').max = info.duration;
    $('#trimStart').value = 0; $('#trimEnd').value = info.duration;
    $('#trimStartVal').textContent = '0.0s';
    $('#trimEndVal').textContent = info.duration.toFixed(1) + 's';
    VideoEngine.setTrim(0, info.duration);
    buildVideoFilterThumbs();
  } catch(err){ console.error(err); toast('Could not load video'); }
  finally { $('#videoLoading').classList.remove('show'); }
  e.target.value = '';
});

$('#btnVideoBack').addEventListener('click', () => videoPreview.pause());

$$('.tool-tabs [data-vpanel]').forEach(tab => {
  tab.addEventListener('click', () => {
    tab.parentElement.querySelectorAll('.tool-tab').forEach(t=>t.classList.remove('active'));
    tab.classList.add('active');
    document.querySelectorAll('#view-video .tool-panel').forEach(p=>p.classList.add('hidden'));
    $('#' + tab.dataset.vpanel).classList.remove('hidden');
  });
});

$('#trimStart').addEventListener('input', (e) => {
  const s = Number(e.target.value), en = Number($('#trimEnd').value);
  $('#trimStartVal').textContent = s.toFixed(1) + 's';
  VideoEngine.setTrim(Math.min(s, en-0.1), en);
});
$('#trimEnd').addEventListener('input', (e) => {
  const en = Number(e.target.value), s = Number($('#trimStart').value);
  $('#trimEndVal').textContent = en.toFixed(1) + 's';
  VideoEngine.setTrim(s, Math.max(en, s+0.1));
});
$('#btnPlayPreview').addEventListener('click', () => VideoEngine.playTrimmedPreview());

function buildVideoFilterThumbs(){
  const scroll = $('#videoFilterScroll');
  scroll.innerHTML = '';
  Engine.FILTER_PRESETS.slice(0, 14).forEach(preset => {
    const div = document.createElement('div');
    div.className = 'filter-thumb' + (preset.id === 'none' ? ' active' : '');
    div.innerHTML = `<div class="fimg" style="display:flex;align-items:center;justify-content:center;font-size:22px;">🎞️</div><div class="fname">${preset.name}</div>`;
    div.addEventListener('click', () => {
      $$('#videoFilterScroll .filter-thumb').forEach(x=>x.classList.remove('active'));
      div.classList.add('active');
      VideoEngine.setFilter(preset.id);
      VideoEngine.drawFrame();
    });
    scroll.appendChild(div);
  });
}

$$('[data-speed]').forEach(chip => chip.addEventListener('click', () => {
  $$('[data-speed]').forEach(c=>c.classList.remove('active')); chip.classList.add('active');
  VideoEngine.setSpeed(Number(chip.dataset.speed));
  videoPreview.playbackRate = Number(chip.dataset.speed);
}));

$('#btnVideoAddText').addEventListener('click', () => {
  const text = prompt('Overlay text:', 'Aperture');
  if (!text) return;
  videoTextLayers.push({ text, x: 0.5, y: 0.85, size: 42, color: '#ffffff', font: 'sans-serif', opacity: 1 });
  VideoEngine.setTextOverlays(videoTextLayers);
  buildVideoTextControls();
  VideoEngine.drawFrame();
});
function buildVideoTextControls(){
  $('#videoTextControls').innerHTML = videoTextLayers.map((l,i) => `<div class="slider-row" style="display:flex;justify-content:space-between;align-items:center;"><span style="font-size:13px;">${l.text}</span><button class="btn ghost" data-vdel="${i}">✕</button></div>`).join('');
  document.querySelectorAll('[data-vdel]').forEach(b => b.addEventListener('click', () => {
    videoTextLayers.splice(Number(b.dataset.vdel),1); VideoEngine.setTextOverlays(videoTextLayers); buildVideoTextControls(); VideoEngine.drawFrame();
  }));
}

$('#volSlider').addEventListener('input', (e) => {
  $('#volVal').textContent = e.target.value + '%';
  videoPreview.volume = Number(e.target.value)/100;
});
$('#btnAddMusic').addEventListener('click', () => $('#fileMusic').click());
$('#fileMusic').addEventListener('change', (e) => {
  if (e.target.files[0]) toast('Music selected — mixed in on export (Safari support may vary)');
  e.target.value='';
});

let selectedVFormat = 'webm';
$$('[data-vformat]').forEach(c => c.addEventListener('click', () => { $$('[data-vformat]').forEach(x=>x.classList.remove('active')); c.classList.add('active'); selectedVFormat = c.dataset.vformat; }));
$$('[data-vratio]').forEach(c => c.addEventListener('click', () => { $$('[data-vratio]').forEach(x=>x.classList.remove('active')); c.classList.add('active'); VideoEngine.setOutputRatio(c.dataset.vratio); }));

$('#btnVideoExport').addEventListener('click', async () => {
  $('#videoLoading').classList.add('show');
  $('#videoLoadingText').textContent = 'Rendering 0%…';
  try {
    let blob;
    if (selectedVFormat === 'gif'){
      blob = await VideoEngine.exportGif((p) => { $('#videoLoadingText').textContent = `Rendering ${Math.round(p*100)}%…`; });
      await shareOrDownload(blob, `aperture-${Date.now()}.gif`);
    } else {
      blob = await VideoEngine.exportWebm((p) => { $('#videoLoadingText').textContent = `Rendering ${Math.round(p*100)}%…`; });
      await shareOrDownload(blob, `aperture-${Date.now()}.webm`);
    }
  } catch(e){ console.error(e); toast('Export failed: ' + e.message); }
  finally { $('#videoLoading').classList.remove('show'); }
});

// =================================================================
// COLLAGE
// =================================================================
const collageCanvas = $('#collageCanvas');
const collageCtx = collageCanvas.getContext('2d');
let collageImages = [];
let collageLayout = '2v';
let collageGap = 8;

$('#btnCollagePick').addEventListener('click', () => $('#fileCollage').click());
$('#fileCollage').addEventListener('change', async (e) => {
  const files = Array.from(e.target.files).slice(0, 6);
  collageImages = await Promise.all(files.map(loadImageFile));
  renderCollage();
  e.target.value = '';
});
$$('#collageLayouts .chip').forEach(chip => chip.addEventListener('click', () => {
  $$('#collageLayouts .chip').forEach(c=>c.classList.remove('active')); chip.classList.add('active');
  collageLayout = chip.dataset.layout; renderCollage();
}));
$('#collageGap').addEventListener('input', (e) => { collageGap = Number(e.target.value); renderCollage(); });

const LAYOUTS = {
  '2v': [[0,0,0.5,1],[0.5,0,0.5,1]],
  '2h': [[0,0,1,0.5],[0,0.5,1,0.5]],
  '3a': [[0,0,0.6,1],[0.6,0,0.4,0.5],[0.6,0.5,0.4,0.5]],
  '4g': [[0,0,0.5,0.5],[0.5,0,0.5,0.5],[0,0.5,0.5,0.5],[0.5,0.5,0.5,0.5]],
  '5g': [[0,0,0.6,0.6],[0.6,0,0.4,0.3],[0.6,0.3,0.4,0.3],[0,0.6,0.33,0.4],[0.33,0.6,0.67,0.4]],
  '6g': [[0,0,0.333,0.5],[0.333,0,0.334,0.5],[0.667,0,0.333,0.5],[0,0.5,0.333,0.5],[0.333,0.5,0.334,0.5],[0.667,0.5,0.333,0.5]]
};
function renderCollage(){
  const size = 1080;
  collageCanvas.width = size; collageCanvas.height = size;
  collageCtx.fillStyle = '#0b0b0f'; collageCtx.fillRect(0,0,size,size);
  const cells = LAYOUTS[collageLayout];
  const gapPx = collageGap;
  cells.forEach((cell, i) => {
    const [cx,cy,cw,ch] = cell;
    const x = cx*size + gapPx/2, y = cy*size + gapPx/2, w = cw*size - gapPx, h = ch*size - gapPx;
    if (collageImages[i]){
      const img = collageImages[i];
      const scale = Math.max(w/img.width, h/img.height);
      const dw = img.width*scale, dh = img.height*scale;
      collageCtx.save();
      collageCtx.beginPath(); collageCtx.rect(x,y,w,h); collageCtx.clip();
      collageCtx.drawImage(img, x+(w-dw)/2, y+(h-dh)/2, dw, dh);
      collageCtx.restore();
    } else {
      collageCtx.fillStyle = 'rgba(255,255,255,.06)';
      collageCtx.fillRect(x,y,w,h);
      collageCtx.fillStyle = 'rgba(255,255,255,.3)';
      collageCtx.font = '48px sans-serif'; collageCtx.textAlign='center'; collageCtx.textBaseline='middle';
      collageCtx.fillText('+', x+w/2, y+h/2);
    }
  });
}
renderCollage();
$('#btnCollageExport').addEventListener('click', () => {
  collageCanvas.toBlob((blob) => shareOrDownload(blob, `aperture-collage-${Date.now()}.jpg`), 'image/jpeg', 0.92);
});

// =================================================================
// BATCH
// =================================================================
let batchFiles = [];
let batchImages = [];
let batchSelected = new Set();
let batchFilter = 'none';
let batchAdjustState = JSON.parse(JSON.stringify(Engine.DEFAULT_ADJUST));

$('#btnBatchPick').addEventListener('click', () => $('#fileBatch').click());
$('#fileBatch').addEventListener('change', async (e) => {
  batchFiles = Array.from(e.target.files);
  batchImages = await Promise.all(batchFiles.map(loadImageFile));
  batchSelected = new Set(batchImages.map((_,i)=>i));
  renderBatchGrid();
  buildBatchFilterThumbs();
  buildBatchAdjust();
  e.target.value = '';
});
function renderBatchGrid(){
  const grid = $('#batchGrid');
  grid.innerHTML = batchImages.map((img,i) => `<div class="pick-item ${batchSelected.has(i)?'sel':''}" data-i="${i}"><img src="${img.src}"><div class="pick-check">✓</div></div>`).join('');
  grid.querySelectorAll('.pick-item').forEach(el => el.addEventListener('click', () => {
    const i = Number(el.dataset.i);
    if (batchSelected.has(i)) batchSelected.delete(i); else batchSelected.add(i);
    el.classList.toggle('sel');
  }));
}
function buildBatchFilterThumbs(){
  const scroll = $('#batchFilterScroll');
  scroll.innerHTML = '';
  Engine.FILTER_PRESETS.forEach(preset => {
    const div = document.createElement('div');
    div.className = 'filter-thumb' + (preset.id===batchFilter?' active':'');
    div.innerHTML = `<div class="fimg" style="display:flex;align-items:center;justify-content:center;font-size:11px;">${preset.name}</div>`;
    div.addEventListener('click', () => { batchFilter = preset.id; $$('#batchFilterScroll .filter-thumb').forEach(x=>x.classList.remove('active')); div.classList.add('active'); });
    scroll.appendChild(div);
  });
}
function buildBatchAdjust(){
  const wrap = $('#batchAdjust');
  wrap.innerHTML = '';
  [['exposure','Exposure',-100,100],['contrast','Contrast',-100,100],['saturation','Saturation',-100,100],['vignette','Vignette',0,100]].forEach(([key,label,min,max]) => {
    const row = document.createElement('div');
    row.className = 'slider-row';
    row.innerHTML = `<div class="lbl"><span>${label}</span><span class="val" id="bval_${key}">${batchAdjustState[key]}</span></div><input type="range" id="brng_${key}" min="${min}" max="${max}" value="${batchAdjustState[key]}">`;
    wrap.appendChild(row);
    row.querySelector('input').addEventListener('input', (e) => { batchAdjustState[key] = Number(e.target.value); $('#bval_'+key).textContent = e.target.value; });
  });
}

$('#btnBatchExport').addEventListener('click', async () => {
  const indices = Array.from(batchSelected);
  if (!indices.length){ toast('Select at least one photo'); return; }
  toast('Processing ' + indices.length + ' photos…');
  const zip = new JSZip();
  const preset = Engine.FILTER_PRESETS.find(p => p.id === batchFilter);
  for (const i of indices){
    const img = batchImages[i];
    const c = document.createElement('canvas');
    const scale = Math.min(1, 2000/Math.max(img.width,img.height));
    c.width = img.width*scale; c.height = img.height*scale;
    const ctx = c.getContext('2d');
    ctx.drawImage(img,0,0,c.width,c.height);
    const data = ctx.getImageData(0,0,c.width,c.height);
    const merged = Object.assign({}, batchAdjustState, preset ? preset.a : {});
    merged.split = preset ? preset.split : null;
    const out = Engine.applyPipeline(data, merged);
    ctx.putImageData(out,0,0);
    const blob = await new Promise(res => c.toBlob(res, 'image/jpeg', 0.92));
    zip.file(`aperture-batch-${i+1}.jpg`, blob);
  }
  const zipBlob = await zip.generateAsync({ type: 'blob' });
  await shareOrDownload(zipBlob, `aperture-batch-${Date.now()}.zip`);
});

})();
