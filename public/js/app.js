import { Net } from './net.js';
import { RoomCrypto, createIdentity, openIntro, samePub, sealIntro } from './crypto.js';
import { filterText } from './filter.js';
import { Names, cleanName, nameProblem } from './names.js';
import { codeFromHash, linkTo } from './link.js';

const PAGE_TITLE = document.title; // search engines run this script, so the full title must survive it

const $ = (id) => document.getElementById(id);
const net = new Net();

const MAX_MESSAGE = 2000;
const MAX_LOG = 1000;
const INTRO = { min: 5, max: 200 };

/** Everything lives here and nowhere else: nothing is written to storage. */
const state = {
  identity: null, // key pairs used as a code owner
  me: null, // own private code
  reserved: false, // whether that code never expires
  linked: null, // code from an opened link, until we are online to ask for it
  rooms: new Map(),
  active: null,
  incoming: new Map(), // requests waiting for our decision
  accepted: new Map(), // request id -> the request we said yes to
  join: null, // our own outgoing request
  roomCount: 0,
};

const ERRORS = {
  offline: 'You are offline. Try again once the connection is back.',
  timeout: 'The server did not answer. Try again.',
  internal: 'Something went wrong. Try again.',
  busy: 'The server is busy. Try again in a moment.',
  bad_pow: 'The anti-bot check expired. Try again.',
  rate_limited: 'Too many requests from your network. Try again later.',
  slow_down: 'You are sending too fast. Wait a few seconds.',
  bad_code: 'Use 4–20 lowercase letters, numbers or underscores.',
  bad_password: 'Use at least 6 characters.',
  bad_login: 'Wrong code or password, or the code has been released.',
  code_taken: 'This code is already in use. Choose another.',
  bad_target: 'Enter a private code, or a room code such as room-ab12cd34.',
  own_code: 'This is your own code. Share it with someone else.',
  unreachable: 'This person cannot be reached right now.',
  room_unavailable: 'This room does not exist or is not accepting people.',
  owner_busy: 'This person has too many requests waiting. Try again later.',
  already_requested: 'You already have a request waiting there.',
  too_many_requests: 'You have too many requests waiting.',
  too_many_rooms: 'Too many rooms are open. Leave one first.',
  room_full: 'The room is full (20 people).',
  room_locked: 'Open the room first.',
  request_gone: 'This request is no longer waiting.',
  report_too_big: 'Too much text for one report. Tick fewer messages.',
  not_member: 'You are no longer in this room.',
};

function errorText(e) {
  if (e.code === 'wait') return `Too many attempts. Try again in ${duration(e.retryMs)}.`;
  if (!ERRORS[e.code]) console.error(e);
  const text = ERRORS[e.code] ?? ERRORS.internal;
  return e.retryMs ? `${text} You can try again in ${duration(e.retryMs)}.` : text;
}
function duration(ms) {
  const s = Math.ceil(ms / 1000);
  if (s < 60) return s === 1 ? '1 second' : `${s} seconds`;
  const m = Math.ceil(s / 60);
  return m === 1 ? '1 minute' : `${m} minutes`;
}

/** Builds an element. Strings become text nodes, never HTML. */
function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c !== null));
  return node;
}
const button = (text, className, onclick) => el('button', { type: 'button', className, onclick }, text);

let toastTimer;
function toast(text) {
  $('toast').textContent = text;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($('toast').textContent = ''), 5000);
}

async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
    toast('Copied');
  } catch {
    toast(`Copy this by hand: ${text}`);
  }
}

function ask({ title, text, extra = '', yes }) {
  const box = $('confirm');
  $('confirm-title').textContent = title;
  $('confirm-text').textContent = text;
  $('confirm-extra').textContent = extra;
  $('confirm-extra').hidden = !extra;
  $('confirm-yes').textContent = yes;
  box.returnValue = '';
  box.showModal();
  return new Promise((resolve) => box.addEventListener('close', () => resolve(box.returnValue === 'yes'), { once: true }));
}
for (const b of $('confirm').querySelectorAll('[data-answer]')) b.onclick = () => $('confirm').close(b.dataset.answer);

/** Asks for a private name. `save` returns what is wrong with it, or null. */
function askName({ title, value, original, save }) {
  $('rename-title').textContent = title;
  $('rename-hint').textContent = `Only you can see this name, until you close the tab. Leave it empty to use “${original}” again.`;
  $('rename-error').textContent = '';
  $('rename-input').value = value;
  $('rename-form').onsubmit = (e) => {
    e.preventDefault();
    const problem = save($('rename-input').value);
    $('rename-error').textContent = problem ?? '';
    if (problem) $('rename-input').focus();
    else $('rename-box').close();
  };
  $('rename-box').showModal();
  $('rename-input').select();
}
$('rename-cancel').onclick = () => $('rename-box').close();

