import {app, el, link} from './api.mjs';

const params=new URLSearchParams(window.location.search);
try {
  if(params.has('project')){
    const {detail}=await import('./detail.mjs');
    await detail(params.get('project'),params.get('revision'),params.get('compare'));
  } else {
    const {library}=await import('./library.mjs');
    await library(params);
  }
} catch(error) {
  app.replaceChildren(el('h1','Unable to load workspace'),el('p',error.message),link('Return to library','/'));
}
