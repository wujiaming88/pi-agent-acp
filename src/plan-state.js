/** ACP v2 Plan Operations from Pi extension state. Pi core has no built-in plan
 * store; the official plan-mode extension appends `plan-mode` custom entries,
 * and the official todo extension returns todo snapshots in its `todo` tool
 * result. Both are structured state, so they map without parsing model prose. */

export const PLAN_MODE_PLAN_ID = 'pi-plan-mode';
export const TODO_PLAN_ID = 'pi-todo';

function itemEntries(items, textOf, doneOf) {
  if (!Array.isArray(items)) return null;
  return items
    .filter(item => item && typeof item === 'object' && typeof textOf(item) === 'string' && textOf(item).trim())
    .map(item => ({content: textOf(item).trim(), priority: 'medium', status: doneOf(item) ? 'completed' : 'pending'}));
}

function planOperation(planId, entries) {
  if (!entries || entries.length === 0) return {sessionUpdate: 'plan_removed', planId};
  return {sessionUpdate: 'plan_update', plan: {type: 'items', planId, entries}};
}

/** The plan operation a Pi `plan-mode` custom entry describes, or null for another entry. */
export function planOperationForEntry(entry) {
  if (entry?.type !== 'custom' || entry.customType !== 'plan-mode') return null;
  const data = entry.data;
  if (!data || typeof data !== 'object' || !Array.isArray(data.todos)) return null;
  const entries = itemEntries(data.todos, todo => todo.text, todo => todo.completed === true);
  return entries === null ? null : planOperation(PLAN_MODE_PLAN_ID, entries);
}

/** The plan operation a successful Pi `todo` tool result describes, or null for another tool/result. */
export function planOperationForToolResult(event) {
  if (event?.type !== 'tool_execution_end' || event.toolName !== 'todo' || event.isError === true) return null;
  const details = event.result?.details;
  if (!details || typeof details !== 'object' || !Array.isArray(details.todos)) return null;
  const entries = itemEntries(details.todos, todo => todo.text, todo => todo.done === true || todo.completed === true);
  return entries === null ? null : planOperation(TODO_PLAN_ID, entries);
}

/** Latest plan state from Pi session entries, for session/resume and fork. */
export function planOperationsFromEntries(entries) {
  let planMode = null, todo = null;
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (entry?.type === 'custom' && entry.customType === 'plan-mode') {
      const operation = planOperationForEntry(entry);
      if (operation) planMode = operation;
    } else if (entry?.type === 'message' && entry.message?.role === 'toolResult' && entry.message.toolName === 'todo') {
      const operation = planOperationForToolResult({type: 'tool_execution_end', toolName: 'todo', result: {details: entry.message.details}});
      if (operation) todo = operation;
    }
  }
  return [planMode, todo].filter(Boolean);
}
