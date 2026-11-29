export function videoErrorMessage(code: string | null, fallback?: string, retryAfterSeconds?: number): string {
  switch (code) {
    case "provider_model_busy": return "当前服务账号的该模型任务槽位正被占用。可在下方查询属于你的进行中任务；若列表为空，请稍后重试。";
    case "provider_rate_limited": return `服务商当前限流，请稍后再试${retryAfterSeconds !== undefined && Number.isInteger(retryAfterSeconds) && retryAfterSeconds > 0 ? `（建议等待 ${retryAfterSeconds} 秒）` : ""}。`;
    case "provider_invalid_request": return "视频参数被服务商拒绝，请检查模型、尺寸、比例和时长。";
    case "provider_unauthorized": return "当前视频服务凭据无权限，请检查账号配置。";
    case "provider_model_unavailable": return "当前账号无法使用所选视频模型，请更换已验证模型。";
    case "submission_uncertain": return "提交结果尚未确认。请查看现有任务，勿重复点击生成。";
    case "provider_output_expired": return "服务商已完成生成，但原视频下载链接已过期，本地没有保存成片；这条任务无法继续获取。";
    case "download_failed": return "服务商已完成生成，但本次下载失败。可在任务详情重新获取，不会再次生成。";
    case "unsafe_download_url": return "服务商已完成生成，但下载地址未通过安全校验。可重新查询原任务，系统不会再次生成。";
    default: return fallback ?? "视频任务失败，请查看任务状态。";
  }
}
