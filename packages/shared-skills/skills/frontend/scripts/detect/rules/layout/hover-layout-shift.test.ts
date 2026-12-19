import { expect, test } from "bun:test"
import { lintSnapshot } from "../../lint"
import { buildSnapshot } from "../../testing/build-snapshot"
import { hoverLayoutShift } from "./hover-layout-shift"

test("#given hover and focus CSS rules that mutate layout geometry #then interactive controls report once each", () => {
  const snapshot = buildSnapshot(
    [
      { tag: "button", id: "flag-border", text: "Get started" },
      { tag: "button", id: "flag-focus-border", text: "Subscribe" },
      { tag: "button", id: "flag-bold", text: "Pricing" },
      {
        tag: "button",
        id: "flag-padding",
        text: "Expand",
        style: { "padding-top": "8px", "padding-bottom": "8px", "padding-left": "12px", "padding-right": "12px" },
      },
      { tag: "a", id: "flag-margin", text: "Docs", attributes: { href: "/docs" } },
      { tag: "button", id: "flag-size", text: "Zoom", style: { "font-size": "16px" } },
      {
        tag: "button",
        id: "pass-reserved-border",
        text: "Reserved",
        style: {
          "border-top-width": "2px",
          "border-right-width": "2px",
          "border-bottom-width": "2px",
          "border-left-width": "2px",
        },
      },
      { tag: "button", id: "pass-paint", text: "Paint only" },
      { tag: "button", id: "pass-transform", text: "Lift" },
    ],
    {
      cssText: [
        `
        #flag-border:hover { border: 2px solid #2563eb; }
        #flag-focus-border:focus-visible { border-bottom-width: 2px; }
        #flag-bold:hover { font-weight: 700; }
        #flag-padding:hover { padding: 12px 20px; }
        #flag-margin:hover { margin-left: 10px; }
        #flag-size:hover { font-size: 19px; }
        #pass-reserved-border:hover { border: 2px solid #2563eb; }
        #pass-paint:hover { background-color: #111; color: #fff; box-shadow: 0 2px 8px rgba(0,0,0,0.2); outline: 2px solid #2563eb; }
        #pass-transform:hover { transform: translateY(-2px); }
        `,
      ],
    },
  )

  const findings = lintSnapshot(snapshot, { rules: [hoverLayoutShift] })
  const selectors = findings.map((f) => (f.location.kind === "element" ? f.location.selector : "")).sort()
  expect(selectors).toEqual([
    "#flag-bold",
    "#flag-border",
    "#flag-focus-border",
    "#flag-margin",
    "#flag-padding",
    "#flag-size",
  ])
})

test("#given Tailwind hover/focus utilities on interactive controls #then layout-shifting classes report and paint classes stay quiet", () => {
  const snapshot = buildSnapshot([
    { tag: "button", id: "tw-border", text: "Save", attributes: { class: "px-4 py-2 hover:border-2" } },
    { tag: "button", id: "tw-bold", text: "Tab", attributes: { class: "font-normal hover:font-bold" } },
    {
      tag: "button",
      id: "tw-safe",
      text: "Safe",
      attributes: {
        class: "border-2 border-transparent hover:border-blue-500 hover:bg-blue-50 focus-visible:outline-2",
      },
      style: {
        "border-top-width": "2px",
        "border-right-width": "2px",
        "border-bottom-width": "2px",
        "border-left-width": "2px",
      },
    },
  ])

  const findings = lintSnapshot(snapshot, { rules: [hoverLayoutShift] })
  const selectors = findings.map((f) => (f.location.kind === "element" ? f.location.selector : "")).sort()
  expect(selectors).toEqual(["#tw-bold", "#tw-border"])
})

test("#given data-impeccable-ignore or data-detect-ignore waiver #then the waived control is skipped", () => {
  const snapshot = buildSnapshot(
    [
      { tag: "button", id: "waived-imp", text: "One", attributes: { "data-impeccable-ignore": "hover-layout-shift" } },
      { tag: "button", id: "waived-det", text: "Two", attributes: { "data-detect-ignore": "hover-layout-shift" } },
      { tag: "button", id: "active", text: "Three" },
    ],
    {
      cssText: ["button:hover { border: 2px solid #000; }"],
    },
  )

  const findings = lintSnapshot(snapshot, { rules: [hoverLayoutShift] })
  expect(findings.map((f) => (f.location.kind === "element" ? f.location.selector : ""))).toEqual(["#active"])
})
