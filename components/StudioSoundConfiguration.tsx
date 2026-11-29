"use client";

import { useState } from "react";

export function StudioSoundConfiguration({ onSaved }: { onSaved: () => void }) {
  const [apiKey, setApiKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  async function save() {
    if (busy || !apiKey.trim()) return;
    setBusy(true); setMessage("");
    try {
      const response = await fetch("/api/studio-media/sound-config", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ apiKey: apiKey.trim() }),
      });
      const result = await response.json();
      if (!response.ok || !result.ok) throw new Error(result.error || "配置保存失败");
      setApiKey(""); setMessage("音效服务凭据已保存。模型开通状态将在实际生成时核验。"); onSaved();
    } catch (error) { setMessage(error instanceof Error ? error.message : "配置保存失败"); }
    finally { setBusy(false); }
  }
  return <details className="mt-4 border border-indigo-100 bg-white p-4 text-sm text-slate-700">
    <summary className="cursor-pointer font-semibold text-blue-700">配置火山音效生成</summary>
    <p className="my-3">Seed Audio 1.0 按描述生成环境音效。请在本机填入豆包语音服务的独立 API Key；此处不使用方舟 API Key。</p>
    <a className="text-blue-600 underline" href="https://docs.volcengine.com/docs/doubao-voice/audio-generation-http?lang=zh" target="_blank" rel="noreferrer">查看官方接入说明</a>
    <label className="mt-3 block">豆包语音服务 API Key
      <input type="password" autoComplete="new-password" spellCheck={false} value={apiKey} onChange={event => setApiKey(event.target.value)} maxLength={1024} className="mt-1 block w-full border border-indigo-200 px-3 py-2" />
    </label>
    <button type="button" disabled={busy || !apiKey.trim()} onClick={save} className="mt-3 bg-blue-600 px-4 py-2 text-white disabled:opacity-50">{busy ? "正在保存…" : "保存音效配置"}</button>
    {message && <p role="status" className="mt-3">{message}</p>}
  </details>;
}
