import { NextResponse, type NextRequest } from "next/server"
import createMiddleware from "next-intl/middleware"
import { locales, type Locale } from "./i18n/config"
import { routing } from "./i18n/routing"
import {
  desktopDownloadEnabled,
  PUBLIC_DESKTOP_BETA_URL,
  PUBLIC_DESKTOP_STABLE_URL,
} from "./lib/desktop-download"

const handleI18nRouting = createMiddleware(routing)
const oldHosts = new Set(["www.omo.dev"])
const primaryHost = "omo.dev"
const installationPaths = new Set([
  "installation",
  "installation.md",
  "docs/installation",
  "docs/installation.md",
])

// get.omo.dev sent browsers here before /docs/install existed.
const installGuidePaths = new Set([
  "docs/guide/installation",
  "docs/guide/install",
  "docs/guide/install.md",
])

const desktopPaths = new Set(["desktop"])

// `curl -fsSL https://omo.dev/install | bash` is a natural guess; the scripts are served by get.omo.dev (#12579).
const installerScripts: Readonly<Record<string, string>> = {
  "/install": "https://get.omo.dev/install.sh",
  "/install.sh": "https://get.omo.dev/install.sh",
  "/install.ps1": "https://get.omo.dev/install.ps1",
}

// Shipped desktop builds link https://omo.dev/download (reinstall screen, deb update pill). While this
// site's own download page is off, that path goes to the public stable download page (which links the
// beta page), or to the beta page when `?channel=beta` asks for it, instead of a 404.
// Temporary (307), not permanent: a browser must not keep skipping this site's page once it is enabled.
function publicDesktopDownloadPage(request: NextRequest): string {
  return request.nextUrl.searchParams.get("channel") === "beta"
    ? PUBLIC_DESKTOP_BETA_URL
    : PUBLIC_DESKTOP_STABLE_URL
}

function getLocaleSegment(segment: string | undefined): Locale | null {
  if (!segment) return null
  return locales.find((locale) => locale === segment) ?? null
}

function getInstallationDocsPath(pathname: string): string | null {
  const segments = pathname.split("/").filter(Boolean)
  const locale = getLocaleSegment(segments[0])
  const routeSegments = locale ? segments.slice(1) : segments

  if (!installationPaths.has(routeSegments.join("/"))) return null

  return locale ? `/${locale}/docs` : "/docs"
}

function getInstallGuidePath(pathname: string): string | null {
  const segments = pathname.split("/").filter(Boolean)
  const locale = getLocaleSegment(segments[0])
  const routeSegments = locale ? segments.slice(1) : segments

  if (!installGuidePaths.has(routeSegments.join("/"))) return null

  return locale ? `/${locale}/docs/install` : "/docs/install"
}

function getDownloadPath(pathname: string): string | null {
  const segments = pathname.split("/").filter(Boolean)
  const locale = getLocaleSegment(segments[0])
  const routeSegments = locale ? segments.slice(1) : segments

  if (!desktopPaths.has(routeSegments.join("/"))) return null

  return locale ? `/${locale}/download` : "/download"
}

function isDownloadPath(pathname: string): boolean {
  const segments = pathname.split("/").filter(Boolean)
  const routeSegments = getLocaleSegment(segments[0]) ? segments.slice(1) : segments
  return routeSegments.join("/") === "download"
}

export default function proxy(request: NextRequest): NextResponse {
  const installerScript = installerScripts[request.nextUrl.pathname]
  if (installerScript) return NextResponse.redirect(installerScript, 308)

  if (!desktopDownloadEnabled() && isDownloadPath(request.nextUrl.pathname)) {
    return NextResponse.redirect(publicDesktopDownloadPage(request), 307)
  }

  const forwardedHost = request.headers.get("x-forwarded-host")
  const requestHost = request.headers.get("host")
  const hostname = (forwardedHost ?? requestHost ?? request.nextUrl.hostname).split(":")[0]
  const redirectUrl = request.nextUrl.clone()
  let shouldRedirect = false

  if (hostname && oldHosts.has(hostname)) {
    redirectUrl.protocol = "https"
    redirectUrl.host = primaryHost
    shouldRedirect = true
  }

  const segments = request.nextUrl.pathname.split("/").filter(Boolean)
  const localized = getLocaleSegment(segments[0])
  const path = (localized ? segments.slice(1) : segments).join("/")
  if (path === "terms" || path === "privacy") {
    if (!localized && !shouldRedirect) return NextResponse.next()
    redirectUrl.pathname = `/${path}`
    return NextResponse.redirect(redirectUrl, 308)
  }

  const installationDocsPath = getInstallationDocsPath(request.nextUrl.pathname)
  if (installationDocsPath) {
    redirectUrl.pathname = installationDocsPath
    redirectUrl.search = ""
    redirectUrl.hash = "installation"
    shouldRedirect = true
  }

  const installGuidePath = getInstallGuidePath(request.nextUrl.pathname)
  if (installGuidePath) {
    redirectUrl.pathname = installGuidePath
    shouldRedirect = true
  }

  const downloadPath = desktopDownloadEnabled() ? getDownloadPath(request.nextUrl.pathname) : null
  if (downloadPath) {
    redirectUrl.pathname = downloadPath
    shouldRedirect = true
  }

  if (shouldRedirect) {
    return NextResponse.redirect(redirectUrl, 308)
  }

  return handleI18nRouting(request)
}

export const config = {
  matcher: [
    "/",
    /*
     * Match everything except:
     * - api routes
     * - /healthz (the uptime router's liveness route, app/healthz/route.ts; never localized)
     * - /design (dev-only, non-localized primitive showcase; see app/design/page.tsx)
     * - Next.js internals (_next, _vercel)
     * - Next.js file-based metadata routes (opengraph-image, twitter-image, icon, apple-icon, manifest, robots, sitemap)
     *   These serve images / JSON / XML directly and must NOT be redirected by i18n.
     * - Any path containing a dot (favicon.ico, *.webp, *.png, etc.)
     */
    "/((?!api|healthz|design|_next|_vercel|opengraph-image|twitter-image|icon|apple-icon|manifest\\.webmanifest|robots\\.txt|sitemap\\.xml|.*\\..*).+)",
    // Locale-agnostic on purpose: Next.js needs a literal matcher, so the locale itself is
    // checked against the registry by getLocaleSegment instead of a second hand-written list.
    "/install.sh",
    "/install.ps1",
    "/installation.md",
    "/:locale/installation.md",
    "/docs/installation.md",
    "/docs/guide/install.md",
    "/:locale/docs/guide/install.md",
    "/:locale/docs/installation.md",
  ],
}
