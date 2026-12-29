import {agent, methods, PROTOCOL_VERSION, RequestError} from '@agentclientprotocol/sdk';
import {agentProtocolRouter} from '@agentclientprotocol/sdk/experimental/v2';
import {PiSession} from './session.js';
import {availableCommands} from './mapping.js';
import {requestError, assertSessionRequest} from './common.js';
import {VERSION} from './version.js';
import {createPiV2Agent} from './v2-adapter.js';

export function createPiAgent({bin, spawn, env = process.env, requestTimeoutMs = 30000, sessionFactory, v2SessionFactory} = {}) {
  const sessions = new Map();
  const createSession = sessionFactory || (options => new PiSession(options));
  let clientCapabilities = {};

  function announceCommands(session) {
    // ACP clients only learn the session id from the session/new response. Send
    // the title and command list after that response has a chance to flush.
    const announce = async () => {
      try { await session.emitTitle?.(); await session.emitCommands(); } catch {}
    };
    for (const delay of [0, 500]) setTimeout(() => { void announce(); }, delay).unref?.();
  }

  async function openSession(params, client, requestedId, forkSessionId = null) {
    assertSessionRequest(params);
    const session = createSession({client, cwd: params.cwd, sessionId: requestedId || null, forkSessionId, bin, spawn, env, requestTimeoutMs, clientCapabilities});
    try { await session.start(); }
    catch (error) { try { await session.close(); } catch {} throw requestError(error); }
    if (!session.id) throw new RequestError(-32603, 'Pi did not return a session id');
    if (sessions.has(session.id)) { await session.close(); throw new RequestError(-32602, 'Pi session is already open', {code: 'session_exists'}); }
    sessions.set(session.id, session);
    return session;
  }

  const app = agent()
    .onConnect(connection => {
      connection.signal.addEventListener('abort', () => {
        for (const session of sessions.values()) void session.close().catch(() => {});
        sessions.clear();
      }, {once: true});
    })
    .onRequest(methods.agent.initialize, async ({params}) => {
      clientCapabilities = params?.clientCapabilities && typeof params.clientCapabilities === 'object' ? params.clientCapabilities : {};
      return {
        protocolVersion: PROTOCOL_VERSION,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: {image: true, embeddedContext: false},
          sessionCapabilities: {fork: {}, resume: {}, close: {}, title: {}},
        },
        agentInfo: {name: 'pi-agent-acp', version: VERSION},
        _meta: {steering: {supported: true, priorities: ['later']}},
      };
    })
    .onRequest(methods.agent.session.new, async ({params, client}) => {
      try {
        const session = await openSession(params, client);
        announceCommands(session);
        return {sessionId: session.id, configOptions: session.configOptions(),
          _meta: {pi: {sessionId: session.id, sessionFile: session.state?.sessionFile || null, commands: availableCommands(session.commands)}}};
      } catch (error) { throw requestError(error); }
    })
    .onRequest(methods.agent.session.load, async ({params, client}) => {
      try {
        assertSessionRequest(params);
        if (typeof params.sessionId !== 'string' || !params.sessionId) throw new RequestError(-32602, 'sessionId is required');
        const session = await openSession({...params, sessionId: undefined}, client, params.sessionId);
        announceCommands(session);
        return {configOptions: session.configOptions(),
          _meta: {pi: {sessionId: session.id, sessionFile: session.state?.sessionFile || null, commands: availableCommands(session.commands)}}};
      } catch (error) { throw requestError(error); }
    })
    .onRequest(methods.agent.session.resume, async ({params, client}) => {
      try {
        assertSessionRequest(params);
        if (typeof params.sessionId !== 'string' || !params.sessionId) throw new RequestError(-32602, 'sessionId is required');
        const session = await openSession({...params, sessionId: undefined}, client, params.sessionId);
        announceCommands(session);
        return {configOptions: session.configOptions(),
          _meta: {pi: {sessionId: session.id, sessionFile: session.state?.sessionFile || null, commands: availableCommands(session.commands)}}};
      } catch (error) { throw requestError(error); }
    })
    .onRequest('session/fork', params => params, async ({params, client}) => {
      try {
        assertSessionRequest(params);
        if (typeof params.sessionId !== 'string' || !params.sessionId) throw new RequestError(-32602, 'sessionId is required');
        const session = await openSession({...params, sessionId: undefined}, client, null, params.sessionId);
        if (session.id === params.sessionId) throw new RequestError(-32603, 'Pi fork must create a distinct session', {code: 'fork_invalid_response'});
        announceCommands(session);
        return {sessionId: session.id, configOptions: session.configOptions(),
          _meta: {pi: {sessionId: session.id, sessionFile: session.state?.sessionFile || null, commands: availableCommands(session.commands)}}};
      } catch (error) { throw requestError(error); }
    })
    .onRequest(methods.agent.session.prompt, async ({params}) => {
      const session = sessions.get(params?.sessionId);
      if (!session) throw new RequestError(-32002, `Unknown Pi session: ${params?.sessionId}`);
      try { return await session.prompt(params.prompt); }
      catch (error) { throw requestError(error); }
    })
    .onNotification(methods.agent.session.cancel, async ({params}) => {
      const session = sessions.get(params?.sessionId);
      if (session) await session.cancel();
    })
    .onRequest(methods.agent.session.setConfigOption, async ({params}) => {
      const session = sessions.get(params?.sessionId);
      if (!session) throw new RequestError(-32002, `Unknown Pi session: ${params?.sessionId}`);
      try { return {configOptions: await session.setConfig(params.configId, params.value)}; }
      catch (error) { throw requestError(error); }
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
      if (session) { sessions.delete(params.sessionId); await session.close(); }
      return {};
    })
    .onRequest('_session/steering', params => params, async ({params}) => {
      const session = sessions.get(params?.sessionId);
      if (!session) throw new RequestError(-32002, `Unknown Pi session: ${params?.sessionId}`);
      try { return await session.steer(params.prompt); }
      catch (error) { throw requestError(error); }
    });

  const v2 = createPiV2Agent({bin, spawn, env, requestTimeoutMs, sessionFactory: v2SessionFactory, version: VERSION});
  const router = agentProtocolRouter().withV1(app).withV2(v2.app);

  return {
    app,
    v2App: v2.app,
    router,
    sessions,
    v2Sessions: v2.sessions,
    async close() {
      const all = [...sessions.values(), ...v2.sessions.values()];
      sessions.clear(); v2.sessions.clear();
      await Promise.allSettled(all.map(session => session.close()));
    },
  };
}
