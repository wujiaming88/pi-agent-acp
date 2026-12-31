import {spawn as nodeSpawn} from 'node:child_process';
import {EventEmitter} from 'node:events';
import {StringDecoder} from 'node:string_decoder';

export class PiRpcError extends Error {
  constructor(message, {code = 'pi_rpc_error', command = '', data = null, cause = null} = {}) {
    super(message, cause ? {cause} : undefined);
    this.name = 'PiRpcError';
    this.code = code;
    this.command = command;
    this.data = data;
  }
}

/** Strict JSONL RPC client for `pi --mode rpc`. */
export class PiRpcClient extends EventEmitter {
  constructor({bin = process.env.PI_ACP_PI_BIN || 'pi', args = [], cwd = process.cwd(), env = process.env,
    spawn = nodeSpawn, requestTimeoutMs = 30000} = {}) {
    super();
    this.bin = bin;
    this.args = args;
    this.cwd = cwd;
    this.env = {...env, NO_COLOR: '1'};
    this.spawn = spawn;
    this.requestTimeoutMs = requestTimeoutMs;
    this.child = null;
    this.closed = false;
    this.exited = false;
    this.nextId = 1;
    this.pending = new Map();
    this.decoder = new StringDecoder('utf8');
    this.buffer = '';
    this.stderr = '';
    this.prelude = [];
    // `error` is a special EventEmitter event; a missing child must reject
    // requests, not crash the adapter with an unhandled error.
    this.on('error', () => {});
    this.exitPromise = Promise.resolve();
  }

  async start() {
    if (this.child) throw new PiRpcError('Pi RPC already started', {code: 'already_started'});
    const child = this.spawn(this.bin, ['--mode', 'rpc', ...this.args], {
      cwd: this.cwd, env: this.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true,
    });
    this.child = child;
    this.exitPromise = new Promise(resolve => {
      child.once('exit', (code, signal) => {
        this.exited = true;
        const error = new PiRpcError(`Pi RPC exited (code=${code}, signal=${signal})`, {
          code: 'pi_rpc_exit', data: {code, signal, stderr: this.stderr.slice(-2000)},
        });
        for (const entry of this.pending.values()) { clearTimeout(entry.timer); entry.reject(error); }
        this.pending.clear();
        this.emit('exit', error);
        resolve();
      });
    });
    child.once('error', error => {
      this.exited = true;
      this.emit('error', new PiRpcError(`Could not start Pi: ${error.message}`, {code: 'pi_spawn_failed', cause: error}));
    });
    child.stdout.on('data', chunk => this.#consume(chunk));
    child.stderr.on('data', chunk => { this.stderr = (this.stderr + chunk.toString('utf8')).slice(-8192); });
    return this;
  }

  #consume(chunk) {
    this.buffer += this.decoder.write(chunk);
    let newline;
    while ((newline = this.buffer.indexOf('\n')) >= 0) {
      let line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (!line.trim()) continue;
      let record;
      try { record = JSON.parse(line); }
      catch {
        // Pi may print startup context/skill/extension lines before RPC starts.
        this.prelude.push(line);
        if (this.prelude.length > 200) this.prelude.shift();
        continue;
      }
      this.#record(record);
    }
  }

  #record(record) {
    if (record?.type === 'response' && record.id != null) {
      const entry = this.pending.get(String(record.id));
      if (!entry) return;
      this.pending.delete(String(record.id));
      clearTimeout(entry.timer);
      if (record.success === true) entry.resolve(record.data ?? null);
      else entry.reject(new PiRpcError(record.error || `Pi command failed: ${record.command}`, {
        code: 'pi_command_failed', command: record.command || '', data: record.data ?? null,
      }));
      return;
    }
    this.emit('event', record);
  }

  async #write(record) {
    if (!this.child || this.closed || this.exited) throw new PiRpcError('Pi RPC is not running', {code: 'pi_rpc_closed'});
    const line = JSON.stringify(record) + '\n';
    if (!this.child.stdin.write(line)) {
      await new Promise((resolve, reject) => {
        const done = () => { this.child?.stdin.off('drain', done); this.child?.stdin.off('error', fail); resolve(); };
        const fail = error => { this.child?.stdin.off('drain', done); this.child?.stdin.off('error', fail); reject(error); };
        this.child.stdin.once('drain', done);
        this.child.stdin.once('error', fail);
      });
    }
    return record.id;
  }

  request(type, params = {}, {timeoutMs = this.requestTimeoutMs} = {}) {
    if (!this.child || this.exited) return Promise.reject(new PiRpcError('Pi RPC is not running', {code: 'pi_rpc_closed'}));
    const id = `pi-${this.nextId++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new PiRpcError(`Pi RPC command timed out: ${type}`, {code: 'pi_rpc_timeout', command: type}));
      }, Math.max(1, timeoutMs));
      timer.unref?.();
      this.pending.set(id, {resolve, reject, timer});
      this.#write({id, type, ...params}).catch(error => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id); clearTimeout(entry.timer); entry.reject(error);
      });
    });
  }

  async send(record) { return await this.#write(record); }

  async getState() { return await this.request('get_state'); }
  async getAvailableModels() { return (await this.request('get_available_models'))?.models || []; }
  async getAvailableThinkingLevels() { return (await this.request('get_available_thinking_levels'))?.levels || []; }
  async getCommands() { return (await this.request('get_commands'))?.commands || []; }
  async getEntries() { const data = await this.request('get_entries'); return Array.isArray(data?.entries) ? data.entries : []; }
  async getSessionStats() { return await this.request('get_session_stats'); }
  async setModel(provider, modelId) { return await this.request('set_model', {provider, modelId}); }
  async setThinkingLevel(level) { return await this.request('set_thinking_level', {level}); }
  async setSessionName(name) { return await this.request('set_session_name', {name}); }
  async prompt(message, {images = [], streamingBehavior} = {}) {
    return await this.request('prompt', {message, ...(images.length ? {images} : {}), ...(streamingBehavior ? {streamingBehavior} : {})});
  }
  async steer(message, {images = []} = {}) { return await this.request('steer', {message, ...(images.length ? {images} : {})}); }
  async followUp(message, {images = []} = {}) { return await this.request('follow_up', {message, ...(images.length ? {images} : {})}); }
  async abort() { return await this.request('abort', {}, {timeoutMs: 60000}); }
  async setSteeringMode(mode) { return await this.request('set_steering_mode', {mode}); }
  async setFollowUpMode(mode) { return await this.request('set_follow_up_mode', {mode}); }

  async close() {
    if (this.closed) return;
    this.closed = true;
    if (!this.child || this.exited) return;
    try { this.child.stdin.end(); } catch {}
    const graceful = await Promise.race([
      this.exitPromise.then(() => true),
      new Promise(resolve => { const timer = setTimeout(() => resolve(false), 3000); timer.unref?.(); }),
    ]);
    if (!graceful) {
      try { this.child.kill('SIGTERM'); } catch {}
      await Promise.race([this.exitPromise, new Promise(resolve => { const timer = setTimeout(resolve, 1000); timer.unref?.(); })]);
    }
  }
}
