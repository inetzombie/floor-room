/* Floor — per-speaker-track audio rooms over a PeerJS mesh.
 *
 * Topology: star for control (everyone keeps a data connection to the host, who
 * owns the roster, roles, hand queue and floor settings) and a mesh for audio
 * (every speaker opens a one-way media call to every other participant, so each
 * speaker arrives as a separate MediaStreamTrack). Each remote track is routed
 * through its own Web Audio chain:
 *   source -> analyser
 *   source -> userGain (slider/mute) -> duckGain (floor control) -> boostGain (crowd) -> master -> destination
 */
(() => {
'use strict';

const PEER_OPTS = {
  host: '0.peerjs.com', port: 443, path: '/', secure: true, debug: 0,
  config: { iceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' },
    // PeerJS public TURN relays (published default credentials) for peers behind strict NATs.
    { urls: ['turn:eu-0.turn.peerjs.com:3478', 'turn:us-0.turn.peerjs.com:3478'], username: 'peerjs', credential: 'peerjsp' },
  ] },
};
const PREFIX = 'floor1-';
const VAD_ON = 0.02;          // RMS threshold to start "speaking"
const VAD_OFF = 0.012;        // lower threshold to keep speaking (hysteresis)
const HANG_MS = 600;          // keep speaking this long after level drops
const DUCK = Math.pow(10, -15 / 20); // -15 dB
const MAX_SPEAKERS = 6;
const PREFS_KEY = 'floor.speakerPrefs.v1';
const SETTINGS_KEY = 'floor.settings.v1';

const $ = (id) => document.getElementById(id);
const isSpeakerRole = (r) => r === 'host' || r === 'speaker';

// ---------- state ----------
const S = {
  room: null, name: null, wantHost: false, hostKey: null,
  peer: null, myId: null, isHost: false,
  hostConn: null, conns: new Map(),      // host: peerId -> DataConnection
  people: new Map(),                     // peerId -> {id,name,role,hand,handAt,fires,muted}
  settings: { floorLock: null, turnCap: 0, floorControl: true },
  localStream: null, micMuted: false,
  outCalls: new Map(),                   // peerId -> MediaConnection (we send our mic)
  inCalls: new Map(),                    // peerId -> MediaConnection (we receive)
  audio: new Map(),                      // peerId -> track node chain
  self: { level: 0, speaking: false, lastVoice: 0, utterStart: 0, turnStart: 0, talk: 0 },
  floor: null,                           // current floor holder id (computed locally)
  prefs: loadJSON(PREFS_KEY, {}),
  opts: Object.assign({ floorCtl: true, crowdBoost: false, overlapMute: false, master: 1 }, loadJSON(SETTINGS_KEY, {})),
  ctx: null, master: null, joined: false, left: false,
};

function loadJSON(k, d) { try { return Object.assign({}, d, JSON.parse(localStorage.getItem(k) || '{}')); } catch { return Object.assign({}, d); } }
function saveJSON(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} }
function prefFor(name) {
  const k = (name || '').trim().toLowerCase();
  if (!S.prefs[k]) S.prefs[k] = { vol: 1, muted: false, saved: false };
  return S.prefs[k];
}
function savePrefs() { saveJSON(PREFS_KEY, S.prefs); }

