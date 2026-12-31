import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {PiSession, THINKING_LEVELS} from '../src/session.js';

const tick = () => new Promise(resolve => setImmediate(resolve));
class FakeRpc extends EventEmitter {
  constructor({state, models, promptResult = {disposition: 'started'}} = {}) {
    super();
    this.state = state || {sessionId: 'pi-s1', sessionFile: '/tmp/s.jsonl', thinkingLevel: 'high',
      model: {id: 'm1', name: 'm1', provider: 'local'}};
    this.models = models || [this.state.model, {id: 'm2', name: 'm2', provider: 'local'}];
    this.commands = [{name: 'skill:test', description: 'test skill'}, null, {name: ''}];
    this.thinkingLevels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
    this.thinkingLevelsError = false;
    this.promptResult = promptResult;
    this.promptError = null;
    this.prompts = []; this.steers = []; this.aborts = 0; this.sent = []; this.closed = 0;
    this.stats = {tokens: {input: 1, output: 1, cacheRead: 2, cacheWrite: 0, total: 4}, contextUsage: {tokens: 12, contextWindow: 100}};
    this.entries = [];
  }
  async start() { return this; }
  async getState() { return this.state; }
  async getAvailableModels() { return this.models; }
  async getAvailableThinkingLevels() { if (this.thinkingLevelsError) throw new Error('levels'); return this.thinkingLevels; }
  async getCommands() { return this.commands; }
  async getSessionStats() { return this.stats; }
  async getEntries() { return this.entries; }
  async prompt(message, options) { this.prompts.push({message, options}); if (this.promptError) throw this.promptError; return this.promptResult; }
  async steer(message, options) { this.steers.push({message, options}); }
  async abort() { this.aborts++; }
  async setModel(provider, modelId) { this.set = {provider, modelId}; const found = this.models.find(model => model.provider === provider && model.id === modelId); if (found) this.state.model = found; }
  async setThinkingLevel(level) { this.level = level; this.state.thinkingLevel = level; }
  async setSessionName(name) { this.name = name; this.state.sessionName = name; }
  async send(record) { this.sent.push(record); }
  async close() { this.closed++; this.emit('exit', new Error('closed')); }
}

