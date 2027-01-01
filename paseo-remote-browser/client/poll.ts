/** Pipeline at most three frame requests so a slow round trip does not set the frame rate. */
export function browserPoll<T extends { version: number }>(
  run: () => Promise<T | undefined>,
  received: (value: T) => void,
  failed: (error: unknown) => void,
  visible: () => boolean,
) {
  let stopped = false;
  let inFlight = 0;
  let version = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tick = () => {
    if (stopped) return;
    if (visible() && inFlight < 3) {
      inFlight++;
      void (async () => {
        try {
          const value = await run();
          if (stopped || !value) return;
          if (!Number.isSafeInteger(value.version) || value.version < 1) {
            throw new Error("浏览器组件返回了无效的状态，请重新安装插件");
          }
          // Responses may cross on the way back; only the helper's sampling order is authoritative.
          if (value.version > version) {
            version = value.version;
            received(value);
          }
        } catch (error) {
          if (!stopped) {
            stopped = true;
            if (timer) clearTimeout(timer);
            failed(error);
          }
        } finally {
          inFlight--;
        }
      })();
    }
    // A hidden viewer checks back rarely; `wake` brings it straight back.
    if (!stopped) timer = setTimeout(tick, visible() ? 60 : 500);
  };
  return {
    wake() {
      if (timer) clearTimeout(timer);
      timer = undefined;
      tick();
    },
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
  };
}