/** Runs a server action from a button and reports failure. */
async function act(t, data) {
  try {
    await net.request(t, data);
  } catch (e) {
    toast(errorText(e));
  }
}

// ------------------------------------------------------------------ views

function show(view, roomId = null) {
  state.active = view === 'chat' ? roomId : null;
  document.body.dataset.view = view;
  $('home').hidden = view === 'chat';
  $('chat').hidden = view !== 'chat';
  if (view === 'chat') openRoom(state.rooms.get(roomId));
  renderSide();
}
const showList = () => show(state.me || state.rooms.size ? 'list' : 'home');

function renderSide() {
  const { me, rooms, incoming, active } = state;
  document.body.classList.toggle('solo', !me && !rooms.size);
  document.body.classList.toggle('guest', !me);
  $('me-code').textContent = me ?? '';
  $('link-hint').hidden = state.reserved;
  $('account').hidden = Boolean(me);

  $('requests-box').hidden = !incoming.size;
  $('requests').replaceChildren(
    ...[...incoming.values()]
      .filter((q) => q.intro !== null)
      .map((q) => {
        const room = q.room && state.rooms.get(q.room);
        return el(
          'li',
          {},
          el('strong', {}, room ? `Wants to join ${roomName(room)}` : 'Wants to chat with you'),
          el('p', {}, q.intro),
          el('div', { className: 'row' }, button('Accept', '', () => decide(q, true)), button('Decline', 'quiet', () => decide(q, false))),
        );
      }),
  );

  $('no-rooms').hidden = rooms.size > 0;
  $('rooms').replaceChildren(
    ...[...rooms.values()].map((r) => {
      const people = r.snap ? r.snap.members.length : 0;
      const item = button('', '', () => show('chat', r.id));
      item.setAttribute('aria-current', String(r.id === active));
      item.append(
        el('span', { className: 'name' }, roomName(r)),
        el('span', { className: 'sub' }, `${people === 1 ? 'Only you' : `${people} people`}${r.topic ? ` · ${r.topic}` : ''}`),
      );
      if (r.unread) item.append(el('span', { className: 'unread', ariaLabel: `${r.unread} unread` }, String(r.unread)));
      return el('li', {}, item);
    }),
  );

  const waiting = incoming.size + [...rooms.values()].reduce((n, r) => n + r.unread, 0);
  document.title = waiting ? `(${waiting}) Anonymous chat` : PAGE_TITLE;
  $('chat-back').textContent = waiting ? `Back (${waiting})` : 'Back';
}

function clearAll() {
  state.rooms.clear();
  state.incoming.clear();
  state.accepted.clear();
  state.me = null;
  state.join = null;
  state.roomCount = 0;
  $('log').replaceChildren();
  $('text').value = '';
  $('join-intro').value = '';
  for (const id of ['report-box', 'rename-box', 'confirm']) if ($(id).open) $(id).close();
  joinStep('code');
  show('home');
}

// ------------------------------------------------------------------ connection

net.addEventListener('online', ({ detail }) => {
  $('offline').hidden = true;
  $('send-error').textContent = '';
  if (detail.hadSession && !detail.resumed && (state.me || state.rooms.size)) {
    const code = state.me;
    clearAll();
    const text = 'Your session ended: you were offline too long, or the server restarted. Chats on this screen were cleared.';
    if (code) {
      setMode('login');
      $('acc-code').value = code;
      $('acc-error').textContent = `${text} Sign in again to return to any room that is still open.`;
      $('acc-pass').focus();
    } else $('join-error').textContent = text;
  }
  renderRoom();
  followLink();
});

net.addEventListener('offline', () => {
  $('offline').hidden = false;
  state.incoming.clear(); // the server has turned them down
  if (state.join) endJoin('The connection was lost, so your request was cancelled.');
  renderSide();
  renderRoom();
});

