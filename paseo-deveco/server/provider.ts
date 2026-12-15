import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { runAcpProvider } from "@getpaseo/plugin/server/acp";
import type { ProviderLaunch, ProviderRegistration } from "@getpaseo/plugin/server/provider";
import { resolveDevecoLaunch, type ResolveDevecoOptions } from "./deveco-command.ts";
import { devecoTransformer } from "./deveco-transformers.ts";
import { devecoCatalogCacheKey } from "./catalog-key.ts";
import { createDevecoInstallation } from "./installation.ts";
import { wrapDevecoConnection } from "./connection.ts";
import { createLazyDevecoConnection } from "./lazy-connection.ts";

export interface CreateDevecoProviderOptions extends ResolveDevecoOptions {
  now?: () => number;
  catalogCacheFile?: string | null;
  catalogCacheTtlMs?: number;
  paseoHome?: string;
}

function authFilePresent(env: NodeJS.ProcessEnv, home = homedir()): boolean {
  const dataHome = env.XDG_DATA_HOME ? join(env.XDG_DATA_HOME, "deveco") : join(home, ".local", "share", "deveco");
  return existsSync(join(dataHome, "auth.json"));
}

function commandPresent(launch: ProviderLaunch): boolean {
  if (launch.command.includes("/") || launch.command.includes("\\")) return existsSync(launch.command);
  const names =
    process.platform === "win32"
      ? [`${launch.command}.cmd`, `${launch.command}.exe`, launch.command]
      : [launch.command];
  const path = launch.env.PATH ?? launch.env.Path ?? "";
  for (const directory of path.split(process.platform === "win32" ? ";" : delimiter)) {
    if (!directory) continue;
    for (const name of names) {
      if (existsSync(join(directory, name))) return true;
    }
  }
  return false;
}

export function createDevecoProvider(options: CreateDevecoProviderOptions = {}): ProviderRegistration {
  const resolved = resolveDevecoLaunch(options);
  const command = resolved
    ? [resolved.command, ...resolved.args, "acp"] as const
    : ["deveco", "acp"] as const;

  const acp = runAcpProvider({
    id: "deveco",
    label: "DevEco Code",
    description: "HarmonyOS coding agent (DevEco Code) running locally through `deveco acp`.",
    icon: "deveco.svg",
    command,
    acpOptions: {
      // Token and agreement refreshes can delay initialize well past the
      // adapter's 10-second default. Paseo's own catalog refresh deadline is
      // 120 seconds, so this leaves room for startup and session discovery.
      startupTimeoutMs: 100_000,
      // DevEco lists effort choices for the selected model only: GLM has no
      // Medium while DeepSeek does.
      perModelThinkingOptions: true,
    },
    transformers: [devecoTransformer],
  });

  const baseConnect = acp.connect.bind(acp);
  return {
    ...acp,
    connect: async (request) => {
      const lazy = createLazyDevecoConnection(
        () => baseConnect(request),
        request.capabilities,
      );
      return wrapDevecoConnection(lazy, {
        launch: request.launch,
        now: options.now,
        catalogCacheFile: options.catalogCacheFile,
        catalogCacheTtlMs: options.catalogCacheTtlMs,
        paseoHome: options.paseoHome,
      });
    },
    getCatalogCacheKey: async (catalogOptions) => devecoCatalogCacheKey(catalogOptions),
    docsUrl: "https://gitcode.com/openharmony-sig/deveco-code",
    installation: createDevecoInstallation(),
    async status({ launch }) {
      if (!launch) {
        return { available: false, diagnostic: "DevEco Code has no launch command configured." };
      }
      if (!commandPresent(launch)) {
        return {
          available: false,
          diagnostic:
            "DevEco Code CLI (deveco) was not found. Install @deveco/deveco-code globally or set DEVECO_BIN to the deveco executable, then reload this plugin.",
        };
      }
      const devecoHome = launch.env.DEVECO_HOME?.trim();
      const signedIn = authFilePresent({ ...process.env, ...launch.env });
      const lines = [
        `Command: ${[launch.command, ...launch.args].join(" ")}`,
        `DEVECO_HOME: ${devecoHome ? devecoHome : "not set (HarmonyOS build and device tools stay unavailable)"}`,
        `Huawei account login: ${signedIn ? "auth.json present" : "not found — run `deveco auth login` if using built-in models"}`,
      ];
      return { available: true, diagnostic: lines.join("\n") };
    },
  };
}
