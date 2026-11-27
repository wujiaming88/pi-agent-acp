import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PiSession} from '../src/session.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
class FakeRpc extends EventEmitter {
  constructor({state, models, promptResult = {disposition: 'started'}} = {}) {
    super();
    this.state = state || {sessionId: 'pi-s1', sessionFile: '/tmp/s.jsonl', thinkingLevel: 'high',
      model: {id: 'm1', name: 'm1', provider: 'local'}};
    this.models = models || [this.state.model, {id: 'm2', name: 'm2', provider: 'local'}];
    this.commands = [{name: 'skill:test', description: 'test skill'}, null, {name: ''}];
    this.promptResult = promptResult;
    this.prompts = []; this.steers = []; this.aborts = 0; this.sent = []; this.closed = 0;
    this.stats = {tokens: {input: 1, output: 1, cacheRead: 2, cacheWrite: 0, total: 4}, contextUsage: {tokens: 12, contextWindow: 100}};
  }
  async start() { return this; }
  async getState() { return this.state; }
  async getAvailableModels() { return this.models; }
  async getCommands() { return this.commands; }
  async getSessionStats() { return this.stats; }
  async prompt(message, options) { this.prompts.push({message, options}); return this.promptResult; }
  async steer(message, options) { this.steers.push({message, options}); }
  async abort() { this.aborts++; }
  async setModel(provider, modelId) { this.set = {provider, modelId}; }
  async setThinkingLevel(level) { this.level = level; }
  async send(record) { this.sent.push(record); }
  async close() { this.closed++; this.emit('exit', new Error('closed')); }
}

function fixture(t, options = {}) {
  const rpc = new FakeRpc(options);
  const updates = [], requests = [];
  const client = {
    notify: async (method, params) => { updates.push({method, params}); },
    request: async (method, params) => {
      requests.push({method, params});
      return options.permissionResponse || {outcome: {outcome: 'selected', optionId: 'yes'}};
    },
  };
  let args;
  const session = new PiSession({client, cwd: '/tmp', rpcFactory: value => { args = value.args; return rpc; }, ...options.session});
  t.after(() => session.close());
  return {rpc, session, updates, requests, args: () => args};
}

test('starts Pi, emits available commands/config and maps text, thinking, tool and usage updates', async t => {
  const f = fixture(t);
  await f.session.start();
  assert.equal(f.session.id, 'pi-s1');
  assert.equal(f.session.configOptions().find(option => option.id === 'model').currentValue, 'local/m1');
  await f.session.emitCommands();
  assert.deepEqual(f.updates[0].params.update.availableCommands, [{name: 'skill:test', description: 'test skill'}]);
  const prompt = f.session.prompt([{type: 'text', text: 'hello'}]);
  await tick();
  assert.deepEqual(f.rpc.prompts[0], {message: 'hello', options: {images: []}});
  f.rpc.emit('event', {type: 'message_start', message: {id: 'assistant-1'}});
  f.rpc.emit('event', {type: 'message_update', assistantMessageEvent: {type: 'text_delta', delta: 'hi'}});
  f.rpc.emit('event', {type: 'message_update', assistantMessageEvent: {type: 'thinking_delta', delta: 'think'}});
  f.rpc.emit('event', {type: 'tool_execution_start', toolCallId: 't1', toolName: 'bash', args: {command: 'pwd'}});
  f.rpc.emit('event', {type: 'tool_execution_update', toolCallId: 't1', toolName: 'bash', partialResult: {content: [{type: 'text', text: 'part'}]}});
  f.rpc.emit('event', {type: 'tool_execution_end', toolCallId: 't1', toolName: 'bash', result: {content: [{type: 'text', text: 'done'}]}, isError: false});
  f.rpc.stats = {tokens: {input: 4, output: 3, cacheRead: 2, cacheWrite: 0, total: 9}, contextUsage: {tokens: 12, contextWindow: 100}};
  f.rpc.emit('event', {type: 'agent_settled', aborted: false});
  const settled = await prompt;
  assert.equal(settled.stopReason, 'end_turn');
  assert.deepEqual(settled._meta.quota.token_count, {input_tokens: 3, output_tokens: 2, cached_read_input_tokens: 0, cache_creation_input_tokens: 0, total_tokens: 5});
  const values = f.updates.map(item => item.params.update);
  assert.ok(values.some(update => update.sessionUpdate === 'agent_message_chunk' && update.content.text === 'hi'));
  assert.ok(values.some(update => update.sessionUpdate === 'agent_thought_chunk' && update.content.text === 'think'));
  assert.ok(values.some(update => update.sessionUpdate === 'tool_call' && update.toolCallId === 't1'));
  assert.ok(values.some(update => update.sessionUpdate === 'tool_call_update' && update.status === 'completed'));
  assert.ok(values.some(update => update.sessionUpdate === 'usage_update' && update.used === 12));
});

