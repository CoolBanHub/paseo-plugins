import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  createSessionRegistry,
  sameDirectory,
  topicTitleText,
  type SessionAgentHandle,
  type SessionAgentRefreshResult,
  type SessionPaseoApi,
  type SessionRunResult,
  type TurnOutcome,
} from "../server/sessions.ts";
import type { ChatBinding } from "../shared/settings.ts";
import type { TimelineEntryLike } from "../server/timeline.ts";

interface ReplyCall {
  chatId: string;
  messageId: string;
  outcome: TurnOutcome;
}

interface Harness {
  registry: ReturnType<typeof createSessionRegistry>;
  replies: ReplyCall[];
  notices: { chatId: string | null; messageId: string; text: string }[];
  created: {
    prompt?: string;
    title?: string;
    labels?: Record<string, string>;
    autoArchive?: boolean;
    background?: boolean;
    provider: string;
    cwd: string;
    config: {
      systemPrompt?: string;
      modeId?: string;
      thinkingOptionId?: string;
      providerOptions?: Record<string, unknown>;
    };
  }[];
  /** agents created through the shared-workspace handle (no cwd field). */
  wsAgentCreates: {
    prompt?: string;
    title?: string;
    labels?: Record<string, string>;
    autoArchive?: boolean;
    provider: string;
  }[];
  /** workspaces.create requests issued by ensureSharedWorkspace. */
  wsCreated: { title?: string; source: { kind: string; path: string } }[];
  /** workspace ids handed back via workspaces.ref(). */
  wsRefs: string[];
  runCalls: { agentId: string; text: string }[];
  activities: { agentId: string; topicKey: string; activity: { kind: string; text: string; tool?: string; status?: string } }[];
  emitTimeline: (event: unknown) => void;
  agentCounter: number;
  currentAgent: () => SessionAgentHandle;
  finishRun: (result: SessionRunResult) => void;
  /** Marks a workspace archived in Paseo: no longer listed, every create in it fails. */
  archiveWorkspace: (id: string) => void;
  /** onTurnWithdrawn calls: turns closed before they could reply, and why. */
  withdrawn: { chatId: string; messageId: string; topicKey: string; reason: string }[];
  /** onTurnArchived calls: turns Paseo ended by archiving their agent. */
  archivedTurns: import("../server/sessions.ts").ArchivedTurn[];
  /** onAgentUnarchived calls. */
  unarchived: { chatId: string; topicKey: string; messageId: string; agentId: string }[];
}

interface WorkspacesFakeOptions {
  entries: {
    id: string;
    name?: string | null;
    title?: string | null;
    workspaceDirectory?: string | null;
    projectRootPath?: string | null;
  }[];
  failCreate?: boolean;
}

const binding: ChatBinding = {
  chatId: "oc_group",
  chatName: "测试群",
  provider: "claude",
  model: "",
  thinkingOptionId: "",
  permission: "",
  allowedUsers: [],
  cwd: "/tmp/project",
  systemPrompt: "用中文回答",
  replyInstruction: "",
  replyRewrite: "off",
  rewriteProvider: "",
  rewriteModel: "",
  rewriteLocal: false,
  replyFormat: "markdown",
  mentionOnReply: "off",
  allowAgentDelegation: false,
  issueTracking: "off",
  issueAiClassify: true,
    issueAiStatusReview: true,
    issueRequireRelease: true,
    issueAiProvider: "",
    issueAiModel: "",
    issueAiLocal: false,
    issueAiThinkingOptionId: "",
    issueAiPermission: "",
  issueBaseToken: "",
  issueTableId: "",
  issueBaseUrl: "",
  issueReactionAccept: true,
  issueReactionEmojis: ["OK", "THUMBSUP", "THANKS", "DONE", "YES", "Yes", "CheckMark", "JIAYI"],
  issueAcceptRequester: true,
  issueAcceptUsers: [],
  issueAcceptAllowedUsers: true,
  issueActions: [],
  issueSyncChat: false,
  rewriteIgnoreStyle: false,
  rewriteInstruction: "",
};

function makeRefreshResult(
  overrides: {
    id?: string;
    status?: SessionAgentRefreshResult["agent"]["status"];
    updatedAt?: string;
    archivedAt?: string | null;
    lastUserMessageAt?: string | null;
    title?: string | null;
    pendingPermissions?: unknown[];
  } = {},
): SessionAgentRefreshResult {
  const nowIso = new Date().toISOString();
  return {
    agent: {
      id: overrides.id ?? "agent-1",
      provider: "claude",
      cwd: "/tmp/project",
      model: null,
      createdAt: nowIso,
      updatedAt: overrides.updatedAt ?? nowIso,
      lastUserMessageAt: overrides.lastUserMessageAt ?? null,
      status: overrides.status ?? "idle",
      ...(overrides.archivedAt ? { archivedAt: overrides.archivedAt } : {}),
      capabilities: {
        supportsStreaming: true,
        supportsSessionPersistence: true,
        supportsDynamicModes: false,
        supportsMcpServers: false,
        supportsReasoningStream: false,
        supportsToolInvocations: true,
      },
      currentModeId: null,
      availableModes: [],
      pendingPermissions: (overrides.pendingPermissions ?? []) as never,
      persistence: null,
      title: overrides.title ?? null,
      labels: {},
    },
    project: null,
  };
}

function makeHarness(
  options?: {
    aiTitle?: boolean;
    workspaces?: WorkspacesFakeOptions;
    turnRetryDelaysMs?: number[];
    stuckBusyMs?: number;
    refresh?: SessionAgentHandle["refresh"];
    fetchLastReply?: (agentId: string) => Promise<string | null>;
    /** What a whole-turn read returns for a turn the plugin did not start. */
    readTurn?: (agentId: string, turnId: string) => Promise<import("../server/timeline.ts").TimelineEntryLike[] | null>;
    workspacePerBinding?: boolean;
    getMemberDirectory?: (chatId: string, replyFormat: string) => Promise<string | null>;
    getLarkCliPath?: () => string | null;
    reload?: SessionAgentHandle["reload"];
    /** What the fake handle reports as its archive state; null (not archived) unless set. */
    archivedAt?: () => string | null;
    /** Every run() rejects with this message, as if the agent were archived. */
    runError?: string;
    turnFallbackMs?: number;
    withdrawGraceMs?: number;
  },
): Harness {
  const replies: ReplyCall[] = [];
  const notices: Harness["notices"] = [];
  const withdrawn: Harness["withdrawn"] = [];
  const created: Harness["created"] = [];
  const wsAgentCreates: Harness["wsAgentCreates"] = [];
  const wsCreated: Harness["wsCreated"] = [];
  const wsRefs: string[] = [];
  const runCalls: Harness["runCalls"] = [];
  const archivedTurns: Harness["archivedTurns"] = [];
  const unarchived: Harness["unarchived"] = [];
  const activities: Harness["activities"] = [];
  const archivedWorkspaces = new Set<string>();
  let timelineHandler: ((event: unknown) => void) | null = null;
  let agentCounter = 0;
  let current: SessionAgentHandle | null = null;
  let pendingRun: ((result: SessionRunResult) => void) | null = null;

  const spawnAgent = (): SessionAgentHandle => {
    agentCounter += 1;
    current = {
      id: `agent-${agentCounter}`,
      send: async () => {},
      ...(options?.refresh ? { refresh: options.refresh } : {}),
      ...(options?.reload ? { reload: options.reload } : {}),
      ...(options?.archivedAt
        ? {
            get archivedAt(): string | null {
              return options.archivedAt!();
            },
          }
        : {}),
      run: (text) => {
        runCalls.push({ agentId: current!.id, text });
        if (options?.runError) return Promise.reject(new Error(options.runError));
        return new Promise<SessionRunResult>((resolve) => {
          pendingRun = resolve;
        });
      },
      timeline: {
        refetch: async () => ({ entries: [] }),
        subscribe: (handler: (event: unknown) => void) => {
          timelineHandler = handler;
          return { unsubscribe: () => undefined };
        },
      },
    };
    return current;
  };

  const workspaceHandle = (id: string) => ({
    id,
    agents: {
      create: async (request: {
        prompt?: string;
        title?: string;
        labels?: Record<string, string>;
        autoArchive?: boolean;
        config: { provider: string };
      }) => {
        if (archivedWorkspaces.has(id)) throw new Error(`Workspace ${id} not found`);
        wsAgentCreates.push({
          prompt: request.prompt,
          title: request.title,
          labels: request.labels,
          autoArchive: request.autoArchive,
          provider: request.config.provider,
        });
        return spawnAgent();
      },
    },
  });

  const paseo: SessionPaseoApi = {
    agents: {
      create: async (request) => {
        created.push({
          prompt: request.prompt,
          title: request.title,
          labels: request.labels,
          autoArchive: request.autoArchive,
          background: request.background,
          provider: request.config.provider,
          cwd: request.cwd,
          config: request.config,
        });
        return spawnAgent();
      },
      ref: (id) => {
        if (!current || current.id !== id) throw new Error("unexpected ref " + id);
        return current;
      },
    },
  };

  const registry = createSessionRegistry({
    paseo: options?.workspaces
      ? {
          ...paseo,
          workspaces: {
            list: async () => ({
              entries: options.workspaces!.entries.filter((entry) => !archivedWorkspaces.has(entry.id)),
            }),
            ref: (id: string) => {
              wsRefs.push(id);
              return workspaceHandle(id);
            },
            create: async (request: { title?: string; source: { kind: string; path: string } }) => {
              if (options.workspaces!.failCreate) throw new Error("workspace create failed");
              wsCreated.push(request);
              const id = wsCreated.length === 1 ? "ws-new" : `ws-new-${wsCreated.length}`;
              options.workspaces!.entries.push({
                id,
                title: request.title ?? null,
                workspaceDirectory: request.source.path,
              });
              return workspaceHandle(id);
            },
          },
        }
      : paseo,
    getAiTitle: () => options?.aiTitle ?? false,
    getWorkspacePerBinding: () => options?.workspacePerBinding ?? false,
    getMemberDirectory: options?.getMemberDirectory,
    getLarkCliPath: options?.getLarkCliPath,
    turnRetryDelaysMs: options?.turnRetryDelaysMs,
    stuckBusyMs: options?.stuckBusyMs,
    fetchLastReply: options?.fetchLastReply,
    readTurn: options?.readTurn,
    ...(options?.turnFallbackMs !== undefined ? { turnFallbackMs: options.turnFallbackMs } : {}),
    ...(options?.withdrawGraceMs !== undefined ? { withdrawGraceMs: options.withdrawGraceMs } : {}),
    callbacks: {
      onReply: (chatId, messageId, outcome) => replies.push({ chatId, messageId, outcome }),
      onNotice: (chatId, messageId, text) => notices.push({ chatId, messageId, text }),
      onAgentActivity: (agentId, topicKey, activity) => activities.push({ agentId, topicKey, activity }),
      onTurnWithdrawn: (chatId, messageId, topicKey, reason) =>
        withdrawn.push({ chatId, messageId, topicKey, reason }),
      onTurnArchived: (turn) => archivedTurns.push(turn),
      onAgentUnarchived: (chatId, topicKey, messageId, agentId) =>
        unarchived.push({ chatId, topicKey, messageId, agentId }),
    },
  });

  return {
    registry,
    replies,
    notices,
    created,
    wsAgentCreates,
    wsCreated,
    wsRefs,
    runCalls,
    archivedTurns,
    unarchived,
    activities,
    withdrawn,
    emitTimeline: (event) => timelineHandler?.(event),
    agentCounter,
    currentAgent: () => {
      assert.ok(current);
      return current;
    },
    finishRun: (result) => {
      assert.ok(pendingRun, "no run in flight");
      pendingRun(result);
      pendingRun = null;
    },
    archiveWorkspace: (id) => {
      archivedWorkspaces.add(id);
    },
  };
}

const completed = (lastText: string): TurnOutcome => ({ outcome: "completed", lastText, lastError: null });

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

