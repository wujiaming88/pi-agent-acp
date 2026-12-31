import test from 'node:test';
import assert from 'node:assert/strict';
import {planOperationForEntry, planOperationForToolResult, planOperationsFromEntries, PLAN_MODE_PLAN_ID, TODO_PLAN_ID} from '../src/plan-state.js';

test('plan-mode custom entries map to ACP v2 items plans and removals', () => {
  const entry = {type: 'custom', customType: 'plan-mode', data: {todos: [
    {step: 1, text: ' Inspect code ', completed: false},
    {step: 2, text: 'Write tests', completed: true},
    {step: 3, text: '   ', completed: false},
    null,
  ]}};
  assert.deepEqual(planOperationForEntry(entry), {
    sessionUpdate: 'plan_update',
    plan: {type: 'items', planId: PLAN_MODE_PLAN_ID, entries: [
      {content: 'Inspect code', priority: 'medium', status: 'pending'},
      {content: 'Write tests', priority: 'medium', status: 'completed'},
    ]},
  });
  assert.deepEqual(planOperationForEntry({type: 'custom', customType: 'plan-mode', data: {todos: []}}),
    {sessionUpdate: 'plan_removed', planId: PLAN_MODE_PLAN_ID});
  assert.equal(planOperationForEntry({type: 'custom', customType: 'plan-mode', data: {todos: 'bad'}}), null);
  assert.equal(planOperationForEntry({type: 'custom', customType: 'other', data: {todos: []}}), null);
  assert.equal(planOperationForEntry({type: 'message'}), null);
});

test('todo tool results map to an ACP v2 items plan and removal', () => {
  const event = {type: 'tool_execution_end', toolName: 'todo', isError: false, result: {details: {todos: [
    {id: 1, text: 'First', done: false}, {id: 2, text: 'Second', done: true},
  ]}}};
  assert.deepEqual(planOperationForToolResult(event), {
    sessionUpdate: 'plan_update',
    plan: {type: 'items', planId: TODO_PLAN_ID, entries: [
      {content: 'First', priority: 'medium', status: 'pending'},
      {content: 'Second', priority: 'medium', status: 'completed'},
    ]},
  });
  assert.deepEqual(planOperationForToolResult({...event, result: {details: {todos: []}}}),
    {sessionUpdate: 'plan_removed', planId: TODO_PLAN_ID});
  assert.equal(planOperationForToolResult({...event, isError: true}), null);
  assert.equal(planOperationForToolResult({...event, toolName: 'other'}), null);
  assert.equal(planOperationForToolResult({...event, result: {details: {}}}), null);
  assert.equal(planOperationForToolResult({type: 'tool_execution_update', toolName: 'todo', result: event.result}), null);
});

test('session entries recover the latest plan-mode and todo snapshots', () => {
  const entries = [
    {type: 'custom', customType: 'plan-mode', data: {todos: [{text: 'Old', completed: false}]}},
    {type: 'custom', customType: 'plan-mode', data: {todos: [{text: 'New', completed: true}]}},
    {type: 'message', message: {role: 'toolResult', toolName: 'todo', details: {todos: [{text: 'Todo', done: false}]}}},
    {type: 'message', message: {role: 'assistant', content: []}},
  ];
  assert.deepEqual(planOperationsFromEntries(entries).map(operation => [operation.sessionUpdate, operation.plan?.planId || operation.planId]), [
    ['plan_update', PLAN_MODE_PLAN_ID], ['plan_update', TODO_PLAN_ID],
  ]);
  assert.deepEqual(planOperationsFromEntries(null), []);
});
