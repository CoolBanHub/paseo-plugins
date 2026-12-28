import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

/**
 * A recently seen chat without a binding. Peer fields are filled by the
 * chats RPC (not the status RPC) so opening the status page never waits for
 * contact lookups.
 */
const unmatchedChatSchema = z.object({
  chatId: z.string(),
  chatType: z.string(),
  lastSeenAt: z.number(),
  /** P2p peer open_id, from the last inbound message or member lookup. */
  peerOpenId: z.string().optional(),
  peerName: z.string().optional(),
  /** Department path when contact scopes expose it. */
  peerDepartment: z.string().optional(),
  /** Tenant display name when the app may read it. */
  peerOrganization: z.string().optional(),
});

/** Group chats the bot has joined (lark-cli im +chat-list). */
export const larkBotChatsRpc = defineRpc({
  name: "lark-bot.chats.list",
  input: z.object({}).strict(),
  output: z.object({
    chats: z.array(z.object({ chatId: z.string(), name: z.string() })),
    /** Recently seen unbound chats, enriched for the "add chat" picker. */
    unmatched: z.array(unmatchedChatSchema),
    error: z.string().nullable(),
  }),
});

/** Enabled Paseo providers with the options the binding UI can select. */
export const larkBotProvidersRpc = defineRpc({
  name: "lark-bot.providers.list",
  input: z.object({}).strict(),
  output: z.object({
    providers: z.array(
      z.object({
        id: z.string(),
        label: z.string(),
        models: z.array(
          z.object({
            id: z.string(),
            label: z.string(),
            isDefault: z.boolean(),
            thinkingOptions: z.array(z.object({ id: z.string(), label: z.string() })),
            defaultThinkingOptionId: z.string().nullable(),
          }),
        ),
        modes: z.array(
          z.object({ id: z.string(), label: z.string(), description: z.string().nullable() }),
        ),
        /**
         * How `permission` is applied: dsh uses a permission preset feature,
         * other providers use their mode id, and `none` means no selectable
         * permission option is available.
         */
        permissionKind: z.enum(["dsh-preset", "mode", "none"]),
        permissionOptions: z.array(z.object({ value: z.string(), label: z.string() })),
        /** Effective provider default when the binding leaves permission empty. */
        defaultPermission: z.string().nullable(),
      }),
    ),
    error: z.string().nullable(),
  }),
});

/** Members of one chat, for the per-binding allowlist picker. */
export const larkBotChatMembersRpc = defineRpc({
  name: "lark-bot.chat.members",
  input: z.object({ chatId: z.string().min(1) }).strict(),
  output: z.object({
    members: z.array(z.object({ openId: z.string(), name: z.string() })),
    error: z.string().nullable(),
  }),
});

export type LarkBotProviderInfo = z.output<typeof larkBotProvidersRpc.output>["providers"][number];
export type LarkBotChatMember = z.output<typeof larkBotChatMembersRpc.output>["members"][number];
export type LarkBotUnmatchedChat = z.output<typeof unmatchedChatSchema>;

/**
 * One-click Feishu app creation (`lark-cli config init --new`). A single RPC
 * carries the start/status/cancel actions so the settings screen can poll a
 * running device-flow login without spawning duplicates.
 */
export const larkBotAppCreationRpc = defineRpc({
  name: "lark-bot.app-creation",
  input: z
    .object({
      action: z.enum(["start", "status", "cancel"]),
    })
    .strict(),
  output: z.object({
    state: z.enum(["idle", "starting", "waiting", "success", "error"]),
    url: z.string().nullable(),
    /** PNG data URL for the verification link; null while starting or on failure. */
    qrDataUrl: z.string().nullable(),
    appId: z.string().nullable(),
    error: z.string().nullable(),
  }),
});

export type LarkBotAppCreation = z.output<typeof larkBotAppCreationRpc.output>;

/**
 * Issue-tracking Bitable lifecycle. `create` runs `lark-cli base +base-create`
 * with the fixed ledger schema, grants the selected group chats edit access,
 * and returns the coordinates so the settings screen can persist them.
 */
export const larkBotIssueBaseRpc = defineRpc({
  name: "lark-bot.issue-base",
  input: z
    .object({
      action: z.enum(["status", "create", "test", "clear"]),
      /** The chat binding that owns this one ledger. */
      chatId: z.string().min(1),
    })
    .strict(),
  output: z.object({
    state: z.enum(["idle", "creating", "ready", "error"]),
    baseUrl: z.string().nullable(),
    baseToken: z.string().nullable(),
    tableId: z.string().nullable(),
    error: z.string().nullable(),
    /** Required ledger fields that are missing from an existing table. */
    missingFields: z.array(z.string()),
  }),
});

export type LarkBotIssueBase = z.output<typeof larkBotIssueBaseRpc.output>;

/**
 * Connectivity check for the local OpenAI-compatible model, from the global
 * settings card. The screen sends what is currently typed, so an unsaved
 * address or key can be verified before saving.
 */
export const larkBotLocalModelRpc = defineRpc({
  name: "lark-bot.local-model",
  input: z
    .object({
      action: z.enum(["test"]),
      baseUrl: z.string(),
      apiKey: z.string(),
      modelId: z.string(),
    })
    .strict(),
  output: z.object({
    ok: z.boolean(),
    /** Latency on success; the reason otherwise. */
    detail: z.string(),
  }),
});

/** Runtime status for the settings screen. */
export const larkBotStatusRpc = defineRpc({
  name: "lark-bot.status",
  input: z.object({}).strict(),
  output: z.object({
    consumerState: z.enum(["stopped", "starting", "ready", "retrying"]),
    lastError: z.string().nullable(),
    cardConsumerState: z.enum(["stopped", "starting", "ready", "retrying"]),
    cardLastError: z.string().nullable(),
    cliPath: z.string().nullable(),
    currentAppId: z.string().nullable(),
    /** False after "unbind"; consumers stay stopped until re-enabled. */
    enabled: z.boolean(),
    botOpenId: z.string().nullable(),
    /**
     * The newest topic sessions, most recently used first (see `sessionTotal`
     * for how many there are). This is the table the user reads to find the
     * agent behind a topic, so it holds archived and restored ones too.
     */
    sessions: z.array(
      z.object({
        chatId: z.string(),
        /** The chat's name; empty when no binding named it. */
        chatName: z.string(),
        topicKey: z.string(),
        /** The agent's title in Paseo's list; null before the plugin knows it. */
        title: z.string().nullable(),
        agentId: z.string().nullable(),
        busy: z.boolean(),
        queued: z.number(),
        /** Epoch ms of the last turn on the agent; 0 when the plugin never ran one. */
        lastActivityAt: z.number(),
        /** Paseo has the agent archived; the next message in the topic lifts it. */
        archived: z.boolean(),
      }),
    ),
    /** How many topic sessions there are in all; `sessions` may hold fewer. */
    sessionTotal: z.number(),
    /** Scheduled prompts managed with /cron (read-only on the status page). */
    cron: z.array(
      z.object({
        id: z.string(),
        /** The chat a job posts into; 「移除会话」 says what becomes of a chat's jobs. */
        chatId: z.string(),
        expression: z.string(),
        prompt: z.string(),
        enabled: z.boolean(),
        nextRunAt: z.number().nullable(),
        lastRunAt: z.number().nullable(),
        lastError: z.string().nullable(),
      }),
    ),
    /** ask_user_question cards still waiting for an answer. */
    pendingQuestions: z.number(),
  }),
});

export type LarkBotStatus = z.output<typeof larkBotStatusRpc.output>;
