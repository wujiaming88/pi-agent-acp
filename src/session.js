import {PiRpcClient, PiRpcError} from './pi-rpc.js';
import {availableCommands, messageIdOf, promptPayload, toolCall, toolUpdate, turnTokenCount, usageUpdate} from './mapping.js';

export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'];

function deferred() {
  let resolve, reject;
  const promise = new Promise((resolve_, reject_) => { resolve = resolve_; reject = reject_; });
  return {promise, resolve, reject};
}

function modelValue(model) {
  if (!model || typeof model !== 'object') return '';
  return model.provider ? `${model.provider}/${model.id}` : String(model.id || '');
}

/**
 * One ACP session backed by one Pi RPC process. Pi owns its session file; the
 * adapter only translates ACP prompts/updates and keeps no second transcript.
 */
export class PiSession {
  constructor({client, cwd, sessionId = null, forkSessionId = null, bin, spawn, env, requestTimeoutMs = 30000, rpcFactory = null}) {
    if (!client) throw new Error('ACP client context is required');
    if (typeof cwd !== 'string' || !cwd.startsWith('/')) throw new PiRpcError('Session cwd must be absolute', {code: 'bad_cwd'});
    this.client = client;
    this.cwd = cwd;
    this.requestedId = sessionId;
    this.forkSessionId = forkSessionId;
    this.bin = bin;
    this.spawn = spawn;
    this.env = env;
    this.requestTimeoutMs = requestTimeoutMs;
    this.rpcFactory = rpcFactory;
    this.rpc = null;
    this.state = null;
    this.models = [];
    this.commands = [];
    this.id = sessionId || null;
    this.active = false;
    this.current = null;
    this.emitChain = Promise.resolve();
    this.messageSeq = 0;
    this.messageId = null;
    this.turnSeq = 0;
    this.turnId = null;
    this.turnStartStats = null;
    this.turnError = null;
    this.closed = false;
  }

