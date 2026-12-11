import { Text, View } from "react-native";
import type { LarkBotIssueBase, LarkBotProviderInfo } from "../shared/contracts.ts";
import {
  MENTION_ON_REPLY_OPTIONS,
  REPLY_REWRITE_OPTIONS,
  localModelThinkingLabel,
  type BotValues,
  type ChatBinding,
} from "../shared/settings.ts";
import { REPLY_INSTRUCTION_PRESETS } from "../shared/presets.ts";
import { Card, ChoicePill, Divider, Field, Notice, useKit, type } from "./kit";
import { MemberPicker, Pick, SaveText, Toggle, type MemberCatalog } from "./forms.tsx";
import {
  findModel,
  findProvider,
  modelChoices,
  modelSummary,
  permissionLabel,
  type Change,
  type Choice,
} from "./store.ts";

/**
 * The parts of a chat binding's page: who answers it, where it runs, how it
 * replies and who may @ it. Each part is shown alone under the page's tabs,
 * and every control on it saves as it is used. The issue-tracking part is
 * long enough to have its own file.
 */

/** What every part of a binding's page works with. */
export interface BindingContext {
  binding: ChatBinding;
  /** The whole settings: the local model belongs to every binding. */
  values: BotValues;
  providers: LarkBotProviderInfo[];
  providersError: string | null;
  memberCatalog: MemberCatalog | undefined;
  onLoadMembers(): void;
  /** What the plugin last found about this chat's ledger. */
  ledger: LarkBotIssueBase | undefined;
  ledgerBusy: boolean;
  ledgerError: string | null;
  onLedger(action: "status" | "create" | "test" | "clear"): void;
  commit: Change;
  /** One change to this binding, on the page at once and saved right after. */
  patch(change: Partial<ChatBinding>): void;
  /** Adds people to one of the binding's lists, with the name each is known by. */
  addUsers(list: "allowedUsers" | "issueAcceptUsers", users: { openId: string; name?: string }[]): void;
  removeUser(list: "allowedUsers" | "issueAcceptUsers", openId: string): void;
}

const REPLY_FORMATS: readonly Choice[] = [
  { value: "markdown", label: "Markdown" },
  { value: "text", label: "纯文本" },
  { value: "post", label: "富文本 @" },
];

const notListed = (id: string) => `${id}（不在列表里）`;

/** Who answers the chat: the provider, its model, how hard it thinks and what it may do. */
export function ModelSection({ ctx }: { ctx: BindingContext }) {
  const { binding, providers, providersError, patch } = ctx;
  const provider = findProvider(providers, binding.provider);
  const thinkingOptions = findModel(provider, binding.model)?.thinkingOptions ?? [];
  const unknownModel = binding.model && !provider?.models.some((model) => model.id === binding.model);
  const unknownThinking =
    binding.thinkingOptionId && !thinkingOptions.some((option) => option.id === binding.thinkingOptionId);
  const unknownPermission =
    binding.permission && !provider?.permissionOptions.some((option) => option.value === binding.permission);
  const defaultPermission = provider?.defaultPermission ? permissionLabel(provider, provider.defaultPermission) : "";
  const permissionHint = !provider
    ? "选好 Provider 之后才能选权限。"
    : provider.permissionKind === "dsh-preset"
      ? "不选就是完全权限；按 dsh 的权限预设可以限制本会话能用的工具。"
      : provider.permissionKind === "mode"
        ? `不选就用 Provider 自己的默认${defaultPermission ? `（${defaultPermission}）` : ""}；决定工具审批和运行方式。`
        : "这个 Provider 没有可配置的权限，用它自己的默认。";

  return (
    <Card>
      {providersError ? <Notice tone="warning">读取 Provider 列表失败：{providersError}</Notice> : null}
      {!providersError && providers.length === 0 ? (
        <Notice tone="warning">
          还没有读到 Provider 列表。Paseo 里一个可用的 Provider 都没有时，会话里的 @ 不会被处理。
        </Notice>
      ) : null}
      <Pick
        label="Provider"
        value={binding.provider}
        options={providers.map((candidate) => ({ value: candidate.id, label: candidate.label }))}
        problem={binding.provider && !provider ? notListed(binding.provider) : null}
        open={!binding.provider}
        onSelect={(next) => {
          // Model, thinking and permission are named by the provider; a stale one would be rejected.
          patch({ provider: next, model: "", thinkingOptionId: "", permission: "" });
        }}
        hint={providers.length ? "换 Provider 会把模型、思考深度和权限一起重置。" : undefined}
      />
      <Divider />
      <Pick
        label="模型"
        value={binding.model}
        options={modelChoices(provider)}
        summary={(model) => modelSummary(provider, model)}
        problem={unknownModel ? notListed(binding.model) : null}
        onSelect={(model) => patch({ model, thinkingOptionId: "" })}
        hint={
          provider && provider.models.length === 0
            ? "这个 Provider 没有列出模型，用它自己的默认模型。"
            : "换模型会把思考深度一起重置。"
        }
      />
      <Divider />
      <Pick
        label="思考深度"
        value={binding.thinkingOptionId}
        options={[
          { value: "", label: provider?.permissionKind === "dsh-preset" ? "默认（最深）" : "默认" },
          ...thinkingOptions.map((option) => ({ value: option.id, label: option.label })),
        ]}
        problem={unknownThinking ? notListed(binding.thinkingOptionId) : null}
        onSelect={(thinkingOptionId) => patch({ thinkingOptionId })}
        hint={thinkingOptions.length || !provider ? undefined : "这个模型没有可选的思考深度，用它自己的默认。"}
      />
      <Divider />
      <Pick
        label="权限"
        value={binding.permission}
        options={[{ value: "", label: "默认" }, ...(provider?.permissionOptions ?? [])]}
        problem={unknownPermission ? notListed(binding.permission) : null}
        onSelect={(permission) => patch({ permission })}
        hint={permissionHint}
      />
    </Card>
  );
}