const clean = (s, n) => String(s || '').replace(/[<>&"']/g, '').trim().slice(0, n);
const roomCode = () => Math.random().toString(36).slice(2, 8);
const randId = () => Math.random().toString(36).slice(2, 10);
const hostPeerId = (room) => PREFIX + room + '-host';
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function toast(msg, ms = 2600) {
  const t = $('toast'); t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.add('hidden'), ms);
}
function setStatus(msg, cls) { const s = $('statusBar'); s.textContent = msg; s.className = 'status' + (cls ? ' ' + cls : ''); }

// ---------- lobby ----------
const params = new URLSearchParams(location.search);
if (params.get('room')) $('roomInput').value = params.get('room');
try { $('nameInput').value = localStorage.getItem('floor.name') || ''; } catch {}

$('createBtn').onclick = () => startLobby(true);
$('joinBtn').onclick = () => startLobby(false);

function startLobby(asHost) {
  const name = clean($('nameInput').value, 24);
  if (!name) { $('lobbyMsg').textContent = 'Pick a name first.'; return; }
  let room = clean($('roomInput').value, 24).toLowerCase().replace(/[^a-z0-9-]/g, '');
  if (!room) {
    if (!asHost) { $('lobbyMsg').textContent = 'Enter a room code, or start a new room.'; return; }
    room = roomCode();
  }
  try { localStorage.setItem('floor.name', name); } catch {}
  S.name = name; S.room = room;
  const hk = 'floor.hostKey.' + room;
  if (asHost) {
    let key = null; try { key = localStorage.getItem(hk); } catch {}
    if (!key) { key = randId() + randId(); try { localStorage.setItem(hk, key); } catch {} }
    S.hostKey = key; S.wantHost = true;
  } else {
    try { S.hostKey = localStorage.getItem(hk); } catch {}
    S.wantHost = !!S.hostKey; // the creator rejoining their room becomes host again
  }
  history.replaceState(null, '', location.pathname + '?room=' + encodeURIComponent(room));
  $('lobby').classList.add('hidden');
  $('room').classList.remove('hidden');
  $('roomLabel').textContent = 'room ' + room;
  ensureAudio();
  connectPeer(0);
}

// ---------- audio context ----------
function ensureAudio() {
  if (S.ctx) { if (S.ctx.state !== 'running') S.ctx.resume().catch(() => {}); return; }
  const AC = window.AudioContext || window.webkitAudioContext;
  S.ctx = new AC();
  S.master = S.ctx.createGain();
  S.master.gain.value = S.opts.master;
  S.master.connect(S.ctx.destination);
  S.ctx.onstatechange = () => {
    $('enableAudioBtn').classList.toggle('hidden', S.ctx.state === 'running' || !S.joined);
  };
  S.ctx.resume().catch(() => {});
  // iOS: a silent buffer helps unlock audio on gesture
  try { const b = S.ctx.createBuffer(1, 1, 22050); const s = S.ctx.createBufferSource(); s.buffer = b; s.connect(S.ctx.destination); s.start(0); } catch {}
}
$('enableAudioBtn').onclick = () => { ensureAudio(); S.ctx.resume().then(() => $('enableAudioBtn').classList.add('hidden')); };
document.addEventListener('touchend', () => { if (S.ctx && S.ctx.state !== 'running') S.ctx.resume().catch(() => {}); }, { passive: true });
document.addEventListener('click', () => { if (S.ctx && S.ctx.state !== 'running') S.ctx.resume().catch(() => {}); });

// ---------- peer / signaling ----------
function connectPeer(attempt) {
  setStatus('Connecting to the room…');
  const id = S.wantHost ? hostPeerId(S.room) : PREFIX + S.room + '-' + randId();
  const peer = new Peer(id, PEER_OPTS);
  S.peer = peer;
  peer.on('open', (pid) => {
    S.myId = pid;
    if (S.wantHost) becomeHost(); else connectToHost(0);
  });
  peer.on('connection', (conn) => {
    if (!S.isHost) { conn.on('open', () => conn.close()); return; }
    hostAccept(conn);
  });
  peer.on('call', onIncomingCall);
  peer.on('disconnected', () => { if (!S.left) { setStatus('Reconnecting…'); try { peer.reconnect(); } catch {} } });
  peer.on('error', (err) => {
    const type = err && err.type;
    if (type === 'unavailable-id' && S.wantHost) {
      // Either we are the host reloading (old id lingers a moment) or someone else hosts.
      if (attempt < 4) { try { peer.destroy(); } catch {} setTimeout(() => connectPeer(attempt + 1), 1500); return; }
      S.wantHost = false; connectPeer(0); return;
    }
    if (type === 'peer-unavailable') {
      setStatus('Waiting for the host to open this room…', 'bad');
      setTimeout(() => { if (!S.joined && !S.left) connectToHost(0); }, 3000);
      return;
    }
    if (type === 'network' || type === 'server-error' || type === 'socket-error' || type === 'socket-closed') {
      setStatus('Connection problem (' + type + '). Retrying…', 'bad');
      return;
    }
    console.warn('peer error', err);
  });
}

function becomeHost() {
  S.isHost = true; S.joined = true;
  S.people.set(S.myId, { id: S.myId, name: S.name, role: 'host', hand: false, handAt: 0, fires: 0, muted: false });
  setStatus('You are the host. Share the link to invite people.', 'ok');
  $('hostPanel').classList.remove('hidden');
  acquireMic().then(() => { render(); });
  render();
}

function connectToHost() {
  if (S.left || S.isHost) return;
  const conn = S.peer.connect(hostPeerId(S.room), { reliable: true, metadata: { name: S.name } });
  S.hostConn = conn;
  conn.on('open', () => {
    send(conn, { t: 'hello', name: S.name, hostKey: S.hostKey || undefined });
  });
  conn.on('data', onHostMessage);
  conn.on('close', () => {
    if (S.left) return;
    setStatus('Lost the host. Reconnecting…', 'bad');
    setTimeout(() => connectToHost(), 2500);
  });
  conn.on('error', () => {});
}

function send(conn, msg) { try { if (conn && conn.open) conn.send(msg); } catch (e) { console.warn(e); } }
function sendHost(msg) { if (S.isHost) handleHostMsg(S.myId, msg); else send(S.hostConn, msg); }
function broadcast(msg, except) {
  for (const [pid, c] of S.conns) if (pid !== except) send(c, msg);
}

// host side of data connections
function hostAccept(conn) {
  conn.on('data', (msg) => handleHostMsg(conn.peer, msg, conn));
  conn.on('close', () => hostDrop(conn.peer));
  conn.on('error', () => hostDrop(conn.peer));
}
function hostDrop(pid) {
  S.conns.delete(pid);
  if (S.people.delete(pid)) {
    if (S.settings.floorLock === pid) S.settings.floorLock = null;
    pushState();
  }
}
function roster() { return [...S.people.values()]; }
function pushState() {
  const msg = { t: 'state', people: roster(), settings: S.settings, hostId: S.myId };
  broadcast(msg);
  applyState(msg);
}
function handleHostMsg(pid, msg, conn) {
  if (!msg || typeof msg !== 'object') return;
  const me = S.people.get(pid);
  switch (msg.t) {
    case 'hello': {
      if (conn) S.conns.set(pid, conn);
      const name = clean(msg.name, 24) || 'Guest';
      S.people.set(pid, { id: pid, name, role: 'listener', hand: false, handAt: 0, fires: 0, muted: false });
      if (conn) send(conn, { t: 'welcome', you: pid });
      pushState();
      break;
    }
    case 'hand':
      if (me && me.role === 'listener') { me.hand = !!msg.up; me.handAt = Date.now(); pushState(); }
      break;
    case 'approve': {
      if (!isSpeakerRole(me && me.role)) break;
      const target = S.people.get(msg.id);
      if (!target || target.role !== 'listener') break;
      const speakers = roster().filter((p) => isSpeakerRole(p.role)).length;
      if (speakers >= MAX_SPEAKERS) { notify(pid, 'Room is at the ' + MAX_SPEAKERS + '-speaker demo limit.'); break; }
      target.role = 'speaker'; target.hand = false; pushState();
      break;
    }
    case 'deny': {
      const target = S.people.get(msg.id);
      if (target) { target.hand = false; pushState(); }
      break;
    }
    case 'demote': {
      const target = S.people.get(msg.id);
      if (target && target.role === 'speaker') { target.role = 'listener'; if (S.settings.floorLock === target.id) S.settings.floorLock = null; pushState(); }
      break;
    }
    case 'settings': {
      if (msg.floorLock !== undefined) S.settings.floorLock = msg.floorLock && S.people.has(msg.floorLock) ? msg.floorLock : null;
      if (msg.turnCap !== undefined) S.settings.turnCap = Math.max(0, Math.min(3600, +msg.turnCap || 0));
      if (msg.floorControl !== undefined) S.settings.floorControl = !!msg.floorControl;
      pushState();
      break;
    }
    case 'react': {
      const target = S.people.get(msg.to);
      if (!target || !isSpeakerRole(target.role)) break;
      target.fires = (target.fires || 0) + 1;
      const ev = { t: 'react', to: target.id, from: pid, fires: target.fires };
      broadcast(ev); onReact(ev);
      break;
    }
    case 'mic':
      if (me) { me.muted = !!msg.muted; pushState(); }
      break;
  }
}
function notify(pid, text) {
  if (pid === S.myId) toast(text); else send(S.conns.get(pid), { t: 'notice', text });
}

// client side
function onHostMessage(msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.t === 'welcome') { S.joined = true; setStatus('Connected. You are listening.', 'ok'); }
  else if (msg.t === 'state') applyState(msg);
  else if (msg.t === 'react') onReact(msg);
  else if (msg.t === 'notice') toast(msg.text);
}

