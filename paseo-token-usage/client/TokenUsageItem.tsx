import { Text, View } from "react-native";
import type { PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { tokenUsageMessage, type TokenUsageItemData } from "../shared/usage";
import { KitProvider, Notice, nums, space } from "./kit";

/**
 * One model request's token usage, a row in a Claude Code or Codex session.
 * It says what the request used and how fast the model wrote, in the words
 * ZCode's and dsh's rows use. The text is made from the row's counts each
 * time it is drawn, so a row keeps its numbers and takes the current wording.
 */
export function TokenUsageItem({ item, theme }: PluginTimelineItemProps<TokenUsageItemData>) {
  return (
    <KitProvider theme={theme}>
      {/* The gap Paseo leaves under its own notice rows. */}
      <View style={{ marginBottom: space.xs }}>
        {/* A row turns up after every model request; read when the person comes to it, not each time. */}
        <Notice tone="info" announce={false}>
          <Text style={nums}>{tokenUsageMessage(item.data)}</Text>
        </Notice>
      </View>
    </KitProvider>
  );
}
