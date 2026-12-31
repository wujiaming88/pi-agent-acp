import {methods} from '@agentclientprotocol/sdk';
import {PiRpcClient, PiRpcError} from './pi-rpc.js';
import {availableCommands, messageIdOf, promptPayload, toolCall, toolContent, toolUpdate, turnTokenCount, usageUpdate} from './mapping.js';
import {toV2Update} from './v2-mapping.js';
import {planOperationForEntry, planOperationForToolResult, planOperationsFromEntries} from './plan-state.js';

export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh'];
const DIALOG_METHODS = new Set(['select', 'confirm', 'input', 'editor']);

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
  constructor({client, cwd, sessionId = null, forkSessionId = null, noSession = false, systemPrompt = null, bin, spawn, env, requestTimeoutMs = 30000, rpcFactory = null, clientCapabilities = {}, protocol = 'v1'}) {
    if (!client) throw new Error('ACP client context is required');
    if (typeof cwd !== 'string' || !cwd.startsWith('/')) throw new PiRpcError('Session cwd must be absolute', {code: 'bad_cwd'});
    this.client = client;
    this.cwd = cwd;
    this.requestedId = sessionId;
    this.forkSessionId = forkSessionId;
    this.noSession = noSession === true;
    this.systemPrompt = systemPrompt;
    this.bin = bin;
    this.spawn = spawn;
    this.env = env;
    this.requestTimeoutMs = requestTimeoutMs;
    this.rpcFactory = rpcFactory;
    this.clientCapabilities = clientCapabilities && typeof clientCapabilities === 'object' ? clientCapabilities : {};
    this.protocol = protocol === 'v2' ? 'v2' : 'v1';
    this.rpc = null;
    this.state = null;
    this.models = [];
    this.commands = [];
    this.thinkingLevels = [...THINKING_LEVELS];
    this.title = null;
    this.titleAnnounced = false;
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
    this.turnStopReason = null;
    this.compactionSeq = 0;
    this.activeCompactionId = null;
    this.userSeq = 0;
    this.clientRequests = new Set();
    this.pendingUserActions = 0;
    this.toolPartialText = new Map();
    this.shownPlans = new Set();
    this.closed = false;
  }

  async start() {
    const args = [];
    if (this.noSession) args.push('--no-session');
    else if (this.forkSessionId) args.push('--fork', this.forkSessionId);
    else if (this.requestedId) args.push('--session', this.requestedId);
    if (this.systemPrompt?.mode === 'append') args.push('--append-system-prompt', this.systemPrompt.text);
    else if (this.systemPrompt?.mode === 'override') args.push('--system-prompt', this.systemPrompt.text);
    if (!this.noSession && this.env?.PI_ACP_SESSION_DIR) args.push('--session-dir', this.env.PI_ACP_SESSION_DIR);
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
    if (!this.id && this.noSession) this.id = 'pi-preview';
    if (!this.id) throw new PiRpcError('Pi did not return a session id', {code: 'pi_protocol_error'});
    try { this.models = await this.rpc.getAvailableModels(); } catch { this.models = this.state?.model ? [this.state.model] : []; }
    try { this.commands = await this.rpc.getCommands(); } catch { this.commands = []; }
    await this.#refreshThinkingLevels();
    if (typeof this.state?.sessionName === 'string' && this.state.sessionName) this.title = this.state.sessionName;
    return this;
  }

  async emitCommands() {
    if (this.closed) return;
    await this.#notify({sessionUpdate: 'available_commands_update', availableCommands: availableCommands(this.commands)});
  }

  async emitTitle() {
    if (this.closed) return;
    await this.#announceTitle(this.title);
  }

  async emitV2State() {
    if (this.protocol !== 'v2' || this.closed) return;
    await this.#notify({sessionUpdate: 'state_update', state: this.active ? 'running' : 'idle'});
  }

  async #announceTitle(title) {
    if (typeof title !== 'string' || !title) return;
    if (this.title === title && this.titleAnnounced) return;
    this.title = title;
    this.titleAnnounced = true;
    await this.#notify({sessionUpdate: 'session_info_update', title});
  }

  async #refreshThinkingLevels() {
    let levels = null;
    try {
      if (typeof this.rpc?.getAvailableThinkingLevels === 'function') {
        const value = await this.rpc.getAvailableThinkingLevels();
        if (Array.isArray(value)) levels = value.filter(level => typeof level === 'string' && level);
      }
    } catch {}
    const base = levels && levels.length ? [...new Set(levels)] : [...THINKING_LEVELS];
    const current = this.state?.thinkingLevel;
    if (typeof current === 'string' && current && !base.includes(current)) base.push(current);
    this.thinkingLevels = base;
  }

  #notify(update) {
    if (this.closed) return Promise.resolve();
    const outgoing = this.protocol === 'v2' ? toV2Update(update) : update;
    this.emitChain = this.emitChain.then(() => this.client.notify('session/update', {sessionId: this.id, update: outgoing})).catch(() => {});
    return this.emitChain;
  }

  async #emitPlanOperation(operation) {
    if (this.protocol !== 'v2' || !operation || !this.id || this.closed) return;
    const planId = operation.sessionUpdate === 'plan_removed' ? operation.planId : operation.plan?.planId;
    if (!planId) return;
    if (operation.sessionUpdate === 'plan_removed') {
      if (!this.shownPlans.has(planId)) return;
      this.shownPlans.delete(planId);
    } else this.shownPlans.add(planId);
    await this.#notify(operation);
  }

  /** Re-publish the current plan state from Pi's session entries after resume/fork. */
  async emitPlanState() {
    if (this.protocol !== 'v2' || !this.id || this.closed || typeof this.rpc?.getEntries !== 'function') return;
    let entries;
    try { entries = await this.rpc.getEntries(); } catch { return; }
    for (const operation of planOperationsFromEntries(entries)) await this.#emitPlanOperation(operation);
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
        this.toolPartialText.set(String(event.toolCallId), '');
        await this.#notify(toolCall(event, this.cwd));
        break;
      case 'tool_execution_update':
        if (this.protocol === 'v2') await this.#toolUpdateV2(event);
        else await this.#notify(toolUpdate(event, this.cwd));
        break;
      case 'tool_execution_end':
        this.toolPartialText.delete(String(event.toolCallId));
        await this.#notify(toolUpdate(event, this.cwd));
        await this.#emitPlanOperation(planOperationForToolResult(event));
        break;
      case 'entry_appended':
        await this.#emitPlanOperation(planOperationForEntry(event.entry));
        break;
      case 'session_info_changed':
        if (typeof event.name === 'string') await this.#announceTitle(event.name);
        break;
      case 'thinking_level_changed':
        if (typeof event.level === 'string' && event.level && this.state?.thinkingLevel !== event.level) {
          this.state = {...this.state, thinkingLevel: event.level};
          if (!this.thinkingLevels.includes(event.level)) this.thinkingLevels = [...this.thinkingLevels, event.level];
          await this.#notify({sessionUpdate: 'config_option_update', configOptions: this.configOptions()});
        }
        break;
      case 'compaction_start':
        await this.#compactionStart();
        break;
      case 'compaction_end':
        await this.#compactionEnd(event);
        break;
      case 'message_end':
        if (event.message?.role === 'assistant' && event.message.stopReason === 'error') this.turnError = event.message.errorMessage || 'Pi model request failed';
        if (event.message?.role === 'assistant' && typeof event.message.stopReason === 'string') this.turnStopReason = event.message.stopReason;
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
      if (method === 'notify') {
        if (this.#noticesSupported() && typeof event.message === 'string' && event.message) {
          const severity = ['info', 'warning', 'error'].includes(event.notifyType) ? event.notifyType : 'info';
          await this.#notify({sessionUpdate: 'notice', severity, title: event.message, description: ''});
        }
        return;
      }
      if (method === 'confirm') {
        return await this.#withUserAction(async () => {
          const title = event.title || 'Pi extension confirmation';
          const response = await this.#requestPermission({
            title,
            toolCall: {toolCallId: `pi-extension-${id}`, title, status: 'pending'},
            options: [
              {optionId: 'yes', name: 'Allow', kind: 'allow_once'},
              {optionId: 'no', name: 'Reject', kind: 'reject_once'},
            ],
          });
          const confirmed = response?.outcome?.outcome === 'selected' && response.outcome.optionId === 'yes';
          await this.rpc.send({type: 'extension_ui_response', id, confirmed});
        });
      }
      if (method === 'select' && Array.isArray(event.options)) {
        return await this.#withUserAction(async () => {
          const options = event.options.map((name, index) => ({optionId: String(index), name: String(name), kind: 'allow_once'}));
          const title = event.title || 'Pi extension selection';
          const response = await this.#requestPermission({
            title,
            toolCall: {toolCallId: `pi-extension-${id}`, title, status: 'pending'},
            options,
          });
          const selected = response?.outcome?.outcome === 'selected' ? options[Number(response.outcome.optionId)] : null;
          await this.rpc.send({type: 'extension_ui_response', id, ...(selected ? {value: selected.name} : {cancelled: true})});
        });
      }
      if (method === 'input' || method === 'editor') {
        if (!this.#elicitationSupported()) {
          await this.rpc.send({type: 'extension_ui_response', id, cancelled: true});
          return;
        }
        return await this.#withUserAction(async () => {
          const value = await this.#askText(event, method);
          await this.rpc.send({type: 'extension_ui_response', id, ...(value === undefined ? {cancelled: true} : {value})});
        });
      }
      // Only dialog methods expect a response. Fire-and-forget extension UI
      // (setStatus, setWidget, set_editor_text, ...) has no ACP equivalent and
      // must not be answered.
      if (DIALOG_METHODS.has(method)) await this.rpc.send({type: 'extension_ui_response', id, cancelled: true});
    } catch { try { await this.rpc.send({type: 'extension_ui_response', id, cancelled: true}); } catch {} }
  }

  async #withUserAction(work) {
    this.pendingUserActions++;
    if (this.protocol === 'v2' && this.pendingUserActions === 1 && this.active) {
      await this.#notify({sessionUpdate: 'state_update', state: 'requires_action'});
    }
    try { return await work(); }
    finally {
      this.pendingUserActions = Math.max(0, this.pendingUserActions - 1);
      if (this.protocol === 'v2' && this.pendingUserActions === 0 && this.active) {
        await this.#notify({sessionUpdate: 'state_update', state: 'running'});
      }
    }
  }

  async #toolUpdateV2(event) {
    const id = String(event.toolCallId);
    const content = toolContent(event.partialResult);
    if (!content.length || !content.every(block => block.content?.type === 'text')) {
      await this.#notify(toolUpdate(event, this.cwd));
      return;
    }
    const text = content.map(block => block.content?.type === 'text' ? block.content.text : '').join('');
    const previous = this.toolPartialText.get(id) ?? '';
    if (text && text.startsWith(previous)) {
      this.toolPartialText.set(id, text);
      const delta = text.slice(previous.length);
      if (delta) {
        await this.#notify({sessionUpdate: 'tool_call_content_chunk', toolCallId: id, content: {type: 'content', content: {type: 'text', text: delta}}});
        return;
      }
    }
    if (text) this.toolPartialText.set(id, text);
    await this.#notify(toolUpdate(event, this.cwd));
  }

  #requestOptions(controller) {
    return this.protocol === 'v2' ? {cancellationSignal: controller.signal, stopWaitingOnCancel: true} : undefined;
  }

  async #requestPermission({title, toolCall, options}) {
    const controller = new AbortController();
    this.clientRequests.add(controller);
    try {
      const params = this.protocol === 'v2'
        ? {sessionId: this.id, title, subject: {type: 'tool_call', toolCall}, options}
        : {sessionId: this.id, toolCall, options};
      return await this.client.request('session/request_permission', params, this.#requestOptions(controller));
    } finally { this.clientRequests.delete(controller); }
  }

  #cancelClientRequests() {
    for (const controller of this.clientRequests) controller.abort();
    this.clientRequests.clear();
  }

  #elicitationSupported() { return !!this.clientCapabilities?.elicitation?.form; }
  #compactionSupported() { return this.protocol === 'v2' || !!this.clientCapabilities?.session?.compaction; }
  #noticesSupported() { return this.protocol === 'v2' || !!this.clientCapabilities?.session?.notices; }

  async #askText(event, method) {
    if (!this.#elicitationSupported()) return undefined;
    const title = typeof event.title === 'string' && event.title.trim() ? event.title.trim() : method === 'editor' ? 'Edit text' : 'Input';
    const property = {type: 'string', title};
    if (method === 'input' && typeof event.placeholder === 'string' && event.placeholder) property.description = event.placeholder;
    if (method === 'editor' && typeof event.prefill === 'string' && event.prefill) property.default = event.prefill;
    const controller = new AbortController();
    this.clientRequests.add(controller);
    let response;
    try {
      response = await this.client.request(methods.client.elicitation.create, {
        sessionId: this.id,
        mode: 'form',
        message: title,
        requestedSchema: {type: 'object', properties: {value: property}, required: ['value']},
      }, this.#requestOptions(controller));
    } catch { return undefined; } finally { this.clientRequests.delete(controller); }
    if (response?.action !== 'accept') return undefined;
    return typeof response.content?.value === 'string' ? response.content.value : '';
  }

  async #compactionStart() {
    if (!this.#compactionSupported()) return;
    this.activeCompactionId = `pi-compaction-${++this.compactionSeq}`;
    await this.#notify({sessionUpdate: 'compaction_update', compactionId: this.activeCompactionId, status: 'in_progress'});
  }

  async #compactionEnd(event) {
    if (!this.#compactionSupported()) return;
    const compactionId = this.activeCompactionId || `pi-compaction-${++this.compactionSeq}`;
    this.activeCompactionId = null;
    const update = {sessionUpdate: 'compaction_update', compactionId};
    if (event?.aborted === true) update.status = 'cancelled';
    else if (event?.errorMessage) { update.status = 'failed'; update.error = String(event.errorMessage); }
    else if (!event?.result) { update.status = 'failed'; update.error = 'Pi compaction ended without a result'; }
    else {
      update.status = 'completed';
      if (typeof event.result.summary === 'string' && event.result.summary) update.summary = [{type: 'text', text: event.result.summary}];
    }
    await this.#notify(update);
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
    const errorMessage = !aborted && this.turnError ? this.turnError : null;
    const stopReason = aborted || this.turnStopReason === 'aborted' ? 'cancelled'
      : this.turnStopReason === 'length' ? 'max_tokens'
      : errorMessage ? 'error' : 'end_turn';
    this.turnStopReason = null;
    if (this.protocol === 'v2') {
      this.turnError = null;
      const state = {sessionUpdate: 'state_update', state: 'idle', stopReason};
      if (errorMessage) state.error = {code: -32603, message: errorMessage};
      await this.#notify(state);
      await this.emitChain;
      current?.resolve({stopReason, ...(meta ? {_meta: meta} : {})});
      return;
    }
    if (errorMessage) {
      this.turnError = null;
      current?.reject(new PiRpcError(errorMessage, {code: 'pi_model_error'}));
      return;
    }
    this.turnError = null;
    current?.resolve({stopReason, ...(meta ? {_meta: meta} : {})});
  }

  #exit(error) {
    if (!this.current) return;
    const current = this.current;
    this.current = null; this.active = false; this.turnId = null;
    if (this.protocol === 'v2') {
      this.turnError = null; this.turnStopReason = null;
      const message = String(error?.message || error || 'Pi process exited');
      void this.#notify({sessionUpdate: 'state_update', state: 'idle', stopReason: 'error', error: {code: -32603, message}});
      current.resolve({stopReason: 'error'});
      return;
    }
    current.reject(error);
  }

  async #startTurn(blocks) {
    if (this.closed) throw new PiRpcError('Session is closed', {code: 'session_closed'});
    if (this.active) throw new PiRpcError('A Pi turn is already running; use steering or wait for completion', {code: 'session_busy'});
    const payload = promptPayload(blocks);
    this.active = true;
    this.turnSeq++;
    this.turnId = `pi-turn-${this.turnSeq}`;
    this.messageSeq = 0;
    this.messageId = null;
    this.turnStopReason = null;
    this.turnError = null;
    const userMessageId = `pi-user-${this.turnSeq}`;
    const current = deferred();
    this.current = current;
    if (this.protocol === 'v2') {
      await this.#notify({sessionUpdate: 'user_message', messageId: userMessageId, content: blocks});
      await this.#notify({sessionUpdate: 'state_update', state: 'running'});
    }
    try {
      try { this.turnStartStats = await this.rpc.getSessionStats(); } catch { this.turnStartStats = null; }
      const result = await this.rpc.prompt(payload.message || '[Image]', {images: payload.images});
      if (result?.disposition === 'handled') {
        this.active = false; this.current = null; this.turnId = null; this.turnStartStats = null; this.turnError = null; this.turnStopReason = null;
        if (this.protocol === 'v2') { await this.#notify({sessionUpdate: 'state_update', state: 'idle', stopReason: 'end_turn'}); await this.emitChain; }
        return {messageId: userMessageId, completion: Promise.resolve({stopReason: 'end_turn'})};
      }
      return {messageId: userMessageId, completion: current.promise};
    } catch (error) {
      if (this.current === current) { this.current = null; this.active = false; this.turnId = null; this.turnStartStats = null; }
      if (this.protocol === 'v2') {
        await this.#notify({sessionUpdate: 'state_update', state: 'idle', stopReason: 'error', error: {code: -32603, message: String(error?.message || error)}});
        await this.emitChain;
      }
      throw error;
    }
  }

  async acceptPrompt(blocks) { return await this.#startTurn(blocks); }

  async prompt(blocks) {
    const {completion} = await this.#startTurn(blocks);
    return await completion;
  }

  async steer(blocks) {
    if (!this.active) return {outcome: 'promptRequired'};
    const payload = promptPayload(blocks);
    await this.rpc.steer(payload.message || '[Image]', {images: payload.images});
    return {outcome: 'injected'};
  }

  async cancel() {
    if (this.protocol === 'v2') this.#cancelClientRequests();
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
        options: this.thinkingLevels.map(level => ({value: level, name: level}))},
    ];
  }

  async setConfig(configId, value, {notify = true} = {}) {
    if (configId === 'model') {
      const found = this.models.find(model => modelValue(model) === value);
      if (!found) throw new PiRpcError(`Unknown Pi model: ${value}`, {code: 'bad_config'});
      await this.rpc.setModel(found.provider, found.id);
      this.state.model = found;
      try { const state = await this.rpc.getState(); if (state) this.state = {...this.state, ...state, model: state.model || found}; } catch {}
      await this.#refreshThinkingLevels();
    } else if (configId === 'thought_level') {
      const level = String(value);
      if (!this.thinkingLevels.includes(level)) throw new PiRpcError(`Unknown Pi thinking level: ${level}`, {code: 'bad_config'});
      await this.rpc.setThinkingLevel(level);
      this.state.thinkingLevel = level;
    } else throw new PiRpcError(`Unknown config option: ${configId}`, {code: 'bad_config'});
    const options = this.configOptions();
    if (notify) await this.#notify({sessionUpdate: 'config_option_update', configOptions: options});
    return options;
  }

  async setTitle(title) {
    if (this.closed) throw new PiRpcError('Session is closed', {code: 'session_closed'});
    if (typeof title !== 'string' || !title.trim()) throw new PiRpcError('Title must be a non-empty string', {code: 'bad_title'});
    if (typeof this.rpc?.setSessionName !== 'function') throw new PiRpcError('Pi does not support session titles', {code: 'title_unsupported'});
    const normalized = title.trim();
    await this.rpc.setSessionName(normalized);
    this.state = {...this.state, sessionName: normalized};
    await this.#announceTitle(normalized);
    return normalized;
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    if (this.protocol === 'v2') this.#cancelClientRequests();
    if (this.current) {
      const current = this.current;
      this.current = null; this.active = false;
      current.reject(new PiRpcError('Session closed', {code: 'session_closed'}));
    }
    await this.rpc?.close();
  }
}
