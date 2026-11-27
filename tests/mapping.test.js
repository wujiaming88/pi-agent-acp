import test from 'node:test';
import assert from 'node:assert/strict';
import {messageIdOf, promptPayload, toolKind, toolTitle, toolContent, toolLocations, toolCall, toolUpdate, usageUpdate, turnTokenCount, availableCommands} from '../src/mapping.js';

test('prompt payload preserves text/images/resource links and rejects unsupported blocks', () => {
  assert.deepEqual(promptPayload([
    {type: 'text', text: 'hello'},
    {type: 'image', data: 'AAAA', mimeType: 'image/png'},
    {type: 'resource_link', uri: 'file:///tmp/a.ts', name: 'a.ts'},
    {type: 'resource', resource: {uri: 'file:///tmp/b.txt', text: 'body'}},
  ]), {
    message: 'hello\n\n[Referenced file: a.ts]\nfile:///tmp/a.ts\n\n[Embedded resource: file:///tmp/b.txt]\nbody',
    images: [{type: 'image', data: 'AAAA', mimeType: 'image/png'}],
  });
  for (const value of [[], [null], [{type: 'audio'}], [{type: 'text', text: 1}], [{type: 'image', data: '', mimeType: 'image/png'}],
    [{type: 'resource_link'}], [{type: 'resource', resource: {uri: 'x'}}], [{type: 'resource', resource: {uri: 'x', text: 'a', blob: 'b'}}]]) {
    assert.throws(() => promptPayload(value));
  }
});

test('tool mapping chooses stable kinds/titles/locations/content and JSON fallback', () => {
  assert.equal(toolKind('bash'), 'execute'); assert.equal(toolKind('mcp.read'), 'read'); assert.equal(toolKind('other'), 'other');
  assert.equal(toolTitle({toolName: 'bash', args: {command: 'echo hi'}}), 'bash: echo hi');
  assert.equal(toolTitle({toolName: 'read', args: {path: 'a.txt'}}), 'read: a.txt');
  assert.equal(toolTitle({toolName: 'read'}), 'read');
  assert.deepEqual(toolLocations({args: {path: 'a.txt'}}, '/tmp'), [{path: '/tmp/a.txt'}]);
  assert.deepEqual(toolLocations({args: {path: '/abs/a.txt'}}, '/tmp'), [{path: '/abs/a.txt'}]);
  assert.equal(toolLocations({args: {}}, '/tmp'), undefined);
  assert.deepEqual(toolContent({content: [{type: 'text', text: 'ok'}]}), [{type: 'content', content: {type: 'text', text: 'ok'}}]);
  assert.deepEqual(toolContent({content: [{type: 'image', data: 'AA', mimeType: 'image/png'}]}), [{type: 'content', content: {type: 'image', data: 'AA', mimeType: 'image/png'}}]);
  assert.match(toolContent({value: 1})[0].content.text, /"value": 1/);
  assert.deepEqual(toolContent(null), []);
});

test('tool start/update and usage/command projections preserve facts', () => {
  const start = toolCall({toolCallId: 't', toolName: 'edit', args: {path: 'a.ts'}}, '/w');
  assert.equal(start.sessionUpdate, 'tool_call'); assert.equal(start.status, 'in_progress'); assert.equal(start.kind, 'edit');
  assert.deepEqual(start.locations, [{path: '/w/a.ts'}]);
  assert.equal(toolUpdate({type: 'tool_execution_update', toolCallId: 't', partialResult: 'part'}, '/w').status, 'in_progress');
  assert.equal(toolUpdate({toolCallId: 't', isError: true, result: 'bad'}, '/w').status, 'failed');
  assert.equal(toolUpdate({toolCallId: 't', result: 'ok'}, '/w').status, 'completed');
  assert.deepEqual(usageUpdate({contextUsage: {tokens: 1, contextWindow: 10}}), {sessionUpdate: 'usage_update', used: 1, size: 10});
  assert.equal(usageUpdate({}), null); assert.equal(usageUpdate({contextUsage: {tokens: 1, contextWindow: 0}}), null);
  assert.deepEqual(availableCommands([{name: 'a', description: 'b'}, null, {name: ''}]), [{name: 'a', description: 'b'}]);
  assert.equal(messageIdOf({id: 'x'}, 'f'), 'x'); assert.equal(messageIdOf({}, 'f'), 'f');
});

test('turn token deltas are per-turn and shaped for ACP quota metadata', () => {
  assert.deepEqual(turnTokenCount({tokens: {input: 10, output: 5, cacheRead: 20, cacheWrite: 2, total: 37}},
    {tokens: {input: 15, output: 9, cacheRead: 25, cacheWrite: 4, total: 53}}),
  {input_tokens: 5, output_tokens: 4, cached_read_input_tokens: 5, cache_creation_input_tokens: 2, total_tokens: 16});
  assert.equal(turnTokenCount(null, {tokens: {input: 1, output: 2}}).total_tokens, 3);
  assert.equal(turnTokenCount({}, {tokens: {input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 10}}).total_tokens, 10);
  assert.equal(turnTokenCount({}, {tokens: {input: 1, output: 1}}).total_tokens, 2);
  assert.equal(turnTokenCount({}, null), null);
});
