export function human(n) {
  if (n == null) return '—';
  if (!n) return '0 B';
  const i=Math.min(5,Math.floor(Math.log(n)/Math.log(1024)));
  return (n/1024**i).toLocaleString('en',{maximumFractionDigits:i ? 1 : 0})+' '+['B','KB','MB','GB','TB','PB'][i];
}
function safe(s) {
  // Broken emoji halves would make encodeURIComponent throw while writing the index.
  let a = String(s).toWellFormed().normalize('NFC').replace(/[<>:"/\\|?*\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g,'_')
    .trim().replace(/[. ]+$/g,'');
  if (!a || /^\.+$/.test(a)) a='_';
  if (/^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])([ .]|$)/i.test(a)) a='_'+a;
  if (a.startsWith('.')) a='_'+a;
  return a;
}
const utf8=new TextEncoder();
function cut(s,n) {
  if (utf8.encode(s).length<=n) return s;
  let result='', bytes=0;
  for (const c of s) {
    bytes+=utf8.encode(c).length;
    if (bytes>n) break;
    result+=c;
  }
  return result;
}
function unique(names,raw) {
  const clean=safe(raw), ext=clean.match(/\.[a-zA-Z0-9_-]{1,15}$/)?.[0] || '';
  const stem=clean.slice(0,clean.length-ext.length);
  const first=(cut(stem,180-ext.length)+ext).toLowerCase();
  for (let i=names.get(first)||1;;i++) {
    const ending=(i>1 ? ' ('+i+')' : '')+ext;
    const value=cut(stem,180-ending.length).replace(/[. ]+$/g,'')+ending;
    const lower=value.toLowerCase();
    if (!names.has(lower)) { names.set(lower,2); names.set(first,i+1); return value; }
  }
}
function when(v) {
  if (v == null || v==='') return '';
  if (typeof v==='string' && /^\d+(\.\d+)?$/.test(v)) v=Number(v);
  const d=new Date(typeof v==='number' && v<1e11 ? v*1000 : v);
  return Number.isFinite(+d) ? d.toISOString() : '';
}
export function typeOf(file) {
  const name=file.name.toLowerCase(), mime=file.mime || '';
  if (/^image\//.test(mime) || /\.(png|jpe?g|gif|bmp|tiff?|webp|svg|avif|heif|heic|ico)$/.test(name)) return 'Images';
  if (/^video\//.test(mime) || /\.(mp4|mov|avi|mkv|webm|m4v)$/.test(name)) return 'Videos';
  if (/^audio\//.test(mime) || /\.(mp3|wav|flac|m4a|ogg|aac)$/.test(name)) return 'Audio';
  if (/pdf/.test(mime) || /\.pdf$/.test(name)) return 'PDFs';
  if (/\.(xlsx?|csv|tsv|ods|xlsm)$/.test(name) || /spreadsheet|excel/.test(mime)) return 'Spreadsheets';
  if (/\.(docx?|pptx?|md|txt|rtf|odt|odp|pages|key)$/.test(name) || /word|presentation|text\/plain/.test(mime)) return 'Documents';
  return 'Other';
}
export function prepare(files,folders) {
  const root={names:new Map(),children:new Map()};
  let unresolved=0;
  for (const f of files) {
    let parts=(f.parts||[]).map(name=>({name,key:'name:'+name}));
    if (!parts.length) {
      let parent=f.parent;
      const seen=new Set();
      while (parent && parts.length<60 && !seen.has(parent)) {
        seen.add(parent);
        const dir=folders.get(parent);
        if (!dir) { parts.unshift({name:'Folder '+parent.slice(-10),key:parent}); unresolved++; break; }
        parts.unshift({name:dir.name,key:parent});
        parent=dir.parent;
      }
    }
    const path=['Files'];
    let level=root;
    for (const {key,name} of parts) {
      if (!level.children.has(key)) level.children.set(key,{name:unique(level.names,name),children:new Map(),names:new Map()});
      level=level.children.get(key);
      path.push(level.name);
    }
    path.push(unique(level.names,f.name));
    f.path=path.join('/');
    f.folder=path.slice(1,-1).join(' / ');
    f.date=when(f.date);
    f.kind=typeOf(f);
    f.match=(f.name+' '+f.path+' '+f.source).toLowerCase();
  }
  return unresolved;
}

// Cursor pagination and folder traversal. Duplicate rows never produce a second file.
export async function scanCatalog(page,onPage=()=>{},stop=()=>false) {
  const queue=[''], queued=new Set(queue), folders=new Map(), seen=new Map(), warnings=[];
  let skipped=0, pages=0, stopped=false, expected=0;
  outer: for (const folder of queue) {
    let cursor=null;
    const cursors=new Set();
    do {
      if (stop()) {stopped=true; break outer;}
      const key=JSON.stringify(cursor);
      if (cursors.has(key)) {warnings.push('A page repeated. Some entries may be missing.'); break;}
      cursors.add(key);
      let result;
      try { result=await page(folder,cursor); }
      catch(e) {
        if (!seen.size || e.status===401 || e.detached) throw e;
        warnings.push('Scan incomplete. '+e.message);
        if (e.status===429 || e.status>=500 || !folder) break outer;
        break;
      }
      skipped+=result.skipped || 0;
      if (!folder && result.total>expected) expected=result.total;
      for (const d of result.directories) {
        if (!queued.has(d.key)) {folders.set(d.key,d); queued.add(d.key); queue.push(d.key);}
      }
      for (const f of result.files) {
        const earlier=seen.get(f.ref);
        if (!earlier || (!earlier.parts?.length && f.parts?.length)) seen.set(f.ref,f);
      }
      onPage(++pages,seen.size,folders.size);
      if (result.missingCursor) warnings.push('The next page was unavailable. Check your file count.');
      cursor=result.cursor;
    } while (cursor!=null && cursor!=='');
  }
  if (stopped) warnings.push('Scan stopped early. Only items found so far are shown.');
  const files=[...seen.values()];
  if (!stopped && expected>files.length+skipped+folders.size) warnings.push('ChatGPT reported more items than the scan found. Compare the count before relying on this export.');
  const missing=prepare(files,folders);
  if (missing) warnings.push(missing.toLocaleString()+' files use a folder ID because no folder name was supplied.');
  if (skipped) warnings.push(skipped.toLocaleString()+' entries were skipped, including unsupported or unavailable items.');
  return {files,warnings:[...new Set(warnings)],pages};
}

const html=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
const csvField=v=>{
  let s=String(v??'');
  if (/^\s*[=+@\-＝＋－＠]|^[\r\n\t]/.test(s)) s="'"+s;
  return '"'+s.replaceAll('"','""')+'"';
};
export function csv(rows) {
  return '\ufeff'+[['Original name','Saved path','Type','Bytes','Created (UTC)','Source','Status','Details'],
    ...rows.map(f=>[f.name,f.status==='Saved'?f.path:'',f.mime,f.written??f.size,f.date,f.source,f.status,f.error])]
    .map(row=>row.map(csvField).join(',')).join('\r\n')+'\r\n';
}
export function gallery(rows) {
  const items=rows.filter(f=>f.status==='Saved');
  let content='';
  for (const f of items) {
    const url=html(f.path.split('/').map(encodeURIComponent).join('/'));
    const img=/\.(jpg|jpeg|png|gif|webp|bmp|avif)$/i.test(f.path);
    content+='<a href="'+url+'" download><div>'+(img?'<img loading="lazy" src="'+url+'" alt="">':html(f.kind))+
      '</div><b>'+html(f.name)+'</b><small>'+html(f.folder || 'Files')+' · '+html(human(f.written))+'</small></a>\n';
  }
  return '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">'+
    '<meta http-equiv="Content-Security-Policy" content="default-src &#39;none&#39;; img-src file:; style-src &#39;unsafe-inline&#39;; script-src &#39;unsafe-inline&#39;; base-uri &#39;none&#39;; form-action &#39;none&#39;">'+
    '<title>My Library · Shelfpack</title><style>body{background:#f7f7f2;color:#123e34;font:16px system-ui;margin:5vw}h1{font:normal 44px Georgia;margin-bottom:8px}input{width:min(100%,440px);padding:14px;border:1px solid #c6d2c8;border-radius:10px;font:inherit;margin:18px 0 30px}main{display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:18px}a{padding:10px;background:white;color:inherit;text-decoration:none;border:1px solid #dfe5df;border-radius:14px;min-width:0}a:hover{border-color:green}div{height:170px;background:#edf2ec;display:grid;place-items:center;border-radius:8px;overflow:hidden}img{width:100%;height:170px;object-fit:contain}b,small{display:block;margin:10px 6px;overflow-wrap:anywhere}small{color:#60716c}</style>'+
    '<h1>My Library</h1><p id="count">'+items.length+' files saved · '+(rows.length-items.length)+' omitted. See files.csv for details.</p>'+
    '<input aria-label="Search files" placeholder="Search files and folders" type="search"><main>'+content+'</main>'+
    '<script>const cards=document.querySelectorAll("main a");document.querySelector("input").oninput=e=>{let n=0;for(const c of cards){c.hidden=!c.textContent.toLowerCase().includes(e.target.value.trim().toLowerCase());if(!c.hidden)n++}document.querySelector("#count").textContent=n+" of "+cards.length+" files"}</script></html>';
}
