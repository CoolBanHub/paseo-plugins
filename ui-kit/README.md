# 插件界面规范与共用组件（ui-kit）

这里约定本仓库各插件界面的字号、尺寸、颜色和基础组件。规范写在本文，数值写在旁边的源文件里，两边不一致时以源文件为准并改回本文。改本规范或组件前先想清楚它会不会让别的插件跟着变：所有接入的插件用的是同一份代码。

## 怎么用

1. 让一个插件接入（只需一次）：`node scripts/sync-ui-kit.mjs --write paseo-xxx`。此后每次带 `--write` 运行都会刷新它的副本。
2. 在页面的根节点包一层 `<KitProvider theme={theme}>`，`theme` 是宿主传给页面的那一个。
3. 从 `./kit` 取组件。颜色用 `useKit()` 的返回值，字号用 `type.*`，不要自己写数字。
4. 要改组件，改的是 `ui-kit/` 里的源文件，然后运行 `node scripts/sync-ui-kit.mjs --write`。插件里的 `client/kit/` 是原样拷贝，不要直接改。
5. 提交前在根目录运行 `node scripts/sync-ui-kit.mjs --check` 和 `node scripts/check-ui-rules.mjs`，CI 也会跑这两条。

每个插件是独立的包，Paseo 直接从各自目录加载，所以组件库没法做成一个共享依赖，只能每个插件放一份完全相同的拷贝。

## 原则

1. **安静**。颜色只表达状态和唯一的主操作；层级靠字号、字重、留白和对齐，不靠色块和描边。
2. **一种东西一种样子**。按钮四种，标签一种，提示条一种，确认一种方式。同类信息在每个插件里长得一样、出现在同一个位置。
3. **操作位置固定**。页面的主操作在右上；对话框的主操作在右下，取消在它左边，危险操作在左下。
4. **跟随宿主主题**。颜色只从宿主给的 11 个颜色推导，深色和浅色两套都要看得清。
5. **字号有下限**。给人看的文字不小于 11 号，不用半号。

## 字号

| 档位 | 字号 / 字重 / 行高 | 用在 |
| --- | --- | --- |
| `type.title` | 16 / 700 / 22 | 窗格或页面标题 |
| `type.heading` | 14 / 600 / 20 | 卡片标题、分区标题 |
| `type.body` | 13 / 400 / 20 | 正文、输入框、列表标题（列表标题加 500） |
| `type.small` | 12 / 400 / 18 | 说明、次要信息、按钮文字 |
| `type.label` | 11 / 600 / 16 | 表头、分组标题、标签、字段名 |
| `type.figure` | 20 / 600 / 24 | 单独呈现的数字 |

计数、日期、哈希一律等宽数字（`nums`）；哈希、ID、接口地址用等宽字体（`mono`）。

## 尺寸

| 项目 | 取值 |
| --- | --- |
| 控件高度 | `height.sm` 28：行内、工具条、胶囊；`height.md` 32：页面主操作、对话框、输入框 |
| 圆角 | `radius.control` 6：控件和输入框；`radius.card` 8：卡片、提示条；`radius.tag` 4：标签；`radius.pill` 999：胶囊 |
| 间距 | `space`：4、8、12、16、24，按 4 的倍数 |
| 描边 | 1 像素；阴影只给浮层 |
| 图标 | 宿主的 Lucide 图标：行内 14，标签里 11 到 12，空状态 22；颜色跟随它旁边的文字 |

## 颜色

| 用途 | 取法 |
| --- | --- |
| 页面底、卡片、卡片上凸起的控件 | `c.bg`、`c.surface`、`c.raised` |
| 分隔线；悬停或聚焦时的描边 | `c.line`、`c.lineStrong` |
| 正文、次要、更弱 | `c.text`、`c.muted`、`c.faint` |
| 主按钮、开关 | 底 `c.brand`，字 `c.brandText` |
| 卡片上的强调色文字和图标 | `c.accent` |
| 选中、悬停、按下 | `c.selectedWash`、`c.hover`、`c.press` |
| 状态的圆点、色条、进度 | `c.success`、`c.warning`、`c.danger` |
| 状态的文字 | `c.successText`、`c.warningText`、`c.dangerText`（浅色主题下更重，才看得清） |
| 分类色 | `c.purple`、`c.blue`、`c.teal`、`c.pink`、`c.gold` |
| 任意颜色的浅底 | `alpha(颜色, 0.1)`；两个颜色之间取 `mix(甲, 乙, 比例)` |

- 实色块只给主按钮和开关。标签、选中、悬停、警示都用浅色底。
- 状态不能只靠颜色表达，要配文字或图标。
- 不写死色值。确需新的推导色，加在 `palette.ts` 里。