describe("createSessionRegistry", () => {
  it("keeps test and production release stages separate in the issue instructions", async () => {
    const h = makeHarness();
    h.registry.enqueue(
      "omt_issue",
      "oc_group",
      "om_trigger",
      "【话题主题】一个产品问题",
      { ...binding, systemPrompt: "", issueTracking: "auto", issueRequireRelease: true },
    );
    await flush();
    const prompt = h.created[0]?.config.systemPrompt ?? "";
    assert.match(prompt, /测试或预发环境发布后只请相关人员先行验证/u);
    assert.match(prompt, /生产发布必须等用户在话题里明确要求/u);
    assert.match(prompt, /最终回复中明确写出具体生产环境/u);
    assert.match(prompt, /插件会在回复送达后自动判断并通知提出人验收/u);
    assert.doesNotMatch(prompt, /issue done/u);
    assert.match(prompt, /产品、版本、应用及环境/u);
  });

  it("starts the first turn through agents.create(prompt) without run()", async () => {
    const h = makeHarness();
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    assert.equal(h.created.length, 1);
    assert.equal(h.created[0].prompt, "第一条");
    assert.equal(h.created[0].provider, "claude");
    assert.deepEqual(h.runCalls, []);
    assert.equal(h.registry.status()[0].busy, true);
  });

  it("replies via turn_ended and reuses the agent for the next message", async () => {
    const h = makeHarness();
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    const agent = h.currentAgent();

    h.registry.handleTurnEnded(agent.id, completed("第一轮答复"));
    await flush();
    assert.equal(h.replies.length, 1);
    assert.equal(h.replies[0]?.chatId, "oc_group");
    assert.equal(h.replies[0]?.messageId, "om_1");
    assert.equal(h.replies[0]?.outcome.outcome, "completed");
    assert.equal(h.replies[0]?.outcome.lastText, "第一轮答复");

    h.registry.enqueue("om_1", "oc_group", "om_2", "第二条", binding);
    await flush();
    assert.equal(h.created.length, 1, "agent should be reused");
    assert.deepEqual(h.runCalls, [{ agentId: agent.id, text: "第二条" }]);

    h.finishRun({ status: "idle", error: null, lastMessage: "第二轮答复" });
    h.registry.handleTurnEnded(agent.id, completed("第二轮答复"));
    await flush();
    assert.equal(h.replies[1]?.messageId, "om_2");
  });

  it("queues messages while a turn is running", async () => {
    const h = makeHarness();
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    const agent = h.currentAgent();

    h.registry.enqueue("om_1", "oc_group", "om_2", "第二条", binding);
    await flush();
    assert.equal(h.runCalls.length, 0, "second message must wait for the first turn");
    assert.equal(h.registry.status()[0].queued, 1);

    h.registry.handleTurnEnded(agent.id, completed("第一轮答复"));
    await flush();
    assert.deepEqual(h.runCalls.map((call) => call.text), ["第二条"]);
  });

  it("tells the sender when their message has to wait behind a running turn", async () => {
    const h = makeHarness();
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    assert.equal(h.notices.length, 0, "a message that starts right away is not announced as queued");
    const agent = h.currentAgent();

    h.registry.enqueue("om_1", "oc_group", "om_2", "第二条", binding);
    h.registry.enqueue("om_1", "oc_group", "om_3", "第三条", binding);
    await flush();
    assert.deepEqual(
      h.notices.map((notice) => notice.messageId),
      ["om_2", "om_3"],
      "each waiting message gets one notice replying to it",
    );
    assert.ok(
      h.notices.every((notice) => notice.chatId === "oc_group" && notice.text.includes("已排队")),
    );

    h.registry.handleTurnEnded(agent.id, completed("第一轮答复"));
    await flush();
    assert.deepEqual(h.runCalls.map((call) => call.text), ["第二条"]);
    assert.equal(h.notices.length, 2, "starting a queued message sends no further notice");
  });

  it("replies with failure and rebuilds when run() errors", async () => {
    const h = makeHarness();
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    const agent = h.currentAgent();
    h.registry.handleTurnEnded(agent.id, completed("第一轮答复"));
    await flush();

    h.registry.enqueue("om_1", "oc_group", "om_2", "第二条", binding);
    await flush();
    h.finishRun({ status: "error", error: "provider 崩溃", lastMessage: null });
    await flush();
    assert.equal(h.replies[h.replies.length - 1]?.outcome.outcome, "failed");
    assert.equal(h.registry.ownsAgent(agent.id), false, "broken agent is forgotten");

    h.registry.enqueue("om_1", "oc_group", "om_3", "第三条", binding);
    await flush();
    assert.equal(h.created.length, 2, "a fresh agent is created after the failure");
  });

  it("holds the queue on permission and timeout, then releases on turn_ended", async () => {
    const h = makeHarness();
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    const agent = h.currentAgent();
    h.registry.handleTurnEnded(agent.id, completed("第一轮答复"));
    await flush();

    h.registry.enqueue("om_1", "oc_group", "om_2", "需要权限的操作", binding);
    await flush();
    h.finishRun({ status: "permission", error: null, lastMessage: null });
    h.registry.enqueue("om_1", "oc_group", "om_3", "排队消息", binding);
    await flush();
    assert.deepEqual(h.runCalls.map((call) => call.text), ["需要权限的操作"]);
    assert.equal(h.registry.status()[0].busy, true);

    // The user approves in Paseo; the turn continues and finishes.
    h.registry.handleTurnEnded(agent.id, completed("批准后完成"));
    await flush();
    assert.equal(h.replies[h.replies.length - 1]?.messageId, "om_2");
    assert.deepEqual(h.runCalls.map((call) => call.text), ["需要权限的操作", "排队消息"]);
  });

  it("ignores turn_ended for agents it does not own", async () => {
    const h = makeHarness();
    h.registry.handleTurnEnded("agent-unknown", completed("无关轮次"));
    await flush();
    assert.deepEqual(h.replies, []);
  });

  it("keeps the same agent across a long idle window", async () => {
    let clock = 0;
    const replies: ReplyCall[] = [];
    const runCalls: string[] = [];
    let created = 0;
    const paseo: SessionPaseoApi = {
      agents: {
        create: async () => {
          created += 1;
          const handle: SessionAgentHandle = {
            id: `agent-${created}`,
            send: async () => {},
            run: async (text: string) => {
              runCalls.push(text);
              return { status: "idle", error: null, lastMessage: "ok" };
            },
          };
          return handle;
        },
        ref: () => {
          throw new Error("unused");
        },
      },
    };
    const registry = createSessionRegistry({
      paseo,
      now: () => clock,
      getAiTitle: () => false,
      callbacks: {
        onReply: (chatId, messageId, outcome) => replies.push({ chatId, messageId, outcome }),
        onNotice: () => {},
      },
    });

    registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    registry.handleTurnEnded("agent-1", completed("第一轮答复"));
    await flush();

    clock += 31 * 24 * 60 * 60_000;
    registry.enqueue("om_1", "oc_group", "om_2", "很久之后的问题", binding);
    await flush();
    assert.equal(created, 1, "a long idle window must not start a new session");
    assert.deepEqual(runCalls, ["很久之后的问题"]);
  });

  it("runs independent topics in parallel with separate agents", async () => {
    const h = makeHarness();
    // Topic A starts a turn (create-driven, waiting for turn_ended).
    h.registry.enqueue("om_a", "oc_group", "om_a", "话题A的问题", binding);
    await flush();
    assert.equal(h.created.length, 1);

    // Topic B must not wait for topic A's turn.
    h.registry.enqueue("om_b", "oc_group", "om_b", "话题B的问题", binding);
    await flush();
    assert.equal(h.created.length, 2, "each topic gets its own agent");

    h.registry.handleTurnEnded("agent-1", completed("话题A答复"));
    h.registry.handleTurnEnded("agent-2", completed("话题B答复"));
    await flush();
    assert.deepEqual(
      h.replies.map((reply) => [reply.messageId, reply.outcome.lastText]),
      [
        ["om_a", "话题A答复"],
        ["om_b", "话题B答复"],
      ],
    );
  });

  it("reuses the topic agent for replies inside the same thread", async () => {
    const h = makeHarness();
    h.registry.enqueue("om_root", "oc_group", "om_root", "话题首条", binding);
    await flush();
    h.registry.handleTurnEnded("agent-1", completed("首条答复"));
    await flush();

    // A reply inside the thread carries root_id = om_root.
    h.registry.enqueue("om_root", "oc_group", "om_reply1", "继续刚才的", binding);
    await flush();
    assert.equal(h.created.length, 1, "thread replies reuse the topic agent");
    assert.deepEqual(h.runCalls.map((call) => call.text), ["继续刚才的"]);
  });

  it("falls back to the latest seen message when the target queue is empty", async () => {
    const h = makeHarness();
    h.registry.noteMessage("om_seen", "oc_group", "om_seen");
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    const agent = h.currentAgent();
    // A manual turn from the Paseo client: no pending target, latest is om_1.
    h.registry.handleTurnEnded(agent.id, completed("手动轮完成"));
    await flush();
    assert.equal(h.replies[0]?.messageId, "om_1");
  });

  it("does not release the queue when run() resolves idle without turn_ended", async () => {
    const h = makeHarness();
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    const agent = h.currentAgent();
    h.registry.handleTurnEnded(agent.id, completed("第一轮答复"));
    await flush();

    h.registry.enqueue("om_1", "oc_group", "om_2", "第二条", binding);
    await flush();
    h.finishRun({ status: "idle", error: null, lastMessage: "run 结果" });
    await flush();
    h.registry.enqueue("om_1", "oc_group", "om_3", "第三条", binding);
    await flush();
    assert.deepEqual(h.runCalls.map((call) => call.text), ["第二条"], "run() idle must not drain the queue");

    h.registry.handleTurnEnded(agent.id, completed("第二轮答复"));
    await flush();
    assert.deepEqual(h.runCalls.map((call) => call.text), ["第二条", "第三条"]);
  });

  it("ignores a stale run() idle after turn_ended already released the queue", async () => {
    const replies: ReplyCall[] = [];
    const runResolvers: ((result: SessionRunResult) => void)[] = [];
    let runCount = 0;
    const paseo: SessionPaseoApi = {
      agents: {
        create: async () => {
          const handle: SessionAgentHandle = {
            id: "agent-1",
            send: async () => {},
            run: () => {
              runCount += 1;
              return new Promise<SessionRunResult>((resolve) => runResolvers.push(resolve));
            },
          };
          return handle;
        },
        ref: () => {
          throw new Error("unused");
        },
      },
    };
    const registry = createSessionRegistry({
      paseo,
      getAiTitle: () => false,
      callbacks: {
        onReply: (chatId, messageId, outcome) => replies.push({ chatId, messageId, outcome }),
        onNotice: () => {},
      },
    });
    registry.enqueue("om_1", "oc_group", "om_1", "A", binding);
    await flush();
    registry.handleTurnEnded("agent-1", completed("A"));
    await flush();

    registry.enqueue("om_1", "oc_group", "om_2", "B", binding);
    await flush();
    registry.enqueue("om_1", "oc_group", "om_3", "C", binding);
    await flush();
    registry.handleTurnEnded("agent-1", completed("B"));
    await flush();
    assert.equal(runCount, 2, "C should start after B's turn_ended");

    // B's run() resolves after turn_ended already moved on to C.
    runResolvers[0]?.({ status: "idle", error: null, lastMessage: "B late" });
    await flush();
    assert.equal(runCount, 2, "stale idle must not start another run");
    assert.equal(registry.status()[0]?.busy, true, "C is still running");
  });

  it("ignores a duplicate turn_ended for the same turn", async () => {
    const h = makeHarness();
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    const agent = h.currentAgent();
    h.registry.handleTurnEnded(agent.id, completed("第一轮答复"));
    await flush();
    h.registry.handleTurnEnded(agent.id, completed("重复的完成事件"));
    await flush();
    assert.equal(h.replies.length, 1, "duplicate completion must not reply twice");
  });

  it("creates dsh sessions with max thinking and full access", async () => {
    const h = makeHarness();
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", { ...binding, provider: "dsh/deepseek-v4.1-flash" });
    await flush();
    assert.equal(h.created.length, 1);
    assert.equal(h.created[0].config.thinkingOptionId, "max");
    assert.deepEqual(h.created[0].config.providerOptions, {
      paseo_dsh_permission_preset: "danger-full-access",
    });
  });

  it("does not force dsh settings on other providers", async () => {
    const h = makeHarness();
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", { ...binding, provider: "claude" });
    await flush();
    assert.equal(h.created.length, 1);
    assert.equal(h.created[0].config.thinkingOptionId, undefined);
    assert.equal(h.created[0].config.providerOptions, undefined);
  });

  it("applies the selected model, thinking depth, and provider mode", async () => {
    const h = makeHarness();
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", {
      ...binding,
      provider: "claude",
      model: "claude-opus-4",
      thinkingOptionId: "high",
      permission: "plan",
    });
    await flush();
    assert.equal(h.created.length, 1);
    assert.equal(h.created[0].provider, "claude/claude-opus-4");
    assert.equal(h.created[0].config.modeId, "plan");
    assert.equal(h.created[0].config.thinkingOptionId, "high");
    assert.equal(h.created[0].config.providerOptions, undefined);
  });

  it("lets dsh bindings override the default permission and thinking depth", async () => {
    const h = makeHarness();
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", {
      ...binding,
      provider: "dsh/deepseek-v4.1-flash",
      thinkingOptionId: "high",
      permission: "workspace-write",
    });
    await flush();
    assert.equal(h.created.length, 1);
    assert.equal(h.created[0].provider, "dsh/deepseek-v4.1-flash");
    assert.equal(h.created[0].config.thinkingOptionId, "high");
    assert.deepEqual(h.created[0].config.providerOptions, {
      paseo_dsh_permission_preset: "workspace-write",
    });
  });

  it("passes the binding model to the provider resolver", async () => {
    const resolutions: { provider: string; model: string }[] = [];
    let createdProvider = "";
    const paseo: SessionPaseoApi = {
      agents: {
        create: async (request) => {
          createdProvider = request.config.provider;
          return {
            id: "agent-1",
            send: async () => {},
            run: async () => ({ status: "idle", error: null, lastMessage: null }),
          };
        },
        ref: () => {
          throw new Error("unused");
        },
      },
    };
    const registry = createSessionRegistry({
      paseo,
      resolveProvider: async (provider, model) => {
        resolutions.push({ provider, model });
        return provider + "/" + model;
      },
      callbacks: { onReply: () => {}, onNotice: () => {} },
    });
    registry.enqueue("om_1", "oc_group", "om_1", "第一条", { ...binding, model: "deepseek-v4.1-flash" });
    await flush();
    assert.deepEqual(resolutions, [{ provider: "claude", model: "deepseek-v4.1-flash" }]);
    assert.equal(createdProvider, "claude/deepseek-v4.1-flash");
  });

  it("expands a leading ~ in cwd", async () => {
    const h = makeHarness();
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", { ...binding, cwd: "~/project" });
    await flush();
    assert.equal(h.created.length, 1);
    assert.ok(!h.created[0].cwd.startsWith("~"), h.created[0].cwd);
    assert.ok(h.created[0].cwd.endsWith("/project"), h.created[0].cwd);
  });
});

/** A turn Paseo began on the agent: a child's result delivered, then the answer. */
function childResultTurn(turnId: string, answer: string): TimelineEntryLike[] {
  return [
    { turnId, item: { type: "tool_call" } },
    { turnId, item: { type: "assistant_message", text: answer } },
  ];
}

/** A turn a person typed in the Paseo client. */
function typedTurn(turnId: string, answer: string): TimelineEntryLike[] {
  return [
    { turnId, item: { type: "user_message", text: "顺便看看这个" } },
    { turnId, item: { type: "assistant_message", text: answer } },
  ];
}

/** turn_ended as newer hosts send it: no timeline, so no text. */
const woke = (turnId: string): TurnOutcome => ({ outcome: "completed", lastText: null, lastError: null, turnId });

describe("a turn Paseo began on a topic's agent", () => {
  // The reported case: the agent ends its turn with "I'll report back", is
  // woken by its child's result, and that second turn holds the real answer.
  async function firstTurnAnswered(h: Harness, answer = "已启动，完成后汇报。"): Promise<SessionAgentHandle> {
    h.registry.enqueue("om_1", "oc_group", "om_1", "加一条 DNS 记录", binding);
    await flush();
    const agent = h.currentAgent();
    h.registry.handleTurnEnded(agent.id, completed(answer));
    await flush();
    assert.deepEqual(
      h.replies.map((reply) => [reply.messageId, reply.outcome.lastText]),
      [["om_1", answer]],
    );
    return agent;
  }

  it("replies to the topic when a child agent's result wakes the agent", async () => {
    const readTurnCalls: string[] = [];
    const h = makeHarness({
      readTurn: async (agentId, turnId) => {
        readTurnCalls.push(`${agentId}:${turnId}`);
        return childResultTurn("turn-2", "已经添加并验证。");
      },
    });
    const agent = await firstTurnAnswered(h);

    h.registry.handleTurnStarted(agent.id, "turn-2");
    h.registry.handleTurnEnded(agent.id, woke("turn-2"));
    await flush();
    assert.deepEqual(readTurnCalls, [`${agent.id}:turn-2`]);
    assert.equal(h.replies.length, 2);
    assert.equal(h.replies[1]?.messageId, "om_1", "the answer goes under the message that asked");
    assert.equal(h.replies[1]?.outcome.lastText, "已经添加并验证。");
    assert.equal(h.replies[1]?.outcome.agentId, agent.id, "present files are looked up on the agent");
    assert.equal(h.registry.status()[0]?.busy, false);
  });

  it("still replies when the plugin never saw the turn begin, as after a reload", async () => {
    const h = makeHarness({ readTurn: async () => childResultTurn("turn-2", "已经添加并验证。") });
    const agent = await firstTurnAnswered(h);
    h.registry.handleTurnEnded(agent.id, woke("turn-2"));
    await flush();
    assert.equal(h.replies[1]?.messageId, "om_1");
    assert.equal(h.replies[1]?.outcome.lastText, "已经添加并验证。");
  });

  it("prefers the text the event carries over the page", async () => {
    const h = makeHarness({ readTurn: async () => childResultTurn("turn-2", "页面里的") });
    const agent = await firstTurnAnswered(h);
    h.registry.handleTurnEnded(agent.id, { outcome: "completed", lastText: "事件里的", lastError: null, turnId: "turn-2" });
    await flush();
    assert.equal(h.replies[1]?.outcome.lastText, "事件里的");
  });

  it("answers under the message that asked even after later messages in the topic", async () => {
    const h = makeHarness({ readTurn: async () => childResultTurn("turn-2", "已经添加并验证。") });
    const agent = await firstTurnAnswered(h);
    // Someone else comments in the topic, un-@'d, while the child runs.
    h.registry.noteMessage("om_1", "oc_group", "om_comment");
    h.registry.handleTurnStarted(agent.id, "turn-2");
    h.registry.handleTurnEnded(agent.id, woke("turn-2"));
    await flush();
    assert.equal(h.replies[1]?.messageId, "om_1", "not under the latest comment");
  });

  it("leaves a turn a person typed in the Paseo client alone", async () => {
    const h = makeHarness({ readTurn: async () => typedTurn("turn-2", "好的") });
    const agent = await firstTurnAnswered(h);
    h.registry.handleTurnStarted(agent.id, "turn-2");
    h.registry.handleTurnEnded(agent.id, { outcome: "completed", lastText: "好的", lastError: null, turnId: "turn-2" });
    await flush();
    assert.equal(h.replies.length, 1, "a typed turn is answered in Paseo, not relayed to the chat");
  });

  it("does not relay a duplicate completion of the plugin's own turn", async () => {
    const h = makeHarness({ readTurn: async (turnId) => typedTurn(turnId, "第一轮答复") });
    const agent = await firstTurnAnswered(h);
    h.registry.handleTurnEnded(agent.id, woke("turn-1"));
    await flush();
    assert.equal(h.replies.length, 1, "the plugin's own prompt makes it a typed turn");
  });

  it("sends nothing when the host cannot say what the turn was", async () => {
    const variants = {
      "no turn id": { readTurn: async () => childResultTurn("turn-2", "答案"), turnId: null },
      "no reader": { turnId: "turn-2" },
      "a newer turn has begun": { readTurn: async () => null, turnId: "turn-2" },
      "the read fails": {
        readTurn: async () => {
          throw new Error("timeline unavailable");
        },
        turnId: "turn-2",
      },
      "the turn never spoke": { readTurn: async () => [{ turnId: "turn-2", item: { type: "tool_call" } }], turnId: "turn-2" },
    } as const;
    for (const [name, variant] of Object.entries(variants)) {
      const option = "readTurn" in variant ? { readTurn: variant.readTurn } : {};
      const h = makeHarness(option);
      const agent = await firstTurnAnswered(h);
      h.registry.handleTurnStarted(agent.id, "turn-2");
      h.registry.handleTurnEnded(
        agent.id,
        variant.turnId === null
          ? { outcome: "completed", lastText: null, lastError: null }
          : woke(variant.turnId),
      );
      await flush();
      assert.equal(h.replies.length, 1, name);
    }
  });

  it("reports a failed follow-up, and stays quiet about one stopped in Paseo", async () => {
    const h = makeHarness({ readTurn: async () => childResultTurn("turn-2", "写到一半") });
    const agent = await firstTurnAnswered(h);
    h.registry.handleTurnStarted(agent.id, "turn-2");
    h.registry.handleTurnEnded(agent.id, { outcome: "canceled", lastText: null, lastError: null, turnId: "turn-2" });
    await flush();
    assert.equal(h.replies.length, 1, "a stop in Paseo needs no word in the chat");

    h.registry.handleTurnStarted(agent.id, "turn-3");
    h.registry.handleTurnEnded(agent.id, { outcome: "failed", lastText: null, lastError: "provider 崩溃", turnId: "turn-3" });
    await flush();
    assert.equal(h.replies.length, 2);
    assert.equal(h.replies[1]?.outcome.outcome, "failed");
    assert.equal(h.replies[1]?.outcome.lastError, "provider 崩溃");
    assert.equal(h.replies[1]?.outcome.retries, undefined, "a turn nobody asked for is not retried");
    assert.equal(h.registry.ownsAgent(agent.id), true, "the session is kept: nothing of the plugin's failed");
  });

  it("does not take that turn's end for the end of a newer message's turn", async () => {
    const h = makeHarness({ readTurn: async () => childResultTurn("turn-2", "已经添加并验证。") });
    const agent = await firstTurnAnswered(h);
    // The child's result wakes the agent while the topic is idle...
    h.registry.handleTurnStarted(agent.id, "turn-2");
    // ...and someone @'s again before it finishes.
    h.registry.enqueue("om_1", "oc_group", "om_2", "顺便把 TTL 改一下", binding);
    await flush();
    assert.equal(h.registry.status()[0]?.busy, true);

    h.registry.handleTurnEnded(agent.id, woke("turn-2"));
    await flush();
    assert.deepEqual(
      h.replies.map((reply) => [reply.messageId, reply.outcome.lastText]),
      [
        ["om_1", "已启动，完成后汇报。"],
        ["om_1", "已经添加并验证。"],
      ],
      "the follow-up answers under om_1, not om_2",
    );
    assert.equal(h.registry.status()[0]?.busy, true, "om_2's turn is still running");

    h.finishRun({ status: "idle", error: null, lastMessage: "TTL 改好了" });
    h.registry.handleTurnEnded(agent.id, completed("TTL 改好了"));
    await flush();
    assert.equal(h.replies[2]?.messageId, "om_2");
    assert.equal(h.replies[2]?.outcome.lastText, "TTL 改好了");
  });

  it("notes such a turn only on an idle topic of the plugin's", async () => {
    const h = makeHarness({ readTurn: async (turnId) => typedTurn(turnId, "第一轮答复") });
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    const agent = h.currentAgent();
    // The plugin's own turn beginning is not a foreign one, nor is an unknown agent's.
    h.registry.handleTurnStarted(agent.id, "turn-1");
    h.registry.handleTurnStarted("agent-unknown", "turn-x");
    h.registry.handleTurnEnded(agent.id, completed("第一轮答复"));
    await flush();
    // A null id (older host) is nothing to go on either.
    h.registry.handleTurnStarted(agent.id, null);
    h.registry.handleTurnEnded(agent.id, woke("turn-1"));
    await flush();
    assert.equal(h.replies.length, 1);
  });
});

describe("reply fallbacks", () => {
  it("uses run()'s lastMessage when the turn_ended timeline has no text", async () => {
    const h = makeHarness();
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    h.registry.handleTurnEnded("agent-1", completed("第一轮答复"));
    await flush();

    // Second turn: run resolves idle with a lastMessage the timeline lacks.
    h.registry.enqueue("om_1", "oc_group", "om_2", "第二条", binding);
    await flush();
    h.finishRun({ status: "idle", error: null, lastMessage: "run 拿到的答复" });
    await flush();
    h.registry.handleTurnEnded("agent-1", { outcome: "completed", lastText: null, lastError: null });
    await flush();
    assert.equal(h.replies[h.replies.length - 1]?.outcome.lastText, "run 拿到的答复");
    assert.equal(h.replies[h.replies.length - 1]?.messageId, "om_2");
  });

  it("refetches the timeline when both the event and run() lack text", async () => {
    const replies: ReplyCall[] = [];
    let fetched = false;
    const paseo: import("../server/sessions.ts").SessionPaseoApi = {
      agents: {
        create: async () => ({
          id: "agent-9",
          send: async () => {},
          run: async () => ({ status: "timeout", error: null, lastMessage: null }),
          timeline: {
            refetch: async () => {
              fetched = true;
              return { entries: [{ item: { type: "assistant_message", text: "时间线兜底的答复" } }] };
            },
          },
        }),
        ref: () => {
          throw new Error("unused");
        },
      },
    };
    const registry = createSessionRegistry({
      paseo,
      // Injected the way index.server.ts wires it; the registry only calls it.
      fetchLastReply: async () => {
        fetched = true;
        return "时间线兜底的答复";
      },
      callbacks: {
        onReply: (chatId, messageId, outcome) => replies.push({ chatId, messageId, outcome }),
        onNotice: () => {},
      },
    });
    // create-driven first turn, then the turn ends without any timeline text.
    registry.enqueue("om_t", "oc_group", "om_t", "看看结果", binding);
    await flush();
    registry.handleTurnEnded("agent-9", { outcome: "completed", lastText: null, lastError: null });
    await flush();
    assert.equal(fetched, true);
    assert.equal(replies[0]?.outcome.lastText, "时间线兜底的答复");
  });
});

