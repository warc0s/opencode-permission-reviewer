/**
 * Behavioral tests for the OpenCode event normalizer's defensive branches
 * (safety-critical module, 100% line coverage gate in scripts/check-coverage.ts).
 */
import { describe, expect, test } from "bun:test"
import {
  extractPermissionReply,
  extractPermissionRequest,
} from "../src/opencode/event-normalizer.ts"

function asked(properties: Record<string, unknown>): unknown {
  return {
    type: "permission.asked",
    properties: {
      id: "per_1",
      sessionID: "ses_main",
      permission: "bash",
      patterns: ["ls"],
      ...properties,
    },
  }
}

describe("extractPermissionRequest: optional fields", () => {
  test("a well-formed event keeps metadata, always and tool", () => {
    expect(
      extractPermissionRequest(
        asked({
          metadata: { command: "ls" },
          always: ["ls *"],
          tool: { messageID: "msg_1", callID: "call_1" },
        }),
      ),
    ).toEqual({
      id: "per_1",
      sessionID: "ses_main",
      permission: "bash",
      patterns: ["ls"],
      metadata: { command: "ls" },
      always: ["ls *"],
      tool: { messageID: "msg_1", callID: "call_1" },
    })
  })

  test.each([undefined, null, "command=ls", 7])(
    "metadata that is not an object normalizes to {} (%p)",
    (metadata) => {
      const result = extractPermissionRequest(asked({ metadata }))
      expect(result).toBeDefined()
      expect(result!.metadata).toEqual({})
    },
  )

  test.each([undefined, null, "ls *", { 0: "ls *" }])(
    "always that is not an array normalizes to [] (%p)",
    (always) => {
      const result = extractPermissionRequest(asked({ always }))
      expect(result).toBeDefined()
      expect(result!.always).toEqual([])
    },
  )

  test("non-string entries in always are dropped, strings kept", () => {
    expect(extractPermissionRequest(asked({ always: ["ls *", 3, null] }))!.always).toEqual(["ls *"])
  })

  test.each([
    ["absent", undefined],
    ["null", null],
    ["a string", "msg_1/call_1"],
    ["missing callID", { messageID: "msg_1" }],
    ["missing messageID", { callID: "call_1" }],
    ["non-string ids", { messageID: 1, callID: 2 }],
  ])("a %s tool reference is omitted, not partially copied", (_label, tool) => {
    const result = extractPermissionRequest(asked({ tool }))
    expect(result).toBeDefined()
    expect(Object.hasOwn(result!, "tool")).toBe(false)
  })
})

describe("extractPermissionReply: properties shape", () => {
  test("a well-formed reply yields the request id", () => {
    expect(
      extractPermissionReply({
        type: "permission.replied",
        properties: { sessionID: "ses_main", requestID: "per_1", response: "once" },
      }),
    ).toEqual({ requestID: "per_1" })
  })

  test.each([undefined, null, "per_1", 42])(
    "a reply whose properties are not an object is ignored (%p)",
    (properties) => {
      expect(extractPermissionReply({ type: "permission.replied", properties })).toBeUndefined()
    },
  )

  test.each([
    { requestID: "per_1" },
    { sessionID: 1, requestID: "per_1" },
    { sessionID: "ses_main" },
    { sessionID: "ses_main", requestID: 1 },
  ])("a reply without string sessionID and requestID is ignored %#", (properties) => {
    expect(extractPermissionReply({ type: "permission.replied", properties })).toBeUndefined()
  })
})