## 组件

| 组件 | 用在 | 规则 |
| --- | --- | --- |
| `Button` | 一切文字按钮 | `primary` 一个区域最多一个；`secondary` 是普通操作；`ghost` 给放弃、返回这类退让动作；`danger` 给撤销、删除这类会拿走东西的操作 |
| `ConfirmButton` | 所有难撤销的操作 | 第一次点变红并换成后果文字，4 秒内再点才执行。全仓库只有这一种确认方式 |
| `IconButton` | 只有图标的按钮 | 必须给 `label`，读屏软件靠它 |
| `Tag` | 状态和分类 | 高 20，语义色浅底加同色字 |
| `ChoicePill` | 小选项集里选一个 | 选中是强调色描边、浅底、带对勾 |
| `Segmented` | 两到四个选项里选一个 | 作为一组的分段控件 |
| `SearchField`、`TextField`、`Checkbox`、`Switch`、`SettingRow` | 表单 | 标签在上（也是输入框给读屏软件的名字），说明或错误在下；聚焦时描边变强调色。`Switch` 放进可点的行里也只切换自己，不会让行以为被点了一下 |
| `Card` | 一组表单或一组事实 | 圆角 8、细线，标题 14/600 加一行说明 |
| `Notice` | 一句话的提示、警告、结果 | 左侧 2 像素色条加中性底，最多带一个操作 |
| `EmptyState` | 没有内容时 | 图标、缺什么、下一步；至多一个主按钮 |
| `PaneHeader` | 窗格顶栏 | 标题、一行说明、状态标签，操作靠右；窗格放不下一行时加 `stacked`，操作换到第二行 |
| `StatusDot`、`Divider` | 状态点、分隔线 | 点必须带 `label` |
| `Field`、`FieldLabel` | 输入框以外控件的标签 | 分段控件、胶囊组、开关都用它写标签和说明，和输入框对齐 |
| `Hoverable`、`CheckMark`、`IconTile` | 自己拼的行和卡 | 可点的行用 `Hoverable` 取悬停和按下状态；整行可点时勾选框只画 `CheckMark`；带色的图标块用 `IconTile` |

## 交互与文案

- 能点的东西都要有悬停反馈；禁用时变淡，不换样子。
- 给读屏软件的名字和状态不能省。图标按钮必须带 `label`。选中、勾选、忙碌要写 `aria-checked`、`aria-pressed`、`aria-busy` 属性（`Hoverable` 会原样转下去），不要写 `accessibilityState`：宿主用的 react-native-web 不读它。`Pressable` 只当隔层、不该被 Tab 到时写 `tabIndex={-1}`，`focusable={false}` 在它上面不起作用。
- 按钮文字用动词开头，不加句号，不写整句。
- 空状态写下一步该做什么，不写「暂无数据」。
- 首次加载显示加载态，不要先闪一下「0 条」和空状态；局部刷新只在按钮上转圈。
- 失败就地给出提示条和「重试」；toast 只用于保存成功这类不需要处理的结果。
- 动效只有 120 毫秒的颜色和透明度过渡，没有位移动画。

## 规则检查

`node scripts/check-ui-rules.mjs` 检查所有已接入组件库的插件，`client/kit/` 以外的源文件里不允许出现：

- 写死的颜色字面量；
- 写死的字号数字；
- 单独出现或领着标签的文字字符（`‹`、`▾`、`✕`、`＋` 这类），它们应当是图标；
- 从已弃用的 `@getpaseo/plugin/client/react-native` 导入（改用 `@getpaseo/plugin/client/ui` 或 `react-native`）；
- `accessibilityState`（宿主不读它；选中、勾选、忙碌改写 `aria-checked` / `aria-pressed` / `aria-busy`）。

还没接入的插件不受检查。确有例外，在那一行末尾写注释说明原因：

```tsx
backgroundColor: "#ffffff" // ui-rules-allow: the QR code needs a white field
```

## 参照

取自 [paseo-team-work](https://github.com/InfiniteStatesInc/paseo-team-work) 现在的任务页规范：五条原则、字号阶梯、控件高度和圆角、浅色底标签、统一的二次确认、提示条、空状态写下一步，以及「规范成文、数值放代码、测试守住」的做法。

没有取的：

- 改宿主外壳（黑色导航栏、页签栏）。它针对自家定制客户端，靠改宿主的页面结构实现，在原版 Paseo 上容易随版本坏掉。
- 全局加域内两层基础件。它自己也因此两套视觉风格并存；这里只有一层。
- 用 CSS 变量做的主题。原版宿主给插件的是 11 个颜色，从这里推导就够了。
