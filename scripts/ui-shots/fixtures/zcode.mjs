import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { addEnv } from "../instance.mjs";

// Builds what the zcode plugin's settings pages show, from nothing, under the instance's
// directory. Nothing here is read from, or written to, the real home directory, and no key is real.
//
//   zcode(place)
//
//   <fakeHome>/.agents/skills, .zcode/skills, skills, .zcode/plugins/…   a skill in each of the folders the catalog draws from, among
//                                                                         them one reached through a link (listed twice) and one
//                                                                         a project config decides
//   <fakeHome>/.zcode/cli/config.json, zcode.json                         which of them are switched off
//   <fakeHome>/.zcode/v2/provider_config.json                            three coding-plan accounts, one of them in another plan
//   <home>/plugin-data/zcode/usage-accounts.json                         the third is hidden from the usage view
//   <home>/plugin-data/zcode/failover.json                               the switch for switching accounts is off
//   <dir>/bin/zcode-app-server.cjs, zcode-catalog.json                   the fake app-server the plugin talks to, and the catalog it answers with
//   <dir>/env.json                                                        ZCODE_CLI_PATH, naming that fake
//
// The last line is not optional. The plugin looks for its program at an absolute path the fake
// HOME does not reach (`/Applications/ZCode.app/…`), and starts it as soon as its catalog is asked
// for. Without ZCODE_CLI_PATH naming a file that exists, the isolated instance would run the real ZCode.
//
// Every run builds the same files, so stills taken before and after a change show the same skills
// and the same accounts.

const here = new URL("./bin/", import.meta.url);
/** The paths the catalog names are absolute: they are built again wherever the fake HOME is. */
const own = (fakeHome) => {
  const write = (relative, text) => {
    const path = join(fakeHome, relative);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };
  const skill = (name, description) => `---\nname: ${name}\ndescription: ${description}\n---\n\n# ${name}\n\n（假数据，只为截图准备。）\n`;
  /** A skill directory with its SKILL.md; returns the catalog entry. */
  const put = (folder, name, description, scope = "user", extra = {}) => {
    write(`${folder}/${name}/SKILL.md`, skill(name, description));
    return { path: join(fakeHome, folder, name, "SKILL.md"), name, description, scope, ...extra };
  };
  const switchedOff = (relative) => `    ${JSON.stringify(join(fakeHome, relative))}: { "enable": false }`;
  return { write, put, switchedOff };
};

