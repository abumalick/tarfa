import { BOX_GRANT_NAME, BOX_HOOK_FIELDS, BOX_SEND_ID, BOX_SEND_TO, BOX_SEND_WAIT_MS, MAX_BOX_GRANT_MINUTES, MAX_BOX_SEND_BODY_BYTES } from '../application/box-channel-rules';
import { HOOK_EVENTS } from '../application/install-hooks';

// Installed into each box as ~/.tarfa-box/channel.cjs and called by the host over `docker exec`, by
// Claude's hooks, and by the box's own `tarfa` shim. Plain CommonJS with no dependencies: a box
// carries nothing the host did not send. Template-literal syntax (backticks, dollar-brace) must
// stay out of it, as it sits inside this one.
export const BOX_CHANNEL_SCRIPT = String.raw`'use strict';
const fs = require('fs');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const cp = require('child_process');

const HOOK_EVENTS = ${JSON.stringify(HOOK_EVENTS)};
const HOOK_FIELDS = ${JSON.stringify(BOX_HOOK_FIELDS)};
const SEND_ID = new RegExp(${JSON.stringify(BOX_SEND_ID.source)});
const SEND_TO = new RegExp(${JSON.stringify(BOX_SEND_TO.source)});
const MAX_BODY_BYTES = ${MAX_BOX_SEND_BODY_BYTES};
const SEND_WAIT_MS = ${BOX_SEND_WAIT_MS};
const GRANT_NAME = new RegExp(${JSON.stringify(BOX_GRANT_NAME.source)});
const MAX_GRANT_MINUTES = ${MAX_BOX_GRANT_MINUTES};
const REPLY_MAX_AGE_MS = 10 * 60 * 1000;
const MAX_REPLY_CHARS = 64000;
const MAX_LINE_BYTES = 65536;
const PEER_PROTOCOL = 1;
const HOOK_COMMAND = (event) => 'node "$HOME/.tarfa-box/channel.cjs" hook ' + event;

const home = () => process.env.HOME;
const dir = () => path.join(home(), '.tarfa-box');
const eventsFile = () => path.join(dir(), 'events.jsonl');
const repliesDir = () => path.join(dir(), 'replies');

function readStdin() {
  try {
    return fs.readFileSync(0, 'utf8');
  } catch {
    return '';
  }
}

function ensureDir() {
  fs.mkdirSync(dir(), { recursive: true, mode: 0o700 });
}

function appendLine(object) {
  ensureDir();
  fs.appendFileSync(eventsFile(), JSON.stringify(object) + '\n');
}

function isObject(value) {
  return typeof value === 'object' && value !== null;
}

function prune(claude) {
  const out = {};
  if (!isObject(claude)) return out;
  for (const key of HOOK_FIELDS) {
    if (claude[key] === undefined) continue;
    out[key] = claude[key];
  }
  if (typeof out.last_assistant_message === 'string') out.last_assistant_message = out.last_assistant_message.slice(0, MAX_REPLY_CHARS);
  // The host reads a task's status, type and server only; its description and command can be long.
  if (Array.isArray(out.background_tasks)) {
    out.background_tasks = out.background_tasks.map((task) =>
      isObject(task) ? Object.fromEntries(Object.entries(task).map(([k, v]) => [k, typeof v === 'string' ? v.slice(0, 200) : v])) : task,
    );
  }
  return out;
}

function hook(event) {
  try {
    if (!HOOK_EVENTS.includes(event)) return;
    const claude = prune(JSON.parse(readStdin()));
    const line = (c) => JSON.stringify({ k: 'hook', event, claude: c }) + '\n';
    // One line must stay under the host's read limit: shorten the reply, the only unbounded field.
    while (Buffer.byteLength(line(claude)) > MAX_LINE_BYTES && typeof claude.last_assistant_message === 'string' && claude.last_assistant_message.length > 0) {
      claude.last_assistant_message = claude.last_assistant_message.slice(0, Math.floor(claude.last_assistant_message.length * 0.8));
    }
    // Still too long: the status-bearing fields are small, so drop the ones that can grow.
    for (const key of ['background_tasks', 'error']) {
      if (Buffer.byteLength(line(claude)) > MAX_LINE_BYTES) delete claude[key];
    }
    ensureDir();
    fs.appendFileSync(eventsFile(), line(claude));
  } catch {
    // A hook must never fail the Claude turn that fired it.
  }
}

// A reply the waiting send gave up on stays behind; nothing reads it after its sender's wait.
function sweepReplies() {
  let names;
  try {
    names = fs.readdirSync(repliesDir());
  } catch {
    return;
  }
  const before = Date.now() - REPLY_MAX_AGE_MS;
  for (const name of names) {
    const file = path.join(repliesDir(), name);
    try {
      if (fs.lstatSync(file).mtimeMs < before) fs.unlinkSync(file);
    } catch {
      // Gone already.
    }
  }
}

// Its refusals go to stderr, which the host quotes when an install fails.
function install() {
  const source = readStdin();
  if (!source) {
    console.error('refused: no script on stdin');
    process.exit(1);
  }
  const settingsPath = path.join(home(), '.claude', 'settings.json');
  let settings = {};
  if (fs.existsSync(settingsPath)) {
    try {
      settings = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    } catch {
      console.error('refused: ' + settingsPath + ' is not valid JSON');
      process.exit(1);
    }
    if (!isObject(settings) || Array.isArray(settings)) {
      console.error('refused: ' + settingsPath + ' is not a JSON object');
      process.exit(1);
    }
  }
  ensureDir();
  fs.chmodSync(dir(), 0o700);
  sweepReplies();
  writeAtomically(path.join(dir(), 'channel.cjs'), source, 0o644);
  const bin = path.join(home(), '.local', 'bin');
  fs.mkdirSync(bin, { recursive: true });
  writeAtomically(path.join(bin, 'tarfa'), '#!/bin/sh\nexec node "$HOME/.tarfa-box/channel.cjs" "$@"\n', 0o755);

  settings.crossSessionInbound = 'accept';
  const hooks = isObject(settings.hooks) ? settings.hooks : {};
  for (const event of HOOK_EVENTS) {
    const entry = { hooks: [{ type: 'command', command: HOOK_COMMAND(event) }] };
    const entries = Array.isArray(hooks[event]) ? hooks[event] : [];
    const ours = (e) => isObject(e) && Array.isArray(e.hooks) && e.hooks.some((h) => isObject(h) && h.command === HOOK_COMMAND(event));
    const at = entries.findIndex(ours);
    if (at >= 0) entries[at] = entry;
    else entries.push(entry);
    hooks[event] = entries;
  }
  settings.hooks = hooks;
  fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
  writeAtomically(settingsPath, JSON.stringify(settings, null, 2) + '\n', 0o644);
}

function writeAtomically(file, content, mode) {
  const tmp = file + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, content, { mode });
  fs.chmodSync(tmp, mode);
  fs.renameSync(tmp, file);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function send(args) {
  const [to, ...words] = args;
  const body = words.join(' ');
  const refuse = (why) => {
    console.log('refused: ' + why);
    process.exit(1);
  };
  if (!to || !SEND_TO.test(to)) refuse('that is not a workspace id');
  const bytes = Buffer.byteLength(body);
  if (bytes === 0) refuse('the message is empty');
  if (bytes > MAX_BODY_BYTES) refuse('the message is ' + bytes + ' bytes; the limit is ' + MAX_BODY_BYTES);
  const id = crypto.randomBytes(8).toString('hex');
  if (!SEND_ID.test(id)) refuse('could not make a message id');
  appendLine({ k: 'send', id, to, body });
  await waitReply(id, 'delivered', () => console.log('delivered'), refuse);
}

// The host asks the phone; its decision comes later, as a message into this session.
async function grant(args) {
  const refuse = (why) => {
    console.log('refused: ' + why);
    process.exit(1);
  };
  const dash = args.indexOf('--');
  const head = dash < 0 ? args : args.slice(0, dash);
  const reason = dash < 0 ? '' : args.slice(dash + 1).join(' ');
  const [name, ...flags] = head;
  let minutes;
  if (flags.length === 2 && flags[0] === '--minutes') minutes = Number(flags[1]);
  else if (flags.length > 0) refuse('usage: tarfa grant <grant> [--minutes N] -- <why the task needs it>');
  if (!name || !GRANT_NAME.test(name)) refuse('usage: tarfa grant <grant> [--minutes N] -- <why the task needs it>');
  if (minutes !== undefined && (!Number.isInteger(minutes) || minutes < 1 || minutes > MAX_GRANT_MINUTES)) refuse('minutes must be a whole number from 1 to ' + MAX_GRANT_MINUTES);
  if (reason.trim() === '') refuse('say why the task needs it, after --');
  const id = crypto.randomBytes(8).toString('hex');
  appendLine(minutes === undefined ? { k: 'grant', id, grant: name, reason } : { k: 'grant', id, grant: name, minutes, reason });
  await waitReply(id, 'asked', (reply) => console.log(typeof reply.message === 'string' ? reply.message : 'asked'), refuse);
}

async function waitReply(id, ok, onOk, refuse) {
  const replyFile = path.join(repliesDir(), id + '.json');
  const waitMs = Number(process.env.TARFA_BOX_SEND_WAIT_MS) || SEND_WAIT_MS;
  const end = Date.now() + waitMs;
  while (Date.now() < end) {
    await sleep(200);
    let reply;
    try {
      reply = JSON.parse(fs.readFileSync(replyFile, 'utf8'));
    } catch {
      continue;
    }
    try {
      fs.unlinkSync(replyFile);
    } catch {
      // install and read sweep stale replies.
    }
    if (isObject(reply) && reply.result === ok) {
      onOk(reply);
      return;
    }
    refuse(isObject(reply) && typeof reply.reason === 'string' ? reply.reason : 'the host did not deliver it');
  }
  console.log('not confirmed yet; it may still be delivered — do not resend');
  process.exit(1);
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

function reply(object) {
  console.log(JSON.stringify(object));
}

function deliver() {
  const frame = readStdin().replace(/\n+$/, '');
  const sessionsDir = path.join(home(), '.claude', 'sessions');
  let files = [];
  try {
    files = fs.readdirSync(sessionsDir).filter((f) => f.endsWith('.json'));
  } catch {
    // No registry: no session.
  }
  const live = [];
  for (const f of files) {
    let r;
    try {
      r = JSON.parse(fs.readFileSync(path.join(sessionsDir, f), 'utf8'));
    } catch {
      continue;
    }
    if (!isObject(r) || typeof r.tmux !== 'string' || r.tmux.split(':')[0] !== 'main') continue;
    if (typeof r.pid !== 'number' || !isAlive(r.pid)) continue;
    if (typeof r.messagingSocketPath !== 'string' || typeof r.peerProtocol !== 'number') continue;
    live.push(r);
  }
  if (live.length === 0) return reply({ ok: false, reason: 'no live Claude session' });
  // A print run registers an inbox too; an interactive session comes first.
  const interactive = live.filter((r) => !(typeof r.entrypoint === 'string' && r.entrypoint.startsWith('sdk-')));
  const candidates = interactive.length > 0 ? interactive : live;
  if (candidates.length !== 1) return reply({ ok: false, reason: 'several Claude sessions' });
  const session = candidates[0];
  if (session.peerProtocol !== PEER_PROTOCOL) return reply({ ok: false, reason: 'peer protocol ' + session.peerProtocol + ' is not supported' });
  let token;
  try {
    const hash = crypto.createHash('sha256').update(session.messagingSocketPath).digest('hex');
    const key = JSON.parse(fs.readFileSync(path.join(sessionsDir, session.pid + '.' + hash + '.key'), 'utf8'));
    if (typeof key.peerToken === 'string') token = key.peerToken;
  } catch {
    // Without a token the inbox still takes the message on Linux.
  }
  const auth = token === undefined ? '' : JSON.stringify({ type: 'auth', token }) + '\n';
  let settled = false;
  const settle = (result) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    socket.destroy();
    reply(result);
  };
  const socket = net.connect(session.messagingSocketPath, () => socket.end(auth + frame + '\n'));
  const timer = setTimeout(() => settle({ ok: false, reason: 'inbox not reachable' }), 5000);
  socket.on('error', () => settle({ ok: false, reason: 'inbox not reachable' }));
  socket.on('close', (hadError) => {
    if (!hadError) settle({ ok: true });
  });
}

// Earlier readers are found by what /proc says they run, never by a recorded pid: after a
// container restart a stale pid can name Claude or tmux.
function killEarlierReaders() {
  const events = eventsFile();
  const self = path.join(dir(), 'channel.cjs');
  for (const name of fs.readdirSync('/proc')) {
    if (!/^[0-9]+$/.test(name) || Number(name) === process.pid) continue;
    let args;
    try {
      args = fs.readFileSync('/proc/' + name + '/cmdline', 'utf8').split('\0').filter(Boolean);
    } catch {
      continue;
    }
    const isTail = path.basename(args[0] || '') === 'tail' && args.includes('-F') && path.resolve(args[args.length - 1]) === events;
    const at = args.findIndex((a) => path.resolve(a) === self);
    const isReader = path.basename(args[0] || '').startsWith('node') && at > 0 && args[at + 1] === 'read';
    if (!isTail && !isReader) continue;
    try {
      process.kill(Number(name), 'SIGTERM');
    } catch {
      // Gone already, or not ours.
    }
  }
}

function read(offsetArg) {
  if (offsetArg !== 'end' && !/^[0-9]+$/.test(offsetArg || '')) {
    console.log('usage: read <offset>|end');
    process.exit(2);
  }
  killEarlierReaders();
  ensureDir();
  sweepReplies();
  fs.closeSync(fs.openSync(eventsFile(), 'a'));
  const offset = offsetArg === 'end' ? fs.statSync(eventsFile()).size : Number(offsetArg);
  fs.writeSync(1, JSON.stringify({ k: 'start', offset }) + '\n');
  const tail = cp.spawn('tail', ['-c', '+' + (offset + 1), '-F', eventsFile()], { stdio: ['ignore', 'inherit', 'inherit'] });
  const stop = () => {
    tail.kill('SIGTERM');
    process.exit(0);
  };
  tail.on('exit', (code) => process.exit(code === null ? 1 : code));
  tail.on('error', () => process.exit(1));
  process.on('SIGTERM', stop);
  process.on('SIGHUP', stop);
  process.stdin.on('end', stop);
  process.stdin.on('error', stop);
  process.stdin.resume();
  const parent = process.ppid;
  setInterval(() => {
    if (process.ppid !== parent) stop();
  }, 1000).unref();
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  switch (command) {
    case 'install':
      try {
        return install();
      } catch (err) {
        console.error('install failed: ' + err.message);
        process.exit(1);
      }
      return;
    case 'hook':
      return hook(rest[0]);
    case 'send':
      try {
        return await send(rest);
      } catch (err) {
        console.log('refused: ' + err.message);
        process.exit(1);
      }
      return;
    case 'grant':
      try {
        return await grant(rest);
      } catch (err) {
        console.log('refused: ' + err.message);
        process.exit(1);
      }
      return;
    case 'deliver':
      return deliver();
    case 'read':
      return read(rest[0]);
    default:
      console.log('inside a box, tarfa only sends to your parent: tarfa send <parent id> "<message>"; and asks for a grant of your role: tarfa grant <grant> [--minutes N] -- <why>');
      process.exit(2);
  }
}

if (require.main === module) main();
else module.exports = { prune };
`;
