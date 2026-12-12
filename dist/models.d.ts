import type { NewSessionResponse, SessionConfigOption, SessionConfigSelectOption } from '@agentclientprotocol/sdk';
import type { Config } from './config.js';
export declare function selectValues(option: SessionConfigOption): SessionConfigSelectOption[];
export declare function modelOption(session: NewSessionResponse): SessionConfigOption | undefined;
export declare function contextWindowFor(model: string, config: Pick<Config, 'contextWindow' | 'contextWindows'>): number;
/**
 * Input modalities DSH may attach for a model. The official server opts in to ACP
 * image prompts through `promptCapabilities.image`; GPT-OSS models are text-only.
 * `serverImages` is undefined until the server's capabilities have been seen.
 */
export declare function modelInputModalities(model: string, serverImages?: boolean): ('text' | 'image')[];
export declare function modelCatalog(session: NewSessionResponse): {
    id: string;
    name: string;
}[];
/**
 * Server-side thinking level for a DSH reasoning effort, or undefined when nothing should
 * be sent: no effort, tier-suffixed model ID, no thought_level option, or an unsupported level.
 */
export declare function thoughtLevelFor(model: string, effort: string | undefined, session: NewSessionResponse): {
    configId: string;
    value: string;
} | undefined;