net.addEventListener('message', ({ detail: m }) => {
  if (m.t === 'room') return onRoom(m);
  if (m.t === 'keys' || m.t === 'msg') {
    const room = state.rooms.get(m.room);
    if (room) enqueue(room, () => (m.t === 'keys' ? onKeys(room, m) : onMessage(room, m)));
    return;
  }
  if (m.t === 'room_closed') return onRoomClosed(m);
  if (m.t === 'request') return onRequest(m);
  if (m.t === 'request_gone') {
    state.incoming.delete(m.id);
    return renderSide();
  }
  if (m.t === 'request_ended' && state.join?.id === m.id) {
    const reasons = {
      declined: 'Your request was declined.',
      expired: 'Nobody answered within 5 minutes.',
    };
    return endJoin(reasons[m.reason] ?? 'The owner is no longer available, so your request was turned down.');
  }
  if (m.t === 'replaced') {
    net.leave();
    state.identity = null;
    clearAll();
    $('acc-error').textContent = 'Your code was signed in somewhere else, so this session ended.';
    net.connect();
  }
});

// Leaving the page means leaving the rooms; a mere network drop does not send this.
addEventListener('pagehide', () => net.leave());
addEventListener('pageshow', (e) => e.persisted && location.reload());
addEventListener('beforeunload', (e) => (state.rooms.size || state.join) && e.preventDefault());
addEventListener('online', () => net.check());
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  net.check();
  const room = state.rooms.get(state.active);
  if (room?.unread) {
    room.unread = 0;
    renderSide();
  }
});

// ------------------------------------------------------------------ private code

const mode = () => $('account').elements.mode.value;
function setMode(value) {
  $('account').elements.mode.value = value;
  const login = value === 'login';
  $('acc-submit').textContent = login ? 'Sign in' : 'Create code';
  $('acc-pass').autocomplete = login ? 'current-password' : 'new-password';
  $('code-hint').hidden = login;
  $('pass-hint').hidden = login;
  $('acc-error').textContent = '';
}
for (const r of $('account').elements.mode) r.onchange = () => setMode(r.value);

$('account').onsubmit = async (e) => {
  e.preventDefault();
  const kind = mode();
  const code = $('acc-code').value.trim().toLowerCase();
  const password = $('acc-pass').value;
  const error = $('acc-error');
  error.textContent = '';
  if (!/^[a-z0-9_]{4,20}$/.test(code)) {
    error.textContent = ERRORS.bad_code;
    return $('acc-code').focus();
  }
  if ([...password].length < 6) {
    error.textContent = kind === 'login' ? 'Enter your password.' : ERRORS.bad_password;
    return $('acc-pass').focus();
  }
  const submit = $('acc-submit');
  submit.disabled = true;
  submit.textContent = 'Checking…';
  try {
    state.identity ??= await createIdentity();
    const reply = await net.guarded(kind, kind, { code, password, pub: state.identity.pub });
    state.me = code;
    state.reserved = Boolean(reply.reserved);
    $('acc-pass').value = '';
    $('acc-code').value = '';
    $('join-error').textContent = '';
    if (state.active) renderSide();
    else showList();
  } catch (err) {
    error.textContent = errorText(err);
  } finally {
    submit.disabled = false;
    submit.textContent = mode() === 'login' ? 'Sign in' : 'Create code';
  }
};

$('copy-me').onclick = () => copy(state.me);
$('copy-link').onclick = () => copy(linkTo(location.origin, state.me));
$('sign-out').onclick = async () => {
  const yes = await ask({
    title: 'Sign out?',
    text: 'Messages on this screen are cleared. Your own rooms stay open for 10 minutes in case you return; rooms you joined as a guest are left.',
    yes: 'Sign out',
  });
  if (!yes) return;
  net.leave();
  state.identity = null;
  clearAll();
  net.connect();
};

// ------------------------------------------------------------------ asking for a chat

function joinStep(step) {
  $('join-code-step').hidden = step !== 'code';
  $('join-intro-step').hidden = step !== 'intro';
  $('join-wait-step').hidden = step !== 'wait';
}
function endJoin(text) {
  state.join = null;
  joinStep('code');
  $('join-error').textContent = text;
  if (state.active) toast(text);
}
const introText = () => $('join-intro').value.trim();
const introLength = () => [...introText()].length;
$('join-intro').oninput = () => ($('intro-count').textContent = introLength());

