import { Text, View } from "react-native";
import { openExternalUrl } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { localModelThinkingLabel, parseIssueActionsJson, type ChatBinding, type IssueAction } from "../shared/settings.ts";
import {
  Button,
  Card,
  ConfirmButton,
  Disclosure,
  Divider,
  Icon,
  Notice,
  Tag,
  useKit,
  type,
} from "./kit";
import {
  Fact,
  GroupTitle,
  MemberPicker,
  Pick,
  SaveField,
  SaveList,
  SaveText,
  Toggle,
  type Parsed,
} from "./forms.tsx";
import {
  defaultAcceptors,
  findModel,
  findProvider,
  formatIssueActions,
  issueMissingFieldHint,
  ledgerState,
  modelChoices,
  modelSummary,
  permissionLabel,
  withBinding,
  type Choice,
  type Tone,
} from "./store.ts";
import type { BindingContext } from "./BindingSections.tsx";

/**
 * Issue tracking of one chat: whether its topics are recorded in a ledger,
 * which model helps decide what gets recorded and whether a fix may be
 * accepted, who may accept, and the buttons on an issue card. Everything here
 * saves as it is used; the ledger is created, checked and cleared by the
 * buttons that say so.
 */

const notListed = (id: string) => `${id}（不在列表里）`;

/** The statuses a record goes through, in the colors the cards use for them. */
const FLOW: readonly { label: string; tone: Tone }[] = [
  { label: "待处理", tone: "neutral" },
  { label: "处理中", tone: "warning" },
  { label: "待验收", tone: "warning" },
  { label: "已修复", tone: "success" },
  { label: "已发布", tone: "success" },
];

