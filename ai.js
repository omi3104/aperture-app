/* ===================================================================
   Aperture — On-device AI: background segmentation, portrait blur,
   auto-enhance. Uses TensorFlow.js + MediaPipe Selfie Segmentation,
   loaded from CDN and cached offline by the service worker after
   first successful load.
=================================================================== */

const AiEngine = (() => {
  let segmenter = null;
  let loading = null;

  async function ensureSegmenter(){
    if (segmenter) return segmenter;
    if (loading) return loading;
    loading = (async () => {
      if (typeof bodySegmentation === 'undefined' || typeof tf === 'undefined'){
        throw new Error('AI module unavailable (offline & not yet cached). Connect once online to enable AI tools.');
      }
      await tf.ready();
      const model = bodySegmentation.SupportedModels.MediaPipeSelfieSegmentation;
      segmenter = await bodySegmentation.createSegmenter(model, {
        runtime: 'mediapipe',
        solutionPath: 'https://cdn.jsdelivr.net/npm/@mediapipe/selfie_segmentation@0.1',
        modelType: 'general'
      });
      return segmenter;
    })();
    return loading;
  }

  // Returns a same-size canvas with an alpha mask (0-255) of the foreground/person.
  async function getMask(sourceCanvas){
    const seg = await ensureSegmenter();
    const people = await seg.segmentPeople(sourceCanvas, { multiSegmentation: false, segmentBodyParts: false });
    if (!people || !people.length) return null;
    const maskImg = await people[0].mask.toImageData();
    return maskImg; // ImageData, r=g=b, alpha carries confidence typically; we use luminance
  }

  async function removeBackground(sourceCanvas, fillMode, fillColor){
    const w = sourceCanvas.width, h = sourceCanvas.height;
    const maskData = await getMask(sourceCanvas);
    if (!maskData) throw new Error('No subject detected.');

    const srcCtx = sourceCanvas.getContext('2d');
    const srcData = srcCtx.getImageData(0,0,w,h);

    const maskCanvas = document.createElement('canvas');
    maskCanvas.width = maskData.width; maskCanvas.height = maskData.height;
    maskCanvas.getContext('2d').putImageData(maskData, 0, 0);
    const scaled = document.createElement('canvas');
    scaled.width = w; scaled.height = h;
    const sctx = scaled.getContext('2d');
    sctx.drawImage(maskCanvas, 0, 0, w, h);
    const scaledMask = sctx.getImageData(0,0,w,h).data;

    const out = new Uint8ClampedArray(srcData.data);

    let bgCanvas = null, bgData = null;
    if (fillMode === 'blur'){
      bgCanvas = document.createElement('canvas');
      bgCanvas.width = w; bgCanvas.height = h;
      const bctx = bgCanvas.getContext('2d');
      bctx.filter = 'blur(24px)';
      bctx.drawImage(sourceCanvas, 0, 0);
      bgData = bctx.getImageData(0,0,w,h).data;
    }
    let fr=255,fg=255,fb=255;
    if (fillMode === 'black'){ fr=fg=fb=0; }
    else if (fillMode === 'color' && fillColor){
      fr = fillColor[0]; fg = fillColor[1]; fb = fillColor[2];
    }

    for (let i = 0; i < out.length; i += 4){
      const alpha = scaledMask[i]; // 0..255 person confidence
      if (fillMode === 'transparent'){
        out[i+3] = alpha;
      } else if (fillMode === 'blur' && bgData){
        const t = alpha/255;
        out[i]   = out[i]*t   + bgData[i]*(1-t);
        out[i+1] = out[i+1]*t + bgData[i+1]*(1-t);
        out[i+2] = out[i+2]*t + bgData[i+2]*(1-t);
        out[i+3] = 255;
      } else {
        const t = alpha/255;
        out[i]   = out[i]*t   + fr*(1-t);
        out[i+1] = out[i+1]*t + fg*(1-t);
        out[i+2] = out[i+2]*t + fb*(1-t);
        out[i+3] = 255;
      }
    }
    return new ImageData(out, w, h);
  }

  async function portraitBlur(sourceCanvas, strengthPx){
    const w = sourceCanvas.width, h = sourceCanvas.height;
    const maskData = await getMask(sourceCanvas);
    if (!maskData) throw new Error('No subject detected.');

    const maskCanvas = document.createElement('canvas');
    maskCanvas.width = maskData.width; maskCanvas.height = maskData.height;
    maskCanvas.getContext('2d').putImageData(maskData, 0, 0);
    const scaled = document.createElement('canvas');
    scaled.width = w; scaled.height = h;
    const sctx = scaled.getContext('2d');
    sctx.drawImage(maskCanvas, 0, 0, w, h);
    const scaledMask = sctx.getImageData(0,0,w,h).data;

    const blurCanvas = document.createElement('canvas');
    blurCanvas.width = w; blurCanvas.height = h;
    const bctx = blurCanvas.getContext('2d');
    bctx.filter = `blur(${strengthPx}px)`;
    bctx.drawImage(sourceCanvas, 0, 0);
    const blurData = bctx.getImageData(0,0,w,h).data;

    const srcCtx = sourceCanvas.getContext('2d');
    const srcData = srcCtx.getImageData(0,0,w,h);
    const out = new Uint8ClampedArray(srcData.data);

    for (let i = 0; i < out.length; i += 4){
      const t = scaledMask[i]/255; // person = sharp (t~1), background = blurred
      out[i]   = out[i]*t   + blurData[i]*(1-t);
      out[i+1] = out[i+1]*t + blurData[i+1]*(1-t);
      out[i+2] = out[i+2]*t + blurData[i+2]*(1-t);
    }
    return new ImageData(out, w, h);
  }

  // Simple, fast auto-enhance: per-channel histogram stretch + mild saturation/clarity boost.
  function autoEnhance(imageData){
    const data = imageData.data;
    const w = imageData.width, h = imageData.height;
    const histR = new Array(256).fill(0), histG = new Array(256).fill(0), histB = new Array(256).fill(0);
    for (let i = 0; i < data.length; i += 4){
      histR[data[i]]++; histG[data[i+1]]++; histB[data[i+2]]++;
    }
    const total = w*h;
    function findBounds(hist){
      const clip = total * 0.006;
      let lo = 0, hi = 255, acc = 0;
      for (let i=0;i<256;i++){ acc += hist[i]; if (acc > clip){ lo = i; break; } }
      acc = 0;
      for (let i=255;i>=0;i--){ acc += hist[i]; if (acc > clip){ hi = i; break; } }
      if (hi <= lo) { lo = 0; hi = 255; }
      return [lo, hi];
    }
    const [rl,rh] = findBounds(histR), [gl,gh] = findBounds(histG), [bl,bh] = findBounds(histB);
    function mkLut(lo,hi){
      const lut = new Uint8ClampedArray(256);
      for (let i=0;i<256;i++) lut[i] = Engine.clamp(Math.round((i-lo)/((hi-lo)||1)*255), 0, 255);
      return lut;
    }
    const rLut = mkLut(rl,rh), gLut = mkLut(gl,gh), bLut = mkLut(bl,bh);
    const out = new Uint8ClampedArray(data);
    for (let i=0;i<out.length;i+=4){
      out[i] = rLut[out[i]]; out[i+1] = gLut[out[i+1]]; out[i+2] = bLut[out[i+2]];
    }
    return new ImageData(out, w, h);
  }

  return { ensureSegmenter, getMask, removeBackground, portraitBlur, autoEnhance };
})();