$('join').onsubmit = async (e) => {
  e.preventDefault();
  const error = $('join-error');
  const buttons = $('join').querySelectorAll('button[type=submit]');
  error.textContent = '';
  if (state.join?.sent) return;
  buttons.forEach((b) => (b.disabled = true));
  try {
    if (!$('join-code-step').hidden) {
      const target = $('join-code').value.trim().toLowerCase();
      if (!/^([a-z0-9_]{4,20}|room-[a-z0-9]{8})$/.test(target)) {
        error.textContent = ERRORS.bad_target;
        return $('join-code').focus();
      }
      const { pub } = await net.request('probe', { target });
      // A fresh identity per request, so the rooms a guest joins cannot be linked by their keys.
      state.join = { target, ownerPub: pub, identity: await createIdentity(), id: null, sent: false };
      $('join-target').textContent = $('wait-target').textContent = target;
      joinStep('intro');
      $('join-intro').oninput();
      $('join-intro').focus();
    } else {
      const join = state.join;
      const n = introLength();
      if (n < INTRO.min || n > INTRO.max) {
        error.textContent = `Your introduction has ${n} characters. Use ${INTRO.min} to ${INTRO.max}.`;
        return $('join-intro').focus();
      }
      join.sent = true;
      try {
        // The owner may have signed in again while the introduction was being written.
        const { pub } = await net.request('probe', { target: join.target });
        join.ownerPub = pub;
        const intro = await sealIntro(join.identity, pub, join.target, introText());
        const reply = await net.guarded('request', 'request', { target: join.target, pub: join.identity.pub, intro });
        join.id = reply.id;
      } catch (err) {
        join.sent = false;
        throw err;
      }
      joinStep('wait');
    }
  } catch (err) {
    error.textContent = errorText(err);
    if (['unreachable', 'room_unavailable'].includes(err.code)) {
      state.join = null;
      joinStep('code');
    }
  } finally {
    buttons.forEach((b) => (b.disabled = false));
  }
};
$('join-back').onclick = () => {
  if (state.join?.sent) return;
  state.join = null;
  $('join-error').textContent = '';
  joinStep('code');
};
$('join-cancel').onclick = () => {
  if (state.join?.id) act('cancel', { id: state.join.id });
  endJoin('');
};

/** Handles a link such as /#tinhoc: goes straight to the introduction for that code. */
function openCodeLink() {
  const code = codeFromHash(location.hash);
  if (code === null) return;
  history.replaceState(null, '', location.pathname); // keep the code out of sight and out of the history
  if (state.join?.sent) return toast('Cancel your current request before opening another link.');
  state.join = null;
  joinStep('code');
  show('home');
  $('join-code').value = code;
  $('join-error').textContent = code ? '' : 'This link does not contain a valid private code.';
  state.linked = code || null;
  if (net.online) followLink();
}
function followLink() {
  if (!state.linked) return;
  state.linked = null;
  $('join').requestSubmit();
}
addEventListener('hashchange', openCodeLink);

// ------------------------------------------------------------------ answering requests

async function onRequest(m) {
  const q = { id: m.id, room: m.room, pub: m.pub, intro: null };
  state.incoming.set(m.id, q);
  let intro;
  try {
    intro = (await openIntro(state.identity, m.pub, m.target, m.intro)).trim();
  } catch {
    intro = '';
  }
  if (!state.incoming.has(m.id)) return;
  const n = [...intro].length;
  if (n < INTRO.min || n > INTRO.max) return decide(q, false); // only a modified client sends these
  q.intro = filterText(intro);
  renderSide();
  if (document.body.dataset.view !== 'list') toast(q.room ? 'Someone wants to join your room' : 'Someone wants to chat with you');
}

async function decide(q, accept) {
  if (accept) state.accepted.set(q.id, q);
  try {
    await net.request('decide', { id: q.id, accept });
    state.incoming.delete(q.id);
  } catch (e) {
    state.accepted.delete(q.id);
    if (e.code === 'request_gone') state.incoming.delete(q.id);
    toast(errorText(e));
  }
  renderSide();
}

// ------------------------------------------------------------------ rooms

const roomName = (room) => room.label ?? room.name;

/** Keys, roster changes and messages of a room are processed strictly in order. */
function enqueue(room, job) {
  const run = room.chain.then(job);
  room.chain = run.catch((e) => console.error(e));
  return run;
}

