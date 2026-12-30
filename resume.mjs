// Finds files from earlier exports so an interrupted backup does not start over.
// Reads names and sizes only. When a match is uncertain the file is downloaded again.
const key=path=>path.normalize('NFC').toLowerCase();
async function child(dir,name) {
  try {return await dir.getDirectoryHandle(name);}
  catch(e) {if (e.name==='NotFoundError' || e.name==='TypeMismatchError') return null; throw e;}
}
async function walk(dir,path,found) {
  for await (const [name,handle] of dir.entries()) {
    const at=path+'/'+name;
    if (handle.kind==='directory') await walk(handle,at,found);
    else {
      const {size}=await handle.getFile();
      if (!found.has(key(at))) found.set(key(at),new Set());
      found.get(key(at)).add(size);
    }
  }
}
// Accepts one export folder, its Files folder, or a folder holding several exports.
export async function savedFiles(dir) {
  const found=new Map(), own=await child(dir,'Files');
  if (own) await walk(own,'Files',found);
  else if (dir.name==='Files') await walk(dir,'Files',found);
  else for await (const handle of dir.values()) {
    const files=handle.kind==='directory' && await child(handle,'Files');
    if (files) await walk(files,'Files',found);
  }
  return found;
}
export function alreadySaved(files,found) {
  // Numbered copies such as "a (2).txt" can swap names between scans.
  const base=f=>key(f.path).replace(/ \(\d+\)(?=(\.[^./]*)?$)/,'');
  const names=new Map(), twins=new Map();
  const add=(map,k)=>map.set(k,(map.get(k)||0)+1);
  for (const f of files) {add(names,base(f)); add(twins,base(f)+'\n'+f.size);}
  return files.filter(f=>{
    const sizes=found.get(key(f.path));
    if (!sizes) return false;
    if (f.size==null) return names.get(base(f))===1 && [...sizes].some(n=>n>0);
    return twins.get(base(f)+'\n'+f.size)===1 && sizes.has(f.size);
  });
}
