import { useCallback, useEffect, useRef, useState } from "react";
import { View } from "react-native";
import type { LarkBotIssueBase, LarkBotProviderInfo } from "../shared/contracts.ts";
import type { BotValues, ChatBinding } from "../shared/settings.ts";
import { ConfirmButton, PaneHeader, Tag } from "./kit";
import { PageBody, SectionTabs, type MemberCatalog } from "./forms.tsx";
import { MembersSection, ModelSection, ReplySection, RuntimeSection, type BindingContext } from "./BindingSections.tsx";
import { IssuesSection } from "./IssueSection.tsx";
import {
  bindingFacts,
  knownNames,
  withBinding,
  withUserAdded,
  withUserRemoved,
  withoutBinding,
  type Change,
} from "./store.ts";

/**
 * The settings of one chat binding, a page of its own: what it is and who
 * answers it in the header, and below it one part of its settings at a time.
 * Every control on the page saves as it is used; taking the binding away is
 * the one thing that asks first.
 */

type Section = "model" | "runtime" | "reply" | "members" | "issues";

const SECTIONS: readonly { id: Section; label: string }[] = [
  { id: "model", label: "模型与权限" },
  { id: "runtime", label: "运行环境" },
  { id: "reply", label: "回复" },
  { id: "members", label: "@ 名单" },
  { id: "issues", label: "问题跟踪" },
];

export function BindingPage({
  binding,
  values,
  providers,
  providersError,
  commit,
  onRemoved,
  /** Whether the window is too narrow for the rail; the header then puts its actions on a second row. */
  narrow,
  memberCatalog,
  onLoadMembers,
  ledger,
  ledgerBusy,
  ledgerError,
  onLedger,
}: {
  binding: ChatBinding;
  /** The whole settings: the local model belongs to every binding. */
  values: BotValues;
  providers: LarkBotProviderInfo[];
  providersError: string | null;
  commit: Change;
  /** The page to show once the binding is gone. */
  onRemoved(): void;
  narrow: boolean;
  memberCatalog: MemberCatalog | undefined;
  onLoadMembers(): void;
  /** What the plugin last found about this chat's ledger. */
  ledger: LarkBotIssueBase | undefined;
  ledgerBusy: boolean;
  ledgerError: string | null;
  onLedger(action: "status" | "create" | "test" | "clear"): void;
}) {
  const chatId = binding.chatId;
  const [section, setSection] = useState<Section>("model");
  const facts = bindingFacts(binding, providers);

  const patch = useCallback(
    (change: Partial<ChatBinding>) => commit((latest) => withBinding(latest, chatId, change)),
    [chatId, commit],
  );
  const addUsers = useCallback<BindingContext["addUsers"]>(
    (list, users) =>
      commit((latest) =>
        withUserAdded(
          latest,
          chatId,
          list,
          users.map((user) => ({ openId: user.openId, name: user.name || knownNames(latest, memberCatalog?.members).get(user.openId) })),
        ),
      ),
    [chatId, commit, memberCatalog],
  );
  const removeUser = useCallback<BindingContext["removeUser"]>(
    (list, openId) => commit((latest) => withUserRemoved(latest, chatId, list, openId)),
    [chatId, commit],
  );

  const remove = async () => {
    const name = binding.chatName || binding.chatId;
    const outcome = await commit(
      (latest) => withoutBinding(latest, chatId),
      `已移除 ${name}，这个会话里的 @ 不再被处理`,
    );
    if (outcome.ok) onRemoved();
  };

  const tracking = binding.issueTracking === "auto" || binding.issueBaseToken.trim();
  /** The ledger is read each time its part opens, and only then: the function changes with every render. */
  const ledgerNow = useRef(onLedger);
  ledgerNow.current = onLedger;
  useEffect(() => {
    if (section === "issues" && tracking) ledgerNow.current("status");
  }, [section, tracking]);

  const ctx: BindingContext = {
    binding,
    values,
    providers,
    providersError,
    memberCatalog,
    onLoadMembers,
    ledger,
    ledgerBusy,
    ledgerError,
    onLedger,
    commit,
    patch,
    addUsers,
    removeUser,
  };

  return (
    <View style={{ flex: 1, minWidth: 0 }}>
      <PaneHeader
        title={binding.chatName || "未命名会话"}
        subtitle={`${binding.chatId} · ${facts.provider}${facts.model ? ` · ${facts.model}` : ""}`}
        tags={facts.problem ? <Tag label="不在可用列表" tone="warning" /> : undefined}
        actions={<ConfirmButton size="sm" label="移除绑定" confirmLabel="确认移除" onConfirm={() => void remove()} />}
        stacked={narrow}
      />
      <SectionTabs parts={SECTIONS} selected={section} onSelect={setSection} />
      <PageBody>
        {section === "model" ? <ModelSection ctx={ctx} /> : null}
        {section === "runtime" ? <RuntimeSection ctx={ctx} /> : null}
        {section === "reply" ? <ReplySection ctx={ctx} /> : null}
        {section === "members" ? <MembersSection ctx={ctx} /> : null}
        {section === "issues" ? <IssuesSection ctx={ctx} /> : null}
      </PageBody>
    </View>
  );
}