function onRoom({ me, room: snap, note }) {
  let room = state.rooms.get(snap.id);
  if (!room) {
    const mine = snap.members.find((x) => x.id === me);
    const join = state.join?.id && state.join.id === note.requestId ? state.join : null;
    const accepted = state.accepted.get(note.requestId);
    const identity = [join?.identity, state.identity].find((i) => i && samePub(i.pub, mine.pub));
    if (!identity) return toast('The server sent a room with the wrong key. It was ignored.');
    room = {
      id: snap.id,
      name: `Room ${++state.roomCount}`,
      label: null, // the user's own name for the room
      names: new Names(),
      // A room code must not stay on screen after the room is locked, so only private codes are shown.
      topic: accepted?.intro ?? (join?.target.startsWith('room-') ? '' : join?.target ?? ''),
      crypto: new RoomCrypto(snap.id, identity),
      chain: Promise.resolve(),
      snap: null,
      expected: join?.ownerPub ?? null, // the owner key our introduction was encrypted to
      log: [],
      unread: 0,
      draft: '',
      safety: null,
      details: false,
    };
    state.rooms.set(room.id, room);
    if (join) {
      state.join = null;
      $('join-intro').value = '';
      $('join-code').value = '';
      joinStep('code');
    }
    if (join || accepted) show('chat', room.id);
  }
  enqueue(room, () => applySnapshot(room, me, snap, note));
}

async function applySnapshot(room, me, snap, note) {
  const before = room.snap;
  const { changed, wraps } = await room.crypto.setRoster(me, snap.epoch, snap.members);
  if (wraps) net.request('keys', { room: room.id, epoch: snap.epoch, wraps }).catch(() => {});
  room.snap = snap;
  room.names.update(snap.members);
  room.me = me;
  room.owner = snap.members.find((x) => x.id === me).owner;
  room.safety = await room.crypto.safetyCode();

  const text = noteText(room, note, !before);
  if (text) addEntry(room, { kind: 'note', text });

  for (const id of changed) {
    alarm(room, () => `The encryption key of ${room.names.shown(id)} has changed. This is normal when the owner signs in again from a new tab, but it can also mean the connection is being intercepted. Compare the safety code in Details before you continue.`);
  }
  // The person in the room must be the one we exchanged the introduction with.
  const owner = snap.members.find((x) => x.owner);
  if (room.expected && !samePub(owner.pub, room.expected)) {
    alarm(room, 'The owner’s encryption key is not the one you sent your introduction to. Compare the safety code in Details before you continue.');
  }
  room.expected = null;
  const request = state.accepted.get(note.requestId);
  if (request) {
    state.accepted.delete(note.requestId);
    const guest = snap.members.find((x) => x.id === note.who);
    if (!guest || !samePub(guest.pub, request.pub)) {
      alarm(room, 'The encryption key of the person who joined is not the one that sent the request. Compare the safety code in Details before you continue.');
    }
  }
  renderSide();
  if (state.active === room.id) renderRoom();
}

/** Returns a function where the text holds a name, so that renaming also updates old notes. */
function noteText(room, note, first) {
  const id = note.who ?? room.names.idOf(note.label);
  const mine = id === room.me;
  const named = (text) => () => text(room.names.shown(id));
  switch (note.kind) {
    case 'created':
    case 'joined':
      if (mine) return `The owner accepted your request. You are ${room.names.original(id)} here.`;
      return named((who) => (note.kind === 'created' ? `You are now chatting with ${who}. The room is locked.` : `${who} joined. They cannot see earlier messages.`));
    case 'left': return named((who) => `${who} left.`);
    case 'kicked': return named((who) => `${who} was removed by the owner.`);
    case 'banned': return named((who) => `${who} was banned by the owner.`);
    case 'away': return named((who) => `${who} lost connection.`);
    case 'back': return mine ? 'You are back. Messages sent while you were offline are lost.' : named((who) => `${who} is back.`);
    case 'owner_away': return `The owner is away. The room closes in ${duration(room.snap.ownerAwayMs ?? 0)} unless they return.`;
    case 'owner_back':
      if (!mine) return 'The owner is back.';
      return first ? 'You are back in your room. Earlier messages are gone.' : 'You are back. Messages sent while you were offline are lost.';
    case 'opened': return 'The owner opened the room. Anyone with the room code can ask to join.';
    case 'locked': return 'The owner locked the room.';
    case 'renewed': return 'The room code was changed. The old code no longer works.';
  }
  return '';
}

function onRoomClosed({ id, reason }) {
  const room = state.rooms.get(id);
  if (!room) return;
  state.rooms.delete(id);
  if (state.active === id) showList();
  else renderSide();
  const text = {
    kicked: `You were removed from ${roomName(room)}.`,
    banned: `You were banned from ${roomName(room)}.`,
    owner_gone: `${roomName(room)} closed because the owner did not return.`,
    closed: `${roomName(room)} was closed.`,
  };
  toast(text[reason] ?? text.closed);
}

function onKeys(room, m) {
  return room.crypto.receiveKey(m.from, m.epoch, m.wrap);
}

