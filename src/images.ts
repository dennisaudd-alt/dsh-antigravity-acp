import * as llm from '@deepseek-ai/dsh-llm';
import type { RequestMessage } from '@deepseek-ai/dsh-llm';
import { acpError } from './acp/errors.js';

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
export const DEFAULT_REQUEST_IMAGE_PIXEL_BUDGET = 2048 * 2048;
/** Default raw encoded-byte target of one request image. */
export const DEFAULT_REQUEST_IMAGE_MAX_BYTES = 1024 * 1024;
/** Default bound on the base64 payload of all retained images in one request. */
export const DEFAULT_MAX_REQUEST_IMAGE_BYTES = 20 * 1024 * 1024;
/** Default bound on retained image occurrences in one request. */
export const DEFAULT_MAX_REQUEST_IMAGES = 50;
/** Oldest occurrences offloaded per count overflow. */
export const DEFAULT_IMAGE_OFFLOAD_COUNT_QUANTUM = 10;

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
  readImageRequest(
    ref: ImageAttachmentRefLike,
    target: ImageRequestTargetLike,
    signal?: AbortSignal,
  ): Promise<RequestImageLike>;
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

export const noImages = (messages: readonly RequestMessage[]): PreparedImages => ({
  messages,
  images: new Map(),
  hasActiveImages: false,
});

type AnyBlock = { type: string; attachment?: ImageAttachmentRefLike; offloaded?: true };
const blocksOf = (message: RequestMessage) => message.content as readonly AnyBlock[];
const imageBlocks = (messages: readonly RequestMessage[]) =>
  messages.flatMap((m) => blocksOf(m).filter((b) => b.type === 'image'));

/** Aspect-preserving integer dimensions within a total-pixel budget; never enlarges. */
function fit(width: number, height: number, maxPixels: number) {
  const scale = Math.min(1, Math.sqrt(maxPixels / (width * height)));
  if (scale === 1) return { width, height };
  if (width >= height) {
    let w = Math.max(1, Math.floor(width * scale));
    let h = Math.max(1, Math.round((w * height) / width));
    while (w * h > maxPixels && w > 1) {
      w -= 1;
      h = Math.max(1, Math.round((w * height) / width));
    }
    return { width: w, height: h };
  }
  let h = Math.max(1, Math.floor(height * scale));
  let w = Math.max(1, Math.round((h * width) / height));
  while (w * h > maxPixels && h > 1) {
    h -= 1;
    w = Math.max(1, Math.round((h * width) / height));
  }
  return { width: w, height: h };
}

export function requestImageTarget(ref: ImageAttachmentRefLike): ImageRequestTargetLike {
  return {
    ...fit(ref.width, ref.height, DEFAULT_REQUEST_IMAGE_PIXEL_BUDGET),
    maxBytes: DEFAULT_REQUEST_IMAGE_MAX_BYTES,
    maxImageBytes: DEFAULT_REQUEST_IMAGE_MAX_BYTES,
    imageTargetBytes: DEFAULT_REQUEST_IMAGE_MAX_BYTES,
  };
}

const unsupported = (message: string) => acpError(message, 'UNSUPPORTED_CONTENT');

/**
 * Reads, normalizes and budgets every image of a request. Throws before any
 * process starts when images cannot be delivered, and with
 * `IMAGE_OFFLOAD_REQUIRED` when the retained images exceed the route budget so
 * DSH can offload the oldest occurrences and retry.
 */
