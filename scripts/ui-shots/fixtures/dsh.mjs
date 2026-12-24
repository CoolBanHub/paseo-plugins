import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { addEnv } from "../instance.mjs";
import { writeAsar } from "./asar.mjs";

// Builds what the dsh plugin's Skills settings page shows, from nothing, under the instance's
// directory, and the stand-in for the program the plugin would otherwise start outside it.
//
//   dsh(place)
//
//   <home>/plugin-data/dsh/skills.json   the skills and the switch positions, as the plugin keeps them
//   <fakeHome>/Applications/DeepSeek Harness.app   a stand-in for the desktop app: the `dsh` command it ships, and a
//                                         dsh package in a real app.asar
//   <dir>/env.json                                DSH_DESKTOP_APP, naming the stand-in
//
// The Skills page reads its file alone: no dsh is run, and none has to be installed. What is in it
// is what a session reports for each skill — its name, description, source and where it lives — the
// sources left as they are written (`~/.agents/skills/…`), and one name switched off that no
// session ever reported: the page lists that one under an unknown source.
//
// The last line is not optional. The plugin looks for the desktop app at `/Applications/DeepSeek
// Harness.app`, an absolute path the fake HOME does not reach, and starts the dsh it finds as soon
// as its catalog is asked for. Without DSH_DESKTOP_APP naming a bundle that is there, the isolated
// instance would run the real one. The stand-in's command exits at once, having answered nothing.
//
// Every run builds the same files, so stills taken before and after a change show the same skills.

/** A stand-in for a `@deepseek-ai/dsh` package: the bin script, which exits at once, and the manifest that names it. */
const dshPackage = (version) => ({
  "lib/bin.js": "// A stand-in for @deepseek-ai/dsh, for stills only: it exits at once, having answered nothing.\n",
  "package.json": `${JSON.stringify({ name: "@deepseek-ai/dsh", version }, null, 2)}\n`,
});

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

  // The desktop app: its `dsh` command, a shell wrapper, and the dsh package inside an archive the Electron host reads.
  // Only what this fixture writes is removed first; the fake HOME is shared.
  const app = join(place.fakeHome, "Applications", "DeepSeek Harness.app");
  rmSync(app, { recursive: true, force: true });
  const resources = join(app, "Contents", "Resources");
  const launcher = join(resources, "runtime", "cli", "bin", "dsh");
  mkdirSync(dirname(launcher), { recursive: true });
  writeFileSync(launcher, "#!/bin/sh\n# A stand-in for the DeepSeek Harness app's dsh, for stills only: it exits at once.\nexit 0\n");
  chmodSync(launcher, 0o755);
  writeAsar(
    join(resources, "app.asar"),
    Object.fromEntries(Object.entries(dshPackage("0.3.0-rc.5")).map(([path, text]) => [`dsh/node_modules/@deepseek-ai/dsh/${path}`, text])),
  );
  addEnv(place, { DSH_DESKTOP_APP: app });

  return [
    `${Object.keys(known).length} 个上报过的，${disabled.length} 个关着（old-migration 没有会话上报过）`,
    `桌面应用：假的 ${app}（DSH_DESKTOP_APP）`,
  ].join("；");
}
