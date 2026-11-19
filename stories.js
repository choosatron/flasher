// Install stories from the story catalog on a Choosatron over USB.
//
// For a Choosatron that cannot get on Wi-Fi (cdam-f3g.22). The page talks to
// the running firmware over Web Serial with the story commands in
// choosatron-esp32-s3's main/serial_commands.h - the same install the device's
// own Catalog tab does over HTTP, catalog record and in-place replacement
// included. It never puts the chip in its flasher and never restarts it.
//
// The catalog is the public one on the same origin (choosatron.github.io/
// story-catalog/), so no CORS setup is needed. Query parameters, for testing:
//   ?catalog=<url>   where index.json lives (default ../story-catalog/)
//   ?lang=<tag>      start in this language

import { t, use, match, LANGUAGES } from './i18n.js';

const params = new URLSearchParams( location.search );
const CATALOG_BASE = new URL( params.get( 'catalog' ) || '../story-catalog/', location.href ).href;
const CATALOG_SCHEMA = 1;
const PROTOCOL = 1;            // serial_commands::kProtocol this page speaks
const ESPRESSIF_VID = 0x303a;  // the S3's built-in USB-Serial-JTAG
const LANG_KEY = 'choosatron-flasher-lang';
const INK_BIN_MAGIC = 0x494e4b42;                     // 'INKB', little-endian
const RATING_RANK = { 'G': 0, 'PG': 1, 'PG-13': 2, 'R': 3, 'NC-17': 4 };
const FRAME = /CDAM> (\{[\s\S]*?\}) <CDAM/;

const $ = ( id ) => document.getElementById( id );

let works = [];            // the catalog's works
let device = null;         // { hello, stories, capacity } while connected
let link = null;           // the open serial link
let chosen = new Set();    // edition ifids ticked
let busy = false;
/* The catalog's language follows the page's until someone picks one, as on
   the device's Catalog tab; after that it is theirs. */
let langTouched = false;

/* ---------------- small helpers ---------------- */

