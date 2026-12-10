/** Up to three names in full, then how many more: how a status names the files it is about. */
export const nameKeys = (keys: readonly string[], separator = ", "): string =>
  keys.length <= 3 ? keys.join(separator) : `${keys.slice(0, 3).join(separator)} and ${keys.length - 3} more`
