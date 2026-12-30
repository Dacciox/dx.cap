// A small picture of a canvas file for its card in the library, drawn as SVG from what is in the file.
// `picture(path)` resolves to the URL of a small version of an image or video file (null when there is none).
window.canvasThumb = async (text, picture) => {
  let d = null;
  try { d = JSON.parse(text); } catch {}
  if (d?.format !== "dxcap-canvas" || !Array.isArray(d.items)) return "";
  // The file can come from anywhere: numbers are checked, every text is escaped.
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const num = (v, def, lo = -1e6, hi = 1e6) => (typeof v === "number" && isFinite(v) ? Math.max(lo, Math.min(hi, v)) : def);
  const COL = { teal: "#3dbfb2", amber: "#f0b43c", rose: "#ed6a8a", violet: "#9b7bf0", blue: "#4d9cf0", green: "#5cc46c" };
  const items = d.items.filter((i) => i && typeof i === "object").slice(0, 1500).map((i) => ({
    id: i.id, type: i.type, x: num(i.x, 0), y: num(i.y, 0), w: num(i.w, 200, 4, 20000), h: num(i.h, 100, 4, 20000), rot: num(i.rot, 0),
    c: Object.hasOwn(COL, i.color) ? COL[i.color] : "#8e8e93", shape: i.shape,
    align: { l: "left", r: "right" }[i.align] || "center", ow: num(i.ow, 0), oh: num(i.oh, 0), lw: num(i.lw, 4, 1, 64), pts: Array.isArray(i.pts) ? i.pts.map((v) => num(v, 0)) : [],
    fs: num(i.fs, i.type === "text" ? { s: 15, l: 38 }[i.size] || 22 : 14, 8, 200),
    text: String(i.text ?? "").slice(0, 600), name: String(i.name || i.title || i.dom || "").slice(0, 80),
    path: typeof i.path === "string" ? i.path : "", src: typeof i.src === "string" && /^(data:image\/|https?:)/.test(i.src) ? i.src : "",
  }));
  if (!items.length) return "";
  const pics = new Map();
  const paths = [...new Set(items.filter((i) => i.path && (i.type === "image" || i.type === "video")).map((i) => i.path))].slice(0, 40);
  await Promise.all(paths.map(async (p) => { try { pics.set(p, await picture(p)); } catch {} }));

  const box = (i, fill, stroke, r = 12) => `<rect x="${i.x}" y="${i.y}" width="${i.w}" height="${i.h}" rx="${r}" fill="${fill}" stroke="${stroke}" stroke-width="2"/>`;
  const words = (i, css, t = i.text) => `<foreignObject x="${i.x}" y="${i.y}" width="${i.w}" height="${i.h}"><div xmlns="http://www.w3.org/1999/xhtml" style="min-height:${i.h}px;font-size:${i.fs}px;display:flex;flex-direction:column;justify-content:center;text-align:${i.align};${css}"><span>${esc(t)}</span></div></foreignObject>`;
  const tint = (i, n) => `color-mix(in srgb,${i.c} ${n}%,#262628)`;
  const play = (i, c) => { const x = i.x + i.w / 2, y = i.y + i.h / 2, r = Math.min(i.w, i.h) / 6; return `<path d="M${x - r * 0.7} ${y - r}L${x + r} ${y}L${x - r * 0.7} ${y + r}z" fill="${c}"/>`; };
  const draw = (i) => {
    switch (i.type) {
      case "text": return words(i, `padding:4px 6px;font-weight:700;line-height:1.2;color:color-mix(in srgb,${i.c} 40%,#e8e8ea)`);
      case "card": return words(i, `padding:12px 14px;border-radius:12px;border:2px solid ${tint(i, 55)};background:${tint(i, 17)}`);
      case "shape": {
        const m = [i.x + i.w / 2, i.y + i.h / 2];
        const bg = i.shape === "diamond"
          ? `<polygon points="${m[0]},${i.y} ${i.x + i.w},${m[1]} ${m[0]},${i.y + i.h} ${i.x},${m[1]}" fill="${tint(i, 17)}" stroke="${tint(i, 70)}" stroke-width="2"/>`
          : box(i, tint(i, 17), tint(i, 70), i.shape === "pill" ? i.h / 2 : 10);
        return bg + words(i, "font-weight:600;padding:8px 14px");
      }
      case "image": case "video": {
        const url = (i.path ? pics.get(i.path) : i.type === "image" && i.src) || "";
        return box(i, "#111113", "#3a3a3d") + (url ? `<image href="${esc(url)}" x="${i.x}" y="${i.y}" width="${i.w}" height="${i.h}" preserveAspectRatio="xMidYMid slice"/>` : "") + (i.type === "video" ? play(i, "rgba(255,255,255,.9)") : "");
      }
      case "draw": {
        if (i.pts.length < 2) return "";
        const kx = i.w / (i.ow || i.w), ky = i.h / (i.oh || i.h);
        let line = "";
        for (let k = 0; k + 1 < i.pts.length; k += 2) line += `${k ? "L" : "M"}${i.x + i.pts[k] * kx} ${i.y + i.pts[k + 1] * ky}`;
        return `<path d="${line}l.01 0" fill="none" stroke="${i.c === "#8e8e93" ? "#e8e8ea" : i.c}" stroke-width="${i.lw}" stroke-linecap="round" stroke-linejoin="round"/>`;
      }
      case "embed": return box(i, "#2b2430", "#3a3a3d") + play(i, "#ed4245");
      case "audio": {
        let bars = "";
        for (let k = 0; k < 24; k++) { const h = i.h * (0.18 + 0.4 * Math.abs(Math.sin(k * 1.7) * Math.cos(k * 0.6))); bars += `<rect x="${i.x + 70 + (k * (i.w - 90)) / 24}" y="${i.y + i.h / 2 - h / 2}" width="${Math.max(2, (i.w - 90) / 40)}" height="${h}" rx="2" fill="#5c5c62"/>`; }
        return box(i, "#262628", "#3a3a3d") + `<circle cx="${i.x + 36}" cy="${i.y + i.h / 2}" r="21" fill="#3dbfb2"/>` + bars;
      }
      case "link": return box(i, "#262628", "#3a3a3d") + words(i, "justify-content:end;text-align:left;padding:12px;color:#3dbfb2", i.name);
      default: return "";
    }
  };
  // Connectors as plain curves between the middles of the facing sides.
  const byId = new Map(items.map((i) => [i.id, i]));
  let lines = "";
  for (const e of Array.isArray(d.edges) ? d.edges.slice(0, 400) : []) {
    const a = byId.get(e?.from), b = byId.get(e?.to);
    if (!a || !b) continue;
    const ca = [a.x + a.w / 2, a.y + a.h / 2], cb = [b.x + b.w / 2, b.y + b.h / 2], dx = cb[0] - ca[0], dy = cb[1] - ca[1];
    if (Math.abs(dx) / (a.w + b.w) > Math.abs(dy) / (a.h + b.h)) {
      const s = Math.sign(dx) || 1, x0 = ca[0] + (s * a.w) / 2, x1 = cb[0] - (s * b.w) / 2, m = (x0 + x1) / 2;
      lines += `<path d="M${x0} ${ca[1]}C${m} ${ca[1]} ${m} ${cb[1]} ${x1} ${cb[1]}"/>`;
    } else {
      const s = Math.sign(dy) || 1, y0 = ca[1] + (s * a.h) / 2, y1 = cb[1] - (s * b.h) / 2, m = (y0 + y1) / 2;
      lines += `<path d="M${ca[0]} ${y0}C${ca[0]} ${m} ${cb[0]} ${m} ${cb[0]} ${y1}"/>`;
    }
  }
  // Everything in view, with some air; a lone small note isn't blown up to fill the card.
  const x0 = Math.min(...items.map((i) => i.x)), y0 = Math.min(...items.map((i) => i.y));
  const x1 = Math.max(...items.map((i) => i.x + i.w)), y1 = Math.max(...items.map((i) => i.y + i.h));
  const w = Math.max(640, (x1 - x0) * 1.2), h = Math.max(360, (y1 - y0) * 1.25);
  const body = items.map((i) => (i.rot ? `<g transform="rotate(${i.rot} ${i.x + i.w / 2} ${i.y + i.h / 2})">${draw(i)}</g>` : draw(i))).join("");
  return `<svg viewBox="${(x0 + x1 - w) / 2} ${(y0 + y1 - h) / 2} ${w} ${h}" preserveAspectRatio="xMidYMid meet"><g fill="none" stroke="#7d7d83" stroke-width="3">${lines}</g>${body}</svg>`;
};
