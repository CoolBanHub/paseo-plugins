import { execCommand } from "@getpaseo/plugin/server";
import type {
  ProviderInstallation,
  ProviderInstallationLaunch,
  ProviderUpdateCheck,
} from "@getpaseo/plugin/server/provider";

const LATEST_RELEASE_URL = "https://registry.npmjs.org/@deveco/deveco-code/latest";

type Release = [number, number, number];

function parseRelease(text: string | undefined): Release | null {
  const match = /\b(\d+)\.(\d+)\.(\d+)\b/.exec(text ?? "");
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

function isNewer(latest: Release, installed: Release): boolean {
  for (let index = 0; index < 3; index += 1) {
    if (latest[index] !== installed[index]) return latest[index] > installed[index];
  }
  return false;
}

async function fetchLatestRelease(signal: AbortSignal): Promise<string> {
  const response = await fetch(LATEST_RELEASE_URL, {
    signal,
    headers: { accept: "application/json" },
  });
  if (!response.ok) throw new Error(`${LATEST_RELEASE_URL} returned ${response.status}`);
  const body: unknown = await response.json();
  const version =
    body && typeof body === "object" ? (body as Record<string, unknown>).version : undefined;
  if (typeof version !== "string") throw new Error(`${LATEST_RELEASE_URL} has no version`);
  return version;
}

/** Sessions run `deveco acp`; version probes drop `acp` from the launch arguments. */
export async function readDevecoVersion(
  launch: ProviderInstallationLaunch,
  signal: AbortSignal,
): Promise<string | undefined> {
  const acp = launch.args.indexOf("acp");
  const prefix = acp === -1 ? launch.args : launch.args.slice(0, acp);
  const { stdout } = await execCommand(launch.command, [...prefix, "--version"], {
    env: launch.env,
    timeout: 10_000,
    maxBuffer: 8192,
    signal,
  });
  const firstLine = stdout.trim().split("\n")[0]?.trim();
  return /\b\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?\b/.exec(stdout)?.[0] ?? (firstLine || undefined);
}

export function createDevecoInstallation(
  latestRelease: (signal: AbortSignal) => Promise<string> = fetchLatestRelease,
): ProviderInstallation {
  return {
    installUrl: "https://www.npmjs.com/package/@deveco/deveco-code",
    updateUrl: "https://gitcode.com/openharmony-sig/deveco-code",
    async inspect({ launch, signal }) {
      if (!launch?.resolved) return { status: "not_installed" };
      const version = await readDevecoVersion(launch, signal);
      return version ? { status: "installed", version } : { status: "installed" };
    },
    async checkForUpdates({ installedVersion, signal }): Promise<ProviderUpdateCheck> {
      const installed = parseRelease(installedVersion);
      if (!installed) {
        return { status: "unknown", message: "The installed DevEco Code version is not readable" };
      }
      const latestText = (await latestRelease(signal)).trim();
      const latest = parseRelease(latestText);
      if (!latest) return { status: "unknown", message: `Unrecognized release ${latestText}` };
      return isNewer(latest, installed)
        ? { status: "available", versions: [latestText] }
        : { status: "current" };
    },
  };
}