export async function preparePromptImages(
  messages: readonly RequestMessage[],
  host: ImageHost | undefined,
  model: string,
  modelAcceptsImages: boolean,
  signal?: AbortSignal,
  budget: ImageBudget = {
    maxBytes: DEFAULT_MAX_REQUEST_IMAGE_BYTES,
    maxImages: DEFAULT_MAX_REQUEST_IMAGES,
    countQuantum: DEFAULT_IMAGE_OFFLOAD_COUNT_QUANTUM,
  },
): Promise<PreparedImages> {
  if (!imageBlocks(messages).length) return noImages(messages);
  for (const m of messages)
    if (m.role !== 'user' && m.role !== 'tool' && blocksOf(m).some((b) => b.type === 'image'))
      throw unsupported('Images are only supported in user and tool-result messages.');

  const store = host?.resolveAttachments();
  const access = (ref: ImageAttachmentRefLike) => {
    if (!store?.imageHostPath || !host?.mapHostPath) return undefined;
    return llm.resolveImageAttachmentAccess(
      store as never,
      (path) => host.mapHostPath?.(path),
      ref as never,
    );
  };

  let projected = messages;
  if (imageBlocks(messages).some((b) => b.offloaded === true))
    projected = llm.projectOffloadedImages(
      messages as never,
      ((ref: ImageAttachmentRefLike) => llm.offloadedImageText(ref as never, access(ref))) as never,
    ) as never;
  const active = imageBlocks(projected);
  if (!active.length) return noImages(projected);

  if (!modelAcceptsImages) throw unsupported('Model "' + model + '" does not accept image input.');
  if (!store) throw unsupported('Image input requires the DSH durable attachment service.');

  const refs = new Map<string, ImageAttachmentRefLike>();
  for (const b of active) refs.set(b.attachment!.attachmentId, b.attachment!);
  const ordered = [...refs.values()];
  const versions = await Promise.all(
    ordered.map((ref) => store.readImageRequest(ref, requestImageTarget(ref), signal)),
  );
  const byId = new Map(ordered.map((ref, i) => [ref.attachmentId, versions[i]!]));

  const offload = llm.requiredImageOffload(
    projected as never,
    { representation: 'base64', ...budget },
    ((block: { attachment: ImageAttachmentRefLike }) =>
      byId.get(block.attachment.attachmentId)!.bytes) as never,
  );
  if (offload > 0)
    throw new llm.LlmError(
      'Antigravity request images exceed the route budget; ' +
        offload +
        ' more oldest occurrence(s) must be offloaded.',
      llm.IMAGE_OFFLOAD_REQUIRED_CODE,
      { offloadImages: offload },
    );

  const images = new Map<string, PreparedImage>();
  for (const ref of ordered) {
    const v = byId.get(ref.attachmentId)!;
    images.set(ref.attachmentId, {
      marker: llm.requestImageHandleText(ref as never, v as never, access(ref)),
      mimeType: v.mediaType,
      data: Buffer.from(v.data).toString('base64'),
    });
  }
  return { messages: projected, images, hasActiveImages: true };
}

/** The image of a block, when it was prepared for this request. */
export function preparedImage(
  prepared: PreparedImages | undefined,
  block: { type: string; attachment?: ImageAttachmentRefLike },
): PreparedImage | undefined {
  return block.type === 'image' && block.attachment
    ? prepared?.images.get(block.attachment.attachmentId)
    : undefined;
}

function markerIndex(prompt: string, marker: string): number {
  const raw = prompt.indexOf(marker);
  // Markers inside JSON-serialized transcripts (tool results, ptc-mode context,
  // or earlier human turns) have quotes and escapes encoded as JSON strings.
  const escaped = JSON.stringify(marker).slice(1, -1);
  const json = escaped === marker ? -1 : prompt.indexOf(escaped);
  if (raw < 0) return json;
  if (json < 0) return raw;
  return Math.min(raw, json);
}

/** Ids of the prepared images whose marker survives in the final prompt text, in order. */
export function imagesInPrompt(
  prompt: string,
  prepared: PreparedImages | undefined,
): PreparedImage[] {
  if (!prepared?.hasActiveImages) return [];
  return [...prepared.images.values()]
    .map((image) => ({ image, at: markerIndex(prompt, image.marker) }))
    .filter((x) => x.at >= 0)
    .sort((a, b) => a.at - b.at)
    .map((x) => x.image);
}

/** Refuses images when the running server did not opt in to ACP image prompts. */
export function assertServerAcceptsImages(
  initialize:
    | { agentCapabilities?: { promptCapabilities?: { image?: boolean | null } | null } }
    | undefined,
  prepared: PreparedImages,
): void {
  if (prepared.hasActiveImages && initialize?.agentCapabilities?.promptCapabilities?.image !== true)
    throw unsupported('The official ACP server does not accept image prompts.');
}
