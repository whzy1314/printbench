export const MAX_SHELLS = 256;

function vertexHash(bits, o) {
  let x = bits[o]; if (x === 0x80000000) x = 0;
  let y = bits[o + 1]; if (y === 0x80000000) y = 0;
  let z = bits[o + 2]; if (z === 0x80000000) z = 0;
  let h = x ^ 0x9e3779b9;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b) ^ y;
  h = Math.imul(h ^ (h >>> 16), 0xc2b2ae35) ^ z;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  return h ^ (h >>> 16);
}

// Separate disconnected shells by exact shared XYZ vertex. When 2..256 shells
// exist, reorder both buffers in place by first appearance and return their
// triangle counts; otherwise leave both buffers untouched and return null.
export function splitShells(positions, normals) {
  if (!positions || !normals || positions.length !== normals.length || positions.length % 9) {
    throw Error('Matching triangle buffers required');
  }
  const count = positions.length / 9;
  if (count < 2) return null;

  const posBits = new Uint32Array(positions.buffer, positions.byteOffset, positions.length);
  const parent = new Int32Array(count).fill(-1);
  let components = count;

  const slots = new Int32Array(2 ** Math.ceil(Math.log2(6 * count))).fill(-1);
  const mask = slots.length - 1;

  function find(x) {
    let r = x;
    while (parent[r] >= 0) r = parent[r];
    while (x !== r) {
      const next = parent[x];
      parent[x] = r;
      x = next;
    }
    return r;
  }

  for (let t = 0, o = 0; t < count; t++) {
    for (let c = 0; c < 3; c++, o += 3) {
      const px = positions[o], py = positions[o + 1], pz = positions[o + 2];
      if (px !== px || py !== py || pz !== pz) continue;
      let slot = vertexHash(posBits, o) & mask;
      // A deliberately crowded hash bucket must not stall the preview.
      let probes = 0;
      while (true) {
        if (++probes > 128) return null;
        const existing = slots[slot];
        if (existing < 0) {
          slots[slot] = o;
          break;
        }
        if (positions[existing] === px && positions[existing + 1] === py && positions[existing + 2] === pz) {
          let a = find(t), b = find((existing / 9) | 0);
          if (a !== b) {
            if (parent[a] > parent[b]) { const tmp = a; a = b; b = tmp; }
            parent[a] += parent[b];
            parent[b] = a;
            components--;
          }
          break;
        }
        slot = (slot + 1) & mask;
      }
    }
    // Each remaining triangle has 3 vertices and can merge at most 3 components.
    if (components - 3 * (count - 1 - t) > MAX_SHELLS) return null;
  }

  if (components < 2 || components > MAX_SHELLS) return null;

  // Give shells stable numbers, then recycle the union-find array for destinations.
  const ids = new Map(), shell = new Uint8Array(count);
  const counts = Array(components).fill(0);
  for (let t = 0; t < count; t++) {
    const root = find(t);
    if (!ids.has(root)) ids.set(root, ids.size);
    shell[t] = ids.get(root);
    counts[shell[t]]++;
  }
  const offsets = new Int32Array(components);
  for (let i = 1; i < components; i++) offsets[i] = offsets[i-1] + counts[i-1];
  for (let t = 0; t < count; t++) parent[t] = offsets[shell[t]]++;

  // Swap whole faces in place to avoid copying two large vertex buffers.
  const buffers = [positions, normals];
  for (let i = 0; i < count; i++) {
    while (parent[i] !== i) {
      const j = parent[i];
      for (const buffer of buffers) for (let k = 0; k < 9; k++) {
        const value = buffer[i*9+k];
        buffer[i*9+k] = buffer[j*9+k];
        buffer[j*9+k] = value;
      }
      parent[i] = parent[j];
      parent[j] = j;
    }
  }
  return counts;
}
