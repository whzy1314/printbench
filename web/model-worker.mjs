import {parseModel} from './viewer.mjs';

self.onmessage = async ({data:{name, data, upload}}) => {
  try {
    self.postMessage({mesh:await parseModel(name, data, {upload})});
  } catch (error) {
    self.postMessage({error:error.message || 'Could not read this model.'});
  }
};
