import {MAX_PREVIEW_BYTES, MAX_UPLOAD_BYTES, meshBuilder} from './geometry.mjs';
export {MAX_PREVIEW_BYTES};

// Run archive expansion and large STL scans off the UI thread. A worker lives
// only for this selection, so switching parts can also cancel the CPU work.
export async function parseModel(name, data, {upload = false, signal} = {}) {
  const size = data.size ?? data.byteLength;
  if (size > (upload ? MAX_UPLOAD_BYTES : MAX_PREVIEW_BYTES)) throw Error('Preview limit: 50 MiB');
  signal?.throwIfAborted();
  const measureOnly = size > MAX_PREVIEW_BYTES;
  if (typeof window !== 'undefined' && typeof Worker === 'function' &&
      (size > 2*1024**2 || /\.3mf$/i.test(name))) {
    const worker = new Worker(new URL('./model-worker.mjs', import.meta.url), {type:'module'});
    let abort;
    try {
      return await new Promise((resolve,reject) => {
        abort = () => reject(signal.reason);
        signal?.addEventListener('abort',abort,{once:true});
        worker.onerror = () => reject(Error('Could not read the model in this browser.'));
        worker.onmessage = ({data}) => data.error ? reject(Error(data.error)) : resolve(data.mesh);
        worker.postMessage({name,data,upload}, data instanceof ArrayBuffer ? [data] : []);
      });
    } finally {
      signal?.removeEventListener('abort',abort);
      worker.terminate();
    }
  }
  let mesh;
  if (/\.3mf$/i.test(name)) {
    const {parse3MF} = await import('./three-mf.mjs');
    mesh = await parse3MF(data instanceof Blob ? data : new Blob([data]), measureOnly);
  } else {
    mesh = parseSTL(data instanceof ArrayBuffer ? data : await data.arrayBuffer(), measureOnly);
  }
  if (mesh.previewError && !upload) throw Error(mesh.previewError);
  return mesh;
}

export function parseSTL(buffer, measureOnly = false) {
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength > (measureOnly ? MAX_UPLOAD_BYTES : MAX_PREVIEW_BYTES))
    throw Error('Preview limit: 50 MiB');
  const mesh = meshBuilder(measureOnly);
  if (buffer.byteLength >= 84) {
    const view = new DataView(buffer), count = view.getUint32(80,true);
    if (84 + count*50 === buffer.byteLength) {
      for (let i=0;i<count;i++) {
        mesh.add(Array.from({length:3},(_,v)=>Array.from({length:3},(_,a)=>view.getFloat32(96+i*50+v*12+a*4,true))));
      }
      return mesh.finish();
    }
  }
  const text = new TextDecoder('utf-8',{fatal:true}).decode(buffer).trim();
  if (!/^solid(?:\s|$)/.test(text) || !/endsolid[^\n]*$/.test(text)) throw Error('Invalid or truncated STL');
  let vertices = [], count = 0;
  for (const match of text.matchAll(/\bvertex\s+(\S+)\s+(\S+)\s+(\S+)/g)) {
    vertices.push(match.slice(1).map(Number));
    if (vertices.length === 3) {
      if (++count > 1350000) throw Error('STL triangle count limit exceeded');
      mesh.add(vertices);
      vertices = [];
    }
  }
  if (vertices.length || !count) throw Error('Invalid STL triangle count');
  return mesh.finish();
}

export const VIEWS = {
  Isometric: [-Math.PI / 4, Math.asin(1 / Math.sqrt(3))],
  Front: [0, 0],
  Top: [0, Math.PI / 2],
  Side: [-Math.PI / 2, 0],
};

export const COLORS = {
  Jade: [47, 202, 174], Sky: [103, 165, 245], Iris: [168, 145, 238],
  Amber: [249, 165, 79], Rose: [235, 120, 134], Silver: [196, 204, 214],
};
export const MATERIALS = ['Matte', 'Satin', 'Metal'];
export const VIEWER_KEY = 'printbench.viewer.v1';

