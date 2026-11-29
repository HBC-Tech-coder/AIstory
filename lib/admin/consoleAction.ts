import type { AdminSnapshot } from "./types";

type ConsoleActionState = {
  setBusy: (busy: boolean) => void;
  setMessage: (message: string) => void;
  setSnapshot: (snapshot: AdminSnapshot) => void;
  onSessionEnded: () => void;
};

/** Never retry a mutation: a lost response does not prove that the write failed. */
export async function runAdminConsoleAction(
  body: Record<string, unknown>,
  state: ConsoleActionState,
  fetcher: typeof fetch = fetch,
) {
  state.setBusy(true);
  state.setMessage("");
  try {
    const response = await fetcher("/api/admin/actions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (response.status === 401 || response.status === 403) {
      state.onSessionEnded();
      return;
    }
    const result = await response.json() as {
      error?: string;
      snapshot?: AdminSnapshot;
    } | null;
    if (!response.ok || !result?.snapshot) {
      state.setMessage(typeof result?.error === "string" ? result.error : "操作失败");
      return;
    }
    state.setSnapshot(result.snapshot);
    state.setMessage("操作已完成并写入审计日志");
  } catch {
    state.setMessage("无法确认操作结果，请刷新页面核对后再操作。");
  } finally {
    state.setBusy(false);
  }
}