// The 16:23 incident: a dsh plugin reload cut a turn off before it wrote a
// reply. run() came back idle with nothing, no turn_ended followed, and the
// fallback read the timeline — which still ended with the previous turn's
// answer — and sent that again as this turn's.
describe("a turn cut off before it replies", () => {
  const FALLBACK_MS = 20;
  /** A first turn that answered, then a second whose run() is left open. */
  async function answeredThenSecondTurn(options: { turnFallbackMs?: number; fetchLastReply?: (agentId: string) => Promise<string | null> } = {}) {
    const h = makeHarness({ turnFallbackMs: options.turnFallbackMs ?? FALLBACK_MS, fetchLastReply: options.fetchLastReply });
    // The first turn is driven by agents.create(prompt), so there is no
    // run() to resolve: it ends when its turn_ended arrives.
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    h.registry.handleTurnEnded("agent-1", completed("上一轮的回答"));
    await flush();
    assert.deepEqual(h.replies.map((reply) => reply.outcome.lastText), ["上一轮的回答"]);

    h.registry.enqueue("om_1", "oc_group", "om_2", "第二条", binding);
    await flush();
    assert.equal(h.runCalls.length, 1, "the second turn is a run() left open");
    return h;
  }
  const waitOutFallback = () => new Promise((resolve) => setTimeout(resolve, FALLBACK_MS * 4));

  it("does not resend the previous turn's answer when neither run() nor the stream saw a reply", async () => {
    let fetched = 0;
    const h = await answeredThenSecondTurn({
      fetchLastReply: async () => {
        fetched += 1;
        return "上一轮的回答";
      },
    });
    // The turn is cut off: run() resolves idle with no message of its own,
    // and the stream carried no assistant text for it.
    h.finishRun({ status: "idle", error: null, lastMessage: null });
    await waitOutFallback();

    assert.equal(h.replies.length, 2, "the second turn replies once");
    const reply = h.replies[1]!;
    assert.equal(reply.messageId, "om_2");
    // Not completed — there is no answer to accept, review or track — and
    // not failed either: nothing to retry, and the session is kept.
    assert.equal(reply.outcome.outcome, "canceled");
    assert.equal(reply.outcome.lastText, null, "nothing is passed off as an answer");
    assert.match(reply.outcome.lastError ?? "", /中断/u, "the reason is what the reply carries");
    assert.notEqual(reply.outcome.lastText, "上一轮的回答", "the old answer is not passed off as this turn's");
    assert.equal(fetched, 0, "the timeline is not even read: it can hold nothing of this turn's");
  });

  it("sends the reply the stream carried when run() came back with nothing", async () => {
    const h = await answeredThenSecondTurn();
    // The assistant text reached the live stream, as it does while the turn
    // runs; run()'s own lastMessage alone is missing.
    h.emitTimeline({ type: "timeline", item: { type: "assistant_message", text: "本轮在流里的回答" } });
    h.finishRun({ status: "idle", error: null, lastMessage: null });
    await waitOutFallback();

    assert.equal(h.replies[1]?.outcome.lastText, "本轮在流里的回答");
  });

  it("takes the last assistant text of this turn, not an earlier line of it", async () => {
    const h = await answeredThenSecondTurn();
    h.emitTimeline({ type: "timeline", item: { type: "assistant_message", text: "先说一句" } });
    h.emitTimeline({ type: "timeline", item: { type: "tool_call", name: "bash", status: "completed" } });
    h.emitTimeline({ type: "timeline", item: { type: "assistant_message", text: "  最后的结论  " } });
    h.finishRun({ status: "idle", error: null, lastMessage: null });
    await waitOutFallback();

    assert.equal(h.replies[1]?.outcome.lastText, "最后的结论");
  });

  it("does not count text the stream carried while the topic was idle", async () => {
    // The previous turn's last line can reach the stream after its turn_ended
    // is handled, and a manual Paseo turn writes to the same stream while no
    // turn of this plugin's is running. Neither is the next turn's reply.
    const h = makeHarness({ turnFallbackMs: FALLBACK_MS });
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    h.registry.handleTurnEnded("agent-1", completed("上一轮的回答"));
    await flush();
    assert.equal(h.registry.sessionInfo("om_1", "oc_group").busy, false);

    h.emitTimeline({ type: "timeline", item: { type: "assistant_message", text: "空闲时到达的文本" } });
    h.emitTimeline({ type: "turn_canceled", reason: "a manual Paseo turn stopped" });
    await flush();

    h.registry.enqueue("om_1", "oc_group", "om_2", "第二条", binding);
    await flush();
    h.finishRun({ status: "idle", error: null, lastMessage: null });
    await waitOutFallback();

    assert.equal(h.replies[1]?.messageId, "om_2");
    assert.equal(h.replies[1]?.outcome.outcome, "canceled", "a manual turn's cancel is not this turn's; its own lack of a reply is");
    assert.equal(h.replies[1]?.outcome.lastText, null);
    assert.match(h.replies[1]?.outcome.lastError ?? "", /中断/u);
  });

  it("counts text the stream carried while this turn was running", async () => {
    // The same event, arriving inside the turn's own window, is its reply.
    const h = await answeredThenSecondTurn();
    h.emitTimeline({ type: "timeline", item: { type: "assistant_message", text: "第二轮的文本" } });
    await flush();
    h.finishRun({ status: "idle", error: null, lastMessage: null });
    await waitOutFallback();

    assert.equal(h.replies[1]?.messageId, "om_2");
    assert.equal(h.replies[1]?.outcome.lastText, "第二轮的文本");
  });

  it("reports a turn the stream saw canceled as canceled, with no reply", async () => {
    const h = await answeredThenSecondTurn();
    h.emitTimeline({ type: "timeline", item: { type: "assistant_message", text: "写了一半的话" } });
    h.emitTimeline({ type: "turn_canceled", reason: "stopped" });
    h.finishRun({ status: "idle", error: null, lastMessage: null });
    await waitOutFallback();

    assert.equal(h.replies[1]?.outcome.outcome, "canceled", "not completed: there is no answer to send");
    assert.equal(h.registry.sessionInfo("om_1", "oc_group").busy, false, "and the topic is released");
  });

  it("reports a turn the stream saw fail as failed, with its error", async () => {
    const h = await answeredThenSecondTurn();
    h.emitTimeline({ type: "turn_failed", error: "provider down" });
    h.finishRun({ status: "idle", error: null, lastMessage: null });
    await waitOutFallback();

    assert.equal(h.replies[1]?.outcome.outcome, "failed");
    assert.equal(h.replies[1]?.outcome.lastError, "provider down", "the stream's error is the failure's");
  });

  it("retries a transient failure the stream reported, like one turn_ended carried", async () => {
    const h = makeHarness({ turnRetryDelaysMs: [10, 10], turnFallbackMs: FALLBACK_MS });
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    const agent = h.currentAgent();
    h.registry.handleTurnEnded(agent.id, completed("第一轮答复"));
    await flush();

    h.registry.enqueue("om_1", "oc_group", "om_2", "第二条", binding);
    await flush();
    // The stream says the turn failed, turn_ended never comes, and run()
    // returns idle with no error of its own. Without the stream's error text
    // this would read as a fatal failure and cost the session its agent.
    h.emitTimeline({ type: "turn_failed", error: "HTTP 429" });
    h.finishRun({ status: "idle", error: null, lastMessage: null });
    await waitOutFallback();
    assert.equal(h.replies.length, 1, "no failure reply yet");
    assert.equal(h.registry.ownsAgent(agent.id), true, "transient failure keeps the agent");

    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(h.runCalls.length, 2, "the same turn was retried");
    h.finishRun({ status: "idle", error: null, lastMessage: "重试后的答复" });
    h.registry.handleTurnEnded(agent.id, completed("重试后的答复"));
    await flush();
    assert.equal(h.replies[h.replies.length - 1]?.messageId, "om_2");
  });

  it("starts each turn with a clean slate", async () => {
    const h = await answeredThenSecondTurn();
    h.emitTimeline({ type: "timeline", item: { type: "assistant_message", text: "第二轮在流里的回答" } });
    h.finishRun({ status: "idle", error: null, lastMessage: null });
    await waitOutFallback();
    assert.equal(h.replies[1]?.outcome.lastText, "第二轮在流里的回答");

    // A third turn that is cut off must not inherit the second's text.
    h.registry.enqueue("om_1", "oc_group", "om_3", "第三条", binding);
    await flush();
    h.finishRun({ status: "idle", error: null, lastMessage: null });
    await waitOutFallback();

    assert.equal(h.replies[2]?.messageId, "om_3");
    assert.doesNotMatch(h.replies[2]?.outcome.lastText ?? "", /第二轮在流里的回答/u);
  });

  it("keeps refetching the timeline when turn_ended itself arrives without text", async () => {
    // A real turn_ended is the daemon saying the turn completed; its
    // timeline projection occasionally lacks the final text, which the
    // refetch supplies. That path is not the fallback's and stays as it was.
    let fetched = 0;
    const h = await answeredThenSecondTurn({
      fetchLastReply: async () => {
        fetched += 1;
        return "时间线里的本轮回答";
      },
    });
    h.finishRun({ status: "idle", error: null, lastMessage: null });
    h.registry.handleTurnEnded("agent-1", { outcome: "completed", lastText: null, lastError: null });
    await flush();

    assert.equal(fetched, 1);
    assert.equal(h.replies[1]?.outcome.lastText, "时间线里的本轮回答");
  });
});

describe("session titles", () => {
  it("titles a session with the topic's own words, and spends no naming turn on it", async () => {
    const h = makeHarness({ aiTitle: true });
    h.registry.enqueue(
      "om_1",
      "oc_group",
      "om_1",
      "【话题主题】看图\n\n【本次消息】帮我分析",
      binding,
      undefined,
      "看图",
    );
    await flush();
    // Only the topic's own agent: the people in the chat know the topic by its
    // text, so that is what they look for in Paseo's list.
    assert.equal(h.created.length, 1);
    assert.equal(h.created[0].title, "看图");
    assert.equal(h.created[0].prompt, "【话题主题】看图\n\n【本次消息】帮我分析");
    assert.deepEqual(h.created[0].labels, { "lark-bot-chat": "oc_group", "lark-bot-topic": "om_1" });
    assert.equal(h.runCalls.length, 0);
    assert.equal(h.registry.status()[0]?.title, "看图");
  });

  it("titles a topic the @ itself opened with the @'s words, whatever the chat is called", async () => {
    const h = makeHarness({ aiTitle: true });
    // No thread root: the @ is the topic's first message. The chat's name is
    // left out — the workspace already says it.
    const longNameBinding: ChatBinding = { ...binding, chatName: "电竞需求对接专用讨论群" };
    h.registry.enqueue("om_1", "oc_group", "om_1", "【话题主题】闲聊\n\n【本次消息】帮我修这个 bug", longNameBinding);
    await flush();
    assert.equal(h.created.length, 1);
    assert.equal(h.created[0].title, "帮我修这个 bug");
    assert.equal(h.registry.status()[0]?.chatName, "电竞需求对接专用讨论群", "the topic list still names the chat");
  });

  it("cuts a long topic to its first words, the way the chat's topic list shows it", async () => {
    const h = makeHarness({ aiTitle: true });
    const long = "订单列表打开特别慢，要点三四秒才出来，而且下拉刷新的时候整个页面都会卡住不动，安卓和苹果都这样";
    h.registry.enqueue("om_1", "oc_group", "om_1", `【话题主题】${long}\n\n【本次消息】看一下`, binding, undefined, long);
    await flush();
    assert.equal(h.created.length, 1, "a topic with words is never handed to the naming turn");
    assert.equal(h.created[0].title, `${long.slice(0, 39)}…`);
  });

  it("names a topic with no words of its own with the AI one-liner, inside the topic workspace", async () => {
    const h = makeHarness({ aiTitle: true, workspaces: { entries: [] } });
    // An @ that is only an image: nothing in the chat names the topic.
    h.registry.enqueue("om_1", "oc_group", "om_1", "【话题主题】[图片]\n\n【本次消息】", binding, undefined, "[图片]");
    await flush();
    // Only the shared 飞书任务 workspace exists; the naming session rides in it.
    assert.equal(h.wsCreated.length, 1);
    assert.equal(h.wsCreated[0].title, "飞书任务");
    assert.equal(h.wsAgentCreates.length, 1);
    assert.equal(h.wsAgentCreates[0].title, "飞书话题命名");
    assert.equal(h.wsAgentCreates[0].autoArchive, true);
    assert.deepEqual(h.wsAgentCreates[0].labels, {
      "lark-bot-purpose": "title",
      "lark-bot-chat": "oc_group",
      "lark-bot-topic": "om_1",
    });
    assert.equal(h.created.length, 0);
    assert.equal(h.runCalls.length, 1);
    assert.match(h.runCalls[0].text, /图片/);

    h.finishRun({ status: "idle", error: null, lastMessage: "“分析图片内容”" });
    await flush();
    assert.equal(h.wsAgentCreates.length, 2);
    assert.equal(h.wsAgentCreates[1].title, "分析图片内容");
    assert.equal(h.wsAgentCreates[1].prompt, "【话题主题】[图片]\n\n【本次消息】");
    assert.equal(h.registry.workspaceForTopic("om_1")?.id, "ws-new");
  });

  it("calls a wordless topic 「新话题」 when the naming turn fails", async () => {
    const h = makeHarness({ aiTitle: true });
    h.registry.enqueue("om_1", "oc_group", "om_1", "【话题主题】[图片]\n\n【本次消息】", binding, undefined, "[图片]");
    await flush();
    h.finishRun({ status: "error", error: "provider down", lastMessage: null });
    await flush();
    assert.equal(h.created.length, 2);
    assert.equal(h.created[1].title, "新话题");
  });

  it("skips the naming helper when its workspace is unavailable", async () => {
    const h = makeHarness({ aiTitle: true, workspaces: { entries: [], failCreate: true } });
    h.registry.enqueue("om_1", "oc_group", "om_1", "【话题主题】[图片]\n\n【本次消息】", binding, undefined, "[图片]");
    await flush();
    // No standalone naming create: that would mint an extra workspace on 0.15+.
    assert.equal(h.wsAgentCreates.length, 0);
    assert.equal(h.created.length, 1);
    assert.equal(h.created[0].title, "新话题");
    assert.equal(h.created[0].background, undefined);
  });

  it("does without the naming turn when it is off", async () => {
    const h = makeHarness();
    h.registry.enqueue("om_1", "oc_group", "om_1", "【话题主题】[图片]\n\n【本次消息】", binding, undefined, "[图片]");
    await flush();
    assert.equal(h.created.length, 1);
    assert.equal(h.created[0].title, "新话题");
  });

  it("reads a message's words for a title: its start, and nothing when it only names attachments", () => {
    assert.equal(topicTitleText(null), null);
    assert.equal(topicTitleText(""), null);
    assert.equal(topicTitleText("  "), null);
    assert.equal(topicTitleText("[图片]"), null);
    assert.equal(topicTitleText("[图片] [文件]"), null);
    assert.equal(topicTitleText("[图片] 这个设计稿帮我看看"), "[图片] 这个设计稿帮我看看");
    // Several lines read as one, and lark-cli's pre-rendered image syntax is noise next to the words.
    assert.equal(topicTitleText("第一行\n第二行"), "第一行 第二行");
    assert.equal(topicTitleText("看这个 ![Image](img_v2_abc) 哪里不对"), "看这个 [图片] 哪里不对");
    const long = "一二三四五六七八九十".repeat(5);
    assert.equal(topicTitleText(long), `${long.slice(0, 39)}…`);
    assert.equal(topicTitleText("一二三四五六七八九十".repeat(4)), "一二三四五六七八九十".repeat(4));
  });
});