export function viewerPreferences(saved) {
  return {
    color: typeof saved?.color === 'string' && Object.hasOwn(COLORS, saved.color) ? saved.color : 'Jade',
    material: MATERIALS.includes(saved?.material) ? saved.material : 'Satin',
    grid: saved?.grid !== false,
    wireframe: saved?.wireframe === true,
  };
}

// Choose a readable 1, 2 or 5 × 10ⁿ mm grid with at least 28 CSS pixels per cell.
export function gridStep(scale) {
  const minimum = 28 / scale;
  const unit = 10 ** Math.floor(Math.log10(minimum));
  return [1, 2, 5, 10].find(n => n * unit >= minimum) * unit;
}

function pixelsPerMm(width, height, zoom, span) {
  const scale = Math.min(width, height) * 0.8 * zoom / span;
  return Number.isFinite(scale) ? scale : 0;
}

export function projectTriangles(mesh, yaw, pitch, zoom, width, height,
                                 span = Math.hypot(...mesh.dimensions), wireframe = false) {
  const scale = pixelsPerMm(width, height, zoom, span);
  const cy = Math.cos(yaw), sy = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch);
  const rotate = vertex => {
    const [x, y, z] = vertex.map((c, a) => c - mesh.center[a]);
    const u = x * cy - y * sy, w = x * sy + y * cy;
    // Screen Y points down. Front looks along +Y with +Z up.
    return [u, -w * sp - z * cp, -w * cp + z * sp];
  };
  const result = [];
  for (const triangle of mesh.triangles) {
    const v = triangle.map(rotate);
    const a = v[1].map((n, i) => n - v[0][i]), b = v[2].map((n, i) => n - v[0][i]);
    const normal = [a[1]*b[2]-a[2]*b[1], a[2]*b[0]-a[0]*b[2], a[0]*b[1]-a[1]*b[0]];
    if (!wireframe && normal[2] >= 0) continue;
    // The reflected screen Y axis flips the cross product. Use the outward
    // normal for a soft upper-left key light and a narrow reflected highlight.
    const length = Math.hypot(...normal) || 1;
    const x = -normal[0]/length, y = -normal[1]/length, z = -normal[2]/length;
    const light = 0.47 + 0.57 * Math.max(0, -0.68*x - 0.52*y + 0.515*z) + 0.09*Math.max(0,-y);
    const highlight = Math.max(0, -0.31*x - 0.45*y + 0.838*z);
    const points = v.map(p => [width/2+p[0]*scale, height/2+p[1]*scale]);
    result.push({points, depth: v[0][2]+v[1][2]+v[2][2], light, highlight});
  }
  return wireframe ? result : result.sort((a, b) => a.depth - b.depth);
}

function drawGrid(ctx, width, height, scale, muted, centerY) {
  const mm = gridStep(scale), step = mm * scale;
  if (!Number.isFinite(step) || step <= 0) return;
  ctx.strokeStyle = muted;
  ctx.globalAlpha = 0.14;
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let x = (width / 2) % step; x < width; x += step) {
    ctx.moveTo(x, 0);
    ctx.lineTo(x, height);
  }
  for (let y = centerY % step; y < height; y += step) {
    ctx.moveTo(0, y);
    ctx.lineTo(width, y);
  }
  ctx.stroke();
  ctx.globalAlpha = 1;
  ctx.fillStyle = muted;
  ctx.font = '11px system-ui';
  ctx.fillText(`Grid · ${Number(mm.toPrecision(2))} mm`, 14, 22);
}

