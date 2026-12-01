export const MAX_AVATAR_INPUT_BYTES = 5 * 1024 * 1024
export const MAX_AVATAR_OUTPUT_BYTES = 512 * 1024
export const AVATAR_TARGET_SIZE = 256
export const ALLOWED_AVATAR_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const

export type AllowedAvatarMime = (typeof ALLOWED_AVATAR_TYPES)[number]

export type PreparedAvatarUpload = {
  base64: string
  contentType: AllowedAvatarMime
}

function detectMagicMime(bytes: Uint8Array): AllowedAvatarMime | null {
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png'
  }

  // JPEG: FF D8 FF
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg'
  }

  // WebP: RIFF....WEBP
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp'
  }

  return null
}

function uint8ToBase64(bytes: Uint8Array): string {
  const CHUNK_SIZE = 0x8000
  let binary = ''
  for (let i = 0; i < bytes.length; i += CHUNK_SIZE) {
    const chunk = bytes.subarray(i, i + CHUNK_SIZE)
    binary += String.fromCharCode(...chunk)
  }
  return btoa(binary)
}

function base64ToUint8(base64: string): Uint8Array {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes
}

function parseCanvasDataUrl(
  dataUrl: string,
): { base64: string; contentType: AllowedAvatarMime; bytes: Uint8Array } | null {
  if (!dataUrl.startsWith('data:image/')) {
    return null
  }
  const commaIdx = dataUrl.indexOf(',')
  if (commaIdx < 0) {
    return null
  }
  const header = dataUrl.slice(0, commaIdx)
  if (!/^data:image\/(?:webp|png|jpeg);base64$/i.test(header)) {
    return null
  }
  const base64 = dataUrl.slice(commaIdx + 1)
  if (!base64) {
    return null
  }

  let outBytes: Uint8Array
  try {
    outBytes = base64ToUint8(base64)
  } catch {
    return null
  }

  const contentType = detectMagicMime(outBytes)
  if (!contentType) {
    return null
  }
  return { base64, contentType, bytes: outBytes }
}

/**
 * Validates, center-crops, and resizes an image file (max 256x256, stripped of EXIF)
 * for avatar upload, with a JSDOM fallback when canvas/createImageBitmap is unavailable.
 */
export async function prepareAvatarUpload(file: File): Promise<PreparedAvatarUpload> {
  if (!(ALLOWED_AVATAR_TYPES as readonly string[]).includes(file.type)) {
    throw new Error('Chỉ hỗ trợ ảnh PNG, JPG hoặc WebP.')
  }
  if (file.size === 0) {
    throw new Error('Tệp ảnh rỗng.')
  }
  if (file.size > MAX_AVATAR_INPUT_BYTES) {
    throw new Error('Ảnh quá lớn (tối đa 5MB).')
  }

  const buffer = await file.arrayBuffer()
  const bytes = new Uint8Array(buffer)
  if (bytes.byteLength === 0) {
    throw new Error('Tệp ảnh rỗng.')
  }
  if (bytes.byteLength > MAX_AVATAR_INPUT_BYTES) {
    throw new Error('Ảnh quá lớn (tối đa 5MB).')
  }

  const detectedMime = detectMagicMime(bytes)
  if (!detectedMime) {
    throw new Error('Tệp ảnh không hợp lệ.')
  }

  const canUseCanvas =
    typeof globalThis.createImageBitmap === 'function' && typeof document !== 'undefined'

  if (canUseCanvas) {
    const canvas = document.createElement('canvas')
    const ctx = typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null

    if (ctx) {
      let bitmap: ImageBitmap
      try {
        bitmap = await globalThis.createImageBitmap(file)
      } catch {
        throw new Error('Tệp ảnh không hợp lệ.')
      }

      try {
        if (bitmap.width <= 0 || bitmap.height <= 0) {
          throw new Error('Tệp ảnh không hợp lệ.')
        }

        const side = Math.min(bitmap.width, bitmap.height)
        const sx = Math.floor((bitmap.width - side) / 2)
        const sy = Math.floor((bitmap.height - side) / 2)
        const targetSide = Math.min(AVATAR_TARGET_SIZE, side)

        canvas.width = targetSide
        canvas.height = targetSide
        ctx.drawImage(bitmap, sx, sy, side, side, 0, 0, targetSide, targetSide)

        let parsed = parseCanvasDataUrl(canvas.toDataURL('image/webp', 0.88))
        if (!parsed || parsed.contentType !== 'image/webp') {
          const pngParsed = parseCanvasDataUrl(canvas.toDataURL('image/png'))
          if (pngParsed && (!parsed || pngParsed.bytes.byteLength <= MAX_AVATAR_OUTPUT_BYTES)) {
            parsed = pngParsed
          }
        }
        if (parsed && parsed.bytes.byteLength > MAX_AVATAR_OUTPUT_BYTES) {
          const jpegParsed = parseCanvasDataUrl(canvas.toDataURL('image/jpeg', 0.84))
          if (jpegParsed && jpegParsed.bytes.byteLength <= MAX_AVATAR_OUTPUT_BYTES) {
            parsed = jpegParsed
          }
        }

        if (!parsed) {
          throw new Error('Không thể xử lý ảnh.')
        }
        if (parsed.bytes.byteLength > MAX_AVATAR_OUTPUT_BYTES) {
          throw new Error('Ảnh quá lớn, vui lòng chọn ảnh dưới 512KB.')
        }

        return {
          base64: parsed.base64,
          contentType: parsed.contentType,
        }
      } finally {
        if (typeof bitmap.close === 'function') {
          bitmap.close()
        }
      }
    }
  }

  if (bytes.byteLength > MAX_AVATAR_OUTPUT_BYTES) {
    throw new Error('Ảnh quá lớn, vui lòng chọn ảnh dưới 512KB.')
  }

  return {
    base64: uint8ToBase64(bytes),
    contentType: detectedMime,
  }
}
