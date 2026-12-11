import type { Context } from '@deepseek-ai/cordis';
import { AntigravityAcpAdapter } from './adapter.js';
import { Config, resolveConfig } from './config.js';
import type { AttachmentStoreLike, ImageHost } from './images.js';
export const name = 'llm-antigravity-acp';
export const inject = ['llm', 'subprocess'];
export { Config, AntigravityAcpAdapter };
export function apply(ctx: Context, config: Config): void {
  const resolved = resolveConfig(config);
  // Attachments and the filesystem are optional DSH services, read per request.
  const services = ctx as unknown as { get(name: string): unknown };
  const imageHost: ImageHost = {
    resolveAttachments: () => services.get('attachments') as AttachmentStoreLike | undefined,
    mapHostPath: (hostPath) =>
      (
        services.get('fs') as
          | { processPathFromHostPath?(path: string): string | undefined }
          | undefined
      )?.processPathFromHostPath?.(hostPath),
  };
  const adapter = new AntigravityAcpAdapter(
    resolved,
    ctx.subprocess,
    (message) => ctx.logger.warn(message),
    imageHost,
  );
  ctx.llm.registerAdapter([resolved.provider], adapter);
  ctx.effect(() => () => adapter.dispose());
}
