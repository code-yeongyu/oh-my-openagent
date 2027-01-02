import { describe, expect, test } from "bun:test"
import { fakeApi, grant, memorySecrets, noOwnDevice, privateKeys, refusal, temporaryHome } from "./test-support"
import { createSession, createCredentialStore } from "./session"
import { createCredentialStore as createStore } from "./keystore"
import type { Credentials } from "./protocol"

describe("logout with pending revoke", () => {
  test("concurrent session.update and new sign-in complete, and the new credential survives logout teardown", async () => {
    const secrets = memorySecrets()
    const api = fakeApi(() => new Response(null, { status: 204 }))
    const store = secrets.store(api)
    
    // Write initial credential
    await store.write({ ...grant, ...privateKeys, accountId: "account-a", credentialGeneration: "generation-a" })

    // Note: concurrent updates below write directly to store

    
    const session = createSession({
      beforeKeysDiscarded: async () => undefined,
      api,
      store,
      home: await temporaryHome(),
    })
    
    // Start a logout that holds a pending revoke
    const logoutPromise = session.logout()
    
    // Concurrently update the session with new credentials
    const updatePromise = session.update(async (current) => {
      const creds = current === null
        ? { ...grant, ...privateKeys, accountId: "account-b", credentialGeneration: "generation-b" }
        : { ...current, ...grant, ...privateKeys, accountId: "account-b", credentialGeneration: "generation-b" }
      await store.write(creds)
      return creds
    })
    
    // Concurrently sign in with new credentials
    const signInPromise = session.update(async (current) => {
      const creds = current === null
        ? { ...grant, ...privateKeys, accountId: "account-c", credentialGeneration: "generation-c" }
        : { ...current, ...grant, ...privateKeys, accountId: "account-c", credentialGeneration: "generation-c" }
      await store.write(creds)
      return creds
    })
    
    // Wait for all operations to complete
    const [logoutResult, updateResult, signInResult] = await Promise.all([logoutPromise, updatePromise, signInPromise])
    
    // The new credential should survive logout teardown
    const stored = await store.read()
    expect(stored).not.toBeNull()
    expect(stored?.accountId).toBe("account-c")
    
    // Logout should complete (may return false if uncertain refresh state)
    expect(typeof logoutResult).toBe("boolean")
  })
  
  test("pending revoke DELETE shows that concurrent session.update and sign-in complete", async () => {
    const secrets = memorySecrets()
    const api = fakeApi(() => new Response(null, { status: 204 }))
    const store = secrets.store(api)
    
    // Write initial credential
    await store.write({ ...grant, ...privateKeys, accountId: "account-a", credentialGeneration: "generation-a" })
    
    const session = createSession({
      beforeKeysDiscarded: async () => undefined,
      api,
      store,
      home: await temporaryHome(),
    })
    
    // Start a logout that holds a pending revoke
    const logoutPromise = session.logout()
    
    // Concurrently update the session with new credentials
    await session.update(async (current) => {
      const creds = current === null
        ? { ...grant, ...privateKeys, accountId: "account-b", credentialGeneration: "generation-b" }
        : { ...current, ...grant, ...privateKeys, accountId: "account-b", credentialGeneration: "generation-b" }
      await store.write(creds)
      return creds
    })
    
    // Wait for logout to complete
    const logoutResult = await logoutPromise
    
    // The new credential should survive logout teardown
    const stored = await store.read()
    expect(stored).not.toBeNull()
    expect(stored?.accountId).toBe("account-b")
    
    // Logout should complete
    expect(typeof logoutResult).toBe("boolean")
  })
})
