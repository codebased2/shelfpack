// Seekable ZIP writer. Files are stored as-is for speed and byte-for-byte export.
// Local headers are patched only after a complete response. A partial write can
// be truncated without invalidating earlier entries, even above the ZIP32 limit.
const utf8 = new TextEncoder();
const max32 = 0xffffffff, max16 = 0xffff;
const crcTable = Uint32Array.from({length:256}, (_, i) => {
  for (let j=0;j<8;j++) i = (i>>>1) ^ ((i&1) ? 0xedb88320 : 0);
  return i >>> 0;
});
function crcUpdate(crc, bytes) {
  for (let i=0;i<bytes.length;i++) crc = crcTable[(crc ^ bytes[i]) & 255] ^ (crc>>>8);
  return crc;
}
function header(n) {
  const b = new Uint8Array(n), v = new DataView(b.buffer);
  let p = 0;
  const h = {
    b, u16(x){ v.setUint16(p,x,true); p+=2; return h; },
    u32(x){ v.setUint32(p,x,true); p+=4; return h; },
    u64(x){ v.setBigUint64(p,BigInt(x),true); p+=8; return h; },
    add(bytes){ b.set(bytes,p); p+=bytes.length; return h; }
  };
  return h;
}
function dosTime(when) {
  const d = new Date(when || Date.now());
  return ((Math.min(127, Math.max(0,d.getFullYear()-1980))<<25) | (d.getMonth()+1)<<21 |
    d.getDate()<<16 | d.getHours()<<11 | d.getMinutes()<<5 | (d.getSeconds()>>1)) >>> 0;
}
function record(f, central) {
  const large = f.length >= max32, far = central && f.at >= max32;
  // Reserve a 20-byte extra field in the local record for the final size.
  const extra = central ? ((large||far) ? 4 + 16*large + 8*far : 0) : 20;
  const h = header((central ? 46 : 30)+f.name.length+extra);
  if (central) h.u32(0x02014b50).u16(45);
  else h.u32(0x04034b50);
  h.u16(large||far ? 45 : 20).u16(0x800).u16(0).u32(f.time).u32(f.crc ^ max32)
    .u32(large ? max32 : f.length).u32(large ? max32 : f.length).u16(f.name.length).u16(extra);
  if (central) h.u16(0).u16(0).u16(0).u32(0).u32(far ? max32 : f.at);
  h.add(f.name);
  if (large || far) {
    h.u16(1).u16(extra-4);
    if (large) h.u64(f.length).u64(f.length);
    if (far) h.u64(f.at);
  } else if (extra) h.u16(0xffff).u16(16);
  return h.b;
}

export class Zip {
  constructor(sink) { this.sink=sink; this.at=0; this.files=[]; }
  async append(bytes) {
    await this.sink.write({type:'write', position:this.at, data:bytes});
    this.at+=bytes.length;
  }
  async begin(path,when) {
    if (this.current) throw Error('A file is still open.');
    const name = utf8.encode(path);
    if (name.length >= max16 || path.startsWith('/') || path.split('/').some(s=>s==='..' || !s))
      throw Error('Invalid archive path.');
    this.current = {name, time:dosTime(when), at:this.at, crc:max32, length:0};
    await this.append(record(this.current,false));
  }
  async write(bytes) {
    const f=this.current;
    f.crc=crcUpdate(f.crc,bytes);
    f.length+=bytes.length;
    await this.append(bytes);
  }
  async commit() {
    const f=this.current;
    await this.sink.write({type:'write', position:f.at, data:record(f,false)});
    this.files.push(f);
    this.current=null;
  }
  async rollback() {
    if (!this.current) return;
    this.at=this.current.at;
    await this.sink.truncate(this.at);
    this.current=null;
  }
  async finish() {
    if (this.current) throw Error('Incomplete file.');
    const start=this.at, count=this.files.length;
    let block = new Uint8Array(256*1024), n=0;
    for (const f of this.files) {
      const row = record(f,true);
      if (n+row.length > block.length) { await this.append(block.slice(0,n)); n=0; }
      block.set(row,n); n+=row.length;
    }
    await this.append(block.slice(0,n));
    const length=this.at-start;
    if (count>=max16 || start>=max32 || length>=max32) {
      const e=this.at;
      await this.append(header(76).u32(0x06064b50).u64(44).u16(45).u16(45).u32(0).u32(0)
        .u64(count).u64(count).u64(length).u64(start).u32(0x07064b50).u32(0).u64(e).u32(1).b);
    }
    await this.append(header(22).u32(0x06054b50).u16(0).u16(0)
      .u16(Math.min(count,max16)).u16(Math.min(count,max16))
      .u32(Math.min(length,max32)).u32(Math.min(start,max32)).u16(0).b);
    await this.sink.close();
  }
  async abort() { await this.sink.abort(); }
}

// Small-export fallback when the native save dialog is unavailable.
export class MemorySink {
  constructor(save) { this.save=save; this.parts=[]; this.offsets=new Map(); this.length=0; }
  async write({position,data}) {
    if (position+data.length > 384*1024**2) throw Error('Browser buffer full. Select fewer files or enable file saving in Chrome or Edge.');
    if (position === this.length) {
      this.offsets.set(position,this.parts.length);
      this.parts.push(data);
      this.length+=data.length;
    } else {
      const i=this.offsets.get(position);
      if (this.parts[i]?.length !== data.length) throw Error('Invalid archive position.');
      this.parts[i]=data;
    }
  }
  async truncate(position) {
    this.parts.length=this.offsets.get(position);
    for (const key of this.offsets.keys()) if (key>=position) this.offsets.delete(key);
    this.length=position;
  }
  async abort() { this.parts=[]; this.offsets.clear(); }
  async close() { this.save(new Blob(this.parts,{type:'application/zip'})); await this.abort(); }
}

export class Folder {
  constructor(root) { this.root=root; this.dirs=new Map([['',root]]); }
  async begin(path) {
    const parts=path.split('/'), name=parts.pop();
    let dir=this.root, key='';
    for (const part of parts) {
      key+='/'+part;
      if (!this.dirs.has(key)) this.dirs.set(key,await dir.getDirectoryHandle(part,{create:true}));
      dir=this.dirs.get(key);
    }
    // Always use a new export directory and never replace an existing item.
    try {
      await dir.getFileHandle(name);
      throw Error('A file already exists at the destination.');
    } catch (e) { if (e.name!=='NotFoundError') throw e; }
    const handle=await dir.getFileHandle(name,{create:true});
    this.partial={dir,name};
    this.stream=await handle.createWritable();
  }
  async write(bytes) { await this.stream.write(bytes); }
  async commit() { await this.stream.close(); this.partial=this.stream=null; }
  async rollback() {
    if (this.stream) await this.stream.abort().catch(()=>{});
    if (this.partial) await this.partial.dir.removeEntry(this.partial.name);
    this.partial=this.stream=null;
  }
  async finish() {}
  async abort() { await this.rollback(); }
}

export async function writeText(out,path,text) {
  await out.begin(path);
  await out.write(utf8.encode(text));
  await out.commit();
}
