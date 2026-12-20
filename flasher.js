// Choosatron flasher: install a recovery image over USB with Web Serial.
//
// The firmware comes from the artifact site next door (choosatron.github.io/
// firmware/, written by the release workflow in choosatron-esp32-s3), on the same
// origin, so there is no CORS to arrange and no binary is duplicated here.
//
// Every release publishes one recovery image per board, choosatron-factory.bin:
// bootloader, partition table, otadata and app merged from 0x0. The three modes
// write different parts of that one file:
//
//   reinstall   0x0-0x9000 and 0xE000-end: everything but NVS. Settings and
//               stories stay. (What `idf.py flash` writes.)
//   settings    the whole image from 0x0. Its padding blanks NVS, so settings
//               go back to new; stories stay, because the image ends long
//               before the filesystem and the firmware's first start no longer
//               formats a filesystem that mounts (choosatron-esp32-s3 648d414).
//   wipe        erase the whole chip, then the whole image. Stories go too.
//
// Measured from this page on hardware in cdam-fniz.2; the README has the table.
//
// Each board has its own image, since the pin map is chosen when the firmware
// is built. The page connects first and reads which board the Choosatron has
// from the firmware already on it (detectBoard), then offers that board's
// images; it asks only when the unit holds no firmware it can read.
//
// Words go through t() (i18n.js); tools/extract_strings.py collects them.
//
// Query parameters, for testing only:
//   ?firmware=<url>   where releases.json lives (default ../firmware/)
//   ?board=<name>     which board's images to offer, whatever the unit says
//   ?after=no_reset   leave the chip in the flasher when done, so the flash can
//                     be read back before the firmware boots and writes to it
//   ?lang=<tag>       start in this language

import { ESPLoader, Transport } from './vendor/esptool-js-0.7.0/bundle.js';
import { t, use, match, current, LANGUAGES } from './i18n.js';

const params = new URLSearchParams( location.search );
const FIRMWARE_BASE = new URL( params.get( 'firmware' ) || '../firmware/', location.href ).href;
const KNOWN_BOARDS = [ 'wroom-v0.1', 'xiao-v0.1' ];
const QUERY_BOARD = KNOWN_BOARDS.includes( params.get( 'board' ) ) ? params.get( 'board' ) : null;
const RESTART = params.get( 'after' ) !== 'no_reset';
const ESPRESSIF_VID = 0x303a; // the S3's built-in USB-Serial-JTAG
const LANG_KEY = 'choosatron-flasher-lang';

// The flash layout (choosatron-esp32-s3 partitions.csv). Frozen once devices ship.
const PART_TABLE = 0x8000;
const NVS_START = 0x9000;
const NVS_END = 0xe000;
const OTADATA = 0xe000;
const APP = 0x10000;            // ota_0; a recovery image puts its app here
const SLOTS = [ APP, 0x3d0000 ]; // ota_0, ota_1
const SLOT_SIZE = 0x3c0000;
const FS_START = 0x790000;

// Offsets inside an app image.
const APP_DESC = 0x20;           // image header (24) + first segment header (8)
const APP_DESC_MAGIC = 0xabcd5432;
const SEG0_LEN = 0x1c;           // the first segment's length, in its header
// The board stamp right after the app description (choosatron-esp32-s3
// main/image_desc.h, cdam-lu2y): "CDAM", format, 3 reserved, board name (24).
const STAMP = 0x120;
const STAMP_MAGIC = 0x4d414443;

const $ = ( id ) => document.getElementById( id );

let releases = [];   // releases with a recovery image for any board, newest first
let releasesError = null;
let image = null;    // { bytes, version, board, sha256 } once chosen and checked
let session = null;  // { port, transport, loader } while connected
let board = null;    // the board whose images are offered: found, or chosen
let detected = null; // { board, how } from the unit's firmware, or null
let connected = false; // a connect has finished on this page at least once
let connecting = false;
let installing = false;
let loadSeq = 0;     // guards against an older download finishing after a newer pick

/* ---------------- small helpers ---------------- */

