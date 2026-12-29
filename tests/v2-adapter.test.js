import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, writeFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {readFileSync} from 'node:fs';
import {client as clientV2, methods as methodsV2, ndJsonStream as ndJsonStreamV2} from '@agentclientprotocol/sdk/experimental/v2';
import {client as clientV2Unstable, methods as methodsV2Unstable, ndJsonStream as ndJsonStreamV2Unstable} from '@agentclientprotocol/sdk/experimental/v2/unstable';
import {client as clientV1, methods as methodsV1, ndJsonStream as ndJsonStreamV1} from '@agentclientprotocol/sdk';
import {createPiAgent} from '../src/adapter.js';

class FakeV2Session {
  constructor(opts) {
    this.opts = opts; this.protocol = opts.protocol; this.client = opts.client; this.clientCapabilities = opts.clientCapabilities;
    this.forkSessionId = opts.forkSessionId;
    this.id = opts.forkSessionId ? 'pi-v2-forked' : opts.sessionId || 'pi-v2-session';
    this.commands = [{name: 'skill:test', description: 'test'}];
    this.state = {sessionFile: '/tmp/pi.jsonl'};
    this.closed = 0; this.cancelled = 0; this.promptCalls = 0; this.active = false;
  }
  async start() {}
  configOptions() {
    return [{id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'local/m', options: [{value: 'local/m', name: 'm'}]}];
  }
  async acceptPrompt(blocks) {
    this.promptBlocks = blocks; this.promptCalls++; this.active = true;
    return {messageId: `pi-user-${this.promptCalls}`, completion: Promise.resolve({stopReason: 'end_turn'})};
  }
  async prompt(blocks) { return {stopReason: 'end_turn'}; }
  async steer(blocks) { this.steerBlocks = blocks; return {outcome: 'injected'}; }
  async setConfig(id, value) { this.config = {id, value}; return this.configOptions(); }
  async setTitle(title) { this.title = String(title).trim(); return this.title; }
  async cancel() { this.cancelled++; }
  async close() { this.closed++; this.active = false; }
  async emitTitle() { this.titleEmitted = true; }
  async emitV2State() {
    this.stateEmitted = true;
    await this.client.notify('session/update', {sessionId: this.id, update: {sessionUpdate: 'state_update', state: this.active ? 'running' : 'idle'}});
  }
}

async function fixture(t, options = {}) {
  const created = [];
  const updates = [];
  const pi = createPiAgent({
    env: options.env || process.env,
    v2SessionFactory: opts => { created.push(opts); return options.sessionFactory ? options.sessionFactory(opts) : new FakeV2Session(opts); },
  });
  const unstable = options.unstable === true;
  const clientImpl = unstable ? clientV2Unstable : clientV2;
  const methodsImpl = unstable ? methodsV2Unstable : methodsV2;
  const ndJson = unstable ? ndJsonStreamV2Unstable : ndJsonStreamV2;
  const acp = clientImpl()
    .onNotification(methodsImpl.client.session.update, ({params}) => { updates.push(params); })
    .onRequest(methodsImpl.client.session.requestPermission, async () => options.permission || {outcome: {outcome: 'selected', optionId: 'yes'}})
    .onRequest(methodsImpl.client.elicitation.create, async () => options.elicitation || {action: 'decline'});
  const toAgent = new TransformStream();
  const toClient = new TransformStream();
  const agentConnection = pi.router.connect(ndJson(toClient.writable, toAgent.readable));
  const clientConnection = acp.connect(ndJson(toAgent.writable, toClient.readable));
  const run = async fn => {
    const init = await clientConnection.agent.request(methodsImpl.agent.initialize, {protocolVersion: 2, info: {name: 'test-client', version: '1.0'}, capabilities: options.clientCapabilities || {}});
    return await fn(clientConnection.agent, init);
  };
  t.after(async () => {
    clientConnection.close();
    try { await toAgent.writable.close(); } catch {}
    try { await toClient.writable.close(); } catch {}
    await agentConnection.closed;
    await pi.close();
  });
  return {pi, acp, created, updates, run};
}

