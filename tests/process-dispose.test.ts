import { describe, expect, it, vi } from 'vitest';
import type { SubprocessHandle } from '@deepseek-ai/dsh-subprocess';
import { disposeProcess } from '../src/acp/process.js';

describe('disposeProcess', () => {
  it('escalates to terminate() without re-throwing TimeoutError when graceful wait expires', async () => {
    const terminate = vi.fn();
    const end = vi.fn();
    let calls = 0;
    const child = {
      stdin: { end },
      terminate,
      waitForExit: vi.fn(async () => {
        calls += 1;
        if (calls === 1) {
          throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
        }
        return true;
      }),
    } as unknown as SubprocessHandle;

    await expect(disposeProcess(child, 50)).resolves.toBeUndefined();
    expect(end).toHaveBeenCalledTimes(1);
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(child.waitForExit).toHaveBeenCalledTimes(2);
  });

  it('propagates errors if termination wait itself fails', async () => {
    const child = {
      stdin: { end: vi.fn() },
      terminate: vi.fn(),
      waitForExit: vi.fn(async () => {
        throw new Error('process stuck');
      }),
    } as unknown as SubprocessHandle;

    await expect(disposeProcess(child, 50)).rejects.toThrow('process stuck');
  });
});
