/**
 * Host-side admission for browser-pasted prompt images.
 *
 * Raw base64 never persists in SuperAgent state: the host attachment store
 * validates/normalizes the batch once and returns durable ImageAttachmentRef
 * objects, which then flow through requests and queued prompts into the
 * session message content (`{ type: 'image', attachment: ref }`).
 */

import type { Context } from '@deepseek-ai/cordis'
import type { PromptImageMediaType, PromptImageRef } from './types.ts'

const ALLOWED_MEDIA_TYPES: readonly PromptImageMediaType[] = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]
const DEFAULT_MAX_IMAGES = 8
const DEFAULT_MAX_IMAGE_BYTES = 10 * 1024 * 1024

interface AttachmentLimitsLike {
  maxImagesPerMessage?: number
  maxImageBytes?: number
}

interface AttachmentStoreLike {
  imageLimits?: AttachmentLimitsLike
  saveImages(inputs: readonly {
    data: Uint8Array
    mediaType: PromptImageMediaType
    name?: string
  }[]): Promise<readonly PromptImageRef[]>
}

interface ImageInput {
  mediaType: PromptImageMediaType
  data: Uint8Array
  name?: string
}

/**
 * Validate and durably admit one ordered browser image batch.
 * Empty/absent input is a no-op and does not require an attachment store.
 */
export async function admitPromptImages(ctx: Context, raw: unknown): Promise<PromptImageRef[]> {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) throw new Error('images must be an array')
  if (raw.length === 0) return []

  const store = ctx.get('attachments') as AttachmentStoreLike | undefined
  if (!store || typeof store.saveImages !== 'function') {
    throw new Error('image attachments are unavailable: host attachment store is not mounted')
  }
  const maxImages = Math.max(1, Math.floor(store.imageLimits?.maxImagesPerMessage ?? DEFAULT_MAX_IMAGES))
  if (raw.length > maxImages) throw new Error(`at most ${maxImages} images are allowed per message`)
  const maxBytes = Math.max(1, Math.floor(store.imageLimits?.maxImageBytes ?? DEFAULT_MAX_IMAGE_BYTES))

  const inputs: ImageInput[] = []
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i] as Record<string, unknown> | null
    if (!item || typeof item !== 'object') throw new Error(`image ${i + 1} is invalid`)
    const mediaType = item.mediaType
    if (typeof mediaType !== 'string' || !ALLOWED_MEDIA_TYPES.includes(mediaType as PromptImageMediaType)) {
      throw new Error(`image ${i + 1} has an unsupported media type`)
    }
    const data = item.data
    if (typeof data !== 'string' || data.length === 0) throw new Error(`image ${i + 1} is missing image data`)
    if (data.length > Math.ceil(maxBytes * 4 / 3) + 4) throw new Error(`image ${i + 1} exceeds the ${maxBytes}-byte limit`)
    const bytes = Buffer.from(data, 'base64')
    if (bytes.byteLength === 0 || bytes.toString('base64') !== data) {
      throw new Error(`image ${i + 1} is not canonical base64`)
    }
    if (bytes.byteLength > maxBytes) throw new Error(`image ${i + 1} exceeds the ${maxBytes}-byte limit`)
    const name = typeof item.name === 'string' && item.name.trim()
      ? item.name.trim().slice(0, 120)
      : undefined
    inputs.push({
      data: new Uint8Array(bytes),
      mediaType: mediaType as PromptImageMediaType,
      ...(name ? { name } : {}),
    })
  }
  return [...await store.saveImages(inputs)]
}

/** Build durable user-message content: text first, then image blocks in paste order. */
export function buildPromptContent(text: string, images: readonly PromptImageRef[] = []): Record<string, unknown>[] {
  return [
    { type: 'text', text },
    ...images.map(image => ({ type: 'image', attachment: image })),
  ]
}
