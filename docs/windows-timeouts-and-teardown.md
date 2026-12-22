# Windows Timeouts, MCP Bridge Keep-Alive, and Subprocess Teardown Fixes

## Overview

This document details the root causes and fixes for three recurring failure modes observed on Windows x64 with DeepSeek Harness (DSH) `0.3.0-rc.4` and `dsh-antigravity-acp` (related to issues `#1`, `#3`, and `#6`).

---

## 1. False `ACP_TEARDOWN_FAILED` on graceful exit timeout

- **File:** `src/acp/process.ts` (`disposeProcess`)
- **Symptom:**
  ```text
  Official ACP subprocess cleanup failed. Restart this DSH profile before retrying.
  ACP_TEARDOWN_FAILED
  ```
- **Root Cause:**
  `disposeProcess()` previously wrapped `child.waitForExit(AbortSignal.timeout(graceMs))` in a `try { ... } finally { if (!exited) { child.terminate(); await child.waitForExit(); } }` block with no `catch`. When the subprocess did not exit cleanly within `graceMs` (`3000` ms) on stdin EOF, `finally` terminated the process, **but JavaScript still re-threw the `TimeoutError`** from `AbortSignal.timeout(graceMs)`. `AcpClient.reset()` then caught that re-thrown error and converted it into a false `ACP_TEARDOWN_FAILED`.
- **Fix:**
  - Catch the timeout from the graceful `waitForExit` call so `disposeProcess()` escalates cleanly to `child.terminate()` + a bounded `waitForExit(AbortSignal.timeout(Math.max(graceMs, 5000)))`.
  - If `terminate()` / the second `waitForExit()` genuinely fails, the error still propagates to `ACP_TEARDOWN_FAILED`.
- **Regression Test:** `tests/process-dispose.test.ts`.

---

## 2. Default RPC and grace timeouts too tight for Windows cold starts

- **File:** `src/config.ts`
- **Symptoms:**
  - `ACP_TIMEOUT` during cold-start probes/RPCs (~36s measured with official standalone server on Windows).
  - Premature teardown escalation when cancelling/resetting a subprocess.
- **Fix:**
  - `requestTimeoutMs`: `30000` → `120000` (2 min)
  - `cancelGraceMs`: `1500` → `5000` (5 s)
  - `disposeGraceMs`: `3000` → `10000` (10 s)

---

## 3. `WSAECONNRESET` on long or pooled `dsh-bridge` MCP `tools/call`

- **File:** `src/mcp/bridge.ts` (tracks issue `#3`)
- **Root Cause:**
  - `this.http.requestTimeout = 30000` destroyed pending HTTP requests after 30 s, even though `DshMcpBridge` intentionally keeps requests open while DSH executes a tool.
  - Node's default `keepAliveTimeout = 5000` without `Connection: close` allowed Go's `net/http` client to reuse half-closed sockets.
- **Fix:**
  - Set `this.http.requestTimeout = 0` (bounded by DSH's own tool timeouts and `bridge.close()`).
  - Set `this.http.keepAliveTimeout = 0` and `response.setHeader('Connection', 'close')` in `handle()`.

---

## Related Notes

- **`OUT Error: tool call timed out after 30000ms`:** Not originating from `dsh-antigravity-acp` (`toolTimeoutMs` defaults to `900000` ms); originates from the caller's tool/MCP layer.
- **`ACP_NATIVE_TOOLS_UNSUPPORTED`:** Intentional fail-closed guard in `src/mcp/sessions.ts` to keep tool execution inside DSH permissions. With the `disposeProcess()` fix above, cancellations triggered by this guard no longer cascade into a false `ACP_TEARDOWN_FAILED`.