async function onMessage(room, m) {
  let raw;
  try {
    raw = await room.crypto.decrypt(m.from, m.epoch, m.body);
  } catch (e) {
    console.warn('Undecryptable message:', e.message);
    return addEntry(room, { kind: 'note', text: () => `A message from ${room.names.shown(m.from)} could not be decrypted.` });
  }
  raw = raw.slice(0, MAX_MESSAGE);
  addEntry(room, { kind: 'msg', from: m.from, raw, text: filterText(raw), at: Date.now() });
}

const alarm = (room, text) => addEntry(room, { kind: 'alarm', text });

function addEntry(room, entry) {
  room.log.push(entry);
  if (room.log.length > MAX_LOG) room.log.shift()?.node?.remove();
  const visible = state.active === room.id;
  if (entry.kind !== 'note' && !entry.mine && (!visible || document.hidden)) {
    room.unread++;
    renderSide();
  }
  if (!visible) return;
  const log = $('log');
  const atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  log.append(entryNode(room, entry));
  if (atEnd || entry.mine) log.scrollTop = log.scrollHeight;
  else if (entry.kind !== 'note') $('jump').hidden = false;
}

const noteString = (entry) => (typeof entry.text === 'function' ? entry.text() : entry.text);
const sender = (room, entry) => (entry.mine ? 'You' : room.names.shown(entry.from));

function entryNode(room, entry) {
  if (entry.kind !== 'msg') {
    entry.node = el('li', { className: `note ${entry.kind === 'alarm' ? 'alarm' : ''}` }, noteString(entry));
    return entry.node;
  }
  const time = new Date(entry.at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
  entry.node = el(
    'li',
    { className: `msg ${entry.mine ? 'mine' : ''}` },
    el('div', { className: 'meta' }, el('b', {}, sender(room, entry)), el('span', {}, time)),
    el('div', { className: 'body' }, ...withLinks(entry.text)),
    el('div', { className: 'status' }),
  );
  markStatus(entry);
  return entry.node;
}
/** Changes the names in place, which keeps the scroll position. */
function refreshNames(room) {
  for (const entry of room.log) {
    if (!entry.node) continue;
    if (entry.kind === 'msg') entry.node.querySelector('b').textContent = sender(room, entry);
    else entry.node.textContent = noteString(entry);
  }
  renderRoom();
}
function markStatus(entry) {
  entry.node?.classList.toggle('failed', Boolean(entry.failed));
  const status = entry.node?.querySelector('.status');
  if (status) status.textContent = entry.failed ? `Not sent. ${entry.failed}` : '';
}

/** Links are buttons, so every way of opening one goes through the warning. */
function withLinks(text) {
  return text.split(/(https?:\/\/[^\s<>"]+)/gi).flatMap((part, i) => {
    if (i % 2 === 0) return part ? [part] : [];
    const tail = /[.,!?;:)\]}'’”]*$/.exec(part)[0];
    const shown = part.slice(0, part.length - tail.length);
    let url;
    try {
      url = new URL(shown);
    } catch {
      return [part];
    }
    return [button(shown, 'link', () => openLink(url)), tail];
  });
}
async function openLink(url) {
  const yes = await ask({
    title: 'Open this link?',
    text: `It leads to ${url.hostname}, outside this chat. That site will see your IP address. Open it only if you trust it.`,
    extra: url.href,
    yes: 'Open link',
  });
  if (yes) window.open(url.href, '_blank', 'noopener,noreferrer');
}

// ------------------------------------------------------------------ the open room

function openRoom(room) {
  room.unread = 0;
  $('log').replaceChildren(...room.log.map((entry) => entryNode(room, entry)));
  $('text').value = room.draft;
  $('send-error').textContent = '';
  $('jump').hidden = true;
  renderRoom();
  resizeText();
  $('log').scrollTop = $('log').scrollHeight;
  if (matchMedia('(pointer: fine)').matches) $('text').focus();
}

