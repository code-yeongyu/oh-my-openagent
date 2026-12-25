// Hermes-parity reimplementation (Nous Research Hermes Agent, MIT).
// Source behavior: hermes-agent plugins/platforms/<id>/adapter.py +
// plugin.yaml for the exact 21 platform dirs (a2a, bluebubbles, buzz,
// discord, email, google_chat, irc, line, matrix, mattermost, ntfy,
// photon, raft, signal, simplex, slack, sms, teams, telegram,
// whatsapp, whatsapp_cloud), each read from its plugin.yaml
// requires_env table for secret-ref names and its adapter capability
// surface for ops. Transport contracts come from
// gateway/platform_adapter.py via hermes-gateway-core.ts. The discord
// adapter backs the W5 hermes-tools-a2a.ts shells: its service object
// is callable through the W5 invokeService convention under the exact
// service keys "hermes-discord-service" and "hermes-a2a-service".
// W8 rows H568-H588 (S5-P01..P21). Normalization/rendering are proven
// over fixture payloads; live connect requires an injected transport
// dep and refuses by exact transport/ref name (no SDK, no network).

import { defineFeature, type FeatureContext, type MicroFeature } from "../kernel/micro-feature.ts"
import {
  connectGatewayAdapter,
  GatewayPlatformRegistry,
  type GatewayConnectDeps,
  type GatewayConnectResult,
  type GatewayPlatformAdapterDef,
  type GatewayTransport,
  type NormalizedInbound,
  type NormalizedOutbound,
} from "./hermes-gateway-core.ts"

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function rec(value: unknown): Record<string, unknown> {
  return isRecord(value) ? value : {}
}

function strOf(value: unknown): string {
  return typeof value === "string" ? value : value === undefined || value === null ? "" : String(value)
}

