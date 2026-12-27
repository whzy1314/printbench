// All geometry is in millimetres. STL coordinates are assumed to use mm.
const orientations = [[0,1,2],[1,0,2],[0,2,1],[2,1,0],[1,2,0],[2,0,1]];
export const BOUNDS_TOLERANCE = 0.1;
export const ASSEMBLY_TRIANGLES = 50000;
export const MAX_PREVIEW_BYTES = 50 * 1024 ** 2;
export const MAX_UPLOAD_BYTES = 64 * 1024 ** 2;

export function checkModelSize(size, upload) {
  if (size > (upload ? MAX_UPLOAD_BYTES : MAX_PREVIEW_BYTES))
    throw Error(upload ? 'Upload limit: 64 MiB' : 'Preview limit: 50 MiB');
}

// Measure every vertex. The Canvas fallback and multi-file assemblies share
// a bounded mesh, while WebGL can also use the original faces.
export function meshBuilder(measureOnly = false, fullDetail = false) {
  const min = [Infinity,Infinity,Infinity], max = [-Infinity,-Infinity,-Infinity];
  let triangles = [], count = 0, step = 0;
  const chunks = [];
  function retain(face) {
    let offset = ((count-1) % ASSEMBLY_TRIANGLES)*9;
    if (!offset) chunks.push(new Float64Array(ASSEMBLY_TRIANGLES*9));
    const chunk = chunks.at(-1);
    for (const vertex of face) for (const x of vertex) chunk[offset++]=x;
  }
  const cells = new Map(), faces = new Set();
  function cell(x) {
    const index = Math.round(x / step);
    // A later part can be much larger than the one that set the grid.
    // Keep its coordinates distinct if the cell index loses precision.
    return Number.isSafeInteger(index) ? index : '@' + x;
  }
  function cluster(triangle) {
    const keys = triangle.map(p => p.map(cell).join(','));
    const [a,b,c] = keys;
    if (a === b || b === c || c === a) return;
    const face = keys.join('/');
    if (faces.has(face)) return;
    faces.add(face);
    triangles.push(keys.map((key,i) => {
      if (!cells.has(key)) cells.set(key,triangle[i]);
      return cells.get(key);
    }));
  }
  function add(triangle) {
    count++;
    for (const p of triangle) for (let i=0;i<3;i++) {
      if (!Number.isFinite(p[i])) throw Error('Nonfinite model coordinate');
      min[i] = Math.min(min[i],p[i]);
      max[i] = Math.max(max[i],p[i]);
    }
    if (measureOnly) return;
    if (fullDetail && count>ASSEMBLY_TRIANGLES) {
      // Keep the original coordinates separately from the bounded Canvas fallback.
      if (!chunks.length) chunks.push(new Float64Array(triangles.flat(2)));
      retain(triangle);
    }
    if (step) cluster(triangle);
    else triangles.push(triangle);
    while (triangles.length > ASSEMBLY_TRIANGLES) {
      const span = Math.max(...max.map((x,i) => x-min[i]));
      if (!span) {
        // All faces so far occupy one point. Defer choosing a grid.
        triangles = [];
        return;
      }
      step = Math.max(step*2, span/1024 || span);
      const prior = triangles;
      triangles = [];
      cells.clear();
      faces.clear();
      for (const face of prior) cluster(face);
    }
  }
  function finish() {
    const dimensions = max.map((x,i) => x-min[i]);
    const span = Math.hypot(...dimensions);
    if (!count || !span || !Number.isFinite(span)) throw Error('Empty or invalid model bounds');
    const center = min.map((x,i) => x+dimensions[i]/2);
    const mesh = {triangles, dimensions, center};
    if (!measureOnly && count > ASSEMBLY_TRIANGLES) mesh.sourceTriangles = count;
    if (chunks.length) {
      cells.clear();
      faces.clear();
      mesh.detail = renderBuffers(mesh,chunks);
    }
    if (!triangles.length && !mesh.detail) mesh.previewError = measureOnly ? 'Preview limit: 50 MiB.' : 'Too much detail to draw.';
    return mesh;
  }
  return {add, finish};
}

