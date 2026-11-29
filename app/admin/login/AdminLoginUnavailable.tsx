"use client";

export function AdminLoginUnavailable({
  checking,
  onRetry,
}: {
  checking: boolean;
  onRetry: () => void;
}) {
  return (
    <section className="rounded-xl border border-amber-300 bg-amber-50 p-4">
      <p role="status" aria-live="polite" className="text-sm leading-6 text-amber-900">
        管理员登录尚未启用或服务配置未完成，当前无法使用账号密码登录。
        请由部署负责人完成配置后重新检查。
      </p>
      <button
        type="button"
        onClick={onRetry}
        disabled={checking}
        className="mt-3 rounded-lg border border-amber-400 px-4 py-2 text-sm text-amber-900 disabled:opacity-50"
      >
        {checking ? "正在检查…" : "重新检查"}
      </button>
    </section>
  );
}
