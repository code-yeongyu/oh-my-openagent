import { expect, test } from "bun:test"
import { isRetryableModelError } from "./model-error-classifier"
import { isRuntimeFallbackRetryableError } from "./runtime-fallback-error-classifier"
import { isPureNetworkFailure } from "./runtime-fallback-error-shape"

const retryStatuses = [429, 500, 502, 503, 504]

test.each([
  "ECONNRESET",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "ENOTFOUND",
  "socket hang up",
  "fetch failed",
  "UND_ERR_SOCKET",
  "UND_ERR_CONNECT_TIMEOUT",
  "DNS resolution failed",
  "TLS handshake failed",
  "Client network socket disconnected before secure TLS connection was established",
  "The request to the provider for test/primary timed out. 2 retries failed.",
  "network error, retrying in 2 seconds",
])("#given a retryable transport failure %s #then neither fallback classifier switches models", (message) => {
  const error = { name: "ProviderConnectionError", message, isRetryable: true }
  expect(isPureNetworkFailure(error)).toBe(true)
  expect(isRetryableModelError(error)).toBe(false)
  expect(isRuntimeFallbackRetryableError(error, retryStatuses)).toBe(false)
})

test("reads the nested transport code under a generic SDK error", () => {
  const error = new Error("Request failed", { cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }) })
  expect(isPureNetworkFailure(error)).toBe(true)
})

test.each([
  { name: "APIError", message: "fetch failed: quota exceeded" },
  { name: "APIError", statusCode: 429, message: "socket hang up" },
  { name: "APIError", message: "HTTP 503 upstream connect error or disconnect/reset before headers" },
  { name: "ProviderModelNotFoundError", message: "fetch failed" },
])("#given a provider verdict with connection prose #then both fallback gates still allow the provider failure", (error) => {
  expect(isPureNetworkFailure(error)).toBe(false)
  expect(isRetryableModelError(error)).toBe(true)
  expect(isRuntimeFallbackRetryableError(error, retryStatuses)).toBe(true)
})

test("keeps a certificate error distinct from a transient handshake failure", () => {
  expect(isPureNetworkFailure("fetch failed: TLS certificate expired")).toBe(false)
})
