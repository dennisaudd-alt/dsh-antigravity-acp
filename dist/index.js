import { AntigravityAcpAdapter } from './adapter.js';
import { Config, resolveConfig } from './config.js';
export const name = 'llm-antigravity-acp';
export const inject = ['llm', 'subprocess'];
export { Config, AntigravityAcpAdapter };
export function apply(ctx, config) {
    const resolved = resolveConfig(config);
    // Attachments and the filesystem are optional DSH services, read per request.
    const services = ctx;
    const imageHost = {
        resolveAttachments: () => services.get('attachments'),
        mapHostPath: (hostPath) => services.get('fs')?.processPathFromHostPath?.(hostPath),
    };
    const adapter = new AntigravityAcpAdapter(resolved, ctx.subprocess, (message) => ctx.logger.warn(message), imageHost);
    ctx.llm.registerAdapter([resolved.provider], adapter);
    ctx.effect(() => () => adapter.dispose());
}
