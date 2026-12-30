// Run with Node 22+ from any working directory. Never contacts ChatGPT.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {Zip,MemorySink,Folder,writeText} from '../archive.mjs';
import {prepare,scanCatalog,gallery,csv} from '../catalog.mjs';
import {savedFiles,alreadySaved} from '../resume.mjs';
import {retry,connect,exportSelection,failedLast} from '../export.mjs';

const read = path=>readFileSync(new URL('../'+path,import.meta.url),'utf8');
const lib=read('library.js');
const origin='https://chatgpt.com';
const url='chrome-extension://fixture/index.html';
const controls=()=>({note(){},async ready(){},bytes(){},file(){},count(){}});
const sample={library_file_id:'libfile_456',file_id:'file_123',file_name:'Résumé.txt',mime_type:'text/plain',size_bytes:5};
const json=(data,status=200)=>Response.json(data,{status});
function simulate(fetch,pathname='/library') {
  let onconnect,request,reply,disconnect;
  const chrome={runtime:{id:'fixture',getURL:path=>'chrome-extension://fixture/'+path,
    onConnect:{addListener:fn=>onconnect=fn}},tabs:{connect:(tab,{name})=>{
      onconnect({name,sender:{id:'fixture',url:url+'?tab=7'},
        onDisconnect:{addListener:fn=>disconnect=fn},onMessage:{addListener:fn=>request=fn},
        postMessage:r=>{const s=JSON.stringify(r); assert.ok(!s.includes('FAKE-SESSION'));queueMicrotask(()=>reply(JSON.parse(s)));}});
      return {onDisconnect:{addListener(){}},onMessage:{addListener:fn=>reply=fn},disconnect,
        postMessage:data=>queueMicrotask(()=>request(JSON.parse(JSON.stringify(data))))};
    }}};
  const location={origin,pathname};
  const context=vm.createContext({chrome,location,fetch,AbortController,URL,setTimeout,clearTimeout,Uint8Array,btoa});
  vm.runInContext(lib,context);
  globalThis.chrome=chrome;
  return {location,call:onconnect ? connect(7,()=>{}) : null,chrome};
}
const auth=()=>json({accessToken:'FAKE-SESSION',user:{id:'demo'}, account:{id:'example'}});
async function inspect(blob,checks) {
  const script='import zipfile,io,sys,csv\nz=zipfile.ZipFile(io.BytesIO(sys.stdin.buffer.read()))\nassert z.testzip() is None\n'+checks;
  const result=spawnSync('python3',['-c',script],{input:new Uint8Array(await blob.arrayBuffer())});
  assert.equal(result.status,0,result.stderr?.toString());
}

