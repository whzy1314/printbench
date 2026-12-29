import * as THREE from './three.mjs';
import {renderBuffers} from './geometry.mjs';
import {el} from './api.mjs';
import {MAX_SHELLS} from './pieces.mjs';

// A single ray, without allocating a list of every overlapping triangle hit.
function pick(group,x,y,point) {
  const inverse=group.quaternion.clone().invert();
  const origin=new THREE.Vector3(x,y,6).applyQuaternion(inverse);
  const ray=new THREE.Ray(origin.clone(),new THREE.Vector3(0,0,-1).applyQuaternion(inverse));
  const a=new THREE.Vector3(), b=a.clone(), c=a.clone(), hit=a.clone();
  let nearest=Infinity, selected=null;
  for (const part of group.children) {
    ray.origin.copy(origin).sub(part.position);
    if (part.geometry.boundingBox && !ray.intersectsBox(part.geometry.boundingBox)) continue;
    const p=part.geometry.attributes.position.array;
    for (let i=0;i<p.length;i+=9) {
      if (!ray.intersectTriangle(a.fromArray(p,i),b.fromArray(p,i+3),c.fromArray(p,i+6),false,hit)) continue;
      const distance=hit.distanceToSquared(ray.origin);
      if (distance<nearest) {
        nearest=distance;
        selected=part;
        point?.copy(hit);
      }
    }
  }
  return selected;
}

function pieceControls(group,host,canvas,viewer) {
  const select=el('select');
  select.setAttribute('aria-label','Select piece');
  select.add(new Option('All pieces ('+group.children.length+')',''));
  for (const [i,part] of group.children.entries())
    select.add(new Option('Piece '+(i+1)+(part.name ? ' · '+part.name : ''),String(i)));
  const move=el('button','Move'), isolate=el('button','Isolate'), reset=el('button','Reset pieces');
  for (const button of [move,isolate,reset]) button.type='button';
  const info=el('span');
  info.setAttribute('role','status');
  host.replaceChildren(select,move,isolate,reset,info);
  let moving=false;
  function update() {
    const part=group.selected;
    select.selectedIndex=group.children.indexOf(part)+1;
    move.setAttribute('aria-pressed',String(moving));
    move.disabled=group.solo;
    isolate.disabled=!part;
    isolate.textContent=group.solo ? 'Show all' : 'Isolate';
    canvas.classList.toggle('moving',moving);
    const size=part ? part.size.map(x=>Number(x.toFixed(3))).join(' × ')+' mm · ' : '';
    info.textContent=size+(group.solo ? 'Drag to orbit' : moving ? 'Drag a piece or use arrow keys · Preview only' :
      'Click to select · Drag to orbit');
    viewer.schedule();
  }
  function choose(part) {
    group.selected=part;
    if (!part) group.solo=false;
    update();
  }
  select.onchange=()=>choose(group.children[select.selectedIndex-1] ?? null);
  move.onclick=()=>{ moving=!moving; update(); canvas.focus({preventScroll:true}); };
  isolate.onclick=()=>{
    group.solo=!group.solo;
    moving=false;
    viewer.zoom=1;
    update();
  };
  reset.onclick=()=>{
    for (const part of group.children) part.position.set(0,0,0);
    moving=false;
    choose(null);
  };
  update();
  return {
    get focus() { return group.solo ? group.selected.size : null; },
    get moving() { return moving; },
    clear(){ moving=false; choose(null); },
    selectAt(x,y) {
      if (group.solo || !group.pixels) return false;
      const rect=canvas.getBoundingClientRect();
      choose(pick(group,(x-rect.left-rect.width/2)/group.pixels,
        ((rect.height-viewer.bottomInset)/2-y+rect.top)/group.pixels));
      return Boolean(group.selected);
    },
    translate(dx,dy) {
      if (!group.selected || !group.pixels) return;
      const delta=new THREE.Vector3(dx,-dy,0).divideScalar(group.pixels);
      delta.applyQuaternion(group.quaternion.clone().invert());
      group.selected.position.add(delta).clampLength(0,4);
      viewer.schedule();
    },
  };
}

