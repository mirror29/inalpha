/**
 * SandboxProvider 单元测试 —— 安全加固与回归验证。
 *
 * 验证：
 * - python 走 LocalSubprocessProvider 的 happy path / 超时 / exitCode / stderr / truncated / env 最小化
 * - node 本地执行被策略阻断（auditCode + LocalSubprocessProvider + sandboxRunCodeTool）
 * - 默认权限对 sandbox.run_code 强制走 ask 人工审批
 * - factory env 切换
 */
import { afterEach, describe, expect, it } from "vitest";

import { HookRunner } from "../src/hooks/index.js";
import { wireToolList } from "../src/mastra/wired-tools.js";
import { DEFAULT_PERMISSIONS, PermissionEngine } from "../src/permissions/index.js";
import {
  ALLOWED_SANDBOX_ENV_KEYS,
  LocalSubprocessProvider,
  auditCode,
  buildMinimalSandboxEnv,
  getSandboxProvider,
  resetSandboxProvider,
  verifyContract,
} from "../src/sandbox/index.js";
import {
  allTools,
  sandboxRunCodeTool,
} from "../src/tools/index.js";

describe("LocalSubprocessProvider", () => {
  const provider = new LocalSubprocessProvider();

  it("跑 python 一行 print，stdout 拿到结果，exitCode 0", async () => {
    const result = await provider.execute({
      code: "print(1 + 1)",
      language: "python",
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe("2");
    expect(result.stderr).toBe("");
    expect(result.timedOut).toBe(false);
    expect(result.truncated).toBe(false);
    expect(result.provider).toBe("local-subprocess");
    expect(result.durationMs).toBeGreaterThan(0);
  });

  it("超时被 SIGKILL，timedOut=true，exitCode 非 0", async () => {
    const result = await provider.execute({
      code: "import time\ntime.sleep(10)", // 长时间睡眠直到被强杀
      language: "python",
      timeoutMs: 200,
    });
    expect(result.timedOut).toBe(true);
    expect(result.exitCode).not.toBe(0);
    expect(result.durationMs).toBeGreaterThanOrEqual(190);
    expect(result.durationMs).toBeLessThan(3000); // SIGKILL 兜底应快于 3s
  });

  it("脚本主动 sys.exit(7)，exitCode 透传", async () => {
    const result = await provider.execute({
      code: "import sys\nsys.exit(7)",
      language: "python",
    });
    expect(result.exitCode).toBe(7);
    expect(result.timedOut).toBe(false);
  });

  it("stderr 单独收集，不污染 stdout", async () => {
    const result = await provider.execute({
      code: "import sys\nprint('out')\nprint('err', file=sys.stderr)",
      language: "python",
    });
    expect(result.stdout.trim()).toBe("out");
    expect(result.stderr.trim()).toBe("err");
  });

  it("超过 maxOutputBytes 触发 truncated", async () => {
    // python 打 200KB 数据，限制 1KB
    const result = await provider.execute({
      code: "import sys\nsys.stdout.write('x' * 200_000)",
      language: "python",
      maxOutputBytes: 1024,
    });
    expect(result.truncated).toBe(true);
    expect(result.stdout.length).toBeLessThanOrEqual(1024);
  });

  it("env 最小化：沙盒拿不到父进程的 JWT_SECRET / API_KEY / DATABASE_URL 等敏感变量", async () => {
    const prevJwt = process.env.JWT_SECRET;
    const prevOpenai = process.env.OPENAI_API_KEY;
    const prevDb = process.env.DATABASE_URL;
    process.env.JWT_SECRET = "super-secret-jwt-value-for-test";
    process.env.OPENAI_API_KEY = "sk-test-secret-openai-key";
    process.env.DATABASE_URL = "postgresql://user:pass@localhost:5433/inalpha";
    process.env.INALPHA_SANDBOX_LEAK_CANARY = "should-not-leak";
    try {
      const result = await provider.execute({
        code: [
          "import json, os",
          "print(json.dumps({",
          "  'jwt': os.environ.get('JWT_SECRET'),",
          "  'openai': os.environ.get('OPENAI_API_KEY'),",
          "  'db': os.environ.get('DATABASE_URL'),",
          "  'canary': os.environ.get('INALPHA_SANDBOX_LEAK_CANARY'),",
          "}))",
        ].join("\n"),
        language: "python",
      });
      expect(result.exitCode).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({
        jwt: null,
        openai: null,
        db: null,
        canary: null,
      });
    } finally {
      if (prevJwt === undefined) delete process.env.JWT_SECRET;
      else process.env.JWT_SECRET = prevJwt;
      if (prevOpenai === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevOpenai;
      if (prevDb === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = prevDb;
      delete process.env.INALPHA_SANDBOX_LEAK_CANARY;
    }
  });

  it("buildMinimalSandboxEnv 仅保留显式白名单环境变量", () => {
    const clean = buildMinimalSandboxEnv({
      PATH: "/usr/bin",
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
      TMPDIR: "/tmp",
      JWT_SECRET: "secret",
      DATABASE_URL: "postgres://...",
      OPENAI_API_KEY: "sk-123",
      DEEPSEEK_API_KEY: "ds-123",
    });
    expect(Object.keys(clean).every((k) => (ALLOWED_SANDBOX_ENV_KEYS as readonly string[]).includes(k))).toBe(true);
    expect(clean).toEqual({
      PATH: "/usr/bin",
      LANG: "C.UTF-8",
      LC_ALL: "C.UTF-8",
      TMPDIR: "/tmp",
    });
    expect(clean.JWT_SECRET).toBeUndefined();
    expect(clean.DATABASE_URL).toBeUndefined();
    expect(clean.OPENAI_API_KEY).toBeUndefined();
  });

  it("安全策略：LocalSubprocessProvider 明确拒绝 language='node'", async () => {
    await expect(
      provider.execute({
        code: "console.log(1 + 1)",
        language: "node",
      }),
    ).rejects.toThrow(/disabled by security policy/i);
  });
});

describe("getSandboxProvider factory", () => {
  afterEach(() => {
    resetSandboxProvider();
    delete process.env.SANDBOX_PROVIDER;
  });

  it("默认（未设 env）返回 LocalSubprocessProvider", () => {
    const p = getSandboxProvider();
    expect(p.name).toBe("local-subprocess");
  });

  it("SANDBOX_PROVIDER=local 也返回 LocalSubprocessProvider", () => {
    process.env.SANDBOX_PROVIDER = "local";
    const p = getSandboxProvider();
    expect(p.name).toBe("local-subprocess");
  });

  it("daytona 未实现：抛带 Task 编号的错误", () => {
    process.env.SANDBOX_PROVIDER = "daytona";
    expect(() => getSandboxProvider()).toThrow(/暂未实现/);
  });

  it("未知 provider 抛错", () => {
    process.env.SANDBOX_PROVIDER = "wat";
    expect(() => getSandboxProvider()).toThrow(/unknown SANDBOX_PROVIDER/);
  });

  it("缓存生效：第二次调用返回同一实例", () => {
    const a = getSandboxProvider();
    const b = getSandboxProvider();
    expect(a).toBe(b);
  });
});

describe("sandbox.run_code tool · wireToolList integration", () => {
  afterEach(() => {
    resetSandboxProvider();
  });

  it("已注册到 allTools，id 是 sandbox.run_code", () => {
    const ids = allTools.map((t) => t.id);
    expect(ids).toContain("sandbox.run_code");
  });

  it("60s 内 timeoutMs 也强制走 ask（需人工审批，不再自动放行）", async () => {
    const { PendingApprovalsStore } = await import("../src/permissions/pending.js");
    const store = new PendingApprovalsStore();
    const [wrapped] = wireToolList([sandboxRunCodeTool], {
      hookRunner: new HookRunner(),
      permissionEngine: new PermissionEngine(DEFAULT_PERMISSIONS),
      pendingApprovals: store,
    });

    const out = (await wrapped!.execute!({
      code: "print('hello-sandbox-spike')",
      language: "python",
      timeoutMs: 5_000,
    })) as { isError: boolean; deniedBy: string; requiresApproval: boolean };

    expect(out.isError).toBe(true);
    expect(out.deniedBy).toBe("permission-ask");
    expect(out.requiresApproval).toBe(true);
    store.clearAll();
  });

  it("超 60s timeoutMs 同样命中 ask → 返 requiresApproval", async () => {
    const { PendingApprovalsStore } = await import("../src/permissions/pending.js");
    const store = new PendingApprovalsStore();
    const [wrapped] = wireToolList([sandboxRunCodeTool], {
      hookRunner: new HookRunner(),
      permissionEngine: new PermissionEngine(DEFAULT_PERMISSIONS),
      pendingApprovals: store,
    });

    const out = (await wrapped!.execute!({
      code: "print('not reached')",
      language: "python",
      timeoutMs: 120_000,
    })) as { isError: boolean; deniedBy: string; requiresApproval: boolean };

    expect(out.isError).toBe(true);
    expect(out.deniedBy).toBe("permission-ask");
    expect(out.requiresApproval).toBe(true);
    store.clearAll();
  });
});

// ────────────────────────────────────────────────────────────────────
// 第一道：AST 审计
// ────────────────────────────────────────────────────────────────────

describe("auditCode（第一道）", () => {
  it("node 被策略阻断：返回 ok=false 与明确错误", async () => {
    const r = await auditCode("require('fs').readFileSync('/etc/passwd')", { language: "node" });
    expect(r.ok).toBe(false);
    expect(r.errors.length).toBeGreaterThan(0);
    expect(r.errors.join("\n")).toMatch(/node.*blocked|security policy/i);
  });

  it("python 合法白名单代码通过", async () => {
    const code = `
import math
import numpy as np

def calc():
    return math.sqrt(np.sum([1, 2, 3]))

print(calc())
`.trim();
    const r = await auditCode(code, { language: "python" });
    expect(r.ok).toBe(true);
    expect(r.errors).toHaveLength(0);
  });

  it("python 危险 import (os) 被拒", async () => {
    const r = await auditCode("import os\nprint(os.listdir('/'))", { language: "python" });
    expect(r.ok).toBe(false);
    expect(r.errors.join("\n")).toMatch(/denied import.*os/);
  });

  it("python 危险 import (subprocess) 被拒", async () => {
    const r = await auditCode("from subprocess import run\nrun(['ls'])", { language: "python" });
    expect(r.ok).toBe(false);
    expect(r.errors.join("\n")).toMatch(/denied import.*subprocess/);
  });

  it("python 调 exec / eval 被拒", async () => {
    const r1 = await auditCode("exec('print(1)')", { language: "python" });
    expect(r1.ok).toBe(false);
    expect(r1.errors.join("\n")).toMatch(/denied call.*exec/);

    const r2 = await auditCode("eval('1+1')", { language: "python" });
    expect(r2.ok).toBe(false);
    expect(r2.errors.join("\n")).toMatch(/denied call.*eval/);
  });

  it("python 危险 dunder 访问（沙盒越狱）被拒", async () => {
    const r = await auditCode(
      "().__class__.__bases__[0].__subclasses__()",
      { language: "python" },
    );
    expect(r.ok).toBe(false);
    expect(r.errors.some((e) => /__class__|__bases__|__subclasses__/.test(e))).toBe(true);
  });

  it("python SyntaxError 被拒（带行号）", async () => {
    const r = await auditCode("def broken(:\n    pass", { language: "python" });
    expect(r.ok).toBe(false);
    expect(r.errors.join("\n")).toMatch(/SyntaxError/);
  });

  it("requireFunctions 缺失被拒（evolution loop 用例）", async () => {
    const r = await auditCode("import math\nprint(math.pi)", {
      language: "python",
      requireFunctions: ["generate_signals"],
    });
    expect(r.ok).toBe(false);
    expect(r.errors.join("\n")).toMatch(/missing required.*generate_signals/);
  });

  it("requireFunctions 满足通过", async () => {
    const code = `
import numpy as np

def generate_signals(bars):
    return []
`.trim();
    const r = await auditCode(code, {
      language: "python",
      requireFunctions: ["generate_signals"],
    });
    expect(r.ok).toBe(true);
  });
});

// ────────────────────────────────────────────────────────────────────
// 第三道：协议契约
// ────────────────────────────────────────────────────────────────────

describe("verifyContract（第三道）", () => {
  it("raw 模式始终 ok，不解析 stdout", () => {
    const r = verifyContract("raw", "这不是 JSON 但 raw 模式不在乎");
    expect(r.ok).toBe(true);
    expect(r.parsed).toBeUndefined();
  });

  it("strategy_v1：合法 JSON + 合法 schema 通过", () => {
    const stdout = JSON.stringify({
      version: "strategy_v1",
      signals: [
        { ts: 1700000000000, side: "BUY", qty: 0.01 },
        { ts: 1700000100000, side: "SELL", qty: 0.01 },
      ],
    });
    const r = verifyContract("strategy_v1", stdout);
    expect(r.ok).toBe(true);
    expect(r.parsed).toMatchObject({
      version: "strategy_v1",
      signals: expect.arrayContaining([
        expect.objectContaining({ side: "BUY" }),
      ]),
    });
  });

  it("strategy_v1：空 stdout 拒绝", () => {
    const r = verifyContract("strategy_v1", "   \n  ");
    expect(r.ok).toBe(false);
    expect(r.errors.join("\n")).toMatch(/empty/);
  });

  it("strategy_v1：非 JSON 拒绝", () => {
    const r = verifyContract("strategy_v1", "hello world");
    expect(r.ok).toBe(false);
    expect(r.errors.join("\n")).toMatch(/not valid JSON/);
  });

  it("strategy_v1：缺 version 字段被 zod 拒", () => {
    const r = verifyContract("strategy_v1", JSON.stringify({ signals: [] }));
    expect(r.ok).toBe(false);
    expect(r.errors.length).toBeGreaterThan(0);
  });

  it("strategy_v1：signal.side 非枚举值被拒", () => {
    const stdout = JSON.stringify({
      version: "strategy_v1",
      signals: [{ ts: 1, side: "HOLD", qty: 1 }],
    });
    const r = verifyContract("strategy_v1", stdout);
    expect(r.ok).toBe(false);
    expect(r.errors.join("\n")).toMatch(/side|signals/);
  });

  it("strategy_v1：qty 必须 > 0", () => {
    const stdout = JSON.stringify({
      version: "strategy_v1",
      signals: [{ ts: 1, side: "BUY", qty: 0 }],
    });
    const r = verifyContract("strategy_v1", stdout);
    expect(r.ok).toBe(false);
  });
});

// ────────────────────────────────────────────────────────────────────
// 三道闭环：sandbox.run_code tool 集成
// ────────────────────────────────────────────────────────────────────

describe("sandbox.run_code · 三道闭环集成", () => {
  afterEach(() => {
    resetSandboxProvider();
  });

  // 模拟"人工审批通过后"的 3 道沙盒内部执行链路
  const approvedOpts = () => ({
    hookRunner: new HookRunner(),
    permissionEngine: new PermissionEngine({
      defaultMode: "allow",
      allow: [],
      ask: [],
      deny: [],
    }),
  });

  it("node 即使绕过权限直调 tool 也在第一道 audit 短路拒绝", async () => {
    const [wrapped] = wireToolList([sandboxRunCodeTool], approvedOpts());
    const out = (await wrapped!.execute!({
      code: "console.log('pwn')",
      language: "node",
      timeoutMs: 5_000,
    })) as { ok: boolean; stage: string; auditErrors: string[] };

    expect(out.ok).toBe(false);
    expect(out.stage).toBe("audit");
    expect(out.auditErrors.join("\n")).toMatch(/node.*blocked|security policy/i);
  });

  it("三道全过：python + raw + audit pass + execute success", async () => {
    const [wrapped] = wireToolList([sandboxRunCodeTool], approvedOpts());
    const out = (await wrapped!.execute!({
      code: "import math\nprint(math.factorial(5))",
      language: "python",
      timeoutMs: 10_000,
      contractSchema: "raw",
    })) as { ok: boolean; stage: string; stdout: string; auditDurationMs: number };

    expect(out.ok).toBe(true);
    expect(out.stage).toBe("done");
    expect(out.stdout.trim()).toBe("120");
    expect(out.auditDurationMs).toBeGreaterThan(0); // python 真审计了
  });

  it("第一道 audit 拒：危险 import 短路返回 stage=audit", async () => {
    const [wrapped] = wireToolList([sandboxRunCodeTool], approvedOpts());
    const out = (await wrapped!.execute!({
      code: "import os\nprint(os.getcwd())",
      language: "python",
      timeoutMs: 5_000,
    })) as { ok: boolean; stage: string; auditErrors: string[] };

    expect(out.ok).toBe(false);
    expect(out.stage).toBe("audit");
    expect(out.auditErrors.join("\n")).toMatch(/denied import.*os/);
  });

  it("第二道 execute 拒：python 运行时崩 → stage=execute", async () => {
    const [wrapped] = wireToolList([sandboxRunCodeTool], approvedOpts());
    const out = (await wrapped!.execute!({
      code: "raise ValueError('boom')",
      language: "python",
      timeoutMs: 5_000,
    })) as { ok: boolean; stage: string; exitCode: number; stderr: string };

    expect(out.ok).toBe(false);
    expect(out.stage).toBe("execute");
    expect(out.exitCode).not.toBe(0);
    expect(out.stderr).toMatch(/ValueError.*boom/);
  });

  it("第三道 contract 拒：strategy_v1 + 非 JSON 输出 → stage=contract", async () => {
    const [wrapped] = wireToolList([sandboxRunCodeTool], approvedOpts());
    const out = (await wrapped!.execute!({
      code: "print('not a json')",
      language: "python",
      timeoutMs: 5_000,
      contractSchema: "strategy_v1",
    })) as { ok: boolean; stage: string; contractErrors: string[]; stdout: string };

    expect(out.ok).toBe(false);
    expect(out.stage).toBe("contract");
    expect(out.contractErrors.join("\n")).toMatch(/not valid JSON/);
    expect(out.stdout.trim()).toBe("not a json"); // 原 stdout 保留
  });

  it("三道全过 + strategy_v1：evolution-loop 雏形端到端", async () => {
    // 模拟 LLM 生成的策略：定义 generate_signals + 输出 strategy_v1 JSON
    const code = `
import json

def generate_signals(bars):
    return [{"ts": 1700000000000, "side": "BUY", "qty": 0.01}]

result = {"version": "strategy_v1", "signals": generate_signals([])}
print(json.dumps(result))
`.trim();

    const [wrapped] = wireToolList([sandboxRunCodeTool], approvedOpts());
    const out = (await wrapped!.execute!({
      code,
      language: "python",
      timeoutMs: 10_000,
      contractSchema: "strategy_v1",
      requireFunctions: ["generate_signals"],
    })) as {
      ok: boolean;
      stage: string;
      parsed: { version: string; signals: Array<{ side: string; qty: number }> };
    };

    expect(out.ok).toBe(true);
    expect(out.stage).toBe("done");
    expect(out.parsed.version).toBe("strategy_v1");
    expect(out.parsed.signals).toHaveLength(1);
    expect(out.parsed.signals[0]!.side).toBe("BUY");
  });
});