test('manifest grants temporary access only, all dashboard IDs exist',()=>{
  const manifest=JSON.parse(read('manifest.json'));
  assert.deepEqual(manifest.permissions,['activeTab','scripting']);
  assert.ok(!manifest.host_permissions && !manifest.content_scripts);
  const html=read('index.html');
  for(const [,key] of read('dashboard.mjs').matchAll(/(?:\$|show|say)\('([^']+)'/g))
    assert.ok(html.includes('id="'+key+'"'),key);
  for(const file of Object.values(manifest.icons)) assert.ok(read(file).length>20);
});

test('isolated bridge only runs on Library or Space and only serves scanned items',async()=>{
  let n=0;
  assert.equal(simulate(()=>n++,'/c/example').call,null);
  const {call,location}=simulate(()=>n++,'/space/files');
  await assert.rejects(call('open',{ref:'unknown'}),/not in your scan/);
  await assert.rejects(call('list',{folder:'not-a-folder'}),/Unknown folder/);
  location.pathname='/';
  await assert.rejects(call('list'),/original/);
  assert.equal(n,0);
});

test('scan, paginate, descend folders, deduplicate, export actual bytes and two indexes',async()=>{
  const seen=[];
  const {call}=simulate(async(input,init)=>{
    const u=new URL(input);
    assert.equal(u.origin,origin);
    seen.push(u.pathname);
    if(u.pathname==='/api/auth/session') return auth();
    if(u.pathname==='/backend-api/estuary/content') {
      assert.equal(init.headers?.Authorization,undefined);
      return new Response('hello');
    }
    assert.equal(init.headers.Authorization,'Bearer FAKE-SESSION');
    assert.equal(init.redirect,'error');
    if(u.pathname==='/backend-api/files/download/file_123')
      return json({file_size_bytes:5,download_url:'/backend-api/estuary/content?id=test'});
    assert.equal(u.pathname,'/backend-api/files/library');
    assert.equal(init.method,'POST');
    const req=JSON.parse(init.body);
    assert.equal(req.trashed_only,false);
    if(req.directory_id) return json({files:[{...sample,parent_directory_id:'d'}]});
    if(req.cursor==='next')return json({items:[{...sample,parent_directory_id:'d'}],has_more:false});
    return json({items:[{...sample,trashed_at:1100},{...sample,access_kind:'shared_with_me'},{type:'folder',id:'d',name:'Lab'}],next_cursor:'next'});
  });
  await call('reset');
  const {files,pages,warnings}=await scanCatalog((folder,cursor)=>call('list',{folder,cursor}));
  assert.equal(pages,3);
  assert.equal(files.length,1);
  assert.match(warnings.join(' '),/2 entries/);
  assert.equal(files[0].path,'Files/Lab/Résumé.txt');
  await call('release');
  let blob;
  const run=await exportSelection(new Zip(new MemorySink(b=>blob=b)),files,call,controls());
  assert.equal(run.saved,1);
  await call('release');
  assert.equal(seen.filter(x=>x.endsWith('/session')).length,2);
  await inspect(blob,[
    'assert z.namelist()==["Files/Lab/Résumé.txt","files.csv","index.html"]',
    'assert z.read(z.namelist()[0])==b"hello"',
    'assert "Files/Lab/R%C3%A9sum%C3%A9.txt" in z.read("index.html").decode()',
    'assert "Saved" in z.read("files.csv").decode()'
  ].join('\n'));
});

test('repeated cursor and unnamed folders generate warnings',async()=>{
  const r=await scanCatalog(async()=>({files:[{ref:'r',parent:'d',name:'x'}],directories:[],cursor:'x'}));
  assert.equal(r.pages,2);
  assert.equal(r.files.length,1);
  assert.match(r.warnings.join(' '),/repeated.*folder ID/);
});

test('safe paths and collisions, HTML and spreadsheet escaping',()=>{
  const rows=['../unsafe','résumé.txt','RÉSUMÉ.TXT','con.pdf','</script><img src=x onerror=alert(1)>','=123','a'.repeat(280)+'.png']
    .map(name=>({name,parts:['..','/root'],status:'Saved',kind:'Other'}));
  prepare(rows,new Map());
  assert.equal(new Set(rows.map(f=>f.path.toLowerCase())).size,rows.length);
  assert.ok(rows.every(f=>!f.path.split('/').includes('..') && f.path.startsWith('Files/')));
  assert.ok(rows[2].path.includes('(2)'));
  assert.match(rows[3].path,/_con/);
  assert.ok(rows.at(-1).path.endsWith('.png') && rows.at(-1).path.length<240);
  assert.ok(!gallery(rows).includes('</script><img'));
  assert.ok(csv(rows).includes("'=123"));
});

test('empty and repeated filenames produce a readable ZIP after rollback',async()=>{
  let blob;
  const out=new Zip(new MemorySink(b=>blob=b));
  await writeText(out,'one','first');
  await out.begin('partial');await out.write(new Uint8Array(10003));await out.rollback();
  await writeText(out,'empty','');await writeText(out,'two','second');
  await out.finish();
  await inspect(blob,'assert z.namelist()==["one","empty","two"]\nassert z.read("two")==b"second"');
});

test('bad links, unavailable originals and HTML sign-in pages stay out of an archive',async()=>{
  const {call}=simulate(async(input)=>{
    const u=new URL(input);
    assert.equal(u.origin,origin);
    if (u.pathname.endsWith('/session'))return auth();
    if (u.pathname.endsWith('/library'))return json({items:[sample]});
    if (u.pathname.startsWith('/api/library'))return new Response('<html>Sign in</html>',{headers:{'content-type':'text/html'}});
    return json({download_url:'https://example.org/a'});
  });
  const result=await call('list');
  await assert.rejects(call('open',{ref:result.files[0].ref}),/supported original/);
});

test('rate limit signals reported without speculative requests',async()=>{
  const {call}=simulate(async u=>u.endsWith('/session')?auth():new Response(null,{status:429,headers:{'Retry-After':'15'}}));
  await assert.rejects(call('list'),e=>e.status===429 && e.delay===15000);
});

test('midstream failure rolls back the file and reports partial success',async()=>{
  let blob,current,n;
  const out=new Zip(new MemorySink(b=>blob=b));
  const files=['one','two'].map(ref=>({name:ref,path:'Files/'+ref,ref}));
  const request=async(op,info)=>{
    if (op==='open') {n=0;current=info.ref;return {expected:3};}
    if(!n++) return {block:btoa('abc')};
    if(current==='one') throw Object.assign(Error('Missing'),{status:404});
    return {done:true};
  };
  const r=await exportSelection(out,files,request,controls());
  assert.equal(r.saved,1);assert.equal(r.failed,1);
  await inspect(blob,'assert z.namelist()==["Files/two","files.csv","index.html"]\nassert b"Failed" in z.read("files.csv")');
});

test('folder output keeps completed files and removes an incomplete file',async()=>{
  const children=new Map();
  const root={async getDirectoryHandle(){return this;},
    async getFileHandle(name,options) {
      if(!options?.create && !children.has(name)) throw new DOMException('missing','NotFoundError');
      const writer={write:async data=>children.set(name,data),close:async()=>{},abort:async()=>{}};
      return {createWritable:async()=>writer};
    },removeEntry:async name=>children.delete(name)};
  const out=new Folder(root);
  await writeText(out,'Files/one','data');
  await out.begin('Files/two');await out.write(new Uint8Array(7));await out.rollback();
  await assert.rejects(out.begin('Files/one'),/already exists/);
  assert.deepEqual([...children.keys()],['one']);
});

test('ZIP64 handles more than 65,535 entries',async()=>{
  let blob;
  const out=new Zip(new MemorySink(b=>blob=b));
  for (let i=0;i<65536;i++) {await out.begin('item'+i);await out.commit();}
  await out.finish();
  await inspect(blob,'assert len(z.namelist())==65536');
});

// Exercise the actual dashboard event handlers in a small in-memory DOM.
test('review screen scans two pages, filters and saves only selected originals',async()=>{
  const requests=[];
  const {chrome}=simulate(async(input,init)=>{
    const u=new URL(input);
    if(u.pathname.endsWith('/session')) return auth();
    if(u.pathname.endsWith('/library')) {
      const cursor=JSON.parse(init.body).cursor;
      return cursor ? json({files:[{...sample,library_file_id:'libfile_99',file_name:'notes.pdf',file_id:'file_99',mime_type:'application/pdf'}]})
        : json({files:[sample],cursor:'page-2'});
    }
    if(u.pathname.startsWith('/backend-api/files/download/')) {
      requests.push(u.pathname);
      return json({file_size_bytes:5,download_url:'/backend-api/estuary/content?id=test'});
    }
    return new Response('hello');
  });
  chrome.tabs.get=async()=>({url:origin+'/library'});
  chrome.scripting={executeScript:async d=>assert.equal(d.world,'ISOLATED')};
  class Element {
    constructor(){this.children=[];this.value='';this.hidden=false;this.checked=false;}
    replaceChildren(...children){this.children=children;}
    append(...children){this.children.push(...children);}
    add(opt){this.append(opt);}
  }
  const dom=new Map([...read('index.html').matchAll(/id="([^"]+)"/g)].map(([,id])=>[id,new Element()]));
  const get=id=>dom.get(id);
  const radio={value:'zip'};
  let zip;
  globalThis.document={getElementById:get,createElement:()=>new Element(),
    querySelector:()=>radio,querySelectorAll:()=>[radio]};
  globalThis.window={addEventListener(){},showSaveFilePicker:async()=>({name:'demo.zip',
    createWritable:async()=>new MemorySink(blob=>zip=blob)})};
  globalThis.Option=Element;
  globalThis.location={href:url+'?tab=7'};
  await import('../dashboard.mjs');
  await get('scan').onclick();
  assert.equal(get('selected').textContent,'2 files selected');
  get('query').value='notes';get('query').oninput();
  assert.equal(get('files').children.length,1);
  assert.equal(get('selected').textContent,'2 files selected');
  get('only').onclick();
  assert.equal(get('selected').textContent,'1 file selected');
  await get('save').onclick();
  assert.equal(get('resultTitle').textContent,'Export complete',get('result').textContent);
  assert.deepEqual(requests,['/backend-api/files/download/file_99']);
  await inspect(zip,'assert z.namelist()==["Files/notes.pdf","files.csv","index.html"]');
});

test('finish early keeps completed files and marks the rest as not attempted',async()=>{
  const c=controls();
  c.count=()=>{c.stop=true;};
  let blob, pending=true;
  const rows=['one','two'].map(name=>({name,path:'Files/'+name,ref:name}));
  const request=async op=>{
    if(op==='open')return {expected:3};
    if(pending){pending=false;return {block:btoa('abc')};}
    return {done:true};
  };
  const out=new Zip(new MemorySink(b=>blob=b));
  const result=await exportSelection(out,rows,request,c);
  assert.equal(result.rows[1].status,'Not attempted');
  assert.equal(result.saved,1);
  await inspect(blob,'assert b"Not attempted" in z.read("files.csv")\nassert "Files/two" not in z.namelist()');
});

test('native original fallback, large chunk boundaries and no auth sent with bytes',async()=>{
  const data=new Uint8Array(1100000);
  for(let i=0;i<data.length;i++) data[i]=i%251;
  const {call}=simulate(async(input,init)=>{
    const u=new URL(input);
    if(u.pathname.endsWith('/session'))return auth();
    if(u.pathname.endsWith('/library'))return json({data:{items:[{...sample,size_bytes:data.length}]}});
    if(u.pathname.startsWith('/backend-api/files/download/'))return json({status:'error'});
    assert.equal(u.pathname,'/api/library/files/libfile_456/download');
    assert.equal(init.headers?.Authorization,undefined);
    return new Response(data);
  });
  const result=await call('list');
  await call('open',{ref:result.files[0].ref});
  const chunks=[];
  for (;;) {
    const part=await call('chunk');
    if(part.done)break;
    chunks.push(Buffer.from(part.block,'base64'));
  }
  assert.ok(chunks.length>=3);
  assert.deepEqual(Buffer.concat(chunks),Buffer.from(data));
});

test('a different account cannot continue an earlier scan',async()=>{
  let session=0;
  const {call}=simulate(async u=>u.endsWith('/session')?
    json({accessToken:'FAKE-SESSION',user:{id:'demo'},account:{id:'account'+(++session)}}):json({items:[sample]}));
  const result=await call('list');
  await call('release');
  await assert.rejects(call('open',{ref:result.files[0].ref}),/account changed/);
});

const batch=n=>Array.from({length:n},(_,i)=>({name:'f'+i,path:'Files/f'+i,ref:'f'+i}));
const responder=(bad,opened=[])=>{
  let sent;
  return async(op,info)=>{
    if(op==='open') {
      opened.push(info.ref);
      if(bad[info.ref]) throw Object.assign(Error('HTTP '+bad[info.ref]),{status:bad[info.ref]});
      sent=false;return {expected:3};
    }
    if(sent) return {done:true};
    sent=true;return {block:btoa('abc')};
  };
};
test('one denied file or several missing files in a row do not stop an export',async()=>{
  for(const bad of [{f1:403},{f1:404,f2:404,f3:404}]) {
    let blob;
    const n=Object.keys(bad).length;
    const r=await exportSelection(new Zip(new MemorySink(b=>blob=b)),batch(6),responder(bad),controls());
    assert.equal(r.saved,6-n);assert.equal(r.failed,n);assert.equal(r.reason,'');
    await inspect(blob,'assert len(z.namelist())=='+(6-n+2));
  }
});

test('a long run of failures or an expired session still stops an export',async()=>{
  const all=status=>Object.fromEntries(batch(15).map(f=>[f.ref,status]));
  for(const [status,limit] of [[403,10],[404,10],[401,1]]) {
    const opened=[];
    const r=await exportSelection(new Zip(new MemorySink(()=>{})),batch(15),responder(all(status),opened),controls());
    assert.equal(opened.length,limit);assert.equal(r.reason,'HTTP '+status);
  }
});

test('files that failed before move to the end of the next export',()=>{
  assert.deepEqual(failedLast(batch(4),new Set(['f0','f2'])).map(f=>f.ref),['f1','f3','f0','f2']);
});

test('filenames and folders with broken emoji are saved and indexed',async()=>{
  let blob;
  const files=[{name:'bad\ud83d.txt',ref:'a',parts:['dir\ude00']},{name:'fine 😀.txt',ref:'b'}];
  prepare(files,new Map());
  const r=await exportSelection(new Zip(new MemorySink(b=>blob=b)),files,responder({}),controls());
  assert.equal(r.saved,2);
  await inspect(blob,'assert z.namelist()[:2]==["Files/dir\\ufffd/bad\\ufffd.txt","Files/fine \\U0001f600.txt"]');
});

// In-memory folders with the parts of the File System Access API that are used.
const folder=(name,items)=>{
  const kids=new Map(Object.entries(items).map(([n,v])=>[n,typeof v==='number' ?
    {kind:'file',name:n,getFile:async()=>({size:v})} : folder(n,v)]));
  return {kind:'directory',name,async *entries(){yield* kids;},async *values(){yield* kids.values();},
    async getDirectoryHandle(n){
      if(kids.get(n)?.kind!=='directory') throw new DOMException('missing','NotFoundError');
      return kids.get(n);
    }};
};
const scanned=list=>{
  const rows=list.map(([name,size,parts],i)=>({name,size,parts,ref:'r'+i}));
  prepare(rows,new Map());return rows;
};
test('an earlier export folder identifies files that need no second download',async()=>{
  const files=scanned([['a.txt',3],['b.txt',4],['Résumé.txt',5,['Lab']],['c.txt',6],['d.txt',null]]);
  const old={'files.csv':9,Files:{'a.txt':3,'b.txt':2,'d.txt':8,Lab:{['Résumé.txt'.normalize('NFD')]:5}}};
  const names=async dir=>alreadySaved(files,await savedFiles(dir)).map(f=>f.name);
  const expected=['a.txt','Résumé.txt','d.txt'];
  assert.deepEqual(await names(folder('ChatGPT-Library-1',old)),expected);
  assert.deepEqual(await names(folder('Files',old.Files)),expected);
  assert.deepEqual(await names(folder('Backups',{one:old,two:{Files:{'c.txt':6}},other:{x:1}})),['a.txt','Résumé.txt','c.txt','d.txt']);
  assert.equal((await savedFiles(folder('Photos',{'a.txt':3}))).size,0);
});

test('uncertain duplicate names and empty leftovers are downloaded again',async()=>{
  const files=scanned([['x.txt',3],['x.txt',3],['y.txt',4],['y.txt',5],['z.txt',null],['z.txt',null],['e.txt',7],['n.txt',null]]);
  const found=await savedFiles(folder('old',{Files:{'x.txt':3,'x (2).txt':3,'y.txt':4,'y (2).txt':9,'z.txt':1,'e.txt':0,'n.txt':0}}));
  assert.deepEqual(alreadySaved(files,found).map(f=>f.path),['Files/y.txt']);
});

test('an export waits while offline and then continues without failures',async()=>{
  const before=Object.getOwnPropertyDescriptor(globalThis,'navigator');
  const nav={onLine:true};
  Object.defineProperty(globalThis,'navigator',{value:nav,configurable:true});
  try {
    const notes=[], c=controls();
    c.note=s=>notes.push(s);
    const good=responder({});
    let dropped=false;
    const request=async(op,info)=>{
      if(op==='chunk' && !dropped) {dropped=true;nav.onLine=false;setTimeout(()=>nav.onLine=true,1200);}
      if(!nav.onLine) throw Object.assign(Error('offline'),{status:598});
      return good(op,info);
    };
    let blob;
    const r=await exportSelection(new Zip(new MemorySink(b=>blob=b)),batch(3),request,c);
    assert.equal(r.saved,3);assert.equal(r.failed,0);
    assert.ok(notes.some(s=>/waiting to continue/.test(s)));
    await inspect(blob,'assert len(z.namelist())==5');
    nav.onLine=false;c.stop=false;setTimeout(()=>c.stop=true,100);
    await assert.rejects(retry(async()=>{throw Object.assign(Error('offline'),{status:598});},c),/offline/);
  } finally {before ? Object.defineProperty(globalThis,'navigator',before) : delete globalThis.navigator;}
});

test('an interrupted request is reported as a network problem',async()=>{
  const {call}=simulate(async()=>{throw new TypeError('Failed to fetch');});
  await assert.rejects(call('list'),e=>e.status===598);
});

test('the review screen unticks files found in an earlier export',async()=>{
  const get=id=>document.getElementById(id);
  await get('scan').onclick();
  assert.equal(get('selected').textContent,'2 files selected');
  window.showDirectoryPicker=async()=>folder('old',{Files:{'notes.pdf':5}});
  await get('resume').onclick();
  assert.equal(get('selected').textContent,'1 file selected');
  assert.match(get('resumeNote').textContent,/1 file already saved.*1 file left/);
});
