"use client";

import Link from "next/link";
import { useEffect, useRef, useState } from "react";
import LinghaoPassportV4LocalPanel from "@/components/LinghaoPassportV4LocalPanel";
import {
  consumeLinghaoPassportV4ReturnIntent,
  LinghaoPassportV4LoginButton,
  readLinghaoPassportV4PublicCapability,
  type LinghaoPassportV4PublicProfile,
} from "@/components/LinghaoPassportV4LoginButton";
import { LINGHAO_PASSPORT_V4_PRODUCTION_RETURN_PATH } from "@/lib/auth/linghaoPassportV4ProductionPublic";

const OPAQUE = /^[A-Za-z0-9_-]{43}$/;
const ACCOUNT_READ_TIMEOUT_MS = 12_000;

type ProductionCapability = Readonly<{
  enabled: boolean;
  mode: LinghaoPassportV4PublicProfile;
  publicEntry: boolean;
}>;

type ProductionAccount = Readonly<{
  displayName: "灵号通行证用户";
  expiresAt: number;
}>;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function exact(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const own = Object.keys(value);
  return own.length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function productionCapability(value: unknown): ProductionCapability | null {
  if (!isRecord(value) || !exact(value, ["enabled", "mode", "publicEntry"])) return null;
  if (
    typeof value.enabled !== "boolean" ||
    (value.mode !== "production" && value.mode !== "isolated-test") ||
    typeof value.publicEntry !== "boolean"
  ) return null;
  if (!value.enabled && value.publicEntry) return null;
  return value as unknown as ProductionCapability;
}

function isLocalCapability(value: unknown): boolean {
  return isRecord(value)
    && exact(value, ["enabled"])
    && typeof value.enabled === "boolean";
}

function safeAccount(value: unknown): ProductionAccount | null {
  if (!isRecord(value) || !exact(value, [
    "authType", "displayName", "status", "expiresAt", "balance", "ledger", "capabilities",
  ])) return null;
  if (
    value.authType !== "passport_v4" || value.displayName !== "灵号通行证用户" ||
    value.status !== "active" || !Number.isSafeInteger(value.expiresAt) ||
    (value.expiresAt as number) <= Date.now() || value.balance !== null ||
    !Array.isArray(value.ledger) || value.ledger.length !== 0 || !isRecord(value.capabilities)
  ) return null;
  const capabilities = value.capabilities;
  const expected: Record<string, boolean> = {
    ordinaryProductAccess: true,
    newContentNamespace: true,
    legacyAccountRead: false,
    legacyAccountLink: false,
    administrator: false,
    phoneAccount: false,
    formalWallet: false,
    platformPaidGeneration: false,
    cloudProgress: false,
    hostedByok: false,
  };
  if (!exact(capabilities, Object.keys(expected))) return null;
  for (const [key, expectedValue] of Object.entries(expected)) {
    if (capabilities[key] !== expectedValue) return null;
  }
  return { displayName: value.displayName, expiresAt: value.expiresAt as number };
}

function safeLogoutNotice(value: unknown): string | null {
  if (!isRecord(value) || !exact(value, [
    "status", "localLoggedOut", "revocationConfirmed", "upstreamReturnConfirmed",
  ])) return null;
  if (
    value.status !== "consumed" || value.localLoggedOut !== true ||
    typeof value.revocationConfirmed !== "boolean" ||
    typeof value.upstreamReturnConfirmed !== "boolean"
  ) return null;
  if (!value.revocationConfirmed) return "本地会话已撤销；上游令牌撤销尚未确认。";
  return value.upstreamReturnConfirmed
    ? "本地会话与上游令牌撤销已确认，并已从上游登出返回。"
    : "本地会话与上游令牌撤销已确认。";
}

async function readProductionAccount(): Promise<ProductionAccount | null | "unavailable"> {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), ACCOUNT_READ_TIMEOUT_MS);
  try {
    const response = await fetch("/api/auth/linghao-passport-v4/session", {
      method: "GET",
      cache: "no-store",
      credentials: "same-origin",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    const body: unknown = await response.json().catch(() => null);
    if (!isRecord(body) || !exact(body, ["authenticated", "account"])) return "unavailable";
    if (response.status === 401 && body.authenticated === false && body.account === null) return null;
    if (response.ok && body.authenticated === true) return safeAccount(body.account) ?? "unavailable";
    return "unavailable";
  } catch {
    return "unavailable";
  } finally {
    window.clearTimeout(timeout);
  }
}

function ProductionPanel({ capability }: { capability: ProductionCapability }) {
  const [account, setAccount] = useState<ProductionAccount | null | "checking" | "unavailable">("checking");
  const [notice, setNotice] = useState("");
  const logoutReceiptRef = useRef<{ state: string; promise: Promise<string> } | null>(null);

  useEffect(() => {
    let active = true;
    const readLogoutReceipt = (state: string): Promise<string> => {
      const existing = logoutReceiptRef.current;
      if (existing?.state === state) return existing.promise;
      const promise = fetch(
        `/api/auth/linghao-passport-v4/logged-out?state=${encodeURIComponent(state)}`,
        {
          method: "POST",
          cache: "no-store",
          credentials: "same-origin",
          headers: { Accept: "application/json", "Content-Type": "application/json" },
          body: "{}",
        },
      ).then(async (response) => {
        const body: unknown = await response.json().catch(() => null);
        return response.ok
          ? safeLogoutNotice(body) ?? "登出结果无法验证。"
          : "登出结果无效、已过期或已被使用。";
      }).catch(() => "登出结果校验暂不可用。");
      logoutReceiptRef.current = { state, promise };
      return promise;
    };

    const initialize = async (): Promise<void> => {
      const current = new URL(window.location.href);
      if (current.pathname === LINGHAO_PASSPORT_V4_PRODUCTION_RETURN_PATH
        && current.searchParams.size === 1
        && current.searchParams.get("status") === "failed") {
        if (active) setNotice("本次登录未完成或已超时。请重新点击登录，旧回调不会再次使用。");
      }
      const state = current.pathname === LINGHAO_PASSPORT_V4_PRODUCTION_RETURN_PATH
        ? current.searchParams.get("state")
        : null;
      if (state && OPAQUE.test(state)) {
        const logoutNotice = await readLogoutReceipt(state);
        window.history.replaceState(null, "", `${current.pathname}${current.hash}`);
        if (active) setNotice(logoutNotice);
      }
      const nextAccount = await readProductionAccount();
      if (!active) return;
      setAccount(nextAccount);
      if (nextAccount && nextAccount !== "unavailable") {
        const returnPath = consumeLinghaoPassportV4ReturnIntent(window.sessionStorage);
        if (returnPath) {
          window.location.replace(returnPath);
          return;
        }
      }
    };
    void initialize();
    return () => { active = false; };
  }, []);

  // A popup login completes in another window; the opener keeps this page and
  // refreshes its ordinary account state from the same-origin session only.
  useEffect(() => {
    let active = true;
    const refresh = () => {
      void readProductionAccount().then((nextAccount) => {
        if (active) setAccount(nextAccount);
      });
    };
    window.addEventListener("aistory:account-changed", refresh);
    return () => {
      active = false;
      window.removeEventListener("aistory:account-changed", refresh);
    };
  }, []);

  return (
    <section className="mx-auto max-w-2xl space-y-5 p-6 text-sm">
      <header className="space-y-2">
        <p className="text-xs uppercase tracking-wide text-neutral-500">AIstory account sign-in</p>
        <h1 className="text-2xl font-semibold">灵号通行证</h1>
        <p className="text-neutral-600">
          使用灵号通行证登录 AIstory，继续你的创作。
        </p>
      </header>

      {account === "checking" ? (
        <div className="rounded border border-neutral-300 p-3">正在检查灵号通行证会话…</div>
      ) : account === "unavailable" ? (
        <div className="space-y-3 rounded border border-neutral-300 p-3">
          <p>当前无法确认登录状态；没有发起新的登录。</p>
          <button type="button" className="rounded border border-neutral-400 px-3 py-2" onClick={() => {
            setAccount("checking");
            void readProductionAccount().then(setAccount);
          }}>重新检查登录状态</button>
        </div>
      ) : account ? (
        <div className="space-y-3 rounded border border-neutral-300 p-3">
          <p><strong>{account.displayName}</strong></p>
          <p className="text-neutral-600">已通过灵号通行证登录。</p>
          <form method="post" action="/api/auth/linghao-passport-v4/logout">
            <button type="submit" className="rounded border border-neutral-400 px-3 py-2">退出灵号通行证</button>
          </form>
          <Link href="/studio" className="inline-block rounded bg-neutral-900 px-3 py-2 text-white">
            进入 AIstory 创作中心
          </Link>
        </div>
      ) : !capability.enabled || !capability.publicEntry ? (
        <div className="rounded border border-neutral-300 p-3">
          灵号通行证登录暂不可用。
        </div>
      ) : (
        <LinghaoPassportV4LoginButton showChecking showUnavailable />
      )}

      {!capability.enabled || !capability.publicEntry ? (
        <div className="rounded border border-dashed border-neutral-300 p-3 text-neutral-600">
          <p>灵号通行证公开入口尚未启用。</p>
          <Link href="/auth/aiuser" className="mt-2 inline-block underline">前往旧账号入口</Link>
        </div>
      ) : null}
      {notice ? <p aria-live="polite" className="rounded bg-neutral-100 p-3">{notice}</p> : null}
    </section>
  );
}

export default function LinghaoPassportV4EntryPanel() {
  const [state, setState] = useState<"checking" | "local" | "unavailable" | ProductionCapability>("checking");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let active = true;
    setState("checking");
    void readLinghaoPassportV4PublicCapability().then((result) => {
      if (!active) return;
      if (!result?.ok) return setState("unavailable");
      if (isLocalCapability(result.body)) return setState("local");
      const production = productionCapability(result.body);
      setState(production ?? "unavailable");
    }).catch(() => { if (active) setState("unavailable"); });
    return () => { active = false; };
  }, [attempt]);
  if (state === "local") return <LinghaoPassportV4LocalPanel />;
  if (typeof state === "object") return <ProductionPanel capability={state} />;
  return (
    <section className="mx-auto max-w-2xl p-6 text-sm">
      {state === "checking" ? "正在检查登录能力…" : (
        <div className="space-y-3">
          <p>登录能力暂不可用；没有发起登录或导航。</p>
          <button type="button" className="rounded border border-neutral-400 px-3 py-2" onClick={() => setAttempt((value) => value + 1)}>
            重新检查
          </button>
        </div>
      )}
    </section>
  );
}
