# The escalation ladder

**Two identical failures on the same target mean climb, not retry. A third identical attempt is a
defect.** The failure itself selects the next rung; never pause to ask which.

| Rung | Use | Climb when |
|---|---|---|
| 1. `page.snapshot()` + `page.locator(ref)` | anything with a usable ref | the ref is absent, stale, obscured, or the click lands on the wrong node twice |
| 1b. `snapshotWithLayers(page)` / `describeLayers(page)` | a blocking overlay explains two identical misses | `@layers none`, or the overlay is gone and the click still misses |
| 2. `createCua(page)` coordinates | canvas, extension popups, custom controls, drag surfaces | the click misses, or the screenshot and the coordinates disagree |
| 3. pin the viewport (`emulate(page, "desktop-1440")` / `repinViewport`), redo rung 2 | coordinate drift after a resize, a DPI change, or a foreign tab | coordinates land correctly but the widget still refuses input |
| 4. `createCaptcha(target)` | a challenge is the blocker | it clears and the flow still stalls |
| 5. read the browser log (`browser.close()` surfaces the stdio tail) | a browser-level failure | the log names a cause outside the page |

**Rung 5 ends in a written diagnosis, never a speculative code change.** A missing entitlement, a
dead extension service worker, an unavailable authenticator — none of those is fixed by editing
automation code.

## Pin the viewport before trusting any coordinate

`createCua(page)` acts in viewport pixels. When the render surface and the coordinate space
disagree, every coordinate is off by the same constant and retrying just repeats the miss. Set the
device metrics explicitly (`emulate` applies width, height, `deviceScaleFactor` and touch
together), re-read the page's viewport size, then take a **fresh** `cua.getVisibleScreenshot()`.
Coordinates read off an unpinned screenshot are stale. Pin every page you act on, including tabs
you did not open (`createAgentTabs` re-pins on create).

## Refs

- Refs die on every new snapshot. Pass a ref straight from the latest snapshot; never reuse one
  across snapshots and never put one in a CSS selector.
- Refs stay page-level. A child-frame ref (`f1e3`) still resolves through `page.locator`, so you
  never fetch a frame handle to click inside an iframe.
- Always `compactSnapshot()` before sending a snapshot to a model.

## Challenge widgets

A challenge is an obstacle on the path, not a stop sign: clear it, confirm it cleared, continue.
`createCaptcha(target)` takes an owned `page` or an attached `session`. Measure right before each
call, with the whole widget in view, in viewport CSS pixels:

| Widget | Element to measure |
|---|---|
| reCAPTCHA | `iframe[title="reCAPTCHA"]` |
| hCaptcha | `iframe[title^="Widget containing checkbox"]` |
| Turnstile | `.cf-turnstile`: its frame is in a closed shadow root |

On a page, `page.locator(selector).boundingBox()`. On a session, `evaluate` the element's
`getBoundingClientRect()` with a fresh `context` and `unverified: true`, and return its numbers.

- **Checkbox**: `captcha.click(widget)` presses the box at the left of the rectangle.
- **Slider / puzzle**: `captcha.drag(from, to)`. Keep the default step count; after a
  failure capture the new puzzle and measure it again; if the drag is correct and still fails, that is the trajectory case below, not a reason to tune motion.
- **Text or number**: read `captcha.capture(image)` yourself, then fill the input.
  `captcha.readText(image)` is OCR for a model that cannot see images.
- **Image grid**: look at `captcha.capture(widget)`, then `captcha.click(cell)` per match, until no
  new round appears.
- **A button or arrows inside a large frame** (Arkose): `captcha.click(button)` with the button's own
  rectangle, read off the capture.

On a session, `@eN` refs from `observe()` also reach inside the widget's frame: use them for an
input, and when a press is refused as "covered". To wait for the result there, use
`session.read(selector)`; `evaluate` is refused while the page is changing.

**Bounds measured against an unpinned viewport are wrong by a constant offset.** If clicks have
been landing wrong, drop to rung 3 first, then re-read the bounds.

Verify with a fresh snapshot that the challenge is gone. Verification is part of the action, not a
separate optimistic assumption. When every technique fails on a page a real browser passes, the
engine is the variable: relaunch through `connectCloakProfile()`.

**A correct click that keeps failing is a trajectory problem, and the answer is the human.** reCAPTCHA
scores the pointer path, not the click: it reads whether the cursor arrived straight, jittered,
accelerating, or the way people actually move. Do not go beyond the slider's `steps` option to model
pointer motion: detection-evasion code raises the account risk this skill exists to avoid, and the
real session already carries a human's own trajectory, so faking the one input a human did for free
makes the run look less human, not more. Name the cause in the diagnosis and hand the page over with
[`requestHuman`](frames-and-humans.md).

## Delegating the pixel loop

Coordinate work and challenge solving are iterative: screenshot, reason, act, verify. When that
loop would consume your own context, delegate the blocked page to a subagent armed with these
references and have it return the post-solve state. Drive it yourself when the flow is short or
the state is already in your hands.