describe("shared workspace", () => {
  it("creates the shared 飞书任务 workspace and places topic agents inside it", async () => {
    const h = makeHarness({ workspaces: { entries: [] } });
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    // The workspace is created once with the binding cwd as its directory.
    assert.equal(h.wsCreated.length, 1);
    assert.equal(h.wsCreated[0].title, "飞书任务");
    assert.deepEqual(h.wsCreated[0].source, { kind: "directory", path: "/tmp/project" });
    // The agent goes through the workspace handle; no standalone create.
    assert.equal(h.wsAgentCreates.length, 1);
    assert.equal(h.wsAgentCreates[0].prompt, "第一条");
    assert.equal(h.wsAgentCreates[0].title, "第一条");
    assert.deepEqual(h.wsAgentCreates[0].labels, { "lark-bot-chat": "oc_group", "lark-bot-topic": "om_1" });
    assert.equal(h.created.length, 0);
  });

  it("reuses the shared workspace for a second topic", async () => {
    const h = makeHarness({ workspaces: { entries: [] } });
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    h.registry.handleTurnEnded("agent-1", completed("第一轮答复"));
    await flush();
    h.registry.enqueue("om_2", "oc_group", "om_2", "第二条", binding);
    await flush();
    assert.equal(h.wsCreated.length, 1, "workspace must be created exactly once");
    assert.equal(h.wsAgentCreates.length, 2);
    assert.deepEqual(h.wsAgentCreates[1].labels, { "lark-bot-chat": "oc_group", "lark-bot-topic": "om_2" });
  });

  it("reuses an existing 飞书任务 workspace with the same directory", async () => {
    const byTitle = makeHarness({
      workspaces: {
        entries: [
          { id: "ws-other", title: "飞书任务", workspaceDirectory: "/tmp/other" },
          { id: "ws-existing", name: "别的目录", title: "飞书任务", workspaceDirectory: "/tmp/project" },
        ],
      },
    });
    byTitle.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    assert.equal(byTitle.wsCreated.length, 0);
    assert.deepEqual(byTitle.wsRefs, ["ws-existing"]);
    assert.equal(byTitle.wsAgentCreates.length, 1);

    // Older hosts without directory metadata keep the legacy title-only match.
    const byName = makeHarness({
      workspaces: { entries: [{ id: "ws-named", name: "飞书任务", title: null }] },
    });
    byName.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    assert.equal(byName.wsCreated.length, 0);
    assert.deepEqual(byName.wsRefs, ["ws-named"]);
    assert.equal(byName.wsAgentCreates.length, 1);
  });

  it("creates a separate 飞书任务 when the only same-named workspace is another directory", async () => {
    const h = makeHarness({
      workspaces: {
        entries: [{ id: "ws-other", title: "飞书任务", workspaceDirectory: "/tmp/other" }],
      },
    });
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    assert.equal(h.wsCreated.length, 1);
    assert.deepEqual(h.wsCreated[0].source, { kind: "directory", path: "/tmp/project" });
    assert.equal(h.wsAgentCreates.length, 1);
  });

  it("shares one 飞书任务 across chats with the same cwd and separates different cwds", async () => {
    const h = makeHarness({ workspaces: { entries: [] } });
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    h.registry.handleTurnEnded("agent-1", completed("第一轮答复"));
    await flush();

    const sameCwd: ChatBinding = { ...binding, chatId: "oc_other", chatName: "同目录群" };
    h.registry.enqueue("om_2", "oc_other", "om_2", "第二条", sameCwd);
    await flush();
    assert.equal(h.wsCreated.length, 1, "same cwd reuses the existing workspace");
    assert.equal(h.wsAgentCreates.length, 2);
    h.registry.handleTurnEnded("agent-2", completed("第二轮答复"));
    await flush();

    const otherCwd: ChatBinding = {
      ...binding,
      chatId: "oc_third",
      chatName: "其他目录群",
      cwd: "/tmp/project-two",
    };
    h.registry.enqueue("om_3", "oc_third", "om_3", "第三条", otherCwd);
    await flush();
    assert.equal(h.wsCreated.length, 2, "different cwd gets its own workspace");
    assert.deepEqual(h.wsCreated[1].source, { kind: "directory", path: "/tmp/project-two" });
    assert.equal(h.wsAgentCreates.length, 3);
  });

  it("uses one workspace per binding when enabled", async () => {
    const h = makeHarness({ workspaces: { entries: [] }, workspacePerBinding: true });
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    assert.equal(h.wsCreated.length, 1);
    assert.match(String(h.wsCreated[0].title), /^飞书 · 测试群/);
    assert.deepEqual(h.wsCreated[0].source, { kind: "directory", path: "/tmp/project" });
  });

  it("recreates the per-binding workspace after the binding cwd changes", async () => {
    const h = makeHarness({ workspaces: { entries: [] }, workspacePerBinding: true });
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    h.registry.handleTurnEnded("agent-1", completed("第一轮答复"));
    await flush();

    h.registry.resetTopicForCommand("om_1", false);
    const moved: ChatBinding = { ...binding, cwd: "/tmp/project-two" };
    h.registry.enqueue("om_1", "oc_group", "om_2", "第二条", moved);
    await flush();

    assert.equal(h.wsCreated.length, 2);
    assert.deepEqual(h.wsCreated[1].source, { kind: "directory", path: "/tmp/project-two" });
    assert.equal(h.wsAgentCreates.length, 2);
  });

  it("falls back to a standalone agents.create when the workspace create fails", async () => {
    const h = makeHarness({ workspaces: { entries: [], failCreate: true } });
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    assert.equal(h.wsAgentCreates.length, 0);
    assert.equal(h.created.length, 1);
    assert.equal(h.created[0].cwd, "/tmp/project");
    assert.equal(h.created[0].prompt, "第一条");
  });

  it("recreates the workspace and reruns the message after Paseo archived it", async () => {
    const h = makeHarness({ workspaces: { entries: [] }, workspacePerBinding: true });
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    h.registry.handleTurnEnded("agent-1", completed("第一轮答复"));
    await flush();

    // Archived in the Paseo client: the handle cached for this chat now fails
    // every create, and the daemon's workspace list no longer has it.
    h.archiveWorkspace("ws-new");
    h.registry.enqueue("om_2", "oc_group", "om_2", "第二条", binding);
    await flush();
    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.deepEqual(
      h.replies.map((reply) => reply.outcome.outcome),
      ["completed"],
      "the archived workspace never reaches the chat as a failure",
    );
    assert.equal(h.wsCreated.length, 2, "the workspace is resolved again and recreated");
    assert.match(String(h.wsCreated[1].title), /^飞书 · 测试群/);
    assert.deepEqual(h.wsCreated[1].source, { kind: "directory", path: "/tmp/project" });
    assert.equal(h.wsAgentCreates.length, 2);
    assert.equal(h.wsAgentCreates[1].prompt, "第二条", "the message is rerun in the new workspace");

    // The progress feed follows the rebuilt session, not the archived one.
    h.emitTimeline({
      type: "agent_stream",
      payload: {
        event: {
          type: "timeline",
          item: { type: "tool_call", name: "bash", detail: { command: "npm test" }, status: "running" },
        },
      },
    });
    assert.deepEqual(h.activities.map((entry) => entry.agentId), ["agent-2"]);

    h.registry.handleTurnEnded("agent-2", completed("新工作区答复"));
    await flush();
    assert.equal(h.replies[1]?.messageId, "om_2");
    assert.equal(h.replies[1]?.outcome.lastText, "新工作区答复");
  });

  it("does not rebuild a vanished agent into the workspace archived around it", async () => {
    const h = makeHarness({ workspaces: { entries: [] }, runError: "Agent agent-1 not found" });
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    h.registry.handleTurnEnded("agent-1", completed("第一轮答复"));
    await flush();

    // Archiving a workspace archives its agents; the plugin still holds both.
    h.archiveWorkspace("ws-new");
    h.registry.enqueue("om_1", "oc_group", "om_2", "第二条", binding);
    await flush();
    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.deepEqual(h.runCalls.map((call) => call.text), ["第二条"]);
    assert.equal(h.wsCreated.length, 2, "the rebuilt session is created in a live workspace");
    assert.equal(h.wsAgentCreates[1]?.prompt, "第二条");
    assert.deepEqual(
      h.replies.map((reply) => reply.outcome.outcome),
      ["completed"],
      "the second message gets no failure notice",
    );

    // The progress feed moves from the archived agent to the rebuilt one.
    h.emitTimeline({
      type: "agent_stream",
      payload: {
        event: {
          type: "timeline",
          item: { type: "tool_call", name: "bash", detail: { command: "npm test" }, status: "running" },
        },
      },
    });
    assert.deepEqual(h.activities.map((entry) => entry.agentId), ["agent-2"]);
  });
});