// Centre in double precision before converting to GPU coordinates. A common
// unit span keeps the depth range tight even for off-origin or tiny parts.
export function renderBuffers({triangles,center,dimensions,sourceTriangles},chunks) {
  const span=Math.hypot(...dimensions);
  const count=chunks ? sourceTriangles : triangles.length;
  const positions=new Float32Array(count*9);
  let offset=0;
  for (const chunk of chunks ?? [triangles.flat(2)]) {
    const length=Math.min(chunk.length,positions.length-offset);
    // Signed zero must hash to the same corner for smoothing and selection.
    for (let i=0;i<length;i++) positions[offset++]=Math.fround((chunk[i]-center[i%3])/span) || 0;
  }
  if (chunks) chunks.length=0;
  return {positions,normals:creaseNormals(positions)};
}

// Average only coincident corners within 40 degrees. Bound the search for
// malformed files with hundreds of thousands of faces sharing a vertex.
function creaseNormals(p) {
  const vertices=p.length/3, bits=new Uint32Array(p.buffer);
  const heads=new Int32Array(2**Math.ceil(Math.log2(vertices))).fill(-1);
  const links=new Int32Array(vertices), face=new Float32Array(vertices);
  const normals=new Float32Array(p.length), cutoff=Math.cos(40*Math.PI/180);
  function bucket(i) {
    const hash=Math.imul(bits[i],73856093)^Math.imul(bits[i+1],19349663)^Math.imul(bits[i+2],83492791);
    return (hash^(hash>>>16)) & (heads.length-1);
  }
  for (let i=0;i<p.length;i+=9) {
    const x=p[i+3]-p[i], y=p[i+4]-p[i+1], z=p[i+5]-p[i+2];
    const u=p[i+6]-p[i], v=p[i+7]-p[i+1], w=p[i+8]-p[i+2];
    const a=y*w-z*v, b=z*u-x*w, c=x*v-y*u, length=Math.sqrt(a*a+b*b+c*c)||1;
    face[i/3]=a/length;
    face[i/3+1]=b/length;
    face[i/3+2]=c/length;
    for (let j=i;j<i+9;j+=3) {
      const key=bucket(j);
      links[j/3]=heads[key];
      heads[key]=j;
    }
  }
  for (let i=0;i<p.length;i+=3) {
    const f=Math.floor(i/9)*3, x=face[f], y=face[f+1], z=face[f+2];
    let a=0,b=0,c=0,remaining=128;
    for (let j=heads[bucket(i)];j>=0 && remaining>0;j=links[j/3],remaining--) {
      if (p[i]!==p[j] || p[i+1]!==p[j+1] || p[i+2]!==p[j+2]) continue;
      const g=Math.floor(j/9)*3, u=face[g],v=face[g+1],w=face[g+2];
      if (x*u+y*v+z*w>cutoff) { a+=u; b+=v; c+=w; }
    }
    const length=Math.sqrt(a*a+b*b+c*c);
    normals[i]=length ? a/length : x;
    normals[i+1]=length ? b/length : y;
    normals[i+2]=length ? c/length : z;
  }
  return normals;
}

export function compareBounds(actual, declared, partOnly=false) {
  if (partOnly) return 'part';
  const match = orientations.findIndex(order => order.every((axis,i) =>
    Math.abs(actual[axis]-declared[i]) <= BOUNDS_TOLERANCE + Number.EPSILON*Math.abs(declared[i])));
  return match===0 ? 'match' : match>0 ? 'rotated' : 'mismatch';
}

// Physical clearance is strict. The design comparison tolerance never applies here.
export function printerFit(dimensions, build) {
  if (build.length !== 3 || !build.every(n => Number.isFinite(n) && n>0)) {
    throw Error('Enter three positive printer dimensions in mm.');
  }
  return orientations.find(order => order.every((axis,i) => dimensions[axis]<=build[i])) ?? null;
}

