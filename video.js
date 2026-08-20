/* ===================================================================
   Aperture — Video Engine: trim, speed, filters, text overlay, export
   (WebM / GIF). Runs entirely on-device via canvas + MediaRecorder.
=================================================================== */

const VideoEngine = (() => {
  let videoEl, canvasEl, ctx;
  let file = null, objectUrl = null;
  let trimStart = 0, trimEnd = 0, duration = 0;
  let speed = 1;
  let activeFilterId = 'none';
  let textOverlays = []; // {text, x, y, size, color, font}
  let outputRatio = 'orig';
  let recording = false;

  function init(videoElement, canvasElement){
    videoEl = videoElement; canvasEl = canvasElement;
    ctx = canvasEl.getContext('2d');
  }

  function loadFile(f){
    file = f;
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = URL.createObjectURL(f);
    videoEl.src = objectUrl;
    return new Promise((resolve) => {
      videoEl.onloadedmetadata = () => {
        duration = videoEl.duration;
        trimStart = 0; trimEnd = duration;
        resolve({ duration, width: videoEl.videoWidth, height: videoEl.videoHeight });
      };
    });
  }

  function setTrim(s, e){ trimStart = s; trimEnd = e; }
  function setSpeed(s){ speed = s; }
  function setFilter(id){ activeFilterId = id; }
  function setOutputRatio(r){ outputRatio = r; }
  function setTextOverlays(arr){ textOverlays = arr; }

  function cssFilterFor(id){
    const preset = Engine.FILTER_PRESETS.find(p => p.id === id);
    if (!preset) return 'none';
    const a = preset.a || {};
    const parts = [];
    parts.push(`brightness(${1 + (a.brightness||0)/255})`);
    parts.push(`contrast(${1 + (a.contrast||0)/100})`);
    parts.push(`saturate(${1 + ((a.saturation||0)+(a.vibrance||0)*0.6)/100})`);
    if (a.temperature) parts.push(`sepia(${Math.min(Math.abs(a.temperature)/100,0.4)})`);
    if (a.blur) parts.push(`blur(${a.blur}px)`);
    return parts.join(' ');
  }

  function computeOutputSize(srcW, srcH){
    if (outputRatio === 'orig') return { w: srcW, h: srcH };
    const map = { '9:16': 9/16, '1:1': 1, '16:9': 16/9 };
    const targetRatio = map[outputRatio] || (srcW/srcH);
    let w = srcW, h = srcH;
    const curRatio = srcW / srcH;
    if (curRatio > targetRatio){ w = Math.round(srcH * targetRatio); h = srcH; }
    else { h = Math.round(srcW / targetRatio); w = srcW; }
    return { w, h };
  }

  function drawFrame(){
    const srcW = videoEl.videoWidth, srcH = videoEl.videoHeight;
    const { w, h } = computeOutputSize(srcW, srcH);
    canvasEl.width = w; canvasEl.height = h;
    ctx.filter = cssFilterFor(activeFilterId);
    const sx = (srcW - w) / 2, sy = (srcH - h) / 2;
    ctx.drawImage(videoEl, sx, sy, w, h, 0, 0, w, h);
    ctx.filter = 'none';
    for (const layer of textOverlays){
      ctx.save();
      ctx.font = `${layer.size}px ${layer.font || 'sans-serif'}`;
      ctx.fillStyle = layer.color || '#fff';
      ctx.globalAlpha = layer.opacity != null ? layer.opacity : 1;
      ctx.textAlign = 'center';
      ctx.shadowColor = 'rgba(0,0,0,.5)'; ctx.shadowBlur = 6;
      ctx.fillText(layer.text, w * layer.x, h * layer.y);
      ctx.restore();
    }
  }

  async function playTrimmedPreview(){
    videoEl.currentTime = trimStart;
    videoEl.playbackRate = speed;
    await videoEl.play();
    return new Promise((resolve) => {
      function tick(){
        if (videoEl.currentTime >= trimEnd || videoEl.paused){
          videoEl.pause();
          resolve();
          return;
        }
        requestAnimationFrame(tick);
      }
      tick();
    });
  }

  async function exportWebm(onProgress){
    recording = true;
    videoEl.currentTime = trimStart;
    await new Promise(r => { videoEl.onseeked = r; });
    videoEl.playbackRate = speed;

    drawFrame();
    const canvasStream = canvasEl.captureStream(30);
    let audioTrack = null;
    try {
      const vs = videoEl.captureStream ? videoEl.captureStream() : (videoEl.mozCaptureStream ? videoEl.mozCaptureStream() : null);
      if (vs) { const at = vs.getAudioTracks(); if (at.length) audioTrack = at[0]; }
    } catch(e){ /* audio capture not supported in this browser */ }

    const combined = new MediaStream([...canvasStream.getVideoTracks(), ...(audioTrack ? [audioTrack] : [])]);
    const mimeCandidates = ['video/webm;codecs=vp9,opus','video/webm;codecs=vp8,opus','video/webm'];
    const mime = mimeCandidates.find(m => MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(m)) || 'video/webm';
    const recorder = new MediaRecorder(combined, { mimeType: mime, videoBitsPerSecond: 6_000_000 });
    const chunks = [];
    recorder.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };

    const donePromise = new Promise((resolve) => { recorder.onstop = resolve; });
    recorder.start();
    await videoEl.play();

    return new Promise((resolve, reject) => {
      function tick(){
        if (!recording) return;
        drawFrame();
        const pct = Math.min(1, (videoEl.currentTime - trimStart) / (trimEnd - trimStart));
        if (onProgress) onProgress(pct);
        if (videoEl.currentTime >= trimEnd || videoEl.ended){
          videoEl.pause();
          recorder.stop();
          recording = false;
          donePromise.then(() => {
            const blob = new Blob(chunks, { type: 'video/webm' });
            resolve(blob);
          });
          return;
        }
        requestAnimationFrame(tick);
      }
      tick();
    });
  }

  async function exportGif(onProgress, fps = 10, maxWidth = 480){
    videoEl.currentTime = trimStart;
    await new Promise(r => { videoEl.onseeked = r; });
    const srcW = videoEl.videoWidth, srcH = videoEl.videoHeight;
    let { w, h } = computeOutputSize(srcW, srcH);
    if (w > maxWidth){ h = Math.round(h * (maxWidth / w)); w = maxWidth; }

    const gif = new GIF({
      workers: 2, quality: 12, width: w, height: h,
      workerScript: 'https://cdn.jsdelivr.net/npm/gif.js.optimized@1.0.1/dist/gif.worker.js'
    });

    const gifCanvas = document.createElement('canvas');
    gifCanvas.width = w; gifCanvas.height = h;
    const gctx = gifCanvas.getContext('2d');
    const frameDelay = 1000 / fps;
    const totalFrames = Math.max(1, Math.round((trimEnd - trimStart) * fps));

    for (let f = 0; f < totalFrames; f++){
      const t = trimStart + f / fps;
      videoEl.currentTime = Math.min(t, trimEnd - 0.001);
      await new Promise(r => { videoEl.onseeked = r; });
      gctx.filter = cssFilterFor(activeFilterId);
      gctx.drawImage(videoEl, 0, 0, w, h);
      gctx.filter = 'none';
      for (const layer of textOverlays){
        gctx.save();
        gctx.font = `${layer.size * (w/srcW)}px ${layer.font || 'sans-serif'}`;
        gctx.fillStyle = layer.color || '#fff';
        gctx.textAlign = 'center';
        gctx.fillText(layer.text, w * layer.x, h * layer.y);
        gctx.restore();
      }
      gif.addFrame(gctx, { copy: true, delay: frameDelay });
      if (onProgress) onProgress(f / totalFrames * 0.6);
    }

    return new Promise((resolve) => {
      gif.on('progress', (p) => { if (onProgress) onProgress(0.6 + p * 0.4); });
      gif.on('finished', (blob) => resolve(blob));
      gif.render();
    });
  }

  function stopExport(){ recording = false; }

  function getDuration(){ return duration; }
  function getTrim(){ return { trimStart, trimEnd }; }

  return {
    init, loadFile, setTrim, setSpeed, setFilter, setOutputRatio, setTextOverlays,
    playTrimmedPreview, exportWebm, exportGif, stopExport, drawFrame, getDuration, getTrim
  };
})();