test('negotiates ACP v2 and v1 through the same router', async t => {
  const f = await fixture(t);
  await f.run(async ctx => {
    const init = await ctx.request(methodsV2.agent.initialize, {protocolVersion: 2, info: {name: 'test-client', version: '1.0'}, capabilities: {}});
    assert.equal(init.protocolVersion, 2);
    assert.equal(init.info.name, 'pi-agent-acp');
    assert.equal(init.info.version, JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
    assert.deepEqual(init.capabilities.session.prompt, {image: {}});
    assert.deepEqual(init.capabilities.session.title, {});
    assert.deepEqual(init._meta.steering.priorities, ['later']);
    assert.equal('agentCapabilities' in init, false);
  });
  const pi = createPiAgent();
  const acp = clientV1().onNotification(methodsV1.client.session.update, () => {});
  const toAgent = new TransformStream();
  const toClient = new TransformStream();
  const agentConnection = pi.router.connect(ndJsonStreamV1(toClient.writable, toAgent.readable));
  const clientConnection = acp.connect(ndJsonStreamV1(toAgent.writable, toClient.readable));
  t.after(async () => {
    clientConnection.close();
    try { await toAgent.writable.close(); } catch {}
    try { await toClient.writable.close(); } catch {}
    await agentConnection.closed;
    await pi.close();
  });
  const init = await clientConnection.agent.request(methodsV1.agent.initialize, {protocolVersion: 1, clientCapabilities: {}});
  assert.equal(init.protocolVersion, 1);
  assert.equal(init.agentCapabilities.loadSession, true);
});

test('creates a v2 session, returns v2 config/commands, and accepts prompts with idempotency', async t => {
  const f = await fixture(t, {clientCapabilities: {elicitation: {form: {}}}});
  await f.run(async ctx => {
    const created = await ctx.request(methodsV2.agent.session.new, {cwd: '/tmp', mcpServers: []});
    assert.equal(created.sessionId, 'pi-v2-session');
    assert.equal(created.configOptions[0].configId, 'model');
    assert.equal('id' in created.configOptions[0], false);
    assert.deepEqual(created.availableCommands, [{name: 'skill:test', description: 'test', type: 'command'}]);
    assert.equal(f.created[0].protocol, 'v2');
    assert.deepEqual(f.created[0].clientCapabilities, {elicitation: {form: {}}});
    const prompt = await ctx.request(methodsV2.agent.session.prompt, {sessionId: 'pi-v2-session', prompt: [{type: 'text', text: 'hi'}], idempotencyKey: 'key-1'});
    assert.equal(prompt.messageId, 'pi-user-1');
    const again = await ctx.request(methodsV2.agent.session.prompt, {sessionId: 'pi-v2-session', prompt: [{type: 'text', text: 'hi'}], idempotencyKey: 'key-1'});
    assert.equal(again.messageId, 'pi-user-1');
    assert.equal(f.pi.v2Sessions.get('pi-v2-session').promptCalls, 1);
    const config = await ctx.request(methodsV2.agent.session.setConfigOption, {sessionId: 'pi-v2-session', configId: 'model', type: 'id', value: 'local/m2'});
    assert.equal(config.configOptions[0].configId, 'model');
    assert.deepEqual(f.pi.v2Sessions.get('pi-v2-session').config, {id: 'model', value: 'local/m2'});
    const renamed = await ctx.request(methodsV2.agent.session.setTitle, {sessionId: 'pi-v2-session', title: '  New title  '});
    assert.equal(renamed.title, 'New title');
    await ctx.notify(methodsV2.agent.session.cancel, {sessionId: 'pi-v2-session'});
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.pi.v2Sessions.get('pi-v2-session').cancelled, 1);
    await ctx.request(methodsV2.agent.session.close, {sessionId: 'pi-v2-session'});
    assert.equal(f.pi.v2Sessions.size, 0);
  });
});

test('advertises and performs ACP v2 fork with the unstable entrypoint', async t => {
  const f = await fixture(t, {unstable: true});
  await f.run(async (ctx, init) => {
    assert.deepEqual(init.capabilities.session.fork, {});
    const created = await ctx.request(methodsV2Unstable.agent.session.new, {cwd: '/tmp', mcpServers: []});
    const forked = await ctx.request(methodsV2Unstable.agent.session.fork, {sessionId: created.sessionId, cwd: '/tmp', mcpServers: []});
    assert.equal(forked.sessionId, 'pi-v2-forked');
    assert.equal(f.created.at(-1).forkSessionId, created.sessionId);
    assert.equal(forked.configOptions[0].configId, 'model');
    assert.deepEqual(forked.availableCommands, [{name: 'skill:test', description: 'test', type: 'command'}]);
    await assert.rejects(ctx.request(methodsV2Unstable.agent.session.fork, {sessionId: created.sessionId, cwd: '/tmp', mcpServers: [], cursorId: 'cursor-1'}), /fork cursor/i);
    await assert.rejects(ctx.request(methodsV2Unstable.agent.session.fork, {sessionId: created.sessionId, cwd: '/tmp', mcpServers: [], configOptions: [{configId: 'model', type: 'id', value: 'local/m'}]}), /configOptions/i);
  });
});

