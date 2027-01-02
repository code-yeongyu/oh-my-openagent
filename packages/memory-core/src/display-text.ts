import { redactSecretLikeMaterial } from "./sync/redact"

// Strip terminal and bidi controls while preserving ZWNJ and ZWJ in ordinary text.
const UNSAFE =
  /[\u0000-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u180e\u200b\u200e\u200f\u2028-\u202e\u2060-\u206f\u3164\ufeff\uffa0\ufff9-\ufffb]/g

export function stripDisplayControls(value: string, replacement = ""): string {
  return value.replace(UNSAFE, replacement)
}

// Both are format characters, which the secret scanner reads as a boundary and as nothing at all.
const DROPPED = "\u200b"
const BLANK = "\u2060"

/**
 * Mask secrets while every character the display drops, and the odd blanks \v, \f and \r, still stand as a format
 * character: it can be the only boundary the scanner sees, or split a secret in two. Tabs and line breaks stay white
 * space, so the scanner never joins the words around them. Only a complete colour code goes as a whole. Any other
 * escape sequence keeps its text, so none can hide the condition of a rule.
 */
export function plainText(text: string): string {
  const marked = text
    .split(/([\t\n\v\f\r])/)
    .map((part) => {
      if (part === "\t" || part === "\n") return part
      if (part === "\v" || part === "\f" || part === "\r") return BLANK
      const [start = "", ...rest] = part.split("\u001b")
      const pieces = [start, ...rest.map((piece) => piece.replace(/^\[[0-9;]+m/, ""))]
      return stripDisplayControls(pieces.join(DROPPED), DROPPED)
    })
    .join("")
  return redactSecretLikeMaterial(marked).replaceAll(DROPPED, "").replaceAll(BLANK, " ")
}
