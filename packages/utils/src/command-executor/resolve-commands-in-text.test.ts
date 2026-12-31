import { describe, expect, test } from "bun:test"

import { resolveCommandsInText } from "./resolve-commands-in-text"

describe("resolveCommandsInText", () => {
  test("#given commands and text #when resolved #then each command is replaced where it stands, the same one twice too", async () => {
    expect(await resolveCommandsInText("a !`echo one` b !`echo two` c !`echo one`.")).toBe("a one b two c one.")
    expect(await resolveCommandsInText("no command")).toBe("no command")
  })

  test("#given an output and a referenced file that look like a command #when resolved #then they stay text", async () => {
    const printsCommand = "node -e \"console.log(String.fromCharCode(33, 96) + 'echo ran' + String.fromCharCode(96))\""
    const resolved = await resolveCommandsInText(`out: !\`${printsCommand}\` file: @x`, async (part) =>
      part.replace("@x", "!`echo ran`"),
    )
    expect(resolved).toBe("out: !`echo ran` file: !`echo ran`")
  })
})