function esc( s ) {
   return String( s ?? '' ).replace( /[&<>"']/g, ( c ) =>
      ( { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' } )[c] );
}

function kb( n ) {
   return n >= 1048576 ? t( 'size_mb', '$SIZE$ MB', { size: ( n / 1048576 ).toFixed( 1 ) } )
                       : t( 'stories.size_kb', '$SIZE$ KB', { size: ( n / 1024 ).toFixed( 1 ) } );
}

function log( line ) {
   const pre = $( 'log' );
   pre.textContent += line + '\n';
   pre.scrollTop = pre.scrollHeight;
}

function status( kind, html ) {
   const el = $( 'status' );
   el.className = 'status ' + kind;
   el.innerHTML = html;
   el.hidden = !html;
}

function progress( fraction, text ) {
   $( 'progress' ).hidden = fraction === null;
   if (fraction === null) return;
   $( 'progress-fill' ).style.width = Math.round( fraction * 100 ) + '%';
   $( 'progress-text' ).textContent = text || '';
}

async function sha256Hex( bytes ) {
   const digest = await crypto.subtle.digest( 'SHA-256', bytes );
   return [ ...new Uint8Array( digest ) ].map( ( b ) => b.toString( 16 ).padStart( 2, '0' ) ).join( '' );
}

function base64( bytes ) {
   let s = '';
   for (let i = 0; i < bytes.length; i++) s += String.fromCharCode( bytes[i] );
   return btoa( s );
}

const sleep = ( ms ) => new Promise( ( r ) => setTimeout( r, ms ) );

// Primary subtag and script, region dropped: what the device matches on.
function langKey( tag ) {
   const parts = String( tag || '' ).toLowerCase().split( '-' );
   const script = parts.find( ( p, i ) => i > 0 && p.length === 4 );
   return script ? parts[0] + '-' + script : parts[0];
}

// The device's own naming (the Catalog tab's fileName()), so a story installed
// here gets the id a Wi-Fi install would have.
function slug( s ) {
   return String( s || '' ).toLowerCase().replace( /[^a-z0-9]+/g, '-' ).replace( /^-+|-+$/g, '' );
}
function fileName( w, e ) {
   const suffix = e.translation === 'original' ? '' : '-' + slug( e.language );
   let base = slug( w.title ).slice( 0, 44 - suffix.length ).replace( /-+$/, '' );
   if (!base) base = 'story-' + e.ifid.slice( 0, 8 ).toLowerCase();
   return base + suffix + '.cdam';
}

/* ---------------- the serial link ---------------- */

class Link {
   constructor( port ) {
      this.port = port;
      this.buf = '';
      this.wake = null;
      this.closed = false;
   }

   async open() {
      await this.port.open( { baudRate: 115200 } );
      /* The S3's USB serial resets the chip while RTS is on and DTR is off.
         Both on, as an open leaves them, is safe; set together in one request,
         DTR on and RTS off never passes through the reset state. */
      await this.port.setSignals( { dataTerminalReady: true, requestToSend: false } );
      this.writer = this.port.writable.getWriter();
      this.reader = this.port.readable.getReader();
      this.reading = this.readLoop();
   }

   async readLoop() {
      const decoder = new TextDecoder();
      try {
         for (;;) {
            const { value, done } = await this.reader.read();
            if (done) break;
            this.buf += decoder.decode( value, { stream: true } );
            if (this.buf.length > 262144) this.buf = this.buf.slice( -131072 ); // log noise, no frame
            if (this.wake) { const w = this.wake; this.wake = null; w(); }
         }
      } catch (e) {
         // The cable came out, or close() cancelled the read.
      }
      this.closed = true;
      if (this.wake) { const w = this.wake; this.wake = null; w(); }
   }

   // The next frame, or null when `ms` passes first.
   async frame( ms ) {
      const until = Date.now() + ms;
      for (;;) {
         const m = FRAME.exec( this.buf );
         if (m) {
            this.buf = this.buf.slice( m.index + m[0].length );
            return m[1];
         }
         const left = until - Date.now();
         if (left <= 0 || this.closed) return null;
         await Promise.race( [ new Promise( ( r ) => { this.wake = r; } ), sleep( left ) ] );
      }
   }

   /* One line, and its reply. Matched on the reply's cmd - and, for a chunk,
      on what it acknowledges - so a late reply to an earlier line is never
      taken for this one's. A reply that does not come, or comes damaged, is
      asked for again: every command is safe to resend (serial_commands.h). */
   async ask( line, { timeout = 3000, tries = 4, accept = null } = {} ) {
      const words = line.split( ' ' );
      const cmd = words[0] === 'story' ? words.slice( 0, 2 ).join( ' ' ) : words[0];
      for (let i = 0; i < tries; i++) {
         if (this.closed) break;
         await this.writer.write( new TextEncoder().encode( line + '\n' ) );
         const until = Date.now() + timeout;
         for (;;) {
            const raw = await this.frame( until - Date.now() );
            if (raw === null) break;
            let reply;
            try { reply = JSON.parse( raw ); } catch (e) { continue; } // bytes lost inside it
            if (reply.cmd !== cmd) continue;
            if (reply.error === 'bad_chunk') break;                   // damaged on the way in
            if (accept && !accept( reply )) continue;                 // a late one
            return reply;
         }
      }
      throw new Error( this.closed
         ? t( 'stories.disconnected', 'The Choosatron was disconnected.' )
         : t( 'stories.no_answer', 'The Choosatron stopped answering.' ) );
   }

   async close() {
      try { await this.reader.cancel(); } catch (e) { /* already gone */ }
      try { this.reader.releaseLock(); } catch (e) { /* ditto */ }
      try { this.writer.releaseLock(); } catch (e) { /* ditto */ }
      try { await this.port.close(); } catch (e) { /* ditto */ }
      this.closed = true;
   }
}

/* ---------------- connecting ---------------- */

async function readDevice() {
   const stories = await link.ask( 'stories', { timeout: 10000 } );
   const capacity = await link.ask( 'capacity' );
   device.stories = stories.stories || [];
   device.storage = stories.storage || {};
   device.capacity = capacity;
}

async function connect() {
   if (link) {
      await link.close();
      link = null;
      device = null;
      chosen.clear();
      render();
      return;
   }
   /* A Choosatron this browser was already allowed to use, when there is
      exactly one: coming back to the page should not mean picking it again. */
   let port = null;
   try {
      const known = ( await navigator.serial.getPorts() ).filter( ( p ) => p.getInfo().usbVendorId === ESPRESSIF_VID );
      if (known.length === 1) port = known[0];
   } catch (e) { /* ask instead */ }
   if (!port) {
      try {
         port = await navigator.serial.requestPort( { filters: [ { usbVendorId: ESPRESSIF_VID } ] } );
      } catch (e) {
         return; // the picker was closed
      }
   }
   status( 'busy', esc( t( 'stories.connecting', 'Connecting…' ) ) );
   try {
      link = new Link( port );
      await link.open();
      const hello = await link.ask( 'hello', { timeout: 2000, tries: 3 } );
      log( 'hello ' + JSON.stringify( hello ) );
      if (( hello.protocol || 0 ) < PROTOCOL) throw new Error( 'protocol' );
      device = { hello };
      await readDevice();
      status( '', '' );
   } catch (e) {
      log( 'connect: ' + e.message );
      if (link) { await link.close(); link = null; }
      device = null;
      status( 'bad', esc( t( 'stories.no_story_support',
         'This Choosatron did not answer. Its firmware may be too old for this page: reinstall it over USB with the flasher, then come back.' ) ) +
         ' <a href="./">' + esc( t( 'stories.open_flasher', 'Open the flasher' ) ) + '</a>' );
   }
   render();
   if (navigator.serial && !connect.watching) {
      connect.watching = true;
      navigator.serial.addEventListener( 'disconnect', () => {
         if (!link) return;
         link.closed = true;
         link = null;
         device = null;
         if (!busy) status( 'bad', esc( t( 'stories.disconnected', 'The Choosatron was disconnected.' ) ) );
         render();
      } );
   }
}

/* ---------------- what the device holds ---------------- */

function held( ifid ) {
   return device ? device.stories.filter( ( s ) => s.ifid === ifid ) : [];
}

// A copy at this version known not to be the catalog's file (the Catalog
// tab's staleCopy(): a different size, or a different recorded hash).
function staleCopy( s, e ) {
   if (s.version !== e.version) return false;
   if (typeof s.size_bytes === 'number' && s.size_bytes !== e.size) return true;
   return !!s.catalog_sha256 && s.catalog_sha256 !== e.sha256;
}

function stateOf( e ) {
   if (!device) return 'offline';
   const have = held( e.ifid );
   if (have.some( ( s ) => s.version === e.version && !staleCopy( s, e ) )) return 'installed';
   const bin = device.capacity && device.capacity.ink_bin_version;
   if (bin && e.bin_version !== bin) return 'cannot_open';
   if (have.length) return 'update';
   return 'available';
}

// The copy an install replaces in place, keeping its id and playlists.
function replaceable( e ) {
   return held( e.ifid ).find( ( s ) => s.version !== e.version || staleCopy( s, e ) ) || null;
}

/* ---------------- the catalog ---------------- */

async function loadCatalog() {
   const res = await fetch( new URL( 'index.json', CATALOG_BASE ), { cache: 'no-cache' } );
   if (!res.ok) throw new Error( 'HTTP ' + res.status );
   const doc = await res.json();
   if (doc.schema !== CATALOG_SCHEMA || !Array.isArray( doc.works )) throw new Error( 'schema' );
   return doc.works.filter( ( w ) => Array.isArray( w.editions ) && w.editions.length );
}

function editions() {
   const lang = $( 'cat-lang' ).value;
   const q = $( 'cat-q' ).value.trim().toLowerCase();
   const out = [];
   for (const w of works) {
      for (const e of w.editions) {
         if (lang && langKey( e.language ) !== lang) continue;
         const title = e.title || w.title;
         if (q && !( title.toLowerCase().includes( q ) || w.title.toLowerCase().includes( q ) ||
                     String( w.author || '' ).toLowerCase().includes( q ) )) continue;
         out.push( { w, e, title } );
      }
   }
   return out.sort( ( a, b ) => a.title.localeCompare( b.title ) );
}

function find( ifid ) {
   for (const w of works) {
      for (const e of w.editions) if (e.ifid === ifid) return { w, e, title: e.title || w.title };
   }
   return null;
}

function renderLanguages() {
   const sel = $( 'cat-lang' );
   const was = sel.value;
   const names = Object.fromEntries( LANGUAGES.map( ( [ tag, name ] ) => [ langKey( tag ), name ] ) );
   const counts = {};
   for (const w of works) for (const e of w.editions) counts[langKey( e.language )] = ( counts[langKey( e.language )] || 0 ) + 1;
   const keys = Object.keys( counts ).sort( ( a, b ) => ( names[a] || a ).localeCompare( names[b] || b ) );
   sel.innerHTML = `<option value="">${esc( t( 'stories.all_languages', 'All languages' ) )}</option>` +
      keys.map( ( k ) => `<option value="${esc( k )}">${esc( ( names[k] || k ) + ' · ' + counts[k] )}</option>` ).join( '' );
   if (langTouched) {
      sel.value = was === '' || counts[was] ? was : '';
   } else {
      const mine = langKey( document.documentElement.lang || 'en' );
      sel.value = counts[mine] ? mine : ( counts.en ? 'en' : '' );
   }
}

function rowHtml( { w, e, title } ) {
   const st = stateOf( e );
   const rank = RATING_RANK[String( w.rating || '' ).toUpperCase()];
   const rate = w.rating ? `<span class="rate${rank === undefined ? '' : ' r' + rank}">${esc( w.rating )}</span>` : '';
   let note = '';
   if (st === 'installed') note = `<span class="have">${esc( t( 'stories.on_device', '✓ On this Choosatron' ) )}</span>`;
   else if (st === 'cannot_open') note = `<span class="upd">${esc( t( 'stories.cannot_open', 'This firmware cannot open it.' ) )}</span>`;
   else if (st === 'update') {
      const old = replaceable( e );
      note = `<span class="upd">${esc( old && old.version !== e.version
         ? t( 'stories.replaces_version', 'Replaces version $VERSION$ on this Choosatron', { version: old.version } )
         : t( 'stories.updates_copy', 'Updates the copy on this Choosatron' ) )}</span>`;
   }
   const disabled = st === 'offline' || st === 'installed' || st === 'cannot_open' || busy;
   const checked = chosen.has( e.ifid ) && !disabled;
   return `<li><label class="pick"><input type="checkbox" data-ifid="${esc( e.ifid )}"${checked ? ' checked' : ''}${disabled ? ' disabled' : ''}>` +
      `<span><span class="t">${esc( title )}</span>${rate}<br>` +
      `<span class="meta">${esc( w.author || '' )} · ${esc( e.language )} · ${esc( kb( e.size ) )} · v${esc( e.version )}</span>` +
      ( note ? '<br>' + note : '' ) + '</span></label></li>';
}

/* ---------------- rendering ---------------- */

function renderDevice() {
   const el = $( 'device' );
   $( 'connect' ).textContent = link ? t( 'stories.disconnect', 'Disconnect' ) : t( 'stories.connect', 'Connect' );
   $( 'connect' ).disabled = busy;
   if (!device || !device.stories) { el.hidden = true; return; }
   const free = device.storage && typeof device.storage.free === 'number' ? device.storage.free : device.capacity.free_storage_bytes;
   el.innerHTML = '<dl>' +
      `<dt>${esc( t( 'stories.firmware', 'Firmware' ) )}</dt><dd>${esc( device.hello.version )} (${esc( device.hello.board )})</dd>` +
      `<dt>${esc( t( 'stories.stories', 'Stories' ) )}</dt><dd>${esc( t( 'stories.count_of', '$HAVE$ of at most $MAX$',
         { have: device.stories.length, max: device.capacity.max_stories } ) )}</dd>` +
      `<dt>${esc( t( 'stories.free', 'Free space' ) )}</dt><dd>${esc( kb( free || 0 ) )}</dd></dl>`;
   el.hidden = false;
}

function renderList() {
   if (!works.length) return;
   const list = editions();
   $( 'cat-count' ).textContent = t( 'stories.showing', 'Showing $N$ of $TOTAL$ editions.',
      { n: list.length, total: works.reduce( ( n, w ) => n + w.editions.length, 0 ) } );
   $( 'cat-list' ).innerHTML = list.map( rowHtml ).join( '' );
}

function picked() {
   return [ ...chosen ].map( find ).filter( ( hit ) => hit && [ 'available', 'update' ].includes( stateOf( hit.e ) ) );
}

function renderSelection() {
   const items = picked();
   const btn = $( 'install' );
   btn.disabled = busy || !device || !items.length;
   btn.textContent = items.length > 1
      ? t( 'stories.install_n', 'Install $N$ stories', { n: items.length } )
      : t( 'stories.install', 'Install' );
   const el = $( 'selection' );
   if (!device) { el.textContent = t( 'stories.none_chosen', 'Choose stories above, after connecting.' ); return; }
   if (!items.length) { el.textContent = t( 'stories.tick', 'Tick the stories to install.' ); return; }
   const need = items.reduce( ( n, h ) => n + Math.ceil( h.e.size / 4096 ) * 4096, 0 );
   const free = device.storage && typeof device.storage.free === 'number' ? device.storage.free : device.capacity.free_storage_bytes;
   const adding = items.filter( ( h ) => !replaceable( h.e ) ).length;
   const room = device.capacity.max_stories - device.stories.length;
   let html = esc( t( 'stories.need', 'Needs about $NEED$ of the $FREE$ free.', { need: kb( need ), free: kb( free || 0 ) } ) );
   if (need > free) html = `<span class="warn-text">${esc( t( 'stories.too_big',
      'Needs about $NEED$, and $FREE$ is free. The install stops when space runs out.', { need: kb( need ), free: kb( free || 0 ) } ) )}</span>`;
   if (adding > room) html += ` <span class="warn-text">${esc( t( 'stories.too_many',
      'This Choosatron holds at most $MAX$ stories and has $HAVE$, so not all of these will fit.',
      { max: device.capacity.max_stories, have: device.stories.length } ) )}</span>`;
   el.innerHTML = html;
}

function render() {
   renderDevice();
   renderList();
   renderSelection();
}

/* ---------------- installing ---------------- */

async function download( hit ) {
   const res = await fetch( new URL( hit.e.url, CATALOG_BASE ), { cache: 'no-cache' } );
   if (!res.ok) throw new Error( t( 'stories.download_failed', 'The download failed (HTTP $STATUS$).', { status: res.status } ) );
   const bytes = new Uint8Array( await res.arrayBuffer() );
   if (bytes.length !== hit.e.size) {
      throw new Error( t( 'stories.size_mismatch', 'The download is $GOT$ bytes and the catalog says $WANT$.',
         { got: bytes.length, want: hit.e.size } ) );
   }
   if (await sha256Hex( bytes ) !== hit.e.sha256) {
      throw new Error( t( 'stories.sha_mismatch', 'The download does not match the catalog\'s checksum, so it may be damaged.' ) );
   }
   const view = new DataView( bytes.buffer );
   if (bytes.length < 8 || view.getUint32( 0, true ) !== INK_BIN_MAGIC) {
      throw new Error( t( 'stories.not_compiled', 'The download is not a compiled Choosatron story.' ) );
   }
   return bytes;
}

async function send( hit, bytes, onBytes ) {
   const old = replaceable( hit.e );
   const body = { filename: fileName( hit.w, hit.e ), size: bytes.length, sha256: hit.e.sha256,
                  catalog: { ifid: hit.e.ifid, version: hit.e.version } };
   if (old) body.replaces = old.id;
   await link.ask( 'story abort' ); // anything this link left behind
   const begin = await link.ask( 'story begin ' + JSON.stringify( body ) );
   if (!begin.ok) throw new Error( begin.message || begin.error );
   const chunk = begin.chunk_max;
   for (let at = 0; at < bytes.length; at += chunk) {
      const part = bytes.subarray( at, at + chunk );
      const end = at + part.length;
      const r = await link.ask( `story data ${at} ${part.length} ${base64( part )}`,
         { accept: ( r ) => !r.ok || r.received === end } );
      if (!r.ok) throw new Error( r.message || r.error );
      onBytes( end );
   }
   const fin = await link.ask( 'story end', { timeout: 10000 } );
   if (!fin.ok) throw new Error( fin.message || fin.error );
   let inst;
   try {
      inst = await link.ask( 'story install', { tries: 1, timeout: 5000 } );
   } catch (e) {
      // The reply may be what was lost: send it again only if nothing started.
      const st = await link.ask( 'story status' );
      inst = st.state === 'staged' ? await link.ask( 'story install', { tries: 1, timeout: 5000 } ) : { ok: true };
   }
   if (!inst.ok) throw new Error( inst.message || inst.error );
   for (const until = Date.now() + 30000; Date.now() < until;) {
      const st = await link.ask( 'story status' );
      if (st.state === 'installed') return st.id;
      if (st.state === 'failed') throw new Error( st.message || st.reason );
      await sleep( 300 );
   }
   throw new Error( t( 'stories.not_confirmed', 'The Choosatron took the file but has not confirmed the install.' ) );
}

async function install() {
   const items = picked();
   if (!items.length || busy) return;
   busy = true;
   render();
   const total = items.reduce( ( n, h ) => n + h.e.size, 0 );
   let done = 0, ok = 0;
   const failed = [];
   status( '', '' );
   for (const [ i, hit ] of items.entries()) {
      const label = t( 'stories.n_of', '$N$ of $TOTAL$: $STORY$', { n: i + 1, total: items.length, story: hit.title } );
      try {
         progress( done / total, label + ' · ' + t( 'stories.downloading', 'downloading' ) );
         const bytes = await download( hit );
         const id = await send( hit, bytes, ( sent ) =>
            progress( ( done + sent ) / total, label + ' · ' + kb( sent ) + ' / ' + kb( bytes.length ) ) );
         log( `installed ${hit.e.ifid} as ${id}` );
         chosen.delete( hit.e.ifid );
         ok++;
      } catch (e) {
         log( `failed ${hit.e.ifid}: ${e.message}` );
         failed.push( `${esc( hit.title )}: ${esc( e.message )}` );
         if (!link || link.closed) break;
      }
      done += hit.e.size;
      try { await readDevice(); } catch (e) { /* shown by the next ask */ }
      render();
   }
   progress( null );
   busy = false;
   if (failed.length) {
      status( 'bad', esc( t( 'stories.some_failed', '$OK$ of $TOTAL$ installed.', { ok, total: items.length } ) ) +
         '<br>' + failed.join( '<br>' ) );
   } else {
      status( 'ok', esc( t( 'stories.all_done', 'Done: $OK$ of $TOTAL$ installed. Press any button on the Choosatron to see them in its menu.',
         { ok, total: items.length } ) ) );
   }
   render();
}

/* ---------------- language ---------------- */

function storedLanguage() {
   try { return localStorage.getItem( LANG_KEY ); } catch (e) { return null; }
}

async function setLanguage( tag, remember ) {
   const got = await use( tag );
   if (remember) {
      try { localStorage.setItem( LANG_KEY, got ); } catch (e) { /* private mode: fine */ }
   }
   $( 'lang' ).value = got;
   document.title = t( 'stories.page_title', 'Choosatron Stories over USB' );
   if (works.length) renderLanguages();
   render();
}

/* ---------------- wiring ---------------- */

async function start() {
   const langSel = $( 'lang' );
   langSel.innerHTML = LANGUAGES.map( ( [ tag, name ] ) => `<option value="${tag}">${esc( name )}</option>` ).join( '' );
   const startTag = params.get( 'lang' ) || storedLanguage() ||
                    match( navigator.languages && navigator.languages.length ? navigator.languages : [ navigator.language ] );
   await setLanguage( startTag, false );
   langSel.addEventListener( 'change', () => setLanguage( langSel.value, true ) );

   if (!( 'serial' in navigator ) || !window.isSecureContext) {
      $( 'no-serial' ).hidden = false;
      $( 'app' ).hidden = true;
      return;
   }

   $( 'connect' ).addEventListener( 'click', connect );
   $( 'install' ).addEventListener( 'click', install );
   $( 'cat-lang' ).addEventListener( 'change', () => { langTouched = true; renderList(); } );
   $( 'cat-q' ).addEventListener( 'input', renderList );
   $( 'cat-list' ).addEventListener( 'change', ( ev ) => {
      const id = ev.target && ev.target.dataset && ev.target.dataset.ifid;
      if (!id) return;
      if (ev.target.checked) chosen.add( id ); else chosen.delete( id );
      renderSelection();
   } );
   window.addEventListener( 'beforeunload', ( e ) => { if (busy) e.preventDefault(); } );

   try {
      works = await loadCatalog();
      $( 'cat-state' ).hidden = true;
      $( 'cat-body' ).hidden = false;
      renderLanguages();
   } catch (e) {
      log( 'catalog: ' + e.message );
      $( 'cat-state' ).textContent = t( 'stories.catalog_down',
         'The story catalog could not be loaded. This computer needs an internet connection; try again in a moment.' );
   }
   render();
}

start();