function fixture(t, options = {}) {
  const rpc = new FakeRpc(options);
  const updates = [], requests = [];
  const client = {
    notify: async (method, params) => { updates.push({method, params}); },
    request: async (method, params, requestOptions) => {
      requests.push({method, params, options: requestOptions});
      if (method === 'elicitation/create') {
        const answer = options.elicitationResponse ?? {action: 'decline'};
        return typeof answer === 'function' ? await answer(params) : answer;
      }
      if (options.permissionDelayMs) {
        return await new Promise((resolve, reject) => {
          const signal = requestOptions?.cancellationSignal;
          const timer = setTimeout(() => resolve(options.permissionResponse || {outcome: {outcome: 'selected', optionId: 'yes'}}), options.permissionDelayMs);
          signal?.addEventListener('abort', () => { clearTimeout(timer); reject(new Error('request cancelled')); }, {once: true});
        });
      }
      return options.permissionResponse || {outcome: {outcome: 'selected', optionId: 'yes'}};
    },
  };
  let args;
  const session = new PiSession({client, cwd: '/tmp', clientCapabilities: options.clientCapabilities, rpcFactory: value => { args = value.args; return rpc; }, ...options.session});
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

test('uses Pi reported thinking levels, announces and updates the session title, and maps a length stop to max_tokens', async t => {
  const f = fixture(t, {state: {sessionId: 'pi-s1', sessionFile: '/tmp/s.jsonl', sessionName: 'Pi title', thinkingLevel: 'max',
    model: {id: 'm1', name: 'm1', provider: 'local'}}});
  f.rpc.thinkingLevels = ['off', 'low', 'max'];
  await f.session.start();
  assert.deepEqual(f.session.configOptions().find(option => option.id === 'thought_level').options.map(option => option.value), ['off', 'low', 'max']);
  await f.session.emitTitle();
  assert.ok(f.updates.some(item => item.params.update.sessionUpdate === 'session_info_update' && item.params.update.title === 'Pi title'));
  assert.equal((await f.session.setTitle('  New name  ')), 'New name');
  assert.equal(f.rpc.name, 'New name');
  assert.equal(f.session.state.sessionName, 'New name');
  await assert.rejects(f.session.setTitle('   '), {code: 'bad_title'});
  f.rpc.emit('event', {type: 'thinking_level_changed', level: 'low'});
  await tick();
  assert.equal(f.session.state.thinkingLevel, 'low');
  assert.ok(f.updates.some(item => item.params.update.sessionUpdate === 'config_option_update' && item.params.update.configOptions.find(option => option.id === 'thought_level').currentValue === 'low'));
  f.rpc.thinkingLevels = ['off', 'high'];
  f.rpc.state.thinkingLevel = 'high';
  const modelOptions = await f.session.setConfig('model', 'local/m2');
  assert.deepEqual(modelOptions.find(option => option.id === 'thought_level').options.map(option => option.value), ['off', 'high']);
  const prompt = f.session.prompt([{type: 'text', text: 'hello'}]);
  await tick();
  f.rpc.emit('event', {type: 'message_end', message: {role: 'assistant', stopReason: 'length'}});
  f.rpc.emit('event', {type: 'agent_settled', aborted: false});
  assert.equal((await prompt).stopReason, 'max_tokens');
});

test('falls back to the built-in thinking levels when Pi cannot report them', async t => {
  const f = fixture(t);
  f.rpc.thinkingLevelsError = true;
  await f.session.start();
  assert.deepEqual(f.session.configOptions().find(option => option.id === 'thought_level').options.map(option => option.value), THINKING_LEVELS);
  const g = fixture(t, {state: {sessionId: 'pi-s1', sessionFile: '/tmp/s.jsonl', thinkingLevel: 'max', model: {id: 'm1', provider: 'local'}}});
  g.rpc.thinkingLevelsError = true;
  await g.session.start();
  assert.ok(g.session.configOptions().find(option => option.id === 'thought_level').options.some(option => option.value === 'max'));
});

test('maps Pi compaction lifecycle only when the client advertises compaction', async t => {
  const f = fixture(t, {clientCapabilities: {session: {compaction: {}}}});
  await f.session.start();
  f.rpc.emit('event', {type: 'compaction_start', reason: 'manual'});
  f.rpc.emit('event', {type: 'compaction_end', reason: 'manual', result: {summary: 'Short summary'}, aborted: false});
  await tick();
  const updates = f.updates.map(item => item.params.update).filter(update => update.sessionUpdate === 'compaction_update');
  assert.deepEqual(updates.map(update => update.status), ['in_progress', 'completed']);
  assert.deepEqual(updates[1].summary, [{type: 'text', text: 'Short summary'}]);
  f.rpc.emit('event', {type: 'compaction_start', reason: 'threshold'});
  f.rpc.emit('event', {type: 'compaction_end', reason: 'threshold', aborted: true});
  f.rpc.emit('event', {type: 'compaction_start', reason: 'overflow'});
  f.rpc.emit('event', {type: 'compaction_end', reason: 'overflow', errorMessage: 'context too large'});
  f.rpc.emit('event', {type: 'compaction_start', reason: 'threshold'});
  f.rpc.emit('event', {type: 'compaction_end', reason: 'threshold'});
  await tick();
  const tail = f.updates.map(item => item.params.update).filter(update => update.sessionUpdate === 'compaction_update').slice(2);
  assert.deepEqual(tail.map(update => update.status), ['in_progress', 'cancelled', 'in_progress', 'failed', 'in_progress', 'failed']);
  assert.equal(tail[3].error, 'context too large');
  assert.match(tail[5].error, /without a result/);
  const g = fixture(t);
  await g.session.start();
  g.rpc.emit('event', {type: 'compaction_start', reason: 'manual'});
  g.rpc.emit('event', {type: 'compaction_end', reason: 'manual', result: {summary: 'Hidden'}});
  await tick();
  assert.equal(g.updates.some(item => item.params.update.sessionUpdate === 'compaction_update'), false);
});

test('maps extension input/editor through ACP elicitation, notify through notices, and ignores fire-and-forget methods', async t => {
  const f = fixture(t, {clientCapabilities: {elicitation: {form: {}}, session: {notices: {}}},
    elicitationResponse: params => ({action: 'accept', content: {value: params.message === 'Edit text' ? 'edited' : 'typed'}})});
  await f.session.start();
  f.rpc.emit('event', {type: 'extension_ui_request', id: 'i', method: 'input', title: 'Text', placeholder: 'hint'});
  await tick();
  const input = f.requests.find(item => item.method === 'elicitation/create');
  assert.equal(input.params.mode, 'form');
  assert.equal(input.params.sessionId, 'pi-s1');
  assert.equal(input.params.message, 'Text');
  assert.equal(input.params.requestedSchema.properties.value.description, 'hint');
  assert.deepEqual(f.rpc.sent.at(-1), {type: 'extension_ui_response', id: 'i', value: 'typed'});
  f.rpc.emit('event', {type: 'extension_ui_request', id: 'e', method: 'editor', title: 'Edit text', prefill: 'Line 1'});
  await tick();
  const editor = f.requests.filter(item => item.method === 'elicitation/create').at(-1);
  assert.equal(editor.params.requestedSchema.properties.value.default, 'Line 1');
  assert.deepEqual(f.rpc.sent.at(-1), {type: 'extension_ui_response', id: 'e', value: 'edited'});
  f.rpc.emit('event', {type: 'extension_ui_request', id: 'n', method: 'notify', message: 'Heads up', notifyType: 'warning'});
  await tick();
  assert.ok(f.updates.some(item => item.params.update.sessionUpdate === 'notice' && item.params.update.severity === 'warning' && item.params.update.title === 'Heads up'));
  const sentBefore = f.rpc.sent.length;
  for (const method of ['setStatus', 'setWidget', 'set_editor_text']) f.rpc.emit('event', {type: 'extension_ui_request', id: method, method});
  await tick();
  assert.equal(f.rpc.sent.length, sentBefore);
  const g = fixture(t);
  await g.session.start();
  g.rpc.emit('event', {type: 'extension_ui_request', id: 'i2', method: 'input', title: 'Text'});
  await tick();
  assert.deepEqual(g.rpc.sent.at(-1), {type: 'extension_ui_response', id: 'i2', cancelled: true});
  assert.equal(g.requests.some(item => item.method === 'elicitation/create'), false);
  g.rpc.emit('event', {type: 'extension_ui_request', id: 'n2', method: 'notify', message: 'Ignored'});
  await tick();
  assert.equal(g.updates.some(item => item.params.update.sessionUpdate === 'notice'), false);
  const h = fixture(t, {clientCapabilities: {elicitation: {form: {}}}, elicitationResponse: {action: 'decline'}});
  await h.session.start();
  h.rpc.emit('event', {type: 'extension_ui_request', id: 'd', method: 'input', title: 'Text'});
  await tick();
  assert.deepEqual(h.rpc.sent.at(-1), {type: 'extension_ui_response', id: 'd', cancelled: true});
});

test('accepts ACP v2 prompts immediately and emits user message, running and idle states', async t => {
  const f = fixture(t, {session: {protocol: 'v2'}});
  await f.session.start();
  const accepted = await f.session.acceptPrompt([{type: 'text', text: 'hello'}]);
  assert.match(accepted.messageId, /^pi-user-/);
  const initial = f.updates.map(item => item.params.update);
  assert.deepEqual(initial.find(update => update.sessionUpdate === 'user_message'), {sessionUpdate: 'user_message', messageId: accepted.messageId, content: [{type: 'text', text: 'hello'}]});
  assert.ok(initial.some(update => update.sessionUpdate === 'state_update' && update.state === 'running'));
  let settled = null; accepted.completion.then(value => { settled = value; });
  f.rpc.emit('event', {type: 'message_start', message: {id: 'assistant-1'}});
  f.rpc.emit('event', {type: 'message_update', assistantMessageEvent: {type: 'text_delta', delta: 'hi'}});
  f.rpc.emit('event', {type: 'tool_execution_start', toolCallId: 't1', toolName: 'bash', args: {command: 'pwd'}});
  f.rpc.emit('event', {type: 'agent_settled', aborted: false});
  await accepted.completion;
  assert.equal(settled.stopReason, 'end_turn');
  const values = f.updates.map(item => item.params.update);
  assert.ok(values.some(update => update.sessionUpdate === 'tool_call_update' && update.toolCallId === 't1'));
  assert.equal(values.some(update => update.sessionUpdate === 'tool_call'), false);
  assert.ok(values.some(update => update.sessionUpdate === 'state_update' && update.state === 'idle' && update.stopReason === 'end_turn'));
});

test('maps v2 config options, commands, compaction, notices and permission requests without v1 capability flags', async t => {
  const f = fixture(t, {session: {protocol: 'v2'}});
  await f.session.start();
  await f.session.emitCommands();
  const commands = f.updates.at(-1).params.update.availableCommands;
  assert.deepEqual(commands, [{name: 'skill:test', description: 'test skill', type: 'command'}]);
  await f.session.setConfig('model', 'local/m2');
  const config = f.updates.at(-1).params.update;
  assert.equal(config.sessionUpdate, 'config_option_update');
  assert.equal(config.configOptions[0].configId, 'model');
  assert.equal('id' in config.configOptions[0], false);
  f.rpc.emit('event', {type: 'compaction_start'});
  f.rpc.emit('event', {type: 'compaction_end', result: {summary: 'Short'}});
  f.rpc.emit('event', {type: 'extension_ui_request', id: 'n', method: 'notify', message: 'Heads up', notifyType: 'warning'});
  f.rpc.emit('event', {type: 'extension_ui_request', id: 'c', method: 'confirm', title: 'Sure?'});
  await tick();
  assert.ok(f.updates.some(item => item.params.update.sessionUpdate === 'compaction_update' && item.params.update.status === 'completed'));
  assert.ok(f.updates.some(item => item.params.update.sessionUpdate === 'notice' && item.params.update.severity === 'warning'));
  const permission = f.requests.find(item => item.method === 'session/request_permission');
  assert.equal(permission.params.title, 'Sure?');
  assert.equal(permission.params.subject.type, 'tool_call');
  assert.equal(permission.params.subject.toolCall.toolCallId, 'pi-extension-c');
  assert.equal('toolCall' in permission.params, false);
});

test('reports v2 model errors as an idle error state and cancels pending client requests', async t => {
  const f = fixture(t, {session: {protocol: 'v2'}});
  await f.session.start();
  const accepted = await f.session.acceptPrompt([{type: 'text', text: 'hello'}]);
  f.rpc.emit('event', {type: 'message_end', message: {role: 'assistant', stopReason: 'error', errorMessage: '401 Invalid API key'}});
  f.rpc.emit('event', {type: 'agent_settled', aborted: false});
  const result = await accepted.completion;
  assert.equal(result.stopReason, 'error');
  const idle = f.updates.map(item => item.params.update).filter(update => update.sessionUpdate === 'state_update' && update.state === 'idle').at(-1);
  assert.equal(idle.stopReason, 'error');
  assert.match(idle.error.message, /401 Invalid API key/);
  const g = fixture(t, {session: {protocol: 'v2'}, permissionDelayMs: 1000});
  await g.session.start();
  g.rpc.emit('event', {type: 'extension_ui_request', id: 'p', method: 'confirm', title: 'Pending'});
  await tick();
  const pending = g.requests.find(item => item.method === 'session/request_permission');
  assert.equal(pending.options.cancellationSignal.aborted, false);
  await g.session.cancel();
  assert.equal(pending.options.cancellationSignal.aborted, true);
  await tick();
  assert.deepEqual(g.rpc.sent.at(-1), {type: 'extension_ui_response', id: 'p', cancelled: true});
});

test('emits v2 current state and reports v2 process exit or prompt failure as idle errors', async t => {
  const f = fixture(t, {session: {protocol: 'v2'}});
  await f.session.start();
  await f.session.emitV2State();
  assert.deepEqual(f.updates.at(-1).params.update, {sessionUpdate: 'state_update', state: 'idle'});
  const accepted = await f.session.acceptPrompt([{type: 'text', text: 'hello'}]);
  await f.session.emitV2State();
  assert.deepEqual(f.updates.at(-1).params.update, {sessionUpdate: 'state_update', state: 'running'});
  f.rpc.emit('exit', new Error('Pi exited'));
  assert.equal((await accepted.completion).stopReason, 'error');
  await tick();
  const exited = f.updates.map(item => item.params.update).filter(update => update.sessionUpdate === 'state_update' && update.state === 'idle').at(-1);
  assert.equal(exited.stopReason, 'error');
  assert.match(exited.error.message, /Pi exited/);
  const g = fixture(t, {session: {protocol: 'v2'}});
  await g.session.start();
  g.rpc.promptError = new Error('Pi unavailable');
  await assert.rejects(g.session.acceptPrompt([{type: 'text', text: 'hello'}]), /Pi unavailable/);
  const failed = g.updates.map(item => item.params.update).filter(update => update.sessionUpdate === 'state_update' && update.state === 'idle').at(-1);
  assert.equal(failed.stopReason, 'error');
  assert.match(failed.error.message, /Pi unavailable/);
  assert.equal(g.session.active, false);
});

test('starts a no-session preview and forwards append or override system prompts', async t => {
  const preview = fixture(t, {session: {noSession: true}, state: {sessionFile: null, model: {id: 'm1', provider: 'local'}}});
  await preview.session.start();
  assert.equal(preview.session.id, 'pi-preview');
  assert.deepEqual(preview.args(), ['--no-session']);

  const append = fixture(t, {session: {systemPrompt: {mode: 'append', text: 'Extra rules'}}});
  await append.session.start();
  assert.deepEqual(append.args(), ['--append-system-prompt', 'Extra rules']);

  const override = fixture(t, {session: {systemPrompt: {mode: 'override', text: 'Only these rules'}}});
  await override.session.start();
  assert.deepEqual(override.args(), ['--system-prompt', 'Only these rules']);
});

test('applies initial config without emitting config_option_update', async t => {
  const f = fixture(t);
  await f.session.start();
  const before = f.updates.length;
  const options = await f.session.setConfig('model', 'local/m2', {notify: false});
  assert.equal(f.rpc.set.modelId, 'm2');
  assert.equal(options.find(option => option.id === 'model').currentValue, 'local/m2');
  assert.equal(f.updates.length, before);
});

test('maps v2 tool updates to content chunks when partial text appends, and full updates otherwise', async t => {
  const f = fixture(t, {session: {protocol: 'v2'}});
  await f.session.start();
  const accepted = await f.session.acceptPrompt([{type: 'text', text: 'hello'}]);
  f.rpc.emit('event', {type: 'tool_execution_start', toolCallId: 't1', toolName: 'bash', args: {command: 'echo'}});
  f.rpc.emit('event', {type: 'tool_execution_update', toolCallId: 't1', toolName: 'bash', partialResult: {content: [{type: 'text', text: 'a'}]}});
  f.rpc.emit('event', {type: 'tool_execution_update', toolCallId: 't1', toolName: 'bash', partialResult: {content: [{type: 'text', text: 'ab'}]}});
  f.rpc.emit('event', {type: 'tool_execution_update', toolCallId: 't1', toolName: 'bash', partialResult: {content: [{type: 'text', text: 'replacement'}]}});
  f.rpc.emit('event', {type: 'tool_execution_update', toolCallId: 't1', toolName: 'bash', partialResult: {content: [{type: 'image', data: 'aGVsbG8=', mimeType: 'image/png'}]}});
  f.rpc.emit('event', {type: 'tool_execution_end', toolCallId: 't1', toolName: 'bash', result: {content: [{type: 'text', text: 'done'}]}, isError: false});
  f.rpc.emit('event', {type: 'agent_settled', aborted: false});
  await accepted.completion;
  await tick();
  const values = f.updates.map(item => item.params.update);
  const chunks = values.filter(update => update.sessionUpdate === 'tool_call_content_chunk');
  assert.deepEqual(chunks.map(update => update.content.content.text), ['a', 'b']);
  assert.ok(chunks.every(update => update.toolCallId === 't1'));
  const full = values.filter(update => update.sessionUpdate === 'tool_call_update' && update.toolCallId === 't1');
  assert.ok(full.some(update => update.status === 'in_progress' && update.content?.[0]?.content?.text === 'replacement'));
  assert.ok(full.some(update => update.status === 'in_progress' && update.content?.[0]?.content?.type === 'image'));
  assert.ok(full.some(update => update.status === 'completed' && update.content?.[0]?.content?.text === 'done'));
});

test('emits requires_action while an extension confirmation is pending and running after it resolves', async t => {
  const f = fixture(t, {session: {protocol: 'v2'}, clientCapabilities: {elicitation: {form: {}}}, permissionDelayMs: 30});
  await f.session.start();
  const accepted = await f.session.acceptPrompt([{type: 'text', text: 'hello'}]);
  f.rpc.emit('event', {type: 'extension_ui_request', id: 'c', method: 'confirm', title: 'Sure?'});
  await tick();
  const states = () => f.updates.map(item => item.params.update).filter(update => update.sessionUpdate === 'state_update').map(update => update.state);
  assert.ok(states().includes('requires_action'));
  await new Promise(resolve => setTimeout(resolve, 70));
  assert.equal(states().at(-1), 'running');
  f.rpc.emit('event', {type: 'agent_settled', aborted: false});
  await accepted.completion;
  assert.equal(states().at(-1), 'idle');
});

test('accepts embedded text resources in prompts', async t => {
  const f = fixture(t);
  await f.session.start();
  const prompt = f.session.prompt([{type: 'resource', resource: {uri: 'file:///tmp/note.txt', text: 'embedded body'}}]);
  await tick();
  assert.match(f.rpc.prompts[0].message, /\[Embedded resource: file:\/\/\/tmp\/note\.txt\]\nembedded body/);
  f.rpc.emit('event', {type: 'agent_settled', aborted: false});
  assert.equal((await prompt).stopReason, 'end_turn');
});

test('v2 maps Pi plan-mode custom entries to plan_update and plan_removed, and v1 ignores them', async t => {
  const f = fixture(t, {session: {protocol: 'v2'}});
  await f.session.start();
  f.rpc.emit('event', {type: 'entry_appended', entry: {type: 'custom', customType: 'plan-mode', data: {enabled: true, executing: true,
    todos: [{step: 1, text: 'Inspect', completed: false}, {step: 2, text: 'Edit', completed: true}]}}});
  await tick();
  assert.deepEqual(f.updates.at(-1).params.update, {sessionUpdate: 'plan_update', plan: {type: 'items', planId: 'pi-plan-mode', entries: [
    {content: 'Inspect', priority: 'medium', status: 'pending'}, {content: 'Edit', priority: 'medium', status: 'completed'}]}});
  f.rpc.emit('event', {type: 'entry_appended', entry: {type: 'custom', customType: 'plan-mode', data: {todos: []}}});
  await tick();
  assert.deepEqual(f.updates.at(-1).params.update, {sessionUpdate: 'plan_removed', planId: 'pi-plan-mode'});
  f.rpc.emit('event', {type: 'entry_appended', entry: {type: 'custom', customType: 'plan-mode', data: {todos: []}}});
  await tick();
  assert.equal(f.updates.filter(item => item.params.update.sessionUpdate === 'plan_removed').length, 1, 'unknown removals are not repeated');

  const v1 = fixture(t);
  await v1.session.start();
  v1.rpc.emit('event', {type: 'entry_appended', entry: {type: 'custom', customType: 'plan-mode', data: {todos: [{text: 'Plan', completed: false}]}}});
  await tick();
  assert.equal(v1.updates.some(item => /^plan/.test(item.params.update.sessionUpdate)), false, 'v1 keeps its own plan semantics');
});

test('v2 maps todo tool results and restores current plans from Pi session entries', async t => {
  const f = fixture(t, {session: {protocol: 'v2'}});
  await f.session.start();
  f.rpc.emit('event', {type: 'tool_execution_end', toolCallId: 't1', toolName: 'todo', isError: false,
    result: {details: {todos: [{id: 1, text: 'First', done: false}, {id: 2, text: 'Second', done: true}]}}});
  await tick();
  assert.deepEqual(f.updates.at(-1).params.update, {sessionUpdate: 'plan_update', plan: {type: 'items', planId: 'pi-todo', entries: [
    {content: 'First', priority: 'medium', status: 'pending'}, {content: 'Second', priority: 'medium', status: 'completed'}]}});
  f.rpc.emit('event', {type: 'tool_execution_end', toolCallId: 't2', toolName: 'todo', isError: false, result: {details: {todos: []}}});
  await tick();
  assert.deepEqual(f.updates.at(-1).params.update, {sessionUpdate: 'plan_removed', planId: 'pi-todo'});

  const restored = fixture(t, {session: {protocol: 'v2'}});
  restored.rpc.entries = [
    {type: 'custom', customType: 'plan-mode', data: {todos: [{text: 'Mode step', completed: false}]}},
    {type: 'message', message: {role: 'toolResult', toolName: 'todo', details: {todos: [{text: 'Todo step', done: true}]}}},
  ];
  await restored.session.start();
  await restored.session.emitPlanState();
  const updates = restored.updates.map(item => item.params.update);
  assert.ok(updates.some(update => update.sessionUpdate === 'plan_update' && update.plan.planId === 'pi-plan-mode' && update.plan.entries[0].content === 'Mode step'));
  assert.ok(updates.some(update => update.sessionUpdate === 'plan_update' && update.plan.planId === 'pi-todo' && update.plan.entries[0].status === 'completed'));
  restored.rpc.getEntries = async () => { throw new Error('unavailable'); };
  await restored.session.emitPlanState();
});
