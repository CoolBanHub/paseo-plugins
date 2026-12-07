import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkDataDir, renderDoctorReport, runDoctorChecks, type DoctorDeps } from "../server/doctor.ts";
import { resolveFfmpeg } from "../server/media.ts";

function deps(overrides: Partial<DoctorDeps> = {}): DoctorDeps {
  return {
    cliPath: "/opt/homebrew/bin/lark-cli",
    cliVersion: "1.0.98",
    currentAppId: "cli_x",
    botOpenId: "ou_bot",
    consumerState: "ready",
    consumerError: null,
    cardConsumerState: "ready",
    cardConsumerError: null,
    bindingCount: 1,
    providerCount: 2,
    ffmpegPath: process.execPath,
    pluginDataDir: "/tmp/lark-bot-data",
    cronJobs: [],
    pendingQuestions: 0,
    localModel: null,
    localModelCapture: null,
    ...overrides,
  };
}

describe("doctor", () => {
  it("passes a healthy setup", () => {
    const dir = mkdtempSync(join(tmpdir(), "lark-bot-doctor-healthy-"));
    try {
      const checks = runDoctorChecks(deps({ pluginDataDir: dir }));
      assert.equal(checks.every((check) => check.level === "pass"), true, JSON.stringify(checks));
      assert.match(renderDoctorReport(checks), /全部检查通过/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports failures and warnings with actionable details", () => {
    const checks = runDoctorChecks(
      deps({
        cliPath: null,
        currentAppId: null,
        consumerState: "retrying",
        consumerError: "token expired",
        cardConsumerState: "stopped",
        bindingCount: 0,
        providerCount: 0,
        ffmpegPath: null,
      }),
    );
    const report = renderDoctorReport(checks);
    assert.match(report, /lark-cli/);
    assert.match(report, /token expired/);
    assert.match(report, /卡片回调/);
    assert.match(report, /还没有绑定/);
    assert.match(report, /ffmpeg/);
  });

  it("lists the local model only when the caller probed it, right after the providers", () => {
    assert.equal(runDoctorChecks(deps()).some((check) => check.label === "本地模型"), false);

    const probed = runDoctorChecks(
      deps({
        localModel: { level: "warn", label: "本地模型", detail: "连接被拒绝；1 个会话的回复改写会直接发原文" },
      }),
    );
    const labels = probed.map((check) => check.label);
    assert.equal(labels[labels.indexOf("Provider") + 1], "本地模型");
    assert.match(renderDoctorReport(probed), /本地模型.*连接被拒绝/);
  });

  it("lists the capture only when the caller checked it, right after the local model", () => {
    assert.equal(runDoctorChecks(deps()).some((check) => check.label === "调用数据采集"), false);

    const checked = runDoctorChecks(
      deps({
        localModel: { level: "pass", label: "本地模型", detail: "连接正常，模型 qwen4" },
        localModelCapture: { level: "fail", label: "调用数据采集", detail: "无法写入 /tmp/x：EACCES" },
      }),
    );
    const labels = checked.map((check) => check.label);
    assert.deepEqual(labels.slice(labels.indexOf("Provider"), labels.indexOf("Provider") + 3), [
      "Provider",
      "本地模型",
      "调用数据采集",
    ]);
    assert.match(renderDoctorReport(checked), /调用数据采集.*无法写入/);
  });

  it("detects an unwritable or missing data directory", () => {
    const root = mkdtempSync(join(tmpdir(), "lark-bot-doctor-"));
    try {
      const nested = join(root, "nested");
      assert.equal(checkDataDir(nested).level, "fail");
      mkdirSync(nested, { recursive: true });
      const check = checkDataDir(nested);
      assert.equal(check.level, "pass");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
    assert.equal(checkDataDir("/proc/nope").level, "fail");
  });

  it("resolves ffmpeg from PATH before Homebrew fallbacks", () => {
    const dir = mkdtempSync(join(tmpdir(), "lark-bot-ffmpeg-"));
    try {
      const bin = join(dir, "ffmpeg");
      writeFileSync(bin, "#!/bin/sh\nexit 0\n");
      chmodSync(bin, 0o755);
      assert.equal(resolveFfmpeg({ PATH: dir }), bin);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("skips a PATH entry that is a directory named ffmpeg", () => {
    const dir = mkdtempSync(join(tmpdir(), "lark-bot-ffmpeg-"));
    try {
      const nested = join(dir, "ffmpeg");
      mkdirSync(nested);
      assert.notEqual(resolveFfmpeg({ PATH: dir }), nested);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