function numOf(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function baseInbound(partial: Partial<NormalizedInbound> & { platform: string; platformMessageId: string; chatId: string; userId: string; text: string }): NormalizedInbound {
  return {
    chatType: "dm",
    type: "text",
    media: [],
    receivedAtMs: 0,
    ...partial,
  }
}

function defaultDedupeKey(event: NormalizedInbound): string {
  return `${String(event.platform)}:${event.platformMessageId}`
}

interface PlatformSpec {
  id: string
  label: string
  transportName: string
  secretRefNames: readonly string[]
  capabilities: GatewayPlatformAdapterDef["capabilities"]
  ops: readonly string[]
  maxMessageLength: number
  normalize: (payload: unknown) => NormalizedInbound | null
  render: (outbound: NormalizedOutbound) => unknown
}

function defineAdapter(spec: PlatformSpec): GatewayPlatformAdapterDef {
  return {
    id: spec.id,
    label: spec.label,
    transportName: spec.transportName,
    secretRefNames: spec.secretRefNames,
    capabilities: spec.capabilities,
    ops: spec.ops,
    maxMessageLength: spec.maxMessageLength,
    supportsCodeBlocks: spec.capabilities.includes("code_blocks"),
    supportsStatusText: spec.capabilities.includes("status_text"),
    supportsAsyncDelivery: spec.capabilities.includes("async_delivery"),
    normalize: spec.normalize,
    render: spec.render,
    dedupeKey: defaultDedupeKey,
  }
}

// ---------------------------------------------------------------------------
// The 21 adapters (S5-P01..P21), order matches the slice census
// ---------------------------------------------------------------------------

const a2aAdapter = defineAdapter({
  id: "a2a",
  label: "A2A",
  transportName: "transport:a2a-http",
  secretRefNames: ["A2A_BEARER_TOKEN"],
  capabilities: ["text", "typing"],
  ops: ["post", "read_history"],
  maxMessageLength: 100000,
  normalize(payload) {
    const root = rec(payload)
    const message = rec(root["message"] ?? rec(root["params"])["message"] ?? root)
    const parts = Array.isArray(message["parts"]) ? (message["parts"] as unknown[]) : []
    const text = parts
      .map((p) => (isRecord(p) && p["kind"] === "text" ? strOf(p["text"]) : ""))
      .filter((t) => t !== "")
      .join("\n")
    const id = strOf(message["messageId"] ?? root["id"]) || strOf(root["taskId"])
    if (id === "") return null
    return baseInbound({
      platform: "a2a",
      platformMessageId: id,
      chatId: strOf(message["contextId"] ?? root["contextId"]) || "a2a-peer",
      userId: strOf(message["role"]) || "peer",
      text,
      platformUpdateId: strOf(root["id"]) || undefined,
    })
  },
  render(outbound) {
    return {
      jsonrpc: "2.0",
      method: "tasks/send",
      params: { message: { role: "user", parts: [{ kind: "text", text: outbound.text }] } },
    }
  },
})

const bluebubblesAdapter = defineAdapter({
  id: "bluebubbles",
  label: "BlueBubbles",
  transportName: "transport:bluebubbles-rest",
  secretRefNames: ["BLUEBUBBLES_PASSWORD"],
  capabilities: ["text", "typing", "media_upload", "voice", "thread"],
  ops: ["post", "typing", "read_receipt"],
  maxMessageLength: 10000,
  normalize(payload) {
    const root = rec(payload)
    if (root["isFromMe"] === true) return null
    const id = strOf(root["guid"] ?? root["messageGuid"])
    if (id === "") return null
    const sender = rec(root["sender"])
    const chat = rec(root["chat"])
    return baseInbound({
      platform: "bluebubbles",
      platformMessageId: id,
      chatId: strOf(chat["guid"] ?? root["chatGuid"]),
      userId: strOf(sender["address"] ?? root["from"]),
      text: strOf(root["text"] ?? root["message"]),
      chatType: Array.isArray(root["chats"]) && (root["chats"] as unknown[]).length > 1 ? "group" : "dm",
    })
  },
  render(outbound) {
    return { chatGuid: outbound.chatId, tempGuid: "temp", message: outbound.text, method: "apple-script" }
  },
})

const buzzAdapter = defineAdapter({
  id: "buzz",
  label: "Buzz",
  transportName: "transport:buzz-cli",
  secretRefNames: ["BUZZ_PRIVATE_KEY"],
  capabilities: ["text", "edit", "typing", "media_upload", "voice", "video", "image", "document", "reactions"],
  ops: ["post", "edit", "upload", "thread"],
  maxMessageLength: 10000,
  normalize(payload) {
    const root = rec(payload)
    const id = strOf(root["id"] ?? root["event_id"])
    if (id === "") return null
    return baseInbound({
      platform: "buzz",
      platformMessageId: id,
      chatId: strOf(root["channel_id"] ?? root["channel"]),
      userId: strOf(root["pubkey"] ?? root["npub"] ?? root["author"]),
      text: strOf(root["body"] ?? root["content"] ?? root["text"]),
      chatType: strOf(root["channel_type"]) === "dm" ? "dm" : "group",
    })
  },
  render(outbound) {
    return { channel_id: outbound.chatId, content: outbound.text, thread_id: outbound.threadId ?? null }
  },
})

const discordAdapter = defineAdapter({
  id: "discord",
  label: "Discord",
  transportName: "transport:discord-gateway",
  secretRefNames: ["DISCORD_BOT_TOKEN"],
  capabilities: ["text", "edit", "delete", "typing", "presence", "media_upload", "voice", "thread", "reactions", "clarify_card", "approval_card", "choice_picker", "model_picker", "code_blocks"],
  ops: ["post", "edit", "upload", "thread", "presence", "typing"],
  maxMessageLength: 2000,
  normalize(payload) {
    const root = rec(payload)
    const author = rec(root["author"])
    const id = strOf(root["id"])
    if (id === "") return null
    const guildId = strOf(root["guild_id"])
    return baseInbound({
      platform: "discord",
      platformMessageId: id,
      chatId: strOf(root["channel_id"]),
      threadId: strOf(root["thread_id"]) || undefined,
      userId: strOf(author["id"] ?? root["user_id"]),
      text: strOf(root["content"] ?? root["text"]),
      chatType: guildId === "" ? "dm" : "group",
      replyToMessageId: strOf(rec(root["referenced_message"])["id"]) || undefined,
    })
  },
  render(outbound) {
    return {
      channel_id: outbound.chatId,
      content: outbound.text,
      message_reference: outbound.replyToMessageId ? { message_id: outbound.replyToMessageId } : undefined,
      thread_id: outbound.threadId ?? undefined,
    }
  },
})

const emailAdapter = defineAdapter({
  id: "email",
  label: "Email",
  transportName: "transport:email-smtp",
  secretRefNames: ["EMAIL_PASSWORD"],
  capabilities: ["text", "media_upload", "image", "document", "thread"],
  ops: ["post", "thread"],
  maxMessageLength: 100000,
  normalize(payload) {
    const root = rec(payload)
    const id = strOf(root["message_id"] ?? root["Message-ID"] ?? root["id"])
    if (id === "") return null
    const from = strOf(root["from"] ?? root["From"])
    const subject = strOf(root["subject"] ?? root["Subject"])
    return baseInbound({
      platform: "email",
      platformMessageId: id,
      chatId: subject.replace(/^Re:\s*/i, "").trim() || from,
      userId: from,
      text: strOf(root["body"] ?? root["text"] ?? root["snippet"]),
      chatType: "dm",
    })
  },
  render(outbound) {
    const subject = outbound.chatId.includes("@") ? "Re: (no subject)" : `Re: ${outbound.chatId}`
    return { to: outbound.chatId.includes("@") ? outbound.chatId : undefined, subject, body: outbound.text }
  },
})

const googleChatAdapter = defineAdapter({
  id: "google_chat",
  label: "Google Chat",
  transportName: "transport:google-chat-rest",
  secretRefNames: ["GOOGLE_CHAT_SERVICE_ACCOUNT_JSON"],
  capabilities: ["text", "edit", "typing", "media_upload", "voice", "video", "image", "document", "animation", "clarify_card"],
  ops: ["post", "edit", "upload", "thread"],
  maxMessageLength: 4000,
  normalize(payload) {
    const root = rec(payload)
    const message = rec(root["message"] ?? root)
    const id = strOf(message["name"])
    if (id === "") return null
    const thread = rec(message["thread"])
    return baseInbound({
      platform: "google_chat",
      platformMessageId: id,
      chatId: strOf(thread["name"] ?? rec(message["space"])["name"]),
      userId: strOf(rec(message["sender"])["name"]),
      text: strOf(message["text"]),
      chatType: "group",
    })
  },
  render(outbound) {
    return { text: outbound.text, thread: { name: outbound.threadId ?? outbound.chatId } }
  },
})

const ircAdapter = defineAdapter({
  id: "irc",
  label: "IRC",
  transportName: "transport:irc-socket",
  secretRefNames: ["IRC_SERVER_PASSWORD"],
  capabilities: ["text", "typing"],
  ops: ["post"],
  maxMessageLength: 512,
  normalize(payload) {
    const root = rec(payload)
    const id = strOf(root["id"]) || `${strOf(root["target"])}:${strOf(root["nick"])}:${strOf(root["ts"])}`
    const nick = strOf(root["nick"] ?? root["from"])
    if (nick === "") return null
    const target = strOf(root["target"] ?? root["channel"])
    return baseInbound({
      platform: "irc",
      platformMessageId: id,
      chatId: target,
      userId: nick,
      text: strOf(root["text"] ?? root["message"]),
      chatType: target.startsWith("#") ? "group" : "dm",
    })
  },
  render(outbound) {
    return { target: outbound.chatId, message: outbound.text }
  },
})

const lineAdapter = defineAdapter({
  id: "line",
  label: "LINE",
  transportName: "transport:line-webhook",
  secretRefNames: ["LINE_CHANNEL_ACCESS_TOKEN"],
  capabilities: ["text", "typing", "media_upload", "voice", "image", "video"],
  ops: ["post", "reply"],
  maxMessageLength: 5000,
  normalize(payload) {
    const root = rec(payload)
    const events = Array.isArray(root["events"]) ? (root["events"] as unknown[]) : [root]
    const first = rec(events[0])
    const message = rec(first["message"])
    const id = strOf(message["id"])
    if (id === "") return null
    const source = rec(first["source"])
    const chatId = strOf(source["groupId"] ?? source["roomId"] ?? source["userId"])
    return baseInbound({
      platform: "line",
      platformMessageId: id,
      chatId,
      userId: strOf(source["userId"]),
      text: strOf(message["text"]),
      type: strOf(message["type"]) === "image" ? "photo" : strOf(message["type"]) === "audio" ? "audio" : "text",
      chatType: source["groupId"] ? "group" : "dm",
      promptResponse: strOf(first["replyToken"]) || undefined,
    })
  },
  render(outbound) {
    return { to: outbound.chatId, messages: [{ type: "text", text: outbound.text }] }
  },
})

const matrixAdapter = defineAdapter({
  id: "matrix",
  label: "Matrix",
  transportName: "transport:matrix-mautrix",
  secretRefNames: ["MATRIX_ACCESS_TOKEN"],
  capabilities: ["text", "edit", "typing", "media_upload", "voice", "thread", "reactions", "model_picker", "choice_picker", "code_blocks"],
  ops: ["post", "edit", "upload", "thread", "typing"],
  maxMessageLength: 65536,
  normalize(payload) {
    const root = rec(payload)
    const event = rec(root["event"] ?? root)
    const id = strOf(event["event_id"])
    if (id === "") return null
    const content = rec(event["content"])
    const relates = rec(rec(content["m.relates_to"])["m.in_reply_to"])
    return baseInbound({
      platform: "matrix",
      platformMessageId: id,
      chatId: strOf(event["room_id"]),
      userId: strOf(event["sender"]),
      text: strOf(content["body"]),
      chatType: "group",
      replyToMessageId: strOf(relates["event_id"]) || undefined,
    })
  },
  render(outbound) {
    return {
      room_id: outbound.chatId,
      txn_id: `hermes-${Date.now()}`,
      content: { msgtype: "m.text", body: outbound.text },
    }
  },
})

const mattermostAdapter = defineAdapter({
  id: "mattermost",
  label: "Mattermost",
  transportName: "transport:mattermost-rest",
  secretRefNames: ["MATTERMOST_TOKEN"],
  capabilities: ["text", "edit", "typing", "media_upload", "voice", "thread"],
  ops: ["post", "edit", "upload", "thread"],
  maxMessageLength: 16383,
  normalize(payload) {
    const root = rec(payload)
    const post = rec(root["post"] ?? root)
    const id = strOf(post["id"])
    if (id === "") return null
    return baseInbound({
      platform: "mattermost",
      platformMessageId: id,
      chatId: strOf(post["channel_id"]),
      threadId: strOf(post["root_id"]) || undefined,
      userId: strOf(post["user_id"]),
      text: strOf(post["message"]),
      chatType: "group",
    })
  },
  render(outbound) {
    return { channel_id: outbound.chatId, message: outbound.text, root_id: outbound.threadId ?? undefined }
  },
})

const ntfyAdapter = defineAdapter({
  id: "ntfy",
  label: "ntfy",
  transportName: "transport:ntfy-http",
  secretRefNames: ["NTFY_TOKEN"],
  capabilities: ["text"],
  ops: ["post"],
  maxMessageLength: 4096,
  normalize(payload) {
    const root = rec(payload)
    const id = strOf(root["id"])
    const topic = strOf(root["topic"])
    if (id === "" || topic === "") return null
    return baseInbound({
      platform: "ntfy",
      platformMessageId: id,
      chatId: topic,
      userId: topic,
      text: strOf(root["message"]),
      chatType: "dm",
    })
  },
  render(outbound) {
    return { topic: outbound.chatId, message: outbound.text }
  },
})

const photonAdapter = defineAdapter({
  id: "photon",
  label: "Photon",
  transportName: "transport:photon-sidecar",
  secretRefNames: ["PHOTON_PROJECT_SECRET"],
  capabilities: ["text", "typing", "media_upload", "voice", "image", "document", "video", "animation", "clarify_card", "reactions", "code_blocks"],
  ops: ["post", "upload", "typing"],
  maxMessageLength: 10000,
  normalize(payload) {
    const root = rec(payload)
    const id = strOf(root["id"] ?? root["messageId"])
    if (id === "") return null
    return baseInbound({
      platform: "photon",
      platformMessageId: id,
      chatId: strOf(root["conversationId"] ?? root["chatId"]),
      userId: strOf(root["senderId"] ?? root["sender"]),
      text: strOf(root["text"] ?? root["body"]),
      chatType: "dm",
    })
  },
  render(outbound) {
    return { conversationId: outbound.chatId, text: outbound.text }
  },
})

const raftAdapter = defineAdapter({
  id: "raft",
  label: "Raft",
  transportName: "transport:raft-wake",
  secretRefNames: [],
  capabilities: ["text"],
  ops: ["wake"],
  maxMessageLength: 10000,
  normalize(payload) {
    const root = rec(payload)
    const profile = strOf(root["profile"] ?? root["RAFT_PROFILE"])
    const id = strOf(root["id"] ?? root["hint_id"])
    if (id === "" || profile === "") return null
    return baseInbound({
      platform: "raft",
      platformMessageId: id,
      chatId: profile,
      userId: profile,
      text: strOf(root["hint"] ?? root["text"]),
      chatType: "dm",
    })
  },
  render(outbound) {
    // Raft sends are CLI-owned; the adapter never touches bodies (S5-P13).
    return { wake: true, profile: outbound.chatId }
  },
})

const signalAdapter = defineAdapter({
  id: "signal",
  label: "Signal",
  transportName: "transport:signal-cli",
  secretRefNames: [],
  capabilities: ["text", "typing", "media_upload", "image", "document", "video", "voice", "reactions"],
  ops: ["post", "upload", "typing"],
  maxMessageLength: 4000,
  normalize(payload) {
    const root = rec(payload)
    const envelope = rec(root["envelope"] ?? root)
    const dataMessage = rec(envelope["dataMessage"] ?? root["dataMessage"] ?? root)
    const id = strOf(root["id"] ?? envelope["timestamp"] ?? dataMessage["timestamp"])
    if (id === "") return null
    const groupInfo = rec(dataMessage["groupInfo"])
    const source = strOf(envelope["source"] ?? root["source"] ?? root["from"])
    return baseInbound({
      platform: "signal",
      platformMessageId: id,
      chatId: strOf(groupInfo["groupId"] ?? source),
      userId: source,
      text: strOf(dataMessage["message"] ?? root["text"]),
      chatType: strOf(groupInfo["groupId"]) !== "" ? "group" : "dm",
    })
  },
  render(outbound) {
    return { recipient: outbound.chatId, message: outbound.text }
  },
})

const simplexAdapter = defineAdapter({
  id: "simplex",
  label: "SimpleX",
  transportName: "transport:simplex-ws",
  secretRefNames: [],
  capabilities: ["text", "typing", "media_upload", "voice", "image", "document", "video"],
  ops: ["post", "upload", "typing"],
  maxMessageLength: 10000,
  normalize(payload) {
    const root = rec(payload)
    const chatItem = rec(root["chatItem"] ?? root)
    const content = rec(chatItem["content"] ?? root["content"] ?? root)
    const id = strOf(chatItem["chatItemId"] ?? root["id"])
    if (id === "") return null
    const contactId = strOf(rec(root["contact"])["contactId"] ?? root["contactId"])
    return baseInbound({
      platform: "simplex",
      platformMessageId: id,
      chatId: contactId,
      userId: contactId,
      text: strOf(content["text"] ?? root["text"]),
      chatType: "dm",
    })
  },
  render(outbound) {
    return { contactId: outbound.chatId, text: outbound.text }
  },
})

const slackAdapter = defineAdapter({
  id: "slack",
  label: "Slack",
  transportName: "transport:slack-socket-mode",
  secretRefNames: ["SLACK_BOT_TOKEN"],
  capabilities: ["text", "edit", "delete", "typing", "draft", "presence", "media_upload", "thread", "reactions", "clarify_card", "approval_card", "model_picker", "choice_picker", "status_text", "code_blocks"],
  ops: ["post", "edit", "upload", "thread", "draft", "presence"],
  maxMessageLength: 40000,
  normalize(payload) {
    const root = rec(payload)
    const event = rec(root["event"] ?? root)
    const ts = strOf(event["ts"])
    const eventId = strOf(root["event_id"]) || ts
    if (eventId === "" || event["type"] !== "message") return null
    return baseInbound({
      platform: "slack",
      platformMessageId: eventId,
      chatId: strOf(event["channel"]),
      threadId: strOf(event["thread_ts"]) && strOf(event["thread_ts"]) !== ts ? strOf(event["thread_ts"]) : undefined,
      userId: strOf(event["user"]),
      text: strOf(event["text"]),
      chatType: strOf(event["channel_type"]) === "im" ? "dm" : "group",
      replyToMessageId: strOf(event["thread_ts"]) || ts,
    })
  },
  render(outbound) {
    return { channel: outbound.chatId, text: outbound.text, thread_ts: outbound.threadId ?? undefined }
  },
})

const smsAdapter = defineAdapter({
  id: "sms",
  label: "SMS",
  transportName: "transport:twilio-rest",
  secretRefNames: ["TWILIO_AUTH_TOKEN"],
  capabilities: ["text"],
  ops: ["post"],
  maxMessageLength: 1600,
  normalize(payload) {
    const root = rec(payload)
    const id = strOf(root["MessageSid"] ?? root["id"])
    const from = strOf(root["From"] ?? root["from"])
    if (id === "" || from === "") return null
    return baseInbound({
      platform: "sms",
      platformMessageId: id,
      chatId: from,
      userId: from,
      text: strOf(root["Body"] ?? root["text"]),
      chatType: "dm",
    })
  },
  render(outbound) {
    return { to: outbound.chatId, body: outbound.text.replace(/[*_`#]/g, "") }
  },
})

const teamsAdapter = defineAdapter({
  id: "teams",
  label: "Teams",
  transportName: "transport:teams-botframework",
  secretRefNames: ["TEAMS_CLIENT_SECRET"],
  capabilities: ["text", "typing", "media_upload", "voice", "image", "document", "video", "approval_card"],
  ops: ["post", "upload", "typing"],
  maxMessageLength: 28000,
  normalize(payload) {
    const root = rec(payload)
    const id = strOf(root["id"])
    if (id === "") return null
    const conversation = rec(root["conversation"])
    const from = rec(root["from"])
    return baseInbound({
      platform: "teams",
      platformMessageId: id,
      chatId: strOf(conversation["id"]),
      userId: strOf(from["id"]),
      text: strOf(root["text"]).replace(/<[^>]+>/g, ""),
      chatType: "group",
    })
  },
  render(outbound) {
    return { conversationId: outbound.chatId, text: outbound.text, type: "message" }
  },
})

const telegramAdapter = defineAdapter({
  id: "telegram",
  label: "Telegram",
  transportName: "transport:telegram-poll",
  secretRefNames: ["TELEGRAM_BOT_TOKEN"],
  capabilities: ["text", "edit", "delete", "typing", "media_upload", "voice", "video", "image", "document", "thread", "topic", "clarify_card", "model_picker", "choice_picker", "code_blocks"],
  ops: ["post", "edit", "upload", "thread", "topic"],
  maxMessageLength: 4096,
  normalize(payload) {
    const root = rec(payload)
    const updateId = numOf(root["update_id"])
    const message = rec(root["message"] ?? root["edited_message"])
    const messageId = message["message_id"]
    if (typeof messageId !== "number" && strOf(messageId) === "") return null
    const chat = rec(message["chat"])
    const from = rec(message["from"])
    const chatTypeRaw = strOf(chat["type"])
    return baseInbound({
      platform: "telegram",
      platformMessageId: strOf(messageId),
      chatId: strOf(chat["id"]),
      threadId: strOf(message["message_thread_id"] ?? message["direct_messages_topic_id"]) || undefined,
      userId: strOf(from["id"]),
      text: strOf(message["text"] ?? message["caption"]),
      type: message["voice"] ? "voice" : message["photo"] ? "photo" : message["document"] ? "document" : "text",
      chatType: chatTypeRaw === "private" ? "dm" : chatTypeRaw === "channel" ? "channel" : "group",
      replyToMessageId: strOf(rec(message["reply_to_message"])["message_id"]) || undefined,
      platformUpdateId: updateId,
    })
  },
  render(outbound) {
    return {
      chat_id: outbound.chatId,
      text: outbound.text,
      message_thread_id: outbound.threadId ? Number(outbound.threadId) || outbound.threadId : undefined,
      reply_to_message_id: outbound.replyToMessageId ? Number(outbound.replyToMessageId) || outbound.replyToMessageId : undefined,
    }
  },
})

const whatsappAdapter = defineAdapter({
  id: "whatsapp",
  label: "WhatsApp",
  transportName: "transport:whatsapp-bridge",
  secretRefNames: [],
  capabilities: ["text", "edit", "typing", "media_upload", "voice", "image", "document", "video", "clarify_card"],
  ops: ["post", "edit", "upload", "typing"],
  maxMessageLength: 65536,
  normalize(payload) {
    const root = rec(payload)
    const key = rec(root["key"])
    const id = strOf(key["id"])
    if (id === "") return null
    const remoteJid = strOf(key["remoteJid"])
    const message = rec(root["message"])
    return baseInbound({
      platform: "whatsapp",
      platformMessageId: id,
      chatId: remoteJid,
      userId: remoteJid,
      text: strOf(message["conversation"] ?? rec(message["extendedTextMessage"])["text"]),
      chatType: remoteJid.endsWith("@g.us") ? "group" : "dm",
    })
  },
  render(outbound) {
    return { to: outbound.chatId, text: outbound.text }
  },
})

const whatsappCloudAdapter = defineAdapter({
  id: "whatsapp_cloud",
  label: "WhatsApp Cloud",
  transportName: "transport:whatsapp-cloud-graph",
  secretRefNames: ["WHATSAPP_CLOUD_ACCESS_TOKEN"],
  capabilities: ["text", "edit", "typing", "media_upload", "voice", "image", "document", "video", "clarify_card"],
  ops: ["post", "edit", "upload", "typing"],
  maxMessageLength: 65536,
  normalize(payload) {
    const root = rec(payload)
    const entry = rec((Array.isArray(root["entry"]) ? rec((root["entry"] as unknown[])[0]) : root))
    const changes = Array.isArray(entry["changes"]) ? (entry["changes"] as unknown[]) : []
    const value = rec(rec(changes[0])["value"])
    const messages = Array.isArray(value["messages"]) ? (value["messages"] as unknown[]) : []
    const message = rec(messages[0])
    const id = strOf(message["id"])
    if (id === "") return null
    const from = strOf(message["from"])
    return baseInbound({
      platform: "whatsapp_cloud",
      platformMessageId: id,
      chatId: from,
      userId: from,
      text: strOf(rec(message["text"])["body"]),
      chatType: "dm",
    })
  },
  render(outbound) {
    return { messaging_product: "whatsapp", to: outbound.chatId, type: "text", text: { body: outbound.text } }
  },
})

export const GATEWAY_PLATFORM_ADAPTERS: readonly GatewayPlatformAdapterDef[] = [
  a2aAdapter,
  bluebubblesAdapter,
  buzzAdapter,
  discordAdapter,
  emailAdapter,
  googleChatAdapter,
  ircAdapter,
  lineAdapter,
  matrixAdapter,
  mattermostAdapter,
  ntfyAdapter,
  photonAdapter,
  raftAdapter,
  signalAdapter,
  simplexAdapter,
  slackAdapter,
  smsAdapter,
  teamsAdapter,
  telegramAdapter,
  whatsappAdapter,
  whatsappCloudAdapter,
]

export function getGatewayPlatformAdapter(id: string): GatewayPlatformAdapterDef | undefined {
  return GATEWAY_PLATFORM_ADAPTERS.find((a) => a.id === id)
}

export function createGatewayPlatformRegistry(): GatewayPlatformRegistry {
  const registry = new GatewayPlatformRegistry()
  for (const def of GATEWAY_PLATFORM_ADAPTERS) {
    registry.register({ def, requiredEnv: def.secretRefNames, maxMessageLength: def.maxMessageLength })
  }
  return registry
}

/** Live connect over an injected transport; refuses by exact transport/ref name (P01..P21). */
export async function connectGatewayPlatform(
  platformId: string,
  deps: { transports?: Partial<Record<string, GatewayTransport>> } & GatewayConnectDeps,
): Promise<GatewayConnectResult> {
  const def = getGatewayPlatformAdapter(platformId)
  if (def === undefined) {
    return {
      ok: false,
      code: "gateway_platform_unknown",
      error: `gateway_platform_unknown: '${platformId}' is not one of the 21 platform adapters`,
      state: "disconnected",
    }
  }
  return connectGatewayAdapter(def, { ...deps, transport: deps.transports?.[platformId] ?? deps.transport })
}

// ---------------------------------------------------------------------------
// Discord service backing the W5 shells (discord / discord_admin)
// ---------------------------------------------------------------------------

export const HERMES_DISCORD_SERVICE_KEY = "hermes-discord-service" as const
export const HERMES_A2A_SERVICE_KEY = "hermes-a2a-service" as const
export const HERMES_MESSAGE_AGENT_ROSTER_KEY = "hermes-message-agent-roster" as const
export const HERMES_MESSAGE_AGENT_DISPATCH_KEY = "hermes-message-agent-dispatch" as const

export const DISCORD_CORE_ACTIONS = ["fetch_messages", "search_members", "create_thread"] as const
export const DISCORD_ADMIN_ACTIONS = [
  "list_guilds", "list_channels", "create_channel", "delete_channel", "list_roles", "create_role",
  "delete_role", "pin_message", "unpin_message", "assign_role", "remove_role", "member_info",
] as const

export interface HermesDiscordExecutor {
  (action: string, args: Record<string, unknown>): Promise<unknown>
}

function discordRefusal(code: string, tool: string): Record<string, unknown> {
  return {
    ok: false,
    code,
    error: `${code}: tool '${tool}' requires the injected dep '${HERMES_DISCORD_SERVICE_KEY}'; none was provided, so the call is refused instead of inventing output`,
    tool,
    missingDep: HERMES_DISCORD_SERVICE_KEY,
  }
}

/**
 * Discord service object for the W5 shell convention: methods keyed by
 * tool name plus execute/run dispatch on args.action. Action sets are
 * validated (core trio vs admin 12) before the executor dep runs.
 */
export function createHermesDiscordService(deps: { executor?: HermesDiscordExecutor } = {}): Record<string, unknown> {
  const run = async (tool: "discord" | "discord_admin", args: Record<string, unknown>): Promise<unknown> => {
    const action = typeof args["action"] === "string" ? (args["action"] as string) : ""
    const allowed = tool === "discord" ? DISCORD_CORE_ACTIONS : DISCORD_ADMIN_ACTIONS
    if (!(allowed as readonly string[]).includes(action)) {
      return { ok: false, code: "discord_action_invalid", error: `discord_action_invalid: action '${action}' is not in the ${tool} action set`, tool }
    }
    if (deps.executor === undefined) return discordRefusal(tool === "discord" ? "hermes_discord_service_missing" : "hermes_discord_admin_service_missing", tool)
    return deps.executor(action, args)
  }
  return {
    discord: (args: Record<string, unknown>) => run("discord", args),
    discord_admin: (args: Record<string, unknown>) => run("discord_admin", args),
    execute: (args: Record<string, unknown>) => run(typeof args["action"] === "string" && (DISCORD_ADMIN_ACTIONS as readonly string[]).includes(args["action"] as string) ? "discord_admin" : "discord", args),
    run: (args: Record<string, unknown>) => run(typeof args["action"] === "string" && (DISCORD_ADMIN_ACTIONS as readonly string[]).includes(args["action"] as string) ? "discord_admin" : "discord", args),
  }
}

// ---------------------------------------------------------------------------
// A2A service backing the W5 shells (a2a_discover/call/list/history/orchestrate)
// ---------------------------------------------------------------------------

export interface HermesA2aPeerCard {
  name: string
  url: string
  skills?: readonly string[]
  capabilities?: readonly string[]
}

export interface HermesA2aPeerTransport {
  discover: (url: string) => Promise<HermesA2aPeerCard>
  call: (peer: HermesA2aPeerCard | string, message: string, contextId?: string) => Promise<{ text: string; contextId: string }>
  listPeers: () => Promise<readonly HermesA2aPeerCard[]>
  history: (contextId: string, limit: number) => Promise<readonly unknown[]>
}

export const A2A_ORCHESTRATE_MAX_PEERS = 6

function a2aRefusal(tool: string): Record<string, unknown> {
  return {
    ok: false,
    code: "hermes_a2a_service_missing",
    error: `hermes_a2a_service_missing: tool '${tool}' requires the injected dep '${HERMES_A2A_SERVICE_KEY}'; none was provided, so the call is refused instead of inventing output`,
    tool,
    missingDep: HERMES_A2A_SERVICE_KEY,
  }
}

export function createHermesA2aService(deps: { transport?: HermesA2aPeerTransport } = {}): Record<string, unknown> {
  const transport = deps.transport
  const discover = async (args: Record<string, unknown>): Promise<unknown> => {
    if (transport === undefined) return a2aRefusal("a2a_discover")
    const url = typeof args["url"] === "string" ? (args["url"] as string) : ""
    if (url === "") return { ok: false, code: "missing_argument", error: "a2a_discover requires a url", tool: "a2a_discover" }
    return transport.discover(url)
  }
  const call = async (args: Record<string, unknown>): Promise<unknown> => {
    if (transport === undefined) return a2aRefusal("a2a_call")
    const agent = typeof args["agent"] === "string" ? (args["agent"] as string) : ""
    const message = typeof args["message"] === "string" ? (args["message"] as string) : ""
    if (agent === "" || message === "") return { ok: false, code: "missing_argument", error: "a2a_call requires agent and message", tool: "a2a_call" }
    const peers = await transport.listPeers()
    const peer = peers.find((p) => p.name === agent || p.url === agent) ?? agent
    const contextId = typeof args["context_id"] === "string" ? (args["context_id"] as string) : undefined
    return transport.call(peer, message, contextId)
  }
  const list = async (): Promise<unknown> => {
    if (transport === undefined) return a2aRefusal("a2a_list")
    const peers = await transport.listPeers()
    return { peers: [...peers] }
  }
  const history = async (args: Record<string, unknown>): Promise<unknown> => {
    if (transport === undefined) return a2aRefusal("a2a_history")
    const contextId = typeof args["context_id"] === "string" ? (args["context_id"] as string) : ""
    if (contextId === "") return { ok: false, code: "missing_argument", error: "a2a_history requires context_id", tool: "a2a_history" }
    const limitRaw = typeof args["limit"] === "number" ? (args["limit"] as number) : 50
    const limit = Math.min(200, Math.max(1, Math.floor(limitRaw)))
    const messages = await transport.history(contextId, limit)
    return { context_id: contextId, messages: [...messages] }
  }
  const orchestrate = async (args: Record<string, unknown>): Promise<unknown> => {
    if (transport === undefined) return a2aRefusal("a2a_orchestrate")
    const capability = typeof args["capability"] === "string" ? (args["capability"] as string) : ""
    const message = typeof args["message"] === "string" ? (args["message"] as string) : ""
    const mode = typeof args["mode"] === "string" ? (args["mode"] as string) : "all"
    if (capability === "" || message === "") return { ok: false, code: "missing_argument", error: "a2a_orchestrate requires capability and message", tool: "a2a_orchestrate" }
    const peers = (await transport.listPeers()).filter(
      (p) => (p.skills ?? []).includes(capability) || (p.capabilities ?? []).includes(capability),
    )
    const targets = peers.slice(0, A2A_ORCHESTRATE_MAX_PEERS)
    const results: Array<{ peer: string; text: string }> = []
    for (const peer of targets) {
      const reply = await transport.call(peer, message, typeof args["context_id"] === "string" ? (args["context_id"] as string) : undefined)
      results.push({ peer: peer.name, text: reply.text })
      if (mode === "first") break
    }
    if (mode === "best") {
      const best = results.reduce<{ peer: string; text: string } | null>((acc, r) => (acc === null || r.text.length > acc.text.length ? r : acc), null)
      return { mode, results: best === null ? [] : [best] }
    }
    return { mode, results }
  }
  return {
    a2a_discover: discover,
    a2a_call: call,
    a2a_list: list,
    a2a_history: history,
    a2a_orchestrate: orchestrate,
    execute: (args: Record<string, unknown>) => {
      const tool = typeof args["tool"] === "string" ? (args["tool"] as string) : ""
      if (tool === "a2a_discover") return discover(args)
      if (tool === "a2a_call") return call(args)
      if (tool === "a2a_list") return list()
      if (tool === "a2a_history") return history(args)
      if (tool === "a2a_orchestrate") return orchestrate(args)
      return list()
    },
    run: (args: Record<string, unknown>) => {
      const tool = typeof args["tool"] === "string" ? (args["tool"] as string) : ""
      if (tool === "a2a_discover") return discover(args)
      if (tool === "a2a_call") return call(args)
      if (tool === "a2a_history") return history(args)
      if (tool === "a2a_orchestrate") return orchestrate(args)
      return list()
    },
  }
}

/** Registers the exact W5 service keys into a services map (lead composition wires the deps). */
export function registerHermesPlatformServices(
  services: Map<string, unknown>,
  deps: { discordExecutor?: HermesDiscordExecutor; a2aTransport?: HermesA2aPeerTransport },
): void {
  services.set(HERMES_DISCORD_SERVICE_KEY, createHermesDiscordService({ executor: deps.discordExecutor }))
  services.set(HERMES_A2A_SERVICE_KEY, createHermesA2aService({ transport: deps.a2aTransport }))
}

// ---------------------------------------------------------------------------
// MicroFeature
// ---------------------------------------------------------------------------

export interface HermesPlatformsService {
  adapters: readonly GatewayPlatformAdapterDef[]
  registry: GatewayPlatformRegistry
  getAdapter: typeof getGatewayPlatformAdapter
  connect: typeof connectGatewayPlatform
  createDiscordService: typeof createHermesDiscordService
  createA2aService: typeof createHermesA2aService
  registerServices: typeof registerHermesPlatformServices
}

export function createHermesPlatformsFeature(): MicroFeature<Record<string, unknown>> {
  return defineFeature<Record<string, unknown>>({
    name: "hermes-platforms",
    apiVersion: 1,
    provides: ["hermes-platforms"],
    configSchema: { parse: (input: unknown) => (isRecord(input) ? input : {}) },
    init(ctx: FeatureContext<Record<string, unknown>>) {
      const service: HermesPlatformsService = {
        adapters: GATEWAY_PLATFORM_ADAPTERS,
        registry: createGatewayPlatformRegistry(),
        getAdapter: getGatewayPlatformAdapter,
        connect: connectGatewayPlatform,
        createDiscordService: createHermesDiscordService,
        createA2aService: createHermesA2aService,
        registerServices: registerHermesPlatformServices,
      }
      ctx.services.set("hermes-platforms", service)
      ctx.log("hermes-platforms ready", { adapters: GATEWAY_PLATFORM_ADAPTERS.length })
      return {}
    },
  })
}
