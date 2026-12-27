import {parseModel} from './viewer.mjs';

self.onmessage = async ({data:{name, data, upload, fullDetail}}) => {
  try {
    const mesh=await parseModel(name, data, {upload,fullDetail});
    self.postMessage({mesh},mesh.detail ? [mesh.detail.positions.buffer,mesh.detail.normals.buffer] : []);
  } catch (error) {
    self.postMessage({error:error.message || 'Could not read this model.'});
  }
};