function renderRoom() {
  const room = state.rooms.get(state.active);
  if (!room?.snap) {
    $('room-name').textContent = room ? roomName(room) : '';
    $('room-state').textContent = '';
    return;
  }
  const { snap, owner } = room;
  const count = snap.members.length;
  const alone = count < 2;
  $('room-name').textContent = roomName(room);
  $('room-state').textContent = [
    count === 1 ? 'Only you' : `${count} people`,
    snap.open ? 'Open' : 'Locked',
    snap.ownerAwayMs !== null ? 'Owner away' : '',
  ].filter(Boolean).join(' · ');

  $('details').hidden = !room.details;
  $('room-details').setAttribute('aria-expanded', String(room.details));
  $('code-line').textContent = snap.open ? snap.code : `Hidden while the room is locked.${owner ? ' Open the room to let others ask to join.' : ''}`;
  $('code-line').classList.toggle('shown', snap.open);
  $('copy-room').hidden = !snap.open;
  $('toggle-lock').hidden = !owner;
  $('toggle-lock').textContent = snap.open ? 'Lock room' : 'Open room';
  $('renew').hidden = !owner || !snap.open;

  $('people-count').textContent = `(${count}/20)`;
  $('people').replaceChildren(
    ...snap.members.map((m) => {
      const name = `${room.names.full(m.id)}${m.id === room.me ? ' (you)' : ''}${m.online ? '' : ' (offline)'}`;
      const actions = el('span', { className: 'actions' });
      const action = (text, run) => {
        const b = button(text, 'link', run);
        b.setAttribute('aria-label', `${text} ${room.names.full(m.id)}`);
        actions.append(b);
      };
      if (m.id !== room.me) action('Rename', () => renamePerson(room, m.id));
      if (owner && !m.owner) {
        action('Remove', () => kick(room, m, false));
        action('Ban', () => kick(room, m, true));
      }
      return el('li', { className: m.online ? '' : 'off' }, el('span', { className: 'who' }, name), actions);
    }),
  );
  $('safety').replaceChildren(...(room.safety ?? []).map((n) => el('span', {}, n)));
  $('leave').textContent = owner ? 'Close room' : 'Leave room';

  $('text').placeholder = alone ? 'Nobody else is here' : 'Write a message';
  $('composer').querySelector('button').disabled = alone || !net.online;
}

$('home-back').onclick = showList;
$('chat-back').onclick = showList;
$('new-chat').onclick = () => {
  show('home');
  if (!$('join-code-step').hidden) $('join-code').focus();
};
$('room-details').onclick = () => {
  const room = state.rooms.get(state.active);
  room.details = !room.details;
  renderRoom();
};
$('copy-room').onclick = () => copy(state.rooms.get(state.active).snap.code);
$('toggle-lock').onclick = () => act(state.rooms.get(state.active).snap.open ? 'lock' : 'open', { room: state.active });
$('renew').onclick = () => act('renew', { room: state.active });

function renamePerson(room, id) {
  const original = room.names.original(id);
  askName({
    title: `Rename ${original}`,
    value: room.names.shown(id),
    original,
    save(text) {
      const problem = room.names.rename(id, text);
      if (!problem && state.active === room.id) refreshNames(room);
      return problem;
    },
  });
}
$('rename-room').onclick = () => {
  const room = state.rooms.get(state.active);
  askName({
    title: `Rename ${room.name}`,
    value: roomName(room),
    original: room.name,
    save(text) {
      const label = cleanName(text);
      const others = [...state.rooms.values()].filter((r) => r !== room).flatMap((r) => [r.name, roomName(r)]);
      const problem = label && nameProblem(label, others);
      if (problem) return problem;
      room.label = label && label !== room.name ? label : null;
      renderSide();
      renderRoom();
      return null;
    },
  });
};

async function kick(room, member, ban) {
  const yes = await ask({
    title: `${ban ? 'Ban' : 'Remove'} ${room.names.full(member.id)}?`,
    text: ban
      ? 'They leave now and cannot ask to join this room again. Others on the same internet connection are kept out as well.'
      : 'They leave now, but can ask to join again while the room is open.',
    yes: ban ? 'Ban' : 'Remove',
  });
  if (yes) act('kick', { room: room.id, member: member.id, ban });
}

$('leave').onclick = async () => {
  const room = state.rooms.get(state.active);
  const yes = await ask({
    title: room.owner ? 'Close this room?' : 'Leave this room?',
    text: room.owner ? 'Everyone is disconnected and all messages disappear.' : 'Your messages here disappear. To return you must ask again.',
    yes: room.owner ? 'Close room' : 'Leave room',
  });
  if (!yes || !state.rooms.has(room.id)) return;
  if (room.owner) return act('close', { room: room.id });
  await act('leave', { room: room.id });
  if (!net.online) return;
  state.rooms.delete(room.id);
  showList();
};

// ------------------------------------------------------------------ writing