// One context renders all previews. Visible canvases retain the grid, axes and
// comparison overlays, as well as their pixels between animation frames.
export function createRenderer() {
  const canvas=document.createElement('canvas');
  const context=canvas.getContext('webgl2',{antialias:true,alpha:true,depth:true});
  if (!context) return null;
  const renderer=new THREE.WebGLRenderer({canvas,context,alpha:true,antialias:true});
  const limit=Math.min(context.getParameter(context.MAX_RENDERBUFFER_SIZE),...context.getParameter(context.MAX_VIEWPORT_DIMS));
  const scene=new THREE.Scene();
  const camera=new THREE.OrthographicCamera(-1,1,1,-1,0.1,12);
  camera.position.z=6;
  const key=new THREE.DirectionalLight(0xffffff,2.45);
  key.position.set(-4,5,4);
  const fill=new THREE.DirectionalLight(0xe6f5ff,0.72);
  fill.position.set(4,-1,3);
  const rim=new THREE.DirectionalLight(0xe0f6ff,1.55);
  rim.position.set(3,2,-3);
  scene.add(new THREE.AmbientLight(0xffffff,0.65),key,fill,rim);
  const solid=new THREE.MeshPhongMaterial({side:THREE.DoubleSide});
  const wire=new THREE.MeshBasicMaterial({wireframe:true,depthTest:false,side:THREE.DoubleSide});
  const highlight=solid.clone(), highlightedWire=wire.clone();
  const models=new WeakMap();

  function build(mesh,pieces) {
    const group=new THREE.Group();
    group.solo=false;
    const {positions,normals}=mesh.detail ?? renderBuffers(mesh);
    let start=0;
    for (const {count,name,dimensions} of pieces ?? [{count:positions.length/9}]) {
      const end=start+count*9;
      const geometry=new THREE.BufferGeometry();
      geometry.setAttribute('position',new THREE.BufferAttribute(positions.subarray(start,end),3));
      geometry.setAttribute('normal',new THREE.BufferAttribute(normals.subarray(start,end),3));
      const part=new THREE.Mesh(geometry,solid);
      if (pieces) {
        part.name=name || '';
        geometry.computeBoundingBox();
        part.mid=geometry.boundingBox.getCenter(new THREE.Vector3());
        part.size=dimensions ?? geometry.boundingBox.getSize(new THREE.Vector3()).multiplyScalar(Math.hypot(...mesh.dimensions)).toArray();
      }
      group.add(part);
      start=end;
    }
    models.set(mesh,group);
    return group;
  }

  function controls(mesh,host,target,viewer) {
    if (mesh.pieces?.length>1 && mesh.pieces.length<=MAX_SHELLS)
      return pieceControls(build(mesh,mesh.pieces),host,target,viewer);
  }

  // File coordinates are in mm. GPU vertices are centered and scaled to a unit diagonal.
  function pinView(mesh) {
    const group=models.get(mesh);
    if (group.solo || group.children.some(part=>part.position.lengthSq())) return null;
    const span=Math.hypot(...mesh.dimensions), center=new THREE.Vector3().fromArray(mesh.center);
    const v=new THREE.Vector3();
    return {
      surface(x,y) {
        if (!pick(group,x/group.pixels,-y/group.pixels,v)) return null;
        return v.multiplyScalar(span).add(center).toArray();
      },
      project(point) {
        v.fromArray(point).sub(center).divideScalar(span).applyQuaternion(group.quaternion);
        return [v.x*group.pixels,-v.y*group.pixels];
      },
    };
  }

  function draw(ctx,mesh,{width,height,viewport,scale,yaw,pitch,color,material,wireframe}) {
    const pixels=Math.hypot(...mesh.dimensions)*scale;
    if (context.isContextLost() || !(pixels>0) || !Number.isFinite(pixels)) return false;
    const group=models.get(mesh) ?? build(mesh);
    group.pixels=pixels;
    camera.right=width/(2*pixels);
    camera.left=-camera.right;
    camera.top=viewport/(2*pixels);
    camera.bottom=camera.top-height/pixels;
    camera.updateProjectionMatrix();
    group.rotation.set(pitch-Math.PI/2,0,yaw);
    group.position.set(0,0,0);
    if (group.solo) group.position.copy(group.selected.mid).add(group.selected.position).negate().applyQuaternion(group.quaternion);
    const base=wireframe ? wire : solid, accent=wireframe ? highlightedWire : highlight;
    base.color.setRGB(color[0]/255,color[1]/255,color[2]/255,THREE.SRGBColorSpace);
    accent.color.setHex(color[0]>220 ? 0x48cfff : 0xffb547);
    solid.specular.setScalar(material==='Matte' ? 0 : material==='Metal' ? 0.58 : 0.13);
    solid.shininess=material==='Metal' ? 72 : 24;
    for (const part of group.children) {
      part.visible=!group.solo || part===group.selected;
      part.material=!group.solo && part===group.selected ? accent : base;
    }
    const w=Math.min(limit,ctx.canvas.width), h=Math.min(limit,ctx.canvas.height);
    if (Math.abs(canvas.width-w)>2 || Math.abs(canvas.height-h)>2) renderer.setSize(w,h,false);
    scene.add(group);
    try {
      renderer.render(scene,camera);
      ctx.drawImage(canvas,0,0,width,height);
      return !context.isContextLost();
    } finally {
      scene.remove(group);
    }
  }

  function dispose(mesh) {
    const group=models.get(mesh);
    if (!group) return;
    for (const part of group.children) part.geometry.dispose();
    models.delete(mesh);
    renderer.renderLists.dispose();
  }
  return {draw,dispose,controls,pinView,canvas};
}
