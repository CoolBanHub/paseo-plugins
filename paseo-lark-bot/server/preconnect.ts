import type { LarkMessageEvent } from "./lark-events.ts";
import { routeMessage } from "./router.ts";
import type { BotValues } from "../shared/settings.ts";

/** Told once per chat while its triggers wait for the plugin's PaseoApi. */
export const PRECONNECT_NOTICE =
  "机器人刚重载，还没连上 Paseo：这条消息已暂存，连上后会自动处理。" +
  "连上需要 Paseo 里有智能体跑一轮，或打开一次「飞书机器人」设置页。";

export interface PreconnectIdentity {
  openId: string | null;
  appId: string | null;
}

/**
 * After a reload the plugin only receives a PaseoApi when the daemon next
 * calls into it (a lifecycle hook or a settings RPC); there is no way to ask
 * for one. Triggers that arrive before then can only be buffered, which from
 * the chat looks like the bot ignoring the @. Answer the chat once so nobody
 * waits on silence; the buffered message still runs once the API lands.
 */
export function createPreconnectNotifier(options: {
  /** Replies under the trigger message; rejects when Feishu refuses it. */
  reply: (chatId: string, messageId: string, text: string) => Promise<void>;
  /** The bot's own ids, read without a dispatcher. */
  identity: () => Promise<PreconnectIdentity>;
  log?: (message: string) => void;
}): { announce(event: LarkMessageEvent, values: BotValues): Promise<void> } {
  const told = new Set<string>();
  let queue: Promise<void> = Promise.resolve();

  const notify = async (event: LarkMessageEvent, values: BotValues): Promise<void> => {
    let identity: PreconnectIdentity = { openId: null, appId: null };
    try {
      identity = await options.identity();
    } catch (error) {
      options.log?.("读取机器人身份失败：" + (error instanceof Error ? error.message : String(error)));
    }
    // Only a message that would start a turn (or run a command) is left
    // waiting; context from other messages needs no explanation.
    const decision = routeMessage(event, values, identity.openId, { botAppId: identity.appId });
    if (decision.reason !== "ok" || told.has(event.chat_id)) return;
    told.add(event.chat_id);
    try {
      await options.reply(event.chat_id, event.message_id, PRECONNECT_NOTICE);
    } catch (error) {
      // The chat has not been told: let its next trigger try again.
      told.delete(event.chat_id);
      options.log?.("发送重载提示失败：" + (error instanceof Error ? error.message : String(error)));
    }
  };

  return {
    /** One notice at a time, so several @s in one chat cannot each send one. */
    announce(event: LarkMessageEvent, values: BotValues): Promise<void> {
      queue = queue.then(
        () => notify(event, values),
        () => notify(event, values),
      );
      return queue;
    },
  };
}
