import type {
  NewSessionResponse,
  SessionConfigOption,
  SessionConfigSelectOption,
} from '@agentclientprotocol/sdk';
import type { Config } from './config.js';
export function selectValues(option: SessionConfigOption): SessionConfigSelectOption[] {
  if (option.type !== 'select') return [];
  return option.options.flatMap((entry) => ('options' in entry ? entry.options : [entry]));
}
export function modelOption(session: NewSessionResponse): SessionConfigOption | undefined {
  return (
    session.configOptions?.find((c) => c.category === 'model') ??
    session.configOptions?.find((c) => c.id === 'model')
  );
}
// The official server announces model IDs but no context capacity. DSH needs a
// positive contextWindow to plan compaction (including on model switches).
// Values mirror usage_update.size measured live with agy 1.5.29: Gemini 1048576 and
// Claude 1000000 (Antigravity serves Claude with a 1M window, not the usual 200K).
const FAMILY_WINDOWS: [RegExp, number][] = [
  [/gemini/i, 1048576],
  [/claude/i, 1000000],
  [/gpt-oss/i, 131072],
];
export function contextWindowFor(
  model: string,
  config: Pick<Config, 'contextWindow' | 'contextWindows'>,
): number {
  const explicit = config.contextWindows[model];
  if (explicit) return explicit;
  const family = FAMILY_WINDOWS.find(([pattern]) => pattern.test(model));
  return family ? family[1] : config.contextWindow;
}
/**
 * Input modalities DSH may attach for a model. The official server opts in to ACP
 * image prompts through `promptCapabilities.image`; GPT-OSS models are text-only.
 * `serverImages` is undefined until the server's capabilities have been seen.
 */
export function modelInputModalities(model: string, serverImages?: boolean): ('text' | 'image')[] {
  return serverImages === false || /gpt-oss/i.test(model) ? ['text'] : ['text', 'image'];
}
export function modelCatalog(session: NewSessionResponse): { id: string; name: string }[] {
  const option = modelOption(session);
  if (option) return selectValues(option).map((c) => ({ id: c.value, name: c.name }));
  return []; // Never rely on the deprecated/unstable models extension.
}

// DSH reasoning efforts mapped onto the server's "thought_level" select. The server
// has no "off", so it maps to the lowest level.
const EFFORT_TO_LEVEL: Record<string, string> = {
  off: 'low',
  low: 'low',
  medium: 'medium',
  high: 'high',
  max: 'xhigh',
};
// Older catalogs encode the tier in the ID (claude-sonnet-5-5-low); those already pin it.
const TIERED_MODEL_ID = /-(low|medium|high|xhigh)$/i;
/**
 * Server-side thinking level for a DSH reasoning effort, or undefined when nothing should
 * be sent: no effort, tier-suffixed model ID, no thought_level option, or an unsupported level.
 */
export function thoughtLevelFor(
  model: string,
  effort: string | undefined,
  session: NewSessionResponse,
): { configId: string; value: string } | undefined {
  const value = effort ? EFFORT_TO_LEVEL[effort] : undefined;
  if (!value || TIERED_MODEL_ID.test(model)) return undefined;
  const option =
    session.configOptions?.find((c) => c.category === 'thought_level') ??
    session.configOptions?.find((c) => c.id === 'thought_level');
  if (!option || !selectValues(option).some((c) => c.value === value)) return undefined;
  return { configId: option.id, value };
}
