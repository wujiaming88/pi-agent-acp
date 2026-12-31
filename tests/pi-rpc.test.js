import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PiRpcClient, PiRpcError} from '../src/pi-rpc.js';

class FakeChild extends EventEmitter {
  constructor() {
    super();
    this.stdout = new EventEmitter(); this.stderr = new EventEmitter();
    this.stdin = new EventEmitter(); this.writes = []; this.killed = false; this.ended = false;
    this.stdin.write = value => { this.writes.push(String(value)); return this.backpressure !== true; };
    this.stdin.end = () => { this.ended = true; queueMicrotask(() => this.emit('exit', 0, null)); };
    this.stdin.resume = () => {};
  }
  kill(signal) { this.killed = signal || true; queueMicrotask(() => this.emit('exit', null, signal || 'SIGKILL')); }
  respond(value) { this.stdout.emit('data', Buffer.from(JSON.stringify(value) + '\n')); }
}

function fixture(t, opts = {}) {
  const child = new FakeChild();
  const client = new PiRpcClient({bin: 'pi', spawn: () => child, ...opts});
  t.after(() => client.close());
  return {child, client};
}

test('starts Pi with rpc mode and correlates responses, ignoring startup prelude', async t => {
  const {child, client} = fixture(t);
  await client.start();
  assert.equal(child.writes.length, 0);
  child.stdout.emit('data', Buffer.from('Context loaded\n{"id":"pi-1","type":"response","command":"get_state","success":true,"data":{"sessionId":"s"}}\n'));
  const pending = client.getState();
  assert.match(child.writes.at(-1), /"type":"get_state"/);
  child.respond({id: 'pi-1', type: 'response', command: 'get_state', success: true, data: {sessionId: 's'}});
  // The same response id was consumed once; a second response is ignored.
  assert.deepEqual(await pending, {sessionId: 's'});
  assert.equal(client.prelude[0], 'Context loaded');
});

test('accepts split UTF-8 and CRLF records and emits session events', async t => {
  const {child, client} = fakeEventFixture(t);
  await client.start();
  const events = []; client.on('event', event => events.push(event));
  const text = Buffer.from(JSON.stringify({type: 'message_update', assistantMessageEvent: {type: 'text_delta', delta: '🙂'}}) + '\r\n');
  child.stdout.emit('data', text.subarray(0, 4)); child.stdout.emit('data', text.subarray(4));
  assert.deepEqual(events, [{type: 'message_update', assistantMessageEvent: {type: 'text_delta', delta: '🙂'}}]);
});

function fakeEventFixture(t) {
  const child = new FakeChild();
  const client = new PiRpcClient({spawn: () => child});
  t.after(() => client.close());
  return {child, client};
}

test('rejects failed commands and request timeouts with typed errors', async t => {
  const {child, client} = fixture(t, {requestTimeoutMs: 15});
  await client.start();
  const failed = client.request('set_model', {provider: 'x', modelId: 'bad'});
  const id = JSON.parse(child.writes.at(-1)).id;
  child.respond({id, type: 'response', command: 'set_model', success: false, error: 'bad model'});
  await assert.rejects(failed, error => error instanceof PiRpcError && error.code === 'pi_command_failed');
  await assert.rejects(client.request('never'), error => error.code === 'pi_rpc_timeout');
});

test('honors stdin backpressure, sends extension responses, and closes gracefully', async t => {
  const {child, client} = fixture(t);
  await client.start();
  child.backpressure = true;
  const pending = client.request('get_state');
  await new Promise(resolve => setTimeout(resolve, 0));
  child.backpressure = false; child.stdin.emit('drain');
  const id = JSON.parse(child.writes.at(-1)).id;
  child.respond({id, type: 'response', command: 'get_state', success: true, data: {ok: true}});
  assert.deepEqual(await pending, {ok: true});
  await client.send({type: 'extension_ui_response', id: 'x', confirmed: true});
  assert.match(child.writes.at(-1), /extension_ui_response/);
  await client.close();
  assert.equal(client.closed, true);
  assert.equal(child.ended, true);
});

test('rejects pending requests when Pi exits unexpectedly', async t => {
  const {child, client} = fixture(t);
  await client.start();
  const pending = client.request('get_state');
  child.emit('exit', 2, null);
  await assert.rejects(pending, error => error.code === 'pi_rpc_exit');
  await assert.rejects(client.request('later'), error => error.code === 'pi_rpc_closed');
});

test('spawn failure is surfaced as a typed error', async t => {
  const child = new FakeChild();
  const client = new PiRpcClient({spawn: () => { queueMicrotask(() => child.emit('error', new Error('nope'))); return child; }});
  t.after(() => client.close());
  const errorPromise = new Promise(resolve => client.once('error', resolve));
  await client.start();
  const error = await errorPromise;
  assert.equal(error.code, 'pi_spawn_failed');
});

test('new session arguments may load a Pi session and disable extensions', async t => {
  const child = new FakeChild(); const seen = [];
  const client = new PiRpcClient({spawn: (bin, args) => { seen.push([bin, args]); return child; }, args: ['--session', 'abc'], env: {PI_ACP_NO_EXTENSIONS: '1'}});
  t.after(() => client.close());
  await client.start();
  assert.deepEqual(seen[0], ['pi', ['--mode', 'rpc', '--session', 'abc']]);
  assert.equal(client.env.NO_COLOR, '1');
});

test('exposes Pi 1.12 thinking-level discovery and session naming commands', async t => {
  const {child, client} = fixture(t);
  await client.start();
  const levels = client.getAvailableThinkingLevels();
  let request = JSON.parse(child.writes.at(-1));
  assert.equal(request.type, 'get_available_thinking_levels');
  child.respond({id: request.id, type: 'response', command: 'get_available_thinking_levels', success: true, data: {levels: ['off', 'max']}});
  assert.deepEqual(await levels, ['off', 'max']);
  const rename = client.setSessionName('New name');
  request = JSON.parse(child.writes.at(-1));
  assert.equal(request.type, 'set_session_name');
  assert.equal(request.name, 'New name');
  child.respond({id: request.id, type: 'response', command: 'set_session_name', success: true});
  await rename;
});

test('reads Pi session entries for plan restoration', async t => {
  const {child, client} = fixture(t);
  await client.start();
  const pending = client.getEntries();
  const request = JSON.parse(child.writes.at(-1));
  assert.equal(request.type, 'get_entries');
  child.respond({id: request.id, type: 'response', command: 'get_entries', success: true, data: {entries: [{type: 'custom', customType: 'plan-mode'}], leafId: 'l'}});
  assert.deepEqual(await pending, [{type: 'custom', customType: 'plan-mode'}]);
});
