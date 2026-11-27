import {PiRpcError} from './pi-rpc.js';

const TOOL_KINDS = new Map([
  ['read', 'read'], ['write', 'edit'], ['edit', 'edit'], ['bash', 'execute'],
  ['grep', 'search'], ['find', 'search'], ['ls', 'search'], ['web_search', 'fetch'], ['fetch', 'fetch'],
]);

export function messageIdOf(message, fallback) {
  const id = message?.id ?? message?.messageId;
  return typeof id === 'string' && id ? id : fallback;
}

export function promptPayload(blocks) {
  if (!Array.isArray(blocks) || blocks.length === 0) throw new PiRpcError('Prompt must contain at least one content block', {code: 'bad_prompt'});
  const text = [];
  const images = [];
  for (const block of blocks) {
    if (!block || typeof block !== 'object') throw new PiRpcError('Invalid prompt content block', {code: 'bad_prompt'});
    if (block.type === 'text') {
      if (typeof block.text !== 'string') throw new PiRpcError('Text block requires a string', {code: 'bad_prompt'});
      text.push(block.text);
    } else if (block.type === 'image') {
      if (typeof block.data !== 'string' || !block.data || typeof block.mimeType !== 'string' || !block.mimeType) {
        throw new PiRpcError('Image block requires base64 data and mimeType', {code: 'unsupported_content'});
      }
      images.push({type: 'image', data: block.data, mimeType: block.mimeType});
    } else if (block.type === 'resource_link') {
      if (typeof block.uri !== 'string' || !block.uri) throw new PiRpcError('Resource link requires a URI', {code: 'bad_prompt'});
      text.push(`\n[Referenced file: ${block.name || block.uri}]\n${block.uri}`);
    } else if (block.type === 'resource') {
      const resource = block.resource;
      if (!resource || typeof resource !== 'object' || typeof resource.uri !== 'string') {
        throw new PiRpcError('Embedded resource requires a URI', {code: 'unsupported_content'});
      }
      if (Object.hasOwn(resource, 'text')) {
        if (typeof resource.text !== 'string' || Object.hasOwn(resource, 'blob')) {
          throw new PiRpcError('Embedded resource has an invalid shape', {code: 'unsupported_content'});
        }
        text.push(`\n[Embedded resource: ${resource.uri}]\n${resource.text}`);
      } else throw new PiRpcError('Pi does not accept embedded binary resources; use an image or a path reference', {code: 'unsupported_content'});
    } else {
      throw new PiRpcError(`Unsupported prompt content: ${block.type}`, {code: 'unsupported_content'});
    }
  }
  return {message: text.join('\n').trim(), images};
}

export function toolKind(name) { return TOOL_KINDS.get(String(name || '').split('.').pop()) || 'other'; }

export function toolTitle(event) {
  const args = event?.args && typeof event.args === 'object' ? event.args : {};
  const pick = value => typeof value === 'string' && value.trim() ? value.trim() : '';
  const raw = pick(args.command) || pick(args.path) || pick(args.file_path) || pick(args.pattern) || pick(args.query)
    || pick(args.url) || pick(args.description);
  const name = pick(event?.toolName) || 'tool';
  return raw ? `${name}: ${raw.split('\n')[0].slice(0, 160)}` : name;
}

export function toolContent(result) {
  const blocks = Array.isArray(result?.content) ? result.content : [];
  const content = [];
  for (const block of blocks) {
    if (block?.type === 'text' && typeof block.text === 'string') content.push({type: 'content', content: {type: 'text', text: block.text}});
    else if (block?.type === 'image' && typeof block.data === 'string' && typeof block.mimeType === 'string') {
      content.push({type: 'content', content: {type: 'image', data: block.data, mimeType: block.mimeType}});
    }
  }
  if (!content.length && result != null) {
    let value = result;
    try { value = typeof result === 'string' ? result : JSON.stringify(result, null, 2); } catch {}
    if (typeof value === 'string' && value) content.push({type: 'content', content: {type: 'text', text: value}});
  }
  return content;
}

export function toolLocations(event, cwd) {
  const args = event?.args && typeof event.args === 'object' ? event.args : {};
  const raw = args.path ?? args.file_path ?? args.filePath;
  if (typeof raw !== 'string' || !raw) return undefined;
  const absolute = raw.startsWith('/') ? raw : `${String(cwd).replace(/\/$/, '')}/${raw.replace(/^\.\//, '')}`;
  return [{path: absolute}];
}

export function toolCall(event, cwd) {
  return {sessionUpdate: 'tool_call', toolCallId: String(event.toolCallId), title: toolTitle(event),
    name: event.toolName || undefined, kind: toolKind(event.toolName), status: 'in_progress',
    rawInput: event.args, ...(toolLocations(event, cwd) ? {locations: toolLocations(event, cwd)} : {})};
}

export function toolUpdate(event, cwd) {
  const base = {sessionUpdate: 'tool_call_update', toolCallId: String(event.toolCallId)};
  if (event.type === 'tool_execution_update') return {...base, status: 'in_progress', rawOutput: event.partialResult ?? null,
    content: toolContent(event.partialResult)};
  return {...base, status: event.isError ? 'failed' : 'completed', rawOutput: event.result ?? null,
    content: toolContent(event.result), ...(toolLocations(event, cwd) ? {locations: toolLocations(event, cwd)} : {})};
}

export function usageUpdate(stats) {
  const used = stats?.contextUsage?.tokens;
  const size = stats?.contextUsage?.contextWindow;
  if (!Number.isSafeInteger(used) || used < 0 || !Number.isSafeInteger(size) || size <= 0) return null;
  return {sessionUpdate: 'usage_update', used, size};
}

export function availableCommands(commands) {
  return (Array.isArray(commands) ? commands : []).filter(command => command && typeof command.name === 'string' && command.name)
    .map(command => ({name: command.name, description: typeof command.description === 'string' ? command.description : ''}));
}

function tokenField(stats, name) {
  const value = stats?.tokens?.[name];
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** Difference between two Pi session stats snapshots, shaped for ACP _meta.quota. */
export function turnTokenCount(before, after) {
  if (!after) return null;
  const names = ['input', 'output', 'cacheRead', 'cacheWrite', 'total'];
  const values = {};
  for (const name of names) {
    const end = tokenField(after, name), start = tokenField(before, name) ?? 0;
    if (end === null) continue;
    values[name] = Math.max(0, end - start);
  }
  if (!Object.keys(values).length) return null;
  if (values.total === 0) return null;
  if (values.total == null) values.total = (values.input || 0) + (values.output || 0) + (values.cacheRead || 0) + (values.cacheWrite || 0);
  return {
    input_tokens: values.input ?? 0,
    output_tokens: values.output ?? 0,
    cached_read_input_tokens: values.cacheRead ?? 0,
    cache_creation_input_tokens: values.cacheWrite ?? 0,
    total_tokens: values.total ?? 0,
  };
}
