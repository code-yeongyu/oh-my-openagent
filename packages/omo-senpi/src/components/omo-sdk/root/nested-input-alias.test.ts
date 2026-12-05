import { expect, test } from "bun:test"
import { admitted, copiedInput } from "./assemble"

class Prompt {
  readonly message = "hello"
}

class Attachment {
  readonly path = "notes.txt"
}

for (const field of ["prompt", "message"] as const) {
  test(`#given threads.create's ${field} is a class value #then the snapshot refuses it`, async () => {
    expect(await admitted("threads.create", { [field]: new Prompt() })).toBeUndefined()
  })

  test(`#given threads.create's ${field} contains a class attachment #then the snapshot refuses it`, async () => {
    expect(
      await admitted("threads.create", { [field]: { message: "hello", attachments: [new Attachment()] } }),
    ).toBeUndefined()
  })

  test(`#given valid structured ${field} #then the snapshot reads fields once, copies containers and keeps bytes`, async () => {
    let outerReads = 0
    let messageReads = 0
    const bytes = new Uint8Array([1, 2, 3])
    const attachments = [{ name: "notes.txt", bytes }]
    const prompt = {
      get message() {
        messageReads += 1
        return "hello"
      },
      attachments,
    }
    const input = Object.defineProperty({}, field, {
      enumerable: true,
      get() {
        outerReads += 1
        return prompt
      },
    })

    const own = await admitted("threads.create", input)

    expect({ outerReads, messageReads }).toEqual({ outerReads: 1, messageReads: 1 })
    expect(own).toEqual({ prompt: { message: "hello", attachments } })
    expect(own?.prompt).not.toBe(prompt)
    const copied = own?.prompt
    if (typeof copied !== "object" || copied === null || !("attachments" in copied))
      throw new Error("Missing copied prompt")
    expect(copied.attachments).not.toBe(attachments)
    if (!Array.isArray(copied.attachments)) throw new Error("Missing copied attachments")
    expect(copied.attachments[0]).not.toBe(attachments[0])
    expect(copied.attachments[0]?.bytes).toBe(bytes)
  })
}

test("#given equivalent canonical and alias structured prompts #then admission returns one canonical prompt", async () => {
  const prompt = { message: "hello", attachments: [{ name: "notes.txt", bytes: new Uint8Array([1]) }] }
  const message = { attachments: [{ bytes: new Uint8Array([1]), name: "notes.txt" }], message: "hello" }

  expect(await admitted("threads.create", { prompt, message })).toEqual({ prompt })
})

test("#given distinct canonical and alias structured prompts #then admission refuses the conflict", async () => {
  expect(
    await admitted("threads.create", { prompt: { message: "first" }, message: { message: "second" } }),
  ).toBeUndefined()
})

test("#given both spellings share a prompt #then its changing getter is captured once", async () => {
  let reads = 0
  const prompt = {
    get message() {
      return ++reads === 1 ? "hello" : "changed"
    },
  }

  const own = await admitted("threads.create", { prompt, message: prompt })

  expect(reads).toBe(1)
  expect(own).toEqual({ prompt: { message: "hello" } })
  expect(own?.prompt).not.toBe(prompt)
})

test("#given a shared object first seen at an unknown path #then its structured path still refuses class children", async () => {
  const prompt = { message: "hello", attachments: [new Attachment()] }

  expect(await copiedInput("threads.create", { unknown: prompt, prompt, message: prompt })).toBeUndefined()
})

test("#given both spellings share a cyclic prompt #then the snapshot refuses the cycle", async () => {
  const prompt: Record<string, unknown> = { message: "hello" }
  prompt["attachments"] = [prompt]

  expect(await admitted("threads.create", { prompt, message: prompt })).toBeUndefined()
})