export function IssuesSection({ ctx }: { ctx: BindingContext }) {
  const c = useKit();
  const toast = useToast();
  const {
    binding: chat,
    values,
    providers,
    patch,
    memberCatalog,
    onLoadMembers,
    addUsers,
    removeUser,
    ledger,
    ledgerBusy,
    ledgerError,
    onLedger,
  } = ctx;
  const tracking = chat.issueTracking === "auto" || chat.issueBaseToken.trim();
  const error = ledgerError ?? ledger?.error ?? null;
  const state = ledgerState(chat, ledger);

  // Which model helps decide, and how its thinking and permission follow the binding's.
  const aiProviderInfo = chat.issueAiProvider ? providers.find((candidate) => candidate.id === chat.issueAiProvider) : undefined;
  const unknownAiProvider = chat.issueAiProvider && !aiProviderInfo ? chat.issueAiProvider : null;
  const unknownAiModel = chat.issueAiModel && !aiProviderInfo?.models.some((model) => model.id === chat.issueAiModel)
    ? chat.issueAiModel
    : null;
  const aiModelInfo = unknownAiModel ? undefined : findModel(aiProviderInfo, chat.issueAiModel);
  const aiThinkingOptions = aiModelInfo?.thinkingOptions ?? [];
  const aiPermissionOptions = aiProviderInfo?.permissionOptions ?? [];
  const sameProvider =
    Boolean(chat.issueAiProvider) && chat.issueAiProvider.split("/", 1)[0] === chat.provider.split("/", 1)[0];
  const bindingProviderInfo = findProvider(providers, chat.provider);
  const bindingModelInfo = findModel(bindingProviderInfo, chat.model);
  const bindingThinkingLabel = chat.thinkingOptionId
    ? bindingModelInfo?.thinkingOptions.find((option) => option.id === chat.thinkingOptionId)?.label ?? chat.thinkingOptionId
    : bindingProviderInfo?.permissionKind === "dsh-preset"
      ? "Max"
      : "默认";
  const bindingPermissionLabel = chat.permission
    ? permissionLabel(bindingProviderInfo, chat.permission)
    : bindingProviderInfo?.permissionKind === "dsh-preset"
      ? "完全权限"
      : "默认";
  const thinkingId =
    chat.issueAiThinkingOptionId ||
    (sameProvider ? chat.thinkingOptionId : "") ||
    (aiProviderInfo?.permissionKind === "dsh-preset" ? "max" : "");
  const permissionId =
    chat.issueAiPermission ||
    (sameProvider ? chat.permission : "") ||
    (aiProviderInfo?.permissionKind === "dsh-preset" ? "danger-full-access" : "");
  const unknownAiThinking =
    chat.issueAiThinkingOptionId && !aiThinkingOptions.some((option) => option.id === chat.issueAiThinkingOptionId)
      ? chat.issueAiThinkingOptionId
      : null;
  const unknownAiPermission =
    chat.issueAiPermission && !aiPermissionOptions.some((option) => option.value === chat.issueAiPermission)
      ? chat.issueAiPermission
      : null;
  const thinkingLabel = thinkingId ? aiThinkingOptions.find((option) => option.id === thinkingId)?.label ?? thinkingId : "默认";
  const permissionLabelNow = permissionId ? permissionLabel(aiProviderInfo, permissionId) : "默认";
  // A chat that picked the local model keeps the choice while the host switch is off; shown as dormant.
  const localOn = values.localModelEnabled && chat.issueAiLocal;
  const aiChoices: Choice[] = [
    { value: "", label: "跟随绑定主模型" },
    ...(values.localModelEnabled || chat.issueAiLocal ? [{ value: "本机", label: "本地模型" }] : []),
    ...providers.map((candidate) => ({ value: `p:${candidate.id}`, label: candidate.label })),
  ];
  const aiValue = chat.issueAiLocal ? "本机" : chat.issueAiProvider ? `p:${chat.issueAiProvider}` : "";
  const aiSummary = (value: string): string => {
    if (value === "") return "跟随绑定主模型";
    if (value === "本机") {
      return `本地模型${values.localModelEnabled ? "" : "（未启用）"}${values.localModelId.trim() ? ` · ${values.localModelId.trim()}` : ""}`;
    }
    const info = providers.find((candidate) => `p:${candidate.id}` === value);
    const model = info?.models.find((entry) => entry.id === chat.issueAiModel);
    return `${info?.label ?? value.slice(2)} · ${chat.issueAiModel ? model?.label ?? notListed(chat.issueAiModel) : "默认"} · ${thinkingLabel} · ${permissionLabelNow}`;
  };
  const aiHint = chat.issueAiLocal
    ? localOn
      ? `两个 AI 判断都直接发给「全局设置 → 本地模型」里的接口：不创建一次性智能体，不带工具，要求输出 JSON；思考深度为「${localModelThinkingLabel(values.localModelThinking)}」，在全局设置里改（不思考时通常 1 秒内）。判断失败时分类回退关键词，可验收判断保持处理中。`
      : "本地模型的总开关已关闭：跟踪判断暂按「跟随绑定主模型」进行。到「全局设置 → 本地模型」开启后恢复，或在这里另选模型。"
    : "两个 AI 判断都用这个模型；分类只是取舍与打标，适合选便宜快的小模型。思考深度和权限不选时跟随绑定主模型（dsh 未选时为 Max / 完全权限）。";

  const readActions = (text: string): Parsed<IssueAction[]> => {
    const result = parseIssueActionsJson(text);
    return result.error ? { problem: result.error } : { value: result.actions };
  };

  return (
    <>
      <Card>
        <Toggle
          label="采集此群话题"
          hint="新话题（没人 @ 也记）登记到这个会话的跟踪表，@ 时推进状态。只对话题群有意义；普通群会把每条消息都当成新话题"
          value={chat.issueTracking === "auto"}
          onChange={(value) => patch({ issueTracking: value ? "auto" : "off" })}
        />
        {!tracking ? null : (
          <>
            {error ? <Notice tone="danger">{error}</Notice> : null}
            {ledger?.missingFields?.length ? (
              <Notice tone="warning">{issueMissingFieldHint(ledger.missingFields)}</Notice>
            ) : null}
            <Divider />
            <GroupTitle>跟踪表</GroupTitle>
            {ledger?.state === "ready" && ledger.baseToken && ledger.tableId && !chat.issueBaseToken.trim() ? (
              // A table the plugin made for this chat earlier, left in its data when the link to it was cleared.
              <Notice
                tone="info"
                action={
                  <Button
                    size="sm"
                    label="用这张表"
                    onPress={() =>
                      void ctx.commit(
                        (latest) =>
                          withBinding(latest, chat.chatId, {
                            issueBaseToken: ledger.baseToken ?? "",
                            issueTableId: ledger.tableId ?? "",
                            issueBaseUrl: ledger.baseUrl ?? "",
                          }),
                        "已把这个会话接到原来的跟踪表",
                      )
                    }
                  />
                }
              >
                插件之前给这个会话建过一张跟踪表，可以接着用它。
              </Notice>
            ) : null}
            <Fact
              label="状态"
              value={state.text + (ledger?.state === "ready" && chat.issueTableId ? ` · ${chat.issueTableId}` : "")}
              problem={state.tone === "danger"}
            />
            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
              <Button
                tone={chat.issueBaseToken.trim() ? "secondary" : "primary"}
                label="创建跟踪表"
                busy={ledgerBusy}
                disabled={ledger?.state === "creating"}
                onPress={() => onLedger("create")}
              />
              <Button
                tone="ghost"
                label="测试连接"
                disabled={ledgerBusy || !chat.issueBaseToken.trim() || !chat.issueTableId.trim()}
                onPress={() => onLedger("test")}
              />
              {chat.issueBaseUrl ? (
                <Button
                  tone="ghost"
                  icon="ExternalLink"
                  label="打开表"
                  onPress={() => {
                    void openExternalUrl(chat.issueBaseUrl).catch((err) =>
                      toast.error(err instanceof Error ? err.message : String(err)),
                    );
                  }}
                />
              ) : null}
              <ConfirmButton label="清除配置" confirmLabel="确认清除" disabled={ledgerBusy} onConfirm={() => onLedger("clear")} />
            </View>
            <Text style={{ ...type.small, color: c.muted }}>
              「创建跟踪表」用机器人身份新建 Base、首表和全部字段，并把该群加为可编辑协作者。「清除配置」只解除本会话和 Base
              的关联并关闭采集，不删飞书里的表；自动创建的表会记在插件数据里，只清空下面的输入框不能彻底解除。
            </Text>
            <Disclosure label="使用已有的 Base">
              <SaveText
                label="Base 链接"
                hint="粘贴后自动填好下面的 token。先在飞书里把机器人加为这个 Base 的可编辑协作者。"
                placeholder="https://xxx.feishu.cn/base/bascn..."
                autoCapitalize="none"
                autoCorrect={false}
                mono
                value={chat.issueBaseUrl}
                onCommit={(issueBaseUrl) => {
                  // A pasted link carries the token; typing over the link does not take it away.
                  const token = /\/base\/([A-Za-z0-9]+)/u.exec(issueBaseUrl)?.[1];
                  patch(token ? { issueBaseUrl, issueBaseToken: token } : { issueBaseUrl });
                }}
              />
              <SaveText
                label="Base token"
                placeholder="bascn..."
                autoCapitalize="none"
                autoCorrect={false}
                mono
                value={chat.issueBaseToken}
                onCommit={(issueBaseToken) => patch({ issueBaseToken })}
              />
              <SaveText
                label="Table ID"
                placeholder="tbl..."
                autoCapitalize="none"
                autoCorrect={false}
                mono
                value={chat.issueTableId}
                onCommit={(issueTableId) => patch({ issueTableId })}
              />
              <Text style={{ ...type.small, color: c.muted }}>填好后点「测试连接」，校验表里有没有需要的字段。</Text>
            </Disclosure>
            <Divider />
            <GroupTitle>AI 判断</GroupTitle>
            <Toggle
              label="AI 判断是否纳入并分类"
              hint="新话题先用「跟踪 AI 模型」（未单独配置时用绑定主模型）判断是否属于问题/需求并给出类型；不属于的（闲聊、公告、咨询等）不进表，之后讨论里提出修改才补登记（多一次复核调用）；模型失败时回退关键词"
              value={chat.issueAiClassify}
              onChange={(issueAiClassify) => patch({ issueAiClassify })}
            />
            <Toggle
              label="发布后才可验收"
              hint="只有明确报告已发布到测试或生产环境（已上测试、已发布到生产、发布完成等）才会自动转待验收并发验收卡片；只改完代码、测试/构建通过、已合并不算，保持处理中。覆盖轮次回答、评论和 helper 三条路径；可用 /issue done 人工兜底"
              value={chat.issueRequireRelease}
              onChange={(issueRequireRelease) => patch({ issueRequireRelease })}
            />
            <Toggle
              label="AI 判断是否可验收"
              hint="评论或每轮最终回答出现完成/发布信号时，AI 判断是否真的可验收（开启「发布后才可验收」时即是否已发布到测试或生产）；只设计/讨论方案不会发验收卡片。AI 失败时保持处理中，可用 /issue done 兜底；已修复/已发布仍需人确认"
              value={chat.issueAiStatusReview}
              onChange={(issueAiStatusReview) => patch({ issueAiStatusReview })}
            />
            <Toggle
              label="同步聊天记录"
              hint="把话题的聊天全文（成员发言、机器人回答、卡片）同步到记录的「聊天记录」列，方便 AI 按聊天判断任务到了哪一步。话题有新消息或状态变化时整段重建，包含开启前的历史；已有的未关闭记录在群里下一条消息时后台回填一次。聊天全文的可见范围就是 Base 的可见范围"
              value={chat.issueSyncChat}
              onChange={(issueSyncChat) => patch({ issueSyncChat })}
            />
            {chat.issueAiClassify || chat.issueAiStatusReview ? (
              <>
                <Pick
                  label="跟踪 AI 模型"
                  value={aiValue}
                  options={aiChoices}
                  summary={aiSummary}
                  problem={unknownAiProvider ? notListed(unknownAiProvider) : null}
                  hint={aiHint}
                  onSelect={(next) =>
                    patch(
                      next === "" || next === "本机"
                        ? { issueAiLocal: next === "本机", issueAiProvider: "", issueAiModel: "", issueAiThinkingOptionId: "", issueAiPermission: "" }
                        : { issueAiProvider: next.slice(2), issueAiModel: "", issueAiLocal: false, issueAiThinkingOptionId: "", issueAiPermission: "" },
                    )
                  }
                />
                {!chat.issueAiLocal && chat.issueAiProvider && (aiProviderInfo?.models.length || unknownAiModel) ? (
                  <Pick
                    label="跟踪用的模型"
                    value={chat.issueAiModel}
                    options={modelChoices(aiProviderInfo)}
                    summary={(model) => modelSummary(aiProviderInfo, model)}
                    problem={unknownAiModel ? notListed(unknownAiModel) : null}
                    onSelect={(issueAiModel) => patch({ issueAiModel, issueAiThinkingOptionId: "" })}
                  />
                ) : null}
                {!chat.issueAiLocal && (aiThinkingOptions.length > 0 || unknownAiThinking) ? (
                  <Pick
                    label="跟踪的思考深度"
                    value={chat.issueAiThinkingOptionId}
                    options={[
                      { value: "", label: sameProvider ? `跟随绑定（${bindingThinkingLabel}）` : "默认" },
                      ...aiThinkingOptions.map((option) => ({ value: option.id, label: option.label })),
                    ]}
                    problem={unknownAiThinking ? notListed(unknownAiThinking) : null}
                    onSelect={(issueAiThinkingOptionId) => patch({ issueAiThinkingOptionId })}
                  />
                ) : null}
                {!chat.issueAiLocal && (aiPermissionOptions.length > 0 || unknownAiPermission) ? (
                  <Pick
                    label="跟踪的权限"
                    value={chat.issueAiPermission}
                    options={[
                      { value: "", label: sameProvider ? `跟随绑定（${bindingPermissionLabel}）` : "默认" },
                      ...aiPermissionOptions.map((option) => ({ value: option.value, label: option.label })),
                    ]}
                    problem={unknownAiPermission ? notListed(unknownAiPermission) : null}
                    onSelect={(issueAiPermission) => patch({ issueAiPermission })}
                  />
                ) : null}
              </>
            ) : null}
            <Divider />
            <GroupTitle>验收</GroupTitle>
            <Toggle
              label="允许用表情验收"
              hint="提出人对机器人在本话题里的回复/验收卡片点认可的 emoji，记录为待验收时直接变已修复"
              value={chat.issueReactionAccept}
              onChange={(issueReactionAccept) => patch({ issueReactionAccept })}
            />
            {chat.issueReactionAccept ? (
              <SaveList
                label="认可的 emoji"
                hint="逗号分隔，区分大小写。不知道 emoji_type 时先点一次，插件日志会打印「忽略未配置的验收表情：XXX」，把 XXX 填进来。"
                placeholder="OK, THUMBSUP, DONE, CheckMark"
                autoCapitalize="none"
                autoCorrect={false}
                value={chat.issueReactionEmojis}
                onCommit={(issueReactionEmojis) => patch({ issueReactionEmojis })}
              />
            ) : null}
            <Toggle
              label="提出人默认可验收"
              hint="关闭后由额外验收人和「允许 @ 的成员」验收；都没有时，只能到 Base 手动改状态"
              value={chat.issueAcceptRequester}
              onChange={(issueAcceptRequester) => patch({ issueAcceptRequester })}
            />
            <Toggle
              label="允许 @ 的成员也可验收"
              hint="「允许 @ 的成员」名单里的人也能点验收通过/还没修好、用表情验收；名单为空时等于群里所有人"
              value={chat.issueAcceptAllowedUsers}
              onChange={(issueAcceptAllowedUsers) => patch({ issueAcceptAllowedUsers })}
            />
            <View style={{ gap: 8 }}>
              <Text style={{ ...type.body, color: c.text }}>额外验收人</Text>
              <Text style={{ ...type.small, color: c.muted }}>
                和「允许 @ 的成员」相互独立。提出人由话题根消息的发送者识别。{defaultAcceptors(chat)}
              </Text>
              <MemberPicker
                users={chat.issueAcceptUsers}
                onAdd={(users) => addUsers("issueAcceptUsers", users)}
                onRemove={(openId) => removeUser("issueAcceptUsers", openId)}
                catalog={memberCatalog}
                onLoadMembers={onLoadMembers}
              />
            </View>
            <Divider />
            <GroupTitle>动作按钮</GroupTitle>
            <SaveField
              label="动作按钮（JSON，最多 5 个）"
              hint={'from 含「待验收」的动作会和「验收通过」并列显示在验收卡片上（可以先发布再验收）。点按钮 = 以操作人身份把 prompt 发进话题、触发一轮 agent；插件不内置发布流程，部署逻辑留在 agent 的 skill 里。allowed 留空跟随本会话「允许 @ 的成员」；from 填状态数组（默认 ["待验收", "已修复"]）。清空这个框就是清空动作。'}
              placeholder={'[\n  {\n    "id": "release",\n    "label": "发布到生产",\n    "prompt": "发布到生产",\n    "from": ["待验收", "已修复"],\n    "confirm": "确认把这个问题发布到生产？"\n  }\n]'}
              autoCapitalize="none"
              autoCorrect={false}
              multiline
              mono
              style={{ minHeight: 120 }}
              value={chat.issueActions}
              format={formatIssueActions}
              parse={readActions}
              onCommit={(issueActions) => patch({ issueActions })}
            />
          </>
        )}
      </Card>
      <Card>
        <Disclosure label="状态怎么流转" defaultOpen={false}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
            {FLOW.map((step, index) => (
              <View key={step.label} style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                {index > 0 ? <Icon name="ChevronRight" size={12} color={c.muted} /> : null}
                <Tag label={step.label} tone={step.tone} />
              </View>
            ))}
            <Text style={{ ...type.small, color: c.muted }}>任意状态可以关闭；机器人只推进到待验收，已修复和已发布由人确认。</Text>
          </View>
          <Text style={{ ...type.small, color: c.muted }}>
            {"· 待处理：新话题已登记，还没人 @ 机器人处理。"}
            {"\n· 处理中：机器人或人正在处理。"}
            {"\n· 待验收：改动已发布到测试或生产环境（或人工标记），已发验收卡片；卡片上可直接验收，也可以先执行动作（如发布）再验收。"}
            {"\n· 已修复：提出人验收通过，但不代表已发布。"}
            {"\n· 已发布：已上线，可在话题里发 /issue release 标记。"}
          </Text>
        </Disclosure>
      </Card>
    </>
  );
}
