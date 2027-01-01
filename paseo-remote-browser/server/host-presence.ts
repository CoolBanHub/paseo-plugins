import { execFile } from "node:child_process";

/** Without keyboard or mouse input for this long, nobody is taken to be at the computer. */
export const HOST_AWAY_AFTER_SECONDS = 120;

function execFileAsync(file: string, args: string[], options: { timeout: number; maxBuffer: number }) {
  return new Promise<{ stdout: string }>((resolve, reject) => {
    execFile(file, args, options, (error, stdout) => {
      if (error) reject(error);
      else resolve({ stdout: String(stdout) });
    });
  });
}

/** Seconds since the last keyboard or mouse event macOS saw, synthetic ones included; null when unreadable. */
async function readHidIdleSeconds(): Promise<number | null> {
  if (process.platform !== "darwin") return null;
  const output = await execFileAsync("/usr/sbin/ioreg", ["-c", "IOHIDSystem", "-r", "-d", "1", "-k", "HIDIdleTime"], {
    timeout: 1000,
    maxBuffer: 262_144,
  }).then((result) => result.stdout, () => "");
  const match = /"HIDIdleTime"\s*=\s*(\d+)/.exec(output);
  return match ? Number(match[1]) / 1e9 : null;
}

/**
 * Seconds since someone last used this computer's keyboard or mouse, null when
 * it cannot be read (then someone is assumed to be there).
 */
export async function hostIdleSeconds(): Promise<number | null> {
  const idle = await readHidIdleSeconds();
  return idle === null ? null : Math.floor(idle);
}