function axes(ctx, yaw, pitch, height) {
  const cx = 38, cy = height - 42;
  const c = Math.cos(yaw), s = Math.sin(yaw), p = Math.sin(pitch);
  const ends = [[c,-s*p], [-s,-c*p], [0,-Math.cos(pitch)]];
  ctx.font = '600 10px system-ui';
  ctx.textAlign = 'center';
  ends.forEach(([x,y],i) => {
    if (Math.hypot(x,y)<0.3) return;
    ctx.strokeStyle = ctx.fillStyle = ['#d75764','#209e76','#5b8de4'][i];
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(cx,cy);
    ctx.lineTo(cx+x*19,cy+y*19);
    ctx.stroke();
    ctx.fillText('XYZ'[i],cx+x*27,cy+y*27+3);
  });
}

// Ground the model without adding a false floor to the measurement grid.
function shadow(ctx, triangles) {
  let bottom = -Infinity, left = Infinity, right = -Infinity;
  for (const {points} of triangles) for (const [x,y] of points) {
    left = Math.min(left,x);
    right = Math.max(right,x);
    bottom = Math.max(bottom,y);
  }
  if (!Number.isFinite(bottom) || !(right > left)) return;
  ctx.save();
  ctx.translate((left+right)/2,bottom);
  ctx.scale((right-left)*0.59,Math.min((right-left)*0.12,38));
  const gradient = ctx.createRadialGradient(0,0,0,0,0,1);
  gradient.addColorStop(0,'rgba(10,22,28,0.24)');
  gradient.addColorStop(1,'rgba(10,22,28,0)');
  ctx.fillStyle = gradient;
  ctx.fillRect(-1,-1,2,2);
  ctx.restore();
}

// Each comparison owns a single camera, including the scale in pixels per mm.
export class STLViewer {
  constructor(canvases, preferences, bottomInset = 0) {
    this.meshes = new Map();
    this.events = new AbortController();
    this.resize = new ResizeObserver(() => this.schedule());
    // Canvas grid labels and lines use the current CSS palette.
    if (globalThis.document) {
      const redraw = () => this.schedule();
      const theme = new MutationObserver(redraw);
      theme.observe(document.documentElement, {attributes:true, attributeFilter:['data-theme']});
      const {signal} = this.events;
      matchMedia('(prefers-color-scheme: dark)').addEventListener('change', redraw, {signal});
      signal.addEventListener('abort', () => theme.disconnect(), {once:true});
    }
    this.preferences = viewerPreferences(preferences);
    this.bottomInset = bottomInset;
    this.second = canvases[1];
    this.mode = 'split';
    [this.yaw, this.pitch] = VIEWS.Isometric;
    this.zoom = 1;
    this.preset = 'Isometric';
    for (const canvas of canvases) {
      this.resize.observe(canvas);
      this.bind(canvas);
    }
  }

  bind(canvas) {
    let last;
    const on = (name, fn) => canvas.addEventListener(name, fn, {signal: this.events.signal});
    on('pointerdown', e => {
      if (!e.isPrimary) return;
      canvas.setPointerCapture(e.pointerId);
      last = [e.clientX, e.clientY];
    });
    on('pointermove', e => {
      if (!last || !e.isPrimary) return;
      this.rotate((e.clientX-last[0])*0.012, (e.clientY-last[1])*0.012);
      last = [e.clientX, e.clientY];
    });
    on('lostpointercapture', () => { last = null; });
    on('keydown', e => {
      const moves = {ArrowLeft:[-0.2,0], ArrowRight:[0.2,0], ArrowUp:[0,0.2], ArrowDown:[0,-0.2]};
      if (Object.hasOwn(moves, e.key)) {
        e.preventDefault();
        this.rotate(...moves[e.key]);
      }
      if (e.key === 'Home') {
        e.preventDefault();
        this.reset();
      }
    });
  }

  setMesh(canvas, mesh) {
    if (mesh) this.meshes.set(canvas, mesh);
    else this.meshes.delete(canvas);
    canvas.hidden = !mesh;
    this.schedule();
  }

  rotate(yaw, pitch = 0) {
    this.preset = this.transition = null;
    this.yaw += yaw;
    this.pitch += pitch;
    this.schedule();
  }

