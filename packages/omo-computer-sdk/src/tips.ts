import type { WindowInfo } from "@oh-my-opencode/omo-computer-protocol"

const BROWSER: readonly string[] = [
  "The window exists before its page does. Observe with settle and look for the content you need.",
  "After Return in the address field, observe again before you read the page.",
]
const CHROMIUM = "A right click sent in the background may not reach the page."

/** App keys and process names, in lower case: a bundle ID, an image name or a window class. */
const TIPS = new Map<string, readonly string[]>([
  ...["com.apple.safari", "safari", "org.mozilla.firefox", "firefox", "firefox.exe"].map(
    (key) => [key, BROWSER] as const,
  ),
  ...[
    "com.google.chrome",
    "google chrome",
    "google-chrome",
    "chrome.exe",
    "com.microsoft.edgemac",
    "microsoft edge",
    "msedge.exe",
    "chromium",
  ].map((key) => [key, [...BROWSER, CHROMIUM]] as const),
])

/** Advice of this package, never text of the app. Empty for an app it knows nothing about. */
export function appTips({ appKey, app }: Pick<WindowInfo, "appKey" | "app">): readonly string[] {
  return TIPS.get(appKey.toLowerCase()) ?? TIPS.get(app.toLowerCase()) ?? []
}
