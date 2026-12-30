// Runs in Chrome's isolated world, only after an explicit toolbar click and scan.
// No connection to page scripts. Nothing here accepts a URL from a message.
(() => {
  'use strict';
  const site = 'https://chatgpt.com';
  const inLibrary = () => location.origin === site && /^\/(library|space)(\/|$)/i.test(location.pathname);
  if (!inLibrary() || globalThis.__shelfpackInstalled) return;
  globalThis.__shelfpackInstalled = true;

  class Problem extends Error {
    constructor(message, status = 0, delay = 0) {
      super(message);
      this.status = status;
      this.delay = delay;
    }
  }
  const id = v => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,200}$/.test(v) ? v : '';
  const str = (...v) => v.find(x => typeof x === 'string' && x.length) || '';
  const size = (...v) => v.map(x => typeof x === 'string' && /^\d+$/.test(x) ? Number(x) : x)
    .find(x => Number.isSafeInteger(x) && x >= 0) ?? null;
  const isDir = r => [r.kind,r.type,r.item_type,r.object,r.node_type].some(t=>/^(directory|folder)$/i.test(t))
    || r.is_directory || r.is_folder
    || ((r.directory_id || r.folder_id || r.directory?.id || r.folder?.id) &&
      !r.file_id && !r.library_file_id && !r.file && !r.mime_type && !r.file_name && !r.filename);
  const excluded = r => r.trashed_at || r.deleted_at || r.is_trashed || r.is_deleted || r.is_shared_with_me ||
    r.is_owned === false || /^(shared|shared_with_me|shared_with_you|received)$/i.test(r.access_kind) ||
    [r.kind,r.type,r.item_type,r.artifact_type].some(t=>/^(site|page|slides|canvas|saved_entity|product|place)$/i.test(t));
  function normalized(r, parent) {
    const f = r.file || {}, entry = r.library_file || {};
    const lib = id(r.library_file_id) || id(entry.library_file_id) || id(f.library_file_id) || id(r.libraryFileId)
      || (String(r.id).startsWith('libfile') ? id(r.id) : '');
    const file = id(r.file_id) || id(f.file_id) || id(f.id) || id(entry.file_id) || id(r.fileId) ||
      (lib !== r.id ? id(r.id) : '');
    if (!lib && !file) return;
    const name = str(r.file_name, r.filename, r.fileName, r.name, f.name, f.file_name, entry.file_name, r.title, file, lib);
    const raw = r.directory_path || r.folder_path || r.library_path || r.path ||
      r.parent_directory?.name || r.directory?.name || r.folder?.name || r.parent_directory_name;
    let parts = Array.isArray(raw) ? raw.map(s => str(s, s?.name, s?.directory_name)).filter(Boolean)
      : str(raw).split('/').filter(Boolean);
    if (parts.at(-1) === name && !r.directory_path && !r.folder_path) parts.pop();
    return {
      ref: lib || file, lib, file, name,
      chat: id(r.conversation_id) || id(r.source_conversation_id) || id(r.source?.conversation_id) || id(f.conversation_id),
      mime: str(r.mime_type, r.content_type, f.mime_type, r.mimetype),
      size: size(r.size_bytes, r.file_size_bytes, r.bytes, f.size_bytes, f.bytes, r.file_size, r.size),
      date: r.created_at ?? r.create_time ?? r.created_time ?? f.created_at ?? null,
      parent: id(r.parent_directory_id) || id(r.directory_id) || id(r.parent_id) || id(r.folder_id) || parent,
      parts: parts.slice(0, 60), source: str(r.source, r.source_type, r.origin)
    };
  }
  function parse(raw, parent, refs, dirs) {
    const body = raw?.data && !Array.isArray(raw.data) ? raw.data : raw;
    const rows = [body?.items, body?.files, body?.results, body?.data, body?.entries, body?.library_files, body].find(Array.isArray);
    const folders = body?.directories || body?.folders;
    if (!rows && !Array.isArray(folders)) throw new Problem('The Library list format has changed. Check for an extension update or use Download in Library.');
    let skipped = 0;
    const files = [], directories = [];
    for (const rawItem of [...(rows || []), ...(Array.isArray(folders) ? folders.map(d => ({...d, is_directory:true})) : [])]) {
      if (!rawItem || typeof rawItem !== 'object') { skipped++; continue; }
      const r = {...rawItem.library_file, ...rawItem};
      if (excluded(r) || (r.file && excluded(r.file))) { skipped++; continue; }
      if (isDir(r)) {
        const d = r.directory || r.folder || r;
        const key = id(d.directory_id) || id(d.folder_id) || id(d.id);
        if (!key) { skipped++; continue; }
        dirs.add(key);
        directories.push({key, name:str(d.directory_name, d.name, d.folder_name, d.title, key),
          parent:id(d.parent_directory_id) || id(d.parent_id) || parent});
      } else {
        const entry = normalized(r, parent);
        if (!entry) { skipped++; continue; }
        refs.set(entry.ref, entry);
        // Keep file resolution details in this isolated tab.
        const {file, lib, chat, ...summary} = entry;
        files.push(summary);
      }
    }
    const next = body?.next_cursor ?? body?.nextCursor ?? body?.pagination?.next_cursor ?? body?.cursor ?? raw?.next_cursor ?? raw?.cursor;
    const more = body?.has_more ?? body?.hasMore ?? raw?.has_more;
    return {files, directories, skipped, cursor:more === false ? null : (next || null), missingCursor:!!more && !next,
      total:size(body?.total_count, body?.total)};
  }

  function httpError(res) {
    const n = res.status, after = res.headers.get('retry-after');
    const wait = after ? Math.max(0, Number.isFinite(+after) ? 1000 * Number(after) : Date.parse(after) - Date.now()) : 0;
    const message = ({401:'Sign in to ChatGPT again and rescan.', 403:'ChatGPT denied this request. Check the original tab and your access.',
      404:'The original file was unavailable.', 429:'ChatGPT asked for a pause. Try again later.'})[n] || 'ChatGPT returned HTTP ' + n + '.';
    return new Problem(message, n, wait || 0);
  }
  const cancel = async res => { try { await res?.body?.cancel(); } catch {} };
  const b64 = a => {
    if (a.toBase64) return a.toBase64();
    let s = '';
    for (let i=0; i<a.length; i+=16384) s += String.fromCharCode(...a.subarray(i, i+16384));
    return btoa(s);
  };

  function attach(port) {
    const refs = new Map(), dirs = new Set();
    let auth, account, accountKnown = false, user, timestamp = 0, reader, controller, spill, busy = false, variant;
    const drop = () => { auth = null; timestamp = 0; };
    function abort() {
      controller?.abort();
      reader?.cancel().catch(() => {});
      reader = spill = null;
    }
    async function request(url, init = {}) {
      const current = new AbortController();
      controller = current;
      const timer = setTimeout(() => current.abort(), 60000);
      try {
        const res = await fetch(url, {cache:'no-store', credentials:'same-origin', redirect:'error',
          referrerPolicy:'no-referrer', ...init, signal:current.signal});
        if (!res.ok) { await cancel(res); throw httpError(res); }
        return res;
      } finally { clearTimeout(timer); }
    }
    async function session() {
      if (auth && Date.now() - timestamp < 5*60*1000) return auth;
      const response = await request(site + '/api/auth/session');
      const s = await response.json().catch(() => null);
      if (!s?.accessToken) throw new Problem('Open Library in a signed-in ChatGPT tab, then try again.', 401);
      const next = id(s.account?.id), nextUser = id(s.user?.id);
      if (accountKnown && (account !== next || user !== nextUser)) throw new Problem('The active account changed. Scan again before saving.', 401);
      account = next; user = nextUser; accountKnown = true;
      auth = {Authorization:'Bearer ' + s.accessToken};
      if (account) auth['ChatGPT-Account-Id'] = account;
      timestamp = Date.now();
      return auth;
    }
    async function api(endpoint, body) {
      const headers = {...await session(), Accept:'application/json'};
      if (body) headers['Content-Type'] = 'application/json';
      try {
        const res = await request(site + '/backend-api/files/' + endpoint, {headers, method:body?'POST':'GET',
          body:body ? JSON.stringify(body) : undefined});
        const data = await res.json().catch(() => null);
        if (!data) throw new Problem('ChatGPT did not return file information. Check that you are signed in.', 401);
        if (data.status === 'error' || data.error) throw new Problem('ChatGPT could not provide this file.', 404);
        return data;
      } catch (e) { if (e.status === 401) drop(); throw e; }
    }
    async function list({folder, cursor, hidden}) {
      if (folder && !dirs.has(folder)) throw new Problem('Unknown folder.');
      const base = {cursor:cursor || null, limit:25, source:null, include_hidden_files:!!hidden,
        include_saved_entities:false, include_sites:false, trashed_only:false};
      if (folder) base.directory_id = folder;
      const candidates = [base, {...base, categories:null}, {...base, categories:[]},
        {cursor:base.cursor, limit:20, ...(folder ? {directory_id:folder} : {}), include_hidden_files:!!hidden}];
      for (const v of variant == null ? [0,1,2,3] : [variant]) {
        try {
          const result = parse(await api('library', candidates[v]), folder, refs, dirs);
          variant = v;
          return result;
        } catch (e) {
          if (![400,422].includes(e.status) || variant != null || v === candidates.length-1) throw e;
        }
      }
    }

    function approvedURL(value) {
      let u;
      try { u = new URL(value, site); } catch { return null; }
      if (u.username || u.password || u.protocol !== 'https:' || u.port) return null;
      if (u.origin === site && /^\/(backend-api\/(estuary\/content|files\/)|api\/library\/files\/|files\/)/.test(u.pathname)) return u.href;
      if (u.hostname.endsWith('.oaiusercontent.com') || /^oais(?:dmntpr|dsorpr)[a-z0-9-]*\.blob\.core\.windows\.net$/.test(u.hostname)) return u.href;
      return null;
    }
    async function original(r) {
      const plans = [];
      if (r.file) {
        const path = 'download/' + r.file + '?inline=false';
        plans.push(path + (r.chat ? '&conversation_id=' + r.chat : ''));
        if (r.chat) plans.push(path);
      }
      if (r.lib) plans.push('native', 'download/' + r.lib + '?inline=false');
      if (r.file) plans.push(r.file + '/download?inline=false');
      let last;
      for (const plan of plans) {
        try {
          let res, expected = r.size, meta = {};
          if (plan === 'native') {
            res = await request(site + '/api/library/files/' + r.lib + '/download', {redirect:'follow'});
          } else {
            meta = await api(plan);
            const url = approvedURL(meta.download_url || meta.downloadUrl || meta.data?.download_url);
            if (!url) throw new Problem('No supported original download link was provided.', 404);
            expected = size(meta.file_size_bytes, meta.size_bytes, expected);
            // Never forward the session authorization header to a download URL.
            res = await request(url, {redirect:'follow'});
          }
          if (res.url && !approvedURL(res.url)) {
            await cancel(res); throw new Problem('Unexpected download destination.', 403);
          }
          const type = (res.headers.get('content-type') || '').toLowerCase();
          const attachment = /attachment/i.test(res.headers.get('content-disposition') || '');
          if (!res.body || res.status !== 200 || (!attachment && (
              (/^text\/html/.test(type) && !(plan !== 'native' && /\.html?$/i.test(r.name))) ||
              (/^(application\/(\w+\+)?json|text\/json)/.test(type) && !(plan !== 'native' && /\.jsonl?$/i.test(r.name)))))) {
            await cancel(res); throw new Problem('The server returned a page or an error instead of the original.', 404);
          }
          const length = res.headers.get('content-encoding') ? null : size(res.headers.get('content-length'));
          if (expected > 0 && length != null && length !== expected) {
            await cancel(res); throw new Problem('The file size changed. Scan again.', 409);
          }
          reader = res.body.getReader();
          return {expected:expected || length, mime:str(meta.mime_type, r.mime, type.split(';')[0])};
        } catch (e) {
          last = e;
          if (!(e instanceof Problem) || ![400,404,410,422].includes(e.status)) throw e;
        }
      }
      throw last || new Problem('File unavailable.', 404);
    }
    async function chunk() {
      if (!reader) throw new Problem('No file is open.');
      const timer = setTimeout(() => controller?.abort(), 90000);
      try {
        const bytes = spill || (await reader.read()).value;
        if (!bytes) { reader = spill = null; return {done:true}; }
        const n = 524288;
        spill = bytes.length > n ? bytes.subarray(n) : null;
        return {block:b64(bytes.subarray(0,n))};
      } finally { clearTimeout(timer); }
    }
    async function run(m) {
      if (!inLibrary()) throw new Problem('Go back to the original Library or Space tab, then scan again.', 401);
      switch (m.op) {
        case 'reset':
          abort(); drop(); refs.clear(); dirs.clear(); variant = null; accountKnown = false; return {};
        case 'list': return list(m);
        case 'open':
          abort();
          if (!refs.has(m.ref)) throw new Problem('This item was not in your scan.');
          return original(refs.get(m.ref));
        case 'chunk': return chunk();
        case 'release': abort(); drop(); return {};
        default: throw new Problem('Unknown command.');
      }
    }
    port.onMessage.addListener(async m => {
      if (busy) return;
      busy = true;
      let response;
      try { response = {value:await run(m)}; }
      catch (e) {
        abort();
        const issue = e instanceof Problem ? e : new Problem('Network request interrupted or blocked. Check the original tab and try again.', 598);
        response = {error:issue.message,status:issue.status,delay:issue.delay};
      } finally { busy = false; }
      try { port.postMessage(response); } catch { abort(); drop(); }
    });
    port.onDisconnect.addListener(() => { abort(); drop(); refs.clear(); dirs.clear(); });
  }
  chrome.runtime.onConnect.addListener(port => {
    if (port.name !== 'shelfpack-1' || port.sender?.id !== chrome.runtime.id ||
        port.sender?.url?.split('?')[0] !== chrome.runtime.getURL('index.html')) {
      port.disconnect(); return;
    }
    attach(port);
  });
})();
