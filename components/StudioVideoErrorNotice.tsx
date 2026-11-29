"use client";

type Props = {
  message: string;
  retrievable: boolean;
  jobQueryFailed: boolean;
  retryDisabled: boolean;
  onRetryDelivery: () => void;
  onRetryJobQuery: () => void;
};

export function StudioVideoErrorNotice({ message, retrievable, jobQueryFailed, retryDisabled, onRetryDelivery, onRetryJobQuery }: Props) {
  return (
    <div className="mt-3 border border-rose-700/20 bg-rose-50 px-3 py-2 text-sm text-rose-900" role="alert">
      <p>{message}</p>
      {retrievable && (
        <button
          type="button"
          className="ui-button-secondary mt-2 inline-flex h-8 items-center gap-1.5 border px-2.5 text-xs disabled:cursor-not-allowed disabled:opacity-50"
          onClick={onRetryDelivery}
          disabled={retryDisabled}
        >
          <i className="fa-solid fa-cloud-arrow-down" aria-hidden="true" /> 重新获取结果
        </button>
      )}
      {jobQueryFailed && (
        <button
          type="button"
          className="ui-button-secondary mt-2 inline-flex h-8 items-center gap-1.5 border px-2.5 text-xs"
          onClick={onRetryJobQuery}
        >
          <i className="fa-solid fa-rotate" aria-hidden="true" /> 重新查询任务
        </button>
      )}
    </div>
  );
}
