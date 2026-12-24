// PARITY_SPEC: docs/feature-parity/desktop-video-call-resilience.md (跨端对齐必读：产品红线、已下线项与实测避坑清单)
import { contextBridge, ipcRenderer } from 'electron';

function sanitizeDiagString(value: string, maxLength = 400): string {
  const bounded = value.length > 2_048 ? value.slice(0, 2_048) : value;
  return bounded
    .replace(/data:image\/[a-zA-Z0-9.+-]+(?:;[^;,\s"'}\]]*)*,[^\s"'}\]]+/gi, '[redacted-data-url]')
    .replace(/(["']authorization["']\s*:\s*["'])(?!\[redacted\])(?:\\.|[^"'\r\n])*(["'])/gi, '$1[redacted]$2')
    .replace(/\bAuthorization\s*[:=]\s*(?!\[redacted\])(?:[A-Za-z][A-Za-z0-9._-]{0,24}\s+)?(?:[A-Za-z0-9_.-]+=(?:"[^"\r\n]*"|[^\s,}\]\r\n]+)(?:\s*,\s*[A-Za-z0-9_.-]+=(?:"[^"\r\n]*"|[^\s,}\]\r\n]+))*|[^\s"'&,}\]\r\n]+)/gi, 'Authorization: [redacted]')
    .replace(/\bBearer\s+(?!\[redacted\])[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/([?&](?:userSig|access_?token|refresh_?token|token|secret|password|credential|sig)=)(?!\[redacted\])[^&#\s"'}\]]+/gi, '$1[redacted]')
    .replace(/(["']?(?:userSig|access_?token|refresh_?token|token|secret|password|credential|authorization)["']?\s*[:=]\s*["']?)(?:[A-Za-z][A-Za-z0-9._-]{0,24}\s+)?(?!\[redacted\])[^"',}\s&\]]+/gi, '$1[redacted]')
    .slice(0, maxLength);
}

function sanitizeOptionalDiagText(value: unknown, maxLength = 400): string | undefined {
  return typeof value === 'string' && value.length > 0 ? sanitizeDiagString(value, maxLength) : undefined;
}

function sanitizeDiagDetail(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return sanitizeDiagString(value);
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (depth >= 3) return '[truncated]';
  if (Array.isArray(value)) return value.slice(0, 12).map(item => sanitizeDiagDetail(item, depth + 1));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    let count = 0;
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (count++ >= 24) break;
      out[k] = /sig|token|credential|password|secret|avatar|authorization/i.test(k) ? '[redacted]' : sanitizeDiagDetail(v, depth + 1);
    }
    return out;
  }
  return undefined;
}

contextBridge.exposeInMainWorld('arkmeCallTransport', {
  attach: (receive: (command: string) => void) => {
    ipcRenderer.on('arkme-call:deliver', (_event, command: string) => receive(command));
    ipcRenderer.send('arkme-call:loaded');
  },
  emit: (message: string) => {
    // The SDK includes avatar data URLs and invitation metadata even on window actions.
    // Only forward the fields consumed by the desktop call controller.
    let event;
    try { event = JSON.parse(message); } catch { return; }
    if (!event || typeof event.type !== 'string') return;
    if (event.type === 'diag') {
      const sanitizedDetail = event.detail !== undefined ? sanitizeDiagDetail(event.detail) : undefined;
      const diagPayload = JSON.stringify({
        type: 'diag',
        label: sanitizeOptionalDiagText(event.label, 200),
        phase: sanitizeOptionalDiagText(event.phase, 100),
        reason: sanitizeOptionalDiagText(event.reason, 200),
        message: sanitizeOptionalDiagText(event.message, 400),
        statusText: sanitizeOptionalDiagText(event.statusText, 400),
        ...(sanitizedDetail === undefined ? {} : { detail: sanitizedDetail }),
      });
      if (diagPayload.length <= 65536) ipcRenderer.send('arkme-call:message', diagPayload);
      return;
    }
    const { type, requestId, roomId, callId, mediaType, phase, statusText, message: detailMessage,
      reason, hasActiveCall, camera, microphone, caller, callerName, label } = event;
    const payload = JSON.stringify({
      type, requestId, roomId, callId, mediaType, phase,
      statusText, message: detailMessage, reason, hasActiveCall, camera, microphone,
      callerName: callerName ?? caller?.name, label,
    });
    if (payload.length <= 65536) ipcRenderer.send('arkme-call:message', payload);
  }
});

ipcRenderer.on('arkme-call:error', (_event, message: string) => {
  let panel = document.getElementById('arkme-call-error');
  if (!message) { panel?.remove(); return; }
  if (!panel) {
    panel = document.createElement('div');
    panel.id = 'arkme-call-error';
    panel.style.cssText = 'position:fixed;inset:0;z-index:10;display:grid;align-content:center;justify-items:center;background:#101216;color:white;font:15px system-ui';
    const label = document.createElement('p');
    const close = document.createElement('button');
    close.textContent = '关闭';
    close.onclick = () => ipcRenderer.send('arkme-call:dismiss');
    panel.append(label, close);
    document.body.append(panel);
  }
  panel.querySelector('p')!.textContent = message;
});