let prevRole = null;
async function applyState(msg) {
  const before = new Map(S.people);
  S.people = new Map(msg.people.map((p) => [p.id, p]));
  S.settings = Object.assign({ floorLock: null, turnCap: 0, floorControl: true }, msg.settings);
  const me = S.people.get(S.myId);
  const myRole = me ? me.role : 'listener';

  // role changes for me
  if (isSpeakerRole(myRole) && !S.localStream) {
    await acquireMic();
    if (prevRole === 'listener') toast("You're a speaker now. Your mic is live.");
  }
  if (!isSpeakerRole(myRole) && S.localStream) {
    releaseMic();
    toast('You were moved back to listeners.');
  }
  if (me && prevRole === 'listener' && myRole === 'listener' && before.get(S.myId) && before.get(S.myId).hand && !me.hand) {
    // denied or approved; nothing
  }
  prevRole = myRole;

  // drop audio for people who left or stopped being speakers
  for (const pid of [...S.audio.keys()]) {
    const p = S.people.get(pid);
    if (!p || !isSpeakerRole(p.role)) removeAudio(pid);
  }
  for (const pid of [...S.outCalls.keys()]) {
    if (!S.people.has(pid)) closeOutCall(pid);
  }
  for (const pid of [...S.inCalls.keys()]) {
    const p = S.people.get(pid);
    if (!p || !isSpeakerRole(p.role)) { try { S.inCalls.get(pid).close(); } catch {} S.inCalls.delete(pid); }
  }
  if (isSpeakerRole(myRole) && S.localStream) callEveryone();
  render();
}

