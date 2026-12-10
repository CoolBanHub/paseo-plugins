/** "1000000" → "1M 窗口", "204800" → "200k 窗口"; raw when nothing divides. */
export function formatWindow(window: number): string {
  if (window % 1_000_000 === 0) return `${window / 1_000_000}M 窗口`;
  if (window % 1024 === 0) return `${window / 1024}k 窗口`;
  if (window % 1_000 === 0) return `${window / 1_000}k 窗口`;
  return `${window} 窗口`;
}
