import {RequestError} from '@agentclientprotocol/sdk';

const INVALID_PARAMS = new Set(['bad_cwd', 'bad_prompt', 'bad_config', 'bad_title', 'bad_cursor', 'unsupported_content', 'replay_unsupported', 'config_options_unsupported', 'mcp_unsupported', 'additional_directories_unsupported', 'system_prompt_unsupported']);

export function requestError(error, fallback = 'Pi ACP request failed') {
  if (error instanceof RequestError) return error;
  const code = error?.code === 'session_not_found' ? -32002 : INVALID_PARAMS.has(error?.code) ? -32602 : -32603;
  return new RequestError(code, String(error?.message || fallback), {code: error?.code || 'pi_acp_error'});
}

export function assertSessionRequest(params, {mcp = true, systemPrompt = false} = {}) {
  if (!params || typeof params !== 'object') throw new RequestError(-32602, 'Missing session parameters');
  if (typeof params.cwd !== 'string' || !params.cwd.startsWith('/')) throw new RequestError(-32602, 'Session cwd must be an absolute path');
  if (Array.isArray(params.additionalDirectories) && params.additionalDirectories.length) {
    throw new RequestError(-32602, 'Pi ACP does not support additionalDirectories', {code: 'additional_directories_unsupported'});
  }
  if (mcp && Array.isArray(params.mcpServers) && params.mcpServers.length) {
    throw new RequestError(-32602, 'Pi ACP does not forward ACP MCP servers; configure MCP in Pi', {code: 'mcp_unsupported'});
  }
  if (!systemPrompt && params.systemPrompt != null) throw new RequestError(-32602, 'Pi ACP does not accept an ACP systemPrompt', {code: 'system_prompt_unsupported'});
}

export function normalizeSystemPrompt(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) throw new RequestError(-32602, 'systemPrompt must be an object');
  if (value.mode !== 'append' && value.mode !== 'override') {
    throw new RequestError(-32602, `Unsupported systemPrompt mode: ${value.mode}`, {code: 'system_prompt_mode_unsupported'});
  }
  if (!Array.isArray(value.content) || value.content.length === 0) {
    throw new RequestError(-32602, 'systemPrompt content must be a non-empty array');
  }
  const text = value.content.map(block => {
    if (!block || block.type !== 'text' || typeof block.text !== 'string') {
      throw new RequestError(-32602, 'Pi ACP systemPrompt accepts only text blocks', {code: 'system_prompt_content_unsupported'});
    }
    return block.text;
  }).join('\n');
  if (!text) throw new RequestError(-32602, 'systemPrompt text must be non-empty');
  return {mode: value.mode, text};
}
