/* ===================================================================
   Aperture — Core Photo Editing Engine
   Pure canvas/ImageData pixel pipeline. No uploads, everything local.
=================================================================== */

const Engine = (() => {

  const DEFAULT_ADJUST = {
    exposure: 0, contrast: 0, brightness: 0,
    blackPoint: 0, whitePoint: 255,
    highlights: 0, shadows: 0,
    saturation: 0, vibrance: 0,
    temperature: 0, tint: 0,
    hue: 0,
    clarity: 0, sharpen: 0, blur: 0,
    vignette: 0, grain: 0,
    fade: 0
  };

  const FILTER_PRESETS = [
    { id: 'none', name: 'Original', a: {} },
    { id: 'signature', name: 'Signature', a: { contrast: 8, saturation: 10, temperature: 4, vignette: 8, clarity: 10 } },
    { id: 'mono', name: 'Noir', a: { saturation: -100, contrast: 18, blackPoint: 8, grain: 10 } },
    { id: 'chrome', name: 'Chrome', a: { contrast: 20, saturation: -8, whitePoint: 245, blackPoint: 6 } },
    { id: 'fade', name: 'Faded', a: { fade: 30, contrast: -10, saturation: -15, blackPoint: 18 } },
    { id: 'vivid', name: 'Vivid', a: { saturation: 28, vibrance: 20, contrast: 10, clarity: 14 } },
    { id: 'warm', name: 'Golden Hour', a: { temperature: 22, tint: -4, saturation: 8, highlights: -6 } },
    { id: 'cool', name: 'Arctic', a: { temperature: -22, tint: 4, saturation: -4, contrast: 6 } },
    { id: 'film400', name: 'Film 400', a: { grain: 22, contrast: 10, saturation: -6, fade: 12, vignette: 10 } },
    { id: 'polaroid', name: 'Polaroid', a: { fade: 20, temperature: 10, saturation: -10, vignette: 14, whitePoint: 240 } },
    { id: 'noir2', name: 'Midnight', a: { saturation: -100, contrast: 30, blackPoint: 20, vignette: 24 } },
    { id: 'cinema', name: 'Cinematic', a: { contrast: 16, saturation: -6, temperature: -6, tint: 3, vignette: 16, clarity: 8 }, split:{shH:200,shS:14,shL:210,hlH:40,hlS:10,hlL:60,balance:0} },
    { id: 'pastel', name: 'Pastel', a: { saturation: -18, fade: 24, whitePoint: 250, contrast: -6 } },
    { id: 'hdr', name: 'Bold HDR', a: { clarity: 40, contrast: 22, saturation: 16, shadows: 18, highlights: -18 } },
    { id: 'matte', name: 'Matte', a: { blackPoint: 26, whitePoint: 245, contrast: -8, saturation: -6 } },
    { id: 'teal', name: 'Teal & Orange', a: { contrast: 12, clarity: 10 }, split:{shH:190,shS:26,shL:160,hlH:30,hlS:22,hlL:170,balance:0} },
    { id: 'ig1977', name: 'Retro 77', a: { temperature: 18, saturation: 10, fade: 18, vignette: 10 } },
    { id: 'clarendon', name: 'Clarendon', a: { contrast: 18, saturation: 20, temperature: -4, highlights: -10 } },
    { id: 'gingham', name: 'Gingham', a: { fade: 24, saturation: -12, temperature: 6 } },
    { id: 'moon', name: 'Moon', a: { saturation: -100, contrast: 8, whitePoint: 248, blackPoint: 4 } },
    { id: 'crimson', name: 'Crimson', a: { contrast: 14, saturation: -4 }, split:{shH:350,shS:20,shL:120,hlH:10,hlS:14,hlL:200,balance:0} },
    { id: 'emerald', name: 'Emerald', a: { contrast: 10, saturation: 6 }, split:{shH:160,shS:22,shL:140,hlH:90,hlS:10,hlL:200,balance:0} },
    { id: 'dream', name: 'Dreamy', a: { clarity: -20, fade: 16, highlights: -14, vignette: 6, blur: 2 } },
    { id: 'sepia', name: 'Sepia', a: { saturation: -100 }, split:{shH:35,shS:35,shL:90,hlH:40,hlS:22,hlL:200,balance:10} }
  ];

  function clamp(v, lo, hi){ return v < lo ? lo : (v > hi ? hi : v); }

  // ---------- Curve spline (Catmull-Rom sampled to 256 LUT) ----------
  function curveToLUT(points){
    // points: sorted array of {x:0-255, y:0-255}, must include endpoints
    const pts = [...points].sort((a,b)=>a.x-b.x);
    if (pts[0].x !== 0) pts.unshift({x:0, y:0});
    if (pts[pts.length-1].x !== 255) pts.push({x:255, y:255});
    const lut = new Uint8ClampedArray(256);
    for (let x = 0; x <= 255; x++){
      // find segment
      let i = 0;
      while (i < pts.length - 2 && pts[i+1].x < x) i++;
      const p0 = pts[Math.max(0, i-1)], p1 = pts[i], p2 = pts[Math.min(pts.length-1, i+1)], p3 = pts[Math.min(pts.length-1, i+2)];
      const span = (p2.x - p1.x) || 1;
      const t = clamp((x - p1.x) / span, 0, 1);
      // catmull-rom
      const t2 = t*t, t3 = t2*t;
      const y = 0.5 * ((2*p1.y) + (-p0.y + p2.y) * t +
                (2*p0.y - 5*p1.y + 4*p2.y - p3.y) * t2 +
                (-p0.y + 3*p1.y - 3*p2.y + p3.y) * t3);
      lut[x] = clamp(Math.round(y), 0, 255);
    }
    return lut;
  }

  // ---------- Build per-channel tonal LUTs from adjustments ----------
  function buildToneLUTs(a){
    const exposureMul = Math.pow(2, (a.exposure || 0) / 50);
    const contrastAmt = (a.contrast || 0) / 100;
    const brightness = (a.brightness || 0) * 1.2;
    const bp = clamp(a.blackPoint || 0, 0, 254);
    const wp = clamp(a.whitePoint == null ? 255 : a.whitePoint, bp + 1, 255);
    const highlights = (a.highlights || 0) / 100;
    const shadows = (a.shadows || 0) / 100;
    const fade = (a.fade || 0) / 100;
    const temp = (a.temperature || 0);
    const tint = (a.tint || 0);

    const curveR = a._curveR || null, curveG = a._curveG || null, curveB = a._curveB || null, curveRGB = a._curveRGB || null;

    const rLut = new Uint8ClampedArray(256);
    const gLut = new Uint8ClampedArray(256);
    const bLut = new Uint8ClampedArray(256);

    for (let i = 0; i < 256; i++){
      let v = i;
      // levels (black/white point)
      v = (v - bp) / (wp - bp) * 255;
      v = clamp(v, 0, 255);
      // exposure
      v = v * exposureMul;
      // brightness
      v = v + brightness;
      // contrast (around midpoint)
      v = (v - 127.5) * (1 + contrastAmt) + 127.5;
      // shadows/highlights (tone curve style)
      const t = v / 255;
      if (shadows !== 0){
        const w = Math.pow(1 - t, 2);
        v = v + shadows * 60 * w;
      }
      if (highlights !== 0){
        const w = Math.pow(t, 2);
        v = v + highlights * 60 * w;
      }
      // fade (lift blacks, compress whites)
      if (fade > 0){
        v = v * (1 - fade * 0.35) + fade * 40;
      }
      v = clamp(v, 0, 255);

      let r = v, g = v, b = v;
      // temperature: warm adds to R subtracts from B; tint adds to G/M
      r = clamp(r + temp * 0.6, 0, 255);
      b = clamp(b - temp * 0.6, 0, 255);
      g = clamp(g + tint * 0.5, 0, 255);
      r = clamp(r - tint * 0.25, 0, 255);
      b = clamp(b - tint * 0.25, 0, 255);

      if (curveRGB){ r = curveRGB[Math.round(clamp(r,0,255))]; g = curveRGB[Math.round(clamp(g,0,255))]; b = curveRGB[Math.round(clamp(b,0,255))]; }
      if (curveR) r = curveR[Math.round(clamp(r,0,255))];
      if (curveG) g = curveG[Math.round(clamp(g,0,255))];
      if (curveB) b = curveB[Math.round(clamp(b,0,255))];

      rLut[i] = clamp(Math.round(r), 0, 255);
      gLut[i] = clamp(Math.round(g), 0, 255);
      bLut[i] = clamp(Math.round(b), 0, 255);
    }
    return { rLut, gLut, bLut };
  }

  function rgbToHsl(r, g, b){
    r/=255; g/=255; b/=255;
    const max = Math.max(r,g,b), min = Math.min(r,g,b);
    let h, s, l = (max+min)/2;
    if (max === min){ h = s = 0; }
    else {
      const d = max - min;
      s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
      switch(max){
        case r: h = (g-b)/d + (g<b?6:0); break;
        case g: h = (b-r)/d + 2; break;
        default: h = (r-g)/d + 4;
      }
      h *= 60;
    }
    return [h,s,l];
  }
  function hue2rgb(p,q,t){
    if (t<0) t+=1; if (t>1) t-=1;
    if (t<1/6) return p+(q-p)*6*t;
    if (t<1/2) return q;
    if (t<2/3) return p+(q-p)*(2/3-t)*6;
    return p;
  }
  function hslToRgb(h,s,l){
    h/=360;
    let r,g,b;
    if (s===0){ r=g=b=l; }
    else {
      const q = l < 0.5 ? l*(1+s) : l+s-l*s;
      const p = 2*l-q;
      r = hue2rgb(p,q,h+1/3);
      g = hue2rgb(p,q,h);
      b = hue2rgb(p,q,h-1/3);
    }
    return [r*255,g*255,b*255];
  }

  // ---------- LUT (.cube) parsing ----------
  function parseCubeLUT(text){
    const lines = text.split('\n');
    let size = 0;
    const data = [];
    for (const raw of lines){
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      if (line.startsWith('LUT_3D_SIZE')){ size = parseInt(line.split(/\s+/)[1], 10); continue; }
      if (line.startsWith('TITLE') || line.startsWith('DOMAIN')) continue;
      const parts = line.split(/\s+/).map(Number);
      if (parts.length === 3 && parts.every(n=>!isNaN(n))) data.push(parts);
    }
    if (!size) size = Math.round(Math.cbrt(data.length));
    return { size, data: new Float32Array(data.flat()) };
  }

  function sampleLUT3D(lut, r, g, b){
    // r,g,b in 0..1, trilinear interpolation
    const n = lut.size;
    const rf = r * (n-1), gf = g * (n-1), bf = b * (n-1);
    const r0 = Math.floor(rf), g0 = Math.floor(gf), b0 = Math.floor(bf);
    const r1 = Math.min(r0+1, n-1), g1 = Math.min(g0+1, n-1), b1 = Math.min(b0+1, n-1);
    const dr = rf-r0, dg = gf-g0, db = bf-b0;
    function idx(ri,gi,bi){ return (ri + gi*n + bi*n*n) * 3; }
    function at(ri,gi,bi){ const i = idx(ri,gi,bi); return [lut.data[i], lut.data[i+1], lut.data[i+2]]; }
    const c000=at(r0,g0,b0), c100=at(r1,g0,b0), c010=at(r0,g1,b0), c110=at(r1,g1,b0);
    const c001=at(r0,g0,b1), c101=at(r1,g0,b1), c011=at(r0,g1,b1), c111=at(r1,g1,b1);
    const out = [0,0,0];
    for (let k=0;k<3;k++){
      const c00 = c000[k]*(1-dr)+c100[k]*dr;
      const c10 = c010[k]*(1-dr)+c110[k]*dr;
      const c01 = c001[k]*(1-dr)+c101[k]*dr;
      const c11 = c011[k]*(1-dr)+c111[k]*dr;
      const c0 = c00*(1-dg)+c10*dg;
      const c1 = c01*(1-dg)+c11*dg;
      out[k] = c0*(1-db)+c1*db;
    }
    return out;
  }

  // ---------- Main pixel pipeline ----------
  function applyPipeline(srcImageData, a, opts = {}){
    const { rLut, gLut, bLut } = buildToneLUTs(a);
    const w = srcImageData.width, h = srcImageData.height;
    const src = srcImageData.data;
    const out = new Uint8ClampedArray(src.length);

    const sat = (a.saturation || 0) / 100;
    const vib = (a.vibrance || 0) / 100;
    const hueShift = a.hue || 0;
    const vignette = clamp((a.vignette || 0) / 100, 0, 1);
    const grain = clamp((a.grain || 0) / 100, 0, 1);
    const colorMode = a.colorMode || 'none';
    const duo = a.duotone || { shadow:[20,20,40], highlight:[255,180,80] };
    const split = a.split || null;
    const grad = a.gradientMap || null;
    const lut3d = a.lut3d || null;
    const lutStrength = a.lutStrength == null ? 1 : a.lutStrength;

    const cx = w/2, cy = h/2, maxDist = Math.sqrt(cx*cx+cy*cy);

    for (let p = 0, i = 0; i < src.length; i += 4, p++){
      let r = rLut[src[i]], g = gLut[src[i+1]], b = bLut[src[i+2]];
      const alpha = src[i+3];

      // saturation & vibrance & hue via HSL
      if (sat !== 0 || vib !== 0 || hueShift !== 0){
        let [hh, ss, ll] = rgbToHsl(r,g,b);
        if (hueShift) hh = (hh + hueShift + 360) % 360;
        if (sat) ss = clamp(ss * (1 + sat), 0, 1);
        if (vib){
          const w2 = 1 - ss;
          ss = clamp(ss + vib * w2 * 0.8, 0, 1);
        }
        [r,g,b] = hslToRgb(hh, ss, ll);
      }

      // color grading
      if (colorMode === 'duotone'){
        const lum = (0.299*r + 0.587*g + 0.114*b) / 255;
        r = duo.shadow[0] + (duo.highlight[0]-duo.shadow[0]) * lum;
        g = duo.shadow[1] + (duo.highlight[1]-duo.shadow[1]) * lum;
        b = duo.shadow[2] + (duo.highlight[2]-duo.shadow[2]) * lum;
      } else if (colorMode === 'gradientmap' && grad){
        const lum = (0.299*r + 0.587*g + 0.114*b) / 255;
        const stops = grad;
        let c0 = stops[0], c1 = stops[stops.length-1];
        for (let s=0; s<stops.length-1; s++){
          if (lum >= stops[s].pos && lum <= stops[s+1].pos){ c0 = stops[s]; c1 = stops[s+1]; break; }
        }
        const span = (c1.pos - c0.pos) || 1;
        const t = clamp((lum - c0.pos)/span, 0, 1);
        r = c0.color[0] + (c1.color[0]-c0.color[0])*t;
        g = c0.color[1] + (c1.color[1]-c0.color[1])*t;
        b = c0.color[2] + (c1.color[2]-c0.color[2])*t;
      } else if (colorMode === 'lut' && lut3d){
        const [lr,lg,lb] = sampleLUT3D(lut3d, r/255, g/255, b/255);
        r = r*(1-lutStrength) + clamp(lr,0,255)*lutStrength;
        g = g*(1-lutStrength) + clamp(lg,0,255)*lutStrength;
        b = b*(1-lutStrength) + clamp(lb,0,255)*lutStrength;
      }

      // split toning (independent of colorMode — presets use it)
      if (split){
        const lum = (0.299*r + 0.587*g + 0.114*b) / 255;
        const shW = clamp(1 - lum*1.4, 0, 1) * (split.shS/100);
        const hlW = clamp((lum-0.3)*1.4, 0, 1) * (split.hlS/100);
        if (shW > 0){
          const [sr,sg,sb] = hslToRgb(split.shH, 0.9, (split.shL||128)/255);
          r = r + (sr-128) * shW * 0.5; g = g + (sg-128) * shW * 0.5; b = b + (sb-128) * shW * 0.5;
        }
        if (hlW > 0){
          const [hr,hg,hb] = hslToRgb(split.hlH, 0.9, (split.hlL||128)/255);
          r = r + (hr-128) * hlW * 0.5; g = g + (hg-128) * hlW * 0.5; b = b + (hb-128) * hlW * 0.5;
        }
        if (split.balance){
          const bal = split.balance/100;
          r = r + bal*4; b = b - bal*4;
        }
      }

      // vignette
      if (vignette > 0){
        const x = p % w, y = (p / w) | 0;
        const dx = x - cx, dy = y - cy;
        const dist = Math.sqrt(dx*dx+dy*dy) / maxDist;
        const fall = clamp(1 - Math.pow(dist, 2.2) * vignette * 1.6, 0, 1);
        r *= fall; g *= fall; b *= fall;
      }

      // grain
      if (grain > 0){
        const n = (Math.random() - 0.5) * grain * 50;
        r += n; g += n; b += n;
      }

      out[i] = clamp(r,0,255); out[i+1] = clamp(g,0,255); out[i+2] = clamp(b,0,255); out[i+3] = alpha;
    }
    return new ImageData(out, w, h);
  }

  // ---------- Clarity / Sharpen via unsharp mask ----------
  function applyClaritySharpen(ctx, w, h, clarity, sharpen, blurAmt){
    let amount = (clarity || 0) / 100 * 0.9 + (sharpen || 0) / 100 * 0.9;
    if (blurAmt && blurAmt > 0){
      ctx.save();
      ctx.filter = `blur(${blurAmt}px)`;
      ctx.drawImage(ctx.canvas, 0, 0);
      ctx.restore();
    }
    if (amount <= 0.001) return;
    const src = ctx.getImageData(0,0,w,h);
    const blurred = document.createElement('canvas');
    blurred.width = w; blurred.height = h;
    const bctx = blurred.getContext('2d');
    bctx.filter = 'blur(3px)';
    bctx.drawImage(ctx.canvas, 0, 0);
    const blurData = bctx.getImageData(0,0,w,h);
    const out = src.data;
    const bl = blurData.data;
    for (let i = 0; i < out.length; i += 4){
      for (let k=0;k<3;k++){
        const diff = out[i+k] - bl[i+k];
        out[i+k] = clamp(out[i+k] + diff * amount, 0, 255);
      }
    }
    ctx.putImageData(src, 0, 0);
  }

  return {
    DEFAULT_ADJUST, FILTER_PRESETS,
    clamp, curveToLUT, buildToneLUTs, applyPipeline, applyClaritySharpen,
    rgbToHsl, hslToRgb, parseCubeLUT, sampleLUT3D
  };
})();