function esc( s ) {
   return String( s ?? '' ).replace( /[&<>"']/g, ( c ) =>
      ( { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' } )[c] );
}

const sleep = ( ms ) => new Promise( ( done ) => setTimeout( done, ms ) );

function mb( n ) { return t( 'size_mb', '$SIZE$ MB', { size: ( n / 1048576 ).toFixed( 1 ) } ); }

function log( line ) {
   const pre = $( 'log' );
   pre.textContent += line + '\n';
   pre.scrollTop = pre.scrollHeight;
}

function status( kind, html ) {
   const el = $( 'status' );
   el.className = 'status ' + kind;
   el.innerHTML = html;
   el.hidden = false;
}

// The log is kept: it holds what the connection found, for whoever helps.
function clearRun() {
   if (installing) return;
   $( 'status' ).hidden = true;
   progress( null );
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

function indexOfBytes( hay, needle ) {
   outer: for (let i = 0; i <= hay.length - needle.length; i++) {
      for (let j = 0; j < needle.length; j++) if (hay[i + j] !== needle[j]) continue outer;
      return i;
   }
   return -1;
}

// Markup: a link to the help at the end of the page.
const notFoundHelp = () => '<a href="#help">' + esc( t( 'see_not_found',
   'If it cannot connect, see "If the Choosatron is not found" below.' ) ) + '</a>';

/* ---------------- what is in an image ---------------- */

// Reads the image itself rather than trusting a file name or a list: a wrong
// image is the one mistake this page can make worse.
function inspect( bytes ) {
   if (bytes.length < APP + 0x100) {
      throw new Error( t( 'image.too_small', 'This file is too small to be a recovery image.' ) );
   }
   if (bytes[0] !== 0xe9 || bytes[APP] !== 0xe9 || bytes[PART_TABLE] !== 0xaa || bytes[PART_TABLE + 1] !== 0x50) {
      if (bytes[0] === 0xe9) {
         throw new Error( t( 'image.is_update',
            'This is an update image ($UPDATE$), not a recovery image. Pick $RECOVERY$, or install ' +
            'this one from the Firmware tab of the Choosatron’s own web page.',
            { update: 'choosatron.bin', recovery: 'choosatron-factory.bin' } ) );
      }
      throw new Error( t( 'image.not_recovery', 'This file is not a Choosatron recovery image.' ) );
   }
   if (bytes.length > FS_START) {
      throw new Error( t( 'image.too_big',
         'This image reaches into the story storage, so it is not a Choosatron recovery image.' ) );
   }
   const app = appHead( bytes.subarray( APP, APP + 0x200 ) ) || {};
   if (app.project && app.project !== 'choosatron') {
      throw new Error( t( 'image.other_project', 'This image is "$NAME$", not Choosatron firmware.',
                          { name: app.project } ) );
   }
   let found = app.stamped ? app.board : null;
   if (!app.stamped) {
      // Built before the stamp: the firmware names its pin map with one string
      // per board, and a build holds only its own.
      const enc = new TextEncoder();
      const names = KNOWN_BOARDS.filter( ( b ) => indexOfBytes( bytes, enc.encode( b ) ) >= 0 );
      found = names.length === 1 ? names[0] : null;
   }
   return { version: app.version || null, board: KNOWN_BOARDS.includes( found ) ? found : null };
}

// What the first bytes of an app image say: null if they are not one.
// `board` is the stamp's name ("devkit" included); `stamped` is false for
// firmware built before the stamp existed.
function appHead( head ) {
   if (head.length < STAMP + 32 || head[0] !== 0xe9) return null;
   const dv = new DataView( head.buffer, head.byteOffset, head.byteLength );
   if (dv.getUint32( APP_DESC, true ) !== APP_DESC_MAGIC) return null;
   const text = ( off, len ) => new TextDecoder().decode( head.subarray( off, off + len ) ).split( '\0' )[0];
   const stamped = dv.getUint32( STAMP, true ) === STAMP_MAGIC && head[STAMP + 4] >= 1;
   return {
      version: text( APP_DESC + 16, 32 ),
      project: text( APP_DESC + 48, 32 ),
      seg0: dv.getUint32( SEG0_LEN, true ),
      stamped,
      board: stamped ? text( STAMP + 8, 24 ) : null,
   };
}

function boardLabel( b ) {
   return b === 'wroom-v0.1' ? t( 'board.wroom', 'A new Choosatron (2026 board)' )
        : b === 'xiao-v0.1' ? t( 'board.xiao', 'An older Choosatron with the adapter board, or a XIAO board' )
        : b;
}

function showImage( img ) {
   const info = $( 'fw-info' );
   const unknown = t( 'unknown', 'unknown' );
   let rows = `<dt>${esc( t( 'info.version', 'Version' ) )}</dt><dd>${esc( img.version || unknown )}</dd>` +
              `<dt>${esc( t( 'info.size', 'Size' ) )}</dt><dd>${esc( mb( img.bytes.length ) )}</dd>` +
              `<dt>${esc( t( 'info.board', 'Built for' ) )}</dt><dd>${esc( img.board ? boardLabel( img.board ) : unknown )}</dd>`;
   if (img.sha256) rows += `<dt>SHA-256</dt><dd>${esc( img.sha256 )} &#10003;</dd>`;
   let note = '';
   if (img.board && board && img.board !== board) {
      note = `<p class="warn-text">${esc( t( 'image.other_board',
         'This image is for the other board. On this Choosatron the buttons and printer would ' +
         'not work until the right image is installed.' ) )}</p>`;
   } else if (!img.board) {
      note = `<p class="warn-text">${esc( t( 'image.board_unknown',
         'Could not tell which board this image was built for.' ) )}</p>`;
   }
   info.innerHTML = `<dl>${rows}</dl>${note}`;
   info.hidden = false;
}

function showError( message ) {
   const info = $( 'fw-info' );
   info.innerHTML = `<p class="bad-text">${esc( message )}</p>`;
   info.hidden = false;
}

/* ---------------- the release list ---------------- */

async function getJson( name ) {
   const res = await fetch( new URL( name, FIRMWARE_BASE ), { cache: 'no-store' } );
   if (res.status === 404) return null;
   if (!res.ok) throw new Error( `${name}: HTTP ${res.status}` );
   return res.json();
}

// releases.json lists every version; manifest.json only the newest per channel,
// and is the fallback while the history file does not exist yet.
async function loadReleases() {
   let list = [];
   const history = await getJson( 'releases.json' );
   if (history && Array.isArray( history.releases )) {
      list = history.releases;
   } else {
      const manifest = await getJson( 'manifest.json' );
      const channels = ( manifest && manifest.channels ) || {};
      list = Object.keys( channels ).map( ( ch ) => ( { ...channels[ch], channel: ch } ) );
   }
   return list.filter( ( r ) => r.boards && KNOWN_BOARDS.some( ( b ) => r.boards[b] && r.boards[b].factory_url ) );
}

// The releases that carry a recovery image for the board, or for any board
// while the board is not known yet.
function usable() {
   return releases.filter( ( r ) => !board || ( r.boards[board] && r.boards[board].factory_url ) );
}

function channelName( ch ) {
   return ch === 'stable' ? t( 'channel.stable', 'Stable' )
        : ch === 'beta' ? t( 'channel.beta', 'Beta' ) : ch;
}

function recommendedRelease() {
   const list = usable();
   return list.find( ( r ) => r.channel === 'stable' ) || list[0];
}

function renderLatest() {
   const latest = $( 'fw-latest' );
   const rec = recommendedRelease();
   if (releasesError) {
      latest.innerHTML = `<p class="bad-text">${esc( t( 'releases.unreadable',
         'Could not read the list of releases: $ERROR$', { error: releasesError } ) )}</p>`;
   } else if (!rec) {
      latest.innerHTML = `<p class="dim">${esc( board
         ? t( 'releases.none',
              'No firmware has been published for this board yet. You can still install a recovery image from this computer.' )
         : t( 'releases.none_any',
              'No firmware has been published yet. You can still install a recovery image from this computer.' ) )}</p>`;
   } else {
      const list = usable();
      const beta = list.find( ( r ) => r.channel === 'beta' );
      const newerBeta = beta && list.indexOf( beta ) < list.indexOf( rec );
      latest.innerHTML =
         `<div class="dim small">${esc( t( 'releases.recommended', 'Recommended' ) )}</div>` +
         `<div class="ver" translate="no">${esc( rec.version )}<span class="chan ${rec.channel === 'beta' ? 'beta' : ''}">${esc( channelName( rec.channel ) )}</span></div>` +
         `<div class="dim small">${esc( t( 'releases.released', 'Released $DATE$', { date: rec.released || '—' } ) )}</div>` +
         ( newerBeta ? `<div class="dim small">${esc( t( 'releases.newer_beta', 'A newer beta is in the list below.' ) )}</div>` : '' );
   }
}

function renderOptions() {
   const pick = $( 'fw-pick' );
   const keep = pick.value;
   const rec = recommendedRelease();
   pick.innerHTML = usable().map( ( r ) => {
      const i = releases.indexOf( r );
      const v = { version: r.version, channel: channelName( r.channel ), date: r.released || '—' };
      const label = r === rec
         ? t( 'releases.option_recommended', '$VERSION$ — $CHANNEL$, $DATE$ (recommended)', v )
         : t( 'releases.option', '$VERSION$ — $CHANNEL$, $DATE$', v );
      return `<option value="${i}">${esc( label )}</option>`;
   } ).join( '' ) + `<option value="file">${esc( t( 'releases.option_file', 'A file on this computer…' ) )}</option>`;
   pick.value = keep;
   if (pick.value !== keep || !keep) pick.value = rec ? String( releases.indexOf( rec ) ) : 'file';
   pick.disabled = installing;
}

async function onPick() {
   const seq = ++loadSeq;
   const value = $( 'fw-pick' ).value;
   image = null;
   $( 'fw-info' ).hidden = true;
   $( 'fw-file-row' ).hidden = value !== 'file';
   updateInstall();
   if (value === 'file') {
      if ($( 'fw-file' ).files[0]) onFile();
      return;
   }
   const info = $( 'fw-info' );
   if (!board) {
      info.innerHTML = `<p class="dim">${esc( t( 'releases.connect_first',
         'Connect the Choosatron first: the page downloads the firmware for the board it finds.' ) )}</p>`;
      info.hidden = false;
      return;
   }
   const r = releases[+value];
   const b = r.boards[board];
   info.innerHTML = `<p class="dim">${esc( t( 'releases.downloading', 'Downloading $VERSION$ ($SIZE$)…',
                                               { version: r.version, size: mb( b.factory_size || 0 ) } ) )}</p>`;
   info.hidden = false;
   try {
      const res = await fetch( b.factory_url, { cache: 'no-store' } );
      if (!res.ok) {
         throw new Error( t( 'releases.download_http', 'The download failed (HTTP $STATUS$).', { status: res.status } ) );
      }
      const bytes = new Uint8Array( await res.arrayBuffer() );
      if (seq !== loadSeq) return;
      const sha = await sha256Hex( bytes );
      if (b.factory_sha256 && sha !== b.factory_sha256) {
         throw new Error( t( 'releases.damaged',
            'The download is damaged: it does not match the release. Reload the page and try again.' ) );
      }
      const found = inspect( bytes );
      image = { bytes, version: found.version || r.version, board: found.board, sha256: b.factory_sha256 ? sha : null };
      showImage( image );
   } catch (e) {
      if (seq !== loadSeq) return;
      showError( e instanceof TypeError
         ? t( 'releases.download_failed', 'The download failed. Check the internet connection and try again.' )
         : e.message );
   }
   updateInstall();
}

async function onFile() {
   const seq = ++loadSeq;
   const file = $( 'fw-file' ).files[0];
   image = null;
   updateInstall();
   if (!file) return;
   try {
      const bytes = new Uint8Array( await file.arrayBuffer() );
      if (seq !== loadSeq) return;
      const found = inspect( bytes );
      image = { bytes, version: found.version, board: found.board, sha256: null };
      showImage( image );
   } catch (e) {
      showError( e.message );
   }
   updateInstall();
}

/* ---------------- mode and the button ---------------- */

function mode() { return document.querySelector( 'input[name=mode]:checked' ).value; }

function updateInstall() {
   const m = mode();
   const busy = installing || connecting;
   $( 'wipe-confirm-row' ).hidden = m !== 'wipe';
   const btn = $( 'install' );
   btn.classList.toggle( 'danger', m === 'wipe' );
   btn.textContent = m === 'wipe' ? t( 'install.wipe', 'Erase everything and install' )
                   : m === 'settings' ? t( 'install.settings', 'Install and reset settings' )
                   : t( 'install.button', 'Install' );
   btn.disabled = busy || !session || !board || !image || ( m === 'wipe' && !$( 'wipe-confirm' ).checked );
   for (const el of document.querySelectorAll( '#fw-file, input[name=mode], input[name=board], #wipe-confirm, #lang' )) {
      el.disabled = busy;
   }
   $( 'fw-pick' ).disabled = busy || !$( 'fw-pick' ).options.length;
   const conn = $( 'connect' );
   conn.disabled = busy;
   $( 'watch' ).disabled = busy || !!session;
   conn.textContent = session ? t( 'connect.disconnect', 'Disconnect and restart the Choosatron' )
                              : connected ? t( 'connect.again', 'Connect again' )
                              : t( 'connect.button', 'Connect' );
}

function partsFor( m, bytes ) {
   if (m === 'reinstall') {
      // Everything but NVS: bootloader and partition table, then otadata and app.
      return [ { data: bytes.slice( 0, NVS_START ), address: 0 },
               { data: bytes.slice( NVS_END ), address: NVS_END } ];
   }
   return [ { data: bytes.slice(), address: 0 } ];
}

/* ---------------- connecting, and which board it has ---------------- */

const terminal = {
   clean() {},
   writeLine( data ) { log( data ); },
   write( data ) { log( data ); },
};

const strong = ( s ) => `<strong>${esc( s )}</strong>`;

// A line that only reports a success goes by itself, as on the Choosatron's own
// page (js/api.js Status). One that shows standing state, says what to do next, or
// reports a failure or a finished install stays until the next action replaces it.
const DONE_MS = 4000;

// Writes one of the lines in step 1. html is a function, so a change of language
// can write it again. kind null hides the line; fades is for a passing success.
const lines = {}; // id -> { kind, html, fades, timer } while shown
function line( id, kind, html, fades ) {
   const el = $( id );
   if (lines[id]) clearTimeout( lines[id].timer );
   delete lines[id];
   el.hidden = kind === null;
   if (kind === null) return;
   el.className = 'status ' + kind;
   el.innerHTML = html();
   lines[id] = { kind, html, fades, timer: fades ? setTimeout( () => line( id, null ), DONE_MS ) : 0 };
}

const connStatus = ( kind, html, fades ) => line( 'conn-status', kind, html, fades );
const watchStatus = ( kind, html, fades ) => line( 'watch-status', kind, html, fades );

// Reads flash in small blocks, each acknowledged before the next is sent. Not
// loader.readFlash(): it asks for 4 KB blocks, and Chrome on a Mac drops a byte or
// two from bursts of 512 and up from the ESP32-S3's USB port (seen mostly in
// erased flash), which leaves the read waiting for them. 256 arrive whole. The
// stub's MD5 of the data follows as its own packet.
const READ_BLOCK = 256;
const READ_TIMEOUT = 3000; // ms, for one block

async function readFlash( loader, addr, size ) {
   const words = ( ...values ) => new Uint8Array( Uint32Array.from( values ).buffer ); // little-endian
   await loader.checkCommand( 'read flash', loader.ESP_READ_FLASH, words( addr, size, READ_BLOCK, 1 ) );
   const data = new Uint8Array( size );
   for (let done = 0; done < size;) {
      const block = await loader.transport.read( READ_TIMEOUT );
      if (done + block.length > size) throw new Error( `Reading 0x${addr.toString( 16 )}: too much data.` );
      data.set( block, done );
      done += block.length;
      await loader.transport.write( words( done ) );
   }
   const digest = await loader.transport.read( READ_TIMEOUT );
   const hex = [ ...digest ].map( ( b ) => b.toString( 16 ).padStart( 2, '0' ) ).join( '' );
   if (digest.length !== 16 || hex !== SparkMD5.ArrayBuffer.hash( data.buffer )) {
      throw new Error( `Reading 0x${addr.toString( 16 )}: the data does not match its checksum.` );
   }
   return data;
}

function scanProgress( fraction, text ) {
   $( 'scan' ).hidden = fraction === null;
   if (fraction === null) return;
   $( 'scan-fill' ).style.width = Math.round( fraction * 100 ) + '%';
   $( 'scan-text' ).textContent = text || '';
}

// esp_rom_crc32_le( UINT32_MAX, ... ), which is what signs an otadata entry.
function otaCrc( bytes ) {
   let c = 0;
   for (const b of bytes) {
      c ^= b;
      for (let k = 0; k < 8; k++) c = c & 1 ? ( c >>> 1 ) ^ 0xedb88320 : c >>> 1;
   }
   return ~c >>> 0;
}

// Which slot the bootloader starts: the valid otadata entry with the highest
// sequence number names it; with none, ota_0. Entries are esp_ota_select_entry_t:
// seq (4), label (20), state (4), crc (4), one per 4 KB sector.
function bootSlot( otadata ) {
   const dv = new DataView( otadata.buffer, otadata.byteOffset, otadata.byteLength );
   let best = 0;
   for (const off of [ 0, 0x1000 ]) {
      const seq = dv.getUint32( off, true );
      const state = dv.getUint32( off + 24, true );
      if (seq === 0xffffffff || seq === 0) continue;
      if (dv.getUint32( off + 28, true ) !== otaCrc( otadata.subarray( off, off + 4 ) )) continue;
      if (state === 3 || state === 4) continue; // ESP_OTA_IMG_INVALID, _ABORTED
      best = Math.max( best, seq );
   }
   return best ? ( best - 1 ) % SLOTS.length : 0;
}

// Reads which board the unit has from the firmware on it, in a second for
// firmware that carries the board stamp. Firmware from before the stamp is
// searched for its board name instead, which reads up to the first part of the
// app (~1.5 MB); a unit with no Choosatron firmware gives null.
async function detectBoard( loader ) {
   const boot = bootSlot( await readFlash( loader, OTADATA, 0x2000 ) );
   const order = [ boot, 1 - boot ];
   const heads = [];
   for (const i of order) {
      const head = appHead( await readFlash( loader, SLOTS[i], 0x200 ) );
      log( `Slot ota_${i}${i === boot ? ' (boots)' : ''}: ` + ( !head ? 'no app'
         : `${head.project} ${head.version}, ${head.stamped ? 'board ' + head.board : 'no board stamp'}` ) );
      heads.push( [ i, head ] );
   }
   const apps = heads.filter( ( [ , h ] ) => h && h.project === 'choosatron' );
   const stamped = apps.filter( ( [ , h ] ) => KNOWN_BOARDS.includes( h.board ) );
   if (stamped.length) {
      if (stamped.length === 2 && stamped[0][1].board !== stamped[1][1].board) {
         log( 'The two slots are for different boards; going by the one that boots.' );
      }
      return { board: stamped[0][1].board, how: 'stamp' };
   }
   for (const [ i, h ] of apps) {
      if (h.stamped) continue; // a devkit build says so, and names no board here
      const found = await scanSlot( loader, SLOTS[i], Math.min( h.seg0 + 0x20, SLOT_SIZE ) );
      if (found) return { board: found, how: 'scan' };
   }
   return null;
}

async function scanSlot( loader, start, length ) {
   const CHUNK = 0x10000;
   const enc = new TextEncoder();
   const names = [ ...KNOWN_BOARDS, 'devkit' ].map( ( b ) => [ b, enc.encode( b ) ] );
   let tail = new Uint8Array( 0 );
   try {
      for (let done = 0; done < length; done += CHUNK) {
         scanProgress( done / length, t( 'connect.scanning', 'Looking for the board in older firmware: $DONE$ of $TOTAL$',
                                         { done: mb( done ), total: mb( length ) } ) );
         const chunk = await readFlash( loader, start + done, Math.min( CHUNK, length - done ) );
         const hay = new Uint8Array( tail.length + chunk.length );
         hay.set( tail );
         hay.set( chunk, tail.length );
         for (const [ name, bytes ] of names) {
            if (indexOfBytes( hay, bytes ) >= 0) {
               log( `Found "${name}" in the app at 0x${start.toString( 16 )}.` );
               return KNOWN_BOARDS.includes( name ) ? name : null;
            }
         }
         tail = hay.slice( -16 );
      }
      log( `No board name in the first 0x${length.toString( 16 )} bytes at 0x${start.toString( 16 )}.` );
      return null;
   } finally {
      scanProgress( null );
   }
}

function renderBoard() {
   $( 'board-row' ).hidden = !connected;
   $( 'board-question' ).hidden = !!detected;
   $( 'board-differs' ).hidden = !detected || !board || board === detected.board;
   for (const r of document.querySelectorAll( 'input[name=board]' )) r.checked = r.value === board;
}

function describeBoard() {
   if (!detected) {
      return esc( t( 'connect.unknown',
         'Connected. This Choosatron has no firmware the page can read, so it cannot tell which board it has.' ) );
   }
   return esc( detected.board === 'wroom-v0.1'
      ? t( 'connect.found_wroom', 'Connected. This is a new Choosatron, with the 2026 board.' )
      : t( 'connect.found_xiao', 'Connected. This is an older Choosatron with the adapter board, or one with a XIAO board.' ) );
}

function setBoard( b ) {
   const changed = b !== board;
   board = b;
   renderBoard();
   if (!changed) return;
   renderLatest();
   renderOptions();
   onPick();
}

// Restarts the unit into its firmware, with the RTC watchdog, as esptool.py does.
// Resetting over the USB port's RTS line keeps the BOOT button's last reading, so
// a unit put in recovery mode by hand would only come back to recovery mode.
async function restartUnit( loader ) {
   const RTC = 0x60008000; // ESP32-S3 RTC_CNTL
   await loader.writeReg( RTC + 0x12c, 0, 1 );       // OPTION1: do not force download mode
   await loader.writeReg( RTC + 0xb0, 0x50d83aa1 );  // WDTWPROTECT: unlock
   await loader.writeReg( RTC + 0x9c, 2000 );        // WDTCONFIG1: a few ms
   try {
      await loader.writeReg( RTC + 0x98, 0xd0000102 ); // WDTCONFIG0: on, reset the system
   } catch (e) { /* it can restart before it answers */ }
   await sleep( 500 );
}

async function closeSession( restart ) {
   const s = session;
   session = null;
   if (!s) return;
   if (restart) {
      try { await restartUnit( s.loader ); } catch (e) { /* unplugged */ }
   }
   try { await s.transport.disconnect(); } catch (e) { /* already gone */ }
}

async function onConnect() {
   if (session) {
      // Leave it running its firmware, not waiting in the flasher.
      connecting = true;
      updateInstall();
      stopWatch();
      await closeSession( true );
      connecting = false;
      connStatus( 'ok', () => esc( t( 'connect.restarted', 'Disconnected. The Choosatron is restarting.' ) ), true );
      updateInstall();
      return;
   }
   let port;
   try {
      port = await navigator.serial.requestPort( { filters: [ { usbVendorId: ESPRESSIF_VID } ] } );
   } catch (e) {
      // NotFoundError is the person closing the chooser, or there being nothing to choose.
      connStatus( 'bad', e.name === 'NotFoundError'
         ? () => esc( t( 'install.none_chosen', 'No Choosatron was chosen.' ) ) + ' ' + notFoundHelp()
         : () => esc( e.message ) );
      return;
   }
   await connectTo( port, 'default_reset' );
}

// reset: 'default_reset' puts the unit in recovery mode over USB; 'no_reset' is for
// one that is in it already.
async function connectTo( port, reset ) {
   connecting = true;
   clearRun();
   $( 'log' ).textContent = '';
   updateInstall();
   let transport, loader;
   const open = async ( how ) => {
      transport = new Transport( port, false );
      loader = new ESPLoader( { transport, baudrate: 921600, romBaudrate: 921600, terminal } );
      await loader.main( how );
   };
   try {
      connStatus( 'busy', () => esc( t( 'install.connecting', 'Connecting to the Choosatron…' ) ) );
      await open( reset );

      const chip = loader.chip && loader.chip.CHIP_NAME;
      if (!/ESP32-S3/.test( chip || '' )) {
         throw new Error( t( 'install.wrong_chip',
            'This device is $CHIP$, not a Choosatron (ESP32-S3). Nothing was written.',
            { chip: chip || t( 'unknown', 'unknown' ) } ) );
      }
      const size = await loader.detectFlashSize();
      if (size && size !== '16MB') {
         throw new Error( t( 'install.wrong_flash',
            'This board has $SIZE$ of flash; a Choosatron has 16MB. Nothing was written.', { size } ) );
      }
      session = { port, transport, loader };

      connStatus( 'busy', () => esc( t( 'connect.reading', 'Reading which board this Choosatron has…' ) ) );
      try {
         detected = await detectBoard( loader );
      } catch (e) {
         // The stub is stuck in the read: start it again, and ask which board it is.
         log( 'Could not read the board: ' + ( e.message || e ) );
         detected = null;
         session = null;
         try { await transport.disconnect(); } catch (err) { /* already gone */ }
         await open( 'default_reset' );
         session = { port, transport, loader };
      }
      log( detected ? `Board: ${detected.board} (from the ${detected.how === 'stamp' ? 'board stamp' : 'firmware search'})`
                    : 'Board: not found in the firmware on the unit.' );
      connected = true;
      if (reset !== 'no_reset') stopWatch();
      connStatus( detected ? 'ok' : 'busy', describeBoard );
      setBoard( QUERY_BOARD || ( detected && detected.board ) || board );
   } catch (e) {
      log( String( e && e.stack || e ) );
      await closeSession( false );
      try { await transport.disconnect(); } catch (err) { /* already gone */ }
      connStatus( 'bad', () => strong( t( 'connect.failed', 'Could not connect.' ) ) + ' ' + esc( e.message || e ) +
                               '<br>' + notFoundHelp() );
      watching = true;
      watchStatus( 'busy', watchPrompt );
   } finally {
      connecting = false;
      updateInstall();
   }
}

/* ---------------- recovery mode by hand ---------------- */

// The buttons give no sign that they worked, so the page gives one. A RESET makes the
// unit's USB port leave and come back, which the browser reports for a unit this page
// was allowed to use before; only one in recovery mode then answers a sync that was
// not preceded by a reset.
let watching = false;
let probing = false;

function stopWatch() {
   watching = false;
   watchStatus( null );
}

const watchPrompt = () => esc( t( 'watch.waiting',
   'Watching for recovery mode: hold $BOOT$, press and release $RESET$, then let go of $BOOT$. ' +
   'This page says here whether it worked. On the adapter board the buttons are marked B and R.',
   { boot: 'BOOT', reset: 'RESET' } ) );

async function onWatch() {
   const ports = await navigator.serial.getPorts();
   const allowed = ports.some( ( p ) => p.getInfo().usbVendorId === ESPRESSIF_VID );
   watching = allowed;
   watchStatus( 'busy', allowed ? watchPrompt : () => esc( t( 'watch.not_allowed',
      'The browser does not let this page see the Choosatron yet. Use the buttons, then press Connect: ' +
      'if the Choosatron is now in the list, pick it.' ) ) );
   $( 'watch-status' ).scrollIntoView( { block: 'center' } );
}

// true in recovery mode, false when its firmware is running.
async function inRecoveryMode( port ) {
   for (let attempt = 1; ; attempt++) {
      const transport = new Transport( port, false );
      const loader = new ESPLoader( { transport, baudrate: 921600, romBaudrate: 921600, terminal } );
      try {
         await loader.connect( 'no_reset', 2, false );
         return true;
      } catch (e) {
         if (/Failed to connect/.test( e.message )) return false;
         if (attempt === 3) throw e; // the port would not open
      } finally {
         try { await transport.disconnect(); } catch (e) { /* not open */ }
      }
      await sleep( 500 );
   }
}

async function onPortBack( port ) {
   if (!watching || probing || connecting || installing || session) return;
   if (port.getInfo().usbVendorId !== ESPRESSIF_VID) return;
   probing = connecting = true;
   updateInstall();
   watchStatus( 'busy', () => esc( t( 'watch.checking', 'The Choosatron restarted. Checking…' ) ) );
   let recovery = false;
   try {
      await sleep( 700 ); // its port has just come back
      recovery = await inRecoveryMode( port );
      if (recovery) {
         watching = false;
         watchStatus( 'ok', () => strong( t( 'watch.on', 'Recovery mode is on.' ) ), true );
      } else {
         watchStatus( 'bad', () => esc( t( 'watch.off',
            'It restarted, but not in recovery mode. Keep holding $BOOT$ until you have let go of $RESET$. Try again: this page is still watching.',
            { boot: 'BOOT', reset: 'RESET' } ) ) );
      }
   } catch (e) {
      // Unplugged, or reset again while it was being checked.
      log( 'Could not check for recovery mode: ' + ( e.message || e ) );
      watchStatus( 'busy', watchPrompt );
   } finally {
      probing = connecting = false;
      updateInstall();
   }
   if (recovery) await connectTo( port, 'no_reset' );
}

/* ---------------- installing ---------------- */

async function install() {
   const m = mode();
   const img = image;
   if (!img || !session) return;
   const { loader } = session;

   installing = true;
   updateInstall();
   progress( 0, '' );
   try {
      const parts = partsFor( m, img.bytes );
      const total = parts.reduce( ( n, p ) => n + p.data.length, 0 );
      const before = parts.map( ( _, i ) => parts.slice( 0, i ).reduce( ( n, p ) => n + p.data.length, 0 ) );
      const writing = esc( t( 'install.writing', 'Installing. Leave the cable connected…' ) );
      status( 'busy', m === 'wipe'
         ? esc( t( 'install.erasing', 'Erasing the whole memory. This takes up to a minute…' ) )
         : writing );
      await loader.writeFlash( {
         fileArray: parts,
         flashMode: 'keep', flashFreq: 'keep', flashSize: 'keep',
         eraseAll: m === 'wipe',
         compress: true,
         reportProgress( fileIndex, written ) {
            if (m === 'wipe') status( 'busy', writing );
            const done = before[fileIndex] + written;
            progress( done / total, t( 'install.progress', '$DONE$ of $TOTAL$', { done: mb( done ), total: mb( total ) } ) );
         },
         // Each part is read back from the flash and compared.
         calculateMD5Hash: ( data ) => SparkMD5.ArrayBuffer.hash(
            data.buffer.slice( data.byteOffset, data.byteOffset + data.byteLength ) ),
      } );
      progress( 1, t( 'install.verified', '$TOTAL$ written and verified', { total: mb( total ) } ) );
      if (RESTART) await restartUnit( loader );
      else log( 'Left in the flasher (?after=no_reset): press RESET to start it.' );

      const v = { version: img.version || '' };
      status( 'ok', strong( t( 'done.title', 'Done.' ) ) + ' ' + esc( m === 'reinstall'
         ? t( 'done.reinstall',
              '$VERSION$ is installed and the Choosatron is restarting. Its stories, playlists and settings are as they were.', v )
         : m === 'settings'
         ? t( 'done.settings',
              '$VERSION$ is installed and the Choosatron is restarting with its settings as new. It comes up as its own open Wi-Fi network, named Choosatron-, to set up again. Its stories and playlists are kept.', v )
         : t( 'done.wipe',
              '$VERSION$ is installed on an erased Choosatron, which is restarting as new. It prints its setup slip and comes up as its own open Wi-Fi network, named Choosatron-.', v ) ) );
   } catch (e) {
      log( String( e && e.stack || e ) );
      status( 'bad', strong( t( 'failed.title', 'The install did not finish.' ) ) + ' ' +
         esc( e.message || e ) + '<br>' +
         esc( t( 'failed.again', 'Nothing is lost by trying again: reconnect the cable, press Connect again, then Install.' ) ) +
         ' ' + notFoundHelp() );
   } finally {
      // The unit restarts (or is left in the flasher), so a further install
      // starts from a new connection.
      await closeSession( false );
      connStatus( 'busy', () => esc( t( 'connect.closed', 'Disconnected. To install again, press Connect again.' ) ), true );
      installing = false;
      updateInstall();
   }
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
   document.title = t( 'page_title', 'Choosatron Flasher' );
   renderLatest();
   if ($( 'fw-pick' ).options.length) renderOptions();
   if (image) showImage( image );
   for (const [ id, l ] of Object.entries( lines )) line( id, l.kind, l.html, l.fades );
   updateInstall();
}

/* ---------------- wiring ---------------- */

async function start() {
   const langSel = $( 'lang' );
   langSel.innerHTML = LANGUAGES.map( ( [ tag, name ] ) => `<option value="${tag}">${esc( name )}</option>` ).join( '' );
   const startTag = params.get( 'lang' ) || storedLanguage() ||
                    match( navigator.languages && navigator.languages.length ? navigator.languages : [ navigator.language ] );
   await setLanguage( startTag, false );
   langSel.addEventListener( 'change', () => { clearRun(); setLanguage( langSel.value, true ); } );

   if (!( 'serial' in navigator ) || !window.isSecureContext) {
      $( 'no-serial' ).hidden = false;
      $( 'app' ).hidden = true;
      return;
   }

   // Changing any choice starts a new run: the last run's progress and result
   // describe something that is no longer on screen. The erase confirmation is
   // given again every time "Erase everything" is chosen.
   const fresh = ( fn ) => () => { clearRun(); fn(); };
   $( 'fw-pick' ).addEventListener( 'change', fresh( onPick ) );
   $( 'fw-file' ).addEventListener( 'change', fresh( onFile ) );
   for (const r of document.querySelectorAll( 'input[name=mode]' )) {
      r.addEventListener( 'change', fresh( () => { $( 'wipe-confirm' ).checked = false; updateInstall(); } ) );
   }
   $( 'wipe-confirm' ).addEventListener( 'change', fresh( updateInstall ) );
   $( 'install' ).addEventListener( 'click', install );
   $( 'connect' ).addEventListener( 'click', onConnect );
   $( 'watch' ).addEventListener( 'click', onWatch );
   navigator.serial.addEventListener( 'connect', ( e ) => onPortBack( e.target ) );
   for (const r of document.querySelectorAll( 'input[name=board]' )) {
      r.addEventListener( 'change', fresh( () => setBoard( r.value ) ) );
   }
   navigator.serial.addEventListener( 'disconnect', async ( e ) => {
      if (!session || e.target !== session.port || installing) return;
      await closeSession( false );
      connStatus( 'bad', () => esc( t( 'connect.lost', 'The Choosatron was disconnected. Connect it again to install.' ) ) );
      updateInstall();
   } );
   window.addEventListener( 'beforeunload', ( e ) => { if (installing) e.preventDefault(); } );

   $( 'fw-latest' ).textContent = t( 'releases.loading', 'Loading the list of releases…' );
   try {
      releases = await loadReleases();
   } catch (e) {
      releases = [];
      releasesError = e.message;
   }
   board = QUERY_BOARD;
   renderLatest();
   renderOptions();
   onPick();
}

start();
