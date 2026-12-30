import {Zip, Folder, MemorySink, writeText} from './archive.mjs';
import {csv, gallery} from './catalog.mjs';

export const sleep = ms => new Promise(ok=>setTimeout(ok,ms));
export function connect(tabId,disconnected) {
  const port=chrome.tabs.connect(tabId,{name:'shelfpack-1',frameId:0});
  let pending=null, closed=false;
  const lost=()=>Object.assign(Error('The Library connection closed. Open Library and click Shelfpack again.'),{detached:true});
  port.onDisconnect.addListener(()=>{
    void chrome.runtime.lastError;
    closed=true;
    pending?.reject(lost());
    pending=null;
    disconnected();
  });
  port.onMessage.addListener(reply=>{
    const p=pending;
    if (!p) return;
    pending=null;
    if (reply.error) p.reject(Object.assign(Error(reply.error),{status:reply.status,delay:reply.delay}));
    else p.resolve(reply.value);
  });
  return function call(op,params={}) {
    return new Promise((resolve,reject)=>{
      if (closed) return reject(lost());
      if (pending) return reject(Error('Another transfer is in progress.'));
      const timer=setTimeout(()=>{
        closed=true; pending=null; port.disconnect(); disconnected(); reject(lost());
      },300000);
      pending={resolve:value=>{clearTimeout(timer);resolve(value);},reject:e=>{clearTimeout(timer);reject(e);}};
      try {port.postMessage({op,...params});} catch {pending.reject(lost());pending=null;}
    });
  };
}

export async function retry(work,controls) {
  for (let attempt=0;;attempt++) {
    try {return await work();}
    catch(e) {
      const network=e.status===598; // library.js: the request never completed
      if (network && globalThis.navigator?.onLine===false && !controls.stop) {
        controls.note('No internet · waiting to continue');
        while (globalThis.navigator.onLine===false && !controls.stop) await sleep(500);
        if (controls.stop) throw e;
        await sleep(1500);
        await controls.ready();
        if (controls.stop) throw e;
        attempt=-1;
        continue;
      }
      if (attempt>=(network ? 6 : 2) || !(e.status===429 || e.status>=500 || e.status===408) || controls.stop) throw e;
      const wait=network ? Math.min(60000,2000*(2**attempt)) :
        Math.max(e.delay||0,(e.status===429 ? 15000 : 1600)*(2**attempt));
      if (wait>120000) throw e;
      controls.note((e.status===429?'Rate limit':'Connection interrupted')+' · retry in '+Math.ceil(wait/1000)+' s');
      const until=Date.now()+wait;
      while (Date.now()<until && !controls.stop) await sleep(Math.min(250,until-Date.now()));
      if (controls.stop) throw e;
      await controls.ready();
      if (controls.stop) throw e;
    }
  }
}

export function downloadBlob(blob,name) {
  const url=URL.createObjectURL(blob), a=document.createElement('a');
  a.href=url; a.download=name; document.body.append(a); a.click(); a.remove();
  setTimeout(()=>URL.revokeObjectURL(url),120000);
}
export async function chooseDestination(mode,files) {
  const stem='ChatGPT-Library-'+new Date().toISOString().slice(0,19).replace(/[T:]/g,'-');
  if (mode==='folder') {
    const parent=await window.showDirectoryPicker({mode:'readwrite'});
    const name=stem+'-'+crypto.randomUUID().slice(0,6);
    try {
      await parent.getDirectoryHandle(name);
      throw Error('A folder with this name exists. Please try again.');
    } catch (e) { if(e.name!=='NotFoundError') throw e; }
    return {out:new Folder(await parent.getDirectoryHandle(name,{create:true})),name};
  }
  if (window.showSaveFilePicker) {
    const handle=await window.showSaveFilePicker({suggestedName:stem+'.zip',
      types:[{description:'ZIP archive',accept:{'application/zip':['.zip']}}]});
    return {out:new Zip(await handle.createWritable()), name:handle.name};
  }
  if (files.reduce((s,f)=>s+(f.size||0),0)>380*1024**2) throw Error('Choose a smaller batch or use a browser with the native file picker.');
  return {out:new Zip(new MemorySink(blob=>downloadBlob(blob,stem+'.zip'))),name:stem+'.zip',browserSave:true};
}
function bytes(block) {
  if (Uint8Array.fromBase64) return Uint8Array.fromBase64(block);
  const s=atob(block), data=new Uint8Array(s.length);
  for(let i=0;i<s.length;i++) data[i]=s.charCodeAt(i);
  return data;
}
async function copyOne(out,row,call,controls) {
  const info=await call('open',{ref:row.ref});
  await out.begin(row.path,row.date);
  let length=0;
  try {
    for (;;) {
      const part=await call('chunk');
      if (part.done) break;
      const data=bytes(part.block);
      if (data.length) await out.write(data);
      length+=data.length;
      controls.bytes(length,info.expected);
    }
    if ((info.expected!=null && info.expected!==length) || (length===0 && row.size!==0 && info.expected!==0))
      throw Object.assign(Error('The original download was incomplete.'),{status:502});
    await out.commit();
  } catch(e) {
    await out.rollback();
    throw e;
  }
  row.written=length;
  row.mime=info.mime||row.mime;
  row.status='Saved';
}

// Problems with one file must not end the export. A long unbroken run of failures
// still does, so a blocked account or changed site is not sent endless requests.
const fileProblems=new Set([400,403,404,409,410,422]);
const maxFileProblems=10, maxOtherProblems=3;
// Files that failed earlier go last, so a repeat export always reaches new files first.
export function failedLast(files,failedBefore) {
  return [...files.filter(f=>!failedBefore.has(f.ref)),...files.filter(f=>failedBefore.has(f.ref))];
}

// Each remote failure is reported. A local write failure invalidates the run.
export async function exportSelection(out,files,call,controls) {
  const rows=files.map(f=>({...f,status:'Not attempted'}));
  let saved=0, failed=0, consecutive=0, otherConsecutive=0, reason='';
  try {
    for (const row of rows) {
      await controls.ready();
      if (controls.stop) { reason='Stopped early.'; break; }
      controls.file(row,saved,failed);
      try {
        await retry(()=>copyOne(out,row,call,controls),controls);
        saved++; consecutive=otherConsecutive=0;
      } catch(e) {
        if (!('status' in e || e.detached)) throw e;
        row.status='Failed'; row.error=e.message;
        failed++; consecutive++;
        otherConsecutive=fileProblems.has(e.status) ? 0 : otherConsecutive+1;
        if (e.detached || e.status===401 || e.status===429 || otherConsecutive>=maxOtherProblems ||
            consecutive>=maxFileProblems) reason=e.message;
      }
      controls.count(saved,failed);
      if (reason) break;
      if (saved+failed<rows.length && !controls.stop) await sleep(350);
    }
    controls.note('Writing the index…');
    if (saved) {
      await writeText(out,'files.csv',csv(rows));
      await writeText(out,'index.html',gallery(rows));
      await out.finish();
    } else await out.abort();
    return {saved,failed,rows,reason};
  } catch(e) {
    await out.abort().catch(()=>{});
    throw e;
  }
}
