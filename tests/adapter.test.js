import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {client, methods, ndJsonStream} from '@agentclientprotocol/sdk';
import {createPiAgent} from '../src/adapter.js';

class FakeSession {
  constructor(opts) { this.opts = opts; this.clientCapabilities = opts.clientCapabilities; this.forkSessionId = opts.forkSessionId; this.id = opts.forkSessionId ? 'pi-forked' : opts.sessionId || 'pi-session'; this.state = {sessionFile: '/tmp/pi.jsonl'}; this.commands = [{name: 'skill:test', description: 'test'}]; this.closed = 0; }
  async start() { if (this.opts.startError) throw this.opts.startError; }
  configOptions() { return [{id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'local/m', options: [{value: 'local/m', name: 'm'}]}]; }
  async prompt(blocks) { this.promptBlocks = blocks; return {stopReason: 'end_turn'}; }
  async steer(blocks) { this.steerBlocks = blocks; return {outcome: 'injected'}; }
  async setConfig(id, value) { this.config = {id, value}; return this.configOptions(); }
  async emitCommands() { this.commandsEmitted = true; }
  async emitTitle() { this.titleEmitted = true; }
  async setTitle(title) { this.title = String(title).trim(); return this.title; }
  async cancel() { this.cancelled = true; }
  async close() { this.closed++; }
}

async function fixture(t, options = {}) {
  const created = [];
  const updates = [];
  const app = createPiAgent({sessionFactory: opts => {
    created.push(opts);
    if (options.sessionFactory) return options.sessionFactory(opts);
    return new FakeSession(opts);
  }});
  const acp = client()
    .onNotification(methods.client.session.update, ({params}) => { updates.push(params); })
    .onRequest(methods.client.session.requestPermission, async () => options.permission || {outcome: {outcome: 'selected', optionId: 'yes'}});
  const toAgent = new TransformStream();
  const toClient = new TransformStream();
  const agentConnection = app.app.connect(ndJsonStream(toClient.writable, toAgent.readable));
  const clientConnection = acp.connect(ndJsonStream(toAgent.writable, toClient.readable));
  const run = async fn => {
    await clientConnection.agent.request(methods.agent.initialize, {protocolVersion: 1, clientCapabilities: options.clientCapabilities || {}});
    return await fn(clientConnection.agent);
  };
  t.after(async () => { clientConnection.close(); agentConnection.close(); await app.close(); });
  return {app, acp, created, updates, run};
}

test('initializes with Pi capabilities and steering metadata', async t => {
  const f = await fixture(t);
  await f.run(async ctx => {
    const init = await ctx.request(methods.agent.initialize, {protocolVersion: 1, clientCapabilities: {}});
    assert.equal(init.protocolVersion, 1);
    assert.equal(init.agentCapabilities.loadSession, true);
    assert.equal(init.agentCapabilities.promptCapabilities.image, true);
    assert.deepEqual(init.agentCapabilities.sessionCapabilities, {fork: {}, resume: {}, close: {}, title: {}});
    assert.deepEqual(init._meta.steering.priorities, ['later']);
    assert.equal(init.agentInfo.version, JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version);
  });
});

test('creates, prompts, steers, configures and closes one Pi session', async t => {
  const f = await fixture(t, {clientCapabilities: {session: {compaction: {}}, elicitation: {form: {}}}});
  await f.run(async ctx => {
    const result = await ctx.request(methods.agent.session.new, {cwd: '/tmp', mcpServers: []});
    assert.equal(result.sessionId, 'pi-session');
    assert.deepEqual(result._meta.pi.commands, [{name: 'skill:test', description: 'test'}]);
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(f.app.sessions.get('pi-session').commandsEmitted, true);
    assert.equal(f.app.sessions.get('pi-session').titleEmitted, true);
    assert.equal(f.created[0].sessionId, null);
    assert.deepEqual(f.created[0].clientCapabilities.session, {compaction: {}});
    assert.deepEqual(f.created[0].clientCapabilities.elicitation, {form: {}});
    const session = f.app.sessions.get('pi-session');
    const prompt = await ctx.request(methods.agent.session.prompt, {sessionId: 'pi-session', prompt: [{type: 'text', text: 'hi'}]});
    assert.equal(prompt.stopReason, 'end_turn');
    assert.deepEqual(session.promptBlocks, [{type: 'text', text: 'hi'}]);
    const steer = await ctx.request('_session/steering', {sessionId: 'pi-session', prompt: [{type: 'text', text: 'now'}]});
    assert.deepEqual(steer, {outcome: 'injected'});
    const config = await ctx.request(methods.agent.session.setConfigOption, {sessionId: 'pi-session', configId: 'model', value: 'local/m2'});
    assert.equal(config.configOptions[0].currentValue, 'local/m');
    assert.deepEqual(session.config, {id: 'model', value: 'local/m2'});
    await ctx.notify(methods.agent.session.cancel, {sessionId: 'pi-session'});
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(session.cancelled, true);
    await ctx.request(methods.agent.session.close, {sessionId: 'pi-session'});
    assert.equal(session.closed, 1);
    assert.equal(f.app.sessions.size, 0);
  });
});

