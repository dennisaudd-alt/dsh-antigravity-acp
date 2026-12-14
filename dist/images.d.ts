import type { RequestMessage } from '@deepseek-ai/dsh-llm';
/**
 * Image input for the Antigravity ACP route. The official server advertises
 * `promptCapabilities.image`, so DSH image attachments are read from the DSH
 * attachment service, normalized with the same budgets as the pi-ai adapter and
 * forwarded as ACP `image` content blocks (or MCP `image` tool-result content).
 *
 * The host helpers are reached through a namespace import so that older DSH
 * releases listed in the peer range, which lack them, still load the plugin;
 * they only fail when an image is actually sent.
 */
/** Default total-pixel budget: keeps the complete 2048px normalized attachment. */
export declare const DEFAULT_REQUEST_IMAGE_PIXEL_BUDGET: number;
/** Default raw encoded-byte target of one request image. */
export declare const DEFAULT_REQUEST_IMAGE_MAX_BYTES: number;
/** Default bound on the base64 payload of all retained images in one request. */
export declare const DEFAULT_MAX_REQUEST_IMAGE_BYTES: number;
/** Default bound on retained image occurrences in one request. */
export declare const DEFAULT_MAX_REQUEST_IMAGES = 50;
/** Oldest occurrences offloaded per count overflow. */
export declare const DEFAULT_IMAGE_OFFLOAD_COUNT_QUANTUM = 10;
export interface ImageAttachmentRefLike {
    attachmentId: string;
    mediaType: string;
    bytes: number;
    width: number;
    height: number;
    name?: string;
}
export interface RequestImageLike {
    mediaType: string;
    data: Uint8Array;
    bytes: number;
    width: number;
    height: number;
}
export interface ImageRequestTargetLike {
    width: number;
    height: number;
    /** Legacy DSH 0.2.2-rc.* field. */
    maxBytes: number;
    /** DSH 0.3.0-rc.1+ hard per-image encoded byte cap. */
    maxImageBytes: number;
    /** DSH 0.3.0-rc.1+ preferred encoded byte target (<= maxImageBytes). */
    imageTargetBytes: number;
}
export interface AttachmentStoreLike {
    readImageRequest(ref: ImageAttachmentRefLike, target: ImageRequestTargetLike, signal?: AbortSignal): Promise<RequestImageLike>;
    imageHostPath?(ref: ImageAttachmentRefLike): string | undefined;
}
/** Optional DSH services; absent outside DSH (CLI, tests) or without attachments. */
export interface ImageHost {
    resolveAttachments(): AttachmentStoreLike | undefined;
    /** Maps a host path into the tool execution world, for offload placeholders. */
    mapHostPath?(hostPath: string): string | undefined;
}
export interface ImageBudget {
    maxBytes?: number;
    maxImages?: number;
    countQuantum?: number;
}
/** One image that is sent natively, addressed in the prompt by its `marker` text. */
export interface PreparedImage {
    marker: string;
    mimeType: string;
    /** Base64 payload, as ACP and MCP expect it. */
    data: string;
}
export interface PreparedImages {
    /** The request messages with offloaded images already projected to text. */
    messages: readonly RequestMessage[];
    images: ReadonlyMap<string, PreparedImage>;
    hasActiveImages: boolean;
}
export declare const noImages: (messages: readonly RequestMessage[]) => PreparedImages;
export declare function requestImageTarget(ref: ImageAttachmentRefLike): ImageRequestTargetLike;
/**
 * Reads, normalizes and budgets every image of a request. Throws before any
 * process starts when images cannot be delivered, and with
 * `IMAGE_OFFLOAD_REQUIRED` when the retained images exceed the route budget so
 * DSH can offload the oldest occurrences and retry.
 */
export declare function preparePromptImages(messages: readonly RequestMessage[], host: ImageHost | undefined, model: string, modelAcceptsImages: boolean, signal?: AbortSignal, budget?: ImageBudget): Promise<PreparedImages>;
/** The image of a block, when it was prepared for this request. */
export declare function preparedImage(prepared: PreparedImages | undefined, block: {
    type: string;
    attachment?: ImageAttachmentRefLike;
}): PreparedImage | undefined;
/** Ids of the prepared images whose marker survives in the final prompt text, in order. */
export declare function imagesInPrompt(prompt: string, prepared: PreparedImages | undefined): PreparedImage[];
/** Refuses images when the running server did not opt in to ACP image prompts. */
export declare function assertServerAcceptsImages(initialize: {
    agentCapabilities?: {
        promptCapabilities?: {
            image?: boolean | null;
        } | null;
    };
} | undefined, prepared: PreparedImages): void;
