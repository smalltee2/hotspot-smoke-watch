// 3-D view of the PM2.5 map (prototype, owner 2 Dec 2026; developer page only for now).
// The field shown is the page's own map for the hour on the time bar (api.sample → the same totalAtFast the 2-D map draws), cut to
// the "Area shown" setting, on the page's terrain grid. Three modes:
//   terrain — the land is raised by its elevation (×exag) and coloured by PM2.5: haze pooling in valleys shows against the hills;
//   pm      — a flat base raised by the PM2.5 value itself: high values stand up as peaks;
//   both    — terrain plus the PM2.5 height on top.
// The detail is that of the map (0.025–0.05° here, about 3–5 km); no buildings or roads are drawn, since the data carry none.
// three.js r128 from cdnjs (unpkg as fallback), loaded on first use; a simple orbit (drag, wheel / pinch). "Save image" writes a PNG
// with title, time, mode, legend and sources.
const H3 = ['https://cdnjs.cloudflare.com/ajax/libs/three.js/r128/three.min.js', 'https://unpkg.com/three@0.128.0/build/three.min.js'];
let THREE_P = null;
function loadThree() {
  if (window.THREE) return Promise.resolve(window.THREE);
  return THREE_P ||= (async () => { for (const u of H3) { try { await new Promise((ok, no) => { const s = document.createElement('script'); s.src = u; s.onload = ok; s.onerror = no; document.head.appendChild(s); }); if (window.THREE) return window.THREE; } catch { } }
    throw new Error('three.js could not be loaded'); })();
}
const rgbOf = css => { const m = /rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(css); if (m) return [+m[1] / 255, +m[2] / 255, +m[3] / 255];
  const h = css.replace('#', ''); const n = parseInt(h.length === 3 ? h.split('').map(c => c + c).join('') : h, 16); return [(n >> 16 & 255) / 255, (n >> 8 & 255) / 255, (n & 255) / 255]; };

