import { describe, expect, test } from "bun:test"
import { lowestWidget } from "./covered-athena-click.ts"

const TREE = `
     1 child:
     0x800025 (has no name): ()  88x52+0+0  +65+119
        2 children:
        0x800029 (has no name): ()  78x18+4+4  +69+123
           1 child:
           0x80002a (has no name): ()  14x18+-1+-1  +69+123
        0x800026 (has no name): ()  22x17+4+29  +69+148
`

describe("the button's place in xwininfo's tree", () => {
  test("#given a dialog #when its button is under the text #then the button's centre is found", () => {
    expect(lowestWidget(TREE)).toEqual({ x: 15, y: 37 })
  })

  test("#given a dialog that has not laid out #when it is read #then there is no button yet", () => {
    expect(lowestWidget("  0 children.")).toBeUndefined()
  })
})
