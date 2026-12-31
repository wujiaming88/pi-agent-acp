import {agent, methods, PROTOCOL_VERSION, RequestError} from '@agentclientprotocol/sdk/experimental/v2/unstable';
import {PiSession} from './session.js';
import {requestError, assertSessionRequest, normalizeSystemPrompt} from './common.js';
import {availableCommandsV2, configOptionsV2} from './v2-mapping.js';
import {listPiSessions, deletePiSession} from './pi-sessions.js';

function validateInitialConfigOptions(value) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new RequestError(-32602, 'configOptions must be an array');
  const seen = new Set();
  for (const entry of value) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new RequestError(-32602, 'Invalid config option entry');
    if (typeof entry.configId !== 'string' || !entry.configId) throw new RequestError(-32602, 'configId must be a non-empty string');
    if (seen.has(entry.configId)) throw new RequestError(-32602, `Duplicate configId: ${entry.configId}`);
    seen.add(entry.configId);
    if (entry.type !== 'id' && entry.type !== 'boolean') throw new RequestError(-32602, `Unsupported config option value type: ${entry.type}`);
    if (entry.type === 'id' && (typeof entry.value !== 'string' || !entry.value)) throw new RequestError(-32602, 'id config value must be a non-empty string');
    if (entry.type === 'boolean' && typeof entry.value !== 'boolean') throw new RequestError(-32602, 'boolean config value must be a boolean');
  }
  return value;
}

async function applyInitialConfig(session, list) {
  for (const entry of list) {
    if (entry.type !== 'id') continue;
    if (entry.configId !== 'model' && entry.configId !== 'thought_level') continue;
    try { await session.setConfig(entry.configId, entry.value, {notify: false}); } catch {}
  }
}

/**
 * ACP v2 preview agent. It keeps the Pi session implementation protocol-neutral
 * and exposes the v2 initialization, session lifecycle, prompt acceptance and
 * aggregate state semantics.
 */