  zoomBy(factor) {
    this.zoom = Math.min(3, Math.max(0.4, this.zoom * factor));
    this.schedule();
  }

  view(name) {
    this.preset = name;
    const [yaw,pitch] = VIEWS[name];
    if (globalThis.matchMedia?.('(prefers-reduced-motion: no-preference)').matches) {
      // Take the shorter arc after an arbitrary number of turns.
      const delta = angle => Math.atan2(Math.sin(angle), Math.cos(angle));
      this.transition = {
        yaw, pitch, dy: delta(this.yaw-yaw), dp: delta(this.pitch-pitch), start: performance.now(),
      };
    } else {
      this.transition = null;
      this.yaw = yaw;
      this.pitch = pitch;
    }
    this.schedule();
  }

  reset() {
    this.zoom = 1;
    this.view('Isometric');
  }

  schedule() {
    if (this.frame !== undefined || this.events.signal.aborted) return;
    this.frame = requestAnimationFrame(time => {
      this.frame = undefined;
      if (this.transition) {
        const {yaw,pitch,dy,dp,start} = this.transition;
        const remaining = Math.min(1, Math.max(0, 1-(time-start)/220)) ** 3;
        this.yaw = yaw + dy*remaining;
        this.pitch = pitch + dp*remaining;
        if (remaining) this.schedule();
        else this.transition = null;
      }
      this.onView?.(this.preset);
      const span = Math.max(...Array.from(this.meshes.values(), mesh => Math.hypot(...mesh.dimensions)));
      for (const [canvas, mesh] of this.meshes) this.draw(canvas, mesh, span);
    });
  }

  destroy() {
    this.events.abort();
    this.resize.disconnect();
    if (this.frame !== undefined) cancelAnimationFrame(this.frame);
    this.meshes.clear();
  }

  draw(canvas, mesh, span) {
    const width = canvas.clientWidth, height = canvas.clientHeight;
    if (!width || !height) return;
    const ratio = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    const ctx = canvas.getContext('2d');
    ctx.scale(ratio, ratio);
    const {color,material,wireframe,grid} = this.preferences;
    const overlay = this.mode === 'overlay' && canvas === this.second;
    // Reserve room for the floating toolbar at the default fit.
    const viewport = Math.max(1,height - this.bottomInset);
    if (!overlay && grid) drawGrid(ctx, width, height, pixelsPerMm(width, viewport, this.zoom, span),
      getComputedStyle(canvas).color, viewport/2);
    const triangles = projectTriangles(mesh, this.yaw, this.pitch, this.zoom, width, viewport, span, wireframe);
    const tint = overlay ? (color==='Amber' ? 'Sky' : 'Amber') : color;
    if (!overlay && !wireframe) shadow(ctx, triangles);
    paintTriangles(ctx, triangles, wireframe, COLORS[tint], material);
    if (!overlay) axes(ctx, this.yaw, this.pitch, viewport);
  }
}

export function paintTriangles(ctx, triangles, wireframe = false, color = COLORS.Jade, material = 'Satin') {
  ctx.strokeStyle = `rgb(${color})`;
  ctx.lineWidth = wireframe ? 0.9 : 0.6;
  const metal = material === 'Metal';
  for (const t of triangles) {
    ctx.beginPath();
    t.points.forEach((p, i) => i ? ctx.lineTo(...p) : ctx.moveTo(...p));
    ctx.closePath();
    if (!wireframe) {
      const reflection = material === 'Matte' ? 0 : metal ? 155 * t.highlight**26 : 64 * t.highlight**9;
      const level = metal ? t.light * 1.35 - 0.31 : t.light;
      ctx.strokeStyle = ctx.fillStyle = `rgb(${color.map(n=>Math.round(n*level+reflection))})`;
      ctx.fill();
    }
    ctx.stroke();
  }
}
