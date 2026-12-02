// 3-D view of the PM2.5 map (prototype, owner 2 Dec 2026; developer page only for now).
// The field shown is the page's own map for the hour on the time bar (api.sample → the same totalAtFast the 2-D map draws), cut to
// the "Area shown" setting, on the page's terrain grid. The land is drawn in 3-D in earth colours (elevation ×exag, shaded), and the
// PM2.5 as a see-through haze lying over it (owner, 2 Dec 2026: "the dust above the surface, as over real ground"): a few stacked
// sheets that follow the ground, coloured by the PM2.5 band, thicker and more opaque where PM2.5 is higher, so haze pooling in the
// valleys shows between the hills. Modes: haze over terrain, or terrain coloured by PM2.5 (the haze laid on the ground).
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
    <span class="v3d-modes">${[['haze', T('Haze over the land', 'ฝุ่นลอยเหนือพื้นดิน')], ['ground', T('Colour on the ground', 'สีฝุ่นบนพื้นดิน')]].map(([k, l], i) => `<button type="button" data-m="${k}" aria-pressed="${i === 0}">${l}</button>`).join('')}</span>
    <button type="button" class="v3d-save">${T('Save image', 'บันทึกภาพ')}</button><button type="button" class="v3d-x" aria-label="${T('Close', 'ปิด')}">×</button></div>
    <div class="v3d-c"></div><div class="v3d-leg"></div><div class="v3d-note">${T('Drag to turn, scroll or pinch to zoom. The haze is coloured by PM2.5 and grows thicker where it is higher; its height is drawn for the eye, not measured. The map grid is about 3–5 km: valleys and hills are real, streets and buildings are not in the data.', 'ลากเพื่อหมุน เลื่อนหรือถ่างนิ้วเพื่อซูม ชั้นฝุ่นมีสีตามค่า PM2.5 และหนาขึ้นตามค่าฝุ่น ความสูงของชั้นฝุ่นวาดเพื่อให้มองเห็น ไม่ใช่ค่าที่วัดได้ แผนที่มีความละเอียดราว 3–5 กม. หุบเขาและภูเขาเป็นของจริง แต่ข้อมูลไม่มีถนนหรืออาคาร')}</div>`;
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
  const exag = spanKm / 30 / 2.5;   // the highest hills (about 2.5 km) a thirtieth of the width
  // haze: NL sheets over the ground; the lowest a little above it, the stack thicker where PM2.5 is higher (as a haze layer deepens),
  // each sheet see-through so the land shows below clean air and fades under dense haze
  // clean air (below about 10 µg/m³) is almost clear, so the land shows as it is; the haze turns dense towards 80 µg/m³ and above
  const NL = 5, lift0 = 0.1 * exag, cl = x => Math.max(0, Math.min(1, x)), depth = v => (0.3 + cl(v / 100) * 2.4) * exag, alpha = v => 0.01 + 0.26 * cl((v - 10) / 70);
  const hazeRGB = v => rgbOf(api.color(v)).map(x => 0.7 * x + 0.3 * 0.92);   // the band colour, a little milky, as haze looks

  const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true }); renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));
  cEl.appendChild(renderer.domElement);
  const scene = new THREE.Scene(); scene.background = new THREE.Color(0xf4f6f8);
  scene.add(new THREE.HemisphereLight(0xffffff, 0x6f6a60, 0.55)); const sun = new THREE.DirectionalLight(0xffffff, 0.9); sun.position.set(-1, 1.4, 0.6); scene.add(sun);   // a low sun from the north-west: the relief stands out
  const cam = new THREE.PerspectiveCamera(35, 1, spanKm / 500, spanKm * 20);
  // earth colours by elevation: lowland green, hills olive and brown, the highest peaks pale
  const EARTH = [[0, [0.56, 0.67, 0.45]], [200, [0.62, 0.70, 0.48]], [600, [0.55, 0.58, 0.40]], [1200, [0.58, 0.50, 0.38]], [1800, [0.66, 0.60, 0.52]], [2600, [0.86, 0.84, 0.80]]];
  const earth = z => { for (let q = 1; q < EARTH.length; q++) if (z <= EARTH[q][0]) { const [z0, a] = EARTH[q - 1], [z1, b] = EARTH[q], f = (z - z0) / (z1 - z0); return a.map((x, i) => x + (b[i] - x) * f); } return EARTH.at(-1)[1]; };
  const idx = []; for (let j = 0; j < ny - 1; j++) for (let i = 0; i < nx - 1; i++) { const a = j * nx + i, b = a + 1, c = a + nx, d = c + 1; if (IN[a] && IN[b] && IN[c]) idx.push(a, c, b); if (IN[b] && IN[c] && IN[d]) idx.push(b, c, d); }
  const xz = (pos, k) => { const i = k % nx, j = (k / nx) | 0; pos[3 * k] = (i * step - (e - w) / 2) * kx; pos[3 * k + 2] = (j * step - (n - s) / 2) * ky; };
  const ground = k => IN[k] ? Z[k] / 1000 * exag : 0;
  // the land
  const gPos = new Float32Array(nx * ny * 3), gCol = new Float32Array(nx * ny * 3), pmCol = new Float32Array(nx * ny * 3), eCol = new Float32Array(nx * ny * 3);
  for (let k = 0; k < nx * ny; k++) { xz(gPos, k); gPos[3 * k + 1] = ground(k); eCol.set(IN[k] ? earth(Z[k]) : [0.9, 0.91, 0.93], 3 * k); pmCol.set(IN[k] ? rgbOf(api.color(V[k])) : [0.9, 0.91, 0.93], 3 * k); }
  const geo = new THREE.BufferGeometry(); geo.setIndex(idx); geo.setAttribute('position', new THREE.BufferAttribute(gPos, 3)); geo.setAttribute('color', new THREE.BufferAttribute(gCol, 3)); geo.computeVertexNormals();
  scene.add(new THREE.Mesh(geo, new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide })));
  // the haze sheets (colour by PM2.5 band, alpha per vertex: RGBA colours, three.js r127+)
  const sheets = [];
  for (let L = 0; L < NL; L++) {
    const p = new Float32Array(nx * ny * 3), c = new Float32Array(nx * ny * 4);
    for (let k = 0; k < nx * ny; k++) { xz(p, k); if (!IN[k]) continue; p[3 * k + 1] = ground(k) + lift0 + depth(V[k]) * L / (NL - 1);
      const rgb = hazeRGB(V[k]); c.set([rgb[0], rgb[1], rgb[2], alpha(V[k]) * (1 - 0.35 * L / (NL - 1))], 4 * k); }
    const g = new THREE.BufferGeometry(); g.setIndex(idx); g.setAttribute('position', new THREE.BufferAttribute(p, 3)); g.setAttribute('color', new THREE.BufferAttribute(c, 4));
    const m = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false, side: THREE.DoubleSide }));
    m.renderOrder = 1 + L; scene.add(m); sheets.push(m); }
  const setMode = m => { gCol.set(m === 'ground' ? pmCol : eCol); geo.attributes.color.needsUpdate = true; for (const h of sheets) h.visible = m === 'haze'; draw(); };

  // orbit
  let az = -0.35, el = 0.62, dist = spanKm * 1.35; const tgt = new THREE.Vector3(0, 0, 0);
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
  let mode = 'haze';
  box.querySelectorAll('[data-m]').forEach(b => b.onclick = () => { mode = b.dataset.m; box.querySelectorAll('[data-m]').forEach(x => x.setAttribute('aria-pressed', String(x === b))); setMode(mode); });
  const close = () => { window.removeEventListener('resize', onR); document.removeEventListener('keydown', esc); renderer.dispose(); geo.dispose(); box.remove(); };
  const esc = ev => { if (ev.key === 'Escape') close(); }; document.addEventListener('keydown', esc);
  box.querySelector('.v3d-x').onclick = close;
  box.querySelector('.v3d-save').onclick = () => { draw();
    const src = renderer.domElement, W = src.width, Hh = src.height, sc = W / 1000, out = document.createElement('canvas'); out.width = W; out.height = Hh + Math.round(70 * sc);
    const g = out.getContext('2d'); g.fillStyle = '#ffffff'; g.fillRect(0, 0, out.width, out.height); g.drawImage(src, 0, 0);
    g.fillStyle = '#0f172a'; g.font = `600 ${Math.round(20 * sc)}px system-ui, sans-serif`; g.fillText(`SEA-HAF · PM2.5 · ${api.time} · ${api.area}`, 14 * sc, 30 * sc);
    g.font = `${Math.round(13 * sc)}px system-ui, sans-serif`; g.fillText(api.title + ' · ' + ({ haze: T('PM2.5 as haze over the land', 'ฝุ่นลอยเหนือพื้นดิน'), ground: T('PM2.5 coloured on the ground', 'สีฝุ่นบนพื้นดิน') }[mode]), 14 * sc, 52 * sc);
    let x = 14 * sc; const y = Hh + 16 * sc;
    for (const [v, l] of api.legend) { g.fillStyle = api.color(v); g.fillRect(x, y, 22 * sc, 14 * sc); g.fillStyle = '#0f172a'; g.fillText(l, x + 28 * sc, y + 12 * sc); x += (34 + g.measureText(l).width / sc) * sc; }
    g.fillStyle = '#64748b'; g.font = `${Math.round(11 * sc)}px system-ui, sans-serif`;
    g.fillText(T('PM2.5 µg/m³ · CAMS corrected with monitors and sensors · terrain: AWS Terrain Tiles · sea-haf.pages.dev', 'PM2.5 µg/m³ · CAMS ปรับแก้ด้วยสถานีตรวจวัดและเซนเซอร์ · ภูมิประเทศ: AWS Terrain Tiles · sea-haf.pages.dev'), 14 * sc, y + 42 * sc);
    out.toBlob(bl => { const a = document.createElement('a'); a.href = URL.createObjectURL(bl); a.download = api.file; document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000); }, 'image/png'); };
  size(); if (cam.aspect < 1) dist = dist / Math.pow(cam.aspect, 0.9);   // a narrow (phone) screen: step back so the whole area fits
  setMode(mode);
  return { close, nx, ny, step, inside: IN.reduce((a, v) => a + v, 0) };
}
