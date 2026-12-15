import { NextResponse } from "next/server"
import { githubAuthState } from "@/lib/github"
import { getStats, formatStats, FALLBACK_FORMATTED_STATS } from "@/lib/stats"

export async function GET() {
  try {
    const stats = await getStats()
    const formatted = formatStats(stats)

    return NextResponse.json(
      { ...formatted, source: "live", githubAuth: githubAuthState(), raw: stats },
      {
        headers: {
          "Cache-Control": "public, s-maxage=3600, stale-while-revalidate=86400",
        },
      },
    )
  } catch (error) {
    console.warn("Unable to refresh GitHub stats and description; using fallback data", error)
    return NextResponse.json(
      { ...FALLBACK_FORMATTED_STATS, source: "fallback", githubAuth: githubAuthState() },
      {
        headers: {
          "Cache-Control": "public, s-maxage=300, stale-while-revalidate=3600",
        },
      },
    )
  }
}