test('loads and resumes Pi sessions by requested id', async t => {
  const f = await fixture(t);
  await f.run(async ctx => {
    const loaded = await ctx.request(methods.agent.session.load, {sessionId: 'existing', cwd: '/tmp', mcpServers: []});
    assert.equal(loaded._meta.pi.sessionId, 'existing');
    assert.equal(f.created[0].sessionId, 'existing');
  });
  const g = await fixture(t);
  await g.run(async ctx => {
    const resumed = await ctx.request(methods.agent.session.resume, {sessionId: 'resumed', cwd: '/tmp', mcpServers: []});
    assert.equal(resumed._meta.pi.sessionId, 'resumed');
    assert.equal(g.created[0].sessionId, 'resumed');
  });
});

test('forks a Pi session with a distinct id and announces its commands', async t => {
  const f = await fixture(t);
  await f.run(async ctx => {
    const created = await ctx.request(methods.agent.session.new, {cwd: '/tmp', mcpServers: []});
    const forked = await ctx.request('session/fork', {sessionId: created.sessionId, cwd: '/tmp', mcpServers: []});
    assert.equal(forked.sessionId, 'pi-forked');
    assert.deepEqual(forked._meta.pi.commands, [{name: 'skill:test', description: 'test'}]);
    assert.equal(f.created.at(-1).forkSessionId, 'pi-session');
  });
});
test('renames a Pi session through ACP session/set_title and validates titles', async t => {
  const f = await fixture(t);
  await f.run(async ctx => {
    await ctx.request(methods.agent.session.new, {cwd: '/tmp', mcpServers: []});
    const renamed = await ctx.request(methods.agent.session.setTitle, {sessionId: 'pi-session', title: '  New title  '});
    assert.deepEqual(renamed, {title: 'New title'});
    assert.equal(f.app.sessions.get('pi-session').title, 'New title');
    await assert.rejects(ctx.request(methods.agent.session.setTitle, {sessionId: 'pi-session', title: '   '}), /non-empty/);
    await assert.rejects(ctx.request(methods.agent.session.setTitle, {sessionId: 'missing', title: 'x'}), /Unknown Pi session/);
  });
});
test('rejects unsupported session setup, unknown ids and duplicate sessions', async t => {
  const f = await fixture(t);
  await f.run(async ctx => {
    await assert.rejects(ctx.request(methods.agent.session.new, {cwd: 'relative', mcpServers: []}), /absolute path/);
    await assert.rejects(ctx.request(methods.agent.session.new, {cwd: '/tmp', mcpServers: [{name: 'm', command: '/bin/npx', args: [], env: []}]}), /MCP/);
    await assert.rejects(ctx.request(methods.agent.session.new, {cwd: '/tmp', mcpServers: [], additionalDirectories: ['/x']}), /additionalDirectories/);
    await assert.rejects(ctx.request(methods.agent.session.new, {cwd: '/tmp', mcpServers: [], systemPrompt: {mode: 'append', content: [{type: 'text', text: 'x'}]}}), /systemPrompt/);
    await assert.rejects(ctx.request(methods.agent.session.prompt, {sessionId: 'missing', prompt: []}), /Unknown Pi session/);
    await assert.rejects(ctx.request(methods.agent.session.setConfigOption, {sessionId: 'missing', configId: 'x', value: 'y'}), /Unknown Pi session/);
    await assert.rejects(ctx.request('_session/steering', {sessionId: 'missing', prompt: []}), /Unknown Pi session/);
    await ctx.request(methods.agent.session.new, {cwd: '/tmp', mcpServers: []});
    await assert.rejects(ctx.request(methods.agent.session.new, {cwd: '/tmp', mcpServers: []}), /already open/);
  });
});

test('surfaces startup errors and closes all sessions on connection shutdown', async t => {
  const f = await fixture(t, {sessionFactory: opts => new FakeSession({...opts, startError: Object.assign(new Error('Pi missing'), {code: 'pi_spawn_failed'})})});
  await f.run(async ctx => {
    await assert.rejects(ctx.request(methods.agent.session.new, {cwd: '/tmp', mcpServers: []}), /Pi missing/);
  });
});
