import { useState } from "react";
import { Text, View } from "react-native";
import { useRpc } from "@getpaseo/plugin/client";
import { larkBotLocalModelRpc, type LarkBotStatus } from "../shared/contracts.ts";
import { ACK_MODE_OPTIONS, LOCAL_MODEL_THINKING_OPTIONS, type BotValues } from "../shared/settings.ts";
import { Button, Card, Notice, PaneHeader, useKit, type } from "./kit";
import { CodeFact, PageBody, Pick, SaveNumber, SaveText, SectionTabs, Toggle, type Choice } from "./forms.tsx";
import { errorMessage, localModelSignature, type PageSettings } from "./store.ts";

/**
 * The settings that hold for every chat at once: how the plugin listens,
 * how replies are shaped and announced, how sessions are made, the local
 * model, and the limits. The page is long, so it is cut into parts and one
 * is shown at a time; every control on it saves as it is used.
 */

type Section = "listen" | "reply" | "notify" | "session" | "local" | "safety" | "issues";

const SECTIONS: readonly { id: Section; label: string }[] = [
  { id: "listen", label: "监听" },
  { id: "reply", label: "回复" },
  { id: "notify", label: "通知" },
  { id: "session", label: "会话" },
  { id: "local", label: "本地模型" },
  { id: "safety", label: "安全与限制" },
  { id: "issues", label: "问题跟踪" },
];

