export function hasAgentMarker(text: string): boolean {
  text = text.trimStart()
  return text.startsWith("<hc from=") || text.startsWith("<hc>") || text.startsWith("[Scheduled prompt ")
}