// ---------- microphone & outgoing calls ----------
async function acquireMic() {
  if (S.localStream) return S.localStream;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }, video: false });
    S.localStream = stream;
    S.micMuted = false;
    setupSelfAnalyser(stream);
    callEveryone();
    render();
    return stream;
  } catch (e) {
    toast('Microphone blocked: ' + (e && e.name || e) + '. You can listen, but not speak.');
    return null;
  }
}
function releaseMic() {
  for (const pid of [...S.outCalls.keys()]) closeOutCall(pid);
  if (S.localStream) S.localStream.getTracks().forEach((t) => t.stop());
  S.localStream = null; S.self.speaking = false;
}
function callEveryone() {
  if (!S.localStream) return;
  for (const p of S.people.values()) {
    if (p.id === S.myId || S.outCalls.has(p.id)) continue;
    try {
      const call = S.peer.call(p.id, S.localStream, { metadata: { from: S.myId } });
      if (!call) continue;
      S.outCalls.set(p.id, call);
      call.on('close', () => { if (S.outCalls.get(p.id) === call) S.outCalls.delete(p.id); });
      call.on('error', () => { if (S.outCalls.get(p.id) === call) S.outCalls.delete(p.id); });
    } catch (e) { console.warn('call failed', e); }
  }
}
function closeOutCall(pid) { const c = S.outCalls.get(pid); if (c) { try { c.close(); } catch {} } S.outCalls.delete(pid); }

function onIncomingCall(call) {
  const from = call.peer;
  call.answer(); // one-way: we do not send audio back on this connection
  const prev = S.inCalls.get(from);
  if (prev && prev !== call) { try { prev.close(); } catch {} }
  S.inCalls.set(from, call);
  call.on('stream', (stream) => attachRemote(from, stream));
  call.on('close', () => { if (S.inCalls.get(from) === call) { S.inCalls.delete(from); removeAudio(from); render(); } });
  call.on('error', () => {});
}

// ---------- per-speaker audio chains ----------
function attachRemote(pid, stream) {
  ensureAudio();
  removeAudio(pid);
  const track = stream.getAudioTracks()[0];
  const ms = new MediaStream(track ? [track] : stream.getAudioTracks());
  // Keep a media element attached (muted) so remote WebRTC audio keeps flowing into Web Audio on all browsers.
  const el = new Audio(); el.srcObject = ms; el.muted = true; el.autoplay = true; el.setAttribute('playsinline', '');
  el.play().catch(() => {});
  const source = S.ctx.createMediaStreamSource(ms);
  const analyser = S.ctx.createAnalyser(); analyser.fftSize = 1024;
  const userGain = S.ctx.createGain();
  const duckGain = S.ctx.createGain();
  const boostGain = S.ctx.createGain();
  source.connect(analyser);
  source.connect(userGain); userGain.connect(duckGain); duckGain.connect(boostGain); boostGain.connect(S.master);
  const node = { pid, stream: ms, track, el, source, analyser, userGain, duckGain, boostGain,
    buf: new Float32Array(analyser.fftSize), level: 0, speaking: false, lastVoice: 0, utterStart: 0, turnStart: 0, talk: 0, ducked: false, over: false };
  S.audio.set(pid, node);
  if (S.ctx.state !== 'running') $('enableAudioBtn').classList.remove('hidden');
  render();
}
function removeAudio(pid) {
  const n = S.audio.get(pid);
  if (!n) return;
  try { n.source.disconnect(); n.userGain.disconnect(); n.duckGain.disconnect(); n.boostGain.disconnect(); n.analyser.disconnect(); } catch {}
  try { n.el.pause(); n.el.srcObject = null; } catch {}
  S.audio.delete(pid);
}

let selfAnalyser = null, selfBuf = null;
function setupSelfAnalyser(stream) {
  ensureAudio();
  const src = S.ctx.createMediaStreamSource(stream);
  selfAnalyser = S.ctx.createAnalyser(); selfAnalyser.fftSize = 1024;
  src.connect(selfAnalyser); // not connected to destination: no self-monitoring
  selfBuf = new Float32Array(selfAnalyser.fftSize);
}
function rms(an, buf) {
  an.getFloatTimeDomainData(buf);
  let s = 0; for (let i = 0; i < buf.length; i++) s += buf[i] * buf[i];
  return Math.sqrt(s / buf.length);
}

// retry calls that failed or closed while the peer is still in the room
setInterval(() => {
  if (!S.localStream || !S.peer || S.peer.disconnected) return;
  for (const [pid, c] of [...S.outCalls]) {
    const pc = c.peerConnection;
    if (!c.open && pc && (pc.connectionState === 'failed' || pc.connectionState === 'closed' || pc.iceConnectionState === 'failed')) closeOutCall(pid);
  }
  const me = S.people.get(S.myId);
  if (me && isSpeakerRole(me.role)) callEveryone();
}, 5000);

