import { expect, test } from "@playwright/test"

test.use({ viewport: { width: 320, height: 700 }, hasTouch: true, reducedMotion: "reduce" })

test("Install is available outside the phone menu and its controls fit the panel", async ({
  page,
}) => {
  await page.goto("/")
  const install = page.getByRole("banner").getByRole("link", { name: "Install", exact: true })
  await expect(install).toBeInViewport()
  await install.tap()
  const panel = page.locator("#install")
  await expect(panel).toBeInViewport()
  const bounds = await panel.evaluate((element) => {
    const frame = element.getBoundingClientRect()
    return Array.from(element.querySelectorAll("button"), (button) => {
      const { left, right, height, width } = button.getBoundingClientRect()
      return left >= frame.left && right <= frame.right && height >= 44 && width >= 44
    })
  })
  expect(bounds).toEqual([true, true, true, true])
})

test("leaving the last menu item by keyboard reveals the next focused action", async ({ page }) => {
  await page.goto("/")
  await page.getByRole("button", { name: "Open menu" }).click()
  const menu = page.locator("#mobile-nav")
  await menu.getByRole("link", { name: "Install" }).focus()
  await page.keyboard.press("Tab")
  await expect(menu).toBeHidden()
  await expect(page.getByRole("link", { name: "Get started" })).toBeFocused()
})

test("the theme selected in the menu stays selected in a wider header", async ({ page }) => {
  await page.goto("/")
  await page.getByRole("button", { name: "Open menu" }).click()
  const light = page.getByRole("button", { name: "Use the light theme" })
  await light.click()
  await page.keyboard.press("Escape")
  await page.setViewportSize({ width: 768, height: 900 })
  await expect(light).toHaveAttribute("aria-pressed", "true")
})

for (const path of ["/", "/docs/install"]) {
  test(`denied clipboard access warns and selects only the command on ${path}`, async ({
    page,
  }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", {
        value: {
          writeText: async () => {
            throw new DOMException("Clipboard denied", "NotAllowedError")
          },
        },
      })
    })
    await page.goto(path)
    const panel = page.locator("[data-install-tabs]").first()
    await panel.getByRole("tab", { name: "PowerShell" }).click()
    const warnings: string[] = []
    page.on("console", (message) => {
      if (message.type() === "warning") warnings.push(message.text())
    })
    await panel.getByRole("button", { name: "Copy install command" }).click()
    await expect
      .poll(() => page.evaluate(() => window.getSelection()?.toString()))
      .toBe("irm https://get.omo.dev/install.ps1 | iex")
    await expect(panel.getByRole("status")).toBeEmpty()
    expect(warnings).toContainEqual(expect.stringContaining("Failed to copy install command"))
  })
}

test("the narrow install guide contains the whole command tab row", async ({ page }) => {
  await page.goto("/docs/install")
  await expect(page.getByRole("tab", { name: "CMD" })).toBeInViewport({ ratio: 1 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320)
})