  async start() {
    const args = [];
    if (this.forkSessionId) args.push('--fork', this.forkSessionId);
    else if (this.requestedId) args.push('--session', this.requestedId);
    if (this.env?.PI_ACP_SESSION_DIR) args.push('--session-dir', this.env.PI_ACP_SESSION_DIR);
    if (this.env?.PI_ACP_NO_EXTENSIONS === '1') args.push('--no-extensions');
    this.rpc = this.rpcFactory ? this.rpcFactory({bin: this.bin, args, cwd: this.cwd, env: this.env, spawn: this.spawn, requestTimeoutMs: this.requestTimeoutMs})
      : new PiRpcClient({bin: this.bin, args, cwd: this.cwd, env: this.env, spawn: this.spawn, requestTimeoutMs: this.requestTimeoutMs});
    this.rpc.on('event', event => this.#event(event));
    this.rpc.on('exit', error => this.#exit(error));
    await this.rpc.start();
    try { this.state = await this.rpc.getState(); }
    catch (error) {
      await this.rpc.close();
      throw new PiRpcError(this.forkSessionId ? `Pi session could not be forked: ${this.forkSessionId}` : this.requestedId ? `Pi session not found or could not be loaded: ${this.requestedId}` : `Could not initialize Pi: ${error.message}`,
        {code: this.forkSessionId || this.requestedId ? 'session_not_found' : 'pi_initialize_failed', cause: error});
    }
    this.id = this.state?.sessionId || this.requestedId;
    if (!this.id) throw new PiRpcError('Pi did not return a session id', {code: 'pi_protocol_error'});
    try { this.models = await this.rpc.getAvailableModels(); } catch { this.models = this.state?.model ? [this.state.model] : []; }
    try { this.commands = await this.rpc.getCommands(); } catch { this.commands = []; }
    return this;
  }

  async emitCommands() {
    if (this.closed) return;
    await this.#notify({sessionUpdate: 'available_commands_update', availableCommands: availableCommands(this.commands)});
  }

  #notify(update) {
    if (this.closed) return Promise.resolve();
    this.emitChain = this.emitChain.then(() => this.client.notify('session/update', {sessionId: this.id, update})).catch(() => {});
    return this.emitChain;
  }

  async #event(event) {
    switch (event?.type) {
      case 'message_start':
        this.messageId = messageIdOf(event.message, `pi-${this.turnId || 'session'}-${++this.messageSeq}`);
        if (event.message?.role === 'assistant' && event.message.stopReason === 'error') this.turnError = event.message.errorMessage || 'Pi model request failed';
        break;
      case 'message_update': {
        const update = event.assistantMessageEvent;
        if (update?.type === 'text_delta' && typeof update.delta === 'string' && update.delta) {
          await this.#notify({sessionUpdate: 'agent_message_chunk', messageId: this.messageId,
            content: {type: 'text', text: update.delta}});
        } else if (update?.type === 'thinking_delta' && typeof update.delta === 'string' && update.delta) {
          await this.#notify({sessionUpdate: 'agent_thought_chunk', messageId: this.messageId,
            content: {type: 'text', text: update.delta}});
        }
        break;
      }
      case 'tool_execution_start':
        await this.#notify(toolCall(event, this.cwd));
        break;
      case 'tool_execution_update':
        await this.#notify(toolUpdate(event, this.cwd));
        break;
      case 'tool_execution_end':
        await this.#notify(toolUpdate(event, this.cwd));
        break;
      case 'session_info_changed':
        if (typeof event.name === 'string') await this.#notify({sessionUpdate: 'session_info_update', title: event.name});
        break;
      case 'message_end':
        if (event.message?.role === 'assistant' && event.message.stopReason === 'error') this.turnError = event.message.errorMessage || 'Pi model request failed';
        break;
      case 'agent_settled':
        await this.#settle(event.aborted === true);
        break;
      case 'extension_ui_request':
        void this.#extensionUi(event);
        break;
      default:
        break;
    }
  }

  async #extensionUi(event) {
    const {id, method} = event;
    if (!id || typeof method !== 'string') return;
    try {
      if (method === 'setTitle' && typeof event.title === 'string') {
        await this.#notify({sessionUpdate: 'session_info_update', title: event.title});
        return;
      }
      if (method === 'confirm') {
        const response = await this.client.request('session/request_permission', {
          sessionId: this.id,
          toolCall: {toolCallId: `pi-extension-${id}`, title: event.title || 'Pi extension confirmation', status: 'pending'},
          options: [
            {optionId: 'yes', name: 'Allow', kind: 'allow_once'},
            {optionId: 'no', name: 'Reject', kind: 'reject_once'},
          ],
        });
        const confirmed = response?.outcome?.outcome === 'selected' && response.outcome.optionId === 'yes';
        await this.rpc.send({type: 'extension_ui_response', id, confirmed});
        return;
      }
      if (method === 'select' && Array.isArray(event.options)) {
        const options = event.options.map((name, index) => ({optionId: String(index), name: String(name), kind: 'allow_once'}));
        const response = await this.client.request('session/request_permission', {
          sessionId: this.id,
          toolCall: {toolCallId: `pi-extension-${id}`, title: event.title || 'Pi extension selection', status: 'pending'},
          options,
        });
        const selected = response?.outcome?.outcome === 'selected' ? options[Number(response.outcome.optionId)] : null;
        await this.rpc.send({type: 'extension_ui_response', id, ...(selected ? {value: selected.name} : {cancelled: true})});
        return;
      }
      // input/editor require ACP elicitation; initially decline instead of
      // leaving a Pi extension blocked forever.
      await this.rpc.send({type: 'extension_ui_response', id, cancelled: true});
    } catch { try { await this.rpc.send({type: 'extension_ui_response', id, cancelled: true}); } catch {} }
  }

  async #settle(aborted) {
    if (!this.active) return;
    const current = this.current;
    this.active = false;
    this.current = null;
    this.turnId = null;
    let meta;
    try {
      const stats = await this.rpc.getSessionStats();
      const update = usageUpdate(stats);
      if (update) await this.#notify(update);
      const tokenCount = turnTokenCount(this.turnStartStats, stats);
      if (tokenCount) meta = {quota: {token_count: tokenCount}};
    } catch {}
    this.turnStartStats = null;
    await this.emitChain;
    if (!aborted && this.turnError) {
      const error = new PiRpcError(this.turnError, {code: 'pi_model_error'});
      this.turnError = null;
      current?.reject(error);
      return;
    }
    this.turnError = null;
    current?.resolve({stopReason: aborted ? 'cancelled' : 'end_turn', ...(meta ? {_meta: meta} : {})});
  }

  #exit(error) {
    if (this.current) {
      const current = this.current;
      this.current = null; this.active = false;
      current.reject(error);
    }
  }

  async prompt(blocks) {
    if (this.closed) throw new PiRpcError('Session is closed', {code: 'session_closed'});
    if (this.active) throw new PiRpcError('A Pi turn is already running; use steering or wait for completion', {code: 'session_busy'});
    const payload = promptPayload(blocks);
    this.active = true;
    this.turnSeq++;
    this.turnId = `pi-turn-${this.turnSeq}`;
    this.messageSeq = 0;
    this.messageId = null;
    const current = deferred();
    this.current = current;
    try {
      try { this.turnStartStats = await this.rpc.getSessionStats(); } catch { this.turnStartStats = null; }
      const result = await this.rpc.prompt(payload.message || '[Image]', {images: payload.images});
      if (result?.disposition === 'handled') {
        this.active = false; this.current = null; this.turnId = null; this.turnStartStats = null; this.turnError = null;
        return {stopReason: 'end_turn'};
      }
      return await current.promise;
    } catch (error) {
      if (this.current === current) { this.current = null; this.active = false; this.turnId = null; }
      throw error;
    }
  }

  async steer(blocks) {
    if (!this.active) return {outcome: 'promptRequired'};
    const payload = promptPayload(blocks);
    await this.rpc.steer(payload.message || '[Image]', {images: payload.images});
    return {outcome: 'injected'};
  }

  async cancel() {
    if (!this.active || this.closed) return;
    try { await this.rpc.abort(); } catch {}
  }

  configOptions() {
    const model = this.state?.model;
    const models = this.models.length ? this.models : model ? [model] : [];
    return [
      {id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: modelValue(model),
        options: models.map(item => ({value: modelValue(item), name: item.name || item.id || modelValue(item)}))},
      {id: 'thought_level', name: 'Thinking', category: 'thought_level', type: 'select',
        currentValue: this.state?.thinkingLevel || 'medium',
        options: THINKING_LEVELS.map(level => ({value: level, name: level}))},
    ];
  }

  async setConfig(configId, value) {
    if (configId === 'model') {
      const found = this.models.find(model => modelValue(model) === value);
      if (!found) throw new PiRpcError(`Unknown Pi model: ${value}`, {code: 'bad_config'});
      await this.rpc.setModel(found.provider, found.id);
      this.state.model = found;
    } else if (configId === 'thought_level') {
      const level = String(value);
      if (!THINKING_LEVELS.includes(level)) throw new PiRpcError(`Unknown Pi thinking level: ${level}`, {code: 'bad_config'});
      await this.rpc.setThinkingLevel(level);
      this.state.thinkingLevel = level;
    } else throw new PiRpcError(`Unknown config option: ${configId}`, {code: 'bad_config'});
    const options = this.configOptions();
    await this.#notify({sessionUpdate: 'config_option_update', configOptions: options});
    return options;
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    if (this.current) {
      const current = this.current;
      this.current = null; this.active = false;
      current.reject(new PiRpcError('Session closed', {code: 'session_closed'}));
    }
    await this.rpc?.close();
  }
}
