"use client"

import type { JSX } from "react"
import { useEffect, useRef, useState } from "react"
import { useTranslations } from "next-intl"

import { cn } from "@/lib/utils"

const COPIED_MS = 2000

export interface CommandBarProps {
  readonly command: string
  readonly prompt?: string
  readonly className?: string
}

function useCopy(commandRef: React.RefObject<HTMLElement | null>): {
  copied: boolean
  copy: (text: string) => void
} {
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    if (!copied) return
    const timer = window.setTimeout(() => setCopied(false), COPIED_MS)
    return () => window.clearTimeout(timer)
  }, [copied])

  async function copy(text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
    } catch (error) {
      console.warn("Failed to copy install command", error)
      setCopied(false)
      if (commandRef.current?.getClientRects().length) {
        window.getSelection()?.selectAllChildren(commandRef.current)
      }
    }
  }

  return { copied, copy }
}

/**
 * DESIGN.md §5 CommandBar — the site's primary CTA. Prompt cell (40px, `--accent` glyph on
 * `--ink-2`), mono command on `--ink-1`, fixed-width COPY cell. A copy grows an `--accent-8`
 * wash across the cell on `--ease-spring` and blur-swaps the label to a drawn check for 2s;
 * the cell's width never changes. 48px minimum height, 0px radius, `focus-within` selection ring.
 */
export function CommandBar({ command, prompt = "$", className }: CommandBarProps): JSX.Element {
  const t = useTranslations("landing.command")
  const commandRef = useRef<HTMLElement | null>(null)
  const { copied, copy } = useCopy(commandRef)

  return (
    <div
      data-testid="command-bar"
      className={cn(
        "border-line bg-ink-1 flex min-h-12 w-full border focus-within:shadow-[inset_0_0_0_1px_var(--ring)]",
        className,
      )}
    >
      <span
        aria-hidden="true"
        className="bg-ink-2 text-accent border-line flex w-10 shrink-0 items-center justify-center border-r font-mono text-sm"
      >
        {prompt}
      </span>
      <code
        ref={commandRef}
        className="text-text-hi flex min-w-0 flex-1 items-center px-3 py-2 font-mono text-[0.8125rem] leading-[1.55] tracking-[-0.01em] wrap-anywhere sm:text-sm"
      >
        {command}
      </code>
      <button
        type="button"
        onClick={() => void copy(command)}
        aria-label={t("copyAria")}
        data-copied={copied ? "true" : undefined}
        className="copy-cell eyebrow border-line hover:text-text-hi data-[copied=true]:text-accent ease-standard focus-ring-inset w-20 shrink-0 border-l transition-colors duration-[var(--dur-micro)]"
      >
        <span aria-hidden="true" className="copy-wash" />
        <span aria-hidden="true" className="copy-label" data-shown={copied ? "false" : "true"}>
          {t("copy")}
        </span>
        <span aria-hidden="true" className="copy-label" data-shown={copied ? "true" : "false"}>
          <svg
            data-testid="copy-check"
            viewBox="0 0 12 12"
            className="copy-check size-3"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
          >
            <path d="M2 6.4 4.8 9 10 3" strokeLinecap="square" />
          </svg>
          {t("copied")}
        </span>
      </button>
      <span role="status" aria-live="polite" className="sr-only">
        {copied ? t("copiedStatus") : ""}
      </span>
    </div>
  )
}