/** Where the agent runs and as what. */
export function RuntimeSection({ ctx }: { ctx: BindingContext }) {
  const { binding, patch } = ctx;
  return (
    <Card>
      <SaveText
        label="工作目录"
        hint="留空用用户主目录，支持 ~/ 开头。改目录只影响新建的会话；已有话题要在会话里发 /new 重建后才切换。"
        placeholder="~/Workspace/project"
        autoCapitalize="none"
        autoCorrect={false}
        mono
        value={binding.cwd}
        onCommit={(cwd) => patch({ cwd })}
      />
      <SaveText
        label="系统提示（可选）"
        hint="替换插件的默认提示；留空用默认。"
        placeholder="例：你是项目维护助手，用中文回答"
        multiline
        style={{ minHeight: 80 }}
        value={binding.systemPrompt}
        onCommit={(systemPrompt) => patch({ systemPrompt })}
      />
      <Toggle
        label="允许 /delegate 调用其他 Paseo Agent"
        hint="白名单成员可把任务转给本机其他 agent；目标 agent 的权限和目录由它自己决定，请只开给可信群"
        value={binding.allowAgentDelegation}
        onChange={(allowAgentDelegation) => patch({ allowAgentDelegation })}
      />
    </Card>
  );
}

/** The style, length, format and finishing note of what the chat gets back. */
export function ReplySection({ ctx }: { ctx: BindingContext }) {
  const { binding, values, providers, patch } = ctx;
  const rewriteProvider = binding.rewriteProvider
    ? providers.find((candidate) => candidate.id === binding.rewriteProvider)
    : undefined;
  const unknownRewriteProvider = binding.rewriteProvider && !rewriteProvider ? binding.rewriteProvider : null;
  const unknownRewriteModel =
    binding.rewriteModel && !rewriteProvider?.models.some((model) => model.id === binding.rewriteModel)
      ? binding.rewriteModel
      : null;
  // The three choices share one row of pills, so each needs a key of its own.
  const rewriteChoices: Choice[] = [
    { value: "", label: "跟随当前绑定" },
    ...(values.localModelEnabled || binding.rewriteLocal ? [{ value: "本机", label: "本地模型" }] : []),
    ...providers.map((candidate) => ({ value: `p:${candidate.id}`, label: candidate.label })),
  ];
  const rewriteValue = binding.rewriteLocal ? "本机" : binding.rewriteProvider ? `p:${binding.rewriteProvider}` : "";
  const rewriteHint = binding.rewriteLocal
    ? values.localModelEnabled
      ? `改写直接发给「全局设置 → 本地模型」里的接口：不创建一次性智能体，不带工具；思考深度为「${localModelThinkingLabel(values.localModelThinking)}」，在全局设置里改（不思考时通常 2–3 秒）；连不上或超时自动发原文。`
      : "本地模型的总开关已关闭：改写暂按「跟随当前绑定」进行。到「全局设置 → 本地模型」开启后恢复，或在这里另选模型。"
    : `适合「主回答用强模型、改写用便宜快模型」；不选则跟随主绑定${values.localModelEnabled ? "，也可以选本地模型" : ""}。`;

  return (
    <Card>
      <SaveText
        label="回复提示词"
        hint="追加到系统提示的末尾，决定回答的风格；AI 改写默认也按它改写。对新建的会话生效，已有话题可发 /new 重建。"
        placeholder="例：用 3-5 句中文回答，先说结论，面向非技术同事，保留代码和命令；留空则不追加任何要求"
        multiline
        style={{ minHeight: 80 }}
        value={binding.replyInstruction}
        onCommit={(replyInstruction) => patch({ replyInstruction })}
      />
      <Field
        label="或者用一个预设"
        hint={`点预设会替换上面的内容，可以再按群的习惯修改：${REPLY_INSTRUCTION_PRESETS.map(
          (preset) => `${preset.label} = ${preset.hint}`,
        ).join("；")}。`}
      >
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          {REPLY_INSTRUCTION_PRESETS.map((preset) => (
            <ChoicePill
              key={preset.id}
              label={preset.label}
              active={binding.replyInstruction.trim() === preset.text.trim()}
              onPress={() => patch({ replyInstruction: preset.text })}
            />
          ))}
        </View>
      </Field>
      <Divider />
      <Pick
        label="AI 改写"
        value={binding.replyRewrite}
        options={REPLY_REWRITE_OPTIONS.map((option) => ({ value: option.value, label: option.label }))}
        hint={REPLY_REWRITE_OPTIONS.find((option) => option.value === binding.replyRewrite)?.hint}
        onSelect={(replyRewrite) => patch({ replyRewrite: replyRewrite as ChatBinding["replyRewrite"] })}
      />
      {binding.replyRewrite !== "off" ? (
        <>
          <Divider />
          <Pick
            label="改写模型"
            value={rewriteValue}
            options={rewriteChoices}
            problem={unknownRewriteProvider ? notListed(unknownRewriteProvider) : null}
            hint={rewriteHint}
            onSelect={(next) =>
              patch(
                next === "" || next === "本机"
                  ? { rewriteProvider: "", rewriteModel: "", rewriteLocal: next === "本机" }
                  : { rewriteProvider: next.slice(2), rewriteModel: "", rewriteLocal: false },
              )
            }
          />
          {rewriteProvider ? (
            <Pick
              label="改写用的模型"
              value={binding.rewriteModel}
              options={modelChoices(rewriteProvider)}
              summary={(model) => modelSummary(rewriteProvider, model)}
              problem={unknownRewriteModel ? notListed(unknownRewriteModel) : null}
              onSelect={(rewriteModel) => patch({ rewriteModel })}
            />
          ) : null}
          <SaveText
            label="改写专用指令（可选）"
            hint="只作用于改写，不进入主回答的系统提示；填写后优先于回复提示词。"
            placeholder="例：面向非技术同事，不超过 150 字，最多保留一条必要链接；留空则沿用回复提示词"
            multiline
            style={{ minHeight: 80 }}
            value={binding.rewriteInstruction}
            onCommit={(rewriteInstruction) => patch({ rewriteInstruction })}
          />
          <Toggle
            label="改写不套用回复提示词"
            hint="开启后改写只压缩长度，保持原文的语气与术语深度；不用回复提示词，回复提示词为空时也不用内置的通俗化指令"
            value={binding.rewriteIgnoreStyle}
            onChange={(rewriteIgnoreStyle) => patch({ rewriteIgnoreStyle })}
          />
          <Notice tone="warning">
            会额外调用一次模型并增加延迟（选本地模型不产生 API 费用）；原文保留在 Paseo，失败或超时自动发原文。带 @ 接力的回复不改写。
          </Notice>
        </>
      ) : null}
      <Divider />
      <Pick
        label="回复格式"
        value={binding.replyFormat}
        options={REPLY_FORMATS}
        hint="post 会保留 <at>，并在新会话的提示里附带群内机器人目录；markdown 和 text 不会触发 @。"
        onSelect={(replyFormat) => patch({ replyFormat: replyFormat as ChatBinding["replyFormat"] })}
      />
      <Pick
        label="完成后 @ 谁"
        value={binding.mentionOnReply}
        options={MENTION_ON_REPLY_OPTIONS.map((option) => ({ value: option.value, label: option.label }))}
        hint={`${
          MENTION_ON_REPLY_OPTIONS.find((option) => option.value === binding.mentionOnReply)?.hint ?? ""
        }完成提醒是一条单独的纯文本消息（飞书只在文本消息里触发 @ 通知），不影响正文格式；读不到发送者姓名时会跳过 @。仅群聊生效。`}
        onSelect={(mentionOnReply) => patch({ mentionOnReply: mentionOnReply as ChatBinding["mentionOnReply"] })}
      />
    </Card>
  );
}

/** Who may @ the bot in this chat. */
export function MembersSection({ ctx }: { ctx: BindingContext }) {
  const c = useKit();
  const { binding, memberCatalog, onLoadMembers, addUsers, removeUser } = ctx;
  return (
    <Card>
      <Text style={{ ...type.body, color: c.text }}>
        {binding.allowedUsers.length
          ? "只有名单里的人 @ 机器人会触发；其他人 @ 只会收到提示，他们的发言仍会进入话题上下文。"
          : "现在群里所有人都可以 @ 机器人。加上名单后，只有名单里的人 @ 才会触发；其他人 @ 只会收到提示，他们的发言仍会进入话题上下文。"}
      </Text>
      <MemberPicker
        users={binding.allowedUsers}
        onAdd={(users) => addUsers("allowedUsers", users)}
        onRemove={(openId) => removeUser("allowedUsers", openId)}
        catalog={memberCatalog}
        onLoadMembers={onLoadMembers}
      />
    </Card>
  );
}