// ---------- analysis loop: VAD, floor, ducking, talk time ----------
let lastTick = performance.now();
function updateVad(v, level, now, dt) {
  const active = v.speaking ? level > VAD_OFF : level > VAD_ON;
  if (active) {
    if (!v.speaking) { v.utterStart = now; if (!v.turnStart || now - v.lastVoice > 4000) v.turnStart = now; }
    v.speaking = true; v.lastVoice = now;
  } else if (v.speaking && now - v.lastVoice > HANG_MS) {
    v.speaking = false;
  }
  if (v.speaking) v.talk += dt;
  v.level = level;
}

function tick() {
  const now = performance.now();
  const dt = Math.min(0.5, (now - lastTick) / 1000); lastTick = now;
  const me = S.people.get(S.myId);
  if (S.localStream && selfAnalyser) {
    const lvl = S.micMuted ? 0 : rms(selfAnalyser, selfBuf);
    updateVad(S.self, lvl, now, dt);
  } else S.self.speaking = false;
  for (const n of S.audio.values()) updateVad(n, rms(n.analyser, n.buf), now, dt);

  // who is speaking
  const speakers = roster().filter((p) => isSpeakerRole(p.role));
  const vadOf = (pid) => pid === S.myId ? S.self : S.audio.get(pid);
  const talking = speakers.filter((p) => { const v = vadOf(p.id); return v && v.speaking; });

  // floor: host lock wins; otherwise keep current holder while they talk; otherwise whoever started talking first
  let floor = null;
  if (S.settings.floorLock && speakers.some((p) => p.id === S.settings.floorLock)) floor = S.settings.floorLock;
  else if (S.floor && talking.some((p) => p.id === S.floor)) floor = S.floor;
  else if (talking.length) floor = talking.slice().sort((a, b) => vadOf(a.id).utterStart - vadOf(b.id).utterStart)[0].id;
  S.floor = floor;

  const ctlOn = S.opts.floorCtl && S.settings.floorControl !== false;
  const maxFires = Math.max(0, ...speakers.map((p) => p.fires || 0));
  const t = S.ctx ? S.ctx.currentTime : 0;

  for (const n of S.audio.values()) {
    const p = S.people.get(n.pid);
    const pref = prefFor(p ? p.name : n.pid);
    // turn cap
    n.over = !!(S.settings.turnCap && n.speaking && n.turnStart && (now - n.turnStart) / 1000 > S.settings.turnCap);
    // floor duck: talking over the holder
    n.ducked = !!(ctlOn && floor && floor !== n.pid && n.speaking && (vadOf(floor) || {}).speaking);
    let user = pref.muted ? 0 : pref.vol;
    // overlap mute: if a muted speaker is talking while someone else (unmuted) is talking, we can't separate
    // them perfectly, but the user asked to not hear the muted one; default keeps overlaps audible.
    let duck = n.ducked || n.over ? DUCK : 1;
    if (n.over) duck = Math.min(duck, DUCK);
    let boost = 1;
    if (S.opts.crowdBoost && maxFires > 0 && p) boost = 1 + 0.26 * ((p.fires || 0) / maxFires); // up to ~+2 dB
    if (p && p.muted) user = 0; // speaker muted their own mic
    n.userGain.gain.setTargetAtTime(user, t, 0.03);
    n.duckGain.gain.setTargetAtTime(duck, t, 0.05);
    n.boostGain.gain.setTargetAtTime(boost, t, 0.1);
  }
  paintLive();
  setTimeout(tick, 80);
}
setTimeout(tick, 200);


// ---------- reactions ----------
function onReact(ev) {
  const p = S.people.get(ev.to);
  if (p) p.fires = ev.fires;
  floatFire(ev.to);
  render();
}
function floatFire(pid) {
  const card = document.querySelector('[data-pid="' + cssEsc(pid) + '"] .avatar-wrap');
  const r = card ? card.getBoundingClientRect() : { left: innerWidth / 2, top: innerHeight / 2, width: 0 };
  const el = document.createElement('div');
  el.className = 'float'; el.textContent = '🔥';
  el.style.left = (r.left + r.width / 2 + (Math.random() * 30 - 15)) + 'px';
  el.style.top = (r.top + 10) + 'px';
  $('floatLayer').appendChild(el);
  setTimeout(() => el.remove(), 1900);
}
const cssEsc = (s) => (window.CSS && CSS.escape) ? CSS.escape(s) : String(s).replace(/"/g, '\\"');

let selectedSpeaker = null;
$('fireBtn').onclick = () => {
  const speakers = roster().filter((p) => isSpeakerRole(p.role) && p.id !== S.myId);
  let target = selectedSpeaker && speakers.some((p) => p.id === selectedSpeaker) ? selectedSpeaker : null;
  if (!target && S.floor && S.floor !== S.myId) target = S.floor;
  if (!target && speakers.length === 1) target = speakers[0].id;
  if (!target) { toast('Tap a speaker, then 🔥 to cheer them.'); return; }
  sendHost({ t: 'react', to: target });
};

// ---------- rendering ----------
const COLORS = ['#7c3aed', '#db2777', '#0891b2', '#ea580c', '#16a34a', '#4f46e5', '#be123c', '#0d9488'];
function colorFor(name) { let h = 0; for (const c of name) h = (h * 31 + c.charCodeAt(0)) >>> 0; return COLORS[h % COLORS.length]; }
function fmtTime(s) { s = Math.floor(s); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); }

