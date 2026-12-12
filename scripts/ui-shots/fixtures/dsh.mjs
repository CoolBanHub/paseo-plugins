import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Builds what the dsh plugin's Skills settings page shows, from nothing, under the instance's
// directory: the list of skills that dsh sessions have reported, and which of them are switched off.
//
//   dsh(place)
//
//   <home>/plugin-data/dsh/skills.json   the skills and the switch positions, as the plugin keeps them
//
// The page reads this file alone: no dsh is run, and none has to be installed. What is in it is
// what a session reports for each skill — its name, description, source and where it lives — the
// sources left as they are written (`~/.agents/skills/…`), and one name switched off that no
// session ever reported: the page lists that one under an unknown source.
//
// Every run builds the same file, so stills taken before and after a change show the same skills.

export function dsh(place) {
  const file = join(place.home, "plugin-data", "dsh", "skills.json");
  // Only this file: the plugin keeps others of its own beside it.
  rmSync(file, { force: true });

  const known = {
    "shop-conventions": ["商城前端的目录约定、命名和状态管理写法", "project-agents", "~/Projects/shop-web/.agents/skills/shop-conventions/SKILL.md"],
    "api-client-gen": ["按接口定义生成前端请求代码和类型", "project-agents", "~/Projects/shop-web/.agents/skills/api-client-gen/SKILL.md"],
    "release-check": ["发布前检查：版本号、变更记录、依赖漏洞", "project-dsh", "~/Projects/shop-web/.dsh/skills/release-check/SKILL.md"],
    "lark-im": ["收发飞书消息，搜索会话记录，管理群和话题", "user-agents", "~/.agents/skills/lark-im/SKILL.md"],
    "lark-doc": ["读写飞书云文档和知识库节点", "user-agents", "~/.agents/skills/lark-doc/SKILL.md"],
    "lark-base": ["建表、增删记录、配置视图和仪表盘", "user-agents", "~/.agents/skills/lark-base/SKILL.md"],
    "deploy-helper": ["把服务发布到预发环境并盯着发布日志，发布前先过一遍检查清单", "user-agents", "~/.agents/skills/deploy-helper/SKILL.md"],
    "code-review": ["按团队规范审查当前分支相对主干的改动：先看接口是否兼容，再看错误处理和日志，最后核对有没有漏掉测试；结果按「必须改」「建议改」两档列出", "user-agents", "~/.agents/skills/code-review/SKILL.md"],
    "release-notes": ["根据合并记录生成一份发布说明草稿", "user-agents", "~/.agents/skills/release-notes/SKILL.md"],
    "deepseek-tuning": ["调整 DeepSeek 模型的上下文和工具调用设置", "user-dsh", "~/.dsh/skills/deepseek-tuning/SKILL.md"],
    "team-onboarding": ["新同事入职第一周要做的事", "custom", ""],
    "dsh-help": ["dsh 自己的用法：配置、会话和子代理", "bundled", ""],
    "dsh-rewind": ["回退一个会话到之前的某一轮", "runtime", ""],
  };
  const disabled = ["code-review", "lark-base", "dsh-help", "old-migration"];
  mkdirSync(join(place.home, "plugin-data", "dsh"), { recursive: true, mode: 0o700 });
  writeFileSync(
    file,
    `${JSON.stringify({ version: 1, disabled, known: Object.fromEntries(Object.entries(known).map(([name, [description, source, location]]) => [name, { description, source, location }])) }, null, 2)}\n`,
    { mode: 0o600 },
  );

  return `${Object.keys(known).length} 个上报过的，${disabled.length} 个关着（old-migration 没有会话上报过）`;
}
