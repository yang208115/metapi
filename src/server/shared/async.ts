export async function withTimeout<T>(
  fn: () => Promise<T>,
  timeoutMs: number,
  timeoutMessage: string,
  options: { onLateSettlement?: () => void; unref?: boolean } = {},
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let timedOut = false;
  try {
    const operation = Promise.resolve(fn());
    if (options.onLateSettlement) {
      // 超时不会取消请求，迟到的结果仍需调用方清理。
      const onSettled = () => {
        if (timedOut) options.onLateSettlement?.();
      };
      operation.then(onSettled, onSettled);
    }
    return await Promise.race([
      operation,
      new Promise<T>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new Error(timeoutMessage));
        }, timeoutMs);
        if (options.unref) timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