test('surfaces a Pi assistant error instead of a silent empty end_turn', async t => {
  const f = fixture(t);
  await f.session.start();
  const prompt = f.session.prompt([{type: 'text', text: 'hello'}]);
  await tick();
  f.rpc.emit('event', {type: 'message_end', message: {role: 'assistant', stopReason: 'error', errorMessage: '401 Invalid API key'}});
  f.rpc.emit('event', {type: 'agent_settled', aborted: false});
  await assert.rejects(prompt, {code: 'pi_model_error', message: /401 Invalid API key/});
  assert.equal(f.session.active, false);
});
test('prompt handled by Pi extension resolves without waiting for agent_settled', async t => {
  const f = fixture(t, {promptResult: {disposition: 'handled'}});
  await f.session.start();
  assert.deepEqual(await f.session.prompt([{type: 'text', text: '/skill:test'}]), {stopReason: 'end_turn'});
  assert.equal(f.session.active, false);
});

test('steering injects while active, reports promptRequired while idle, and cancel waits for settle', async t => {
  const f = fixture(t);
  await f.session.start();
  assert.deepEqual(await f.session.steer([{type: 'text', text: 'idle'}]), {outcome: 'promptRequired'});
  const prompt = f.session.prompt([{type: 'text', text: 'active'}]);
  await tick();
  assert.deepEqual(await f.session.steer([{type: 'text', text: 'steer'}]), {outcome: 'injected'});
  assert.deepEqual(f.rpc.steers[0].message, 'steer');
  await f.session.cancel(); assert.equal(f.rpc.aborts, 1);
  f.rpc.emit('event', {type: 'agent_settled', aborted: true});
  assert.deepEqual(await prompt, {stopReason: 'cancelled'});
});

test('setConfig changes model and thinking, emits config update, and rejects unknown values', async t => {
  const f = fixture(t);
  await f.session.start();
  const options = await f.session.setConfig('model', 'local/m2');
  assert.deepEqual(f.rpc.set, {provider: 'local', modelId: 'm2'});
  assert.equal(options.find(option => option.id === 'model').currentValue, 'local/m2');
  await f.session.setConfig('thought_level', 'low');
  assert.equal(f.rpc.level, 'low');
  await assert.rejects(f.session.setConfig('model', 'missing/x'), {code: 'bad_config'});
  await assert.rejects(f.session.setConfig('thought_level', 'impossible'), {code: 'bad_config'});
  await assert.rejects(f.session.setConfig('unknown', 'x'), {code: 'bad_config'});
});

test('maps extension confirm/select and cancels unsupported input instead of hanging', async t => {
  const f = fixture(t);
  await f.session.start();
  f.rpc.emit('event', {type: 'extension_ui_request', id: 'c', method: 'confirm', title: 'Sure?'});
  await tick();
  assert.deepEqual(f.rpc.sent.at(-1), {type: 'extension_ui_response', id: 'c', confirmed: true});
  f.rpc.emit('event', {type: 'extension_ui_request', id: 's', method: 'select', title: 'Pick', options: ['A', 'B']});
  await tick();
  assert.ok(f.rpc.sent.at(-1).value === 'A' || f.rpc.sent.at(-1).cancelled === true);
  f.rpc.emit('event', {type: 'extension_ui_request', id: 'i', method: 'input', title: 'Text'});
  await tick();
  assert.deepEqual(f.rpc.sent.at(-1), {type: 'extension_ui_response', id: 'i', cancelled: true});
  f.rpc.emit('event', {type: 'extension_ui_request', id: 't', method: 'setTitle', title: 'Title'});
  await tick();
  assert.ok(f.updates.some(item => item.params.update.title === 'Title'));
});

test('maps session info/unknown events and rejects active work when Pi exits', async t => {
  const f = fixture(t);
  await f.session.start();
  f.rpc.emit('event', {type: 'session_info_changed', name: 'Pi title'});
  f.rpc.emit('event', {type: 'unknown_event'});
  await tick();
  assert.ok(f.updates.some(item => item.params.update.sessionUpdate === 'session_info_update' && item.params.update.title === 'Pi title'));
  const prompt = f.session.prompt([{type: 'text', text: 'active'}]);
  await tick();
  f.rpc.emit('exit', Object.assign(new Error('Pi died'), {code: 'pi_rpc_exit'}));
  await assert.rejects(prompt, {code: 'pi_rpc_exit'});
});

test('surfaces startup failures and falls back when model/command discovery fails', async t => {
  const rpc = new FakeRpc();
  rpc.getState = async () => { throw new Error('not found'); };
  const session = new PiSession({client: {notify: async () => {}, request: async () => ({})}, cwd: '/tmp', sessionId: 'missing', rpcFactory: () => rpc});
  await assert.rejects(session.start(), {code: 'session_not_found'});
  assert.equal(rpc.closed, 1);
  const fallback = fixture(t);
  fallback.rpc.getAvailableModels = async () => { throw new Error('models'); };
  fallback.rpc.getCommands = async () => { throw new Error('commands'); };
  await fallback.session.start();
  assert.equal(fallback.session.models.length, 1);
  assert.deepEqual(fallback.session.commands, []);
});
test('starts with --session for load, maps errors, rejects busy prompts and closes active work', async t => {
  const f = fixture(t, {session: {sessionId: 'loaded'}});
  await f.session.start();
  assert.deepEqual(f.args(), ['--session', 'loaded']);
  const prompt = f.session.prompt([{type: 'text', text: 'one'}]);
  await tick();
  await assert.rejects(f.session.prompt([{type: 'text', text: 'two'}]), {code: 'session_busy'});
  await f.session.close();
  await assert.rejects(prompt, {code: 'session_closed'});
});
