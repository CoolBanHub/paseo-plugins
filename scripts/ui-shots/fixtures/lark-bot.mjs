import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/**
 * A chat binding for the Feishu-bot settings screen. It is written only inside
 * the screenshot runner's isolated home and does not configure the real bot.
 */
export function larkBot(place) {
  const file = join(place.home, "plugin-settings", "lark-bot", "lark_bot.json");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(
    file,
    JSON.stringify(
      {
        version: 4,
        values: {
          chats: [
            {
              chatId: "oc_ui_shots",
              chatName: "验收演示群",
              provider: "dsh",
              issueTracking: "off",
            },
          ],
        },
      },
      null,
      2,
    ) + "\n",
  );
  return file;
}
