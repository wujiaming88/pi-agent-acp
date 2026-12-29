/** ACP v2 preview helpers. The adapter keeps its internal session state in v1 shapes. */

export function configOptionsV2(options) {
  return (Array.isArray(options) ? options : []).map(option => {
    if (!option || typeof option !== 'object') return option;
    const {id, configId, ...rest} = option;
    return {...rest, configId: configId ?? id};
  });
}

export function availableCommandsV2(commands) {
  return (Array.isArray(commands) ? commands : []).filter(command => command && typeof command.name === 'string' && command.name)
    .map(command => ({...command, type: typeof command.type === 'string' && command.type ? command.type : 'command', description: typeof command.description === 'string' ? command.description : ''}));
}

export function toV2Update(update) {
  if (!update || typeof update !== 'object') return update;
  if (update.sessionUpdate === 'tool_call') return {...update, sessionUpdate: 'tool_call_update'};
  if (update.sessionUpdate === 'config_option_update') return {...update, configOptions: configOptionsV2(update.configOptions)};
  if (update.sessionUpdate === 'available_commands_update') return {...update, availableCommands: availableCommandsV2(update.availableCommands)};
  return update;
}
