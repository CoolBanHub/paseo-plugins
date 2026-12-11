import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import { Divider, Icon, useKit, radius, transition, type } from "./kit";
import { Dialog, HoverPressable, rowWash, useMetrics } from "./parts";

/**
 * The ⋯ button + modal menu pair that stands in for JGC's right-click
 * context menus (RN panels have no contextmenu event).
 */

/** Size of a menu row's icon; the menu is a dialog, so it keeps one size at every density. */
const MENU_ICON = 15;

export interface MenuItem {
  key: string;
  label: string;
  icon?: string;
  danger?: boolean;
  disabled?: boolean;
  /** Whether the option the item stands for is on; drawn as a tick before the label. */
  checked?: boolean;
  onPress: () => void;
}

export function MenuButton({
  label,
  items,
  icon,
  iconSize,
}: {
  /** Accessibility label, e.g. "分支 main 的操作". */
  label: string;
  items: MenuItem[];
  /** The Lucide icon the menu's title shows, for what the menu is about. */
  icon?: string;
  iconSize?: number;
}) {
  const c = useKit();
  const m = useMetrics();
  const [open, setOpen] = useState(false);
  // A finger needs more than the icon itself takes.
  const box = m.phone ? 32 : 24;
  return (
    <>
      <HoverPressable
        accessibilityRole="button"
        accessibilityLabel={label}
        hitSlop={m.phone ? 8 : 4}
        onPress={() => setOpen(true)}
        style={({ hovered }) => ({
          width: box,
          height: box,
          borderRadius: radius.control,
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: rowWash(c, hovered),
          ...transition,
        })}
      >
        <Icon name="MoreHorizontal" size={iconSize ?? m.icon} color={c.muted} />
      </HoverPressable>
      <ContextMenuModal open={open} onOpenChange={setOpen} title={label} icon={icon} items={items} />
    </>
  );
}

export function ContextMenuModal({
  open,
  onOpenChange,
  title,
  icon,
  items,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  /** The Lucide icon the title shows. */
  icon?: string;
  items: MenuItem[];
}) {
  const c = useKit();
  const m = useMetrics();
  const [pendingKey, setPendingKey] = useState<string | null>(null);

  useEffect(() => {
    if (!open) setPendingKey(null);
  }, [open]);

  const run = (item: MenuItem) => {
    setPendingKey(item.key);
    onOpenChange(false);
    // Let the modal close before the action fires its own busy/toast state.
    // Not setImmediate: the web host does not define it, and every menu item
    // then closed the menu and did nothing.
    setTimeout(item.onPress, 0);
  };

  const sections: MenuItem[][] = [];
  for (const item of items) {
    if (item.key === "-") {
      if (sections.length > 0 && sections[sections.length - 1]!.length > 0) sections.push([]);
      continue;
    }
    if (sections.length === 0) sections.push([]);
    sections[sections.length - 1]!.push(item);
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange} title={title} icon={icon} footer={() => null}>
      <View style={{ gap: 2 }}>
        {sections.map((section, sectionIndex) => (
          <View key={sectionIndex} style={{ gap: 2 }}>
            {sectionIndex > 0 ? <Divider /> : null}
            {section.map((item) => {
              const off = item.disabled || pendingKey !== null;
              return (
                <HoverPressable
                  key={item.key}
                  accessibilityRole="button"
                  accessibilityLabel={item.label}
                  aria-checked={item.checked}
                  disabled={off}
                  onPress={() => run(item)}
                  style={({ hovered }) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 10,
                    // A row of the menu: a control's height, or a finger's on a phone.
                    minHeight: m.phone ? 44 : 32,
                    paddingHorizontal: 10,
                    borderRadius: radius.control,
                    ...transition,
                    backgroundColor: rowWash(c, hovered && !item.disabled),
                  })}
                >
                  {item.checked !== undefined ? (
                    // A tick for what is on, the space it takes for what is off.
                    <Icon name="Check" size={MENU_ICON} color={item.checked ? c.accent : "transparent"} />
                  ) : item.icon ? (
                    <Icon name={item.icon} size={MENU_ICON} color={item.danger ? c.dangerText : c.muted} />
                  ) : (
                    <View style={{ width: MENU_ICON }} />
                  )}
                  <Text numberOfLines={2} style={{ ...type.body, flex: 1, opacity: off ? 0.55 : 1, color: item.danger ? c.dangerText : c.text }}>
                    {item.label}
                  </Text>
                </HoverPressable>
              );
            })}
          </View>
        ))}
      </View>
    </Dialog>
  );
}
