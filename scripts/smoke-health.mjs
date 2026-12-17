import { setTimeout as sleep } from 'node:timers/promises';

export async function waitForHealth(baseUrl, timeoutMs = 120_000, retryMs = 1_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = 'no response';
  while (Date.now() < deadline) {
    const controller = new AbortController();
    // Keep a referenced timer while fetch or its body is pending. An unresolved
    // top-level await alone cannot keep Node alive during container startup.
    const timer = setTimeout(() => controller.abort(), Math.min(5000, deadline - Date.now()));
    try {
      const response = await fetch(`${baseUrl}/health`, { signal: controller.signal, redirect: 'error' });
      const health = await response.json();
      if (response.ok && health?.ready === true) return;
      lastError = `HTTP ${response.status}, not ready`;
    } catch (error) {
      lastError = controller.signal.aborted ? 'health request timed out' : error.cause?.code ?? error.name;
    } finally {
      clearTimeout(timer);
    }
    const remaining = deadline - Date.now();
    if (remaining > 0) await sleep(Math.min(retryMs, remaining));
  }
  throw new Error(`Timed out waiting for ${baseUrl}/health: ${lastError}`);
}