function render() {
  if (!S.myId) return;
  const me = S.people.get(S.myId);
  const myRole = me ? me.role : 'listener';
  const speakers = roster().filter((p) => isSpeakerRole(p.role));
  const listeners = roster().filter((p) => p.role === 'listener');
  const totalTalk = Math.max(1, speakers.reduce((a, p) => a + ((p.id === S.myId ? S.self : S.audio.get(p.id)) || { talk: 0 }).talk, 0));

  const box = $('speakers');
  const seen = new Set();
  for (const p of speakers) {
    seen.add(p.id);
    let card = box.querySelector('[data-pid="' + cssEsc(p.id) + '"]');
    if (!card) { card = document.createElement('div'); card.className = 'card'; card.dataset.pid = p.id; box.appendChild(card); buildCard(card, p); }
    updateCard(card, p, totalTalk);
  }
  for (const c of [...box.children]) if (!seen.has(c.dataset.pid)) c.remove();

  const lb = $('listeners');
  lb.innerHTML = listeners.map((p) => '<div class="listener" data-pid="' + esc(p.id) + '"><div class="avatar" style="background:' + colorFor(p.name) + '">' + esc(p.name[0] || '?').toUpperCase() + '</div>' + esc(p.name) + (p.id === S.myId ? ' (you)' : '') + (p.hand ? ' ✋' : '') +
    (S.isHost && p.hand ? ' <button class="btn hb" data-approve="' + esc(p.id) + '">Invite</button>' : '') + '</div>').join('') || '<span class="muted small">No listeners yet.</span>';
  $('listenerCount').textContent = listeners.length ? String(listeners.length) : '';

  // bottom bar
  const handBtn = $('handBtn'), micBtn = $('micBtn');
  if (myRole === 'listener') {
    handBtn.classList.remove('hidden'); micBtn.classList.add('hidden');
    handBtn.textContent = me && me.hand ? '✋ Hand raised (tap to lower)' : '✋ Raise hand';
    handBtn.classList.toggle('on', !!(me && me.hand));
  } else {
    handBtn.classList.add('hidden'); micBtn.classList.remove('hidden');
    micBtn.textContent = S.micMuted ? '🔇 Mic muted (tap to unmute)' : '🎙️ Mute mic';
    micBtn.classList.toggle('on', S.micMuted);
  }
  $('hostPanel').classList.toggle('hidden', !S.isHost);
  if (S.isHost) renderHost(speakers, listeners);
  if (!S.isHost && S.joined) {
    const host = roster().find((p) => p.role === 'host');
    setStatus((myRole === 'speaker' ? 'You are a speaker.' : 'You are listening.') + (host ? ' Host: ' + host.name + '.' : '') + ' ' + speakers.length + ' speaker' + (speakers.length === 1 ? '' : 's') + ', separate tracks: ' + S.audio.size + '.', 'ok');
  }
}

function buildCard(card, p) {
  card.innerHTML =
    '<div class="avatar-wrap"><div class="avatar"></div><div class="badge hidden">🔇</div></div>' +
    '<div class="pname"></div><div class="prole"></div>' +
    '<div class="talk"><i></i></div><div class="talk-label"></div>' +
    '<div class="fire-count"></div>' +
    '<div class="mix hidden"><button class="mute-btn" title="Mute this speaker">🔊</button><input type="range" min="0" max="150" step="1" aria-label="Speaker volume"></div>' +
    '<div class="saved-note"></div>' +
    '<div class="card-actions"></div>';
  const range = card.querySelector('.mix input');
  range.oninput = () => {
    const pp = S.people.get(card.dataset.pid); if (!pp) return;
    const pref = prefFor(pp.name); pref.vol = range.value / 100; pref.saved = true; savePrefs();
    card.querySelector('.saved-note').textContent = 'saved';
  };
  card.querySelector('.mute-btn').onclick = () => {
    const pp = S.people.get(card.dataset.pid); if (!pp) return;
    const pref = prefFor(pp.name); pref.muted = !pref.muted; pref.saved = true; savePrefs();
    render();
  };
  card.querySelector('.avatar-wrap').onclick = () => { if (card.dataset.pid !== S.myId) { selectedSpeaker = card.dataset.pid; toast('Selected ' + (S.people.get(selectedSpeaker) || {}).name + ' for 🔥'); render(); } };
}