export function assemble(meshes,names=[]) {
  if (meshes.some(mesh=>!mesh.triangles.length)) throw Error('Too much detail to draw.');
  if (meshes.reduce((n,m)=>n+m.triangles.length,0)>ASSEMBLY_TRIANGLES) {
    throw Error('Assembly limit: 50,000 triangles');
  }
  const triangles = meshes.flatMap(mesh=>mesh.triangles);
  const min=[Infinity,Infinity,Infinity], max=[-Infinity,-Infinity,-Infinity];
  // Simplification may remove an extreme vertex. Include the original bounds.
  for (const mesh of meshes) if (mesh.sourceTriangles) for (let i=0;i<3;i++) {
    min[i]=Math.min(min[i],mesh.center[i]-mesh.dimensions[i]/2);
    max[i]=Math.max(max[i],mesh.center[i]+mesh.dimensions[i]/2);
  }
  for (const triangle of triangles) for (const v of triangle) for (let i=0;i<3;i++) {
    min[i]=Math.min(min[i],v[i]);
    max[i]=Math.max(max[i],v[i]);
  }
  const dimensions=max.map((n,i)=>n-min[i]);
  const span=Math.hypot(...dimensions);
  if (!span || !Number.isFinite(span)) throw Error('Invalid assembly bounds');
  const result = {triangles, dimensions, center:min.map((n,i)=>n+dimensions[i]/2)};
  if (meshes.length>1) result.pieces=meshes.map((mesh,i)=>({
    count:mesh.triangles.length,name:names[i],dimensions:mesh.dimensions,
  }));
  if (meshes.some(mesh=>mesh.sourceTriangles))
    result.sourceTriangles = meshes.reduce((n,m)=>n+(m.sourceTriangles ?? m.triangles.length),0);
  return result;
}

function normal([a,b,c]) {
  const x=b[0]-a[0], y=b[1]-a[1], z=b[2]-a[2];
  const u=c[0]-a[0], v=c[1]-a[1], w=c[2]-a[2];
  return [y*w-z*v,z*u-x*w,x*v-y*u];
}

export function surfaceArea(mesh) {
  if (mesh.sourceTriangles || mesh.previewError) return null;
  let area=0;
  for (const triangle of mesh.triangles) area+=Math.hypot(...normal(triangle))/2;
  return Number.isFinite(area) ? area : null;
}

function unavailable(message) {
  return {volume:null,message};
}

// Exact vertex identity avoids sealing small gaps by rounding. Each directed
// triangle (a,b,c) contributes b→c to the fan around a, and cyclically for b,c.
export function checkMesh({triangles,center,sourceTriangles}) {
  if (sourceTriangles) return unavailable('Mesh checks are limited to 50,000 source triangles.');
  if (!triangles.length) return unavailable('No triangles.');
  const vertices=new Map(), fans=[], edges=new Map();
  function index(v) {
    const key=v.join(',');
    if (!vertices.has(key)) {
      vertices.set(key,fans.length);
      fans.push(new Map());
    }
    return vertices.get(key);
  }

  let signed=0, windingError=false;
  const stride=3*triangles.length;
  for (const triangle of triangles) {
    const n=normal(triangle), area2=Math.hypot(...n);
    if (!Number.isFinite(area2)) return unavailable('Coordinates exceed the calculation range.');
    if (!area2) return unavailable('Degenerate triangle detected.');
    // Signed tetrahedra relative to a nearby origin reduce cancellation.
    const a=triangle[0];
    signed+=((a[0]-center[0])*n[0]+(a[1]-center[1])*n[1]+(a[2]-center[2])*n[2])/6;

    const ids=triangle.map(index);
    for (let i=0;i<3;i++) {
      const from=ids[i], to=ids[(i+1)%3], next=ids[(i+2)%3];
      const edge=Math.min(from,to)*stride+Math.max(from,to);
      const count=(edges.get(edge)??0)+1;
      if (count>2) return unavailable('Non-manifold edge shared by more than two faces.');
      edges.set(edge,count);
      if (fans[from].has(to)) windingError=true;
      fans[from].set(to,next);
    }
  }
  if (edges.size*2!==triangles.length*3) return unavailable('Open boundary detected. The mesh is not watertight.');
  if (windingError) return unavailable('Inconsistent triangle winding.');
  for (const fan of fans) {
    if (fan.size<3) return unavailable('Coincident opposing faces.');
    // Paired, oppositely traversed edges guarantee a permutation. More than one
    // cycle means two or more surfaces touch at just this vertex.
    const start=fan.keys().next().value;
    let seen=1;
    for (let v=fan.get(start);v!==start;v=fan.get(v)) seen++;
    if (seen!==fan.size) return unavailable('Non-manifold vertex shared by separate fans.');
  }

  const connected=new Set([0]);
  for (const v of connected) for (const adjacent of fans[v].keys()) connected.add(adjacent);
  if (connected.size!==fans.length) return unavailable('Multiple shells. Their overlap or nesting is unknown.');
  if (!Number.isFinite(signed) || !signed) return unavailable('Zero or unrepresentable volume.');
  return {volume:Math.abs(signed),message:'Watertight by edge and vertex manifold checks.'};
}