export function zcode(place) {
  const { write, put, switchedOff } = own(place.fakeHome);
  // Only what this fixture writes is removed first; the fake HOME is shared with the other fixtures.
  for (const relative of [".agents", ".zcode", "skills", "zcode.json"]) rmSync(join(place.fakeHome, relative), { recursive: true, force: true });
  for (const name of ["usage-accounts.json", "failover.json"]) rmSync(join(place.home, "plugin-data", "zcode", name), { force: true });

  const agents = [
    ["pdf", "抽取 PDF 里的文字、表格和表单字段，合并、拆分和加水印"],
    ["docx", "创建和编辑 Word 文档：正文、表格、图片、页眉页脚和修订"],
    ["xlsx", "读写 Excel 工作簿：单元格、公式、样式、透视表和图表"],
    ["lark-im", "收发飞书消息，搜索会话记录，管理群和话题"],
    ["lark-doc", "读写飞书云文档和知识库节点"],
    ["lark-base", "建表、增删记录、配置视图和仪表盘"],
    ["lark-calendar", "查看日程、约会议和处理请假"],
    ["deploy-helper", "把服务发布到预发环境并盯着发布日志，发布前先过一遍检查清单"],
    ["code-review", "按团队规范审查当前分支相对主干的改动：先看接口是否兼容，再看错误处理和日志，最后核对有没有漏掉测试；结果按「必须改」「建议改」两档列出"],
    ["release-notes", "根据合并记录生成一份发布说明草稿"],
    ["sql-tuning", "分析慢查询，给出索引和改写建议"],
    ["incident-writeup", "把一次故障的时间线整理成复盘文档的初稿"],
  ];
  const zcodeSkills = [
    ["paseo-plugin-dev", "开发 Paseo 插件：清单、服务端和界面三部分怎么写、怎么验证"],
    ["zcode-guide", "诊断 ZCode 的斜杠命令、钩子和 MCP 配置问题"],
    ["git-worktree", "为一次改动新建、列出和清理工作树"],
    ["meeting-notes", "把会议转写整理成纪要和待办"],
  ];
  const user = [
    ["scratch-pad", "记一条临时笔记，第二天早上自动清掉"],
    ["dotfiles", "同步各台机器的 shell 和编辑器配置"],
  ];

  const catalog = [];
  for (const [name, description] of agents) {
    // Switched off and absent from the catalog, the way ZCode lists a skill that is off.
    if (name === "lark-calendar") {
      write(`.agents/skills/${name}/SKILL.md`, `---\nname: ${name}\ndescription: ${description}\n---\n`);
      continue;
    }
    catalog.push(put(".agents/skills", name, description));
  }
  for (const [name, description] of zcodeSkills) catalog.push(put(".zcode/skills", name, description));
  for (const [name, description] of user) catalog.push(put("skills", name, description));

  // The same skill through a second folder: .zcode/skills/pdf links to the directory under
  // .agents/skills, so ZCode lists it once per path and the page says so.
  symlinkSync("../../.agents/skills/pdf", join(place.fakeHome, ".zcode/skills/pdf"));
  catalog.push({ ...catalog[0], path: join(place.fakeHome, ".zcode/skills/pdf/SKILL.md") });
  // A skill a ZCode plugin brings, and one that belongs to a project.
  catalog.push(put(".zcode/plugins/lark-suite/skills", "lark-reply", "替群里的一条消息起草回复", "plugin", { pluginName: "lark-suite" }));
  catalog.push(put("Projects/shop-web/.agents/skills", "shop-conventions", "商城前端的目录约定、命名和状态管理写法", "workspace"));

  // What is switched off: by the user, and by a project config for the working directory (the settings page's is the home directory itself).
  write(
    ".zcode/cli/config.json",
    `{\n  "skill": {\n${[switchedOff(".zcode/skills/meeting-notes/SKILL.md"), switchedOff("skills/scratch-pad/SKILL.md"), switchedOff(".agents/skills/lark-calendar/SKILL.md")].join(",\n")}\n  }\n}\n`,
  );
  write("zcode.json", `{\n  "skill": {\n${switchedOff(".agents/skills/deploy-helper/SKILL.md")}\n  }\n}\n`);

  // Three coding-plan accounts, two of them in one plan. The keys are not keys.
  const account = (providerId, providerName, templateId, letter) => ({
    providerId,
    providerName,
    templateId,
    config: { access: { type: "zhipu-coding-plan-api-key", apiKey: `not-a-real-key-${letter.repeat(32)}` } },
  });
  const accounts = [
    account("fake-plan-a", "个人套餐", "glm-coding-plan", "a"),
    account("fake-plan-b", "团队套餐", "glm-coding-plan", "b"),
    account("fake-plan-c", "备用账号", "glm-coding-plan-lab", "c"),
  ];
  write(".zcode/v2/provider_config.json", `${JSON.stringify({ config: { providerConfigRules: { providerRules: accounts } } }, null, 2)}\n`);
  // The page hides an account by the sha256 of "<provider id>:<provider name>".
  const keyOf = (one) => createHash("sha256").update(`${one.providerId}:${one.providerName}`).digest("hex");
  const data = join(place.home, "plugin-data", "zcode");
  mkdirSync(data, { recursive: true, mode: 0o700 });
  writeFileSync(join(data, "usage-accounts.json"), `${JSON.stringify({ version: 1, hidden: [keyOf(accounts[2])] }, null, 2)}\n`, { mode: 0o600 });
  writeFileSync(join(data, "failover.json"), `${JSON.stringify({ version: 1, enabled: false }, null, 2)}\n`, { mode: 0o600 });

  // The fake app-server, its catalog, and the one line of environment that makes the plugin use it.
  mkdirSync(place.bin, { recursive: true });
  copyFileSync(new URL("zcode-app-server.cjs", here), join(place.bin, "zcode-app-server.cjs"));
  chmodSync(join(place.bin, "zcode-app-server.cjs"), 0o755);
  writeFileSync(join(place.bin, "zcode-catalog.json"), `${JSON.stringify({ skills: catalog }, null, 2)}\n`);
  rmSync(join(place.bin, "zcode-app-server.log"), { force: true });
  addEnv(place, { ZCODE_CLI_PATH: join(place.bin, "zcode-app-server.cjs") });

  return [
    `${catalog.length} 条目录项（skills 文件夹四类）；关着的：meeting-notes、scratch-pad、lark-calendar（不在目录里）；deploy-helper 由 ~/zcode.json 决定`,
    `账号：${accounts.map((one) => one.providerName).join("、")}（备用账号不在用量里）`,
    `app-server：假的 ${join(place.bin, "zcode-app-server.cjs")}（ZCODE_CLI_PATH）`,
  ].join("；");
}