test('validates v2 session requests, config values, idempotency keys and steering', async t => {
  const f = await fixture(t);
  await f.run(async ctx => {
    await assert.rejects(ctx.request(methodsV2.agent.session.new, {cwd: '/tmp', mcpServers: [], configOptions: [{configId: 'model', type: 'id', value: 'local/m'}]}), /configOptions|Invalid params/i);
    await assert.rejects(ctx.request(methodsV2.agent.session.prompt, {sessionId: 'missing', prompt: [{type: 'text', text: 'x'}]}), /Unknown Pi session/);
    await ctx.request(methodsV2.agent.session.new, {cwd: '/tmp', mcpServers: []});
    await assert.rejects(ctx.request(methodsV2.agent.session.prompt, {sessionId: 'pi-v2-session', prompt: [{type: 'text', text: 'x'}], idempotencyKey: ''}), /idempotencyKey|Invalid params/i);
    await assert.rejects(ctx.request(methodsV2.agent.session.setConfigOption, {sessionId: 'pi-v2-session', configId: 'model', type: 'boolean', value: true}), /Unsupported config option value type/);
    await assert.rejects(ctx.request(methodsV2.agent.session.setConfigOption, {sessionId: 'missing', configId: 'model', type: 'id', value: 'x'}), /Unknown Pi session/);
    await assert.rejects(ctx.request(methodsV2.agent.session.setTitle, {sessionId: 'pi-v2-session', title: '  '}), /non-empty/);
    const steer = await ctx.request('_session/steering', {sessionId: 'pi-v2-session', prompt: [{type: 'text', text: 'now'}]});
    assert.deepEqual(steer, {outcome: 'injected'});
    await assert.rejects(ctx.request('_session/steering', {sessionId: 'missing', prompt: []}), /Unknown Pi session/);
    await assert.rejects(ctx.request(methodsV2.agent.session.list, {cwd: 'relative'}), /absolute path/i);
    assert.deepEqual(await ctx.request(methodsV2.agent.session.close, {sessionId: 'missing'}), {});
  });
});

test('lists Pi sessions with cwd filtering and rejects replay or invalid cursors', async t => {
  const root = await mkdtemp(join(tmpdir(), 'pi-acp-v2-sessions-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  await mkdir(join(root, 'a'), {recursive: true});
  await mkdir(join(root, 'b'), {recursive: true});
  const header = (id, cwd) => JSON.stringify({type: 'session', id, timestamp: '2026-01-01T00:00:00.000Z', cwd}) + '\n';
  await writeFile(join(root, 'a', 'one.jsonl'), header('s1', '/tmp/project') + JSON.stringify({type: 'session_info', name: 'First'}) + '\n');
  await writeFile(join(root, 'b', 'two.jsonl'), header('s2', '/tmp/other') + '\n');
  const f = await fixture(t, {env: {PI_ACP_SESSION_DIR: root}});
  await f.run(async ctx => {
    const all = await ctx.request(methodsV2.agent.session.list, {});
    assert.deepEqual(all.sessions.map(session => session.sessionId).sort(), ['s1', 's2']);
    const filtered = await ctx.request(methodsV2.agent.session.list, {cwd: '/tmp/project'});
    assert.equal(filtered.sessions.length, 1);
    assert.equal(filtered.sessions[0].title, 'First');
    assert.equal(filtered.sessions[0].cwd, '/tmp/project');
    await assert.rejects(ctx.request(methodsV2.agent.session.list, {cursor: 'bad'}), /cursor/i);
    const resumed = await ctx.request(methodsV2.agent.session.resume, {sessionId: 'existing', cwd: '/tmp', mcpServers: []});
    assert.equal(resumed.configOptions[0].configId, 'model');
    assert.ok(f.updates.some(item => item.update?.sessionUpdate === 'state_update' && item.update.state === 'idle'));
    await assert.rejects(ctx.request(methodsV2.agent.session.resume, {sessionId: 'existing', cwd: '/tmp', mcpServers: [], replayFrom: {type: 'start'}}), /replay/i);
  });
});
