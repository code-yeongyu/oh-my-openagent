/** Up to three names in full, then how many more: how a status names the files it is about. */
export const nameKeys = (keys: readonly string[]): string =>
  keys.length <= 3 ? keys.join(", ") : `${keys.slice(0, 3).join(", ")} and ${keys.length - 3} more`
