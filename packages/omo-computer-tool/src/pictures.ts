import type { Picture } from "@oh-my-opencode/omo-computer-sdk"

/** As many pictures as one eval cell can show. */
const KEPT = 8

/** What the host hands the kernel for its display: Senpi carries an image only as the whole answer of a call. */
interface DisplayImage {
  readonly type: "image"
  readonly data: string
  readonly mimeType: Picture["mime"]
}

/** The receipt as the kernel gets it: a picture is named, its pixels are not in it. */
export function naming<R extends { readonly picture?: Picture }>({ picture, ...receipt }: R) {
  return picture === undefined ? receipt : { ...receipt, picture: { frameId: picture.frameId } }
}

/** The pictures of answered calls until the kernel fetches them, which it does once and right away. */
export class Pictures {
  readonly #waiting = new Map<string, DisplayImage>()

  /** Keeps the pixels and answers the receipt that names them. */
  keep<R extends { readonly picture?: Picture }>(receipt: R) {
    if (receipt.picture === undefined) return naming(receipt)
    const { frameId, data, mime } = receipt.picture
    this.#waiting.set(frameId, { type: "image", data, mimeType: mime })
    for (const oldest of this.#waiting.keys()) {
      if (this.#waiting.size <= KEPT) break
      this.#waiting.delete(oldest)
    }
    return naming(receipt)
  }

  take(frameId: unknown): DisplayImage {
    const image = typeof frameId === "string" ? this.#waiting.get(frameId) : undefined
    if (typeof frameId !== "string" || image === undefined) {
      throw Object.assign(new RangeError("This frame's picture is gone. Take another screenshot"), {
        code: "COMPUTER_PICTURE_GONE",
      })
    }
    this.#waiting.delete(frameId)
    return image
  }

  clear(): void {
    this.#waiting.clear()
  }
}