describe("binding directory changes", () => {
  const moved: ChatBinding = { ...binding, cwd: "/tmp/project-two" };

  it("rebuilds the topic session in the binding's new directory", async () => {
    const h = makeHarness();
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    h.registry.handleTurnEnded("agent-1", completed("第一轮答复"));
    await flush();

    assert.equal(h.registry.needsRebuild("om_1", binding), false);
    assert.equal(h.registry.needsRebuild("om_1", moved), true, "the rebuilt session needs the topic history again");
    h.registry.enqueue("om_1", "oc_group", "om_2", "第二条", moved);
    await flush();

    assert.equal(h.created.length, 2, "the topic continues on a session in the new directory");
    assert.equal(h.created[1].cwd, "/tmp/project-two");
    assert.equal(h.created[1].prompt, "第二条");
    assert.equal(h.runCalls.length, 0, "the old agent does not run the message");
    assert.equal(h.registry.ownsAgent("agent-1"), false);
    assert.equal(h.registry.agentIdForTopic("om_1"), "agent-2");
    assert.equal(h.registry.needsRebuild("om_1", moved), false, "the next message continues this session");
    assert.equal(h.notices.length, 1);
    assert.equal(h.notices[0].messageId, "om_2");
    assert.match(h.notices[0].text, /\/tmp\/project-two/);

    // One rebuild per directory change: the session built there is reused.
    h.registry.handleTurnEnded("agent-2", completed("第二轮答复"));
    await flush();
    h.registry.enqueue("om_1", "oc_group", "om_3", "第三条", moved);
    await flush();
    assert.equal(h.created.length, 2);
    assert.deepEqual(h.runCalls, [{ agentId: "agent-2", text: "第三条" }]);
    assert.equal(h.notices.length, 1);
  });

  it("keeps the session when the binding cwd is only spelled differently", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lark-cwd-"));
    try {
      const real = join(dir, "project");
      mkdirSync(real);
      symlinkSync(real, join(dir, "link"));
      const h = makeHarness();
      h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", { ...binding, cwd: real });
      await flush();
      h.registry.handleTurnEnded("agent-1", completed("第一轮答复"));
      await flush();

      const spellings = [real + "/", join(real, "..", "project"), join(dir, "link")];
      for (const [index, cwd] of spellings.entries()) {
        h.registry.enqueue("om_1", "oc_group", `om_respelled_${index}`, "换个写法", { ...binding, cwd });
        await flush();
        h.registry.handleTurnEnded("agent-1", completed("答复"));
        await flush();
      }
      assert.equal(h.created.length, 1, "another spelling of the same directory keeps the session");
      assert.deepEqual(
        h.runCalls.map((call) => call.agentId),
        ["agent-1", "agent-1", "agent-1"],
      );
      assert.deepEqual(h.notices, []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("moves a busy session only after its running turn ends", async () => {
    const h = makeHarness();
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    assert.equal(h.registry.needsRebuild("om_1", moved), true, "the queued message is assembled as a first one");

    h.registry.enqueue("om_1", "oc_group", "om_2", "第二条", moved);
    await flush();
    assert.equal(h.created.length, 1, "the running turn keeps its agent");
    assert.equal(h.registry.ownsAgent("agent-1"), true);

    h.registry.handleTurnEnded("agent-1", completed("第一轮答复"));
    await flush();
    assert.equal(h.created.length, 2);
    assert.equal(h.created[1].cwd, "/tmp/project-two");
    assert.equal(h.created[1].prompt, "第二条");
    // The "queued" notice, then the one about the moved session.
    assert.deepEqual(
      h.notices.map((notice) => notice.messageId),
      ["om_2", "om_2"],
    );
  });

  it("moves a guest session without announcing it", async () => {
    const guest = {
      openId: "ou_guest",
      name: "张三",
      scope: "只看本话题进度",
      expiresAt: 1_700_003_600_000,
      permission: "plan",
    };
    const h = makeHarness();
    h.registry.enqueue("om_1::guest", "oc_group", "om_1", "进度如何？", binding, undefined, null, guest);
    await flush();
    h.registry.handleTurnEnded("agent-1", completed("答复"));
    await flush();

    h.registry.enqueue("om_1::guest", "oc_group", "om_2", "现在呢？", moved, undefined, null, guest);
    await flush();
    assert.equal(h.created.length, 2);
    assert.equal(h.created[1].cwd, "/tmp/project-two");
    assert.deepEqual(h.notices, []);
  });

  it("records the session directory in the topic store", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lark-sessions-"));
    const storePath = join(dir, "topic-agents.json");
    try {
      const handle: SessionAgentHandle = {
        id: "agent-1",
        send: async () => {},
        run: async () => ({ status: "idle", error: null, lastMessage: "ok" }),
      };
      const registry = createSessionRegistry({
        paseo: {
          agents: {
            create: async () => handle,
            ref: () => {
              throw new Error("no ref");
            },
          },
        },
        getAiTitle: () => false,
        topicStorePath: storePath,
        topicStoreDebounceMs: 10,
        callbacks: { onReply: () => {}, onNotice: () => {} },
      });
      registry.enqueue("om_1", "oc_group", "om_1", "第一条", { ...binding, cwd: "~/project" });
      await flush();
      registry.dispose();
      const stored = JSON.parse(readFileSync(storePath, "utf8")).topics[0];
      assert.equal(stored.cwd, join(homedir(), "project"), "the resolved directory is what gets stored");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("moves a restored session whose stored directory no longer matches the binding", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lark-sessions-"));
    const storePath = join(dir, "topic-agents.json");
    try {
      writeFileSync(storePath, JSON.stringify({
        version: 1,
        topics: [{
          topicKey: "om_1",
          chatId: "oc_group",
          agentId: "agent-old",
          lastActivityAt: 0,
          cwd: "/tmp/project",
        }],
      }));
      const notices: string[] = [];
      const runCalls: string[] = [];
      const created: string[] = [];
      const registry = createSessionRegistry({
        paseo: {
          agents: {
            create: async (request) => {
              created.push(request.cwd);
              return {
                id: "agent-new",
                send: async () => {},
                run: async () => ({ status: "idle", error: null, lastMessage: "ok" }),
              };
            },
            ref: (id) => ({
              id,
              send: async () => {},
              run: async (text: string) => {
                runCalls.push(text);
                return { status: "idle", error: null, lastMessage: "ok" };
              },
            }),
          },
        },
        getAiTitle: () => false,
        topicStorePath: storePath,
        topicStoreDebounceMs: 10,
        callbacks: { onReply: () => {}, onNotice: (_chatId, _messageId, text) => notices.push(text) },
      });

      // Same directory: the stored session is resumed as before.
      registry.enqueue("om_1", "oc_group", "om_1", "第一问", binding);
      await flush();
      assert.deepEqual(runCalls, ["第一问"]);
      assert.deepEqual(created, []);
      registry.handleTurnEnded("agent-old", completed("答一"));
      await flush();

      // The binding moved meanwhile: the next message starts over there.
      registry.enqueue("om_1", "oc_group", "om_2", "第二问", moved);
      await flush();
      assert.deepEqual(runCalls, ["第一问"]);
      assert.deepEqual(created, ["/tmp/project-two"]);
      assert.equal(notices.length, 1);
      assert.match(notices[0], /从 `\/tmp\/project` 改为 `\/tmp\/project-two`/);
      registry.dispose();
      const stored = JSON.parse(readFileSync(storePath, "utf8")).topics[0];
      assert.equal(stored.agentId, "agent-new");
      assert.equal(stored.cwd, "/tmp/project-two");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("learns a stored session's directory from the agent when the mapping has none", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lark-sessions-"));
    const storePath = join(dir, "topic-agents.json");
    try {
      // Written before the directory was recorded.
      writeFileSync(storePath, JSON.stringify({
        version: 1,
        topics: [{ topicKey: "om_1", chatId: "oc_group", agentId: "agent-old", lastActivityAt: 0 }],
      }));
      const notices: string[] = [];
      const created: string[] = [];
      const registry = createSessionRegistry({
        paseo: {
          agents: {
            create: async (request) => {
              created.push(request.cwd);
              return {
                id: "agent-new",
                send: async () => {},
                run: async () => ({ status: "idle", error: null, lastMessage: "ok" }),
              };
            },
            ref: (id) => ({
              id,
              send: async () => {},
              run: async () => {
                throw new Error("a session in another directory must not run the message");
              },
              refresh: async () => {
                const snapshot = makeRefreshResult({ id });
                return { ...snapshot, agent: { ...snapshot.agent, cwd: "/tmp/old-project" } };
              },
            }),
          },
        },
        getAiTitle: () => false,
        topicStorePath: storePath,
        topicStoreDebounceMs: 10,
        callbacks: { onReply: () => {}, onNotice: (_chatId, _messageId, text) => notices.push(text) },
      });

      registry.enqueue("om_1", "oc_group", "om_1", "第一问", binding);
      await flush();
      assert.deepEqual(created, ["/tmp/project"], "the session moves to the binding's directory");
      assert.equal(notices.length, 1);
      assert.match(notices[0], /\/tmp\/old-project/);
      registry.dispose();
      const stored = JSON.parse(readFileSync(storePath, "utf8")).topics[0];
      assert.equal(stored.agentId, "agent-new");
      assert.equal(stored.cwd, "/tmp/project");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps a stored session whose directory cannot be learned", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lark-sessions-"));
    const storePath = join(dir, "topic-agents.json");
    try {
      const legacy = () =>
        writeFileSync(storePath, JSON.stringify({
          version: 1,
          topics: [{ topicKey: "om_1", chatId: "oc_group", agentId: "agent-old", lastActivityAt: 0 }],
        }));
      const makeRegistry = (refresh?: SessionAgentHandle["refresh"]) =>
        createSessionRegistry({
          paseo: {
            agents: {
              create: async () => {
                throw new Error("an unknown directory is not a move");
              },
              ref: (id) => ({
                id,
                send: async () => {},
                run: async () => ({ status: "idle", error: null, lastMessage: "ok" }),
                ...(refresh ? { refresh } : {}),
              }),
            },
          },
          getAiTitle: () => false,
          topicStorePath: storePath,
          topicStoreDebounceMs: 10,
          callbacks: { onReply: () => {}, onNotice: () => {} },
        });

      // An older host offers no refresh(): the directory stays unknown.
      legacy();
      const older = makeRegistry();
      older.enqueue("om_1", "oc_group", "om_1", "第一问", moved);
      await flush();
      assert.equal(older.ownsAgent("agent-old"), true);
      assert.equal(older.agentIdForTopic("om_1"), "agent-old");
      assert.equal(older.needsRebuild("om_1", moved), false);
      older.dispose();

      // A failed probe (offline, say) must not read as a move either.
      legacy();
      const offline = makeRegistry(async () => {
        throw new Error("daemon unreachable");
      });
      offline.enqueue("om_1", "oc_group", "om_1", "第一问", moved);
      await flush();
      assert.equal(offline.agentIdForTopic("om_1"), "agent-old");
      assert.equal(offline.needsRebuild("om_1", moved), false);
      offline.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("sameDirectory", () => {
  it("matches the spellings of one directory and tells others apart", () => {
    const dir = mkdtempSync(join(tmpdir(), "lark-cwd-"));
    try {
      const real = join(dir, "project");
      mkdirSync(real);
      symlinkSync(real, join(dir, "link"));
      assert.equal(sameDirectory(real, real), true);
      assert.equal(sameDirectory(real, real + "/"), true);
      assert.equal(sameDirectory(real, join(real, "..", "project")), true);
      assert.equal(sameDirectory(real, join(dir, "link")), true, "a symlink to the directory");
      assert.equal(sameDirectory(join(dir, "link"), real), true);
      assert.equal(sameDirectory("/", "//"), true);
      assert.equal(sameDirectory(real, dir), false, "the parent is another directory");
      assert.equal(sameDirectory(real, join(dir, "other")), false);
      // Paths that do not exist can only match by spelling.
      assert.equal(sameDirectory("/tmp/missing-a", "/tmp/missing-a"), true);
      assert.equal(sameDirectory("/tmp/missing-a", "/tmp/missing-a/"), true);
      assert.equal(sameDirectory("/tmp/missing-a", "/tmp/missing-b"), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("turn failure retries", () => {
  it("retries a transient failure on the same agent and answers afterwards", async () => {
    const h = makeHarness({ turnRetryDelaysMs: [10, 10] });
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    const agent = h.currentAgent();
    h.registry.handleTurnEnded(agent.id, completed("第一轮答复"));
    await flush();

    h.registry.enqueue("om_1", "oc_group", "om_2", "第二条", binding);
    await flush();
    h.finishRun({ status: "error", error: "HTTP 429", lastMessage: null });
    await flush();
    // No failure reply yet: the item sits at the queue head awaiting retry.
    assert.equal(h.replies.length, 1, "only the first turn has answered");
    assert.equal(h.registry.ownsAgent(agent.id), true, "transient failure keeps the agent");

    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.deepEqual(h.runCalls.map((call) => call.text), ["第二条", "第二条"]);
    h.finishRun({ status: "idle", error: null, lastMessage: "重试后的答复" });
    h.registry.handleTurnEnded(agent.id, completed("重试后的答复"));
    await flush();
    assert.equal(h.replies[h.replies.length - 1]?.messageId, "om_2");
    assert.equal(h.replies[h.replies.length - 1]?.outcome.lastText, "重试后的答复");

    // The retried turn must not leave a stale pending target behind: the next
    // turn replies under its own trigger message.
    h.registry.enqueue("om_1", "oc_group", "om_3", "第三条", binding);
    await flush();
    h.finishRun({ status: "idle", error: null, lastMessage: "第三轮答复" });
    h.registry.handleTurnEnded(agent.id, completed("第三轮答复"));
    await flush();
    assert.equal(h.replies[h.replies.length - 1]?.messageId, "om_3");
  });

  it("gives up after the retry budget, replies once, and rebuilds", async () => {
    const h = makeHarness({ turnRetryDelaysMs: [10, 10] });
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    const agent = h.currentAgent();
    h.registry.handleTurnEnded(agent.id, completed("第一轮答复"));
    await flush();

    h.registry.enqueue("om_1", "oc_group", "om_2", "第二条", binding);
    await flush();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      h.finishRun({ status: "error", error: "HTTP 503 Service Unavailable", lastMessage: null });
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    const failed = h.replies[h.replies.length - 1];
    assert.equal(failed?.outcome.outcome, "failed");
    assert.equal(failed?.outcome.retries, 2, "the retry count travels with the outcome");
    assert.doesNotMatch(failed?.outcome.lastError ?? "", /已自动重试/);
    assert.equal(h.registry.ownsAgent(agent.id), false, "exhausted retries rebuild the session");
    assert.equal(h.runCalls.length, 3, "one initial attempt plus two retries");

    h.registry.enqueue("om_1", "oc_group", "om_3", "第三条", binding);
    await flush();
    assert.equal(h.created.length, 2, "a fresh agent is created after the bailout");
  });

  it("fails fast on fatal errors without retrying", async () => {
    const h = makeHarness({ turnRetryDelaysMs: [10, 10] });
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    const agent = h.currentAgent();
    h.registry.handleTurnEnded(agent.id, completed("第一轮答复"));
    await flush();

    h.registry.enqueue("om_1", "oc_group", "om_2", "第二条", binding);
    await flush();
    h.finishRun({ status: "error", error: "HTTP 401", lastMessage: null });
    await flush();
    assert.equal(h.replies[h.replies.length - 1]?.outcome.outcome, "failed");
    assert.equal(h.runCalls.length, 1, "auth errors are not retried");
    assert.equal(h.registry.ownsAgent(agent.id), false);
  });

  it("queues new messages behind a pending retry", async () => {
    const h = makeHarness({ turnRetryDelaysMs: [10, 10] });
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    const agent = h.currentAgent();
    h.registry.handleTurnEnded(agent.id, completed("第一轮答复"));
    await flush();

    h.registry.enqueue("om_1", "oc_group", "om_2", "第二条", binding);
    await flush();
    h.finishRun({ status: "error", error: "ETIMEDOUT", lastMessage: null });
    await flush();
    // A message arriving during the backoff must not bypass the retry.
    h.registry.enqueue("om_1", "oc_group", "om_3", "第三条", binding);
    await flush();
    assert.equal(h.runCalls.length, 1);

    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.deepEqual(
      h.runCalls.map((call) => call.text),
      ["第二条", "第二条"],
      "the retried item stays ahead of the newer message",
    );
  });

  it("retries a failed turn_ended instead of replying immediately", async () => {
    const h = makeHarness({ turnRetryDelaysMs: [10, 10] });
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    const agent = h.currentAgent();
    h.registry.handleTurnEnded(agent.id, completed("第一轮答复"));
    await flush();

    h.registry.enqueue("om_1", "oc_group", "om_2", "第二条", binding);
    await flush();
    // The daemon reports provider failures through turn_ended, which usually
    // arrives before run() resolves; it must still take the retry path.
    h.registry.handleTurnEnded(agent.id, { outcome: "failed", lastText: null, lastError: "HTTP 429" });
    await flush();
    assert.equal(h.replies.length, 1, "no failure reply yet");
    assert.equal(h.registry.ownsAgent(agent.id), true, "transient failure keeps the agent");

    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(h.runCalls.length, 2, "the same turn was retried");
    h.finishRun({ status: "idle", error: null, lastMessage: "重试后的答复" });
    h.registry.handleTurnEnded(agent.id, completed("重试后的答复"));
    await flush();
    assert.equal(h.replies[h.replies.length - 1]?.messageId, "om_2");
    assert.equal(h.replies[h.replies.length - 1]?.outcome.retries, undefined);
  });

  it("retries a transient failure of the create-driven first turn", async () => {
    const h = makeHarness({ turnRetryDelaysMs: [10, 10] });
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    const agent = h.currentAgent();
    h.registry.handleTurnEnded(agent.id, {
      outcome: "failed",
      lastText: null,
      lastError: "HTTP 503 Service Unavailable",
    });
    await flush();
    assert.equal(h.replies.length, 0, "the first failure is retried, not reported");
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(h.created.length, 1, "the existing agent is reused");
    assert.deepEqual(h.runCalls.map((call) => call.text), ["第一条"], "the prompt is rerun");
    h.finishRun({ status: "idle", error: null, lastMessage: "重试成功" });
    h.registry.handleTurnEnded(agent.id, completed("重试成功"));
    await flush();
    assert.equal(h.replies[h.replies.length - 1]?.messageId, "om_1");
  });
});

describe("stuck-busy watchdog", () => {
  it("rebuilds and retries once when the agent is confirmed gone", async () => {
    const h = makeHarness({ stuckBusyMs: 40, refresh: async () => null });
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    const agent = h.currentAgent();
    // The create-driven turn never ends; the queued message must still be served.
    h.registry.enqueue("om_1", "oc_group", "om_2", "第二条", binding);
    await flush();
    assert.equal(h.registry.status()[0]?.queued, 1);

    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.ok(h.notices.some((notice) => notice.text.includes("重试一次")));
    assert.equal(h.registry.ownsAgent(agent.id), false);
    await flush();
    assert.equal(h.created.length, 2, "a fresh agent is created for the requeued request");
    assert.equal(h.created[1]?.prompt, "第一条", "the timed-out request is rerun, not dropped");

    // Finishing the rerun lets the queued message proceed on the same agent.
    const fresh = h.currentAgent();
    h.registry.handleTurnEnded(fresh.id, completed("第一条答复"));
    await flush();
    assert.deepEqual(h.runCalls.map((call) => call.text), ["第二条"]);
    assert.equal(h.created.length, 2);
  });

  it("keeps a turn that the agent reports as running", async () => {
    const h = makeHarness({
      stuckBusyMs: 20,
      refresh: async () => makeRefreshResult({ status: "running" }),
    });
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    const agent = h.currentAgent();

    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(h.created.length, 1, "a running agent must not be replaced");
    assert.equal(h.registry.ownsAgent(agent.id), true);
    assert.ok(
      h.notices.some(
        (notice) =>
          notice.text.includes("不会仅因耗时就重建会话") && notice.text.includes("Agent 状态：running"),
      ),
      "the topic is told that the turn is still running with the real agent status",
    );

    h.registry.handleTurnEnded(agent.id, completed("终于完成"));
    await flush();
    assert.equal(h.replies[h.replies.length - 1]?.outcome.lastText, "终于完成");
  });

  it("treats an initializing agent as still running instead of unreadable", async () => {
    const h = makeHarness({
      stuckBusyMs: 20,
      refresh: async () => makeRefreshResult({ status: "initializing" }),
    });
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    const agent = h.currentAgent();

    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(h.created.length, 1, "an initializing agent must not be replaced");
    assert.equal(h.registry.ownsAgent(agent.id), true);
    assert.ok(
      h.notices.some((notice) => notice.text.includes("Agent 状态：initializing")),
      "the topic is told that the turn is initializing",
    );
    h.registry.dispose();
  });

  it("recovers the final reply when the agent is idle but turn_ended was lost", async () => {
    const h = makeHarness({
      stuckBusyMs: 20,
      refresh: async () => makeRefreshResult({ status: "idle", updatedAt: new Date().toISOString() }),
      fetchLastReply: async () => "补发答案",
    });
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    const agent = h.currentAgent();

    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(h.created.length, 1, "the existing agent is kept");
    assert.equal(h.registry.ownsAgent(agent.id), true);
    assert.equal(h.replies[h.replies.length - 1]?.messageId, "om_1");
    assert.equal(h.replies[h.replies.length - 1]?.outcome.lastText, "补发答案");
  });

  it("does not resend a stale reply when the idle snapshot predates the turn", async () => {
    const h = makeHarness({
      stuckBusyMs: 20,
      refresh: async () =>
        makeRefreshResult({ status: "idle", updatedAt: new Date(Date.now() - 60_000).toISOString() }),
      fetchLastReply: async () => "上一轮的旧答案",
    });
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();

    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(h.replies.length, 0, "a reply from before the turn must not be sent");
    assert.ok(h.notices.some((notice) => notice.text.includes("没有取到最终回复")));
  });

  it("stops waiting immediately without retrying when the agent reports error", async () => {
    const h = makeHarness({
      stuckBusyMs: 20,
      refresh: async () => makeRefreshResult({ status: "error" }),
    });
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    const agent = h.currentAgent();

    await new Promise((resolve) => setTimeout(resolve, 35));
    assert.equal(h.created.length, 1, "an errored turn must not be rerun automatically");
    assert.equal(h.registry.ownsAgent(agent.id), false);
    assert.ok(h.notices.some((notice) => notice.text.includes("已失败或取消")));
  });

  it("stops waiting without retrying a turn that keeps running", async () => {
    const h = makeHarness({
      stuckBusyMs: 10,
      refresh: async () => makeRefreshResult({ status: "running" }),
    });
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    const agent = h.currentAgent();

    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(h.created.length, 1, "a still-running request must not be rerun");
    assert.equal(h.registry.ownsAgent(agent.id), false, "the mapping is released after the grace period");
    assert.ok(
      h.notices.some((notice) => notice.text.includes("仍在 Paseo 中运行") && notice.text.includes("没有自动重试")),
      "the topic is told that the turn is still running and no automatic retry happened",
    );
  });

  it("does not rebuild when the status probe itself fails", async () => {
    const h = makeHarness({
      stuckBusyMs: 10,
      refresh: async () => {
        throw new Error("TLS handshake timeout");
      },
    });
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    const agent = h.currentAgent();

    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(h.created.length, 1, "a failed probe must not be treated as a missing agent");
    assert.equal(h.registry.ownsAgent(agent.id), false, "the mapping is released without a retry");
    assert.ok(h.notices.some((notice) => notice.text.includes("状态无法确认")));
  });

  it("does not rebuild a permission wait on a new message", async () => {
    const h = makeHarness({ stuckBusyMs: 20 });
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    const agent = h.currentAgent();
    h.registry.handleTurnEnded(agent.id, completed("第一轮答复"));
    await flush();

    h.registry.enqueue("om_1", "oc_group", "om_2", "需要权限", binding);
    await flush();
    h.finishRun({ status: "permission", error: null, lastMessage: null });
    await new Promise((resolve) => setTimeout(resolve, 40));

    // Past the stuck threshold the watchdog only reminds; a new message must
    // not kill the pending permission request.
    h.registry.enqueue("om_1", "oc_group", "om_3", "顺手再问一句", binding);
    await flush();
    assert.equal(h.registry.ownsAgent(agent.id), true, "permission waits are not rebuilt");
    assert.equal(h.registry.status()[0]?.busy, true);
    assert.equal(h.registry.status()[0]?.queued, 1);

    h.registry.handleTurnEnded(agent.id, completed("批准后完成"));
    await flush();
    assert.equal(h.replies[h.replies.length - 1]?.messageId, "om_2");
  });

  it("only reminds once while a turn waits on a permission decision", async () => {
    const h = makeHarness({ stuckBusyMs: 20 });
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    const agent = h.currentAgent();
    h.registry.handleTurnEnded(agent.id, completed("第一轮答复"));
    await flush();

    h.registry.enqueue("om_1", "oc_group", "om_2", "需要权限", binding);
    await flush();
    h.finishRun({ status: "permission", error: null, lastMessage: null });
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.ok(h.notices.some((notice) => notice.text.includes("权限确认")));
    assert.equal(h.registry.ownsAgent(agent.id), true, "permission waits are not stuck");
    assert.equal(h.registry.status()[0]?.busy, true);

    h.registry.handleTurnEnded(agent.id, completed("批准后完成"));
    await flush();
    assert.equal(h.replies[h.replies.length - 1]?.messageId, "om_2");
  });
});

describe("topic agent store", () => {
  it("persists topic→agent mappings and resumes them after a restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lark-sessions-"));
    const storePath = join(dir, "topic-agents.json");
    try {
      const handle: SessionAgentHandle = {
        id: "agent-1",
        send: async () => {},
        run: async () => ({ status: "idle", error: null, lastMessage: "ok" }),
      };
      const first = createSessionRegistry({
        paseo: {
          agents: {
            create: async () => handle,
            ref: () => {
              throw new Error("no ref");
            },
          },
        },
        getAiTitle: () => false,
        topicStorePath: storePath,
        topicStoreDebounceMs: 10,
        callbacks: { onReply: () => {}, onNotice: () => {} },
      });
      first.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
      await flush();
      first.handleTurnEnded("agent-1", completed("ok"));
      await flush();
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.ok(existsSync(storePath), "the mapping must be persisted");

      // A new registry (daemon restart) re-attaches via agents.ref, not create.
      const runCalls: string[] = [];
      let recreated = 0;
      const restarted = createSessionRegistry({
        paseo: {
          agents: {
            create: async () => {
              recreated += 1;
              return { ...handle, id: "agent-2" };
            },
            ref: (id) => {
              assert.equal(id, "agent-1");
              return {
                ...handle,
                run: async (text: string) => {
                  runCalls.push(text);
                  return { status: "idle", error: null, lastMessage: "ok" };
                },
              };
            },
          },
        },
        getAiTitle: () => false,
        topicStorePath: storePath,
        topicStoreDebounceMs: 10,
        callbacks: { onReply: () => {}, onNotice: () => {} },
      });
      assert.equal(restarted.ownsAgent("agent-1"), true, "the reverse mapping is restored too");
      restarted.enqueue("om_1", "oc_group", "om_2", "重启后的问题", binding);
      await flush();
      assert.equal(recreated, 0, "the stored agent is resumed, not recreated");
      assert.deepEqual(runCalls, ["重启后的问题"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resumes a stored agent regardless of how old its last activity is", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lark-sessions-"));
    const storePath = join(dir, "topic-agents.json");
    try {
      writeFileSync(storePath, JSON.stringify({
        version: 1,
        topics: [{ topicKey: "om_1", chatId: "oc_group", agentId: "agent-old", lastActivityAt: 0 }],
      }));
      const runCalls: string[] = [];
      let created = 0;
      const registry = createSessionRegistry({
        paseo: {
          agents: {
            create: async () => {
              created += 1;
              throw new Error("an existing stored agent must be reused");
            },
            ref: (id) => ({
              id,
              send: async () => {},
              run: async (text: string) => {
                runCalls.push(text);
                return { status: "idle", error: null, lastMessage: "ok" };
              },
            }),
          },
        },
        getAiTitle: () => false,
        topicStorePath: storePath,
        topicStoreDebounceMs: 10,
        callbacks: { onReply: () => {}, onNotice: () => {} },
      });

      registry.enqueue("om_1", "oc_group", "om_1", "很久之后的问题", binding);
      await flush();
      assert.equal(created, 0, "a stored agent is reused no matter how old the mapping is");
      assert.deepEqual(runCalls, ["很久之后的问题"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back to a fresh agent when the stored one is gone", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lark-sessions-"));
    const storePath = join(dir, "topic-agents.json");
    try {
      writeFileSync(storePath, JSON.stringify({
        version: 1,
        topics: [{ topicKey: "om_1", chatId: "oc_group", agentId: "agent-gone", lastActivityAt: 0 }],
      }));
      let created = 0;
      const registry = createSessionRegistry({
        paseo: {
          agents: {
            create: async () => {
              created += 1;
              return {
                id: "agent-new",
                send: async () => {},
                run: async () => ({ status: "idle", error: null, lastMessage: "ok" }),
              };
            },
            ref: () => {
              throw new Error("agent deleted");
            },
          },
        },
        getAiTitle: () => false,
        topicStorePath: storePath,
        topicStoreDebounceMs: 10,
        callbacks: { onReply: () => {}, onNotice: () => {} },
      });
      registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
      await flush();
      assert.equal(created, 1, "an unresolvable stored agent degrades to a fresh create");
      assert.equal(registry.ownsAgent("agent-new"), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("validates a restored agent via refresh and creates when it is gone", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lark-sessions-"));
    const storePath = join(dir, "topic-agents.json");
    try {
      const storedAt = Date.now();
      writeFileSync(storePath, JSON.stringify({
        version: 1,
        topics: [{
          topicKey: "om_1",
          chatId: "oc_group",
          agentId: "agent-gone",
          lastActivityAt: storedAt,
          lastSeenMessageId: "om_prev",
        }],
      }));
      let created = 0;
      let refreshed = 0;
      const prompts: (string | undefined)[] = [];
      const registry = createSessionRegistry({
        paseo: {
          agents: {
            create: async (request) => {
              created += 1;
              prompts.push(request.prompt);
              return {
                id: "agent-new",
                send: async () => {},
                run: async () => ({ status: "idle", error: null, lastMessage: "ok" }),
              };
            },
            ref: () => ({
              id: "agent-gone",
              send: async () => {},
              run: async () => ({ status: "idle", error: null, lastMessage: "stale" }),
              refresh: async () => {
                refreshed += 1;
                return null;
              },
            }),
          },
        },
        getAiTitle: () => false,
        topicStorePath: storePath,
        topicStoreDebounceMs: 10,
        callbacks: { onReply: () => {}, onNotice: () => {} },
      });
      // A restored mapping is a row of the topic list before it is ever used:
      // the list is where the user looks for the agent behind a topic.
      assert.deepEqual(registry.status(), [{
        chatId: "oc_group",
        chatName: "",
        topicKey: "om_1",
        title: null,
        agentId: "agent-gone",
        busy: false,
        queued: 0,
        lastActivityAt: storedAt,
        archived: false,
      }]);
      assert.equal(registry.targetForAgent("agent-gone"), "om_prev", "permission notices keep a reply target");
      registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
      await flush();
      assert.equal(refreshed, 1, "the stored handle is validated before use");
      assert.equal(created, 1, "a missing agent is replaced for the current message");
      assert.equal(prompts[0], "第一条", "the current request is rerun on the new agent");
      assert.equal(registry.ownsAgent("agent-new"), true);
      assert.equal(registry.status().length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reruns the request when a restored agent disappears at run time", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lark-sessions-"));
    const storePath = join(dir, "topic-agents.json");
    try {
      writeFileSync(storePath, JSON.stringify({
        version: 1,
        topics: [{ topicKey: "om_1", chatId: "oc_group", agentId: "agent-gone", lastActivityAt: Date.now() }],
      }));
      const prompts: (string | undefined)[] = [];
      const replies: { messageId: string; outcome: TurnOutcome }[] = [];
      const registry = createSessionRegistry({
        paseo: {
          agents: {
            create: async (request) => {
              prompts.push(request.prompt);
              return {
                id: "agent-new",
                send: async () => {},
                run: async () => ({ status: "idle", error: null, lastMessage: "ok" }),
              };
            },
            ref: () => ({
              id: "agent-gone",
              send: async () => {},
              run: async () => {
                throw new Error("Agent not found: agent-gone");
              },
            }),
          },
        },
        getAiTitle: () => false,
        topicStorePath: storePath,
        topicStoreDebounceMs: 10,
        callbacks: {
          onReply: (_chatId, messageId, outcome) => replies.push({ messageId, outcome }),
          onNotice: () => {},
        },
      });
      registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
      await flush();
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(prompts.length, 1, "the request is rerun once on a fresh agent");
      assert.equal(prompts[0], "第一条");
      assert.equal(registry.ownsAgent("agent-new"), true);

      registry.handleTurnEnded("agent-new", completed("新会话答复"));
      await flush();
      assert.equal(replies[replies.length - 1]?.messageId, "om_1");
      assert.equal(replies[replies.length - 1]?.outcome.lastText, "新会话答复");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reruns a restored topic whose agent was archived together with its workspace", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lark-sessions-"));
    const storePath = join(dir, "topic-agents.json");
    try {
      writeFileSync(storePath, JSON.stringify({
        version: 1,
        topics: [{ topicKey: "om_1", chatId: "oc_group", agentId: "agent-gone", lastActivityAt: Date.now() }],
      }));
      const prompts: (string | undefined)[] = [];
      const replies: { messageId: string; outcome: TurnOutcome }[] = [];
      const registry = createSessionRegistry({
        paseo: {
          agents: {
            create: async () => {
              throw new Error("unexpected standalone create");
            },
            ref: () => ({
              id: "agent-gone",
              send: async () => {},
              run: async () => {
                // What the daemon answers for an archived agent.
                throw new Error("Agent is archived: agent-gone");
              },
            }),
          },
          workspaces: {
            list: async () => ({ entries: [] }),
            ref: () => {
              throw new Error("unexpected workspace ref");
            },
            create: async () => ({
              id: "ws-new",
              agents: {
                create: async (request: { prompt?: string }) => {
                  prompts.push(request.prompt);
                  return {
                    id: "agent-new",
                    send: async () => {},
                    run: async () => ({ status: "idle", error: null, lastMessage: "ok" }),
                  };
                },
              },
            }),
          },
        },
        getAiTitle: () => false,
        topicStorePath: storePath,
        topicStoreDebounceMs: 10,
        callbacks: {
          onReply: (_chatId, messageId, outcome) => replies.push({ messageId, outcome }),
          onNotice: () => {},
        },
      });
      registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
      await flush();
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.deepEqual(prompts, ["第一条"], "the request is rerun once, in a recreated workspace");
      assert.equal(replies.length, 0, "no failure notice");

      registry.handleTurnEnded("agent-new", completed("新会话答复"));
      await flush();
      assert.equal(replies[replies.length - 1]?.outcome.lastText, "新会话答复");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("dispose flushes the topic store and stops the watchdog", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lark-sessions-"));
    const storePath = join(dir, "topic-agents.json");
    try {
      const notices: string[] = [];
      const registry = createSessionRegistry({
        paseo: {
          agents: {
            create: async () => ({
              id: "agent-1",
              send: async () => {},
              run: async () => ({ status: "idle", error: null, lastMessage: "ok" }),
            }),
            ref: () => {
              throw new Error("unexpected ref");
            },
          },
        },
        getAiTitle: () => false,
        stuckBusyMs: 20,
        topicStorePath: storePath,
        topicStoreDebounceMs: 10_000,
        callbacks: {
          onReply: () => {},
          onNotice: (_chatId, _messageId, text) => notices.push(text),
        },
      });
      registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
      await flush();
      registry.dispose();
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(notices.length, 0, "the watchdog must not fire after dispose");
      assert.ok(existsSync(storePath), "dispose flushes the debounced store");
      const saved = JSON.parse(readFileSync(storePath, "utf8")) as { topics?: unknown[] };
      assert.equal(saved.topics?.length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("restart recovery", () => {
  const startedAt = 1_800_000_000_000;

  function writePendingStore(dir: string): string {
    const storePath = join(dir, "topic-agents.json");
    writeFileSync(
      storePath,
      JSON.stringify({
        version: 1,
        topics: [
          {
            topicKey: "om_1",
            chatId: "oc_group",
            agentId: "agent-1",
            lastActivityAt: startedAt + 1_000,
            lastSeenMessageId: "om_1",
            pendingTurn: { target: "om_1", startedAt },
          },
        ],
      }),
    );
    return storePath;
  }

  const handle: SessionAgentHandle = {
    id: "agent-1",
    send: async () => {},
    run: async () => ({ status: "idle", error: null, lastMessage: null }),
  };

  it("persists an in-flight turn and clears it on turn_ended", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lark-recovery-"));
    const storePath = join(dir, "topic-agents.json");
    try {
      const registry = createSessionRegistry({
        paseo: {
          agents: {
            create: async () => handle,
            ref: () => handle,
          },
        },
        getAiTitle: () => false,
        topicStorePath: storePath,
        topicStoreDebounceMs: 10,
        callbacks: { onReply: () => {}, onNotice: () => {} },
      });
      registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
      await flush();

      const saved = JSON.parse(readFileSync(storePath, "utf8")) as {
        topics?: { pendingTurn?: { target?: string | null; startedAt?: number } }[];
      };
      assert.equal(saved.topics?.[0]?.pendingTurn?.target, "om_1");

      registry.handleTurnEnded("agent-1", completed("done"));
      await new Promise((resolve) => setTimeout(resolve, 40));
      const after = JSON.parse(readFileSync(storePath, "utf8")) as {
        topics?: { pendingTurn?: unknown }[];
      };
      assert.equal(after.topics?.[0]?.pendingTurn, undefined);
      registry.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps the pending marker when the plugin unloads mid-turn", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lark-recovery-"));
    const storePath = join(dir, "topic-agents.json");
    try {
      const registry = createSessionRegistry({
        paseo: {
          agents: {
            create: async () => handle,
            ref: () => handle,
          },
        },
        getAiTitle: () => false,
        topicStorePath: storePath,
        topicStoreDebounceMs: 10,
        callbacks: { onReply: () => {}, onNotice: () => {} },
      });
      registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
      await flush();
      registry.dispose();

      const saved = JSON.parse(readFileSync(storePath, "utf8")) as {
        topics?: { pendingTurn?: { target?: string | null } }[];
      };
      assert.equal(saved.topics?.[0]?.pendingTurn?.target, "om_1");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("restores a running turn and replies when it finishes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lark-recovery-"));
    const storePath = writePendingStore(dir);
    const replies: { messageId: string; outcome: TurnOutcome }[] = [];
    const notices: string[] = [];
    try {
      const registry = createSessionRegistry({
        paseo: {
          agents: {
            list: async () => ({ entries: [{ agent: { id: "agent-1", status: "running" } }] }),
            create: async () => {
              throw new Error("a running turn must not create a new agent");
            },
            ref: () => ({
              ...handle,
              refresh: async () => makeRefreshResult({ status: "running" }),
            }),
          },
        },
        getAiTitle: () => false,
        topicStorePath: storePath,
        topicStoreDebounceMs: 10,
        callbacks: {
          onReply: (_chatId, messageId, outcome) => replies.push({ messageId, outcome }),
          onNotice: (_chatId, _messageId, text) => notices.push(text),
        },
      });

      await registry.recoverPendingTurns();
      assert.equal(registry.sessionInfo("om_1", "oc_group").busy, true);
      assert.equal(replies.length, 0);
      assert.equal(notices.length, 0);

      registry.handleTurnEnded("agent-1", completed("final answer"));
      await flush();
      assert.equal(replies[0]?.messageId, "om_1");
      assert.equal(replies[0]?.outcome.lastText, "final answer");
      assert.equal(registry.sessionInfo("om_1", "oc_group").busy, false);
      registry.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("resends a finished turn from the timeline after a restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lark-recovery-"));
    const storePath = writePendingStore(dir);
    const recovered: { text: string; topicKey: string }[] = [];
    const notices: string[] = [];
    try {
      const registry = createSessionRegistry({
        paseo: {
          agents: {
            list: async () => ({ entries: [{ agent: { id: "agent-1", status: "idle" } }] }),
            create: async () => {
              throw new Error("a finished turn must not create a new agent");
            },
            ref: () => handle,
          },
        },
        getAiTitle: () => false,
        topicStorePath: storePath,
        topicStoreDebounceMs: 10,
        fetchLastReply: async () => "recovered answer",
        callbacks: {
          onReply: () => {},
          onRecoveredReply: (_chatId, _messageId, text, topicKey) => recovered.push({ text, topicKey }),
          onNotice: (_chatId, _messageId, text) => notices.push(text),
        },
      });

      await registry.recoverPendingTurns();
      assert.deepEqual(recovered, [{ text: "recovered answer", topicKey: "om_1" }]);
      assert.equal(notices.length, 0);
      assert.equal(registry.sessionInfo("om_1", "oc_group").busy, false);
      await new Promise((resolve) => setTimeout(resolve, 40));
      const after = JSON.parse(readFileSync(storePath, "utf8")) as {
        topics?: { pendingTurn?: unknown }[];
      };
      assert.equal(after.topics?.[0]?.pendingTurn, undefined);
      registry.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("notifies the topic when the restored agent is gone", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lark-recovery-"));
    const storePath = writePendingStore(dir);
    const notices: string[] = [];
    try {
      const registry = createSessionRegistry({
        paseo: {
          agents: {
            list: async () => ({ entries: [] }),
            create: async () => {
              throw new Error("must not create");
            },
            ref: () => ({ ...handle, refresh: async () => null }),
          },
        },
        getAiTitle: () => false,
        topicStorePath: storePath,
        topicStoreDebounceMs: 10,
        callbacks: {
          onReply: () => {},
          onNotice: (_chatId, _messageId, text) => notices.push(text),
        },
      });

      await registry.recoverPendingTurns();
      assert.equal(notices.length, 1);
      assert.match(notices[0] ?? "", /重启中断/);
      assert.equal(registry.sessionInfo("om_1", "oc_group").busy, false);
      registry.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not resend an assistant message from before the turn started", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lark-recovery-"));
    const storePath = writePendingStore(dir);
    const notices: string[] = [];
    try {
      const registry = createSessionRegistry({
        paseo: {
          agents: {
            list: async () => ({ entries: [{ agent: { id: "agent-1", status: "idle" } }] }),
            create: async () => {
              throw new Error("must not create");
            },
            ref: () => ({
              ...handle,
              refresh: async () =>
                makeRefreshResult({
                  status: "idle",
                  updatedAt: new Date(startedAt - 1_000).toISOString(),
                }),
            }),
          },
        },
        getAiTitle: () => false,
        topicStorePath: storePath,
        topicStoreDebounceMs: 10,
        fetchLastReply: async () => "old answer from a previous turn",
        callbacks: {
          onReply: () => {},
          onNotice: (_chatId, _messageId, text) => notices.push(text),
        },
      });

      await registry.recoverPendingTurns();
      assert.equal(notices.length, 1);
      assert.match(notices[0] ?? "", /重启中断/);
      assert.doesNotMatch(notices[0] ?? "", /old answer/);
      registry.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps waiting when refresh reports running even without agents.list", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lark-recovery-"));
    const storePath = writePendingStore(dir);
    const notices: string[] = [];
    const recovered: string[] = [];
    try {
      const registry = createSessionRegistry({
        paseo: {
          agents: {
            create: async () => {
              throw new Error("must not create");
            },
            ref: () => ({
              ...handle,
              refresh: async () => makeRefreshResult({ status: "running" }),
            }),
          },
        },
        getAiTitle: () => false,
        topicStorePath: storePath,
        topicStoreDebounceMs: 10,
        fetchLastReply: async () => "should not recover while running",
        callbacks: {
          onReply: () => {},
          onRecoveredReply: (_chatId, _messageId, text) => recovered.push(text),
          onNotice: (_chatId, _messageId, text) => notices.push(text),
        },
      });

      await registry.recoverPendingTurns();
      assert.equal(registry.sessionInfo("om_1", "oc_group").busy, true);
      assert.equal(notices.length, 0);
      assert.equal(recovered.length, 0);
      registry.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("recovers a finished turn when refresh reports idle with updatedAt at or after startedAt", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lark-recovery-"));
    const storePath = writePendingStore(dir);
    const recovered: string[] = [];
    const notices: string[] = [];
    try {
      const registry = createSessionRegistry({
        paseo: {
          agents: {
            create: async () => {
              throw new Error("must not create");
            },
            ref: () => ({
              ...handle,
              refresh: async () =>
                makeRefreshResult({
                  status: "idle",
                  updatedAt: new Date(startedAt + 2_000).toISOString(),
                }),
            }),
          },
        },
        getAiTitle: () => false,
        topicStorePath: storePath,
        topicStoreDebounceMs: 10,
        fetchLastReply: async () => "fresh recovered answer",
        callbacks: {
          onReply: () => {},
          onRecoveredReply: (_chatId, _messageId, text) => recovered.push(text),
          onNotice: (_chatId, _messageId, text) => notices.push(text),
        },
      });

      await registry.recoverPendingTurns();
      assert.deepEqual(recovered, ["fresh recovered answer"]);
      assert.equal(notices.length, 0);
      assert.equal(registry.sessionInfo("om_1", "oc_group").busy, false);
      registry.dispose();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("default system prompt", () => {
  it("marks transcript blocks as data when the binding sets none", async () => {
    const h = makeHarness();
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", { ...binding, systemPrompt: "" });
    await flush();
    assert.match(h.created[0].config.systemPrompt ?? "", /聊天记录/);
    assert.match(h.created[0].config.systemPrompt ?? "", /【本次消息】/);
  });

  it("appends the lark-cli capability pointer to the default prompt", async () => {
    const h = makeHarness({ getLarkCliPath: () => "/opt/homebrew/bin/lark-cli" });
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", { ...binding, systemPrompt: "" });
    await flush();
    const prompt = h.created[0].config.systemPrompt ?? "";
    assert.match(prompt, /### 飞书能力（lark-cli）/);
    assert.match(prompt, /\/opt\/homebrew\/bin\/lark-cli skills list/);
    assert.match(prompt, /skills read lark-im/);
    assert.match(prompt, /chat-id oc_group/);
    assert.match(prompt, /\+chat-messages-list/);
    assert.match(prompt, /\+threads-messages-list --thread om_1/);
    assert.match(prompt, /写操作必须先向用户确认/);
  });

  it("omits the lark-cli pointer when lark-cli is unavailable", async () => {
    const h = makeHarness();
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", { ...binding, systemPrompt: "" });
    await flush();
    assert.doesNotMatch(h.created[0].config.systemPrompt ?? "", /### 飞书能力/);
  });

  it("skips the thread command for p2p chats", async () => {
    const h = makeHarness({ getLarkCliPath: () => "/opt/homebrew/bin/lark-cli" });
    h.registry.enqueue("oc_dm", "oc_dm", "om_1", "第一条", { ...binding, systemPrompt: "" });
    await flush();
    const prompt = h.created[0].config.systemPrompt ?? "";
    assert.match(prompt, /\+chat-messages-list/);
    assert.doesNotMatch(prompt, /\+threads-messages-list/);
  });

  it("keeps the binding's own system prompt verbatim", async () => {
    const h = makeHarness({ getLarkCliPath: () => "/opt/homebrew/bin/lark-cli" });
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    assert.equal(h.created[0].config.systemPrompt, "用中文回答");
  });

  it("appends the reply instruction after the system prompt", async () => {
    const h = makeHarness();
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", {
      ...binding,
      replyInstruction: "用 3-5 句回答，先说结论",
    });
    await flush();
    const prompt = h.created[0].config.systemPrompt ?? "";
    assert.match(prompt, /^用中文回答/);
    assert.match(prompt, /### 回复要求/);
    assert.match(prompt, /3-5 句/);
  });

  it("keeps the dedicated rewrite instruction out of the system prompt", async () => {
    const h = makeHarness();
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", {
      ...binding,
      replyInstruction: "",
      replyRewrite: "always",
      rewriteInstruction: "面向非技术同事，不超过 150 字",
    });
    await flush();
    const prompt = h.created[0].config.systemPrompt ?? "";
    assert.doesNotMatch(prompt, /### 回复要求/);
    assert.doesNotMatch(prompt, /面向非技术同事/);
  });

  it("appends the group member directory to new post sessions", async () => {
    const h = makeHarness({
      getMemberDirectory: async () => "### 群成员目录（仅用于 @）\n- [机器人] OpsBot · open_id: `ou_bot`\n- [成员] 张三 · open_id: `ou_zhang`",
    });
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", {
      ...binding,
      replyFormat: "post",
    });
    await flush();
    const prompt = h.created[0].config.systemPrompt ?? "";
    assert.match(prompt, /群成员目录/);
    assert.match(prompt, /OpsBot/);
    assert.match(prompt, /张三/);
    assert.match(prompt, /ou_zhang/);
  });
});

describe("live activity forwarding", () => {
  it("normalizes tool calls and assistant text from the agent stream", async () => {
    const h = makeHarness();
    h.registry.enqueue("om_1", "oc_group", "om_1", "跑测试", binding);
    await flush();

    h.emitTimeline({
      type: "agent_stream",
      payload: {
        event: {
          type: "timeline",
          item: { type: "tool_call", name: "bash", detail: { command: "npm test" }, status: "running" },
        },
      },
    });
    h.emitTimeline({
      type: "agent_stream",
      payload: { event: { type: "timeline", item: { type: "assistant_message", text: "第一行\n最后一行" } } },
    });
    assert.equal(h.activities.length, 2);
    assert.equal(h.activities[0]?.activity.kind, "tool");
    assert.equal(h.activities[0]?.activity.tool, "bash");
    assert.equal(h.activities[0]?.activity.text, "npm test");
    assert.equal(h.activities[1]?.activity.kind, "text");
    assert.equal(h.activities[1]?.activity.text, "最后一行");
  });
});

describe("guest sessions", () => {
  const guest = {
    openId: "ou_guest",
    name: "张三",
    scope: "只看本话题进度",
    expiresAt: 1_700_003_600_000,
    permission: "plan",
  };

  it("uses the guest brief, the forced mode, and none of the owner's prompt", async () => {
    const h = makeHarness();
    h.registry.enqueue(
      "om_1::guest",
      "oc_group",
      "om_1",
      "进度如何？",
      { ...binding, replyInstruction: "用三句话回答" },
      undefined,
      null,
      guest,
    );
    await flush();
    assert.equal(h.created.length, 1);
    const config = h.created[0].config;
    assert.match(config.systemPrompt ?? "", /协作访客/);
    assert.match(config.systemPrompt ?? "", /张三/);
    assert.match(config.systemPrompt ?? "", /只看本话题进度/);
    assert.match(config.systemPrompt ?? "", /只读/);
    assert.doesNotMatch(config.systemPrompt ?? "", /用中文回答/);
    assert.doesNotMatch(config.systemPrompt ?? "", /用三句话回答/);
    assert.equal(config.modeId, "plan");
    assert.equal(h.created[0].labels?.["lark-bot-guest"], "1");
    assert.match(h.created[0].title ?? "", /协作访客/);
  });

  it("forces the dsh read-only preset even when the binding is full access", async () => {
    const h = makeHarness();
    h.registry.enqueue(
      "om_1::guest",
      "oc_group",
      "om_1",
      "进度如何？",
      { ...binding, provider: "dsh", permission: "danger-full-access" },
      undefined,
      null,
      { ...guest, permission: "read-only" },
    );
    await flush();
    const config = h.created[0].config;
    assert.equal(config.providerOptions?.paseo_dsh_permission_preset, "read-only");
    assert.equal(config.modeId, undefined);
  });

  it("never lets a fresh main-stream command target the guest session", async () => {
    const h = makeHarness();
    h.registry.enqueue(
      "om_1::guest",
      "oc_group",
      "om_1",
      "访客的问题",
      binding,
      undefined,
      null,
      guest,
    );
    await flush();
    assert.equal(h.registry.latestTopicKey("oc_group"), null);
    h.registry.enqueue("om_1", "oc_group", "om_2", "负责人的问题", binding);
    await flush();
    assert.equal(h.registry.latestTopicKey("oc_group"), "om_1");
  });

  it("keeps the guest session separate from the owner session", async () => {
    const h = makeHarness();
    h.registry.enqueue("om_1", "oc_group", "om_1", "负责人的问题", binding);
    await flush();
    const ownerAgent = h.currentAgent().id;
    h.registry.enqueue(
      "om_1::guest",
      "oc_group",
      "om_2",
      "访客的问题",
      binding,
      undefined,
      null,
      guest,
    );
    await flush();
    assert.equal(h.created.length, 2, "guest gets its own agent");
    assert.notEqual(h.currentAgent().id, ownerAgent);
    assert.equal(h.runCalls.length, 0, "both first turns run through create()");
  });
});

describe("recalled trigger messages", () => {
  const canceled = (): TurnOutcome => ({ outcome: "canceled", lastText: null, lastError: null });
  const withdrawnIds = (h: Harness): string[] => h.withdrawn.map((entry) => entry.messageId);

  it("lists the messages its queued and running turns still own", async () => {
    const h = makeHarness();
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    h.registry.enqueue("om_1", "oc_group", "om_2", "第二条", binding);
    await flush();
    assert.deepEqual(h.registry.pendingMessageIds(), [
      { messageId: "om_1", chatId: "oc_group", topicKey: "om_1" },
      { messageId: "om_2", chatId: "oc_group", topicKey: "om_1" },
    ]);
  });

  it("is a no-op for a message no turn owns", () => {
    const h = makeHarness();
    assert.deepEqual(h.registry.withdrawMessage("om_x"), { action: "none" });
    assert.deepEqual(h.withdrawn, []);
  });

  it("drops a recalled message from the queue without starting it", async () => {
    const h = makeHarness();
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    const agent = h.currentAgent();
    h.registry.enqueue("om_1", "oc_group", "om_2", "第二条", binding);
    h.registry.enqueue("om_1", "oc_group", "om_3", "第三条", binding);

    assert.deepEqual(h.registry.withdrawMessage("om_2"), {
      action: "dequeued",
      chatId: "oc_group",
      topicKey: "om_1",
    });
    assert.equal(h.registry.status()[0].queued, 1);
    assert.deepEqual(h.registry.withdrawMessage("om_2"), { action: "none" });

    h.registry.handleTurnEnded(agent.id, completed("第一轮答复"));
    await flush();
    assert.deepEqual(h.runCalls.map((call) => call.text), ["第三条"]);
    assert.deepEqual(h.withdrawn, [], "nothing had started, so nothing has to be closed");
  });

  it("stops a running turn through reload() and ends it without a reply", async () => {
    const reloads: string[] = [];
    const h = makeHarness({
      reload: async () => {
        reloads.push("reloaded");
        return null;
      },
    });
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    const agent = h.currentAgent();

    const result = h.registry.withdrawMessage("om_1");
    assert.equal(result.action, "cancelling");
    if (result.action !== "cancelling") return;
    assert.deepEqual(reloads, ["reloaded"]);
    assert.equal(h.registry.status()[0].busy, true, "busy until the daemon confirms the stop");
    assert.deepEqual(h.registry.pendingMessageIds(), [], "a withdrawn trigger is not read again");
    assert.deepEqual(h.registry.withdrawMessage("om_1"), { action: "none" });

    h.registry.handleTurnEnded(agent.id, canceled());
    await result.done;
    assert.deepEqual(h.withdrawn, [
      { chatId: "oc_group", messageId: "om_1", topicKey: "om_1", reason: "recalled" },
    ]);
    assert.deepEqual(h.replies, []);
    assert.equal(h.registry.status()[0].busy, false);
    assert.equal(h.registry.status()[0].agentId, agent.id, "the agent keeps its restored history");
  });

  it("keeps the agent for later messages and drops the recalled turn's reply", async () => {
    const h = makeHarness({ reload: async () => null });
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    const agent = h.currentAgent();
    h.registry.handleTurnEnded(agent.id, completed("第一轮答复"));
    await flush();

    h.registry.enqueue("om_1", "oc_group", "om_2", "第二条", binding);
    await flush();
    assert.deepEqual(h.runCalls.map((call) => call.text), ["第二条"]);
    h.registry.enqueue("om_1", "oc_group", "om_3", "第三条", binding);

    const result = h.registry.withdrawMessage("om_2");
    if (result.action !== "cancelling") throw new Error("expected a cancelling turn");
    // run() resolving after the reload must not turn into a reply.
    h.finishRun({ status: "idle", error: null, lastMessage: "被撤回那轮的半截回复" });
    await flush();
    assert.deepEqual(h.replies.map((reply) => reply.messageId), ["om_1"]);

    h.registry.handleTurnEnded(agent.id, canceled());
    await result.done;
    await flush();
    assert.deepEqual(h.replies.map((reply) => reply.messageId), ["om_1"]);
    assert.deepEqual(h.runCalls.map((call) => call.text), ["第二条", "第三条"]);
    assert.equal(h.created.length, 1, "the third message reuses the agent");
  });

  it("does not retry or requeue a withdrawn turn that fails instead of cancelling", async () => {
    const h = makeHarness({
      reload: async () => null,
      turnRetryDelaysMs: [1, 1],
    });
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    const agent = h.currentAgent();
    const result = h.registry.withdrawMessage("om_1");
    if (result.action !== "cancelling") throw new Error("expected a cancelling turn");

    h.registry.handleTurnEnded(agent.id, {
      outcome: "failed",
      lastText: null,
      lastError: "HTTP 503 provider overloaded",
    });
    await result.done;
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(h.replies, [], "no failure notice for a message nobody can read anymore");
    assert.equal(h.created.length, 1, "the recalled prompt is not rerun");
  });

  it("abandons the turn on a host without reload and starts the next message on a new agent", async () => {
    const h = makeHarness();
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    const first = h.currentAgent();
    h.registry.enqueue("om_1", "oc_group", "om_2", "第二条", binding);

    const result = h.registry.withdrawMessage("om_1");
    if (result.action !== "cancelling") throw new Error("expected a cancelling turn");
    await result.done;
    await flush();
    assert.deepEqual(withdrawnIds(h), ["om_1"]);
    assert.equal(h.created.length, 2, "the recalled prompt's agent is not reused");
    assert.equal(h.registry.ownsAgent(first.id), false);

    // The old agent finishing late must not pass for the new turn's end.
    h.registry.handleTurnEnded(first.id, completed("旧轮次的迟到回复"));
    await flush();
    assert.deepEqual(h.replies, []);
  });

  it("releases at once when reload reports the agent is gone", async () => {
    const h = makeHarness({
      reload: async () => {
        throw new Error("Agent agent-1 not found");
      },
    });
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();

    const result = h.registry.withdrawMessage("om_1");
    if (result.action !== "cancelling") throw new Error("expected a cancelling turn");
    await result.done;
    assert.deepEqual(withdrawnIds(h), ["om_1"]);
    assert.equal(h.registry.status().length, 0, "a vanished agent leaves no live topic behind");
  });

  it("abandons a withdrawn turn that never reports its end", async () => {
    const h = makeHarness({ reload: async () => null, withdrawGraceMs: 20 });
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    const agent = h.currentAgent();

    const result = h.registry.withdrawMessage("om_1");
    if (result.action !== "cancelling") throw new Error("expected a cancelling turn");
    // The grace timer is unref'ed like every registry timer; keep the loop up for it.
    await new Promise((resolve) => setTimeout(resolve, 80));
    await result.done;
    assert.deepEqual(withdrawnIds(h), ["om_1"]);
    assert.equal(h.registry.ownsAgent(agent.id), false);
    assert.deepEqual(h.replies, []);
  });

  it("stops a turn whose agent was still being created when the message was recalled", async () => {
    const reloads: string[] = [];
    const h = makeHarness({
      reload: async () => {
        reloads.push("reloaded");
        return null;
      },
    });
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    // No flush yet: ensureAgent() has not returned, so there is nothing to reload.
    const result = h.registry.withdrawMessage("om_1");
    if (result.action !== "cancelling") throw new Error("expected a cancelling turn");
    assert.deepEqual(reloads, []);

    await flush();
    assert.equal(h.created.length, 1, "create() was already under way with the recalled prompt");
    assert.deepEqual(reloads, ["reloaded"], "the fresh agent is stopped as soon as it exists");
    assert.equal(h.registry.status()[0].busy, true);

    h.registry.handleTurnEnded(h.currentAgent().id, canceled());
    await result.done;
    assert.deepEqual(h.replies, []);
    assert.deepEqual(withdrawnIds(h), ["om_1"]);
  });

  it("lets a withdrawn turn's caller go when the topic is reset meanwhile", async () => {
    const h = makeHarness({ reload: async () => null });
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    const result = h.registry.withdrawMessage("om_1");
    if (result.action !== "cancelling") throw new Error("expected a cancelling turn");

    h.registry.resetTopicForCommand("om_1", true);
    await result.done;
    assert.deepEqual(withdrawnIds(h), [], "/new closed the topic; nothing is left to report");
  });
});

describe("stopTopic", () => {
  const canceled = (): TurnOutcome => ({ outcome: "canceled", lastText: null, lastError: null });
  const withdrawnIds = (h: Harness): string[] => h.withdrawn.map((entry) => entry.messageId);
  const running = <T extends { done: Promise<unknown> | null }>(stopped: T): T & { done: Promise<unknown> } => {
    assert.ok(stopped.done, "expected a running turn");
    return stopped as T & { done: Promise<unknown> };
  };

  it("only answers about the queue when nothing is running", async () => {
    const h = makeHarness();
    assert.deepEqual(h.registry.stopTopic("om_never_seen"), { dropped: [], done: null });

    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    h.registry.handleTurnEnded(h.currentAgent().id, completed("答复"));
    await flush();
    assert.deepEqual(h.registry.stopTopic("om_1"), { dropped: [], done: null });
    assert.equal(h.registry.status()[0].agentId, "agent-1", "the session is kept");
    assert.deepEqual(withdrawnIds(h), []);
  });

  it("stops the running turn through reload(), drops the queue and keeps the agent", async () => {
    const reloads: string[] = [];
    const h = makeHarness({
      reload: async () => {
        reloads.push("reloaded");
        return null;
      },
    });
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    const agent = h.currentAgent();
    h.registry.enqueue("om_1", "oc_group", "om_2", "第二条", binding);
    h.registry.enqueue("om_1", "oc_group", "om_3", "第三条", binding);

    const stopped = running(h.registry.stopTopic("om_1"));
    assert.deepEqual(stopped.dropped, ["om_2", "om_3"], "both waiting messages are dropped, oldest first");
    assert.deepEqual(reloads, ["reloaded"]);
    assert.equal(h.registry.status()[0].busy, true, "busy until the daemon confirms the stop");

    h.registry.handleTurnEnded(agent.id, canceled());
    assert.equal(await stopped.done, "confirmed");
    await flush();
    assert.deepEqual(h.withdrawn, [
      { chatId: "oc_group", messageId: "om_1", topicKey: "om_1", reason: "stopped" },
    ]);
    assert.deepEqual(h.replies, [], "the stopped turn is not answered");
    assert.equal(h.runCalls.length, 0, "neither dropped message runs");
    assert.equal(h.registry.status()[0].busy, false);
    assert.equal(h.registry.status()[0].agentId, agent.id, "a stop interrupts the turn, not the session");

    // The session still works afterwards.
    h.registry.enqueue("om_1", "oc_group", "om_4", "停止之后的问题", binding);
    await flush();
    assert.deepEqual(h.runCalls.map((call) => call.text), ["停止之后的问题"]);
  });

  it("joins a stop that is already under way instead of interrupting twice", async () => {
    const reloads: string[] = [];
    const h = makeHarness({
      reload: async () => {
        reloads.push("reloaded");
        return null;
      },
    });
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    const agent = h.currentAgent();

    const recalled = h.registry.withdrawMessage("om_1");
    if (recalled.action !== "cancelling") throw new Error("expected a cancelling turn");
    const stopped = running(h.registry.stopTopic("om_1"));
    assert.deepEqual(stopped.dropped, []);
    assert.deepEqual(reloads, ["reloaded"], "one interruption, not two");

    h.registry.handleTurnEnded(agent.id, canceled());
    await recalled.done;
    assert.equal(await stopped.done, "confirmed");
    assert.deepEqual(h.withdrawn.map((entry) => entry.reason), ["recalled"], "who asked first picks the wording");
  });

  it("reports an abandoned turn on a host that cannot interrupt", async () => {
    const h = makeHarness();
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    const first = h.currentAgent();

    const stopped = running(h.registry.stopTopic("om_1"));
    assert.equal(await stopped.done, "abandoned");
    await flush();
    assert.deepEqual(withdrawnIds(h), ["om_1"]);
    assert.equal(h.registry.ownsAgent(first.id), false, "the agent may still finish the turn, so it is not reused");
    assert.deepEqual(h.replies, []);
  });

  it("lets the caller go when the topic is reset meanwhile", async () => {
    const h = makeHarness({ reload: async () => null });
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    const stopped = running(h.registry.stopTopic("om_1"));

    h.registry.resetTopicForCommand("om_1", true);
    assert.equal(await stopped.done, "abandoned");
    assert.deepEqual(withdrawnIds(h), [], "/new closed the topic; nothing is left to report");
  });
});

describe("agents archived in Paseo", () => {
  const completedTurn = (lastText: string): TurnOutcome => ({ outcome: "completed", lastText, lastError: null });
  const ARCHIVED_AT = "2026-12-13T08:23:28.536Z";

  it("releases the turn an archived agent was running and drops what queued behind it", async () => {
    const h = makeHarness();
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    const agent = h.currentAgent();
    h.registry.enqueue("om_1", "oc_group", "om_2", "第二条", binding);
    assert.equal(h.registry.status()[0].queued, 1);

    assert.deepEqual(h.registry.handleAgentArchived(agent.id), {
      chatId: "oc_group",
      topicKey: "om_1",
      messageId: "om_1",
      dropped: ["om_2"],
    });
    // With no live handle and nothing waiting, the topic is a stored mapping,
    // not a live status row; read it through sessionInfo().
    const info = () => h.registry.sessionInfo("om_1", "oc_group");
    assert.equal(info().busy, false, "not left waiting for a turn that cannot end");
    assert.equal(info().queued, 0);
    assert.equal(info().agentId, agent.id, "the mapping stays so the next message can resume it");
    assert.deepEqual(h.registry.pendingMessageIds(), []);

    // Nothing the daemon might still report for that turn is a reply of ours.
    h.registry.handleTurnEnded(agent.id, completedTurn("归档前的最后一句"));
    await flush();
    assert.deepEqual(h.replies, []);
    assert.deepEqual(h.withdrawn, [], "the caller of handleAgentArchived announces it; this is not a withdraw");
  });

  it("ignores agents that serve no topic, such as one-shot helpers", () => {
    const h = makeHarness();
    assert.equal(h.registry.handleAgentArchived("agent-title-helper"), null);
    assert.equal(h.registry.status().length, 0);
  });

  it("releases the turn when a message queues behind an agent archived without the plugin being told", async () => {
    let archivedAt: string | null = null;
    const h = makeHarness({
      archivedAt: () => archivedAt,
      refresh: async () => makeRefreshResult({ archivedAt }),
    });
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    const agent = h.currentAgent();

    // Archived in Paseo; no agent.archive.after reached the plugin.
    archivedAt = ARCHIVED_AT;
    h.registry.enqueue("om_1", "oc_group", "om_2", "第二条", binding);
    await flush();
    assert.ok(h.notices.some((notice) => notice.text.includes("已排队")), "the sender was told the message waits");
    assert.deepEqual(h.archivedTurns, [
      { chatId: "oc_group", topicKey: "om_1", messageId: "om_1", dropped: ["om_2"] },
    ]);
    const info = h.registry.sessionInfo("om_1", "oc_group");
    assert.equal(info.busy, false);
    assert.equal(info.queued, 0);
    assert.equal(info.agentId, agent.id);
    assert.deepEqual(h.registry.ownsAgent(agent.id), true);
  });

  it("keeps a busy topic waiting while its agent is merely running", async () => {
    const h = makeHarness({ refresh: async () => makeRefreshResult({ status: "running" }) });
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    h.registry.enqueue("om_1", "oc_group", "om_2", "第二条", binding);
    await flush();

    assert.deepEqual(h.archivedTurns, []);
    assert.equal(h.registry.status()[0].busy, true);
    assert.equal(h.registry.status()[0].queued, 1, "the message still waits for the running turn");
  });

  it("does not guess from a status that cannot be read", async () => {
    const h = makeHarness({
      refresh: async () => {
        throw new Error("daemon unreachable");
      },
    });
    h.registry.enqueue("om_1", "oc_group", "om_1", "第一条", binding);
    await flush();
    h.registry.enqueue("om_1", "oc_group", "om_2", "第二条", binding);
    await flush();

    assert.deepEqual(h.archivedTurns, []);
    assert.equal(h.registry.status()[0].busy, true);
    assert.equal(h.registry.status()[0].queued, 1);
  });

  /** A stored mapping whose agent Paseo has archived, as after a plugin restart. */
  function archivedStore(dir: string): string {
    const storePath = join(dir, "topic-agents.json");
    writeFileSync(
      storePath,
      JSON.stringify({
        version: 1,
        topics: [{ topicKey: "om_1", chatId: "oc_group", agentId: "agent-old", lastActivityAt: Date.now() }],
      }),
    );
    return storePath;
  }

  it("un-archives the stored agent on the next message and continues its history", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lark-sessions-"));
    try {
      let archivedAt: string | null = ARCHIVED_AT;
      const reloads: string[] = [];
      const runs: string[] = [];
      const unarchived: { chatId: string; topicKey: string; messageId: string; agentId: string }[] = [];
      const snapshot = (): SessionAgentRefreshResult =>
        makeRefreshResult({ id: "agent-old", archivedAt });
      const registry = createSessionRegistry({
        paseo: {
          agents: {
            create: async () => {
              throw new Error("the archived agent must be resumed, not replaced");
            },
            ref: () => ({
              id: "agent-old",
              send: async () => {},
              get archivedAt(): string | null {
                return archivedAt;
              },
              refresh: async () => snapshot(),
              reload: async () => {
                reloads.push("reloaded");
                archivedAt = null;
                return snapshot();
              },
              run: async (text) => {
                runs.push(text);
                return { status: "idle", error: null, lastMessage: "接着上次的说" };
              },
            }),
          },
        },
        getAiTitle: () => false,
        topicStorePath: archivedStore(dir),
        topicStoreDebounceMs: 10,
        callbacks: {
          onReply: () => {},
          onNotice: () => {},
          onAgentUnarchived: (chatId, topicKey, messageId, agentId) =>
            unarchived.push({ chatId, topicKey, messageId, agentId }),
        },
      });

      registry.enqueue("om_1", "oc_group", "om_2", "接着上次的", binding);
      await flush();
      assert.deepEqual(reloads, ["reloaded"]);
      assert.deepEqual(runs, ["接着上次的"], "the message runs on the un-archived agent");
      assert.deepEqual(unarchived, [
        { chatId: "oc_group", topicKey: "om_1", messageId: "om_2", agentId: "agent-old" },
      ]);
      assert.equal(registry.ownsAgent("agent-old"), true);
      assert.equal(registry.agentIdForTopic("om_1"), "agent-old");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("replaces the stored agent when the host cannot lift the archive", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lark-sessions-"));
    try {
      const prompts: (string | undefined)[] = [];
      const registry = createSessionRegistry({
        paseo: {
          agents: {
            create: async (request) => {
              prompts.push(request.prompt);
              return { id: "agent-new", send: async () => {}, run: async () => ({ status: "idle", error: null, lastMessage: "ok" }) };
            },
            ref: () => ({
              id: "agent-old",
              send: async () => {},
              // An older host: no reload, so the archive stays where it is.
              refresh: async () => makeRefreshResult({ id: "agent-old", archivedAt: ARCHIVED_AT }),
              run: async () => ({ status: "idle", error: null, lastMessage: "stale" }),
            }),
          },
        },
        getAiTitle: () => false,
        topicStorePath: archivedStore(dir),
        topicStoreDebounceMs: 10,
        callbacks: { onReply: () => {}, onNotice: () => {} },
      });

      registry.enqueue("om_1", "oc_group", "om_2", "第一条", binding);
      await flush();
      assert.deepEqual(prompts, ["第一条"], "the request is not lost: it starts a new session");
      assert.equal(registry.ownsAgent("agent-new"), true);
      assert.equal(registry.ownsAgent("agent-old"), false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("replaces the stored agent when reopening it fails because it is gone", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lark-sessions-"));
    try {
      let created = 0;
      const registry = createSessionRegistry({
        paseo: {
          agents: {
            create: async () => {
              created += 1;
              return { id: "agent-new", send: async () => {}, run: async () => ({ status: "idle", error: null, lastMessage: "ok" }) };
            },
            ref: () => ({
              id: "agent-old",
              send: async () => {},
              refresh: async () => null,
              reload: async () => {
                throw new Error("Agent agent-old not found");
              },
              run: async () => ({ status: "idle", error: null, lastMessage: "stale" }),
            }),
          },
        },
        getAiTitle: () => false,
        topicStorePath: archivedStore(dir),
        topicStoreDebounceMs: 10,
        callbacks: { onReply: () => {}, onNotice: () => {} },
      });

      registry.enqueue("om_1", "oc_group", "om_2", "第一条", binding);
      await flush();
      assert.equal(created, 1);
      assert.equal(registry.ownsAgent("agent-new"), true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("idle archive", () => {
  const HOUR = 3_600_000;
  const DAY = 24 * HOUR;
  const NOW = Date.UTC(2026, 11, 28, 12, 0, 0);
  const iso = (ms: number) => new Date(ms).toISOString();

  /** One agent as the fake daemon keeps it. */
  interface FakeAgent {
    title: string | null;
    status: SessionAgentRefreshResult["agent"]["status"];
    updatedAt: string;
    lastUserMessageAt: string | null;
    archivedAt: string | null;
    pendingPermissions: unknown[];
    /** refresh() answers null, as the daemon does for an agent that was deleted. */
    gone?: boolean;
    /** archive() rejects with this. */
    archiveError?: string;
  }

  interface Stored {
    topicKey: string;
    agentId: string;
    lastActivityAt: number;
    chatName?: string;
    title?: string;
    archivedAt?: number;
    /** A turn that was in flight when the plugin stopped; the topic is restored busy. */
    pendingTurn?: { target: string | null; startedAt: number };
  }

  interface IdleHarness {
    registry: ReturnType<typeof createSessionRegistry>;
    agents: Map<string, FakeAgent>;
    /** Agents whose archive() the fake daemon was asked for. */
    archived: string[];
    refreshed: string[];
    logs: string[];
    unarchived: { chatId: string; topicKey: string; messageId: string; agentId: string }[];
    runs: string[];
    /** What the topic store holds right now. */
    stored(): Array<Record<string, unknown>>;
  }

  function makeIdleHarness(
    stored: Stored[],
    agents: Record<string, Partial<FakeAgent>>,
    options: { archive?: boolean; reload?: boolean } = {},
  ): IdleHarness {
    const dir = mkdtempSync(join(tmpdir(), "lark-sessions-"));
    const storePath = join(dir, "topic-agents.json");
    writeFileSync(
      storePath,
      JSON.stringify({
        version: 1,
        topics: stored.map((entry) => ({ chatId: "oc_group", ...entry })),
      }),
    );
    const fake = new Map<string, FakeAgent>();
    for (const [id, agent] of Object.entries(agents)) {
      fake.set(id, {
        title: null,
        status: "closed",
        updatedAt: iso(NOW - 30 * HOUR),
        lastUserMessageAt: null,
        archivedAt: null,
        pendingPermissions: [],
        ...agent,
      });
    }
    const archived: string[] = [];
    const refreshed: string[] = [];
    const logs: string[] = [];
    const unarchived: IdleHarness["unarchived"] = [];
    const runs: string[] = [];
    const snapshotOf = (id: string): SessionAgentRefreshResult =>
      makeRefreshResult({
        id,
        status: fake.get(id)?.status,
        updatedAt: fake.get(id)?.updatedAt,
        lastUserMessageAt: fake.get(id)?.lastUserMessageAt,
        archivedAt: fake.get(id)?.archivedAt,
        title: fake.get(id)?.title,
        pendingPermissions: fake.get(id)?.pendingPermissions,
      });
    const handleFor = (id: string): SessionAgentHandle => ({
      id,
      send: async () => {},
      get archivedAt(): string | null {
        return fake.get(id)?.archivedAt ?? null;
      },
      refresh: async () => {
        refreshed.push(id);
        return fake.get(id)?.gone ? null : snapshotOf(id);
      },
      ...(options.reload === false
        ? {}
        : {
            reload: async () => {
              const agent = fake.get(id)!;
              agent.archivedAt = null;
              agent.gone = false;
              return snapshotOf(id);
            },
          }),
      ...(options.archive === false
        ? {}
        : {
            archive: async () => {
              const agent = fake.get(id);
              if (agent?.archiveError) throw new Error(agent.archiveError);
              if (agent) agent.archivedAt = iso(NOW);
              archived.push(id);
              return { archivedAt: iso(NOW) };
            },
          }),
      run: async (text) => {
        runs.push(text);
        return { status: "idle", error: null, lastMessage: "接着上次的说" };
      },
    });
    const registry = createSessionRegistry({
      paseo: {
        agents: {
          ref: (id) => {
            if (!fake.has(id)) throw new Error("unexpected ref " + id);
            return handleFor(id);
          },
          create: async () => {
            throw new Error("a new session is not expected here");
          },
        },
      },
      getAiTitle: () => false,
      now: () => NOW,
      topicStorePath: storePath,
      topicStoreDebounceMs: 10,
      callbacks: {
        onReply: () => {},
        onNotice: () => {},
        onAgentUnarchived: (chatId, topicKey, messageId, agentId) =>
          unarchived.push({ chatId, topicKey, messageId, agentId }),
        log: (message) => logs.push(message),
      },
    });
    return {
      registry,
      agents: fake,
      archived,
      refreshed,
      logs,
      unarchived,
      runs,
      stored: () => (JSON.parse(readFileSync(storePath, "utf8")) as { topics: Array<Record<string, unknown>> }).topics,
    };
  }

  it("archives the agent of a topic nobody has written to, and the next message resumes it", async () => {
    const h = makeIdleHarness(
      [{ topicKey: "om_a", agentId: "agent-a", lastActivityAt: NOW - 30 * HOUR }],
      { "agent-a": { title: "排查登录异常" } },
    );
    assert.deepEqual(await h.registry.archiveIdleTopics(DAY), { archived: ["agent-a"], failed: 0 });
    // The mapping outlives the archive: that is what lets the topic resume.
    assert.equal(h.registry.agentIdForTopic("om_a"), "agent-a");
    assert.deepEqual(h.registry.status(), [
      {
        chatId: "oc_group",
        chatName: "",
        topicKey: "om_a",
        title: "排查登录异常",
        agentId: "agent-a",
        busy: false,
        queued: 0,
        lastActivityAt: NOW - 30 * HOUR,
        archived: true,
      },
    ]);
    // Written down, so the next start knows not to ask Paseo about it again.
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal((h.stored()[0] as { archivedAt?: number }).archivedAt, NOW);
    assert.equal((h.stored()[0] as { title?: string }).title, "排查登录异常");
    // An archived agent is not archived twice.
    assert.deepEqual(await h.registry.archiveIdleTopics(DAY), { archived: [], failed: 0 });
    assert.deepEqual(h.archived, ["agent-a"]);
    assert.match(h.logs.join("\n"), /idle for 24h/u);

    // The topic is written to again: the archive is lifted, the same session answers.
    h.registry.enqueue("om_a", "oc_group", "om_m1", "接着上次的", binding);
    await flush();
    assert.deepEqual(h.runs, ["接着上次的"]);
    assert.deepEqual(h.unarchived, [{ chatId: "oc_group", topicKey: "om_a", messageId: "om_m1", agentId: "agent-a" }]);
    assert.equal(h.registry.status()[0]?.archived, false);
    assert.equal(h.agents.get("agent-a")?.archivedAt, null);
  });

  it("leaves alone every topic that is not idle", async () => {
    const h = makeIdleHarness(
      [
        { topicKey: "om_recent", agentId: "agent-recent", lastActivityAt: NOW - 2 * HOUR },
        { topicKey: "om_archived", agentId: "agent-archived", lastActivityAt: NOW - 40 * HOUR, archivedAt: NOW - DAY },
        {
          topicKey: "om_pending",
          agentId: "agent-pending",
          lastActivityAt: NOW - 40 * HOUR,
          pendingTurn: { target: "om_old", startedAt: NOW - 3 * HOUR },
        },
        { topicKey: "om_running", agentId: "agent-running", lastActivityAt: NOW - 30 * HOUR },
        { topicKey: "om_permission", agentId: "agent-permission", lastActivityAt: NOW - 30 * HOUR },
        { topicKey: "om_in_paseo", agentId: "agent-in-paseo", lastActivityAt: NOW - 30 * HOUR },
        { topicKey: "om_paseo_msg", agentId: "agent-paseo-msg", lastActivityAt: NOW - 30 * HOUR },
      ],
      {
        "agent-running": { status: "running" },
        "agent-permission": { pendingPermissions: [{ id: "p1" }] },
        // Used from Paseo since: the plugin's own clock does not know, Paseo's does.
        "agent-in-paseo": { updatedAt: iso(NOW - HOUR) },
        "agent-paseo-msg": { lastUserMessageAt: iso(NOW - 30 * 60_000) },
      },
    );
    assert.deepEqual(await h.registry.archiveIdleTopics(DAY), { archived: [], failed: 0 });
    assert.deepEqual(h.archived, []);
    // The first three are settled by the plugin's own bookkeeping, without asking Paseo.
    assert.deepEqual([...h.refreshed].sort(), ["agent-in-paseo", "agent-paseo-msg", "agent-permission", "agent-running"]);
    for (const [topicKey, agentId] of [
      ["om_recent", "agent-recent"],
      ["om_archived", "agent-archived"],
      ["om_pending", "agent-pending"],
      ["om_running", "agent-running"],
      ["om_permission", "agent-permission"],
      ["om_in_paseo", "agent-in-paseo"],
      ["om_paseo_msg", "agent-paseo-msg"],
    ]) {
      assert.equal(h.registry.agentIdForTopic(topicKey), agentId);
    }
  });

  it("notes an archive Paseo already made, and drops a mapping whose agent is gone", async () => {
    const h = makeIdleHarness(
      [
        { topicKey: "om_arch", agentId: "agent-arch", lastActivityAt: NOW - 30 * HOUR },
        { topicKey: "om_gone", agentId: "agent-gone", lastActivityAt: NOW - 30 * HOUR, chatName: "测试群" },
      ],
      { "agent-arch": { archivedAt: iso(NOW - HOUR), title: "改按钮颜色" }, "agent-gone": { gone: true } },
    );
    assert.deepEqual(await h.registry.archiveIdleTopics(DAY), { archived: [], failed: 0 });
    assert.deepEqual(h.archived, []);
    const rows = h.registry.status();
    assert.deepEqual(rows.map((row) => [row.topicKey, row.archived, row.title]), [["om_arch", true, "改按钮颜色"]]);
    // Nothing is left to resume: the next message starts a session there, as it would have anyway.
    assert.equal(h.registry.agentIdForTopic("om_gone"), null);
    assert.equal(h.registry.ownsAgent("agent-gone"), false);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.deepEqual(h.stored().map((entry) => entry.topicKey), ["om_arch"]);
    assert.equal((h.stored()[0] as { archivedAt?: number }).archivedAt, NOW - HOUR);
  });

  it("counts an archive Paseo refuses, keeps the topic, and tries again next time", async () => {
    const h = makeIdleHarness([{ topicKey: "om_a", agentId: "agent-a", lastActivityAt: NOW - 30 * HOUR }], {
      "agent-a": { archiveError: "daemon busy" },
    });
    assert.deepEqual(await h.registry.archiveIdleTopics(DAY), { archived: [], failed: 1 });
    assert.equal(h.registry.agentIdForTopic("om_a"), "agent-a");
    assert.equal(h.registry.status()[0]?.archived, false);
    assert.match(h.logs.join("\n"), /could not be archived: daemon busy/u);
    h.agents.get("agent-a")!.archiveError = undefined;
    assert.deepEqual(await h.registry.archiveIdleTopics(DAY), { archived: ["agent-a"], failed: 0 });
  });

  it("does nothing while the setting is off, or when the host cannot archive", async () => {
    const h = makeIdleHarness([{ topicKey: "om_a", agentId: "agent-a", lastActivityAt: NOW - 30 * HOUR }], { "agent-a": {} });
    assert.deepEqual(await h.registry.archiveIdleTopics(0), { archived: [], failed: 0 });
    assert.deepEqual(h.refreshed, [], "nothing is read from Paseo either");

    const old = makeIdleHarness([{ topicKey: "om_a", agentId: "agent-a", lastActivityAt: NOW - 30 * HOUR }], { "agent-a": {} }, { archive: false });
    assert.deepEqual(await old.registry.archiveIdleTopics(DAY), { archived: [], failed: 0 });
    assert.equal(old.registry.agentIdForTopic("om_a"), "agent-a");
  });

  it("learns titles and archive states from Paseo at start, for the topic list", async () => {
    const h = makeIdleHarness(
      [
        { topicKey: "om_fresh", agentId: "agent-fresh", lastActivityAt: NOW - HOUR, chatName: "产品测试群" },
        { topicKey: "om_arch", agentId: "agent-arch", lastActivityAt: NOW - 3 * DAY },
        { topicKey: "om_known", agentId: "agent-known", lastActivityAt: NOW - HOUR, title: "已经知道的名字" },
      ],
      {
        "agent-fresh": { title: "整理需求清单", updatedAt: iso(NOW - HOUR) },
        "agent-arch": { archivedAt: iso(NOW - 2 * DAY), title: "修白屏" },
        "agent-known": { title: "Paseo 里的名字不会被用来盖掉已存的" },
      },
    );
    await h.registry.backfillSessions();
    assert.deepEqual(
      h.registry.status().map((row) => [row.topicKey, row.chatName, row.title, row.archived]),
      [
        ["om_fresh", "产品测试群", "整理需求清单", false],
        ["om_known", "", "已经知道的名字", false],
        ["om_arch", "", "修白屏", true],
      ],
    );
    assert.deepEqual([...h.refreshed].sort(), ["agent-arch", "agent-fresh"]);
    // Once per process.
    await h.registry.backfillSessions();
    assert.equal(h.refreshed.length, 2);
  });

  it("lists the topics a chat is named for, newest first, with what a new session is called", async () => {
    const h = makeIdleHarness(
      [
        { topicKey: "om_old", agentId: "agent-old", lastActivityAt: NOW - 3 * DAY, chatName: "运维群", title: "重启服务" },
        { topicKey: "om_new", agentId: "agent-new", lastActivityAt: NOW - HOUR, chatName: "运维群", title: "查磁盘" },
      ],
      { "agent-old": {}, "agent-new": {} },
    );
    assert.deepEqual(
      h.registry.status().map((row) => [row.chatName, row.title]),
      [
        ["运维群", "查磁盘"],
        ["运维群", "重启服务"],
      ],
    );
  });
});

describe("archive notes", () => {
  const NOW = Date.UTC(2026, 11, 28, 12, 0, 0);

  it("forgets a stored archive once Paseo says the agent is not archived anymore", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lark-sessions-"));
    const storePath = join(dir, "topic-agents.json");
    try {
      // Archived (by hand or by the sweep) when the plugin stopped; lifted by hand in Paseo since.
      writeFileSync(
        storePath,
        JSON.stringify({
          version: 1,
          topics: [{ topicKey: "om_1", chatId: "oc_group", agentId: "agent-1", lastActivityAt: NOW - 3_600_000, archivedAt: NOW - 7_200_000 }],
        }),
      );
      const reloads: string[] = [];
      const unarchived: string[] = [];
      const registry = createSessionRegistry({
        paseo: {
          agents: {
            create: async () => {
              throw new Error("the stored agent is resumed, not replaced");
            },
            ref: () => ({
              id: "agent-1",
              send: async () => {},
              refresh: async () => makeRefreshResult({ id: "agent-1" }),
              reload: async () => {
                reloads.push("reloaded");
                return makeRefreshResult({ id: "agent-1" });
              },
              run: async () => ({ status: "idle", error: null, lastMessage: "接着上次的说" }),
            }),
          },
        },
        now: () => NOW,
        topicStorePath: storePath,
        topicStoreDebounceMs: 10,
        callbacks: {
          onReply: () => {},
          onNotice: () => {},
          onAgentUnarchived: (_chatId, _topicKey, _messageId, agentId) => unarchived.push(agentId),
        },
      });
      assert.equal(registry.status()[0]?.archived, true, "as far as the store knew");
      registry.enqueue("om_1", "oc_group", "om_2", "接着上次的", binding);
      await flush();
      // Paseo never had it archived when asked: nothing to lift, nothing to announce.
      assert.deepEqual(reloads, []);
      assert.deepEqual(unarchived, []);
      assert.equal(registry.status()[0]?.archived, false);
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal("archivedAt" in (JSON.parse(readFileSync(storePath, "utf8")) as { topics: Array<Record<string, unknown>> }).topics[0]!, false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