export function GlobalSettingsPage({
  settings,
  status,
  narrow,
}: {
  settings: PageSettings;
  status: LarkBotStatus | null;
  /** Whether the window is too narrow for the rail; the header then puts its actions on a second row. */
  narrow: boolean;
}) {
  const values = settings.values;
  const [section, setSection] = useState<Section>("listen");
  /** One global setting changed, on the page at once and saved right after. */
  const patch = (change: Partial<BotValues>) => settings.commit((latest) => ({ ...latest, ...change }));

  return (
    <View style={{ flex: 1, minWidth: 0 }}>
      <PaneHeader
        title="全局设置"
        subtitle="对所有会话生效"
        stacked={narrow}
      />
      <SectionTabs parts={SECTIONS} selected={section} onSelect={setSection} />
      <PageBody>
        {section === "listen" ? (
          <Card title="监听与运行" hint="插件怎么接收飞书消息、调用本机 lark-cli">
            <Toggle
              label="启用事件监听"
              hint="关掉后不再接收飞书消息；应用、凭证和会话绑定都留着，重新打开就恢复"
              value={values.enabled}
              onChange={(enabled) => patch({ enabled })}
            />
            <SaveText
              label="lark-cli 路径"
              hint="留空就自动查找：PATH、nvm、Homebrew。找不到 lark-cli 时机器人无法收发消息。"
              placeholder="留空自动查找"
              autoCapitalize="none"
              autoCorrect={false}
              mono
              value={values.larkCliPath}
              onCommit={(larkCliPath) => patch({ larkCliPath })}
            />
            <CodeFact
              label="当前找到"
              value={status ? status.cliPath ?? "没有找到 lark-cli" : "正在查找…"}
              problem={Boolean(status && !status.cliPath)}
            />
          </Card>
        ) : null}
        {section === "reply" ? (
          <Card title="回复与话题" hint="回答发到哪里、太长时怎么处理">
            <Toggle
              label="回复进话题"
              hint="回复挂在被 @ 消息的话题下，而不是群消息流"
              value={values.replyInThread}
              onChange={(replyInThread) => patch({ replyInThread })}
            />
            <Toggle
              label="长回复分段发送"
              hint="超过单条回复长度时按代码块安全地拆成多条话题回复，而不是直接截断"
              value={values.replySplit}
              onChange={(replySplit) => patch({ replySplit })}
            />
            <SaveNumber
              label="单条回复长度"
              hint="超过这个字符数就分段；关掉分段时则截断"
              value={values.maxReplyChars}
              onCommit={(maxReplyChars) => patch({ maxReplyChars })}
              min={200}
              max={30_000}
              suffix="字符"
            />
            <SaveNumber
              label="每条回复最多分几段"
              hint="超出的部分截断，并提示去 Paseo 查看"
              value={values.maxReplyChunks}
              onCommit={(maxReplyChunks) => patch({ maxReplyChunks })}
              min={1}
              max={10}
              suffix="段"
            />
            <Toggle
              label="回复页脚"
              hint="在回答末尾附上模型、耗时和 token 用量"
              value={values.replyFooter}
              onChange={(replyFooter) => patch({ replyFooter })}
            />
          </Card>
        ) : null}
        {section === "notify" ? (
          <Card title="回执与通知" hint="处理过程中的可见性与提醒，只影响过程提示，不影响答案内容">
            <Pick
              label="收到 @ 后的回执"
              value={values.ackMode}
              options={ACK_MODE_OPTIONS.map((option) => ({ value: option.value, label: option.label }))}
              hint={ACK_MODE_OPTIONS.find((option) => option.value === values.ackMode)?.hint}
              onSelect={(ackMode) => patch({ ackMode: ackMode as BotValues["ackMode"] })}
            />
            <Toggle
              label="处理进度卡片"
              hint="处理中原地更新一张卡片（用时、排队、当前工具）；需要机器人能发交互卡片"
              value={values.progressCard}
              onChange={(progressCard) => patch({ progressCard })}
            />
            <Toggle
              label="权限请求通知到群"
              hint="默认关闭；打开后普通的权限请求会发到话题，仍要在 Paseo 客户端批准"
              value={values.notifyPermission}
              onChange={(notifyPermission) => patch({ notifyPermission })}
            />
            <Toggle
              label="问题卡片发到话题"
              hint="智能体提问时以交互卡片发到话题，点选项即可回答；需在飞书后台开启 card.action.trigger"
              value={values.questionCards}
              onChange={(questionCards) => patch({ questionCards })}
            />
            <Toggle
              label="提示未配置会话"
              hint="没绑定的会话 @ 机器人时，回复一条配置提示"
              value={values.notifyUnmatched}
              onChange={(notifyUnmatched) => patch({ notifyUnmatched })}
            />
          </Card>
        ) : null}
        {section === "session" ? (
          <Card title="会话与工作区" hint="智能体会话怎么创建、命名与归属">
            <Toggle
              label="AI 生成会话标题"
              hint="会话标题默认直接用话题在群里的文字（太长取开头）；只有话题没有文字时（比如只发了一张图 @ 机器人），才用绑定的模型生成一句标题，失败或超时就叫「新话题」"
              value={values.aiTitle}
              onChange={(aiTitle) => patch({ aiTitle })}
            />
            <Toggle
              label="严格按会话隔离 workspace"
              hint="默认同一个工作目录共用一个「飞书任务」workspace，不同目录各建一个；打开后每个会话单独一个，目录相同也不共用"
              value={values.workspacePerBinding}
              onChange={(workspacePerBinding) => patch({ workspacePerBinding })}
            />
            <SaveNumber
              label="长轮次检查阈值"
              hint="超过这个分钟数只检查 Agent 的状态：还在运行就提醒并继续等，不会只因为耗时就重建会话"
              value={values.stuckTurnMinutes}
              onCommit={(stuckTurnMinutes) => patch({ stuckTurnMinutes })}
              min={5}
              max={720}
              suffix="分钟"
            />
            <SaveNumber
              label="闲置话题自动归档"
              hint="话题超过这个小时数没有新消息，就在 Paseo 里归档它的智能体，列表不再越积越多；之后再在话题里 @ 机器人会自动取消归档，沿用原会话。0 表示不自动归档"
              value={values.autoArchiveHours}
              onCommit={(autoArchiveHours) => patch({ autoArchiveHours })}
              min={0}
              max={720}
              suffix="小时"
            />
          </Card>
        ) : null}
        {section === "local" ? (
          <LocalModelSection values={values} patch={patch} current={settings.current} />
        ) : null}
        {section === "safety" ? (
          <Card title="安全与限制" hint="谁能用、能用多少、能发什么文件">
            <SaveNumber
              label="每人每小时请求上限"
              hint="0 表示不限；按发送者计，命令不占额度"
              value={values.rateLimitPerHour}
              onCommit={(rateLimitPerHour) => patch({ rateLimitPerHour })}
              min={0}
              max={500}
              suffix="次"
            />
            <Toggle
              label="允许话题发起人开启限时协作"
              hint="打开后，话题发起人可以用 /collab open @成员 24h 给指定访客只读问答；访客用独立会话，只能查看，不能执行命令或写操作"
              value={values.collabEnabled}
              onChange={(collabEnabled) => patch({ collabEnabled })}
            />
            <Toggle
              label="回传生成的附件"
              hint="允许智能体通过 lark-bot-send 把图片和文件发回话题；用 present 交付的文件也会补发（路径限于工作目录、已打开的 Paseo 工作区或临时目录）"
              value={values.attachmentSend}
              onChange={(attachmentSend) => patch({ attachmentSend })}
            />
            <SaveNumber
              label="附件大小上限"
              hint="发出去的单个附件上限；收进来的文件另有 20MB 限制"
              value={values.attachmentMaxMb}
              onCommit={(attachmentMaxMb) => patch({ attachmentMaxMb })}
              min={1}
              max={200}
              suffix="MB"
            />
          </Card>
        ) : null}
        {section === "issues" ? (
          <Card title="问题跟踪" hint="会话开了采集但没有跟踪表时怎么办；跟踪表在每个会话自己的设置里">
            <Toggle
              label="未配置时自动创建"
              hint="会话开了采集但还没有跟踪表时，第一个话题触发自动建表并授权该群；已经配置的不会重复创建"
              value={values.issueAutoCreate}
              onChange={(issueAutoCreate) => patch({ issueAutoCreate })}
            />
            <SaveText
              label="自动创建的 Base 名称"
              placeholder="问题跟踪"
              value={values.issueBaseName}
              onCommit={(issueBaseName) => patch({ issueBaseName })}
            />
          </Card>
        ) : null}
      </PageBody>
    </View>
  );
}

