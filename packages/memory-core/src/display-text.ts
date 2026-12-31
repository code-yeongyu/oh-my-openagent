// Strip terminal and bidi controls while preserving ZWNJ and ZWJ in ordinary text.
// biome-ignore lint/suspicious/noControlCharactersInRegex: the class strips exactly the control characters
const UNSAFE =
  /[\u0000-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u180e\u200b\u200e\u200f\u2028-\u202e\u2060-\u206f\u3164\ufeff\uffa0\ufff9-\ufffb]/g

export function stripDisplayControls(value: string, replacement = ""): string {
  return value.replace(UNSAFE, replacement)
}
