import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AdminLoginUnavailable } from "../app/admin/login/AdminLoginUnavailable";

const idle = renderToStaticMarkup(<AdminLoginUnavailable checking={false} onRetry={() => undefined} />);
assert.match(idle, /管理员登录尚未启用或服务配置未完成/);
assert.match(idle, /重新检查/);
assert.match(idle, /role="status"/);
assert.doesNotMatch(idle, /disabled=""|admin888|type="password"/);
const checking = renderToStaticMarkup(<AdminLoginUnavailable checking onRetry={() => undefined} />);
assert.match(checking, /正在检查/);
assert.match(checking, /disabled=""/);

const form = readFileSync(new URL("../app/admin/login/AdminLoginForm.tsx", import.meta.url), "utf8");
const page = readFileSync(new URL("../app/admin/login/page.tsx", import.meta.url), "utf8");
assert.match(page, /independentAdminConfigured=\{inspectIndependentAdminPrincipalProductionGate\(\)\.ready\}/);
assert.match(form, /busy\.current \|\| !independentAdminConfigured/);
assert.match(form, /!independentAdminConfigured \? \([\s\S]*?<AdminLoginUnavailable[\s\S]*?\) : \([\s\S]*?<form onSubmit=\{submitIndependent\}/);
assert.match(form, /startChecking\(\(\) => router\.refresh\(\)\)/);
console.log("admin login unavailable: explicit reason, retry state and configuration binding passed");