export function createPiV2Agent({bin, spawn, env = process.env, requestTimeoutMs = 30000, sessionFactory, version}) {
  const sessions = new Map();
  const idempotency = new Map();
  const createSession = sessionFactory || (options => new PiSession({...options, protocol: 'v2'}));
  let clientCapabilities = {};

  function announceTitle(session) {
    const announce = async () => { try { await session.emitTitle?.(); } catch {} };
    for (const delay of [0, 500]) setTimeout(() => { void announce(); }, delay).unref?.();
  }

  async function openSession(params, client, requestedId = null, forkSessionId = null) {
    assertSessionRequest(params, {systemPrompt: true});
    const systemPrompt = normalizeSystemPrompt(params.systemPrompt);
    const initialConfig = validateInitialConfigOptions(params.configOptions);
    const session = createSession({client, cwd: params.cwd, sessionId: requestedId || null, forkSessionId, systemPrompt, bin, spawn, env, requestTimeoutMs, clientCapabilities, protocol: 'v2'});
    try { await session.start(); }
    catch (error) { try { await session.close(); } catch {} throw requestError(error); }
    if (!session.id) throw new RequestError(-32603, 'Pi did not return a session id');
    if (sessions.has(session.id)) { await session.close(); throw new RequestError(-32602, 'Pi session is already open', {code: 'session_exists'}); }
    sessions.set(session.id, session);
    idempotency.set(session.id, new Map());
    await applyInitialConfig(session, initialConfig);
    return session;
  }

  const app = agent()
    .onConnect(connection => {
      connection.signal.addEventListener('abort', () => {
        for (const session of sessions.values()) void session.close().catch(() => {});
        sessions.clear();
        idempotency.clear();
      }, {once: true});
    })
    .onRequest(methods.agent.initialize, async ({params}) => {
      clientCapabilities = params?.capabilities && typeof params.capabilities === 'object' ? params.capabilities : {};
      return {
        protocolVersion: PROTOCOL_VERSION,
        info: {name: 'pi-agent-acp', version},
        capabilities: {
          session: {
            prompt: {image: {}, embeddedContext: {}},
            title: {},
            fork: {},
            options: {},
            delete: {},
            systemPrompt: {mode: {override: {}}},
          },
        },
        _meta: {steering: {supported: true, priorities: ['later']}},
      };
    })
    .onRequest(methods.agent.session.new, async ({params, client}) => {
      try {
        const session = await openSession(params, client);
        announceTitle(session);
        return {
          sessionId: session.id,
          configOptions: configOptionsV2(session.configOptions()),
          availableCommands: availableCommandsV2(session.commands),
        };
      } catch (error) { throw requestError(error); }
    })
    .onRequest(methods.agent.session.list, async ({params}) => {
      try {
        return await listPiSessions({cwd: params?.cwd, cursor: params?.cursor, env});
      } catch (error) { throw requestError(error); }
    })
    .onRequest(methods.agent.session.options, async ({params, client}) => {
      try {
        if (!params || typeof params.cwd !== 'string' || !params.cwd.startsWith('/')) throw new RequestError(-32602, 'Session cwd must be an absolute path');
        if (Array.isArray(params.additionalDirectories) && params.additionalDirectories.length) {
          throw new RequestError(-32602, 'Pi ACP does not support additionalDirectories', {code: 'additional_directories_unsupported'});
        }
        if (Array.isArray(params.mcpServers) && params.mcpServers.length) {
          throw new RequestError(-32602, 'Pi ACP does not forward ACP MCP servers; configure MCP in Pi', {code: 'mcp_unsupported'});
        }
        if (params.systemPrompt != null) throw new RequestError(-32602, 'Pi ACP does not accept an ACP systemPrompt in options', {code: 'system_prompt_unsupported'});
        if (params.sessionId !== undefined && params.sessionId !== null && (typeof params.sessionId !== 'string' || !params.sessionId)) {
          throw new RequestError(-32602, 'sessionId must be a non-empty string');
        }
        const existing = params.sessionId ? sessions.get(params.sessionId) : null;
        if (existing) return {configOptions: configOptionsV2(existing.configOptions()), availableCommands: availableCommandsV2(existing.commands)};
        const preview = createSession({client, cwd: params.cwd, sessionId: params.sessionId || null, noSession: !params.sessionId, bin, spawn, env, requestTimeoutMs, clientCapabilities, protocol: 'v2'});
        try {
          await preview.start();
          return {configOptions: configOptionsV2(preview.configOptions()), availableCommands: availableCommandsV2(preview.commands)};
        } finally { try { await preview.close(); } catch {} }
      } catch (error) { throw requestError(error); }
    })
    .onRequest(methods.agent.session.resume, async ({params, client}) => {
      try {
        assertSessionRequest(params, {systemPrompt: true});
        if (typeof params.sessionId !== 'string' || !params.sessionId) throw new RequestError(-32602, 'sessionId is required');
        if (params.replayFrom !== undefined && params.replayFrom !== null) {
          throw new RequestError(-32602, 'Pi ACP does not support session replay', {code: 'replay_unsupported'});
        }
        let session = sessions.get(params.sessionId);
        if (!session) session = await openSession(params, client, params.sessionId);
        else await applyInitialConfig(session, validateInitialConfigOptions(params.configOptions));
        await session.emitTitle?.();
        await session.emitV2State?.();
        await session.emitPlanState?.();
        return {
          configOptions: configOptionsV2(session.configOptions()),
          availableCommands: availableCommandsV2(session.commands),
        };
      } catch (error) { throw requestError(error); }
    })
    .onRequest(methods.agent.session.fork, async ({params, client}) => {
      try {
        assertSessionRequest(params, {systemPrompt: true});
        if (typeof params.sessionId !== 'string' || !params.sessionId) throw new RequestError(-32602, 'sessionId is required');
        if (params.cursorId !== undefined && params.cursorId !== null) {
          throw new RequestError(-32602, 'Pi ACP does not support fork cursors', {code: 'fork_cursor_unsupported'});
        }
        const session = await openSession(params, client, null, params.sessionId);
        if (session.id === params.sessionId) throw new RequestError(-32603, 'Pi fork must create a distinct session', {code: 'fork_invalid_response'});
        await session.emitPlanState?.();
        return {sessionId: session.id, configOptions: configOptionsV2(session.configOptions()), availableCommands: availableCommandsV2(session.commands)};
      } catch (error) { throw requestError(error); }
    })
    .onRequest(methods.agent.session.prompt, async ({params}) => {
      const session = sessions.get(params?.sessionId);
      if (!session) throw new RequestError(-32002, `Unknown Pi session: ${params?.sessionId}`);
      const rawKey = params?.idempotencyKey;
      if (rawKey !== undefined && rawKey !== null && (typeof rawKey !== 'string' || rawKey.length < 1 || rawKey.length > 255)) {
        throw new RequestError(-32602, 'idempotencyKey must be a string of 1 to 255 characters');
      }
      const key = typeof rawKey === 'string' && rawKey ? rawKey : null;
      const keys = idempotency.get(session.id) || new Map();
      if (key && keys.has(key)) return {messageId: keys.get(key)};
      try {
        const accepted = typeof session.acceptPrompt === 'function'
          ? await session.acceptPrompt(params.prompt)
          : {messageId: `pi-user-${Date.now()}`, completion: session.prompt(params.prompt)};
        if (key) keys.set(key, accepted.messageId);
        accepted.completion?.catch?.(() => {});
        return {messageId: accepted.messageId};
      } catch (error) { throw requestError(error); }
    })
    .onNotification(methods.agent.session.cancel, async ({params}) => {
      const session = sessions.get(params?.sessionId);
      if (session) await session.cancel();
    })
    .onRequest(methods.agent.session.setConfigOption, async ({params}) => {
      const session = sessions.get(params?.sessionId);
      if (!session) throw new RequestError(-32002, `Unknown Pi session: ${params?.sessionId}`);
      if (params?.type !== 'id') {
        throw new RequestError(-32602, `Unsupported config option value type: ${params?.type}`, {code: 'bad_config'});
      }
      try {
        const options = await session.setConfig(params.configId, params.value);
        return {configOptions: configOptionsV2(options || session.configOptions())};
      } catch (error) { throw requestError(error); }
    })
    .onRequest(methods.agent.session.setTitle, async ({params}) => {
      const session = sessions.get(params?.sessionId);
      if (!session) throw new RequestError(-32002, `Unknown Pi session: ${params?.sessionId}`);
      if (typeof params?.title !== 'string' || !params.title.trim()) throw new RequestError(-32602, 'Title must be a non-empty string');
      try { return {title: await session.setTitle(params.title)}; }
      catch (error) { throw requestError(error); }
    })
    .onRequest(methods.agent.session.close, async ({params}) => {
      const session = sessions.get(params?.sessionId);
      if (session) {
        sessions.delete(params.sessionId);
        idempotency.delete(params.sessionId);
        await session.close();
      }
      return {};
    })
    .onRequest(methods.agent.session.delete, async ({params}) => {
      try {
        if (typeof params?.sessionId !== 'string' || !params.sessionId) throw new RequestError(-32602, 'sessionId is required');
        const active = sessions.get(params.sessionId);
        if (active) { sessions.delete(params.sessionId); idempotency.delete(params.sessionId); await active.close(); }
        const deleted = await deletePiSession(params.sessionId, env);
        if (!deleted && !active) throw new RequestError(-32002, `Unknown Pi session: ${params.sessionId}`);
        return {};
      } catch (error) { throw requestError(error); }
    })
    .onRequest('_session/steering', params => params, async ({params}) => {
      const session = sessions.get(params?.sessionId);
      if (!session) throw new RequestError(-32002, `Unknown Pi session: ${params?.sessionId}`);
      try { return await session.steer(params.prompt); }
      catch (error) { throw requestError(error); }
    });

  return {app, sessions};
}
