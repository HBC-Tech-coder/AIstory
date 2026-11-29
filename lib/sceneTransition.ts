/** Bound the browser wait; accepted server work may still finish into cache. */
export function waitForSceneGeneration<T>(source: Promise<T>, timeoutMs = 180_000): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("等待下一幕超时，请重试；已提交的生成任务可能仍在完成。")), timeoutMs);
    source.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}

/** Synchronous ownership prevents double clicks and stale async completions. */
export function createSceneTransitionGuard() {
  let revision = 0;
  let active: number | null = null;
  return {
    begin(): number | null {
      if (active !== null) return null;
      active = ++revision;
      return active;
    },
    owns(id: number): boolean { return active === id; },
    busy(): boolean { return active !== null; },
    finish(id: number): boolean {
      if (active !== id) return false;
      active = null;
      return true;
    },
    cancel(): void { active = null; revision++; },
  };
}
