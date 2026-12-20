import {useEffect,useRef,useState} from 'react';
import {listen,TauriEvent} from '@tauri-apps/api/event';

type Drop = {paths:string[];position:{x:number;y:number}};

// A native drop can only populate the field under the pointer. Opening and
// checking the path still go through the normal explicit Open action.
export function useFolderDrop(enabled:boolean,onPath:(value:string)=>void){
  const input=useRef<HTMLInputElement>(null);
  const [available,setAvailable]=useState(false);
  useEffect(()=>{
    if(!enabled)return;
    let active=true;
    const listener=listen<Drop>(TauriEvent.DRAG_DROP,({payload})=>{
      const node=input.current;
      if(!active||!node||node.disabled||payload?.paths?.length!==1||!payload.position)return;
      const path=payload.paths[0];
      if(typeof path!=='string'||!path||path.length>8192||/[\u0000-\u001f]/.test(path))return;
      const scale=window.devicePixelRatio||1;
      const {x,y}=payload.position;
      const target=document.elementFromPoint(x/scale,y/scale);
      if(!target||!node.form?.contains(target))return;
      onPath(path);
      node.focus();
    });
    void listener.then(()=>{if(active)setAvailable(true);}).catch(()=>{if(active)setAvailable(false);});
    return ()=>{
      active=false;
      void listener.then(unlisten=>unlisten()).catch(()=>{/* The window may already be closed. */});
    };
  },[enabled,onPath]);
  return {input,available:enabled&&available};
}
