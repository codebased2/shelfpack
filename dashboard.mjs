import {human,scanCatalog,csv} from './catalog.mjs';
import {connect,exportSelection,failedLast,chooseDestination,retry,sleep,downloadBlob} from './export.mjs';
import {savedFiles,alreadySaved} from './resume.mjs';

const $=id=>document.getElementById(id);
const show=(id,visible=true)=>$(id).hidden=!visible;
const say=(id,s)=>$(id).textContent=s;
const number=n=>n.toLocaleString('en');
const plural=n=>number(n)+' file'+(n===1?'':'s');
const mode=()=>document.querySelector('[name=format]:checked').value;
const tabId=Number(new URL(location.href).searchParams.get('tab'));
const size=10;
let call, busy=false, all=[], selected=new Set(), visible=[], page=0, task, remaining=[], reportRows=[];
const failedBefore=new Set();
const canScan=Number.isInteger(tabId) && tabId>0;

$('help').onclick=()=>$('guide').showModal();
show('folderLabel',!!window.showDirectoryPicker);
show('resumeBox',!!window.showDirectoryPicker);
show('connect',!canScan);
show('start',canScan);
window.addEventListener('beforeunload',event=>{
  if (busy) {event.preventDefault();event.returnValue=true;}
});

function controls(scanning) {
  return {
    stop:false,paused:false,
    note(message){say(scanning?'scanState':'activity',message);},
    async ready() {
      if (this.paused && !this.stop) { this.note('Paused between files.'); say('pause','Resume'); }
      while (this.paused && !this.stop) await sleep(175);
    }
  };
}
async function scan() {
  if (busy || !canScan) return;
  busy=true;
  const job=task=controls(true);
  show('introError',false); show('start',false); show('scanning');
  $('stopScan').disabled=false;
  job.note('Connecting to your Library…');
  try {
    if (!call) {
      const tab=await chrome.tabs.get(tabId).catch(()=>null);
      if (!/^https:\/\/chatgpt\.com\/(library|space)([/?#]|$)/i.test(tab?.url||''))
        throw Error('Open your Library or Space tab and click the Shelfpack extension again.');
      await chrome.scripting.executeScript({target:{tabId},world:'ISOLATED',files:['library.js']});
      call=connect(tabId,()=>{call=null;});
    }
    const request=call;
    await request('reset');
    const result=await scanCatalog(async(folder,cursor)=>{
      if (folder || cursor) await sleep(330);
      return retry(()=>request('list',{folder,cursor,hidden:$('hidden').checked}),job);
    },(pages,count)=>job.note('Page '+number(pages)+' · '+plural(count)+' found'),()=>job.stop);
    if (!result.files.length) {
      if (job.stop) return;
      throw Error('No downloadable files were found. Check the account in your Library tab. '+result.warnings.join(' '));
    }
    all=result.files;
    selected=new Set(all.map(f=>f.ref));
    $('type').replaceChildren(new Option('All types',''));
    for (const kind of [...new Set(all.map(f=>f.kind))].sort()) $('type').add(new Option(kind,kind));
    $('query').value=''; say('resumeNote','');
    say('warning',result.warnings.join(' ')); show('warning',result.warnings.length>0);
    show('outcome',false); show('intro',false); show('review');
    filter();
  } catch(e) { say('introError',e.message); show('introError'); }
  finally {
    if (call) await call('release').catch(()=>{});
    show('scanning',false); show('start'); busy=false; summary();
  }
}
$('scan').onclick=scan;
$('stopScan').onclick=()=>{task.stop=true;$('stopScan').disabled=true;task.note('Stopping after this page…');};
$('rescan').onclick=()=>{
  if (busy) return;
  all=[]; selected.clear(); failedBefore.clear(); visible=[]; remaining=[]; reportRows=[]; $('files').replaceChildren();
  show('intro');show('review',false);show('introError',false);
  window.scrollTo(0,0);
};
function filter() {
  const q=$('query').value.trim().toLowerCase(), type=$('type').value;
  visible=all.filter(f=>(!type || type===f.kind) && (!q || f.match.includes(q)));
  page=0; render();
}
function el(tag,css,text) {
  const item=document.createElement(tag);
  item.className=css;
  if (text!=null) item.textContent=text;
  return item;
}
function render() {
  const box=$('files'), first=page*size;
  box.replaceChildren();
  if (!visible.length) box.append(el('p','empty','No matching files. Try another name or file type.'));
  for (const f of visible.slice(first,first+size)) {
    const row=el('label','row'), check=el('input','');
    check.type='checkbox'; check.checked=selected.has(f.ref); check.disabled=busy;
    check.onchange=()=>{ if (check.checked) selected.add(f.ref); else selected.delete(f.ref); summary(); };
    const ext=f.name.match(/\.([a-z0-9]{1,5})$/i)?.[1]?.toUpperCase();
    const info=el('span','info');
    const title=el('b','',f.name); title.dir='auto';
    info.append(title,el('span','',[f.folder,f.date?.slice(0,10),f.source].filter(Boolean).join(' · ') || f.kind));
    row.title=f.path;
    row.append(check,el('span','glyph '+f.kind,ext||'FILE'),info,el('span','amount',human(f.size)));
    box.append(row);
  }
  $('previous').disabled=page===0; $('next').disabled=first+size>=visible.length;
  say('range',visible.length ? number(first+1)+'–'+number(Math.min(first+size,visible.length))+' of '+number(visible.length) : '0 files');
  summary();
}
function summary() {
  let total=0, unknown=0, matches=0;
  for (const f of all) if (selected.has(f.ref)) {
    if (f.size==null) unknown++; else total+=f.size;
  }
  for(const f of visible) if (selected.has(f.ref)) matches++;
  const filtered=visible.length!==all.length;
  $('checkAll').indeterminate=matches>0 && matches<visible.length;
  $('checkAll').checked=!!matches && matches===visible.length;
  $('checkAll').disabled=busy || !visible.length;
  say('matches',filtered ? number(visible.length)+' matches' : 'All '+plural(all.length));
  show('only',filtered && visible.length>0);
  say('selected',plural(selected.size)+' selected');
  say('size',unknown===selected.size && unknown ? 'Total size unavailable' : human(total)+(unknown ? ' + '+number(unknown)+' unknown sizes' : ' in original files'));
  $('save').disabled=busy || selected.size===0;
  $('clear').disabled=busy || selected.size===0;
  const zip=mode()==='zip';
  say('saveLabel',zip?'Save ZIP':'Choose folder');
  say('saveHint',zip ? (window.showSaveFilePicker ? 'For a large Library choose Folder. An interrupted folder export can be continued later.' :
    'Browser download mode. Choose less than 380 MB per batch.') : 'Creates a new subfolder with your files, gallery and CSV index.');
}
$('query').oninput=filter; $('type').onchange=filter;
document.querySelectorAll('[name=format]').forEach(r=>r.onchange=summary);
$('checkAll').onchange=()=>{
  for (const f of visible) if ($('checkAll').checked) selected.add(f.ref); else selected.delete(f.ref);
  render();
};
$('only').onclick=()=>{selected=new Set(visible.map(f=>f.ref));render();};
$('clear').onclick=()=>{selected.clear();render();};
$('resume').onclick=async()=>{
  if (busy || !all.length) return;
  let dir;
  try {dir=await window.showDirectoryPicker({mode:'read'});}
  catch(e) {if (e.name!=='AbortError') say('resumeNote',e.message); return;}
  busy=true; $('resume').disabled=true; render(); say('resumeNote','Checking your earlier export…');
  try {
    const found=await savedFiles(dir);
    const have=alreadySaved(all,found);
    for (const f of have) selected.delete(f.ref);
    say('resumeNote',!found.size ? 'No earlier export found there. Choose the ChatGPT-Library folder that contains Files.' :
      plural(have.length)+' already saved and unticked. '+plural(selected.size)+' left to download.');
  } catch(e) {say('resumeNote','Could not read that folder. '+e.message);}
  finally {busy=false; $('resume').disabled=false; render();}
};
$('previous').onclick=()=>{if(page>0) page--;render();};
$('next').onclick=()=>{if((page+1)*size<visible.length) page++;render();};
function lock(yes) {
  busy=yes;
  for (const id of ['query','type','only','rescan']) $(id).disabled=yes;
  show('options',!yes); show('progress',yes); render();
}
function result(title,message) {
  say('resultTitle',title);say('result',message);show('outcome');
  show('report',!!reportRows.length);show('retry',!!remaining.length);
}
$('save').onclick=async()=>{
  if (busy || !selected.size) return;
  const request=call;
  remaining=[]; reportRows=[]; show('outcome',false);
  if (!request) {result('Connection closed','Open your Library or Space tab and click Shelfpack again.');return;}
  const list=failedLast(all.filter(f=>selected.has(f.ref)),failedBefore), job=task=controls(false);
  $('meter').max=list.length; $('meter').value=0;
  say('count','Select a destination');say('current','');say('activity','');say('pause','Pause');
  $('stop').disabled=$('pause').disabled=true;
  job.count=(saved,failed)=>{
    $('meter').value=saved+failed;
    say('count',number(saved)+' of '+number(list.length)+' saved'+(failed?' · '+number(failed)+' failed':''));
  };
  job.file=(row,ok,failed)=>{job.count(ok,failed);say('current',row.name);job.note('Downloading…');};
  let last=0;
  job.bytes=(n,total)=>{
    if (Date.now()-last<140) return;
    last=Date.now();
    job.note(human(n)+(total?' of '+human(total):'')+' received');
  };
  lock(true);
  let writing=false;
  try {
    const dest=await chooseDestination(mode(),list);
    writing=true;
    $('stop').disabled=$('pause').disabled=false;
    const run=await exportSelection(dest.out,list,request,job);
    reportRows=run.rows;
    for (const f of run.rows) {
      if (f.status==='Failed') failedBefore.add(f.ref);
      else if (f.status==='Saved') failedBefore.delete(f.ref);
    }
    remaining=run.rows.filter(f=>f.status!=='Saved').map(f=>f.ref);
    const saved=run.saved;
    const title=!saved?'No files saved':remaining.length?'Partial export':dest.browserSave?'Download started':'Export complete';
    const detail=saved ? plural(saved)+(dest.browserSave?' sent to your browser in ':' saved in ')+dest.name+'. '+
      (mode()==='zip'?'Extract the ZIP, then open index.html. ':'Open index.html to browse. ') : '';
    result(title,detail+(remaining.length?number(remaining.length)+' still to save. ':'')+
      (run.reason || run.rows.find(f=>f.error)?.error || ''));
  } catch(e) {
    if (writing || e.name!=='AbortError') result('Could not save',e.message+' Check the destination and available disk space.');
  } finally {
    if (call) await call('release').catch(()=>{});
    lock(false);
  }
};
$('pause').onclick=()=>{
  task.paused=!task.paused;
  say('pause',task.paused?'Resume':'Pause');
  task.note(task.paused?'Pausing after this file…':'Continuing…');
};
$('stop').onclick=()=>{
  task.stop=true;task.paused=false;
  $('pause').disabled=$('stop').disabled=true;task.note('Finishing after this file…');
};
$('retry').onclick=()=>{
  if (busy) return;
  selected=new Set(remaining);
  $('query').value=$('type').value='';
  show('outcome',false); filter();
};
$('report').onclick=()=>downloadBlob(new Blob([csv(reportRows)],{type:'text/csv;charset=utf-8'}),'Shelfpack-report.csv');
