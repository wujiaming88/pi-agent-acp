export default function (pi) {
  pi.registerCommand('pi-acp-e2e', {
    description: 'Exercise ACP extension UI',
    handler: async (_args, ctx) => {
      const input = await ctx.ui.input('PI E2E input', 'placeholder');
      const editor = await ctx.ui.editor('PI E2E editor', 'prefill');
      ctx.ui.notify(`PI_E2E_UI:${input}:${editor}`, 'info');
    },
  });
  pi.registerCommand('pi-acp-compact', {
    description: 'Trigger Pi compaction for ACP E2E',
    handler: async (_args, ctx) => {
      ctx.compact({
        onComplete: () => ctx.ui.notify('PI_E2E_COMPACT_OK', 'info'),
        onError: error => ctx.ui.notify(`PI_E2E_COMPACT_FAILED:${error?.message || error}`, 'error'),
      });
    },
  });
}