function resizeText() {
  const t = $('text');
  t.style.height = 'auto';
  t.style.height = `${t.scrollHeight + 2}px`;
}
$('text').oninput = () => {
  const room = state.rooms.get(state.active);
  if (room) room.draft = $('text').value;
  $('send-error').textContent = '';
  resizeText();
};
$('text').onkeydown = (e) => {
  // On touch keyboards Enter makes a new line; isComposing keeps Vietnamese input methods working.
  if (e.key !== 'Enter' || e.shiftKey || e.isComposing || !matchMedia('(pointer: fine)').matches) return;
  e.preventDefault();
  $('composer').requestSubmit();
};
$('composer').onsubmit = (e) => {
  e.preventDefault();
  const room = state.rooms.get(state.active);
  const text = $('text').value.trim();
  if (!text || !room?.snap) return;
  const error = $('send-error');
  if (!net.online) return void (error.textContent = ERRORS.offline);
  if (room.snap.members.length < 2) return void (error.textContent = 'Nobody else is here to read this.');
  if (text.length > MAX_MESSAGE) {
    return void (error.textContent = `This message has ${text.length} characters. The limit is ${MAX_MESSAGE}.`);
  }
  $('text').value = room.draft = '';
  resizeText();
  $('text').focus();
  const entry = { kind: 'msg', mine: true, from: room.me, raw: text, text: filterText(text), at: Date.now() };
  addEntry(room, entry);
  transmit(room, entry);
};
$('log').onscroll = () => {
  const log = $('log');
  if (log.scrollHeight - log.scrollTop - log.clientHeight < 80) $('jump').hidden = true;
};
$('jump').onclick = () => ($('log').scrollTop = $('log').scrollHeight);

async function transmit(room, entry) {
  for (let tries = 0; ; tries++) {
    try {
      let reply;
      // Only encryption waits its turn in the queue. The reply must not, or a new roster could never be processed.
      await enqueue(room, async () => {
        const sealed = await room.crypto.encrypt(entry.raw);
        reply = net.request('msg', { room: room.id, ...sealed });
        reply.catch(() => {});
      });
      await reply;
      return;
    } catch (e) {
      // Someone joined or left at the same moment: encrypt again with the new key.
      if (e.code === 'stale_epoch' && tries < 5) continue;
      entry.failed = errorText(e);
      return markStatus(entry);
    }
  }
}

// ------------------------------------------------------------------ reporting

$('report').onclick = () => {
  const room = state.rooms.get(state.active);
  const messages = room.log.filter((x) => x.kind === 'msg');
  if (!messages.length) return toast('There are no messages to report.');
  $('report-list').replaceChildren(
    ...messages.map((x) => {
      const box = el('input', { type: 'checkbox' });
      // The administrator gets the original label: a nickname may be somebody's real name.
      box.message = { from: x.mine ? 'Reporter' : room.names.original(x.from), text: x.raw, at: x.at };
      return el('li', {}, el('label', {}, box, el('span', {}, `${x.mine ? 'You' : room.names.full(x.from)}: ${x.text}`)));
    }),
  );
  $('report-reason').value = '';
  $('report-error').textContent = '';
  $('report-box').showModal();
  $('report-list').scrollTop = $('report-list').scrollHeight;
};
$('report-cancel').onclick = () => $('report-box').close();
$('report-form').onsubmit = async (e) => {
  e.preventDefault();
  const error = $('report-error');
  error.textContent = '';
  const messages = [...$('report-list').querySelectorAll('input:checked')].map((b) => b.message);
  if (!messages.length) return void (error.textContent = 'Tick at least one message.');
  if (messages.length > 50) return void (error.textContent = 'Tick at most 50 messages.');
  if (new TextEncoder().encode(JSON.stringify(messages)).length > 48 * 1024) {
    return void (error.textContent = ERRORS.report_too_big);
  }
  const submit = $('report-form').querySelector('[type=submit]');
  submit.disabled = true;
  try {
    await net.guarded('report', 'report', { reason: $('report-reason').value.trim(), messages });
    $('report-box').close();
    toast('Report sent. Thank you.');
  } catch (err) {
    error.textContent = errorText(err);
  } finally {
    submit.disabled = false;
  }
};
for (const box of [$('report-box'), $('confirm')]) box.addEventListener('cancel', () => (box.returnValue = ''));

// ------------------------------------------------------------------ start

if (!globalThis.crypto?.subtle) {
  document.body.replaceChildren(el('p', { className: 'fatal' }, 'This browser cannot encrypt messages here. Open the site over HTTPS in an up-to-date browser.'));
} else {
  setMode('register');
  renderSide();
  openCodeLink();
  net.connect();
}
