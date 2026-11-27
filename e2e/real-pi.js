#!/usr/bin/env node
// Real E2E: runs the adapter against the installed Pi CLI and a real model.
// This is intentionally separate from unit tests; it spends model tokens.
import {spawn} from 'node:child_process';
import {client, methods, ndJsonStream} from '@agentclientprotocol/sdk';

const cwd = process.env.PI_E2E_CWD || process.cwd();
const adapter = new URL('../src/index.js', import.meta.url).pathname;
const child = spawn(process.execPath, [adapter], {
  cwd, env: {...process.env, PI_ACP_PI_BIN: process.env.PI_E2E_BIN || 'pi', PI_ACP_REQUEST_TIMEOUT_MS: '120000'},
  stdio: ['pipe', 'pipe', 'pipe'],
});
let stderr = '';
child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString('utf8')).slice(-8000); });
let inputClosed = false;
const input = new ReadableStream({
  start(controller) {
    const close = () => { if (inputClosed) return; inputClosed = true; try { controller.close(); } catch {} };
    child.stdout.on('data', chunk => { if (!inputClosed) controller.enqueue(new Uint8Array(chunk)); });
    child.stdout.on('end', close);
    child.stdout.on('close', close);
    child.stdout.on('error', error => { if (!inputClosed) { inputClosed = true; try { controller.error(error); } catch {} } });
  },
});
const output = new WritableStream({
  write(chunk) {
    return new Promise(resolve => child.stdin.write(chunk, resolve));
  },
});
const updates = [];
const acp = client()
  .onNotification(methods.client.session.update, ({params}) => updates.push(params.update))
  .onRequest(methods.client.session.requestPermission, async () => ({outcome: {outcome: 'selected', optionId: 'allow'}}));
const connection = acp.connect(ndJsonStream(output, input));
const ctx = connection.agent;
const timeout = (promise, ms, label) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  Promise.resolve(promise).then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
});
const textOf = () => updates.filter(update => update.sessionUpdate === 'agent_message_chunk').map(update => update.content?.text || '').join('');
const resetUpdates = () => { updates.length = 0; };
let sessionId;
try {
  const init = await timeout(ctx.request(methods.agent.initialize, {protocolVersion: 1, clientCapabilities: {}}), 10000, 'initialize');
  assert(init.protocolVersion === 1, 'initialize protocol version');
  const created = await timeout(ctx.request(methods.agent.session.new, {cwd, mcpServers: []}), 30000, 'session/new');
  sessionId = created.sessionId;
  assert(sessionId, 'session id');
  await new Promise(resolve => setTimeout(resolve, 100));
  const commandUpdate = updates.find(update => update.sessionUpdate === 'available_commands_update');
  const responseCommands = created._meta?.pi?.commands;
  assert((Array.isArray(responseCommands) && responseCommands.length > 0) || (commandUpdate && Array.isArray(commandUpdate.availableCommands) && commandUpdate.availableCommands.length > 0), 'Pi commands were not announced after session/new');
  console.log('SESSION', sessionId, 'COMMANDS', (responseCommands || commandUpdate.availableCommands).length);

  resetUpdates();
  const first = await timeout(ctx.request(methods.agent.session.prompt, {sessionId, prompt: [{type: 'text', text: 'Reply with exactly PI_E2E_OK and no other text.'}]}), 180000, 'text prompt');
  assert(first.stopReason === 'end_turn', `text stopReason ${first.stopReason}`);
  assert(textOf().includes('PI_E2E_OK'), `text response: ${textOf()}`);
  const tokens = first._meta?.quota?.token_count?.total_tokens;
  assert(Number.isSafeInteger(tokens) && tokens > 0, `missing turn tokens: ${JSON.stringify(first._meta)}`);
  console.log('TEXT_OK', textOf().slice(0, 200), 'TOKENS', tokens);

  resetUpdates();
  const second = await timeout(ctx.request(methods.agent.session.prompt, {sessionId, prompt: [{type: 'text', text: 'Use the bash tool to run exactly `printf PI_TOOL_OK`, then reply with exactly PI_TOOL_OK.'}]}), 180000, 'tool prompt');
  assert(second.stopReason === 'end_turn', `tool stopReason ${second.stopReason}`);
  assert(updates.some(update => update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update'), 'tool call event');
  assert(textOf().includes('PI_TOOL_OK'), `tool response: ${textOf()}`);
  console.log('TOOL_OK', textOf().slice(0, 200));

  resetUpdates();
  const steerPrompt = ctx.request(methods.agent.session.prompt, {sessionId, prompt: [{type: 'text', text: 'Use the bash tool to run `sleep 4`, then reply with exactly PI_STEER_BASE.'}]});
  // Wait for the tool to start, then send a native steer while the turn is open.
  const deadline = Date.now() + 60000;
  while (!updates.some(update => update.sessionUpdate === 'tool_call' && update.kind === 'execute') && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 100));
  const steer = await timeout(ctx.request('_session/steering', {sessionId, prompt: [{type: 'text', text: 'After the sleep, include PI_STEER_OK in your final reply.'}]}), 30000, 'steering');
  assert(steer.outcome === 'injected', `steer outcome ${JSON.stringify(steer)}`);
  const third = await timeout(steerPrompt, 180000, 'steered prompt');
  assert(third.stopReason === 'end_turn', `steer stopReason ${third.stopReason}`);
  assert(textOf().includes('PI_STEER_OK'), `steer response: ${textOf()}`);
  console.log('STEER_OK', textOf().slice(0, 200));

  resetUpdates();
  const forked = await timeout(ctx.request('session/fork', {sessionId, cwd, mcpServers: []}), 60000, 'session/fork');
  assert(forked.sessionId && forked.sessionId !== sessionId, `fork id ${JSON.stringify(forked)}`);
  const forkPrompt = await timeout(ctx.request(methods.agent.session.prompt, {sessionId: forked.sessionId,
    prompt: [{type: 'text', text: 'Reply with exactly PI_FORK_OK and no other text.'}]}), 180000, 'fork prompt');
  assert(forkPrompt.stopReason === 'end_turn', `fork stopReason ${forkPrompt.stopReason}`);
  assert(textOf().includes('PI_FORK_OK'), `fork response: ${textOf()}`);
  console.log('FORK_OK', forked.sessionId, textOf().slice(0, 100));
  await timeout(ctx.request(methods.agent.session.close, {sessionId: forked.sessionId}), 30000, 'fork close');
  await timeout(ctx.request(methods.agent.session.close, {sessionId}), 30000, 'session/close');
  const loaded = await timeout(ctx.request(methods.agent.session.load, {sessionId, cwd, mcpServers: []}), 30000, 'session/load');
  assert(loaded._meta.pi.sessionId === sessionId, `loaded ${JSON.stringify(loaded._meta)}`);
  console.log('LOAD_OK');
  await timeout(ctx.request(methods.agent.session.close, {sessionId}), 30000, 'session/close loaded');
  console.log('E2E_OK');
} catch (error) {
  console.error('E2E_FAILED', error.stack || error.message);
  console.error('PI_STDERR', stderr);
  process.exitCode = 1;
} finally {
  try { connection.close(); } catch {}
  try { child.stdin.end(); } catch {}
  await Promise.race([new Promise(resolve => child.once('exit', resolve)), new Promise(resolve => setTimeout(resolve, 2000))]);
  try { child.kill('SIGTERM'); } catch {}
}

function assert(value, message) { if (!value) throw new Error(message); }