const THINKING: readonly Choice[] = LOCAL_MODEL_THINKING_OPTIONS.map((option) => ({ value: option.value, label: option.label }));

/**
 * The local OpenAI-compatible model. 「测试连接」 checks the three fields as
 * the page shows them, so an address can be verified as soon as it is typed.
 */
function LocalModelSection({
  values,
  patch,
  current,
}: {
  values: BotValues;
  patch(change: Partial<BotValues>): void;
  current(): BotValues | null;
}) {
  const c = useKit();
  const testRpc = useRpc(larkBotLocalModelRpc);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ signature: string; ok: boolean; detail: string } | null>(null);
  // A result only describes the values it was produced for; changing any of the three fields hides it until the endpoint is tested again.
  const shown =
    result && result.signature === localModelSignature(values.localModelBaseUrl, values.localModelApiKey, values.localModelId)
      ? result
      : null;

  const test = async () => {
    const latest = current();
    if (!latest) return;
    const { localModelBaseUrl: baseUrl, localModelApiKey: apiKey, localModelId: modelId } = latest;
    const signature = localModelSignature(baseUrl, apiKey, modelId);
    setBusy(true);
    try {
      setResult({ signature, ...(await testRpc({ action: "test", baseUrl, apiKey, modelId })) });
    } catch (err) {
      setResult({ signature, ok: false, detail: errorMessage(err) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card
      title="本地模型"
      hint="本机的 OpenAI 兼容模型。打开后，会话里的「改写模型」和「跟踪 AI 模型」才能选「本地模型」"
    >
      <Toggle
        label="启用本地模型"
        hint="电脑上没有部署本地模型时保持关闭。关闭后会话里不再出现「本地模型」选项；选过它的会话改回由绑定的智能体处理，重新打开后恢复"
        value={values.localModelEnabled}
        onChange={(localModelEnabled) => patch({ localModelEnabled })}
      />
      {!values.localModelEnabled ? null : (
        <>
          <SaveText
            label="接口地址"
            hint="填到 /v1。"
            placeholder="http://127.0.0.1:8080/v1"
            autoCapitalize="none"
            autoCorrect={false}
            mono
            value={values.localModelBaseUrl}
            onCommit={(localModelBaseUrl) => patch({ localModelBaseUrl })}
          />
          <SaveText
            label="API Key"
            hint="留空则不带 Authorization。"
            placeholder="留空则不带 Authorization"
            autoCapitalize="none"
            autoCorrect={false}
            value={values.localModelApiKey}
            onCommit={(localModelApiKey) => patch({ localModelApiKey })}
          />
          <SaveText
            label="模型名称"
            hint="请求里的 model。"
            placeholder="qwen4"
            autoCapitalize="none"
            autoCorrect={false}
            mono
            value={values.localModelId}
            onCommit={(localModelId) => patch({ localModelId })}
          />
          <Pick
            label="思考深度"
            value={values.localModelThinking}
            options={THINKING}
            hint={`回复改写和跟踪判断共用。${LOCAL_MODEL_THINKING_OPTIONS.find((option) => option.value === values.localModelThinking)?.hint ?? ""}`}
            onSelect={(localModelThinking) =>
              patch({ localModelThinking: localModelThinking as BotValues["localModelThinking"] })
            }
          />
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
            <Button
              icon="Zap"
              label="测试连接"
              busy={busy}
              disabled={!values.localModelBaseUrl.trim()}
              onPress={() => void test()}
            />
          </View>
          {shown ? <Notice tone={shown.ok ? "success" : "danger"}>{shown.detail}</Notice> : null}
          <Text style={{ ...type.small, color: c.muted }}>
            「测试连接」用的是上面几个框里现在的值，不受思考深度影响。改写和跟踪判断都不创建一次性智能体、不带工具。本地模型连不上、超时或接口地址留空时自动回退：改写发原文，跟踪判断回退关键词或保持处理中。
          </Text>
        </>
      )}
    </Card>
  );
}
