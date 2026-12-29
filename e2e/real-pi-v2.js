#!/usr/bin/env node
// Real E2E for the ACP v2 preview endpoint: runs the adapter against the installed Pi CLI and a real model.
// This is intentionally separate from unit tests; it spends model tokens.
import {spawn} from 'node:child_process';
import {client, methods, ndJsonStream} from '@agentclientprotocol/sdk/experimental/v2/unstable';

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
  .onRequest(methods.client.session.requestPermission, async () => ({outcome: {outcome: 'selected', optionId: 'allow'}}))
  .onRequest(methods.client.elicitation.create, async () => ({action: 'decline'}));
const connection = acp.connect(ndJsonStream(output, input));
const ctx = connection.agent;
const timeout = (promise, ms, label) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  Promise.resolve(promise).then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
});
const waitFor = async (predicate, ms, label) => {
  const end = Date.now() + ms;
  while (!predicate()) { if (Date.now() > end) throw new Error(`${label} timed out after ${ms}ms`); await new Promise(resolve => setTimeout(resolve, 100)); }
};
const textOf = () => updates.filter(update => update.sessionUpdate === 'agent_message_chunk').map(update => update.content?.text || '').join('');
const resetUpdates = () => { updates.length = 0; };
const idle = () => updates.find(update => update.sessionUpdate === 'state_update' && update.state === 'idle');
let sessionId;
try {
  const init = await timeout(ctx.request(methods.agent.initialize, {protocolVersion: 2, info: {name: 'pi-acp-v2-e2e', version: '1.0'},
    capabilities: {elicitation: {form: {}}}}), 10000, 'initialize');
  assert(init.protocolVersion === 2, 'initialize protocol version');
  assert(init.info?.name === 'pi-agent-acp', 'agent info');
  assert(init.capabilities?.session?.title, 'session title capability');
  assert(init.capabilities?.session?.prompt?.image, 'image prompt capability');
  assert(init.capabilities?.session?.options, 'session options capability');
  assert(init.capabilities?.session?.delete, 'session delete capability');
  assert(init.capabilities?.session?.systemPrompt, 'session systemPrompt capability');
  assert(init.capabilities?.session?.prompt?.embeddedContext, 'embeddedContext prompt capability');
  const options = await timeout(ctx.request(methods.agent.session.options, {cwd}), 30000, 'session/options');
  const optionThought = options.configOptions?.find(option => option.configId === 'thought_level');
  assert(optionThought && Array.isArray(optionThought.options) && optionThought.options.length > 0, 'options thinking levels were not reported');
  assert(Array.isArray(options.availableCommands) && options.availableCommands.length > 0, 'options commands were not reported');
  console.log('OPTIONS_OK', options.configOptions.map(option => option.configId).join(','));
  const initialLevel = optionThought.options.find(option => option.value !== optionThought.currentValue);
  const created = await timeout(ctx.request(methods.agent.session.new, {cwd, mcpServers: [],
    configOptions: initialLevel ? [{configId: 'thought_level', type: 'id', value: initialLevel.value}] : [],
    systemPrompt: {mode: 'append', content: [{type: 'text', text: 'When asked for the system prompt codeword, reply with exactly E2E_SYSTEM_PROMPT_OK and no other text.'}]}}), 30000, 'session/new');
  sessionId = created.sessionId;
  assert(sessionId, 'session id');
  const thought = created.configOptions?.find(option => option.configId === 'thought_level');
  assert(thought && Array.isArray(thought.options) && thought.options.length > 0, 'thinking levels were not reported');
  assert(thought.options.some(option => option.value === thought.currentValue), 'current thinking level is not in its options');
  if (initialLevel) assert(thought.currentValue === initialLevel.value, `initial thinking level ${thought.currentValue} != ${initialLevel.value}`);
  assert(Array.isArray(created.availableCommands) && created.availableCommands.length > 0, 'commands were not reported');
  console.log('SESSION', sessionId, 'COMMANDS', created.availableCommands.length, 'THINKING', thought.options.map(option => option.value).join(','), 'INITIAL', thought.currentValue);

  const renamed = await timeout(ctx.request(methods.agent.session.setTitle, {sessionId, title: 'PI v2 E2E'}), 30000, 'session title');
  assert(renamed.title === 'PI v2 E2E', `title response ${JSON.stringify(renamed)}`);
  console.log('TITLE_OK');

  const otherLevel = thought.options.find(option => option.value !== thought.currentValue);
  if (otherLevel) {
    const changed = await timeout(ctx.request(methods.agent.session.setConfigOption, {sessionId, configId: 'thought_level', type: 'id', value: otherLevel.value}), 30000, 'set thinking level');
    assert(changed.configOptions.find(option => option.configId === 'thought_level').currentValue === otherLevel.value, 'thinking level did not change');
    console.log('CONFIG_OK', otherLevel.value);
  }

  resetUpdates();
  const accepted = await timeout(ctx.request(methods.agent.session.prompt, {sessionId,
    prompt: [{type: 'text', text: 'Reply with exactly PI_V2_OK and no other text.'}], idempotencyKey: 'v2-text-1'}), 30000, 'text prompt');
  assert(typeof accepted.messageId === 'string' && accepted.messageId, 'prompt messageId');
  await waitFor(() => idle()?.stopReason === 'end_turn', 180000, 'text idle');
  assert(updates.some(update => update.sessionUpdate === 'user_message' && update.messageId === accepted.messageId), 'user_message echo');
  assert(textOf().includes('PI_V2_OK'), `text response: ${textOf()}`);
  console.log('TEXT_OK', textOf().slice(0, 200), 'MESSAGE', accepted.messageId);

  resetUpdates();
  await timeout(ctx.request(methods.agent.session.prompt, {sessionId,
    prompt: [{type: 'text', text: 'Reply with exactly E2E_SYSTEM_PROMPT_OK and no other text.'}]}), 30000, 'system prompt prompt');
  await waitFor(() => idle()?.stopReason === 'end_turn', 180000, 'system prompt idle');
  assert(textOf().includes('E2E_SYSTEM_PROMPT_OK'), `system prompt response: ${textOf()}`);
  console.log('SYSTEM_PROMPT_OK', textOf().slice(0, 200));

  resetUpdates();
  await timeout(ctx.request(methods.agent.session.prompt, {sessionId,
    prompt: [
      {type: 'text', text: 'Reply with the secret codeword contained in the embedded resource and no other text.'},
      {type: 'resource', resource: {uri: 'file:///tmp/pi-acp-v2-embedded.txt', text: 'The secret codeword is EMBEDDED_CONTEXT_OK.'}},
    ]}), 30000, 'embedded context prompt');
  await waitFor(() => idle()?.stopReason === 'end_turn', 180000, 'embedded context idle');
  assert(textOf().includes('EMBEDDED_CONTEXT_OK'), `embedded context response: ${textOf()}`);
  console.log('EMBEDDED_CONTEXT_OK', textOf().slice(0, 200));

  resetUpdates();
  await timeout(ctx.request(methods.agent.session.prompt, {sessionId,
    prompt: [{type: 'text', text: 'Use the bash tool to run exactly `printf PI_V2_TOOL_OK`, then reply with exactly PI_V2_TOOL_OK.'}]}), 30000, 'tool prompt');
  await waitFor(() => idle()?.stopReason === 'end_turn', 180000, 'tool idle');
  assert(updates.some(update => update.sessionUpdate === 'tool_call_update'), 'tool call update');
  assert(updates.some(update => update.sessionUpdate === 'tool_call_update' && update.status === 'completed'), 'completed tool call');
  assert(textOf().includes('PI_V2_TOOL_OK'), `tool response: ${textOf()}`);
  console.log('TOOL_OK', textOf().slice(0, 200), 'CHUNKS', updates.filter(update => update.sessionUpdate === 'tool_call_content_chunk').length);

  resetUpdates();
  const forked = await timeout(ctx.request(methods.agent.session.fork, {sessionId, cwd, mcpServers: []}), 60000, 'session/fork');
  assert(forked.sessionId && forked.sessionId !== sessionId, `fork id ${JSON.stringify(forked)}`);
  await timeout(ctx.request(methods.agent.session.prompt, {sessionId: forked.sessionId,
    prompt: [{type: 'text', text: 'Reply with exactly PI_V2_FORK_OK and no other text.'}]}), 30000, 'fork prompt');
  await waitFor(() => idle()?.stopReason === 'end_turn', 180000, 'fork idle');
  assert(textOf().includes('PI_V2_FORK_OK'), `fork response: ${textOf()}`);
  console.log('FORK_OK', forked.sessionId, textOf().slice(0, 100));
  await timeout(ctx.request(methods.agent.session.close, {sessionId: forked.sessionId}), 30000, 'fork close');

  const listed = await timeout(ctx.request(methods.agent.session.list, {cwd}), 30000, 'session/list');
  assert(listed.sessions.some(session => session.sessionId === sessionId), 'session/list did not include the session');
  console.log('LIST_OK', listed.sessions.length);

  await timeout(ctx.request(methods.agent.session.close, {sessionId}), 30000, 'session/close');
  resetUpdates();
  const resumed = await timeout(ctx.request(methods.agent.session.resume, {sessionId, cwd, mcpServers: []}), 30000, 'session/resume');
  assert(resumed.configOptions?.find(option => option.configId === 'thought_level'), 'resume config options');
  assert(updates.some(update => update.sessionUpdate === 'state_update' && update.state === 'idle'), 'resume state snapshot');
  console.log('RESUME_OK');

  resetUpdates();
  await timeout(ctx.request(methods.agent.session.prompt, {sessionId,
    prompt: [{type: 'text', text: 'Reply with exactly PI_V2_RESUME_OK and no other text.'}]}), 30000, 'resume prompt');
  await waitFor(() => idle()?.stopReason === 'end_turn', 180000, 'resume idle');
  assert(textOf().includes('PI_V2_RESUME_OK'), `resume response: ${textOf()}`);
  console.log('RESUME_PROMPT_OK', textOf().slice(0, 200));

  await timeout(ctx.request(methods.agent.session.close, {sessionId}), 30000, 'session/close resumed');
  const beforeDelete = await timeout(ctx.request(methods.agent.session.list, {cwd}), 30000, 'session/list before delete');
  assert(beforeDelete.sessions.some(session => session.sessionId === sessionId), 'session/list did not include the session before delete');
  await timeout(ctx.request(methods.agent.session.delete, {sessionId}), 30000, 'session/delete');
  const afterDelete = await timeout(ctx.request(methods.agent.session.list, {cwd}), 30000, 'session/list after delete');
  assert(!afterDelete.sessions.some(session => session.sessionId === sessionId), 'session/list still includes the deleted session');
  console.log('DELETE_OK');
  console.log('E2E_V2_OK');
} catch (error) {
  console.error('E2E_V2_FAILED', error.stack || error.message);
  console.error('PI_STDERR', stderr);
  process.exitCode = 1;
} finally {
  try { connection.close(); } catch {}
  try { child.stdin.end(); } catch {}
  await Promise.race([new Promise(resolve => child.once('exit', resolve)), new Promise(resolve => setTimeout(resolve, 2000))]);
  try { child.kill('SIGTERM'); } catch {}
}

function assert(value, message) { if (!value) throw new Error(message); }