function updateCard(card, p, totalTalk) {
  const isMe = p.id === S.myId;
  const av = card.querySelector('.avatar');
  av.style.background = colorFor(p.name);
  av.textContent = (p.name[0] || '?').toUpperCase();
  card.querySelector('.pname').textContent = p.name + (isMe ? ' (you)' : '');
  const v = isMe ? S.self : S.audio.get(p.id);
  const talk = v ? v.talk : 0;
  card.querySelector('.talk > i').style.width = Math.round(100 * talk / totalTalk) + '%';
  card.querySelector('.talk-label').textContent = 'talk time ' + fmtTime(talk) + ' · ' + Math.round(100 * talk / totalTalk) + '%';
  card.querySelector('.fire-count').textContent = p.fires ? '🔥 ' + p.fires : '';
  const mix = card.querySelector('.mix');
  mix.classList.toggle('hidden', isMe);
  if (!isMe) {
    const pref = prefFor(p.name);
    const range = mix.querySelector('input');
    if (document.activeElement !== range) range.value = Math.round(pref.vol * 100);
    const mb = mix.querySelector('.mute-btn');
    mb.textContent = pref.muted ? '🔇' : '🔊';
    mb.classList.toggle('off', pref.muted);
    card.querySelector('.saved-note').textContent = pref.saved ? (pref.muted ? 'muted · remembered' : 'volume remembered') : '';
  }
  card.classList.toggle('selected', selectedSpeaker === p.id);
  card.style.outline = selectedSpeaker === p.id ? '2px solid var(--fire)' : '';
  const acts = card.querySelector('.card-actions');
  let html = '';
  if (!isMe) html += '<button data-fire="' + esc(p.id) + '">🔥</button>';
  if (S.isHost && !isMe && p.role === 'speaker') html += '<button data-demote="' + esc(p.id) + '">Move to listeners</button>';
  if (S.isHost && !isMe) html += '<button data-floor="' + esc(p.id) + '">' + (S.settings.floorLock === p.id ? 'Release floor' : 'Give floor') + '</button>';
  if (acts.dataset.html !== html) { acts.innerHTML = html; acts.dataset.html = html; }
}

// live visuals at tick rate without rebuilding DOM
function paintLive() {
  if (!S.joined) return;
  const cards = document.querySelectorAll('#speakers .card');
  for (const card of cards) {
    const pid = card.dataset.pid;
    const p = S.people.get(pid); if (!p) continue;
    const isMe = pid === S.myId;
    const n = S.audio.get(pid);
    const v = isMe ? S.self : n;
    const speaking = !!(v && v.speaking) && !(isMe && S.micMuted) && !p.muted;
    const av = card.querySelector('.avatar');
    av.classList.toggle('speaking', speaking);
    const lvl = v ? Math.min(1, v.level * 12) : 0;
    av.style.boxShadow = speaking ? '0 0 ' + (6 + lvl * 22).toFixed(0) + 'px ' + (2 + lvl * 8).toFixed(0) + 'px rgba(34,197,94,' + (0.35 + lvl * 0.6).toFixed(2) + ')' : '';
    const role = card.querySelector('.prole');
    const bits = [p.role === 'host' ? 'Host' : 'Speaker'];
    if (S.floor === pid) bits.push('<span class="floor-tag">has the floor</span>');
    if (n && n.ducked) bits.push('<span class="duck-tag">ducked</span>');
    if (n && n.over) bits.push('<span class="over-tag">over turn cap</span>');
    if (!isMe && !n) bits.push('<span class="no-track">connecting audio…</span>');
    if (p.muted || (isMe && S.micMuted)) bits.push('mic muted');
    const h = bits.join(' · ');
    if (role.dataset.h !== h) { role.innerHTML = h; role.dataset.h = h; }
  }
  const fi = $('floorInfo');
  const fp = S.floor && S.people.get(S.floor);
  fi.textContent = fp ? 'Floor: ' + fp.name + (S.settings.floorLock ? ' (set by host)' : '') : '';
}

function renderHost(speakers, listeners) {
  const q = listeners.filter((p) => p.hand).sort((a, b) => a.handAt - b.handAt);
  $('queue').innerHTML = q.length ? q.map((p, i) => '<div class="qitem"><span>' + (i + 1) + '. ' + esc(p.name) + '</span><button class="btn small-btn" data-approve="' + esc(p.id) + '">Approve</button><button class="btn small-btn" data-deny="' + esc(p.id) + '">Deny</button></div>').join('') : '<p class="muted small">No hands raised.</p>';
  const sel = $('floorSelect');
  const html = '<option value="">Auto (first to start talking)</option>' + speakers.map((p) => '<option value="' + esc(p.id) + '">' + esc(p.name) + '</option>').join('');
  if (sel.dataset.html !== html) { sel.innerHTML = html; sel.dataset.html = html; }
  sel.value = S.settings.floorLock || '';
  $('capSelect').value = String(S.settings.turnCap || 0);
  $('hostFloorCtl').checked = S.settings.floorControl !== false;
}

