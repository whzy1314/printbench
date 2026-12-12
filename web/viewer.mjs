export const MAX_PREVIEW_BYTES = 20 * 1024 * 1024;
const MAX_TRIANGLES = 50000;

export function parseSTL(buffer) {
  if (!(buffer instanceof ArrayBuffer) || buffer.byteLength > MAX_PREVIEW_BYTES) throw Error('Preview limit: 20 MiB');
  let triangles = [];
  if (buffer.byteLength >= 84) {
    const view = new DataView(buffer), count = view.getUint32(80,true);
    if (84 + count*50 === buffer.byteLength) {
      if (!count || count > MAX_TRIANGLES) throw Error('Preview limit: 50,000 triangles');
      for (let i=0;i<count;i++) {
        triangles.push(Array.from({length:3},(_,v)=>Array.from({length:3},(_,a)=>view.getFloat32(96+i*50+v*12+a*4,true))));
      }
    }
  }
  if (!triangles.length) {
    const text = new TextDecoder('utf-8',{fatal:true}).decode(buffer).trim();
    if (!/^solid(?:\s|$)/.test(text) || !/endsolid[^\n]*$/.test(text)) throw Error('Invalid or truncated STL');
    const vertices = [];
    for (const match of text.matchAll(/\bvertex\s+(\S+)\s+(\S+)\s+(\S+)/g)) {
      if (vertices.length >= MAX_TRIANGLES * 3) throw Error('Preview limit: 50,000 triangles');
      vertices.push(match.slice(1).map(Number));
    }
    if (!vertices.length || vertices.length%3) throw Error('Invalid STL triangle count');
    for(let i=0;i<vertices.length;i+=3) triangles.push(vertices.slice(i,i+3));
  }
  const min=[Infinity,Infinity,Infinity], max=[-Infinity,-Infinity,-Infinity];
  for(const triangle of triangles) for(const v of triangle) for(let a=0;a<3;a++) {
    if(!Number.isFinite(v[a])) throw Error('Nonfinite STL coordinate');
    min[a]=Math.min(min[a],v[a]); max[a]=Math.max(max[a],v[a]);
  }
  const dimensions=max.map((v,a)=>v-min[a]);
  const span = Math.hypot(...dimensions);
  if (!span || !Number.isFinite(span)) throw Error('Empty STL bounds');
  return {triangles,dimensions,center:min.map((v,a)=>v+dimensions[a]/2)};
}

export const VIEWS = {
  Isometric: [-Math.PI / 4, Math.asin(1 / Math.sqrt(3))],
  Front: [0, 0],
  Top: [0, Math.PI / 2],
  Side: [-Math.PI / 2, 0],
};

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
    const light = 0.55 + 0.4 * Math.abs((normal[0]*0.2-normal[1]*0.5+normal[2]*0.84)/(Math.hypot(...normal)||1));
    const points = v.map(p => [width/2+p[0]*scale, height/2+p[1]*scale]);
    result.push({points, depth: v[0][2]+v[1][2]+v[2][2], light});
  }
  return wireframe ? result : result.sort((a, b) => a.depth - b.depth);
}

function drawGrid(ctx, width, height, scale) {
  const mm = gridStep(scale), step = mm * scale;
  if (!Number.isFinite(step) || step <= 0) return;
  ctx.strokeStyle = '#233947';
  ctx.lineWidth = 1;
  ctx.beginPath();
  for (let x = (width / 2) % step; x < width; x += step) {
    ctx.moveTo(x, 0);
    ctx.lineTo(x, height);
  }
  for (let y = (height / 2) % step; y < height; y += step) {
    ctx.moveTo(0, y);
    ctx.lineTo(width, y);
  }
  ctx.stroke();
  ctx.fillStyle = '#a6b8c4';
  ctx.font = '12px system-ui';
  ctx.fillText(`Grid · ${Number(mm.toPrecision(2))} mm`, 12, height - 12);
}

// Each comparison owns a single camera, including the scale in pixels per mm.
export class STLViewer {
  constructor(canvases) {
    this.meshes = new Map();
    this.events = new AbortController();
    this.resize = new ResizeObserver(() => this.schedule());
    this.wireframe = false;
    this.reset();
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
    this.yaw += yaw;
    this.pitch += pitch;
    this.schedule();
  }

  zoomBy(factor) {
    this.zoom = Math.min(3, Math.max(0.4, this.zoom * factor));
    this.schedule();
  }

  view(name) {
    [this.yaw, this.pitch] = VIEWS[name];
    this.schedule();
  }

  reset() {
    this.zoom = 1;
    this.view('Isometric');
  }

  schedule() {
    if (this.frame !== undefined || this.events.signal.aborted) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = undefined;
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
    ctx.fillStyle = '#101d27';
    ctx.fillRect(0, 0, width, height);
    drawGrid(ctx, width, height, pixelsPerMm(width, height, this.zoom, span));
    const triangles = projectTriangles(mesh, this.yaw, this.pitch, this.zoom, width, height, span, this.wireframe);
    paintTriangles(ctx, triangles, this.wireframe);
  }
}

export function paintTriangles(ctx, triangles, wireframe = false) {
  ctx.strokeStyle = wireframe ? '#66dfc5' : '#144b48';
  ctx.lineWidth = 0.7;
  for (const t of triangles) {
    ctx.beginPath();
    t.points.forEach((p, i) => i ? ctx.lineTo(...p) : ctx.moveTo(...p));
    ctx.closePath();
    if (!wireframe) {
      ctx.fillStyle = `rgb(${Math.round(41*t.light)},${Math.round(204*t.light)},${Math.round(180*t.light)})`;
      ctx.fill();
    }
    ctx.stroke();
  }
}
