// Audio player visualizer: styles, colors, reactions and the settings popover (gear on the visualizer).
// viewer.js feeds it the 64-band spectrum every frame; everything else lives here.
(() => {
  const $ = (id) => document.getElementById(id);
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const rgb = (c, a = 1) => `rgba(${c[0]},${c[1]},${c[2]},${a})`;
  const mix = (a, b, t) => a.map((v, i) => Math.round(v + (b[i] - v) * t));

  const THEMES = {
    teal: { n: "Teal", lo: [24, 120, 112], mid: [61, 191, 178], hi: [190, 255, 247] },
    aurora: { n: "Aurora", lo: [70, 80, 200], mid: [61, 191, 178], hi: [205, 255, 160] },
    ember: { n: "Ember", lo: [140, 45, 40], mid: [238, 140, 50], hi: [255, 238, 170] },
    sunset: { n: "Sunset", lo: [150, 40, 110], mid: [255, 110, 90], hi: [255, 220, 130] },
    ocean: { n: "Ocean", lo: [20, 60, 150], mid: [40, 150, 230], hi: [170, 240, 255] },
    violet: { n: "Violet", lo: [80, 40, 170], mid: [160, 100, 255], hi: [240, 200, 255] },
    rose: { n: "Rose", lo: [150, 30, 70], mid: [240, 90, 140], hi: [255, 200, 220] },
    lime: { n: "Lime", lo: [40, 110, 40], mid: [120, 220, 60], hi: [230, 255, 150] },
    gold: { n: "Gold", lo: [130, 90, 20], mid: [240, 180, 50], hi: [255, 240, 180] },
    mono: { n: "Mono", lo: [90, 92, 98], mid: [170, 172, 178], hi: [240, 240, 244] },
    custom: { n: "Custom", lo: [70, 80, 200], mid: [61, 191, 178], hi: [205, 255, 160] },
  };
  const STYLES = [["bars", "Bars"], ["curve", "Curve"], ["mirror", "Mirror"], ["radial", "Radial"]];
  const TRIPPY = [["flow", "Flow"], ["ribbons", "Ribbons"], ["nebula", "Nebula"], ["tunnel", "Tunnel"], ["milkdrop", "MilkDrop"]];
  const NBS = [12, 24, 32, 64, 96, 128];
  const DEF = {
    style: "bars", nb: 64, theme: "teal", custom: { lo: [70, 80, 200], mid: [61, 191, 178], hi: [205, 255, 160] },
    caps: false, smooth: "normal", k: 0.7, glow: true, amb: true, spark: true, grad: true, bloom: false, drift: false,
    wave: "pills", mdAuto: true, mdPreset: 0,
  };
  let S;
  try { S = Object.assign({}, DEF, JSON.parse(localStorage.getItem("audioViz") || "{}")); } catch { S = { ...DEF }; }
  if (!THEMES[S.theme]) S.theme = "teal";
  if (!NBS.includes(S.nb)) S.nb = 64;
  THEMES.custom = { n: "Custom", ...S.custom };
  const save = () => { try { localStorage.setItem("audioViz", JSON.stringify(S)); } catch {} };
  const TH = () => THEMES[S.theme];

  // ---- audio-derived signals
  const D = { bass: 0, env: 0, kick: 0, flux: 0, fluxAvg: 0 };
  let src = new Float32Array(64), prev64 = new Float32Array(64), lastT = performance.now();
  let NB = S.nb, lv = new Float32Array(NB), cap = new Float32Array(NB), bands = new Float32Array(NB);
  function setNB(n) { NB = n; lv = new Float32Array(n); cap = new Float32Array(n); bands = new Float32Array(n); }
  function resample() { // 64 source bands -> NB bands (averaged down, interpolated up)
    const n = NB;
    if (n === 64) { bands.set(src); return; }
    if (n < 64) { for (let i = 0; i < n; i++) { const a = Math.floor(i * 64 / n), b = Math.max(a + 1, Math.floor((i + 1) * 64 / n)); let m = 0; for (let j = a; j < b; j++) m += src[j]; bands[i] = m / (b - a); } }
    else { for (let i = 0; i < n; i++) { const f = i / (n - 1) * 63, a = Math.floor(f), b = Math.min(63, a + 1); bands[i] = src[a] * (1 - (f - a)) + src[b] * (f - a); } }
  }
  function analyse(playing) {
    const now = performance.now(), dt = clamp((now - lastT) / 1000, 0.004, 0.1); lastT = now;
    let b = 0, fl = 0, e = 0;
    for (let i = 0; i < 64; i++) {
      if (i < 10) b += src[i];
      if (i < 14) fl += Math.max(0, src[i] - prev64[i]);
      e += src[i];
      prev64[i] = src[i];
    }
    fl *= 0.04 / dt; // flux per analysis frame (25 per second), whatever the screen's frame rate
    D.bass = b / 10; D.env = e / 64 * 2; D.flux = fl;
    D.fluxAvg += (fl - D.fluxAvg) * 0.07;
    if (playing && fl > D.fluxAvg * 1.5 + 0.12 && D.kick < 0.55) D.kick = 1; else D.kick *= 0.88;
    return dt;
  }

  // ---- DOM
  let cover, vc, vx, fxc, fx, glc, bcc, glowEl, ambEl, gear, pop, root;
  const parts = [];
  let ph = 0, fbReset = true, fbc = null;

  function fit(c, scale = 1) {
    const d = Math.min(2, devicePixelRatio || 1);
    const w = Math.max(2, Math.round(c.clientWidth * d * scale)), h = Math.max(2, Math.round(c.clientHeight * d * scale));
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h; if (c === vc) fbReset = true; }
    return d;
  }

  // ---- 2D styles
  function feedback(w, h, zoom, spin, fade) { // the last frame is zoomed, turned and faded, then new shapes go on top (MilkDrop's trick)
    if (!fbc) fbc = document.createElement("canvas");
    if (fbc.width !== w || fbc.height !== h) { fbc.width = w; fbc.height = h; fbReset = true; }
    if (fbReset) { vx.clearRect(0, 0, w, h); fbReset = false; return; }
    const t = fbc.getContext("2d"); t.clearRect(0, 0, w, h); t.drawImage(vc, 0, 0);
    vx.clearRect(0, 0, w, h); vx.save(); vx.translate(w / 2, h / 2); vx.rotate(spin); vx.scale(zoom, zoom); vx.translate(-w / 2, -h / 2);
    vx.globalAlpha = fade; vx.drawImage(fbc, 0, 0); vx.restore(); vx.globalAlpha = 1;
  }
  function drawViz() {
    const d = fit(vc); fit(fxc);
    const w = vc.width, h = vc.height, T = TH(), K = S.k, st = S.style;
    const FB = st === "flow";
    if (!FB) vx.clearRect(0, 0, w, h);
    fx.clearRect(0, 0, w, h);
    const up = S.smooth === "snappy" ? 0.75 : S.smooth === "silky" ? 0.28 : 0.55, dn = S.smooth === "snappy" ? 0.3 : S.smooth === "silky" ? 0.07 : 0.14;
    for (let k = 0; k < NB; k++) { const t = bands[k]; lv[k] += (t - lv[k]) * (t > lv[k] ? up : dn); cap[k] = Math.max(lv[k], cap[k] - 0.012); }
    const fill = (y0, y1) => { if (!S.grad) return rgb(T.mid, 0.9); const g = vx.createLinearGradient(0, y0, 0, y1); g.addColorStop(0, rgb(T.lo)); g.addColorStop(0.6, rgb(T.mid)); g.addColorStop(1, rgb(T.hi)); return g; };
    const spawn = [];
    if (st === "bars" || st === "mirror") {
      const mirror = st === "mirror", pad = w * 0.04, gap = Math.max(1, Math.min(4 * d, w / (NB * 3))), bw = (w - pad * 2 - gap * (NB - 1)) / NB;
      const base = mirror ? h * 0.5 : (S.grad ? h * 0.78 : h * 0.9), top = h * 0.1, H = mirror ? h * 0.36 : base - top;
      for (let k = 0; k < NB; k++) {
        const bh = Math.max(2 * d, lv[k] * H), x = pad + k * (bw + gap), rr = Math.min(3 * d, bw / 2);
        if (mirror) { vx.fillStyle = fill(base + bh, base - bh); vx.beginPath(); vx.roundRect(x, base - bh, bw, bh * 2, rr); vx.fill(); }
        else {
          vx.fillStyle = fill(base, base - bh); vx.beginPath(); vx.roundRect(x, base - bh, bw, bh, rr); vx.fill();
          if (S.grad) { const r = vx.createLinearGradient(0, base + 3 * d, 0, base + 3 * d + bh * 0.4); r.addColorStop(0, rgb(T.mid, 0.28)); r.addColorStop(1, rgb(T.mid, 0)); vx.fillStyle = r; vx.fillRect(x, base + 3 * d, bw, bh * 0.4); }
        }
        if (S.caps && cap[k] > 0.03) { vx.fillStyle = "rgba(232,232,234,.8)"; vx.fillRect(x, base - cap[k] * H - 4 * d, bw, 2 * d); if (mirror) vx.fillRect(x, base + cap[k] * H + 2 * d, bw, 2 * d); }
        spawn.push([x + bw / 2, base - lv[k] * H, lv[k]]);
      }
    } else if (st === "curve") {
      const base = h * 0.8, H = h * 0.66, pts = [];
      for (let k = 0; k < NB; k++) pts.push([w * 0.03 + k / (NB - 1) * w * 0.94, base - lv[k] * H]);
      const path = () => { vx.beginPath(); vx.moveTo(pts[0][0], pts[0][1]); for (let k = 1; k < NB - 1; k++) { const xc = (pts[k][0] + pts[k + 1][0]) / 2, yc = (pts[k][1] + pts[k + 1][1]) / 2; vx.quadraticCurveTo(pts[k][0], pts[k][1], xc, yc); } vx.lineTo(pts[NB - 1][0], pts[NB - 1][1]); };
      path(); vx.lineTo(pts[NB - 1][0], base); vx.lineTo(pts[0][0], base); vx.closePath();
      const g = vx.createLinearGradient(0, base - H, 0, base); g.addColorStop(0, rgb(T.mid, 0.6)); g.addColorStop(1, rgb(T.mid, 0.02)); vx.fillStyle = g; vx.fill();
      path(); vx.strokeStyle = rgb(T.hi); vx.lineWidth = 2.4 * d; vx.shadowColor = rgb(T.mid, 0.7); vx.shadowBlur = 12 * d; vx.stroke(); vx.shadowBlur = 0;
      for (let k = 0; k < NB; k += Math.max(1, Math.round(NB / 32))) spawn.push([pts[k][0], pts[k][1], lv[k]]);
    } else if (st === "flow") {
      feedback(w, h, 1.012 + D.kick * K * 0.02, 0.004 + D.bass * 0.01, 0.93); ph += 0.01 + D.env * 0.03;
      const cx = w / 2, cy = h / 2, R = Math.min(w, h) / 2, r0 = R * (0.3 + D.bass * 0.12 * K);
      vx.save(); vx.translate(cx, cy); vx.globalCompositeOperation = "lighter"; vx.lineWidth = 2.2 * d; vx.lineCap = "round";
      const n = NB * 2;
      for (let k = 0; k < n; k++) {
        const i = k < NB ? k : n - 1 - k, a = k / n * Math.PI * 2 + ph, r = r0 + lv[i] * R * 0.5 + Math.sin(a * 3 + ph * 4) * R * 0.03;
        const q = (k / n + ph * 0.2) % 1, c = mix(T.lo, T.hi, q < 0.5 ? q * 2 : 2 - q * 2);
        vx.strokeStyle = rgb(c, 0.35 + lv[i] * 0.65); vx.beginPath();
        vx.moveTo(Math.cos(a) * r, Math.sin(a) * r); vx.lineTo(Math.cos(a + 0.05) * (r + 4 * d + lv[i] * R * 0.12), Math.sin(a + 0.05) * (r + 4 * d + lv[i] * R * 0.12)); vx.stroke();
      }
      vx.restore();
    } else if (st === "ribbons") {
      ph += 0.012 + D.env * 0.03; vx.globalCompositeOperation = "lighter";
      const q = (a, b) => { let s = 0, c = 0; for (let i = Math.floor(a * NB); i < Math.max(Math.floor(a * NB) + 1, Math.floor(b * NB)); i++) { s += lv[i]; c++; } return s / c; };
      [[q(0, 0.12), T.lo, 1], [q(0.12, 0.45), T.mid, 1.6], [q(0.45, 1), T.hi, 2.4]].forEach(([amp, col, f], li) => {
        for (let layer = 0; layer < 3; layer++) {
          const base = h * (0.45 + li * 0.07 - layer * 0.03), A = h * (0.05 + amp * 0.32) * (1 - layer * 0.22);
          const g = vx.createLinearGradient(0, base - A, 0, base + A * 1.4); g.addColorStop(0, rgb(col, 0)); g.addColorStop(0.5, rgb(col, 0.22 - layer * 0.05)); g.addColorStop(1, rgb(col, 0));
          const y = (x) => { const u = x / w; return base - Math.sin(u * Math.PI * 2 * f + ph * (1 + li * 0.5) + layer * 0.8) * A * Math.sin(u * Math.PI) - Math.sin(u * 9 + ph * 2 + li) * A * 0.25; };
          vx.fillStyle = g; vx.beginPath(); vx.moveTo(0, h); for (let x = 0; x <= w; x += 8 * d) vx.lineTo(x, y(x)); vx.lineTo(w, h); vx.closePath(); vx.fill();
          if (layer === 0) { vx.strokeStyle = rgb(col, 0.7); vx.lineWidth = 1.6 * d; vx.beginPath(); for (let x = 0; x <= w; x += 8 * d) x ? vx.lineTo(x, y(x)) : vx.moveTo(x, y(x)); vx.stroke(); }
        }
      });
      vx.globalCompositeOperation = "source-over";
    } else if (st === "radial") {
      const cx = w / 2, cy = h / 2, R = Math.min(w, h) / 2, r0 = R * (0.26 + D.bass * 0.06 * K), n = NB * 2;
      vx.save(); vx.translate(cx, cy); vx.lineCap = "round";
      for (let k = 0; k < n; k++) {
        const i = k < NB ? k : n - 1 - k, a = k / n * Math.PI * 2 - Math.PI / 2, len = lv[i] * R * 0.62 + 2 * d, c = mix(T.lo, T.hi, lv[i]);
        vx.strokeStyle = rgb(mix(T.mid, c, 0.7), 0.45 + lv[i] * 0.55); vx.lineWidth = Math.max(1.5 * d, Math.min(R * 0.04, (Math.PI * 2 * r0 / n) * 0.7));
        vx.beginPath(); vx.moveTo(Math.cos(a) * r0, Math.sin(a) * r0); vx.lineTo(Math.cos(a) * (r0 + len), Math.sin(a) * (r0 + len)); vx.stroke();
        if (S.caps) { const cl = cap[i] * R * 0.62 + 5 * d; vx.fillStyle = "rgba(232,232,234,.7)"; vx.beginPath(); vx.arc(Math.cos(a) * (r0 + cl), Math.sin(a) * (r0 + cl), 1.3 * d, 0, 7); vx.fill(); }
        if (k % 2 === 0) spawn.push([cx + Math.cos(a) * (r0 + len), cy + Math.sin(a) * (r0 + len), lv[i]]);
      }
      vx.strokeStyle = rgb(T.mid, 0.25 + D.kick * K * 0.5); vx.lineWidth = 1.5 * d; vx.beginPath(); vx.arc(0, 0, r0 - R * 0.04, 0, 7); vx.stroke(); vx.restore();
    }
    // sparks fly off the loudest points on a kick
    if (S.spark && D.kick > 0.9 && spawn.length) {
      for (let i = 0, n = Math.round(10 * K); i < n; i++) { const q = spawn[Math.floor(Math.pow(Math.random(), 1.6) * spawn.length)]; if (q) parts.push({ x: q[0], y: q[1], vx: (Math.random() - 0.5) * 2.2 * d, vy: -(1.5 + Math.random() * 3.5 * (0.4 + q[2])) * d, l: 1, s: (1 + Math.random() * 1.6) * d }); }
    }
    fx.globalCompositeOperation = "lighter";
    for (let i = parts.length - 1; i >= 0; i--) { const p = parts[i]; p.x += p.vx; p.y += p.vy; p.vy += 0.06 * d; p.l -= 0.022; if (p.l <= 0) { parts.splice(i, 1); continue; } fx.fillStyle = rgb(T.hi, p.l); fx.beginPath(); fx.arc(p.x, p.y, p.s * p.l + 0.4, 0, 7); fx.fill(); }
    fx.globalCompositeOperation = "source-over";
    if (parts.length > 300) parts.splice(0, parts.length - 300);
  }

  // ---- GPU shaders (Nebula, Tunnel)
  let gl = null, GLP = {}, gT = 0;
  const FSH = `precision highp float;uniform vec2 R;uniform float T,bass,mid,high,kick,env;uniform vec3 lo,md,hi;uniform int mode;
float h(vec2 p){return fract(sin(dot(p,vec2(127.1,311.7)))*43758.5453);}
float n(vec2 p){vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);return mix(mix(h(i),h(i+vec2(1,0)),f.x),mix(h(i+vec2(0,1)),h(i+vec2(1,1)),f.x),f.y);}
float fbm(vec2 p){float v=0.,a=.5;for(int i=0;i<5;i++){v+=a*n(p);p=mat2(1.6,1.2,-1.2,1.6)*p;a*=.5;}return v;}
vec3 pal(float t){t=clamp(t,0.,1.);return t<.5?mix(lo,md,t*2.):mix(md,hi,t*2.-1.);}
void main(){vec2 uv=(gl_FragCoord.xy-.5*R)/min(R.x,R.y);vec3 col=vec3(0.);
 if(mode==0){vec2 p=uv*1.6;float t=T*.12;
  vec2 q=vec2(fbm(p+vec2(0.,t)),fbm(p+vec2(5.2,1.3)-t));
  vec2 r=vec2(fbm(p+3.*q+vec2(1.7,9.2)+t*1.3+bass*.6),fbm(p+3.*q+vec2(8.3,2.8)-t));
  float f=fbm(p+3.5*r);
  col=pal(f*1.1+mid*.3)*(.1+f*1.0)*(.4+env*.7+kick*.4);
  col+=hi*pow(max(0.,f-.6),2.)*1.6*(high+.15);
  col*=1.-dot(uv,uv)*.55;
 }else{float a=atan(uv.y,uv.x),d=length(uv)+1e-3;float z=1./d;
  float t=T*.45;vec2 tc=vec2(cos(a),sin(a))*1.3+vec2(z*.5+t,z*.37-t*.4);
  float f=fbm(tc*1.6+bass);float rings=.5+.5*sin(z*3.-T*1.3+bass*4.);
  float lines=pow(abs(sin(a*6.+z*.4+T*.2)),8.);
  col=pal(f+rings*.35+z*.02)*(.2+f*1.3);col+=md*lines*.25*(.3+mid);col+=hi*rings*rings*.2*(.4+kick);
  col*=smoothstep(0.,.6,d)*(.3+env*.8+kick*.4);
 }
 col=1.-exp(-col*1.3);gl_FragColor=vec4(col,1.);}`;
  function initGL() {
    if (gl !== null) return gl;
    gl = glc.getContext("webgl", { premultipliedAlpha: false, antialias: false }) || false;
    if (!gl) return false;
    const sh = (t, s) => { const o = gl.createShader(t); gl.shaderSource(o, s); gl.compileShader(o); return o; };
    const pr = gl.createProgram();
    gl.attachShader(pr, sh(gl.VERTEX_SHADER, "attribute vec2 p;void main(){gl_Position=vec4(p,0.,1.);}"));
    gl.attachShader(pr, sh(gl.FRAGMENT_SHADER, FSH)); gl.linkProgram(pr);
    if (!gl.getProgramParameter(pr, gl.LINK_STATUS)) { gl = false; return false; }
    gl.useProgram(pr);
    const bf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, bf); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(pr, "p"); gl.enableVertexAttribArray(loc); gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    ["R", "T", "bass", "mid", "high", "kick", "env", "lo", "md", "hi", "mode"].forEach((k) => (GLP[k] = gl.getUniformLocation(pr, k)));
    return gl;
  }
  function drawGL(dt) {
    if (!initGL()) { S.style = "bars"; syncUI(); return; }
    const K = S.k, w = Math.max(2, Math.round(glc.clientWidth * 0.5)), h = Math.max(2, Math.round(glc.clientHeight * 0.5));
    if (glc.width !== w || glc.height !== h) { glc.width = w; glc.height = h; }
    gT += dt * (0.6 + D.env * 2.2 + D.kick * K * 1.2);
    const q = (a, b) => { let s = 0, c = 0; for (let i = Math.floor(a * 64); i < Math.max(Math.floor(a * 64) + 1, Math.floor(b * 64)); i++) { s += src[i]; c++; } return s / c; };
    const T = TH(), u = (c) => c.map((v) => v / 255);
    gl.viewport(0, 0, w, h);
    gl.uniform2f(GLP.R, w, h); gl.uniform1f(GLP.T, gT); gl.uniform1f(GLP.bass, D.bass * K); gl.uniform1f(GLP.mid, q(0.12, 0.45) * K); gl.uniform1f(GLP.high, q(0.45, 1) * K); gl.uniform1f(GLP.kick, D.kick * K); gl.uniform1f(GLP.env, D.env * K);
    gl.uniform3fv(GLP.lo, u(T.lo)); gl.uniform3fv(GLP.md, u(T.mid)); gl.uniform3fv(GLP.hi, u(T.hi)); gl.uniform1i(GLP.mode, S.style === "nebula" ? 0 : 1);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  // ---- MilkDrop (Butterchurn, loaded only when you pick it)
  let bc = null, bcPresets = null, bcNames = [], bcT = 0, bcState = "idle", bcCtx = null, bcPhase = new Float32Array(64);
  // Hand-picked MilkDrop presets: the cleaner, more modern-looking ones (out of the pack's 100).
  const NICE = ["martin - disco mix 4", "martin - another kind of groove", "martin - angel flight", "martin - bombyx mori", "martin - castle in the air", "martin - chain breaker", "Martin - charisma", "Martin - liquid arrows", "martin - stormy sea (2010 update)", "martin - witchcraft reloaded", "martin [shadow harlequins shape code] - fata morgana", "martin, flexi, fishbrain + sto - enterstate [random mashup]", "Phat+fiShbRaiN+Eo.S_Mandala_Chasers_remix", "Zylot - Star Ornament", "Zylot - True Visionary (Final Mix)", "martin - reflections on black tiles", "martin - infinity (2010 update)", "Idiot - Star Of Annon", "Krash + Illusion - Spiral Movement", "Geiss + Flexi + Martin - disconnected", "Geiss - Thumb Drum", "Eo.S. + Phat - cubetrace - v2", "cope + martin - mother-of-pearl", "Aderrasi - Potion of Spirits", "_Rovastar + Geiss - Hurricane Nightmare (Posterize Mix)", "$$$ Royal - Mashup (431)", "$$$ Royal - Mashup (197)", "flexi - mom, why the sky looks different today", "Martin - acid wiring"];
  const loadScript = (s) => new Promise((ok, no) => { const e = document.createElement("script"); e.src = s; e.onload = ok; e.onerror = no; document.head.appendChild(e); });
  async function initBC() {
    if (bcState !== "idle") return;
    bcState = "loading";
    try {
      await loadScript("vendor/butterchurn.min.js"); await loadScript("vendor/butterchurnPresets.min.js");
      const B = window.butterchurn.default || window.butterchurn, P = window.butterchurnPresets.default || window.butterchurnPresets;
      bcPresets = P.getPresets();
      bcNames = NICE.filter((n) => bcPresets[n]); if (bcNames.length < 6) bcNames = Object.keys(bcPresets).slice(0, 12);
      bcCtx = new (window.AudioContext || window.webkitAudioContext)();
      bc = B.createVisualizer(bcCtx, bcc, { width: Math.max(2, bcc.clientWidth), height: Math.max(2, bcc.clientHeight), pixelRatio: 1 });
      S.mdPreset = clamp(S.mdPreset | 0, 0, bcNames.length - 1);
      bc.loadPreset(bcPresets[bcNames[S.mdPreset]], 0); bcT = performance.now();
      bcState = "ready"; buildPopover();
    } catch (e) { bcState = "failed"; S.style = "bars"; syncUI(); }
  }
  // No live audio node here (the track is played by an <audio> element), so MilkDrop is fed a wave built from the 64 spectrum bands.
  function fakeWave() {
    const out = new Uint8Array(1024);
    const amp = new Float32Array(64);
    for (let i = 0; i < 64; i++) amp[i] = Math.pow(src[i], 1.3) * 15;
    for (let i = 0; i < 64; i++) {
      const f = 40 * Math.pow(400, i / 64);
      bcPhase[i] = (bcPhase[i] + 2 * Math.PI * f / 44100 * 1024) % (2 * Math.PI);
    }
    for (let s = 0; s < 1024; s++) {
      let v = 0;
      for (let i = 0; i < 64; i++) v += amp[i] * Math.sin(bcPhase[i] - (1024 - s) * 2 * Math.PI * (40 * Math.pow(400, i / 64)) / 44100);
      out[s] = clamp(Math.round(128 + v), 0, 255);
    }
    return out;
  }
  function drawBC() {
    if (bcState === "idle") { initBC(); return; }
    if (bcState !== "ready") return;
    const w = Math.max(2, Math.round(bcc.clientWidth * 0.75)), h = Math.max(2, Math.round(bcc.clientHeight * 0.75));
    if (bcc.width !== w || bcc.height !== h) { bcc.width = w; bcc.height = h; bc.setRendererSize(w, h); }
    if (S.mdAuto && performance.now() - bcT > 20000) setPreset((S.mdPreset + 1) % bcNames.length, 4);
    const t = fakeWave();
    bc.render({ audioLevels: { timeByteArray: t, timeByteArrayL: t, timeByteArrayR: t } });
  }
  function setPreset(i, blend = 2.5) {
    if (bcState !== "ready") return;
    S.mdPreset = i; bc.loadPreset(bcPresets[bcNames[i]], blend); bcT = performance.now(); save();
    const sel = $("av-mdsel"); if (sel) sel.selectedIndex = i;
  }

  // ---- per-frame entry point
  function frame(bands64, playing) {
    if (!vc) return;
    if (playing && bands64) src.set(bands64); else src.fill(0);
    const dt = analyse(playing);
    resample();
    const st = S.style, gpu = st === "nebula" || st === "tunnel", md = st === "milkdrop";
    glc.style.opacity = gpu ? 1 : 0; bcc.style.opacity = md ? 1 : 0;
    vc.style.opacity = gpu || md ? 0 : 1;
    if (!gpu && !md) drawViz(); else { fit(fxc); fx.clearRect(0, 0, fxc.width, fxc.height); }
    if (gpu) drawGL(dt);
    if (md) drawBC();
    const kk = D.kick * S.k, M = TH().mid;
    glowEl.style.background = `radial-gradient(closest-side,${rgb(M, 0.85)},${rgb(M, 0.25)} 55%,transparent 75%)`;
    glowEl.style.opacity = S.glow ? clamp(0.12 * S.k + kk * 0.8, 0, 1) : 0; glowEl.style.transform = `scale(${1 + kk * 0.12})`;
    ambEl.style.background = `radial-gradient(70% 60% at 30% 25%,${rgb(M, 0.5)},transparent 70%)`;
    ambEl.style.opacity = S.amb ? clamp((D.env * 0.35 + kk * 0.25) * S.k, 0, 0.6) : 0;
    const f = []; if (S.bloom) f.push(`drop-shadow(0 0 ${6 + kk * 10}px ${rgb(M, 0.75)})`); if (S.drift) f.push(`hue-rotate(${(performance.now() / 1000 * 9) % 360}deg)`);
    vc.style.filter = glc.style.filter = f.join(" ");
  }

  // ---- timeline colors/style, used by viewer.js drawWave
  const wave = () => ({ style: S.wave, theme: TH(), rgb });

  // ---- settings popover
  function chipsHTML() {
    return Object.keys(THEMES).map((k) => { const t = THEMES[k]; return `<button data-c="${k}" class="${k === S.theme ? "on" : ""}"><span>${t.n}</span><i style="background:linear-gradient(90deg,${rgb(t.lo)},${rgb(t.mid)},${rgb(t.hi)})"></i></button>`; }).join("");
  }
  const hex = (c) => "#" + c.map((v) => v.toString(16).padStart(2, "0")).join("");
  const unhex = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16));
  const tog = (k, title, sub) => `<label class="av-tg"><input type="checkbox" data-fx="${k}" ${S[k] ? "checked" : ""}><span class="av-sw"></span><span><b>${title}</b><small>${sub}</small></span></label>`;
  const segs = (arr, key, attr) => arr.map(([v, n]) => `<button data-${attr}="${v}" class="${S[key] === v ? "on" : ""}">${n}</button>`).join("");
  function buildPopover() {
    const md = S.style === "milkdrop" && bcState === "ready";
    pop.innerHTML = `
    <div class="av-ph"><b>Visualizer settings</b><button class="av-x" id="av-x" aria-label="Close">×</button></div>
    <div class="av-ps"><h4>Visualizer</h4>
      <div class="av-seg" id="av-st">${segs(STYLES, "style", "v")}</div>
      <div class="av-row"><span>Trippy</span></div>
      <div class="av-seg" id="av-st2">${segs(TRIPPY.slice(0, 4), "style", "v")}</div>
      <div class="av-seg" id="av-st3" style="margin-top:4px">${segs(TRIPPY.slice(4), "style", "v")}</div>
      ${S.style === "milkdrop" ? `<div class="av-row"><span>MilkDrop preset</span></div>
        ${md ? `<select id="av-mdsel" class="av-sel">${bcNames.map((n, i) => `<option ${i === S.mdPreset ? "selected" : ""}>${n.replace(/\.milk$/, "").replace(/^[_$ ]+/, "")}</option>`).join("")}</select>` : `<div class="av-note">${bcState === "failed" ? "MilkDrop couldn't start here." : "Loading MilkDrop…"}</div>`}
        ${tog("mdAuto", "Auto-switch", "Glides into a new preset every 20 seconds.")}` : ""}
      <div class="av-row"><span>Bands</span><b class="num" id="av-nbv">${NB}</b></div>
      <input class="slider av-slider" id="av-nb" type="range" min="0" max="5" step="1" value="${NBS.indexOf(S.nb)}" style="--p:${NBS.indexOf(S.nb) / 5 * 100}%">
      <div class="av-ticks">${NBS.map((n) => `<span>${n}</span>`).join("")}</div>
      <div class="av-row"><span>Colors</span></div>
      <div class="av-sw8" id="av-col">${chipsHTML()}</div>
      <div class="av-cust" id="av-cust" ${S.theme === "custom" ? "" : "hidden"}><label>Dark<input type="color" id="av-clo" value="${hex(S.custom.lo)}"></label><label>Main<input type="color" id="av-cmid" value="${hex(S.custom.mid)}"></label><label>Bright<input type="color" id="av-chi" value="${hex(S.custom.hi)}"></label></div>
      ${tog("caps", "Peak caps", "Small markers that fall slowly behind the bars.")}
      <div class="av-row"><span>Motion</span></div>
      <div class="av-seg" id="av-sm">${segs([["snappy", "Snappy"], ["normal", "Normal"], ["silky", "Silky"]], "smooth", "m")}</div>
    </div>
    <div class="av-ps"><h4>Reactions</h4>
      <h4 class="av-sub">Intensity</h4><input class="slider av-slider" id="av-k" type="range" min="0" max="100" value="${Math.round(S.k * 100)}" style="--p:${S.k * 100}%">
      ${tog("glow", "Pumping glow", "A soft light behind the visualizer swells on every kick.")}
      ${tog("amb", "Room light", "The whole window breathes with the loudness, very subtly.")}
      ${tog("spark", "Sparks", "Tiny lights fly off the loudest points on a kick.")}
      <h4 class="av-sub">Finish</h4>
      ${tog("bloom", "Soft bloom", "A gentle halo around everything that is bright.")}
      ${tog("drift", "Color drift", "The colors slowly wander around the wheel.")}
      <h4 class="av-sub">Bars look</h4>
      ${tog("grad", "Gradient bars + reflection", "Bars fade from deep to bright with a faint mirror underneath.")}
    </div>
    <div class="av-ps"><h4>Timeline</h4><div class="av-seg" id="av-wv">${segs([["pills", "Pills"], ["plain", "Plain"]], "wave", "w")}</div></div>`;
    place();
  }
  function syncUI() { if (pop && !pop.hidden) buildPopover(); }
  function place() { // anchor the popover under the gear, right-aligned to the visualizer, but inside the window
    const r = root.getBoundingClientRect(), c = cover.getBoundingClientRect();
    const w = Math.min(306, r.width - 16);
    pop.style.width = w + "px";
    pop.style.left = clamp(c.right - r.left - w - 6, 8, Math.max(8, r.width - w - 8)) + "px";
    pop.style.top = (c.top - r.top + 46) + "px";
    pop.style.maxHeight = Math.max(160, r.height - (c.top - r.top) - 56) + "px";
  }
  function togglePop(o) {
    const open = o ?? pop.hidden;
    if (open) buildPopover();
    pop.hidden = !open; gear.classList.toggle("on", open);
  }
  function bind() {
    gear.onclick = (e) => { e.stopPropagation(); togglePop(); };
    // Fullscreen: the button or a double-click on the visualizer; Esc leaves. The cursor and the button hide when the mouse rests.
    const fsBtn = $("vfs");
    const toggleFS = () => { if (document.fullscreenElement) document.exitFullscreen().catch(() => {}); else cover.requestFullscreen().catch(() => {}); };
    fsBtn.onclick = (e) => { e.stopPropagation(); toggleFS(); };
    cover.addEventListener("dblclick", (e) => { if (!e.target.closest("button")) toggleFS(); });
    let idle = null;
    const wake = () => { cover.classList.remove("idle"); clearTimeout(idle); if (document.fullscreenElement === cover) idle = setTimeout(() => cover.classList.add("idle"), 2000); };
    cover.addEventListener("mousemove", wake);
    document.addEventListener("fullscreenchange", () => { if (document.fullscreenElement === cover) { togglePop(false); wake(); } else { clearTimeout(idle); cover.classList.remove("idle"); } });
    document.addEventListener("mousedown", (e) => { if (!pop.hidden && !pop.contains(e.target) && !gear.contains(e.target)) togglePop(false); });
    document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !pop.hidden) { e.stopPropagation(); togglePop(false); } }, true);
    window.addEventListener("resize", () => { if (!pop.hidden) place(); });
    pop.addEventListener("click", (e) => {
      const b = e.target.closest("button"); if (!b) return;
      if (b.id === "av-x") return togglePop(false);
      if (b.dataset.v) { S.style = b.dataset.v; fbReset = true; save(); buildPopover(); if (S.style === "milkdrop") initBC(); }
      else if (b.dataset.c) { S.theme = b.dataset.c; save(); buildPopover(); }
      else if (b.dataset.m) { S.smooth = b.dataset.m; save(); buildPopover(); }
      else if (b.dataset.w) { S.wave = b.dataset.w; save(); buildPopover(); }
    });
    pop.addEventListener("input", (e) => {
      const t = e.target;
      if (t.id === "av-nb") { const i = +t.value; S.nb = NBS[i]; setNB(S.nb); t.style.setProperty("--p", i / 5 * 100 + "%"); $("av-nbv").textContent = S.nb; save(); }
      else if (t.id === "av-k") { S.k = t.value / 100; t.style.setProperty("--p", t.value + "%"); save(); }
      else if (/^av-c(lo|mid|hi)$/.test(t.id)) { S.custom[t.id.slice(4)] = unhex(t.value); THEMES.custom = { n: "Custom", ...S.custom }; save(); const ch = $("av-col"); if (ch) ch.innerHTML = chipsHTML(); }
    });
    pop.addEventListener("change", (e) => {
      const t = e.target;
      if (t.dataset.fx) { S[t.dataset.fx] = t.checked; save(); }
      else if (t.id === "av-mdsel") setPreset(t.selectedIndex);
    });
  }
  function init() {
    cover = $("cover"); vc = $("viz"); vx = vc.getContext("2d"); fxc = $("vfx"); fx = fxc.getContext("2d"); glc = $("vgl"); bcc = $("vbc");
    glowEl = $("vglow"); ambEl = $("aamb"); gear = $("vgear"); pop = $("vpop"); root = $("v-audio");
    if (!vc || !pop) return;
    bind();
  }
  window.AudioViz = { frame, wave, settings: S };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", init); else init();
})();