// delegated clicks
document.addEventListener('click', (e) => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.dataset.approve) sendHost({ t: 'approve', id: b.dataset.approve });
  else if (b.dataset.deny) sendHost({ t: 'deny', id: b.dataset.deny });
  else if (b.dataset.demote) sendHost({ t: 'demote', id: b.dataset.demote });
  else if (b.dataset.floor) sendHost({ t: 'settings', floorLock: S.settings.floorLock === b.dataset.floor ? null : b.dataset.floor });
  else if (b.dataset.fire) sendHost({ t: 'react', to: b.dataset.fire });
});

$('handBtn').onclick = () => { const me = S.people.get(S.myId); sendHost({ t: 'hand', up: !(me && me.hand) }); };
$('micBtn').onclick = () => {
  if (!S.localStream) return;
  S.micMuted = !S.micMuted;
  S.localStream.getAudioTracks().forEach((t) => { t.enabled = !S.micMuted; });
  sendHost({ t: 'mic', muted: S.micMuted });
  render();
};
$('floorSelect').onchange = (e) => sendHost({ t: 'settings', floorLock: e.target.value || null });
$('capSelect').onchange = (e) => sendHost({ t: 'settings', turnCap: +e.target.value });
$('hostFloorCtl').onchange = (e) => sendHost({ t: 'settings', floorControl: e.target.checked });

$('shareBtn').onclick = async () => {
  const url = location.origin + location.pathname + '?room=' + encodeURIComponent(S.room);
  try { if (navigator.share && /Mobi/.test(navigator.userAgent)) { await navigator.share({ title: 'Join my Floor room', url }); return; } } catch {}
  try { await navigator.clipboard.writeText(url); toast('Link copied: ' + url); } catch { prompt('Copy this link', url); }
};
$('leaveBtn').onclick = () => { S.left = true; try { S.peer && S.peer.destroy(); } catch {} releaseMic(); location.href = location.pathname; };
window.addEventListener('beforeunload', () => { S.left = true; try { S.peer && S.peer.destroy(); } catch {} });

// mix settings
function bindToggle(id, key) {
  const el = $(id); el.checked = !!S.opts[key];
  el.onchange = () => { S.opts[key] = el.checked; saveJSON(SETTINGS_KEY, S.opts); };
}
bindToggle('floorCtlToggle', 'floorCtl');
bindToggle('crowdBoostToggle', 'crowdBoost');
$('masterVol').value = Math.round(S.opts.master * 100);
$('masterVol').oninput = (e) => { S.opts.master = e.target.value / 100; if (S.master) S.master.gain.setTargetAtTime(S.opts.master, S.ctx.currentTime, 0.02); saveJSON(SETTINGS_KEY, S.opts); };
$('resetPrefsBtn').onclick = () => { S.prefs = {}; savePrefs(); toast('Saved mutes and volumes cleared.'); render(); };

// debug/testing hook (read-only snapshot + a couple of actions)
window.__floor = {
  state: () => ({
    myId: S.myId, room: S.room, isHost: S.isHost, joined: S.joined,
    me: S.people.get(S.myId) || null,
    people: roster(),
    settings: S.settings,
    floor: S.floor,
    ctxState: S.ctx ? S.ctx.state : null,
    tracks: [...S.audio.values()].map((n) => ({
      pid: n.pid, name: (S.people.get(n.pid) || {}).name,
      trackId: n.track ? n.track.id : null, trackState: n.track ? n.track.readyState : null,
      streamTracks: n.stream.getAudioTracks().length,
      level: +n.level.toFixed(4), speaking: n.speaking, ducked: n.ducked, over: n.over, talk: +n.talk.toFixed(2),
      userGain: +n.userGain.gain.value.toFixed(4), duckGain: +n.duckGain.gain.value.toFixed(4), boostGain: +n.boostGain.gain.value.toFixed(4),
      effective: +(n.userGain.gain.value * n.duckGain.gain.value * n.boostGain.gain.value).toFixed(4),
    })),
    outCalls: [...S.outCalls.keys()],
    self: { speaking: S.self.speaking, level: +S.self.level.toFixed(4), talk: +S.self.talk.toFixed(2) },
  }),
  setVolume: (name, vol) => { const p = prefFor(name); p.vol = vol; p.saved = true; savePrefs(); render(); },
  setMuted: (name, m) => { const p = prefFor(name); p.muted = m; p.saved = true; savePrefs(); render(); },
};
})();