/** api: { bbox:[w,s,e,n], step, sample(lat,lon)->{v,z}|null, inside(lat,lon)->bool, color(v)->css, T(en,th), title, time, area, legend:[[v,label],…], file } */
export async function open3D(api) {
  const THREE = await loadThree(), T = api.T;
  const box = document.createElement('div'); box.className = 'v3d';
  box.innerHTML = `<div class="v3d-bar"><b>${api.title}</b><span class="v3d-t">${api.time} · ${api.area}</span>
    <span class="v3d-modes">${[['terrain', T('Terrain', 'ภูมิประเทศ')], ['pm', T('PM2.5 height', 'ความสูงตามค่าฝุ่น')], ['both', T('Both', 'ทั้งสองอย่าง')]].map(([k, l], i) => `<button type="button" data-m="${k}" aria-pressed="${i === 2}">${l}</button>`).join('')}</span>
    <button type="button" class="v3d-save">${T('Save image', 'บันทึกภาพ')}</button><button type="button" class="v3d-x" aria-label="${T('Close', 'ปิด')}">×</button></div>
    <div class="v3d-c"></div><div class="v3d-leg"></div><div class="v3d-note">${T('Drag to turn, scroll or pinch to zoom. The map grid is about 3–5 km: valleys and hills are real, streets and buildings are not in the data.', 'ลากเพื่อหมุน เลื่อนหรือถ่างนิ้วเพื่อซูม แผนที่มีความละเอียดราว 3–5 กม. หุบเขาและภูเขาเป็นของจริง แต่ข้อมูลไม่มีถนนหรืออาคาร')}</div>`;
  document.body.appendChild(box);
  const cEl = box.querySelector('.v3d-c'), legEl = box.querySelector('.v3d-leg');
  legEl.innerHTML = api.legend.map(([v, l]) => `<span><i style="background:${api.color(v)}"></i>${l}</span>`).join('');

  // grid: about 260 points on the longer side, never finer than the map step
  const [w, s, e, n] = api.bbox, latc = (s + n) / 2, kx = 111.32 * Math.cos(latc * Math.PI / 180), ky = 110.57;
  const step = Math.max(api.step, Math.max(e - w, n - s) / 260), nx = Math.floor((e - w) / step) + 1, ny = Math.floor((n - s) / step) + 1;
  const V = new Float32Array(nx * ny), Z = new Float32Array(nx * ny), IN = new Uint8Array(nx * ny);
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) { const lat = n - j * step, lon = w + i * step, k = j * nx + i, q = api.inside(lat, lon) ? api.sample(lat, lon) : null;
    if (q && q.v != null && isFinite(q.v)) { V[k] = q.v; Z[k] = Math.max(0, q.z || 0); IN[k] = 1; } }
  const spanKm = Math.max((e - w) * kx, (n - s) * ky);
  let vmax = 0; for (let k = 0; k < V.length; k++) if (IN[k] && V[k] > vmax) vmax = V[k];
  const exag = spanKm / 30 / 2.5, pmScale = spanKm * 0.12 / Math.max(50, vmax);   // the highest hills about a thirtieth of the width; the highest PM2.5 about 12 %

  const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true }); renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
  cEl.appendChild(renderer.domElement);
  const scene = new THREE.Scene(); scene.background = new THREE.Color(0xf4f6f8);
  scene.add(new THREE.HemisphereLight(0xffffff, 0x8a8f99, 0.75)); const sun = new THREE.DirectionalLight(0xffffff, 0.65); sun.position.set(-1, 2.2, 1.2); scene.add(sun);
  const cam = new THREE.PerspectiveCamera(35, 1, spanKm / 500, spanKm * 20);
  const geo = new THREE.BufferGeometry(), pos = new Float32Array(nx * ny * 3), col = new Float32Array(nx * ny * 3), idx = [];
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) { const k = j * nx + i; pos[3 * k] = (i * step - (e - w) / 2) * kx; pos[3 * k + 2] = (j * step - (n - s) / 2) * ky;
    const c = IN[k] ? rgbOf(api.color(V[k])) : [0.9, 0.91, 0.93]; col.set(c, 3 * k); }
  for (let j = 0; j < ny - 1; j++) for (let i = 0; i < nx - 1; i++) { const a = j * nx + i, b = a + 1, c = a + nx, d = c + 1; if (IN[a] && IN[b] && IN[c]) idx.push(a, c, b); if (IN[b] && IN[c] && IN[d]) idx.push(b, c, d); }
  geo.setIndex(idx); geo.setAttribute('position', new THREE.BufferAttribute(pos, 3)); geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
  const mesh = new THREE.Mesh(geo, new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide })); scene.add(mesh);
  const setMode = m => { for (let k = 0; k < nx * ny; k++) pos[3 * k + 1] = !IN[k] ? 0 : (m !== 'pm' ? Z[k] / 1000 * exag : 0) + (m !== 'terrain' ? V[k] * pmScale : 0);
    geo.attributes.position.needsUpdate = true; geo.computeVertexNormals(); geo.computeBoundingSphere(); draw(); };

  // orbit
  let az = -0.35, el = 0.72, dist = spanKm * 1.35; const tgt = new THREE.Vector3(0, 0, 0);
  const place = () => { cam.position.set(tgt.x + dist * Math.cos(el) * Math.sin(az), tgt.y + dist * Math.sin(el), tgt.z + dist * Math.cos(el) * Math.cos(az)); cam.lookAt(tgt); };
  const size = () => { const r = cEl.getBoundingClientRect(); renderer.setSize(r.width, r.height, false); renderer.domElement.style.width = r.width + 'px'; renderer.domElement.style.height = r.height + 'px'; cam.aspect = r.width / Math.max(1, r.height); cam.updateProjectionMatrix(); };
  const draw = () => { place(); renderer.render(scene, cam); };
  const ptrs = new Map(); let pinch0 = 0;
  const cv = renderer.domElement; cv.style.touchAction = 'none';
  cv.addEventListener('pointerdown', ev => { cv.setPointerCapture(ev.pointerId); ptrs.set(ev.pointerId, [ev.clientX, ev.clientY]); });
  cv.addEventListener('pointerup', ev => { ptrs.delete(ev.pointerId); pinch0 = 0; }); cv.addEventListener('pointercancel', ev => { ptrs.delete(ev.pointerId); pinch0 = 0; });
  cv.addEventListener('pointermove', ev => { const p = ptrs.get(ev.pointerId); if (!p) return;
    if (ptrs.size === 1) { az -= (ev.clientX - p[0]) * 0.006; el = Math.min(1.45, Math.max(0.12, el + (ev.clientY - p[1]) * 0.005)); }
    ptrs.set(ev.pointerId, [ev.clientX, ev.clientY]);
    if (ptrs.size === 2) { const [a, b] = [...ptrs.values()], d = Math.hypot(a[0] - b[0], a[1] - b[1]); if (pinch0) dist = Math.min(spanKm * 4, Math.max(spanKm * 0.15, dist * pinch0 / d)); pinch0 = d; }
    draw(); });
  cv.addEventListener('wheel', ev => { ev.preventDefault(); dist = Math.min(spanKm * 4, Math.max(spanKm * 0.15, dist * Math.exp(ev.deltaY * 0.001))); draw(); }, { passive: false });
  const onR = () => { size(); draw(); }; window.addEventListener('resize', onR);
  let mode = 'both';
  box.querySelectorAll('[data-m]').forEach(b => b.onclick = () => { mode = b.dataset.m; box.querySelectorAll('[data-m]').forEach(x => x.setAttribute('aria-pressed', String(x === b))); setMode(mode); });
  const close = () => { window.removeEventListener('resize', onR); document.removeEventListener('keydown', esc); renderer.dispose(); geo.dispose(); box.remove(); };
  const esc = ev => { if (ev.key === 'Escape') close(); }; document.addEventListener('keydown', esc);
  box.querySelector('.v3d-x').onclick = close;
  box.querySelector('.v3d-save').onclick = () => { draw();
    const src = renderer.domElement, W = src.width, Hh = src.height, sc = W / 1000, out = document.createElement('canvas'); out.width = W; out.height = Hh + Math.round(70 * sc);
    const g = out.getContext('2d'); g.fillStyle = '#ffffff'; g.fillRect(0, 0, out.width, out.height); g.drawImage(src, 0, 0);
    g.fillStyle = '#0f172a'; g.font = `600 ${Math.round(20 * sc)}px system-ui, sans-serif`; g.fillText(`SEA-HAF · PM2.5 · ${api.time} · ${api.area}`, 14 * sc, 30 * sc);
    g.font = `${Math.round(13 * sc)}px system-ui, sans-serif`; g.fillText(api.title + ' · ' + ({ terrain: T('terrain', 'ภูมิประเทศ'), pm: T('height = PM2.5', 'ความสูง = ค่าฝุ่น'), both: T('terrain + PM2.5 height', 'ภูมิประเทศ + ความสูงตามค่าฝุ่น') }[mode]), 14 * sc, 52 * sc);
    let x = 14 * sc; const y = Hh + 16 * sc;
    for (const [v, l] of api.legend) { g.fillStyle = api.color(v); g.fillRect(x, y, 22 * sc, 14 * sc); g.fillStyle = '#0f172a'; g.fillText(l, x + 28 * sc, y + 12 * sc); x += (34 + g.measureText(l).width / sc) * sc; }
    g.fillStyle = '#64748b'; g.font = `${Math.round(11 * sc)}px system-ui, sans-serif`;
    g.fillText(T('PM2.5 µg/m³ · CAMS corrected with monitors and sensors · terrain: AWS Terrain Tiles · sea-haf.pages.dev', 'PM2.5 µg/m³ · CAMS ปรับแก้ด้วยสถานีตรวจวัดและเซนเซอร์ · ภูมิประเทศ: AWS Terrain Tiles · sea-haf.pages.dev'), 14 * sc, y + 42 * sc);
    out.toBlob(bl => { const a = document.createElement('a'); a.href = URL.createObjectURL(bl); a.download = api.file; document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000); }, 'image/png'); };
  size(); if (cam.aspect < 1) dist = dist / Math.pow(cam.aspect, 0.9);   // a narrow (phone) screen: step back so the whole area fits
  setMode(mode);
  return { close, nx, ny, step, inside: IN.reduce((a, v) => a + v, 0) };
}
